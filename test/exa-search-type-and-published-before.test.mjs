import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const exaModuleUrl = new URL("../exa.ts", import.meta.url).href;

async function keyedRequestsFor(calls) {
	const home = await mkdtemp(join(tmpdir(), "pi-web-access-exa-type-"));
	try {
		const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: home, EXA_API_KEY: "exa-type-key" };
		delete env.EXA_BASE_URL;
		delete env.XDG_CONFIG_HOME;
		const child = spawnSync(process.execPath, ["--input-type=module"], {
			input: `
				const requests = [];
				globalThis.fetch = async (url, init) => {
					requests.push({ url: String(url), body: JSON.parse(init.body) });
					return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { "content-type": "application/json" } });
				};
				const { searchWithExa } = await import(${JSON.stringify(exaModuleUrl)});
				const responses = [];
				for (const args of ${JSON.stringify(calls)}) {
					try { responses.push(await searchWithExa(...args)); }
					catch (error) { responses.push({ error: error.message }); }
				}
				console.log(JSON.stringify({ requests, responses }));
			`,
			encoding: "utf8",
			env,
		});
		assert.equal(child.status, 0, child.stderr);
		return JSON.parse(child.stdout.trim());
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

test("keyed Exa sends the default auto type and no end date when neither new option is set", async () => {
	const { requests } = await keyedRequestsFor([["plain query"]]);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].url, "https://api.exa.ai/search");
	assert.deepEqual(requests[0].body, {
		query: "plain query",
		type: "auto",
		numResults: 5,
		contents: { highlights: true },
	});
	assert.equal(Object.hasOwn(requests[0].body, "endPublishedDate"), false);
});

test("keyed Exa forwards searchType as the search type", async () => {
	const { requests } = await keyedRequestsFor([["lite query", { searchType: "lite" }], ["research", { searchType: "deep-lite" }]]);
	assert.deepEqual(requests.map(({ body }) => body.type), ["lite", "deep-lite"]);
	for (const { body } of requests) {
		assert.equal(Object.hasOwn(body, "endPublishedDate"), false);
	}
});

test("keyed Exa forwards publishedBefore as endPublishedDate, unchanged, beside a start date", async () => {
	// The recency floor tracks the real clock, so the ceiling must be computed relative to it:
	// a fixed past date would eventually fall behind the floor and trip the inversion refusal.
	const publishedBefore = new Date(Date.now() + 7 * 86_400_000).toISOString();
	const { requests } = await keyedRequestsFor([["what happened that week", { publishedBefore, recencyFilter: "week" }]]);
	const { startPublishedDate, ...body } = requests[0].body;
	assert.ok(Number.isFinite(Date.parse(startPublishedDate)), `startPublishedDate was ${startPublishedDate}`);
	assert.deepEqual(body, {
		query: "what happened that week",
		type: "auto",
		numResults: 5,
		endPublishedDate: publishedBefore,
		contents: { highlights: true },
	});
});

test("keyed Exa forwards publishedAfter as startPublishedDate, alone and as a window with the ceiling", async () => {
	const { requests } = await keyedRequestsFor([
		["window floor only", { publishedAfter: "2026-12-08T00:00:00.000Z" }],
		["whole window", { publishedAfter: "2026-12-08", publishedBefore: "2026-12-10T23:59:59.000Z" }],
	]);
	assert.deepEqual(requests[0].body, {
		query: "window floor only",
		type: "auto",
		numResults: 5,
		startPublishedDate: "2026-12-08T00:00:00.000Z",
		contents: { highlights: true },
	});
	assert.equal(requests[1].body.startPublishedDate, "2026-12-08");
	assert.equal(requests[1].body.endPublishedDate, "2026-12-10T23:59:59.000Z");
});

test("keyed Exa refuses two floors or an inverted window before sending anything", async () => {
	const { requests, responses } = await keyedRequestsFor([
		["two floors", { publishedAfter: "2026-12-08T00:00:00.000Z", recencyFilter: "week" }],
		["inverted", { publishedAfter: "2026-12-10T00:00:00.000Z", publishedBefore: "2026-12-08T00:00:00.000Z" }],
		["recency below the ceiling", { recencyFilter: "week", publishedBefore: "2020-01-01" }],
	]);
	assert.equal(requests.length, 0);
	assert.match(responses[0].error, /recencyFilter; pass one, not both/);
	assert.match(responses[1].error, /is later than publishedBefore/);
	assert.match(responses[2].error, /recencyFilter \(week\) starts later than publishedBefore/);
});

