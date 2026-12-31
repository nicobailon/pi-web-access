import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { activityMonitor } from "./activity.ts";
import { awaitWithAbort } from "./abortable.ts";
import { normalizeDomain } from "./domain-filter-normalization.ts";
import type { SearchOptions, SearchResponse, SearchResult } from "./perplexity.ts";
import { hasCredentialSource, redactCredential, resolveCredential } from "./credential-source.ts";
import { fetchWithCredentialRedirects, getWebSearchConfigPath, recencyOffsetDays } from "./utils.ts";

const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
const CONFIG_PATH = getWebSearchConfigPath();
const SEARCH_TIMEOUT_MS = 60_000;

// The selected model runs the server-side web_search call and writes the cited summary.
// Prefer the newest general-purpose Luna before suffixed variants such as -healthcare;
// gateways such as OpenRouter list it as openai/gpt-6-luna next to openai/gpt-6-luna:batch.
// Then try the newest bare mainline id, then any other versioned GPT id
// (gateway providers such as opencode-go list only suffixed GPT
// ids next to non-OpenAI models; unversioned ids such as gpt-oss-* are skipped); price
// tiers ("pro"/"ultra" id segments) are excluded, and the numeric-aware sort keeps
// e.g. gpt-5.10 ahead of gpt-5.9.
const EXCLUDED_MODEL_SEGMENTS = new Set(["pro", "ultra"]);
const MODEL_PREFERENCE = [
	(id: string) => /(?:^|\/)gpt-\d+(?:\.\d+)?-luna$/.test(id),
	(id: string) => id.includes("luna"),
	(id: string) => /^gpt-\d+(\.\d+)?$/.test(id),
	(id: string) => /^gpt-\d/.test(id),
];
const DEFAULT_SEARCH_PROVIDERS: readonly string[] = ["openai-codex", "openai"];

function pickSearchModel<T extends { id: string }>(models: readonly T[]): T | undefined {
	const candidates = models
		.filter((model) => !model.id.split("-").some((segment) => EXCLUDED_MODEL_SEGMENTS.has(segment)))
		.sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }));
	for (const prefers of MODEL_PREFERENCE) {
		const preferred = candidates.find((model) => prefers(model.id));
		if (preferred) return preferred;
	}
	return candidates[0];
}

interface WebSearchConfig {
	openaiApiKey?: unknown;
	openaiResponsesUrl?: unknown;
	openaiUseProviderBaseUrl?: unknown;
	openaiUseAlphaSearch?: unknown;
	openaiSearchModel?: unknown;
	openaiSearchProviders?: unknown;
}

type ProviderHeaders = Record<string, string | null>;

class CustomOpenAIBaseUrlError extends Error {}

export class OpenAIAlphaSearchUnsupportedError extends Error {}

type CurrentModel = NonNullable<ExtensionContext["model"]>;

interface PiProviderTarget {
	registry: ExtensionContext["modelRegistry"];
	model: CurrentModel;
}

interface OpenAIAuth {
	provider: string;
	apiKey: string;
	model: string;
	headers: ProviderHeaders;
	responsesUrl: string;
	useCodexEndpoint?: boolean;
	useProviderBaseUrl?: boolean;
	// Set when the model's provider sends requests itself; its registry key may be only a marker.
	piProvider?: PiProviderTarget;
}

interface CurrentModelSearchTarget {
	responsesUrl: string;
	useCodexEndpoint: boolean;
}

function isAzureResponsesUrl(url: URL): boolean {
	return url.protocol === "https:" &&
		[".openai.azure.com", ".cognitiveservices.azure.com", ".services.ai.azure.com"].some((suffix) => url.hostname.endsWith(suffix)) &&
		/^\/openai\/v1(?:\/responses)?\/?$/u.test(url.pathname);
}

function resolveCurrentModelSearchTarget(model: CurrentModel): CurrentModelSearchTarget {
	const url = new URL(model.baseUrl);
	if (url.protocol !== "https:") throw new Error("Current model base URL must use HTTPS");

	if (model.provider === "openai" && model.api === "openai-responses" && url.hostname.toLowerCase() === "api.openai.com") {
		const pathname = url.pathname.replace(/\/+$/u, "");
		url.pathname = `${pathname}/responses`;
		return { responsesUrl: url.toString(), useCodexEndpoint: false };
	}

	if (
		model.provider === "openai-codex" &&
		model.api === "openai-codex-responses" &&
		url.hostname.toLowerCase() === "chatgpt.com" &&
		url.pathname.replace(/\/+$/u, "") === "/backend-api"
	) {
		return { responsesUrl: CODEX_RESPONSES_URL, useCodexEndpoint: true };
	}

	if ((model.api === "openai-responses" || model.api === "azure-openai-responses") && isAzureResponsesUrl(url)) {
		url.pathname = "/openai/v1/responses";
		return { responsesUrl: url.toString(), useCodexEndpoint: false };
	}

	throw new Error("Current model is not backed by an official OpenAI or Azure Responses endpoint");
}

