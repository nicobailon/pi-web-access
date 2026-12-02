import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	createAgentSessionFromServices, createAgentSessionRuntime, DefaultResourceLoader,
	ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, createPiWebToolCore } from "../pi-mcp.ts";

// An actual SDK supplies the context, live journal, tree events and shutdown.
// No prompts/provider calls or developer credentials are used.
test("real Pi contexts enforce MCP branch ownership, journal restoration and concurrent-session shutdown", { timeout: 30_000 }, async (t) => {
	const home = await mkdtemp(join(tmpdir(), "pi-mcp-sdk-"));
	const originalFetch = globalThis.fetch;
	let requests = 0;
	globalThis.fetch = async () => { requests++; throw new Error("Unexpected network request"); };
	const modelRuntime = await ModelRuntime.create({
		authPath: join(home, "empty-auth.json"), modelsPath: null,
		refreshOnCreate: false, allowModelNetwork: false,
	});
	const model = modelRuntime.getModels()[0];
	assert.ok(model, "SDK static model catalog is available without network access");
	const opened = [];
	t.after(async () => {
		for (const item of opened) await item.close();
		globalThis.fetch = originalFetch;
		await rm(home, { recursive: true, force: true });
	});
	const text = (result) => result.content.map((part) => part.text ?? "").join("\n");

	async function open(id, entries) {
		const manager = SessionManager.inMemory(home, undefined, entries);
		let anchor;
		if (!entries) {
			anchor = manager.appendMessage({ role: "user", content: "Offline SDK lifecycle fixture", timestamp: Date.now() });
			manager.appendCustomEntry("web-search-results", {
				id, type: "search", timestamp: Date.now(),
				queries: [{ query: id, answer: `owned-${id}`, results: [], error: null }],
			});
		}
		const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, cacheWarming: "off" });
		let core, captured;
		const resourceLoader = new DefaultResourceLoader({
			cwd: home, agentDir: home, settingsManager,
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
			extensionFactories: [(pi) => {
				pi.on("session_start", (_event, context) => {
					captured = context;
					core = createPiWebToolCore({ pi, context });
				});
				pi.on("session_shutdown", async () => { await core?.close(); });
			}],
		});
		await resourceLoader.reload();
		assert.deepEqual(resourceLoader.getExtensions().errors, []);
		const runtime = await createAgentSessionRuntime(async ({ cwd, sessionManager, sessionStartEvent }) => {
			const services = { cwd, agentDir: home, modelRuntime, settingsManager, resourceLoader, diagnostics: [] };
			return {
				...await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model, noTools: "all" }),
				services, diagnostics: [],
			};
		}, { cwd: home, agentDir: home, sessionManager: manager });
		await runtime.session.bindExtensions({});
		assert.ok(core);
		assert.equal(captured.modelRegistry.getAll().length > 0, true);
		const server = createMcpServer(core, { name: id, version: "0" }, core.enabledToolNames);
		const client = new Client({ name: "sdk-test", version: "0" });
		const [a, b] = InMemoryTransport.createLinkedPair();
		await Promise.all([server.connect(b), client.connect(a)]);
		let closed = false;
		const item = {
			core, runtime, manager, anchor,
			read: (responseId = id) => client.callTool({ name: "get_search_content", arguments: { responseId, queryIndex: 0 } }),
			async close() {
				if (closed) return;
				closed = true;
				await runtime.dispose();
				await client.close();
				await server.close();
			},
		};
		opened.push(item);
		return item;
	}

	const a = await open("sdk-a"), b = await open("sdk-b");
	assert.match(text(await a.read()), /owned-sdk-a/);
	assert.match(text(await b.read()), /owned-sdk-b/);
	assert.equal((await b.read("sdk-a")).isError, true);
	const leaf = a.manager.getLeafId();
	const entries = a.manager.getEntries();
	await a.runtime.session.navigateTree(a.anchor, { summarize: false });
	assert.equal((await a.read()).isError, true);
	await a.runtime.session.navigateTree(leaf, { summarize: false });
	assert.match(text(await a.read()), /owned-sdk-a/);
	await a.close();
	await assert.rejects(a.core.getSearchContent({ responseId: "sdk-a" }), /closed/);
	assert.match(text(await b.read()), /owned-sdk-b/);
	const restored = await open("sdk-a", entries);
	assert.match(text(await restored.read()), /owned-sdk-a/);
	assert.equal((await restored.read("sdk-b")).isError, true);
	assert.equal(requests, 0);
});
