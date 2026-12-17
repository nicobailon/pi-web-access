import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { findModelWithProviderRouting } from "../summary-model-scope.ts";
import { generateSummaryDraft, resolveThinkingLevel, SUMMARY_GENERATION_DEADLINE_MS } from "../summary-review.ts";

const indexUrl = new URL("../index.ts", import.meta.url).href;
const indexSrc = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const readmeSrc = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const summarySrc = readFileSync(new URL("../summary-review.ts", import.meta.url), "utf8");
const queryRewriteSrc = readFileSync(new URL("../query-rewrite.ts", import.meta.url), "utf8");

function summaryContext(scopedModels = []) {
	const model = { provider: "anthropic", id: "claude-haiku-4-5" };
	return {
		modelRegistry: {
			find: () => model,
			getAvailable: () => [model],
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }),
		},
		scopedModels,
	};
}

const summaryResults = [{
	query: "test query",
	answer: "A test answer.",
	results: [{ title: "Test source", url: "https://example.com" }],
	error: null,
	provider: "test",
}];

test("never-settling summary completion returns a deterministic deadline fallback", async () => {
	let completionSignal;
	const neverSettles = new Promise(() => {});
	const startedAt = Date.now();
	const result = await generateSummaryDraft(
		summaryResults,
		summaryContext(),
		undefined,
		undefined,
		undefined,
		(_model, _request, options) => {
			completionSignal = options.signal;
			return neverSettles;
		},
		20,
	);

	assert.ok(Date.now() - startedAt < 500);
	assert.equal(result.meta.fallbackUsed, true);
	assert.equal(result.meta.fallbackReason, "summary-generation-timeout");
	assert.equal(result.meta.phase, "deterministic-fallback");
	assert.equal(completionSignal.aborted, true);
});

test("model resolution errors after the deadline return timeout fallback", async () => {
	const context = summaryContext();
	context.modelRegistry.getApiKeyAndHeaders = async () => {
		await new Promise(resolve => setTimeout(resolve, 30));
		throw new Error("late auth failure");
	};

	const result = await generateSummaryDraft(
		summaryResults,
		context,
		undefined,
		undefined,
		undefined,
		undefined,
		10,
	);

	assert.equal(result.meta.fallbackUsed, true);
	assert.equal(result.meta.fallbackReason, "summary-generation-timeout");
	assert.equal(result.meta.phase, "deterministic-fallback");
});

test("caller abort takes precedence over a pending summary completion", async () => {
	const controller = new AbortController();
	const neverSettles = new Promise(() => {});
	setTimeout(() => controller.abort(), 10);

	await assert.rejects(
		() => generateSummaryDraft(
			summaryResults,
			summaryContext(),
			controller.signal,
			undefined,
			undefined,
			() => neverSettles,
			1000,
		),
		/Aborted/,
	);
});

test("summary generation only uses models in the host's resolved scope", async () => {
	const completeWith = calls => () => {
		calls.push(1);
		return Promise.resolve({ stopReason: "stop", content: [{ type: "text", text: "Scoped summary" }] });
	};
	const outOfScope = [];
	const excluded = await generateSummaryDraft(summaryResults, summaryContext([{ model: { provider: "openai-codex", id: "gpt-5.6-luna" } }]), undefined, undefined, undefined, completeWith(outOfScope), 1000);
	assert.equal(outOfScope.length, 0);
	assert.equal(excluded.meta.fallbackUsed, true);

	const inScope = [];
	const included = await generateSummaryDraft(summaryResults, summaryContext([{ model: { provider: "anthropic", id: "claude-haiku-4-5" } }]), undefined, undefined, undefined, completeWith(inScope), 1000);
	assert.equal(inScope.length, 1);
	assert.equal(included.meta.model, "anthropic/claude-haiku-4-5");
});