// The active model draws on a ChatGPT subscription: openai-codex, or openai signed in
// through Pi's "Sign in with ChatGPT" OAuth rather than an API key.
export function isOpenAISubscriptionModelSelected(ctx?: Pick<ExtensionContext, "model"> & { modelRegistry?: Pick<ExtensionContext["modelRegistry"], "isUsingOAuth"> }): boolean {
	const model = ctx?.model;
	if (model?.provider === "openai-codex") return true;
	return model?.provider === "openai" && ctx?.modelRegistry?.isUsingOAuth?.(model) === true;
}

export function isCurrentModelHostedSearchEligible(ctx?: Pick<ExtensionContext, "model">): boolean {
	const model = ctx?.model;
	if (!model) return false;
	try {
		resolveCurrentModelSearchTarget(model);
		// Azure model IDs are deployment names, which need not use a GPT prefix.
		return /^gpt-/iu.test(model.id) || isAzureResponsesUrl(new URL(model.baseUrl));
	} catch {
		return false;
	}
}

interface NormalizedDomainFilters {
	allowedDomains?: string[];
	blockedDomains?: string[];
}

let cachedConfig: WebSearchConfig | null = null;

function loadConfig(): WebSearchConfig {
	if (cachedConfig) return cachedConfig;
	if (!existsSync(CONFIG_PATH)) {
		cachedConfig = {};
		return cachedConfig;
	}

	const raw = readFileSync(CONFIG_PATH, "utf-8");
	try {
		cachedConfig = JSON.parse(raw) as WebSearchConfig;
		return cachedConfig;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`Failed to parse ${CONFIG_PATH}: ${message}`);
	}
}

function normalizeDomainFilters(domainFilter: string[] | undefined): NormalizedDomainFilters | null {
	if (!domainFilter?.length) return null;

	const allowedDomains: string[] = [];
	const blockedDomains: string[] = [];
	for (const raw of domainFilter) {
		const domain = normalizeDomain(raw);
		if (!domain) continue;
		const target = raw.trim().startsWith("-") ? blockedDomains : allowedDomains;
		if (!target.includes(domain)) target.push(domain);
	}

	return allowedDomains.length > 0 || blockedDomains.length > 0
		? {
			...(allowedDomains.length > 0 ? { allowedDomains: allowedDomains.slice(0, 100) } : {}),
			...(blockedDomains.length > 0 ? { blockedDomains: blockedDomains.slice(0, 100) } : {}),
		}
		: null;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
	const parts = token.split(".");
	if (parts.length !== 3 || !parts[1]) return null;
	try {
		const padded = parts[1].replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(parts[1].length / 4) * 4, "=");
		const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
		return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
	} catch {
		return null;
	}
}

function isCodexJwt(token: string): boolean {
	const payload = decodeJwtPayload(token);
	return !!payload?.["https://api.openai.com/auth"];
}

function isOfficialOpenAIBaseUrl(baseUrl: string | undefined): boolean {
	if (baseUrl === undefined) return false;
	try {
		return new URL(baseUrl).toString().replace(/\/+$/u, "") === "https://api.openai.com/v1";
	} catch {
		return false;
	}
}

function extractAccountId(token: string): string | undefined {
	const payload = decodeJwtPayload(token);
	const auth = payload?.["https://api.openai.com/auth"];
	if (!auth || typeof auth !== "object") return undefined;
	const id = (auth as Record<string, unknown>).chatgpt_account_id;
	return typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined;
}

function resolveConfiguredResponsesUrl(value: unknown): string {
	if (value === undefined) return OPENAI_RESPONSES_URL;
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`openaiResponsesUrl in ${CONFIG_PATH} must be an absolute http(s) URL`);
	}
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		throw new Error(`openaiResponsesUrl in ${CONFIG_PATH} must be an absolute http(s) URL`);
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw new Error(`openaiResponsesUrl in ${CONFIG_PATH} must use http or https`);
	}
	if (url.hostname === "opencode.ai" && url.protocol !== "https:") {
		throw new Error(`openaiResponsesUrl in ${CONFIG_PATH} must use HTTPS for opencode.ai`);
	}
	return url.toString();
}

function resolveUseProviderBaseUrl(config: WebSearchConfig): boolean {
	if (config.openaiResponsesUrl !== undefined) return false;
	const value = config.openaiUseProviderBaseUrl;
	if (value === undefined) return false;
	if (typeof value !== "boolean") {
		throw new Error(`openaiUseProviderBaseUrl in ${CONFIG_PATH} must be a boolean`);
	}
	return value;
}

function resolveProviderResponsesUrl(baseUrl: unknown, useCodexEndpoint: boolean): string {
	let url: URL;
	try {
		if (typeof baseUrl !== "string" || !baseUrl.trim()) throw new Error();
		url = new URL(baseUrl.trim());
		if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error();
	} catch {
		throw new CustomOpenAIBaseUrlError("OpenAI search configuration: openaiUseProviderBaseUrl requires an absolute http(s) provider baseUrl");
	}
	if (url.hostname === "opencode.ai" && url.protocol !== "https:") {
		throw new CustomOpenAIBaseUrlError("OpenAI search configuration: opencode.ai provider baseUrl must use HTTPS");
	}
	const path = url.pathname.replace(/\/+$/u, "");
	if (path.endsWith("/responses")) {
		url.pathname = path;
	} else if (useCodexEndpoint && url.hostname.toLowerCase() === "chatgpt.com" && path === "/backend-api") {
		url.pathname = "/backend-api/codex/responses";
	} else {
		url.pathname = `${path || "/v1"}/responses`;
	}
	return url.toString();
}

