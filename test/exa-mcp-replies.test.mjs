import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const searchUrl = new URL("../gemini-search.ts", import.meta.url).href;

// Captured from https://mcp.exa.ai/mcp without a key after a few calls in a row (issue #638).
const rateLimitedBody = `event: message\ndata: ${JSON.stringify({
	result: {
		_meta: { "ai.exa/rateLimited": true },
		content: [{ type: "text", text: "You've hit Exa's free MCP rate limit. To continue using without limits, create your own Exa API key.\n\nFix: Create API key at https://dashboard.exa.ai/api-keys , and then update Exa MCP URL to this https://mcp.exa.ai/mcp?exaApiKey=YOUR_EXA_API_KEY" }],
	},
	jsonrpc: "2.0",
	id: 1,
})}\n`;

function mcpBody(text) {
	return `event: message\ndata: ${JSON.stringify({ result: { content: [{ type: "text", text }] }, jsonrpc: "2.0", id: 1 })}\n`;
}

const onlyExa = { webSearch: { allowedProviders: ["exa"] } };

// Captured from https://mcp.exa.ai/mcp without a key, more than three calls in one second.
const tooManyRequestsBody = JSON.stringify({
	jsonrpc: "2.0",
	error: { code: -32000, message: "You've hit Exa's free MCP rate limit. Create a free Exa account to get your own usage allowance and rate limits. No payment method required.\n\nFix: Create API key at https://dashboard.exa.ai/api-keys , then either:\n- Set the header: Authorization: Bearer YOUR_EXA_API_KEY\n- Or use the URL: https://mcp.exa.ai/mcp?exaApiKey=YOUR_EXA_API_KEY" },
	id: 1,
});

function tooManyRequests(retryAfter) {
	return { status: 429, body: tooManyRequestsBody, headers: retryAfter === undefined ? {} : { "retry-after": String(retryAfter) } };
}

const ownKeyHint = /Exa: Exa's free MCP search hit its rate limit\. Try again later, or set exaApiKey in \S+web-search\.json or EXA_API_KEY to use your own key\. Get a key at https:\/\/dashboard\.exa\.ai\/api-keys$/m;

// Keyless search where Exa MCP calls get `body`, or the listed replies in turn (the last one
// repeats); Brave (keyed) answers with one result.
function exaSearch(body, { config = onlyExa, options = {}, cancelAfterFirstReply = false, timeLimitMs = 60_000 } = {}) {
	const replies = Array.isArray(body) ? body : [{ status: 200, body, headers: { "content-type": "text/event-stream" } }];
	const home = mkdtempSync(join(tmpdir(), "pi-web-access-exa-mcp-"));
	writeFileSync(join(home, "web-search.json"), JSON.stringify(config));
	const env = { ...process.env, PI_CODING_AGENT_DIR: home, XDG_CONFIG_HOME: "", HOME: join(home, "home"), USERPROFILE: join(home, "home"), BRAVE_API_KEY: "brave-test-key" };
	delete env.EXA_API_KEY;
	const child = spawnSync(process.execPath, ["--input-type=module"], {
		input: `
			const calls = [];
			const callTimes = [];
			const cancel = new AbortController();
			const realTimeout = AbortSignal.timeout;
			AbortSignal.timeout = ms => realTimeout.call(AbortSignal, ms === 60_000 ? ${timeLimitMs} : ms);
			globalThis.fetch = async (url) => {
				if (${cancelAfterFirstReply}) setTimeout(() => cancel.abort(), 20);
				const target = String(url);
				calls.push(target.includes("mcp.exa.ai") ? new URL(target).searchParams.get("tools") : "brave");
				callTimes.push(performance.now());
				const replies = ${JSON.stringify(replies)};
				const reply = replies[Math.min(calls.filter(call => call !== "brave").length, replies.length) - 1];
				return target.includes("mcp.exa.ai")
					? new Response(reply.body, { status: reply.status, headers: reply.headers })
					: new Response(JSON.stringify({ web: { results: [{ title: "B", url: "https://example.com/b", description: "brave" }] } }), { status: 200 });
			};
			const { search } = await import(${JSON.stringify(searchUrl)});
			try {
				const response = await search("q", { provider: "auto", signal: cancel.signal, ...${JSON.stringify(options)} });
				console.log(JSON.stringify({ response, calls, callTimes }));
			} catch (error) {
				console.log(JSON.stringify({ error: String(error), calls, callTimes }));
			}
		`,
		encoding: "utf8",
		env,
	});
	assert.equal(child.status, 0, child.stderr);
	return JSON.parse(child.stdout.trim());
}

const unreadableBody = mcpBody("Something unexpected happened");