test("fallback reason names every default summary model that could not be used", async () => {
	const haiku = { provider: "anthropic", id: "claude-haiku-4-5" };
	const context = {
		modelRegistry: {
			find: () => undefined,
			getAvailable: () => [haiku, { provider: "deepseek", id: "deepseek-v4-flash" }],
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }),
		},
		scopedModels: [{ model: haiku }],
	};
	const result = await generateSummaryDraft(summaryResults, context, undefined, undefined, undefined, () => Promise.reject(new Error("rate limited")), 1000);
	assert.equal(result.meta.fallbackReason, "summary-model-unavailable: none of the 6 summary models could be used: "
		+ "openai-codex/gpt-5.6-luna (not found), openai-codex/gpt-5.6-terra (not found), google/gemini-3.6-flash (not found), "
		+ "openai/gpt-5-mini (not found), deepseek/deepseek-v4-flash (not enabled), anthropic/claude-haiku-4-5 (rate limited); "
		+ "set summaryModel in web-search.json to a model you can use");
});

test("summary generation resolves preferred models through routed providers", async () => {
	const routedModel = { provider: "openrouter", id: "anthropic/claude-haiku-4-5" };
	let completeCalled = false;
	const result = await generateSummaryDraft(
		summaryResults,
		{
			modelRegistry: {
				find: () => undefined,
				getAvailable: () => [routedModel],
				getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }),
			},
			scopedModels: [],
		},
		undefined,
		undefined,
		undefined,
		() => {
			completeCalled = true;
			return Promise.resolve({ stopReason: "stop", content: [{ type: "text", text: "Routed summary" }] });
		},
		1000,
	);

	assert.equal(completeCalled, true);
	assert.equal(result.meta.fallbackUsed, false);
	assert.equal(result.meta.model, "openrouter/anthropic/claude-haiku-4-5");
});

test("summaryModel thinking suffix strips before lookup and reaches completion options", async () => {
	const model = { provider: "anthropic", id: "claude-haiku-4-5", reasoning: true };
	const lookups = [];
	let options;
	const result = await generateSummaryDraft(
		summaryResults,
		{
			modelRegistry: {
				find: (provider, id) => {
					lookups.push({ provider, id });
					return model;
				},
				getAvailable: () => [],
				getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }),
			},
			scopedModels: [],
		},
		undefined,
		"anthropic/claude-haiku-4-5:low",
		undefined,
		(_model, _request, requestOptions) => {
			options = requestOptions;
			return Promise.resolve({ stopReason: "stop", content: [{ type: "text", text: "Low-thinking summary" }] });
		},
		1000,
	);

	assert.ok(lookups.some(lookup => lookup.provider === "anthropic" && lookup.id === "claude-haiku-4-5"));
	assert.equal(options.reasoning, "low");
	assert.equal(options.reasoningEffort, "low");
	assert.equal(result.meta.model, "anthropic/claude-haiku-4-5");
});

test("summaryModel keeps non-thinking colons in model ids", async () => {
	const model = { provider: "openrouter", id: "nvidia/nemotron-3-super-120b-a12b:free", reasoning: true };
	const lookups = [];
	let options;
	const result = await generateSummaryDraft(
		summaryResults,
		{
			modelRegistry: {
				find: (provider, id) => {
					lookups.push({ provider, id });
					return model;
				},
				getAvailable: () => [],
				getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }),
			},
			scopedModels: [],
		},
		undefined,
		"openrouter/nvidia/nemotron-3-super-120b-a12b:free",
		undefined,
		(_model, _request, requestOptions) => {
			options = requestOptions;
			return Promise.resolve({ stopReason: "stop", content: [{ type: "text", text: "Free model summary" }] });
		},
		1000,
	);

	assert.ok(lookups.some(lookup => lookup.provider === "openrouter" && lookup.id === "nvidia/nemotron-3-super-120b-a12b:free"));
	assert.equal(options.reasoning, undefined);
	assert.equal(options.reasoningEffort, undefined);
	assert.equal(result.meta.model, "openrouter/nvidia/nemotron-3-super-120b-a12b:free");
});

