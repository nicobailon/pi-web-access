import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runToolCall } from "@earendil-works/pi-agent-core";

import initializeExtension from "../index.ts";
import { parseStringifiedArrays } from "../tool-arguments.ts";

const indexUrl = new URL("../index.ts", import.meta.url).href;

test("JSON-string arrays become arrays; other values are untouched", () => {
	const args = { provider: '["parallel-mcp"]', queries: '["a", "b"]', domainFilter: "example.com", numResults: 8 };
	assert.deepEqual(parseStringifiedArrays(args, ["provider", "queries", "domainFilter"]), {
		provider: ["parallel-mcp"], queries: ["a", "b"], domainFilter: "example.com", numResults: 8,
	});
	assert.equal(parseStringifiedArrays({ provider: "exa" }, ["provider"]).provider, "exa");
	assert.throws(() => parseStringifiedArrays({ provider: "[not json" }, ["provider"]), /provider must be an array of strings; the given value is not valid JSON/);
	assert.equal(parseStringifiedArrays({ provider: "[1, 2]" }, ["provider"]).provider, "[1, 2]");
	const unchanged = { query: "x" };
	assert.equal(parseStringifiedArrays(unchanged, ["provider"]), unchanged);
});

test("web_search repairs stringified queries but leaves the provider string for the provider parser", () => {
	const home = mkdtempSync(join(tmpdir(), "pi-web-access-args-"));
	const result = spawnSync(process.execPath, ["--input-type=module"], {
		input: `
			const tools = [];
			(await import(${JSON.stringify(indexUrl)})).default({ registerTool(t) { tools.push(t); }, registerCommand() {}, registerShortcut() {}, on() {} });
			const search = tools.find((t) => t.name === "web_search");
			console.log(JSON.stringify(search.prepareArguments({ provider: '["parallel-mcp"]', queries: '["q"]' })));
		`,
		encoding: "utf8",
		env: { ...process.env, PI_CODING_AGENT_DIR: home, XDG_CONFIG_HOME: "", HOME: join(home, "home"), USERPROFILE: join(home, "home") },
	});
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout.trim().split("\n").pop()), { provider: '["parallel-mcp"]', queries: ["q"] });
});

test("web_search requires queries, still takes a query string, and names the shape when neither arrives", async () => {
	const tools = [];
	initializeExtension({ registerTool(t) { tools.push(t); }, registerCommand() {}, registerShortcut() {}, on() {} });
	const search = tools.find((t) => t.name === "web_search");
	assert.deepEqual(search.parameters.required, ["queries"]);
	assert.equal(search.parameters.properties.query, undefined);
	// Pi's own pipeline: prepareArguments, schema validation, then execute, which here returns the arguments it got.
	const echo = { ...search, execute: async (_id, args) => ({ content: [{ type: "text", text: JSON.stringify(args) }], details: {} }) };
	const call = async (args) => {
		const { result, isError } = await runToolCall({ type: "toolCall", id: "c", name: "web_search", arguments: args }, { context: { messages: [], tools: [echo] }, tools: [echo] });
		return { isError, text: result.content[0].text };
	};
	assert.deepEqual(await call({ query: "pi docs", provider: "exa" }), { isError: false, text: '{"provider":"exa","queries":["pi docs"]}' });
	assert.deepEqual(await call({ query: '["a", "b"]', queries: [] }), { isError: false, text: '{"queries":["a","b"]}' });
	assert.deepEqual(await call({ provider: "exa", proxy: "" }), {
		isError: true,
		text: 'Error: No query provided (received parameters: provider, proxy). Send queries as an array of non-empty strings, e.g. {"queries":["first angle","second angle"]}.',
	});
	assert.equal((await call({ queries: ["  "] })).text.startsWith("Error: No usable query (received parameters: queries)."), true);
});

test("a call Pi refuses before it runs shows its error, not a search or content status line", async () => {
	const tools = [];
	initializeExtension({ registerTool(t) { tools.push(t); }, registerCommand() {}, registerShortcut() {}, on() {} });
	const theme = { fg: (color, text) => `<${color}>${text}`, bold: (text) => text, bg: (_color, text) => text };
	for (const [name, args, expected] of [
		["web_search", {}, "<error>Error: No query provided (received parameters: none)."],
		["web_search", { queries: ["q"], numResults: 50 }, '<error>Validation failed for tool "web_search":'],
		["get_search_content", {}, '<error>Validation failed for tool "get_search_content":'],
	]) {
		const { result, isError } = await runToolCall({ type: "toolCall", id: "c", name, arguments: args }, { context: { messages: [], tools }, tools });
		assert.equal(isError, true);
		const tool = tools.find((t) => t.name === name);
		const rendered = tool.renderResult(result, { expanded: false, isPartial: false }, theme, { args, isError }).render(200).join("\n");
		assert.equal(rendered.startsWith(expected), true, rendered);
		assert.equal(/undefined|<success>/.test(rendered), false, rendered);
	}
});
