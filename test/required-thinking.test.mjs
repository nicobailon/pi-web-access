import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const agentDir = await mkdtemp(join(tmpdir(), "pi-web-access-required-thinking-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

// An Anthropic Messages endpoint that refuses disabled thinking: "required-model" with the message in #790,
// "between-model" with Sonnet 5.5's documented one, and "broken-model" with an unrelated 400.
const refusals = {
	"required-model": "This model requires adaptive thinking. Use thinking: {type: 'adaptive'}.",
	"between-model": 'To turn thinking off on this model, send "thinking": {"type": "between_tools"} instead of {"type": "disabled"}. The model does not think before responding.',
	"broken-model": "prompt is too long",
};
const requests = [];
const server = createServer((request, response) => {
	let raw = "";
	request.on("data", chunk => { raw += chunk; });
	request.on("end", () => {
		const body = JSON.parse(raw);
		requests.push(body);
		if (refusals[body.model] && body.thinking?.type === "disabled") {
			response.writeHead(400, { "content-type": "application/json" });
			response.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: refusals[body.model] } }));
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream" });
		const events = [
			{ type: "message_start", message: { id: "msg", type: "message", role: "assistant", model: body.model, content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Answer." } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
			{ type: "message_stop" },
		];
		response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
	});
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
after(async () => {
	server.close();
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	await rm(agentDir, { recursive: true, force: true });
});

const { answerFromPage } = await import("../page-query.ts");
const { generateSummaryDraft } = await import("../summary-review.ts");
const { rewriteSearchQuery } = await import("../query-rewrite.ts");

// A custom entry that forces adaptive thinking but does not map "off" to null.
const customModel = id => ({
	id, name: id, reasoning: true, input: ["text"], contextWindow: 200_000, maxTokens: 8_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	compat: { forceAdaptiveThinking: true },
	thinkingLevelMap: { low: "low", medium: "medium", high: "high" },
});
const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
runtime.registerProvider("proxy", {
	baseUrl: `http://127.0.0.1:${server.address().port}`,
	apiKey: "test-key",
	api: "anthropic-messages",
	models: ["required-model", "between-model", "broken-model", "optional-model"].map(customModel),
});
const modelRegistry = new ModelRegistry(runtime);

function contextFor(id) {
	requests.length = 0;
	return { model: modelRegistry.find("proxy", id), modelRegistry, scopedModels: [] };
}
const sentThinking = () => requests.map(body => [body.thinking?.type, body.output_config?.effort]);
const ask = ctx => answerFromPage({ question: "Q?", pageText: "Content", sourceUrl: "https://example.com" }, ctx);

test("answer mode retries with adaptive thinking when the model refuses to disable it", async () => {
	const result = await ask(contextFor("required-model"));
	assert.equal(result.text, "Answer.");
	assert.deepEqual(sentThinking(), [["disabled", undefined], ["adaptive", "low"]]);
});

test("answer mode retries when the refusal does not mention adaptive thinking", async () => {
	await ask(contextFor("between-model"));
	assert.deepEqual(sentThinking(), [["disabled", undefined], ["adaptive", "low"]]);
});

test("answer mode does not retry a 400 about something else", async () => {
	await assert.rejects(ask(contextFor("broken-model")), /prompt is too long/);
	assert.deepEqual(sentThinking(), [["disabled", undefined]]);
});

test("answer mode keeps thinking off for an adaptive model that can disable it", async () => {
	await ask(contextFor("optional-model"));
	assert.deepEqual(sentThinking(), [["disabled", undefined]]);
});

const summarize = (ctx, selector) => generateSummaryDraft(
	[{ query: "q", answer: "Answer.", results: [], error: null, provider: "p" }],
	ctx,
	undefined,
	selector,
	undefined,
	undefined,
	undefined,
	undefined,
	{ preferredFallback: false },
);
const rewrite = (ctx, selector) => rewriteSearchQuery("q", ctx, new AbortController().signal, selector);

test("summaries and query rewrites retry when no thinking level is configured", async () => {
	const summary = await summarize(contextFor("required-model"), "proxy/required-model");
	assert.equal(summary.meta.fallbackUsed, false, summary.meta.fallbackReason);
	assert.deepEqual(sentThinking(), [["disabled", undefined], ["adaptive", "low"]]);

	assert.equal(await rewrite(contextFor("required-model"), "proxy/required-model"), "Answer.");
	assert.deepEqual(sentThinking(), [["disabled", undefined], ["adaptive", "low"]]);
});

test("a configured thinking level is sent as is", async () => {
	const summary = await summarize(contextFor("required-model"), "proxy/required-model:off");
	assert.equal(summary.meta.fallbackUsed, true);
	assert.deepEqual(sentThinking(), [["disabled", undefined]]);

	await assert.rejects(rewrite(contextFor("required-model"), "proxy/required-model:off"));
	assert.deepEqual(sentThinking(), [["disabled", undefined]]);

	await rewrite(contextFor("required-model"), "proxy/required-model:high");
	assert.deepEqual(sentThinking(), [["adaptive", "high"]]);
});