test("summaryModel thinking suffix omits effort for non-reasoning models", async () => {
	const model = { provider: "anthropic", id: "claude-haiku-4-5", reasoning: false };
	let options;
	await generateSummaryDraft(
		summaryResults,
		{
			modelRegistry: {
				find: () => model,
				getAvailable: () => [model],
				getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }),
			},
			scopedModels: [],
		},
		undefined,
		"anthropic/claude-haiku-4-5:low",
		undefined,
		(_model, _request, requestOptions) => {
			options = requestOptions;
			return Promise.resolve({ stopReason: "stop", content: [{ type: "text", text: "No-thinking summary" }] });
		},
		1000,
	);

	assert.equal(options.reasoning, "off");
	assert.equal(options.reasoningEffort, undefined);
});

test("preferred models resolve through routed providers", () => {
	const routedModel = { provider: "openrouter", id: "anthropic/claude-haiku-4-5" };
	const registry = {
		find: () => undefined,
		getAvailable: () => [routedModel],
	};

	assert.equal(
		findModelWithProviderRouting(registry, "anthropic", "claude-haiku-4-5"),
		routedModel,
	);
});

test("model resolution preserves the direct registry fallback", () => {
	const configuredModel = { provider: "anthropic", id: "claude-haiku-4-5" };
	const registry = {
		find: () => configuredModel,
		getAvailable: () => [],
	};

	assert.equal(
		findModelWithProviderRouting(registry, "anthropic", "claude-haiku-4-5"),
		configuredModel,
	);
});

test("routed model resolution follows available-model ordering", () => {
	const firstRoute = { provider: "openrouter", id: "anthropic/claude-haiku-4-5" };
	const secondRoute = { provider: "requesty", id: "anthropic/claude-haiku-4-5" };
	const registry = {
		find: () => undefined,
		getAvailable: () => [firstRoute, secondRoute],
	};

	assert.equal(
		findModelWithProviderRouting(registry, "anthropic", "claude-haiku-4-5"),
		firstRoute,
	);
});

test("summary generation has a hard deadline and preserves caller cancellation", () => {
	assert.equal(SUMMARY_GENERATION_DEADLINE_MS, 30_000);
	assert.match(summarySrc, /Promise\.race\(contenders\)/);
	assert.match(summarySrc, /deadlineController\.abort\(\)/);
	assert.match(summarySrc, /void operation\.then\(\(\) => undefined, \(\) => undefined\)/);
});

async function summaryGenerationDeadline(config) {
	const configDir = await mkdtemp(join(tmpdir(), "pi-web-access-summary-deadline-config-"));
	try {
		if (config !== undefined) await writeFile(join(configDir, "web-search.json"), JSON.stringify(config));
		const child = spawnSync(process.execPath, ["--input-type=module"], {
			input: `
				process.env.PI_CODING_AGENT_DIR = ${JSON.stringify(configDir)};
				const { getSummaryGenerationDeadlineMs } = await import(${JSON.stringify(indexUrl)});
				console.log("SUMMARY_DEADLINE=" + getSummaryGenerationDeadlineMs());
			`,
			encoding: "utf8",
			env: { ...process.env, PI_CODING_AGENT_DIR: configDir },
		});
		assert.equal(child.status, 0, child.stderr);
		const matches = [...child.stdout.matchAll(/^SUMMARY_DEADLINE=(\d+)$/gm)];
		assert.equal(matches.length, 1, `Expected one summary deadline in stdout: ${JSON.stringify(child.stdout)}`);
		return Number(matches[0][1]);
	} finally {
		await rm(configDir, { recursive: true, force: true });
	}
}

