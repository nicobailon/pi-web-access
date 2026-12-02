import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { after, afterEach, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, createPiWebToolCore } from "../pi-mcp.ts";
import { createMcpServer as createStandaloneServer } from "../mcp-server.ts";
import { clearResults, getAllResults, getResult } from "../storage.ts";
import { getWebSearchConfigPath } from "../utils.ts";

const originalFetch = globalThis.fetch;
const instances = [];
after(() => { globalThis.fetch = originalFetch; });
afterEach(async () => {
	for (const instance of instances.splice(0)) await instance.core.close();
	clearResults();
	globalThis.fetch = originalFetch;
});

// Match the native concurrent-session fixtures: real tools/storage/transport, with
// only the Pi event/journal boundary and remote provider controlled by the test.
function start({ entries = [], signal, authenticated = true } = {}) {
	let branch = entries;
	const handlers = new Set();
	const authModels = [];
	const model = { provider: "kimi-coding", id: "kimi-for-coding" };
	const context = {
		hasUI: false,
		model: undefined,
		signal,
		modelRegistry: {
			getAll: () => [model],
			getApiKeyAndHeaders: async (selected) => {
				assert.equal(selected, model);
				authModels.push(selected);
				return authenticated ? { ok: true, apiKey: "fixture-only-kimi-token", headers: {} } : { ok: false };
			},
		},
		sessionManager: { getBranch: () => branch },
	};
	const pi = {
		appendEntry(customType, data) { branch.push({ type: "custom", customType, data }); },
		on(event, handler) {
			assert.equal(event, "session_tree");
			handlers.add(handler);
			return () => handlers.delete(handler);
		},
	};
	const core = createPiWebToolCore({ pi, context });
	const instance = {
		core, context, authModels, handlers,
		get entries() { return branch; },
		async tree(entries, nextContext = context) {
			branch = entries;
			for (const handler of handlers) await handler({ type: "session_tree" }, nextContext);
		},
	};
	instances.push(instance);
	return instance;
}

async function connect(t, core, factory = createMcpServer) {
	const server = factory(core, { name: "pi-session-test", version: "0" }, core.enabledToolNames);
	const client = new Client({ name: "test-client", version: "0" });
	const [a, b] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(b), client.connect(a)]);
	t.after(async () => { await client.close(); await server.close(); });
	return client;
}

const text = (result) => result.content.map((part) => part.text ?? "").join("\n");
const search = (core, query = "session result") => core.webSearch({ query, provider: "kimi" });
const read = (core, responseId) => core.getSearchContent({ responseId, queryIndex: 0 });

function serveKimi() {
	const requests = [];
	globalThis.fetch = async (url, init) => {
		assert.equal(String(url), "https://api.kimi.com/coding/v1/search");
		assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture-only-kimi-token");
		const body = JSON.parse(init.body);
		requests.push(body);
		return Response.json({ search_results: [{ title: "Pi-owned source", url: "https://example.com/pi", snippet: body.text_query }] });
	};
	return requests;
}

function deferred() {
	let resolve;
	const promise = new Promise((done) => { resolve = done; });
	return { promise, resolve };
}

test("embedded MCP admits Kimi single/list providers through the bound Pi registry, not standalone", async (t) => {
	const requests = serveKimi();
	const instance = start();
	const client = await connect(t, instance.core);
	for (const provider of ["kimi", ["kimi"]]) {
		for (const [name, args] of [
			["web_search", { query: "embedded search", provider }],
			["source_check", { claim: "embedded claim", provider }],
		]) {
			const result = await client.callTool({ name, arguments: args });
			assert.notEqual(result.isError, true, text(result));
			assert.match(text(result), /Pi-owned source/);
		}
	}
	assert.equal(requests.length, 4);
	assert.ok(instance.authModels.length >= 4);
	assert.deepEqual(requests.map((body) => body.text_query), ["embedded search", "embedded claim", "embedded search", "embedded claim"]);

	// Even a Pi-bound core cannot silently change the standalone entry's validation.
	const standalone = await connect(t, instance.core, createStandaloneServer);
	for (const provider of ["kimi", ["kimi"]]) {
		for (const [name, args] of [
			["web_search", { query: "standalone", provider }],
			["source_check", { claim: "standalone", provider }],
		]) {
			const result = await standalone.callTool({ name, arguments: args });
			assert.equal(result.isError, true);
			assert.match(text(result), /Invalid arguments.*\n- \/provider/);
		}
	}
	assert.equal(requests.length, 4);
});