function resolveConfiguredSearchProviders(value: unknown): readonly string[] {
	if (value === undefined) return DEFAULT_SEARCH_PROVIDERS;
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.trim().length === 0)) {
		throw new Error(`openaiSearchProviders in ${CONFIG_PATH} must be an array of non-empty Pi provider ids`);
	}
	return value.map((entry) => entry.trim());
}

function resolveConfiguredSearchModel(value: unknown): string | undefined {
	if (value == null) return undefined;
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`openaiSearchModel in ${CONFIG_PATH} must be a non-empty string`);
	}
	return value.trim();
}

function toRequestHeaders(headers: ProviderHeaders): Record<string, string> {
	const requestHeaders: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		if (value !== null) requestHeaders[name] = value;
	}
	return requestHeaders;
}

function applyOpenCodeDestinationHeaders(headers: HeadersInit, requestUrl: string, ctx?: Pick<ExtensionContext, "sessionManager">): Headers {
	const requestHeaders = new Headers(headers);
	requestHeaders.delete("x-opencode-session");
	requestHeaders.delete("x-opencode-client");
	const url = new URL(requestUrl);
	const sessionId = ctx?.sessionManager?.getSessionId?.();
	if (url.protocol === "https:" && url.hostname === "opencode.ai" && sessionId) {
		requestHeaders.set("x-opencode-session", sessionId);
		requestHeaders.set("x-opencode-client", "pi");
	}
	return requestHeaders;
}

// An extension provider with its own request handler (for example one that keeps the real
// credential out of Pi's registry) must send the search itself. Hosted web_search exists only in
// the Responses APIs, so a handler for another API keeps the direct request, as do Pi versions
// without these registry methods.
function providerOwnsRequest(registry: ExtensionContext["modelRegistry"], model: CurrentModel): boolean {
	if (!["openai-responses", "openai-codex-responses", "azure-openai-responses"].includes(model.api)) return false;
	const optional = registry as Partial<Pick<typeof registry, "getRegisteredProviderConfig" | "getRegisteredNativeProvider" | "streamSimple">>;
	if (typeof optional.streamSimple !== "function" || typeof optional.getRegisteredProviderConfig !== "function") return false;
	const config = optional.getRegisteredProviderConfig(model.provider);
	return (!!config?.streamSimple && config.api === model.api) || !!optional.getRegisteredNativeProvider?.(model.provider);
}

async function resolvePiAuth(ctx: ExtensionContext, responsesUrl: string, providers: readonly string[], modelOverride?: string, hasExplicitResponsesUrl = false, useProviderBaseUrl = false): Promise<OpenAIAuth | undefined> {
	let models: ReturnType<typeof ctx.modelRegistry.getAll>;
	let invalidProviderUrlError: CustomOpenAIBaseUrlError | undefined;
	try {
		models = ctx.modelRegistry.getAll();
	} catch {
		return undefined;
	}
	for (const provider of providers) {
		const preferred = pickSearchModel(models.filter((model) => model.provider === provider));
		if (!preferred) continue;
		let resolved: Awaited<ReturnType<typeof ctx.modelRegistry.getApiKeyAndHeaders>>;
		try {
			resolved = await ctx.modelRegistry.getApiKeyAndHeaders(preferred);
		} catch {
			continue;
		}
		if (!resolved.ok || !resolved.apiKey) continue;
		const model = modelOverride ? models.find((entry) => entry.provider === provider && entry.id === modelOverride) : preferred;
		if (!hasExplicitResponsesUrl && !useProviderBaseUrl && providerOwnsRequest(ctx.modelRegistry, model ?? preferred)) {
			if (!model) throw new Error(`OpenAI search model ${provider}/${modelOverride} is not in Pi's model list`);
			return { provider, apiKey: resolved.apiKey, model: model.id, headers: {}, responsesUrl, piProvider: { registry: ctx.modelRegistry, model } };
		}
		// Auth can override the model's base URL. Do not guess Responses/web_search
		// support from a gateway URL, or pair its credential with the official API.
		const baseUrl = resolved.baseUrl ?? preferred.baseUrl;
		const isOfficialBaseUrl = isOfficialOpenAIBaseUrl(baseUrl);
		// Pi sends credentials for the official API base directly to api.openai.com, including
		// "Sign in with ChatGPT" access tokens, which are ChatGPT JWTs but not Codex credentials.
		const useCodexEndpoint = provider === "openai-codex" || (!isOfficialBaseUrl && isCodexJwt(resolved.apiKey));
		if (!hasExplicitResponsesUrl && !useProviderBaseUrl && !useCodexEndpoint && baseUrl !== undefined && !isOfficialBaseUrl) {
			throw new CustomOpenAIBaseUrlError(`OpenAI web search cannot reuse Pi credentials with a custom baseUrl by default. Set openaiResponsesUrl in ${CONFIG_PATH} to the full Responses endpoint for this credential.`);
		}
		let providerResponsesUrl = responsesUrl;
		if (useProviderBaseUrl) {
			try {
				providerResponsesUrl = resolveProviderResponsesUrl(baseUrl, useCodexEndpoint);
			} catch (err) {
				if (!(err instanceof CustomOpenAIBaseUrlError)) throw err;
				invalidProviderUrlError ??= err;
				continue;
			}
		}
		return {
			provider,
			apiKey: resolved.apiKey,
			model: modelOverride ?? preferred.id,
			headers: resolved.headers ?? {},
			responsesUrl: providerResponsesUrl,
			useCodexEndpoint,
			...(useProviderBaseUrl ? { useProviderBaseUrl: true } : {}),
		};
	}
	if (invalidProviderUrlError) throw invalidProviderUrlError;
	return undefined;
}

