import type { ModelThinkingLevel, ThinkingLevel } from "@earendil-works/pi-ai";
import type { complete } from "@earendil-works/pi-ai/compat";
import type { Api, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { findModelWithProviderRouting, isModelInScope, resolveHelperModelSelector, SUMMARY_THINKING_LEVELS, type SummaryThinkingLevel } from "./summary-model-scope.ts";
import type { QueryResultData } from "./storage.ts";

type ProviderHeaders = Record<string, string | null>;
type CompleteFunction = typeof complete;
type SummaryModelRegistry = SummaryGenerationContext["modelRegistry"] & { complete?: CompleteFunction };

const PREFERRED_SUMMARY_MODELS = [
	{ provider: "anthropic", id: "claude-haiku-4-5" },
	{ provider: "openai-codex", id: "gpt-5.6-luna" },
	{ provider: "openai-codex", id: "gpt-5.6-terra" },
	{ provider: "google", id: "gemini-3.6-flash" },
	{ provider: "openai", id: "gpt-5-mini" },
	{ provider: "deepseek", id: "deepseek-v4-flash" },
] as const;

export const SUMMARY_GENERATION_DEADLINE_MS = 30_000;

export interface SummaryMeta {
	model: string | null;
	durationMs: number;
	tokenEstimate: number;
	fallbackUsed: boolean;
	fallbackReason?: string;
	phase?: "summary-model" | "deterministic-fallback";
	edited?: boolean;
}

export type SummaryGenerationContext = Pick<ExtensionContext, "model" | "modelRegistry" | "sessionManager" | "scopedModels">;

type SummaryModelFailure = { model: string; reason: string; message: string };

function estimateTokens(text: string): number {
	const trimmed = text.trim();
	if (trimmed.length === 0) return 0;
	return Math.max(1, Math.ceil(trimmed.length / 4));
}

function summarizeQueryResult(result: QueryResultData): string {
	if (result.error) {
		return `Query: ${result.query}\nStatus: Error\nError: ${result.error}`;
	}

	const lines = [
		`Query: ${result.query}`,
		`Provider: ${result.provider ?? "unknown"}`,
		`Answer: ${result.answer || "(no answer text returned)"}`,
	];

	if (result.results.length === 0) {
		lines.push("Sources: none");
		return lines.join("\n");
	}

	lines.push("Sources:");
	// Snippets are the only evidence when there is no answer, so they get a larger
	// budget; uncapped, they would overrun the summary deadline.
	const [perSource, perQuery] = result.answer?.trim() ? [200, 3_000] : [600, 12_000];
	let budgetLeft = perQuery;
	for (let i = 0; i < result.results.length; i++) {
		const source = result.results[i];
		lines.push(`${i + 1}. ${source.title} — ${source.url}`);
		const text = (source.snippet ?? "").replace(/\s+/g, " ").trim();
		const limit = Math.min(perSource, budgetLeft);
		if (!text || limit <= 0) continue;
		const snippet = text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
		budgetLeft -= snippet.length;
		lines.push(`   ${snippet}`);
	}

	return lines.join("\n");
}

export function buildSummaryPrompt(results: QueryResultData[], feedback?: string, instructions?: string): string {
	const sections = [
		"You are writing the final web search summary for a coding assistant.",
		"Write a concise, factual summary using only the provided search results.",
		"Requirements:",
		"- Keep it readable and skimmable.",
		"- Include key findings and caveats.",
		"- Do not invent sources or claims.",
		"- If evidence is weak or conflicting, say so explicitly.",
		"- End with a short \"Sources\" section listing the most relevant URLs.",
	];

	const extraInstructions = typeof instructions === "string" ? instructions.trim() : "";
	if (extraInstructions) {
		sections.push(extraInstructions);
	}

	if (feedback) {
		sections.push("- Incorporate the user feedback provided below into the summary.");
	}

	sections.push("");
	sections.push("<search_results>");

	for (let i = 0; i < results.length; i++) {
		sections.push(`\n[Result ${i + 1}]`);
		sections.push(summarizeQueryResult(results[i]));
	}

	sections.push("\n</search_results>");

	if (feedback) {
		sections.push("");
		sections.push("<user_feedback>");
		sections.push(feedback);
		sections.push("</user_feedback>");
	}

	return sections.join("\n");
}

function buildDeterministicAnswerPreview(answer: string): string {
	let text = answer.replace(/\s+/g, " ").trim();
	if (text.length === 0) return "";

	const sourceMarker = text.search(/\bSources?\s*:/i);
	if (sourceMarker >= 0) text = text.slice(0, sourceMarker).trim();
	if (text.length === 0) return "";

	return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

function buildDeterministicSummaryLines(results: QueryResultData[]): string[] {
	if (results.length === 0) {
		return [
			"No completed search results were available when the curator session finished.",
			"",
			"Sources",
			"- None",
		];
	}

	const lines: string[] = [
		"Summary based on the currently selected search results.",
		"",
	];

	const sourceUrls: string[] = [];
	let successful = 0;
	let failed = 0;

	for (const result of results) {
		if (result.error) {
			failed += 1;
			lines.push(`- ${result.query}: failed (${result.error})`);
			continue;
		}

		successful += 1;
		const preview = buildDeterministicAnswerPreview(result.answer);
		if (preview.length > 0) {
			lines.push(`- ${result.query}: ${preview}`);
		} else {
			lines.push(`- ${result.query}: returned ${result.results.length} source${result.results.length === 1 ? "" : "s"} without answer text.`);
		}

		for (const source of result.results) {
			if (!sourceUrls.includes(source.url)) {
				sourceUrls.push(source.url);
			}
		}
	}

	lines.push("");
	lines.push(`Completed queries: ${results.length}`);
	lines.push(`Successful: ${successful}`);
	lines.push(`Failed: ${failed}`);
	lines.push("");
	lines.push("Sources");

	if (sourceUrls.length === 0) {
		lines.push("- None");
	} else {
		for (const url of sourceUrls.slice(0, 12)) {
			lines.push(`- ${url}`);
		}
		if (sourceUrls.length > 12) {
			lines.push(`- ... and ${sourceUrls.length - 12} more`);
		}
	}

	return lines;
}

export function buildDeterministicSummary(results: QueryResultData[]): { summary: string; meta: SummaryMeta } {
	const summary = buildDeterministicSummaryLines(results).join("\n").trim();
	const nonEmptySummary = summary.length > 0
		? summary
		: "No completed search results were available when the curator session finished.\n\nSources\n- None";

	return {
		summary: nonEmptySummary,
		meta: {
			model: null,
			durationMs: 0,
			tokenEstimate: estimateTokens(nonEmptySummary),
			fallbackUsed: true,
			fallbackReason: "deterministic-submit-fallback",
			phase: "deterministic-fallback",
			edited: false,
		},
	};
}

// Same rule as pi-ai's clampThinkingLevel, kept here because pi-ai is an optional peer that Pi does not
// install next to extensions, so importing it at call time fails under Pi (#721).
export function resolveThinkingLevel(model: Model<Api>, requested?: SummaryThinkingLevel): ModelThinkingLevel | undefined {
	if (!requested) return undefined;
	const available: ModelThinkingLevel[] = model.reasoning
		? SUMMARY_THINKING_LEVELS.filter(level => {
			const mapped = model.thinkingLevelMap?.[level];
			if (mapped === null) return false;
			return level === "xhigh" || level === "max" ? mapped !== undefined : true;
		})
		: ["off"];
	if (available.includes(requested)) return requested;
	const index = SUMMARY_THINKING_LEVELS.indexOf(requested);
	const higher = SUMMARY_THINKING_LEVELS.slice(index).find(level => available.includes(level));
	const lower = SUMMARY_THINKING_LEVELS.slice(0, index).reverse().find(level => available.includes(level));
	return higher ?? lower ?? available[0] ?? "off";
}

// A model that can't disable thinking says so with thinkingLevelMap.off = null, but a custom entry may only set
// compat.forceAdaptiveThinking, which optional-thinking models set too. So when the provider refuses a request
// that asked for no thinking, send it once more at the model's lowest level. A configured level, "off"
// included, is never retried.
export async function completeWithRequiredThinking(
	registry: SummaryGenerationContext["modelRegistry"],
	model: Model<Api>,
	context: Parameters<CompleteFunction>[1],
	options: SimpleStreamOptions,
	configuredLevel?: SummaryThinkingLevel,
) {
	const response = await registry.streamSimple(model, context, options).result();
	const compat = model.compat as { forceAdaptiveThinking?: boolean } | undefined;
	if (configuredLevel || options.reasoning || !compat?.forceAdaptiveThinking || response.stopReason !== "error" || !/^400\b.*thinking/is.test(response.errorMessage ?? "")) {
		return response;
	}
	const reasoning = resolveThinkingLevel({ ...model, thinkingLevelMap: { ...model.thinkingLevelMap, off: null } }, "off") as ThinkingLevel;
	return registry.streamSimple(model, context, { ...options, reasoning }).result();
}

async function resolveSummaryModelCandidates(
	ctx: SummaryGenerationContext,
	modelOverride: string | undefined,
	preferredFallback: boolean,
): Promise<{ candidates: Array<{ model: Model<Api>; apiKey?: string; headers?: ProviderHeaders; thinkingLevel?: SummaryThinkingLevel }>; failures: SummaryModelFailure[] }> {
	const specs: Array<{ provider: string; id: string; thinkingLevel?: SummaryThinkingLevel }> = [];
	const failures: SummaryModelFailure[] = [];
	const normalizedOverride = typeof modelOverride === "string" ? modelOverride.trim() : "";
	if (normalizedOverride.length > 0) {
		const spec = resolveHelperModelSelector(normalizedOverride, "summary model", ctx.model);
		if (spec) specs.push(spec);
		else failures.push({ model: normalizedOverride, reason: "no active Pi session model", message: `Summary model not found: ${normalizedOverride} (no active Pi session model)` });
	}
	if (preferredFallback) specs.push(...PREFERRED_SUMMARY_MODELS);

	const candidates: Array<{ model: Model<Api>; apiKey?: string; headers?: ProviderHeaders; thinkingLevel?: SummaryThinkingLevel }> = [];
	const seen = new Set<string>();
	for (const spec of specs) {
		const value = `${spec.provider}/${spec.id}`;
		if (seen.has(value)) continue;
		seen.add(value);

		const model = findModelWithProviderRouting(ctx.modelRegistry, spec.provider, spec.id);
		if (!model) {
			failures.push({ model: value, reason: "not found", message: `Summary model not found: ${value}` });
			continue;
		}
		if (!isModelInScope(model, ctx.scopedModels)) {
			failures.push({ model: value, reason: "not enabled", message: `Summary model is not enabled: ${value}` });
			continue;
		}
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (!auth.ok) {
			failures.push({ model: value, reason: "no API key", message: `No API key available for summary model ${value}` });
			continue;
		}
		candidates.push({ model, apiKey: auth.apiKey, headers: auth.headers, thinkingLevel: spec.thinkingLevel });
	}
	return { candidates, failures };
}

function summaryUnavailableReason(failures: SummaryModelFailure[], preferredFallback: boolean): string {
	if (failures.length === 0) return "summary-model-unavailable";
	if (failures.length === 1) return `summary-model-unavailable: ${failures[0].message}`;
	const list = failures.map(failure => `${failure.model} (${failure.reason})`).join(", ");
	const hint = preferredFallback ? "; set summaryModel in web-search.json to a model you can use" : "";
	return `summary-model-unavailable: none of the ${failures.length} summary models could be used: ${list}${hint}`;
}

function buildFallbackSummary(
	results: QueryResultData[],
	fallbackReason: string,
	durationMs = 0,
): { summary: string; meta: SummaryMeta } {
	const deterministic = buildDeterministicSummary(results);
	return {
		summary: deterministic.summary,
		meta: {
			...deterministic.meta,
			durationMs,
			fallbackReason,
		},
	};
}

function isAbortError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const name = (err as { name?: unknown }).name;
	const message = (err as { message?: unknown }).message;
	return name === "AbortError" || (typeof message === "string" && message.toLowerCase().includes("abort"));
}

function getTextFromContentPart(part: unknown): string {
	if (!part || typeof part !== "object") return "";
	const value = part as Record<string, unknown>;
	if (typeof value.text === "string") return value.text;
	if (typeof value.refusal === "string") return value.refusal;
	return "";
}

function getContentPartType(part: unknown): string {
	if (!part || typeof part !== "object") return "unknown";
	const value = part as Record<string, unknown>;
	return typeof value.type === "string" ? value.type : "unknown";
}

export async function generateSummaryDraft(
	results: QueryResultData[],
	ctx: SummaryGenerationContext,
	signal?: AbortSignal,
	modelOverride?: string,
	feedback?: string,
	completeFn?: CompleteFunction,
	deadlineMs = SUMMARY_GENERATION_DEADLINE_MS,
	instructions?: string,
	options: { preferredFallback?: boolean } = {},
): Promise<{ summary: string; meta: SummaryMeta }> {
	if (!ctx || !ctx.modelRegistry) {
		throw new Error("Summary generation context unavailable");
	}
	if (signal?.aborted) throw new Error("Aborted");

	const registry = ctx.modelRegistry as SummaryModelRegistry;
	const customCompleteFn = completeFn !== undefined;
	// streamSimple is Pi's provider-neutral path and routes virtual models; complete() does not (#574).
	const usesRegistryStreamSimple = !customCompleteFn && typeof registry.streamSimple === "function";
	const usesRegistryComplete = !customCompleteFn && !usesRegistryStreamSimple && typeof registry.complete === "function";
	let piAiCompat: typeof import("@earendil-works/pi-ai/compat") | undefined;

	const generationStartedAt = Date.now();
	const deadlineController = new AbortController();
	const deadlineMarker = Symbol("summary-generation-deadline");
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	const deadlinePromise = new Promise<typeof deadlineMarker>(resolve => {
		deadlineTimer = setTimeout(() => {
			deadlineController.abort();
			resolve(deadlineMarker);
		}, deadlineMs);
	});

	let callerAbortListener: (() => void) | undefined;
	const callerAbortPromise = signal
		? new Promise<never>((_, reject) => {
			callerAbortListener = () => reject(new Error("Aborted"));
			if (signal.aborted) callerAbortListener();
			else signal.addEventListener("abort", callerAbortListener, { once: true });
		})
		: undefined;
	const completionSignal = signal
		? AbortSignal.any([signal, deadlineController.signal])
		: deadlineController.signal;

	function checkSummaryDeadline(): void {
		if (signal?.aborted) throw new Error("Aborted");
		// Imports or synchronous providers can finish before an overdue timer runs.
		if (deadlineController.signal.aborted || Date.now() - generationStartedAt >= deadlineMs) {
			deadlineController.abort();
			throw deadlineMarker;
		}
	}

	async function raceSummaryOperation<T>(operation: Promise<T>): Promise<T> {
		// A provider may ignore AbortSignal and never settle; observe it before racing so
		// its eventual rejection cannot become an unhandled promise rejection.
		void operation.then(() => undefined, () => undefined);
		checkSummaryDeadline();
		const contenders: Promise<unknown>[] = [operation, deadlinePromise];
		if (callerAbortPromise) contenders.push(callerAbortPromise);
		const result = await Promise.race(contenders);
		checkSummaryDeadline();
		return result as T;
	}

	try {
		if (signal?.aborted) throw new Error("Aborted");
		const prompt = buildSummaryPrompt(results, feedback, instructions);
		let resolved: Awaited<ReturnType<typeof resolveSummaryModelCandidates>>;
		try {
			checkSummaryDeadline();
			if (!customCompleteFn && !usesRegistryStreamSimple && !usesRegistryComplete) {
				piAiCompat = await raceSummaryOperation(import("@earendil-works/pi-ai/compat"));
			}
			if (!usesRegistryStreamSimple) completeFn ??= usesRegistryComplete ? registry.complete!.bind(registry) as CompleteFunction : piAiCompat!.complete;
			resolved = await raceSummaryOperation(resolveSummaryModelCandidates(ctx, modelOverride, options.preferredFallback ?? true));
		} catch (err) {
			checkSummaryDeadline();
			const message = err instanceof Error ? err.message : String(err);
			return buildFallbackSummary(results, `summary-model-settings-error: ${message}`, Date.now() - generationStartedAt);
		}

		const failures = resolved.failures;
		for (const { model, apiKey, headers, thinkingLevel } of resolved.candidates) {
			const startedAt = Date.now();
			try {
				// sessionId lets pi-ai's OpenCode providers add x-opencode-session. cacheRetention "none" keeps this
				// one-off call out of the session's prompt cache and Codex continuation, as Pi does for compaction.
				const sessionId = ctx.sessionManager?.getSessionId?.();
				const userMessage: Message = {
					role: "user",
					content: [{ type: "text", text: prompt }],
					timestamp: Date.now(),
				};
				const requestedThinkingLevel = resolveThinkingLevel(model, thinkingLevel);
				const enabledThinkingLevel = requestedThinkingLevel && requestedThinkingLevel !== "off"
					? requestedThinkingLevel as ThinkingLevel
					: undefined;
				const simpleOptions = {
					sessionId,
					cacheRetention: "none" as const,
					signal: completionSignal,
					...(enabledThinkingLevel ? { reasoning: enabledThinkingLevel } : {}),
				};
				const completionOptions = {
					...(usesRegistryComplete ? {} : { apiKey, headers }),
					sessionId,
					cacheRetention: "none" as const,
					signal: completionSignal,
					...(requestedThinkingLevel ? { reasoning: requestedThinkingLevel } : {}),
					...(enabledThinkingLevel ? { reasoningEffort: enabledThinkingLevel } : {}),
				};
				checkSummaryDeadline();
				const completion = usesRegistryStreamSimple
					? completeWithRequiredThinking(registry, model, { messages: [userMessage] }, simpleOptions, thinkingLevel)
					: thinkingLevel !== undefined && !customCompleteFn && !usesRegistryComplete
						? piAiCompat!.completeSimple(model, { messages: [userMessage] }, { apiKey, headers, ...simpleOptions })
						: completeFn!(model, { messages: [userMessage] }, completionOptions);

				const response = await raceSummaryOperation(Promise.resolve(completion));
				if (response.stopReason === "aborted") {
					throw new Error("Aborted");
				}

				const contentParts = Array.isArray(response.content) ? response.content : [];
				const summary = contentParts
					.map((part: unknown) => getTextFromContentPart(part))
					.filter((text: string) => text.trim().length > 0)
					.join("\n")
					.trim();

				if (summary.length === 0) {
					const partTypes = contentParts.map((part: unknown) => getContentPartType(part));
					const typesLabel = partTypes.length > 0 ? partTypes.join(", ") : "none";
					throw new Error(`Summary model returned empty response (content parts: ${typesLabel})`);
				}

				return {
					summary,
					meta: {
						model: `${model.provider}/${model.id}`,
						durationMs: Math.max(0, Date.now() - startedAt),
						tokenEstimate: estimateTokens(summary),
						fallbackUsed: false,
						phase: "summary-model",
						edited: false,
					},
				};
			} catch (err) {
				checkSummaryDeadline();
				if (isAbortError(err)) throw err;
				const message = err instanceof Error ? err.message : String(err);
				failures.push({ model: `${model.provider}/${model.id}`, reason: message, message });
			}
		}

		return buildFallbackSummary(
			results,
			summaryUnavailableReason(failures, options.preferredFallback ?? true),
			Date.now() - generationStartedAt,
		);
	} catch (err) {
		if (signal?.aborted) throw new Error("Aborted");
		if (err === deadlineMarker) {
			return buildFallbackSummary(results, "summary-generation-timeout", Date.now() - generationStartedAt);
		}
		throw err;
	} finally {
		if (deadlineTimer) clearTimeout(deadlineTimer);
		if (signal && callerAbortListener) signal.removeEventListener("abort", callerAbortListener);
	}
}
