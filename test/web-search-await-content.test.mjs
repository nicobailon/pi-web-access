import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, beforeEach, test } from "node:test";

// webSearch.awaitContent (#804): a top-level web_search with includeContent waits for the
// pages instead of fetching them in the background and starting another turn. Only global fetch is mocked.
const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };
const root = await mkdtemp(join(tmpdir(), "pi-await-content-"));
process.env.PI_CODING_AGENT_DIR = root;
process.env.BRAVE_API_KEY = "await-content-key";
delete process.env.BRAVE_BASE_URL;

const { default: initializeExtension } = await import("../index.ts");
const { clearResults } = await import("../storage.ts");

const slowUrl = "https://93.184.216.34/slow";
const brokenUrl = "https://93.184.216.34/broken";
let searchResults;
let pageDelayMs;

async function startExtension(webSearch, config = {}) {
	await writeFile(join(root, "web-search.json"), JSON.stringify({ webSearch, fetchRouting: { providers: ["http"] }, ...config }));
	const tools = [];
	const handlers = {};
	const messages = [];
	let notifyContentReady;
	const contentReady = new Promise(resolve => { notifyContentReady = resolve; });
	initializeExtension({
		registerTool(tool) { tools.push(tool); },
		registerCommand() {},
		registerShortcut() {},
		on(name, handler) { (handlers[name] ??= []).push(handler); },
		appendEntry() {},
		sendMessage(message, options) {
			messages.push(message);
			if (message.customType === "web-search-content-ready") notifyContentReady({ message, options });
		},
	});
	for (const handler of handlers.session_start ?? []) await handler({}, { sessionManager: { getBranch: () => [] } });
	return {
		messages,
		contentReady,
		search: tools.find(tool => tool.name === "web_search"),
		content: tools.find(tool => tool.name === "get_search_content"),
	};
}

beforeEach(() => {
	clearResults();
	searchResults = [{ title: "Slow", url: slowUrl, description: "Draft value" }];
	pageDelayMs = 150;
	globalThis.fetch = async (input, init) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url.startsWith("https://api.search.brave.com/")) return Response.json({ web: { results: searchResults } });
		if (url.startsWith(brokenUrl)) return new Response("unavailable", { status: 503 });
		if (url === slowUrl) {
			await delay(pageDelayMs, undefined, { signal: init?.signal });
			return new Response("Final value 42, reference R-7.", { headers: { "content-type": "text/plain" } });
		}
		throw new Error("Unexpected fetch: " + url);
	};
});

after(async () => {
	clearResults();
	globalThis.fetch = originalFetch;
	process.env = originalEnv;
	await rm(root, { recursive: true, force: true });
});

test("web_search waits for a delayed page and starts no follow-up turn", async () => {
	const ext = await startExtension({ awaitContent: true });
	const result = await ext.search.execute("call-1", { query: "final value", provider: "brave", includeContent: true });
	assert.notEqual(result.isError, true);
	const { fetchId } = result.details;
	assert.ok(fetchId);
	assert.equal(result.details.fetchUrls, undefined);
	assert.match(result.content[0].text, new RegExp(`Full content for 1 sources is ready as responseId "${fetchId}"`));
	assert.doesNotMatch(result.content[0].text, /Will notify when ready/);

	const page = await ext.content.execute("read", { responseId: fetchId, urlIndex: 0 });
	assert.match(page.content[0].text, /Final value 42, reference R-7\./);
	await delay(50);
	assert.deepEqual(ext.messages.filter(message => message.customType === "web-search-content-ready"), []);
});

test("an awaited search says which pages could not be read", async () => {
	searchResults = [
		{ title: "Slow", url: slowUrl, description: "Draft value" },
		{ title: "Broken", url: brokenUrl, description: "Gone" },
	];
	const ext = await startExtension({ awaitContent: true });
	const result = await ext.search.execute("call-2", { query: "final value", provider: "brave", includeContent: true });
	const { fetchId } = result.details;
	assert.match(result.content[0].text, new RegExp(`Page content was read for 1 of 2 sources and stored as responseId "${fetchId}"\\. Not read: ${brokenUrl}\\.`));
	assert.doesNotMatch(result.content[0].text, /Full content for/);
});

test("many unread pages keep the result inside maxInlineContentChars", async () => {
	searchResults = Array.from({ length: 20 }, (_, i) => ({ title: `Broken ${i}`, url: `${brokenUrl}?article=a-long-page-address-${i}`, description: "Gone" }));
	const ext = await startExtension({ awaitContent: true }, { maxInlineContentChars: 1000 });
	const result = await ext.search.execute("call-5", { query: "final value", provider: "brave", includeContent: true, numResults: 20 });
	const { text } = result.content[0];
	assert.ok(text.length <= 1000, `${text.length} characters`);
	assert.match(text, /Page content was read for 0 of 20 sources/);
});

test("cancelling an awaited search stops the wait", async () => {
	pageDelayMs = 60_000;
	const ext = await startExtension({ awaitContent: true });
	const controller = new AbortController();
	const started = Date.now();
	const pending = ext.search.execute("call-3", { query: "final value", provider: "brave", includeContent: true }, controller.signal);
	setTimeout(() => controller.abort(), 100);
	await assert.rejects(pending, { name: "AbortError" });
	assert.ok(Date.now() - started < 5_000);
	assert.deepEqual(ext.messages.filter(message => message.customType === "web-search-content-ready"), []);
});

test("without the setting, includeContent still fetches in the background and notifies", async () => {
	const ext = await startExtension(undefined);
	const result = await ext.search.execute("call-4", { query: "final value", provider: "brave", includeContent: true });
	assert.match(result.content[0].text, /Content fetching in background as responseId .*Will notify when ready/);
	const { message, options } = await ext.contentReady;
	assert.equal(message.details.fetchId, result.details.fetchId);
	assert.equal(options.triggerTurn, true);
});

test("a webSearch.awaitContent that is not a boolean stops the extension", async () => {
	await assert.rejects(startExtension({ awaitContent: "yes" }), /webSearch\.awaitContent in .* must be a boolean/);
});