export async function resolveOpenAIAuth(ctx?: ExtensionContext, signal?: AbortSignal, model?: string): Promise<OpenAIAuth | undefined> {
	const config = loadConfig();
	const responsesUrl = resolveConfiguredResponsesUrl(config.openaiResponsesUrl);
	const useProviderBaseUrl = resolveUseProviderBaseUrl(config);
	const modelOverride = model ?? resolveConfiguredSearchModel(config.openaiSearchModel);
	const providers = resolveConfiguredSearchProviders(config.openaiSearchProviders);
	if (ctx) {
		const auth = await resolvePiAuth(ctx, responsesUrl, providers, modelOverride, config.openaiResponsesUrl !== undefined, useProviderBaseUrl);
		if (auth) return auth;
	}
	if (useProviderBaseUrl) {
		throw new CustomOpenAIBaseUrlError("OpenAI search configuration: openaiUseProviderBaseUrl requires selected Pi provider credentials and a baseUrl; set openaiResponsesUrl for standalone API keys");
	}

	const hasSource = hasCredentialSource({
		provider: "OpenAI",
		configuredValue: config.openaiApiKey,
		environmentValue: process.env.OPENAI_API_KEY,
	});
	if (!hasSource) return undefined;
	const apiKey = await resolveCredential({
		provider: "OpenAI",
		configuredValue: config.openaiApiKey,
		environmentValue: process.env.OPENAI_API_KEY,
		signal,
	});
	return apiKey
		? { provider: "openai", apiKey, model: modelOverride ?? "gpt-6-luna", headers: {}, responsesUrl }
		: undefined;
}

export async function isOpenAISearchAvailable(ctx?: ExtensionContext): Promise<boolean> {
	const config = loadConfig();
	const responsesUrl = resolveConfiguredResponsesUrl(config.openaiResponsesUrl);
	const useProviderBaseUrl = resolveUseProviderBaseUrl(config);
	const providers = resolveConfiguredSearchProviders(config.openaiSearchProviders);
	try {
		if (ctx && await resolvePiAuth(ctx, responsesUrl, providers, undefined, config.openaiResponsesUrl !== undefined, useProviderBaseUrl)) return true;
	} catch (err) {
		if (err instanceof CustomOpenAIBaseUrlError) return false;
		throw err;
	}
	if (useProviderBaseUrl) return false;
	return hasCredentialSource({
		provider: "OpenAI",
		configuredValue: config.openaiApiKey,
		environmentValue: process.env.OPENAI_API_KEY,
	});
}

async function resolveCurrentModelAuth(ctx: ExtensionContext, signal?: AbortSignal): Promise<OpenAIAuth> {
	const model = ctx.model;
	if (!model || !isCurrentModelHostedSearchEligible(ctx)) {
		throw new Error("Current model is not eligible for OpenAI or Azure hosted web search");
	}
	if (providerOwnsRequest(ctx.modelRegistry, model)) {
		return { provider: "openai", apiKey: "", model: model.id, headers: {}, responsesUrl: "", piProvider: { registry: ctx.modelRegistry, model } };
	}
	const resolved = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (signal?.aborted) signal.throwIfAborted();
	if (!resolved.ok) throw new Error(`OpenAI current model authentication failed: ${resolved.error}`);
	if (!resolved.apiKey) throw new Error("OpenAI current model authentication failed: API key unavailable");
	// Resolve the destination together with credentials; auth may override baseUrl.
	const target = resolveCurrentModelSearchTarget({ ...model, baseUrl: resolved.baseUrl ?? model.baseUrl });
	return {
		provider: "openai",
		apiKey: resolved.apiKey,
		model: model.id,
		headers: resolved.headers ?? {},
		responsesUrl: target.responsesUrl,
		useCodexEndpoint: target.useCodexEndpoint,
	};
}

function buildInstructions(options: SearchOptions): string {
	const lines = [
		"Search the web and return a concise answer grounded only in the web results.",
		"Include clickable source citations in the response text when possible.",
	];

	if (options.recencyFilter) {
		const labels: Record<string, string> = {
			day: "past 24 hours",
			week: "past week",
			month: "past month",
			year: "past year",
		};
		lines.push(`Prefer sources from the ${labels[options.recencyFilter]}.`);
	}

	if (typeof options.numResults === "number" && Number.isFinite(options.numResults) && options.numResults > 0) {
		lines.push(`Prefer around ${Math.min(Math.floor(options.numResults), 20)} distinct sources.`);
	}

	const filters = normalizeDomainFilters(options.domainFilter);
	if (filters?.allowedDomains?.length) lines.push(`Only use sources from: ${filters.allowedDomains.join(", ")}.`);
	if (filters?.blockedDomains?.length) lines.push(`Do not use sources from: ${filters.blockedDomains.join(", ")}.`);

	return lines.join(" ");
}

