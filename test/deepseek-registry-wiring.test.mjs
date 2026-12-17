import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";

const root = await mkdtemp(join(tmpdir(), "pi-deepseek-registry-"));
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_WEB_ACCESS_CACHE_ROOT = root;
process.env.BRAVE_API_KEY = "fixture-key";
delete process.env.BRAVE_BASE_URL;
delete process.env.DEEPSEEK_API_KEY;

const configPath = join(root, "web-search.json");
const baseConfig = {
	workflow: "none",
	maxInlineContentChars: 1000,
	fetchRouting: { providers: ["deepseek"], allowRemoteHostedProviders: true },
};
await writeFile(configPath, JSON.stringify(baseConfig));

const { createWebToolCore, DEFAULT_TOOL_NAMES } = await import("../web-tool-core.ts");

const model = { provider: "fixture", id: "model", api: "fixture-api", contextWindow: 32000, input: ["text"] };
const registry = {
	getProviderAuth: async provider => provider === "deepseek" ? { auth: { apiKey: "pi-key" }, source: "stored credential" } : undefined,
	find: () => model,
	getAvailable: () => [model],
	getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "fixture-key" }),
};
const ctx = { model, scopedModels: [], modelRegistry: registry };

function coreWith(calls) {
	return createWebToolCore({
		settings: {
			toolNames: DEFAULT_TOOL_NAMES,
			enabledTools: { webSearch: true, sourceCheck: true, fetchContent: true, getSearchContent: true },
			maxInlineContentChars: 1000,
			fetchModes: { defaultMode: "readable", allowedModes: ["readable", "raw"] },
		},
		storeFetchedContent() {},
		startBackgroundFetch(urls, proxy, provided, modelRegistry) {
			calls.push({ urls, proxy, modelRegistry });
			return null;
		},
	});
}

beforeEach(async () => {
	await writeFile(configPath, JSON.stringify(baseConfig));
	globalThis.fetch = async input => {
		const url = String(input instanceof Request ? input.url : input);
		if (url.startsWith("https://api.search.brave.com/")) {
			return Response.json({ web: { results: [{ title: "Source", url: "https://example.com/page", description: "SNIPPET" }] } });
		}
		throw new Error(`unexpected fetch ${url}`);
	};
});

test("buildSearchReturn hands pi's model registry to the background fetch", async () => {
	const calls = [];
	const core = coreWith(calls);
	core.buildSearchReturn({
		queryList: ["fixture"],
		results: [{ query: "fixture", answer: "", results: [], error: null, provider: "brave" }],
		urls: ["https://example.com/page"],
		includeContent: true,
		modelRegistry: registry,
	});
	assert.equal(calls.length, 1);
	assert.equal(calls[0].modelRegistry, registry);
	assert.deepEqual(calls[0].urls, ["https://example.com/page"]);
});

test("a web_search with includeContent forwards the extension context's registry", async () => {
	const calls = [];
	const core = coreWith(calls);
	await core.webSearch({ query: "fixture", provider: "brave", includeContent: true }, undefined, { extensionContext: ctx });
	assert.equal(calls.length, 1, "the background fetch was not started");
	assert.equal(calls[0].modelRegistry, registry);
});

test("without an extension context the background fetch gets no registry and keeps the config fallback", async () => {
	const calls = [];
	const core = coreWith(calls);
	await core.webSearch({ query: "fixture", provider: "brave", includeContent: true }, undefined, {});
	assert.equal(calls.length, 1);
	assert.equal(calls[0].modelRegistry, undefined);
});