test("keyed Exa keeps a date-only publishedBefore as given rather than inventing a time of day", async () => {
	const { requests } = await keyedRequestsFor([["dated", { publishedBefore: "2026-12-10" }]]);
	assert.equal(requests[0].body.endPublishedDate, "2026-12-10");
});

test("keyed Exa rejects an unparseable, non-ISO, or impossible publishedBefore before spending a request", async () => {
	const { requests, responses } = await keyedRequestsFor([
		["typo", { publishedBefore: "2026-13-45" }],
		["prose", { publishedBefore: "last friday" }],
		["slashed", { publishedBefore: "12/10/2026" }],
		["floor typo", { publishedAfter: "2026-13-45" }],
		["february overflow", { publishedBefore: "2026-02-30" }],
		["non-leap february 29", { publishedAfter: "2025-02-29" }],
	]);
	assert.equal(requests.length, 0);
	for (const response of responses) {
		assert.match(response.error, /published(After|Before) must be an ISO 8601 date/);
	}
});

test("keyed Exa accepts a leap-day and a 31st that exist", async () => {
	const { requests } = await keyedRequestsFor([
		["leap day", { publishedAfter: "2024-02-29", publishedBefore: "2024-03-31" }],
	]);
	assert.equal(requests[0].body.startPublishedDate, "2024-02-29");
	assert.equal(requests[0].body.endPublishedDate, "2024-03-31");
});

test("keyed Exa accepts a full ISO date-time with an offset", async () => {
	const { requests } = await keyedRequestsFor([["offset", { publishedBefore: "2026-12-10T23:59:59-05:00" }]]);
	assert.equal(requests[0].body.endPublishedDate, "2026-12-10T23:59:59-05:00");
});

async function keylessRequestsFor(query, options, { advancedMissing = false } = {}) {
	const home = await mkdtemp(join(tmpdir(), "pi-web-access-exa-type-mcp-"));
	try {
		const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: home };
		delete env.EXA_API_KEY;
		delete env.EXA_BASE_URL;
		delete env.XDG_CONFIG_HOME;
		const child = spawnSync(process.execPath, ["--input-type=module"], {
			input: `
				const requests = [];
				globalThis.fetch = async (url, init) => {
					const body = JSON.parse(init.body);
					requests.push({ tool: body.params.name, arguments: body.params.arguments });
					if (${advancedMissing} && body.params.name === "web_search_advanced_exa") {
						return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Tool web_search_advanced_exa not found" } }), { status: 200 });
					}
					const text = body.params.name === "web_search_advanced_exa"
						? JSON.stringify({ results: [{ title: "Post", url: "https://example.org/post", highlights: ["quote"] }] })
						: "Title: Post\\nURL: https://example.org/post\\nText: quote\\n---";
					return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } }), { status: 200 });
				};
				const { searchWithExa } = await import(${JSON.stringify(exaModuleUrl)});
				let error = null;
				try { await searchWithExa(${JSON.stringify(query)}, ${JSON.stringify(options)}); }
				catch (err) { error = err.message; }
				console.log(JSON.stringify({ requests, error }));
			`,
			encoding: "utf8",
			env,
		});
		assert.equal(child.status, 0, child.stderr);
		return JSON.parse(child.stdout.trim());
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

test("keyless Exa sends the window and the type to the advanced MCP tool on their own", async () => {
	const { requests } = await keylessRequestsFor("that week", {
		searchType: "deep-lite",
		publishedAfter: "2026-12-08",
		publishedBefore: "2026-12-10T23:59:59.000Z",
	});
	assert.equal(requests.length, 1);
	assert.equal(requests[0].tool, "web_search_advanced_exa");
	assert.equal(requests[0].arguments.type, "deep-lite");
	assert.equal(requests[0].arguments.startPublishedDate, "2026-12-08");
	assert.equal(requests[0].arguments.endPublishedDate, "2026-12-10T23:59:59.000Z");
});

test("keyless Exa drops both options when the advanced tool is unavailable, keeping the basic query", async () => {
	const { requests } = await keylessRequestsFor("that week", { searchType: "lite" }, { advancedMissing: true });
	assert.deepEqual(requests.map(request => request.tool), ["web_search_advanced_exa", "web_search_exa"]);
	assert.deepEqual(requests[1].arguments, { query: "that week", numResults: 5 });
});

test("keyless Exa rejects an invalid publishedBefore before calling any MCP tool", async () => {
	const { requests, error } = await keylessRequestsFor("that week", { publishedBefore: "2026-13-45" });
	assert.deepEqual(requests, []);
	assert.match(error, /publishedBefore must be an ISO 8601 date/);
});