function buildWebSearchTool(options: SearchOptions): Record<string, unknown> {
	const tool: Record<string, unknown> = { type: "web_search" };
	const filters = normalizeDomainFilters(options.domainFilter);
	if (filters) {
		tool.filters = {
			...(filters.allowedDomains ? { allowed_domains: filters.allowedDomains } : {}),
			...(filters.blockedDomains ? { blocked_domains: filters.blockedDomains } : {}),
		};
	}
	return tool;
}

interface ParsedOpenAIResponse {
	payload: Record<string, unknown>;
	webSearchCallSeen: boolean;
}

function isWebSearchCall(item: unknown): boolean {
	return !!item && typeof item === "object" && (item as { type?: unknown }).type === "web_search_call";
}

async function parseOpenAIResponse(response: Response): Promise<ParsedOpenAIResponse> {
	const text = await response.text();
	const trimmed = text.trim();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			const parsed = JSON.parse(trimmed);
			const payload = Array.isArray(parsed)
				? { output: parsed }
				: parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : { output: [] };
			const output = Array.isArray(payload.output) ? payload.output : [];
			return { payload, webSearchCallSeen: output.some(isWebSearchCall) };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			throw new Error(`OpenAI API returned invalid JSON: ${message}`);
		}
	}

	const outputItems: unknown[] = [];
	let completedResponse: Record<string, unknown> | null = null;
	let webSearchCallSeen = false;
	let streamError: { code?: unknown; type?: unknown; message?: unknown } | null = null;
	for (const line of text.split("\n")) {
		if (!line.startsWith("data: ")) continue;
		const data = line.slice(6).trim();
		if (!data || data === "[DONE]") continue;
		try {
			const parsed = JSON.parse(data) as Record<string, unknown>;
			// The API can fail mid-stream with HTTP 200: a terminal `error` event and
			// `response.failed` carry the real error (e.g. quota exhaustion), while no
			// output items or completed response ever arrive. Surface it faithfully.
			// `error` events are terminal in the Responses API, so a captured stream
			// error deliberately takes precedence over any output parsed afterwards.
			if (parsed.type === "error") {
				const err = parsed.error;
				streamError ??= err && typeof err === "object"
					? err as { code?: unknown; type?: unknown; message?: unknown }
					: { code: parsed.code, message: typeof err === "string" ? err : (typeof parsed.message === "string" ? parsed.message : undefined) };
			}
			if (typeof parsed.type === "string" && parsed.type.startsWith("response.web_search_call")) webSearchCallSeen = true;
			if (parsed.type === "response.output_item.done" && parsed.item) {
				outputItems.push(parsed.item);
				webSearchCallSeen ||= isWebSearchCall(parsed.item);
			}
			if ((parsed.type === "response.failed" || parsed.type === "response.incomplete" || parsed.type === "response.done" || parsed.type === "response.completed") && parsed.response && typeof parsed.response === "object") {
				completedResponse = parsed.response as Record<string, unknown>;
				const responseError = (completedResponse as { error?: unknown }).error;
				if (responseError && typeof responseError === "object") {
					streamError ??= responseError as { code?: unknown; type?: unknown; message?: unknown };
				}
				// A failed response can carry `error: null`; never let its partial
				// output pass for a successful search.
				if (parsed.type === "response.failed") {
					// Wording keeps "invalid response" so provider routing classifies
					// this the same as the old "no web_search_call" outcome.
					streamError ??= { message: "response stream failed with no error payload (invalid response)" };
				}
			}
		} catch {
		}
	}

	if (streamError) {
		const code = typeof streamError.code === "string" ? streamError.code : undefined;
		const type = typeof streamError.type === "string" ? streamError.type : undefined;
		const message = typeof streamError.message === "string" && streamError.message.trim().length > 0
			? streamError.message
			: "OpenAI API stream failed";
		const detail = [type, code].filter(Boolean).join("/");
		throw new Error(`OpenAI API stream error${detail ? ` (${detail})` : ""}: ${message}`);
	}

	if (completedResponse) {
		const output = Array.isArray(completedResponse.output) ? completedResponse.output : [];
		const payload = output.length > 0 ? completedResponse : { ...completedResponse, output: outputItems };
		return { payload, webSearchCallSeen: webSearchCallSeen || output.some(isWebSearchCall) };
	}
	if (outputItems.length > 0) return { payload: { output: outputItems }, webSearchCallSeen: webSearchCallSeen || outputItems.some(isWebSearchCall) };
	throw new Error("OpenAI API returned no parseable response output");
}

function cleanSourceUrl(rawUrl: string): string {
	try {
		const url = new URL(rawUrl);
		if (url.searchParams.get("utm_source") === "openai") url.searchParams.delete("utm_source");
		return url.toString();
	} catch {
		return rawUrl.replace(/[?&]utm_source=openai$/, "");
	}
}