test("summary generation deadline config defaults, validates, caps, and reaches both workflows", async () => {
	assert.equal(await summaryGenerationDeadline(undefined), 30_000);
	assert.equal(await summaryGenerationDeadline({ summaryGenerationDeadlineMs: 150_000 }), 150_000);
	assert.equal(await summaryGenerationDeadline({ summaryGenerationDeadlineMs: 0 }), 30_000);
	assert.equal(await summaryGenerationDeadline({ summaryGenerationDeadlineMs: 1.5 }), 30_000);
	assert.equal(await summaryGenerationDeadline({ summaryGenerationDeadlineMs: "150000" }), 30_000);
	assert.equal(await summaryGenerationDeadline({ summaryGenerationDeadlineMs: 600_001 }), 600_000);
	assert.match(indexSrc, /const MAX_SUMMARY_GENERATION_DEADLINE_MS = 600_000/);
	assert.match(indexSrc, /generateSummaryDraft\(\s*selectedResults,[\s\S]*?getSummaryGenerationDeadlineMs\(\),\s*getSummaryInstructions\(\),/);
	assert.equal((indexSrc.match(/getSummaryGenerationDeadlineMs\(\)/g) ?? []).length, 3);
	assert.match(readmeSrc, /"summaryGenerationDeadlineMs": 30000/);
	assert.match(readmeSrc, /summaryGenerationDeadlineMs.*capped at `600000`/);
});

test("summary generation no longer uses catalog fallback or first available model", () => {
	assert.doesNotMatch(summarySrc, /getModel/);
	assert.doesNotMatch(indexSrc, /getModel/);
	assert.match(summarySrc, /findModelWithProviderRouting\(ctx\.modelRegistry, spec\.provider, spec\.id\)/);
	assert.match(queryRewriteSrc, /findModelWithProviderRouting\(ctx\.modelRegistry, provider, id\)/);
	assert.doesNotMatch(indexSrc, /defaultSummaryModel = summaryModels\[0\]\.value/);
	assert.match(indexSrc, /isModelInScope\(model, summaryContext\.scopedModels\)/);
});

test("summary and query rewrite defaults use the refreshed model order", () => {
	for (const src of [summarySrc, indexSrc]) {
		assert(src.indexOf('id: "claude-haiku-4-5"') < src.indexOf('id: "gpt-5.6-luna"'));
		assert(src.indexOf('id: "gpt-5.6-luna"') < src.indexOf('id: "gpt-5.6-terra"'));
		assert(src.indexOf('id: "gpt-5.6-terra"') < src.indexOf('id: "gemini-3.6-flash"'));
		assert(src.indexOf('id: "gemini-3.6-flash"') < src.indexOf('id: "gpt-5-mini"'));
		assert(src.indexOf('id: "gpt-5-mini"') < src.indexOf('id: "deepseek-v4-flash"'));
		assert.doesNotMatch(src, /gpt-5\.3-codex-spark/);
	}
	assert.match(queryRewriteSrc, /id: "gpt-5-mini"/);
	assert.doesNotMatch(queryRewriteSrc, /gpt-4\.1-mini/);
});

// Expected values follow pi-ai's clampThinkingLevel: a supported level is kept, otherwise the nearest
// higher supported level, then the nearest lower one. xhigh and max count only when the model maps them.
test("resolveThinkingLevel clamps a requested level to what the model supports", () => {
	const cases = [
		{ name: "no level requested", model: { reasoning: true }, requested: undefined, expected: undefined },
		{ name: "non-reasoning model", model: { reasoning: false }, requested: "high", expected: "off" },
		{ name: "supported level kept", model: { reasoning: true }, requested: "high", expected: "high" },
		{ name: "unmapped xhigh falls back to high", model: { reasoning: true }, requested: "xhigh", expected: "high" },
		{ name: "unmapped max falls back to high", model: { reasoning: true }, requested: "max", expected: "high" },
		{ name: "mapped max is the next higher level", model: { reasoning: true, thinkingLevelMap: { max: "max" } }, requested: "xhigh", expected: "max" },
		{ name: "mapped xhigh is used below unmapped max", model: { reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } }, requested: "max", expected: "xhigh" },
		{ name: "off unsupported goes to the lowest higher level", model: { reasoning: true, thinkingLevelMap: { off: null, minimal: null } }, requested: "off", expected: "low" },
		{ name: "no higher level falls back to the nearest lower", model: { reasoning: true, thinkingLevelMap: { high: null } }, requested: "high", expected: "medium" },
		{ name: "nothing supported", model: { reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null } }, requested: "low", expected: "off" },
	];
	for (const { name, model, requested, expected } of cases) {
		assert.equal(resolveThinkingLevel(model, requested), expected, name);
	}
});
