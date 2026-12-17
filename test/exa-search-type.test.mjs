import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const exaModuleUrl = new URL("../exa.ts", import.meta.url).href;

// Each run gets a fresh process, because exa.ts caches web-search.json on first read.
async function runExa(config, { keyed, advancedMissing = false, calls }) {
	const home = await mkdtemp(join(tmpdir(), "pi-web-access-exa-type-"));
	try {
		if (config) await writeFile(join(home, "web-search.json"), JSON.stringify(config));
		const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: home };
		delete env.EXA_API_KEY;
		delete env.EXA_BASE_URL;
		delete env.XDG_CONFIG_HOME;
		if (keyed) env.EXA_API_KEY = "exa-type-key";
		const child = spawnSync(process.execPath, ["--input-type=module"], {
			input: `
				const requests = [];
				globalThis.fetch = async (url, init) => {
					const body = JSON.parse(init.body);
					if (String(url) === "https://api.exa.ai/search") {
						requests.push({ url: String(url), body });
						return Response.json({ results: [] });
					}
					requests.push({ tool: body.params.name, arguments: body.params.arguments });
					if (${advancedMissing} && body.params.name === "web_search_advanced_exa") {
						return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Tool web_search_advanced_exa not found" } });
					}
					const text = body.params.name === "web_search_advanced_exa"
						? JSON.stringify({ results: [{ title: "Post", url: "https://example.org/post", highlights: ["quote"] }] })
						: "Title: Post\\nURL: https://example.org/post\\nText: quote\\n---";
					return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
				};
				const { searchWithExa } = await import(${JSON.stringify(exaModuleUrl)});
				const errors = [];
				for (const args of ${JSON.stringify(calls)}) {
					try { await searchWithExa(...args); errors.push(null); }
					catch (error) { errors.push(error.message); }
				}
				console.log(JSON.stringify({ requests, errors }));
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

test("keyed Exa sends type auto when exaSearchType is not configured", async () => {
	const { requests } = await runExa(null, { keyed: true, calls: [["plain query"]] });
	assert.deepEqual(requests[0].body, {
		query: "plain query",
		type: "auto",
		numResults: 5,
		contents: { highlights: true },
	});
});

test("keyed Exa sends the configured exaSearchType as the search type", async () => {
	const { requests } = await runExa({ exaSearchType: "deep-lite" }, { keyed: true, calls: [["research"]] });
	assert.equal(requests[0].body.type, "deep-lite");
});

test("an invalid exaSearchType fails before any request and names the allowed values", async () => {
	for (const keyed of [true, false]) {
		const { requests, errors } = await runExa({ exaSearchType: "fast" }, { keyed, calls: [["query"]] });
		assert.deepEqual(requests, []);
		assert.match(errors[0], /exaSearchType in .*web-search\.json must be one of auto, lite, deep-lite, deep; got "fast"/);
	}
});

test("keyless Exa sends a configured exaSearchType to the advanced MCP tool", async () => {
	const { requests } = await runExa({ exaSearchType: "lite" }, { keyed: false, calls: [["that week"]] });
	assert.equal(requests.length, 1);
	assert.equal(requests[0].tool, "web_search_advanced_exa");
	assert.equal(requests[0].arguments.type, "lite");
});

test("keyless Exa drops the type when the advanced tool is unavailable, keeping the basic query", async () => {
	const { requests } = await runExa({ exaSearchType: "lite" }, { keyed: false, advancedMissing: true, calls: [["that week"]] });
	assert.deepEqual(requests.map(request => request.tool), ["web_search_advanced_exa", "web_search_exa"]);
	assert.deepEqual(requests[1].arguments, { query: "that week", numResults: 5 });
});

test("keyless Exa without filters or a configured type keeps using the basic MCP tool", async () => {
	const { requests } = await runExa({ exaSearchType: "auto" }, { keyed: false, calls: [["plain"]] });
	assert.deepEqual(requests.map(request => request.tool), ["web_search_exa"]);
});