function extractSnippetAround(text: string, start: unknown, end: unknown): string {
	if (typeof start !== "number" || typeof end !== "number" || !text) return "";
	const before = Math.max(0, start - 100);
	const after = Math.min(text.length, end + 100);
	const snippet = text.slice(before, after).replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim();
	return snippet.length > 300 ? `${snippet.slice(0, 297)}...` : snippet;
}

function addResult(results: SearchResult[], seen: Set<string>, url: unknown, title: unknown, snippet = "", generated = false): void {
	if (typeof url !== "string" || url.trim().length === 0) return;
	const cleanUrl = cleanSourceUrl(url);
	if (seen.has(cleanUrl)) return;
	seen.add(cleanUrl);
	results.push({
		title: typeof title === "string" && title.trim().length > 0 ? title : cleanUrl,
		url: cleanUrl,
		snippet,
		...(generated && snippet ? { snippetSource: "generated" as const } : {}),
	});
}

function extractSearchResults(output: unknown[], numResults: number | undefined): SearchResult[] {
	const results: SearchResult[] = [];
	const seenUrls = new Set<string>();

	for (const item of output) {
		if (!item || typeof item !== "object" || (item as { type?: unknown }).type !== "message") continue;
		const content = (item as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			if (!part || typeof part !== "object") continue;
			const text = typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "";
			const annotations = (part as { annotations?: unknown }).annotations;
			if (!Array.isArray(annotations)) continue;
			for (const annotation of annotations) {
				if (!annotation || typeof annotation !== "object" || (annotation as { type?: unknown }).type !== "url_citation") continue;
				addResult(
					results,
					seenUrls,
					(annotation as { url?: unknown }).url,
					(annotation as { title?: unknown }).title,
					extractSnippetAround(text, (annotation as { start_index?: unknown }).start_index, (annotation as { end_index?: unknown }).end_index),
					true,
				);
			}
		}
	}

	for (const item of output) {
		if (!item || typeof item !== "object" || (item as { type?: unknown }).type !== "web_search_call") continue;
		const value = item as { action?: unknown; sources?: unknown; results?: unknown };
		const actionSources = value.action && typeof value.action === "object"
			? (value.action as { sources?: unknown }).sources
			: undefined;
		const sourceGroups = [actionSources, value.sources, value.results];
		for (const group of sourceGroups) {
			if (!Array.isArray(group)) continue;
			for (const source of group) {
				if (!source || typeof source !== "object") continue;
				const record = source as Record<string, unknown>;
				addResult(results, seenUrls, record.url ?? record.source_website_url, record.title ?? record.caption);
			}
		}
	}

	if (typeof numResults === "number" && Number.isFinite(numResults) && numResults > 0) {
		return results.slice(0, Math.min(Math.floor(numResults), 20));
	}
	return results;
}

function extractAnswer(output: unknown[]): string {
	const parts: string[] = [];
	for (const item of output) {
		if (!item || typeof item !== "object" || (item as { type?: unknown }).type !== "message") continue;
		const content = (item as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			if (!part || typeof part !== "object") continue;
			const text = (part as { text?: unknown }).text;
			if (typeof text === "string" && text.trim().length > 0) parts.push(text);
		}
	}
	return parts.join("\n").trim();
}

function isAlphaSearchEnabled(): boolean {
	const value = loadConfig().openaiUseAlphaSearch;
	if (value === undefined) return false;
	if (typeof value !== "boolean") {
		throw new Error(`openaiUseAlphaSearch in ${CONFIG_PATH} must be a boolean`);
	}
	return value;
}

function resolveAlphaSearchUrl(responsesUrl: string): string {
	const url = new URL(responsesUrl);
	const pathname = url.pathname.replace(/\/+$/u, "");
	if (!pathname.endsWith("/responses")) {
		throw new Error("OpenAI alpha/search configuration: endpoint path must end with /responses");
	}
	url.pathname = `${pathname.slice(0, -"/responses".length)}/alpha/search`;
	return url.toString();
}

function buildAlphaSearchBody(query: string, options: SearchOptions, model: string): Record<string, unknown> {
	const filters = normalizeDomainFilters(options.domainFilter);
	if (filters?.blockedDomains?.length) {
		throw new OpenAIAlphaSearchUnsupportedError("OpenAI alpha/search: unsupported excluded domains; use another search provider or disable openaiUseAlphaSearch");
	}
	return {
		id: randomUUID(),
		model,
		commands: {
			search_query: [{
				q: query,
				...(options.recencyFilter ? { recency: recencyOffsetDays(options.recencyFilter) } : {}),
				...(filters?.allowedDomains ? { domains: filters.allowedDomains } : {}),
			}],
		},
	};
}

function buildAlphaSearchHeaders(headers: Record<string, string>, apiKey: string): Headers {
	const result = new Headers(headers);
	for (const name of ["OpenAI-Beta", "Session_ID", "Conversation_ID", "X-Codex-Beta-Features", "X-Codex-Turn-State", "x-openai-internal-codex-responses-lite"]) {
		result.delete(name);
	}
	result.set("Authorization", `Bearer ${apiKey}`);
	result.set("Content-Type", "application/json");
	result.set("Accept", "application/json");
	result.set("Originator", "codex_cli_rs");
	return result;
}