test("a rate-limited Exa MCP reply is reported as an Exa rate limit, not as no provider configured", () => {
	const { error } = exaSearch(rateLimitedBody);
	assert.match(error, ownKeyHint);
	assert.doesNotMatch(error, /No search provider available/);
});

test("an Exa MCP reply without results is reported with what Exa sent", () => {
	const { error } = exaSearch(unreadableBody);
	assert.match(error, /Exa: Exa MCP returned no parseable results: Something unexpected happened/);
});

test("search routing moves past a rate-limited or unreadable Exa MCP reply on quota or invalid-response", () => {
	for (const [body, kind] of [[rateLimitedBody, "quota"], [unreadableBody, "invalid-response"]]) {
		const { response } = exaSearch(body, { config: { searchRouting: { providers: ["exa", "brave"], fallbackOn: [kind] } } });
		assert.equal(response?.provider, "brave", kind);
	}
});

test("an unreadable filtered Exa MCP reply is not retried without the filters", () => {
	const { error, calls } = exaSearch(unreadableBody, { options: { domainFilter: ["example.com"] } });
	assert.match(error, /Exa MCP returned no parseable results/);
	assert.deepEqual(calls, ["web_search_advanced_exa"]);
});

test("an Exa MCP reply with zero results is an empty result, not an error", () => {
	const { response } = exaSearch(mcpBody(JSON.stringify({ results: [] })), { options: { domainFilter: ["example.com"] } });
	assert.deepEqual({ provider: response.provider, results: response.results }, { provider: "exa", results: [] });
});

test("a keyless Exa search refused by the per-second limit waits as asked and is sent again", () => {
	const found = mcpBody("Title: Exa\nURL: https://exa.ai/\nText: found");
	const ok = { status: 200, body: found, headers: { "content-type": "text/event-stream" } };
	const { response, calls } = exaSearch([tooManyRequests(0), tooManyRequests(0), ok]);
	assert.equal(response.provider, "exa");
	assert.equal(response.results[0].url, "https://exa.ai/");
	assert.deepEqual(calls, ["web_search_exa", "web_search_exa", "web_search_exa"]);
});

test("a keyless Exa search is sent again only after the wait Exa asked for", () => {
	const ok = { status: 200, body: mcpBody("Title: Exa\nURL: https://exa.ai/\nText: found"), headers: { "content-type": "text/event-stream" } };
	const { response, callTimes } = exaSearch([tooManyRequests(1), ok]);
	assert.equal(response.provider, "exa");
	assert.equal(callTimes.length, 2);
	const waited = callTimes[1] - callTimes[0];
	assert.ok(waited >= 1000, `waited ${waited} ms`);
});

test("a keyless Exa search whose time limit ends during the wait fails as a timeout, not a cancel", () => {
	const { error, calls } = exaSearch([tooManyRequests(2)], { timeLimitMs: 100 });
	assert.match(error, /aborted due to timeout/);
	assert.deepEqual(calls, ["web_search_exa"]);
	const { response } = exaSearch([tooManyRequests(2)], { timeLimitMs: 100, config: { searchRouting: { providers: ["exa", "brave"], fallbackOn: ["network"] } } });
	assert.equal(response?.provider, "brave");
});

test("a keyless Exa search still refused after two more tries says where to get a key", () => {
	const { error, calls } = exaSearch([tooManyRequests(0)]);
	assert.match(error, ownKeyHint);
	assert.equal(calls.length, 3);
});

test("a keyless Exa search is not sent again when the limit lifts in hours or names no wait", () => {
	for (const refusal of [tooManyRequests(3600), tooManyRequests()]) {
		const { error, calls } = exaSearch([refusal]);
		assert.match(error, ownKeyHint);
		assert.deepEqual(calls, ["web_search_exa"]);
	}
});

test("a keyless Exa search cancelled while it waits is not sent again", () => {
	const { error, calls } = exaSearch([tooManyRequests(2)], { cancelAfterFirstReply: true });
	assert.match(error, /abort/i);
	assert.deepEqual(calls, ["web_search_exa"]);
});

test("a rate-limited filtered Exa MCP search is not sent again as an unfiltered one", () => {
	for (const refusal of [[tooManyRequests(3600)], rateLimitedBody]) {
		const { error, calls } = exaSearch(refusal, { options: { domainFilter: ["example.com"] } });
		assert.match(error, ownKeyHint);
		assert.deepEqual(calls, ["web_search_advanced_exa"]);
	}
});

test("search routing moves past an Exa MCP 429 on quota", () => {
	const { response } = exaSearch([tooManyRequests(3600)], { config: { searchRouting: { providers: ["exa", "brave"], fallbackOn: ["quota"] } } });
	assert.equal(response?.provider, "brave");
});
