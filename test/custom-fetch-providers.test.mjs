import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const extractUrl = JSON.stringify(new URL("../extract.ts", import.meta.url).href);
const PAGE = "https://example.com/app";
const READER = "https://reader.example/v1/fetch";
const reader = (extra = {}) => ({
	url: READER,
	method: "POST",
	apiKey: "secret-key",
	apiKeyHeader: "X-API-Key",
	body: { urls: ["{url}"] },
	content: "results.0.content",
	title: "results.0.title",
	error: "results.0.error.code",
	...extra,
});

// Runs extractContent in a child with web-search.json set to `config`. The page itself answers with an
// empty shell, so the HTTP read fails and routing moves on; `readerReply` is a function body returning the reader's Response.
async function run(config, readerReply, { abort = false, target = PAGE } = {}) {
	const home = await mkdtemp(join(tmpdir(), "pi-web-access-custom-fetch-"));
	try {
		await writeFile(join(home, "web-search.json"), JSON.stringify(config));
		const script = `
			const calls = [];
			const controller = new AbortController();
			globalThis.fetch = async (url, init = {}) => {
				const target = String(url);
				calls.push({ url: target, key: new Headers(init.headers).get("X-API-Key"), body: init.body ? JSON.parse(init.body) : undefined });
				if (target === ${JSON.stringify(PAGE)}) return new Response("<html><body><script></script>Loading</body></html>", { status: 200, headers: { "content-type": "text/html" } });
				if (target.startsWith("https://second.example")) return new Response(JSON.stringify({ text: "# Second reader" }));
				if (target === ${JSON.stringify(READER)}) { ${abort ? "controller.abort();" : ""} return (async () => { ${readerReply} })(); }
				return new Response("", { status: 503 });
			};
			const { extractContent } = await import(${extractUrl});
			const result = await extractContent(${JSON.stringify(target)}, controller.signal, { lookup: async () => [{ address: "93.184.216.34", family: 4 }] });
			console.log(JSON.stringify({ calls, result }));
		`;
		const child = spawnSync(process.execPath, ["--input-type=module"], { input: script, encoding: "utf8", env: { ...process.env, PI_CODING_AGENT_DIR: home, HOME: home, USERPROFILE: home }, timeout: 20_000 });
		assert.equal(child.status, 0, child.stderr);
		return JSON.parse(child.stdout.trim());
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

const ok = `return new Response(JSON.stringify({ results: [{ url: ${JSON.stringify(PAGE)}, title: " Rendered ", content: " # Rendered page " }] }));`;

test("fetchRouting rejects names that no built-in or custom reader defines, and custom names that take a built-in or removed name", async () => {
	const unknown = await run({ fetchRouting: { providers: ["http", "nope"] } }, ok);
	assert.match(unknown.result.error, /invalid provider: nope/);
	for (const name of ["jina", "search1api"]) {
		const taken = await run({ customFetchProviders: { [name]: reader() }, fetchRouting: { providers: ["http"] } }, ok);
		assert.match(taken.result.error, new RegExp(`customFetchProviders\\.${name} .*"${name}" is already a built-in provider name`));
	}
	assert.deepEqual(unknown.calls, []);
});

test("a custom reader needs allowRemoteHostedProviders for remote pages and is never asked otherwise", async () => {
	const output = await run({ customFetchProviders: { reader: reader() }, fetchRouting: { providers: ["reader"] } }, ok);
	assert.match(output.result.error, /Remote hosted fetch providers are disabled/);
	assert.deepEqual(output.calls, []);
});

test("with the opt-in, a custom reader gets the page URL and key and its content and title are returned", async () => {
	const output = await run({ customFetchProviders: { reader: reader() }, fetchRouting: { providers: ["http", "reader"], allowRemoteHostedProviders: true } }, ok);
	assert.equal(output.result.error, null);
	assert.equal(output.result.title, "Rendered");
	assert.equal(output.result.content, "# Rendered page");
	const request = output.calls.find(call => call.url === READER);
	assert.deepEqual(request, { url: READER, key: "secret-key", body: { urls: [PAGE] } });
});

test("a custom reader is never sent a non-http(s) target", async () => {
	const output = await run({ customFetchProviders: { reader: reader() }, fetchRouting: { providers: ["reader"] } }, ok, { target: "ftp://127.0.0.1/private" });
	assert.deepEqual(output.calls, []);
	assert.match(output.result.error, /reader fallback failed: custom readers only read http and https URLs/);
});

test("an error value or missing content moves on to the next reader, and the guidance names each failure", async () => {
	const config = {
		customFetchProviders: {
			reader: reader(),
			second: { url: "https://second.example/read", query: { url: "{url}" }, content: "text" },
		},
		fetchRouting: { providers: ["http", "reader", "second"], allowRemoteHostedProviders: true },
	};
	const moved = await run(config, `return new Response(JSON.stringify({ results: [{ url: ${JSON.stringify(PAGE)}, error: { code: "blocked" } }] }));`);
	assert.equal(moved.result.content, "# Second reader");
	assert.ok(moved.calls.some(call => call.url === `https://second.example/read?url=${encodeURIComponent(PAGE)}`));

	const failed = await run({ ...config, fetchRouting: { providers: ["http", "reader"], allowRemoteHostedProviders: true } }, `return new Response(JSON.stringify({ results: [{ content: "" }] }));`);
	assert.match(failed.result.error, /reader fallback failed: reader returned no content at "results\.0\.content"/);
	const errored = await run({ ...config, fetchRouting: { providers: ["http", "reader"], allowRemoteHostedProviders: true } }, `return new Response(JSON.stringify({ results: [{ error: { code: "blocked" } }] }));`);
	assert.match(errored.result.error, /reader fallback failed: reader returned an error: blocked/);
});

test("a custom reader reports timeouts, cancels, invalid JSON and HTTP errors without the key", async () => {
	const config = { customFetchProviders: { reader: reader() }, fetchRouting: { providers: ["http", "reader"], allowRemoteHostedProviders: true }, fetch: { timeout: 0.2 } };
	const timedOut = await run(config, `return await new Promise((_resolve, reject) => setTimeout(() => reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")), 50));`);
	assert.match(timedOut.result.error, /reader fallback failed: reader request timed out after 0\.2s/);
	const aborted = await run(config, `throw new DOMException("This operation was aborted", "AbortError");`, { abort: true });
	assert.equal(aborted.result.error, "Aborted");
	const invalid = await run(config, `return new Response("not json secret-key");`);
	assert.match(invalid.result.error, /reader fallback failed: reader API returned invalid JSON/);
	const denied = await run(config, `return new Response("bad key secret-key", { status: 401 });`);
	assert.match(denied.result.error, /reader fallback failed: reader API error 401/);
	for (const output of [timedOut, invalid, denied]) assert.doesNotMatch(output.result.error, /secret-key/);
});