async function parseAlphaSearchResponse(response: Response, numResults = 5): Promise<SearchResponse> {
	const text = await response.text();
	let payload: unknown;
	try {
		payload = JSON.parse(text);
	} catch {
		throw new Error("OpenAI alpha/search returned invalid JSON");
	}
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		throw new Error("OpenAI alpha/search returned an invalid response");
	}
	const record = payload as Record<string, unknown>;
	const answer = typeof record.output === "string" ? record.output.trim() : "";
	const results: SearchResult[] = [];
	const seen = new Set<string>();
	for (const item of Array.isArray(record.results) ? record.results : []) {
		if (!item || typeof item !== "object" || item.type !== "text_result" || typeof item.url !== "string") continue;
		try {
			const url = new URL(item.url);
			if (url.protocol !== "http:" && url.protocol !== "https:") continue;
		} catch {
			continue;
		}
		addResult(results, seen, item.url, item.title, typeof item.snippet === "string" ? item.snippet : "");
	}
	if (!answer && results.length === 0) {
		throw new Error("OpenAI alpha/search returned no parseable results or plaintext output");
	}
	return {
		answer,
		results: typeof numResults === "number" && Number.isFinite(numResults) && numResults > 0
			? results.slice(0, Math.min(Math.floor(numResults), 20))
			: results,
	};
}

function toSearchResponse(parsed: ParsedOpenAIResponse, numResults: number | undefined): SearchResponse {
	const output = Array.isArray(parsed.payload.output) ? parsed.payload.output : [];
	if (!parsed.webSearchCallSeen) throw new Error("OpenAI web_search returned no web_search_call");
	const answer = extractAnswer(output);
	const results = extractSearchResults(output, numResults);
	if (!answer && results.length === 0) {
		throw new Error("OpenAI web_search returned no answer or sources");
	}
	return { answer, results };
}

// The provider sends the request with its own credential. onPayload adds the hosted tool, and the
// provider's raw stream events are parsed the same way as a direct response.
async function runViaPiProvider(
	query: string,
	options: SearchOptions,
	target: PiProviderTarget,
	ctx?: Pick<ExtensionContext, "sessionManager">,
): Promise<SearchResponse> {
	const activityId = activityMonitor.logStart({ type: "api", query });
	const deadline = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
	const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
	const abortError = () => new Error(options.signal?.aborted ? "Aborted" : `OpenAI request timed out after ${SEARCH_TIMEOUT_MS / 1000}s`);
	const instructions = buildInstructions(options);
	const events: unknown[] = [];
	let status = 0;
	try {
		const stream = target.registry.streamSimple(target.model, {
			systemPrompt: instructions,
			messages: [{ role: "user", content: query, timestamp: Date.now() }],
		}, {
			signal,
			transport: "sse",
			maxRetries: 0,
			cacheRetention: "none",
			sessionId: ctx?.sessionManager?.getSessionId?.(),
			onPayload: (payload) => ({
				...(payload as Record<string, unknown>),
				instructions,
				tools: [buildWebSearchTool(options)],
				include: ["web_search_call.action.sources"],
				store: false,
				stream: true,
				tool_choice: "required",
				parallel_tool_calls: true,
			}),
			onResponse: (response) => { status = response.status; },
			onProviderStreamEvent: (event) => { events.push(event); },
		});
		let message: Awaited<ReturnType<typeof stream.result>>;
		try {
			// A provider that ignores the signal must not hold the search past its deadline.
			message = await awaitWithAbort(stream.result(), signal);
		} catch (err) {
			throw signal.aborted ? abortError() : err;
		}
		if (message.stopReason === "aborted") throw abortError();
		if (status >= 400) throw new Error(`OpenAI API error ${status}: ${(message.errorMessage ?? "").slice(0, 300)}`);
		const sse = () => new Response(events.map((event) => `data: ${JSON.stringify(event)}`).join("\n"));
		if (message.stopReason === "error") {
			// A stream that fails after HTTP 200 carries an error event; report it as the direct path does.
			const streamError = await parseOpenAIResponse(sse()).then(() => undefined, (err: Error) => err);
			throw streamError?.message.startsWith("OpenAI API stream error") ? streamError : new Error(`OpenAI API request failed: ${message.errorMessage || "unknown error"}`);
		}
		if (events.length === 0) throw new Error(`OpenAI web_search returned no web_search_call: provider ${target.model.provider} did not report its stream events`);
		const result = toSearchResponse(await parseOpenAIResponse(sse()), options.numResults);
		activityMonitor.logComplete(activityId, status || 200);
		return result;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (message.toLowerCase().includes("abort")) activityMonitor.logComplete(activityId, 0);
		else activityMonitor.logError(activityId, message);
		throw err;
	}
}