test("embedded Kimi keeps schema checks and fails closed without Pi registry auth", async (t) => {
	let requests = 0;
	globalThis.fetch = async () => { requests++; throw new Error("Unexpected network call"); };
	const { core } = start({ authenticated: false });
	const client = await connect(t, core);
	for (const [name, args] of [
		["web_search", { query: "q", provider: "bogus" }],
		["source_check", { claim: "c", provider: ["kimi", "bogus"] }],
		["web_search", { query: "q", provider: "kimi", model: "override" }],
		["source_check", { claim: "c", provider: "kimi", auth: true }],
		["fetch_content", { url: "https://example.com", mode: "answer" }],
	]) {
		const result = await client.callTool({ name, arguments: args });
		assert.equal(result.isError, true);
		assert.match(text(result), /Invalid arguments/);
	}
	const noAuth = await client.callTool({ name: "web_search", arguments: { query: "q", provider: "kimi" } });
	assert.equal(noAuth.isError, true);
	assert.match(text(noAuth), /Kimi.*unavailable|login kimi-coding/i);
	assert.doesNotMatch(text(noAuth), /Invalid arguments/);
	assert.equal(requests, 0);
});

test("branch ownership denies foreign ids, restores history, and survives another core closing", async () => {
	serveKimi();
	const a = start();
	const first = await search(a.core, "alpha");
	const id = first.details.searchId;
	assert.ok(id);
	const history = [...a.entries];
	const b = start();
	assert.equal((await read(b.core, id)).isError, true);
	assert.match(text(await read(b.core, id)), /not owned/);

	// A forked session holds the same result independently.
	const fork = start({ entries: [...history] });
	await a.tree([]);
	assert.equal((await read(a.core, id)).isError, true);
	assert.match(text(await read(fork.core, id)), /alpha/);
	await a.tree([...history]);
	assert.match(text(await read(a.core, id)), /alpha/);
	await a.core.close();
	assert.match(text(await read(fork.core, id)), /alpha/);
	await fork.core.close();
	assert.equal(getResult(id), null);
	// Restoring the journal is independent of the previous live instances.
	const restored = start({ entries: [...history] });
	assert.match(text(await read(restored.core, id)), /alpha/);
	await b.core.close();
	assert.match(text(await read(restored.core, id)), /alpha/);
});

test("fetched content is journaled, restored from its cache, and released only by its last owner", async () => {
	globalThis.fetch = async () => new Response("Pi fetch content. ".repeat(100), { headers: { "content-type": "text/plain" } });
	const a = start();
	const fetched = await a.core.fetchContent({ url: "https://93.184.216.34/pi", mode: "raw" });
	assert.notEqual(fetched.isError, true, text(fetched));
	const id = fetched.details.responseId;
	assert.ok(id);
	assert.equal(a.entries[0].data.type, "fetch");
	const history = [...a.entries];
	const b = start({ entries: [...history] });
	await a.core.close();
	assert.ok(getResult(id));
	assert.match(text(await b.core.getSearchContent({ responseId: id, urlIndex: 0 })), /Pi fetch content/);
	await b.core.close();
	assert.equal(getResult(id), null);
	const restored = start({ entries: history });
	assert.match(text(await restored.core.getSearchContent({ responseId: id, urlIndex: 0 })), /Pi fetch content/);
});

