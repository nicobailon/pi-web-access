import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { after, beforeEach, test } from "node:test";
import { streamSimple as codexStreamSimple } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const agentDir = await mkdtemp(join(tmpdir(), "pi-web-access-openai-provider-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const originalFetch = globalThis.fetch;
after(async () => {
	globalThis.fetch = originalFetch;
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	await rm(agentDir, { recursive: true, force: true });
});

const { searchWithOpenAI, searchWithCurrentModelOpenAI } = await import("../openai-search.ts");

// A provider like CortexKit in vault mode: Pi's registry holds only a marker, and the
// provider's own stream handler sends the real token.
const MARKER = "vault-marker";
const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } })).toString("base64url");
const REAL_TOKEN = `e30.${claims}.sig`;
const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
runtime.registerProvider("openai-codex", {
	baseUrl: "https://chatgpt.com/backend-api",
	apiKey: MARKER,
	api: "openai-codex-responses",
	streamSimple: (model, context, options) => codexStreamSimple(model, context, { ...options, apiKey: REAL_TOKEN }),
	models: [{ id: "gpt-6-luna", name: "Luna", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 8_000 }],
});
const modelRegistry = new ModelRegistry(runtime);
const ctx = { modelRegistry, model: undefined, sessionManager: undefined };

const sse = (...events) => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
const searchCall = { type: "response.output_item.done", item: { type: "web_search_call", id: "ws", status: "completed", action: { type: "search", sources: [{ url: "https://source.example/a", title: "Source A" }] } } };
const answer = { type: "response.output_item.done", item: { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "The answer.", annotations: [] }] } };
const completed = { type: "response.completed", response: { id: "r", status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } };

let requests;
let reply;
beforeEach(() => {
	requests = [];
	reply = () => sse(searchCall, answer, completed);
	globalThis.fetch = async (url, init) => {
		const headers = new Headers(init.headers);
		const raw = Buffer.from(init.body);
		const body = JSON.parse(headers.get("content-encoding") === "zstd" ? zstdDecompressSync(raw).toString() : raw.toString());
		requests.push({ url: String(url), authorization: headers.get("authorization"), body });
		if (![`Bearer ${REAL_TOKEN}`, "Bearer sk-real"].includes(headers.get("authorization"))) return new Response('{"detail":"Unauthorized"}', { status: 401 });
		return reply(init);
	};
});

test("hosted search runs through a provider that sends its own requests, never with the registry marker", async () => {
	const result = await searchWithOpenAI("what changed", {}, ctx);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].authorization, `Bearer ${REAL_TOKEN}`);
	assert.deepEqual(requests[0].body.tools, [{ type: "web_search" }]);
	assert.equal(requests[0].body.tool_choice, "required");
	assert.equal(result.answer, "The answer.");
	assert.deepEqual(result.results.map((r) => r.url), ["https://source.example/a"]);
});

test("the current-model path uses the same provider", async () => {
	const result = await searchWithCurrentModelOpenAI("what changed", {}, { ...ctx, model: modelRegistry.find("openai-codex", "gpt-6-luna") });
	assert.equal(requests.length, 1);
	assert.equal(requests[0].authorization, `Bearer ${REAL_TOKEN}`);
	assert.equal(result.answer, "The answer.");
});

test("a reply without a web search call is a failure", async () => {
	reply = () => sse(answer, completed);
	await assert.rejects(searchWithOpenAI("q", {}, ctx), /no web_search_call/);
});

test("a provider that handles only Chat Completions keeps the direct Responses request", async () => {
	const chatRuntime = await ModelRuntime.create({ authPath: join(agentDir, "chat-auth.json"), modelsPath: null, refreshOnCreate: false });
	let handled = 0;
	chatRuntime.registerProvider("openai", {
		baseUrl: "https://api.openai.com/v1",
		apiKey: "sk-real",
		api: "openai-completions",
		streamSimple: () => { handled += 1; throw new Error("a chat handler can't run hosted search"); },
		models: [{ id: "gpt-6-luna", name: "Luna", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 8_000 }],
	});
	const result = await searchWithOpenAI("what changed", {}, { ...ctx, modelRegistry: new ModelRegistry(chatRuntime) });
	assert.equal(handled, 0);
	assert.deepEqual(requests.map((r) => r.url), ["https://api.openai.com/v1/responses"]);
	assert.equal(requests[0].authorization, "Bearer sk-real");
	assert.equal(result.answer, "The answer.");
});

test("an HTTP error keeps its status for routing", async () => {
	reply = () => new Response('{"error":{"message":"slow down"}}', { status: 429 });
	await assert.rejects(searchWithOpenAI("q", {}, ctx), /^Error: OpenAI API error 429:/);
	assert.equal(requests.length, 1, "Pi's own retries are off");
});

test("cancelling reads as Aborted", async () => {
	const controller = new AbortController();
	reply = (init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
	const search = searchWithOpenAI("q", { signal: controller.signal }, ctx);
	setTimeout(() => controller.abort(), 20);
	await assert.rejects(search, /^Error: Aborted$/);
});
