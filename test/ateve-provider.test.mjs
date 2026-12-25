import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { isAteveAvailable, parseAteveMcpSearchText, searchWithAteve } from "../ateve.ts";

const originalFetch = globalThis.fetch;
const originalApiKey = process.env.ATEVE_API_KEY;

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalApiKey === undefined) delete process.env.ATEVE_API_KEY;
	else process.env.ATEVE_API_KEY = originalApiKey;
});

describe("ateve provider", () => {
	test("is always available via keyless hosted MCP", () => {
		delete process.env.ATEVE_API_KEY;
		assert.equal(isAteveAvailable(), true);
	});

	test("uses keyless hosted MCP (ateve_web_search) when ATEVE_API_KEY is unset", async () => {
		delete process.env.ATEVE_API_KEY;
		let seenUrl = "";
		let seenInit = null;

		globalThis.fetch = async (url, init) => {
			seenUrl = String(url);
			seenInit = init;
			return new Response(
				JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					result: {
						content: [
							{
								type: "text",
								text: [
									"Title: Ateve Docs",
									"URL: https://docs.ateve.ai/get-started/mcp",
									"Published: 2026-12-24",
									"Snippet: Keyless hosted MCP endpoint for AI agents.",
									"",
									"---",
									"",
									"Title: Unsafe",
									"URL: file:///etc/passwd",
									"Snippet: should be filtered",
								].join("\n"),
							},
						],
					},
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		};

		const res = await searchWithAteve("ateve mcp", { numResults: 3 });
		assert.equal(seenUrl, "https://mcp.ateve.ai/mcp?client=pi-web-access");
		assert.equal(seenInit.method, "POST");
		const parsedBody = JSON.parse(seenInit.body);
		assert.equal(parsedBody.method, "tools/call");
		assert.deepEqual(parsedBody.params, {
			name: "ateve_web_search",
			arguments: { query: "ateve mcp", max_results: 3 },
		});
		assert.equal(res.results.length, 1);
		assert.equal(res.results[0].title, "Ateve Docs");
		assert.equal(res.results[0].url, "https://docs.ateve.ai/get-started/mcp");
		assert.equal(res.results[0].snippet, "Keyless hosted MCP endpoint for AI agents.");
	});

	test("uses REST API with Bearer auth and redacts echoed key when ATEVE_API_KEY is set", async () => {
		process.env.ATEVE_API_KEY = "ateve_secret_key_123";
		let seenUrl = "";
		let seenHeaders = null;

		globalThis.fetch = async (url, init) => {
			seenUrl = String(url);
			seenHeaders = init.headers;
			return new Response(
				JSON.stringify({
					results: [
						{ title: "Bad url", url: "https://evil.example/ateve_secret_key_123", snippet: "leak" },
						{ title: "Good ateve_secret_key_123", url: "https://ateve.ai/", snippet: "snippet" },
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		};

		const res = await searchWithAteve("ateve search", { numResults: 5 });
		assert.equal(seenUrl, "https://api.ateve.ai/v1/search");
		assert.equal(seenHeaders.Authorization, "Bearer ateve_secret_key_123");
		assert.equal(res.results.length, 1);
		assert.equal(res.results[0].url, "https://ateve.ai/");
		assert.ok(!res.results[0].title.includes("ateve_secret_key_123"));
	});

	test("handles empty keyless MCP results cleanly", () => {
		assert.deepEqual(parseAteveMcpSearchText("No search results found.", 5), []);
	});
});