for (const method of ["webSearch", "sourceCheck"]) {
	for (const cancellation of ["request", "turn", "tree", "close"]) {
		test(`${method}: ${cancellation} cancellation suppresses late publication and settles close`, { timeout: 5_000 }, async () => {
			const entered = deferred(), release = deferred();
			let fetchSignal;
			// Deliberately ignore abort until released: the lifetime guard must also
			// prevent a late provider response from publishing to the new branch.
			globalThis.fetch = async (_url, init) => {
				fetchSignal = init.signal;
				entered.resolve();
				await release.promise;
				return Response.json({ search_results: [{ title: "Late", url: "https://example.com/late", snippet: "must not publish" }] });
			};
			const turn = new AbortController(), request = new AbortController();
			const instance = start({ signal: turn.signal });
			const oldBranch = instance.entries;
			const args = method === "webSearch" ? { query: "late", provider: "kimi" } : { claim: "late", provider: "kimi" };
			const work = instance.core[method](args, request.signal);
			const outcome = assert.rejects(work);
			await entered.promise;
			let closing;
			if (cancellation === "request") request.abort();
			if (cancellation === "turn") turn.abort();
			if (cancellation === "tree") await instance.tree([]);
			if (cancellation === "close") {
				closing = instance.core.close();
				assert.equal(instance.core.close(), closing, "close must be idempotent");
				let settled = false;
				closing.then(() => { settled = true; });
				await Promise.resolve();
				assert.equal(settled, false, "close must wait for entered work to settle");
				assert.equal(instance.handlers.size, 0);
			}
			assert.equal(fetchSignal.aborted, true);
			release.resolve();
			await outcome;
			await closing;
			assert.deepEqual(instance.entries, []);
			assert.deepEqual(oldBranch, []);
			assert.deepEqual(getAllResults(), []);
			await instance.core.close();
			assert.equal(instance.handlers.size, 0);
			await assert.rejects(search(instance.core), /closed/);
		});
	}
}

test("pre-cancelled requests never enter a provider or publish", async () => {
	let requests = 0;
	globalThis.fetch = async () => { requests++; throw new Error("Unexpected fetch"); };
	const { core } = start();
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(core.webSearch({ query: "q", provider: "kimi" }, controller.signal));
	await assert.rejects(core.sourceCheck({ claim: "c", provider: "kimi" }, controller.signal));
	assert.equal(requests, 0);
	assert.deepEqual(getAllResults(), []);
});

test("MCP client cancellation reaches the real Pi core and close waits for the cancelled request", { timeout: 5_000 }, async (t) => {
	const entered = deferred(), aborted = deferred(), release = deferred();
	globalThis.fetch = async (_url, init) => {
		init.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
		entered.resolve();
		await release.promise;
		throw init.signal.reason;
	};
	const instance = start();
	const client = await connect(t, instance.core);
	const controller = new AbortController();
	const call = client.callTool({ name: "web_search", arguments: { query: "cancel", provider: "kimi" } }, undefined, { signal: controller.signal });
	const outcome = assert.rejects(call);
	await entered.promise;
	controller.abort();
	await aborted.promise;
	const close = instance.core.close();
	release.resolve();
	await outcome;
	await close;
	assert.deepEqual(instance.entries, []);
	assert.deepEqual(getAllResults(), []);
});

test("tree rebinding uses the replacement context and its turn signal", async () => {
	serveKimi();
	const instance = start();
	const controller = new AbortController();
	const replacement = { ...instance.context, signal: controller.signal };
	controller.abort();
	await instance.tree([], replacement);
	await assert.rejects(search(instance.core));
	assert.equal(instance.authModels.length, 0);
});

test("disabled tool configuration applies to the core and embedded MCP catalog", async (t) => {
	// isolate-env.mjs supplies a disposable HOME before modules cache config paths.
	const configPath = getWebSearchConfigPath();
	await mkdir(dirname(configPath), { recursive: true });
	await writeFile(configPath, JSON.stringify({ webSearch: { enabled: false } }));
	t.after(() => rm(configPath, { force: true }));
	const { core } = start();
	const client = await connect(t, core);
	assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), ["fetch_content", "get_search_content"]);
	assert.equal((await search(core)).isError, true);
	await assert.rejects(client.callTool({ name: "web_search", arguments: { query: "q", provider: "kimi" } }), /Unknown tool/);
});