async function runOpenAISearch(
	query: string,
	options: SearchOptions,
	auth: OpenAIAuth,
	ctx?: Pick<ExtensionContext, "sessionManager">,
): Promise<SearchResponse> {
	const useAlphaSearch = isAlphaSearchEnabled();
	if (auth.piProvider) {
		if (useAlphaSearch) {
			throw new OpenAIAlphaSearchUnsupportedError("OpenAI alpha/search is not available through a Pi provider that sends its own requests; disable openaiUseAlphaSearch to use hosted web_search");
		}
		return runViaPiProvider(query, options, auth.piProvider, ctx);
	}
	const useCodexEndpoint = auth.useCodexEndpoint ?? (auth.provider === "openai-codex" || isCodexJwt(auth.apiKey));
	const responsesUrl = useCodexEndpoint && !auth.useProviderBaseUrl ? CODEX_RESPONSES_URL : auth.responsesUrl;
	const isAzure = isAzureResponsesUrl(new URL(responsesUrl));
	if (isAzure && useAlphaSearch) {
		throw new OpenAIAlphaSearchUnsupportedError("Azure OpenAI does not support Codex alpha/search; disable openaiUseAlphaSearch to use hosted web_search");
	}
	if (useAlphaSearch) options.signal?.throwIfAborted();
	const requestUrl = useAlphaSearch ? resolveAlphaSearchUrl(responsesUrl) : responsesUrl;
	const body = useAlphaSearch ? buildAlphaSearchBody(query, options, auth.model) : {
		model: auth.model,
		instructions: buildInstructions(options),
		input: [{ role: "user", content: [{ type: "input_text", text: query }] }],
		tools: [buildWebSearchTool(options)],
		include: ["web_search_call.action.sources"],
		store: false,
		stream: true,
		tool_choice: "required" as const,
		parallel_tool_calls: true,
	};
	const activityId = activityMonitor.logStart({ type: "api", query });
	const headers: Record<string, string> = {
		...toRequestHeaders(auth.headers),
		Authorization: `Bearer ${auth.apiKey}`,
		"Content-Type": "application/json",
		"OpenAI-Beta": "responses=experimental",
	};
	if (useCodexEndpoint) {
		const accountId = extractAccountId(auth.apiKey);
		if (accountId) headers["chatgpt-account-id"] = accountId;
		headers.originator = "pi";
	}
	const requestHeaders = applyOpenCodeDestinationHeaders(
		useAlphaSearch ? buildAlphaSearchHeaders(headers, auth.apiKey) : headers,
		requestUrl,
		ctx,
	);

	if (isAzure) {
		for (const name of ["Authorization", "api-key", "OpenAI-Beta", "chatgpt-account-id", "originator"]) requestHeaders.delete(name);
		if (decodeJwtPayload(auth.apiKey)) {
			requestHeaders.set("Authorization", `Bearer ${auth.apiKey}`);
		} else {
			requestHeaders.set("api-key", auth.apiKey);
		}
	}

	try {
		const response = await fetchWithCredentialRedirects(requestUrl, {
			method: "POST",
			headers: requestHeaders,
			body: JSON.stringify(body),
			signal: options.signal
				? AbortSignal.any([AbortSignal.timeout(SEARCH_TIMEOUT_MS), options.signal])
				: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
		}, ["Authorization", "api-key", "x-opencode-session", "x-opencode-client", "chatgpt-account-id", ...Object.keys(auth.headers)]);

		if (!response.ok) {
			activityMonitor.logError(activityId, `HTTP ${response.status}`);
			const errorText = redactCredential(await response.text(), auth.apiKey);
			const ErrorType = useAlphaSearch && [404, 405, 501].includes(response.status)
				? OpenAIAlphaSearchUnsupportedError
				: Error;
			throw new ErrorType(`OpenAI ${useAlphaSearch ? "alpha/search " : ""}API error ${response.status}: ${errorText.slice(0, 300)}`);
		}

		if (useAlphaSearch) {
			const result = await parseAlphaSearchResponse(response, options.numResults);
			activityMonitor.logComplete(activityId, response.status);
			return result;
		}
		const result = toSearchResponse(await parseOpenAIResponse(response), options.numResults);
		activityMonitor.logComplete(activityId, response.status);
		return result;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		const redactedMessage = redactCredential(message, auth.apiKey);
		if (redactedMessage.toLowerCase().includes("abort")) {
			activityMonitor.logComplete(activityId, 0);
		} else {
			activityMonitor.logError(activityId, redactedMessage);
		}
		if (redactedMessage === message) throw err;
		const redactedError = new Error(redactedMessage);
		if (err instanceof Error) redactedError.name = err.name;
		throw redactedError;
	}
}

export async function searchWithOpenAI(
	query: string,
	options: SearchOptions = {},
	ctx?: ExtensionContext,
): Promise<SearchResponse> {
	const auth = await resolveOpenAIAuth(ctx, options.signal, options.model);
	if (!auth) {
		throw new Error(
			"OpenAI web search unavailable. Either:\n" +
			"  1. Use /login to sign in with a Codex subscription\n" +
			`  2. Create ${CONFIG_PATH} with { "openaiApiKey": "your-key" }\n` +
			"  3. Set OPENAI_API_KEY environment variable",
		);
	}
	return runOpenAISearch(query, options, auth, ctx);
}

export async function searchWithCurrentModelOpenAI(
	query: string,
	options: SearchOptions = {},
	ctx?: ExtensionContext,
): Promise<SearchResponse> {
	if (!ctx) throw new Error("OpenAI current-model search requires an extension context");
	const auth = await resolveCurrentModelAuth(ctx, options.signal);
	return runOpenAISearch(query, options, auth, ctx);
}
