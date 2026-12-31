import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text, truncateToWidth, type KeyId } from "@earendil-works/pi-tui";
import { Type, type TOptional, type TString, type TUnsafe } from "typebox";
import type { ExtractedContent, ExtractOptions } from "./extract.ts";
import { normalizeFetchContentParams } from "./fetch-params.ts";
import { answerFromPage } from "./page-query.ts";
import { rewriteSearchQuery } from "./query-rewrite.ts";
import { clearCloneCache, releaseClonesUnusedSince, touchClones } from "./github-extract.ts";
import { ALL_SEARCH_PROVIDERS, getAllowedSearchProviders, getAvailableCustomSearchProviders, getConfiguredSearchRouting, parseProviderArgument, RESOLVED_SEARCH_PROVIDERS, search, type AttributedSearchResponse, type BuiltinSearchProvider, type ProviderAvailability, type SearchProvider, type SearchProviderSelection, type ResolvedSearchProvider } from "./gemini-search.ts";
export type { ProviderAvailability } from "./gemini-search.ts";
import { formatSeconds, getWebSearchConfigDir, resolveCuratorNetworkConfig, runWithProxy } from "./utils.ts";
import { getRetrievalOnlyPolicy, RETRIEVAL_ONLY_DESCRIPTION_SUFFIX, retrievalOnlyError } from "./retrieval-only.ts";
import {
	deleteHeldResult,
	generateId,
	getAllResults,
	holdResults,
	loadSessionResults,
	releaseResults,
	storeFetchedContentResult,
	type QueryResultData,
	type StoredSearchData,
} from "./storage.ts";
import { activityMonitor, type ActivityEntry } from "./activity.ts";
import type { CuratorSearchEntry, CuratorServerHandle, IndexedCuratorSearchEntry } from "./curator-server.ts";
import {
	buildDeterministicSummary,
	generateSummaryDraft,
	SUMMARY_GENERATION_DEADLINE_MS,
	type SummaryGenerationContext,
	type SummaryMeta,
} from "./summary-review.ts";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { platform } from "node:os";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { isPerplexityAvailable } from "./perplexity.ts";
import { isExaAvailable } from "./exa.ts";
import { isGeminiApiAvailable } from "./gemini-api.ts";
import { browserCookieAccessHint, getActiveGoogleEmail, getGeminiWebAvailabilityDiagnostic, getGeminiWebAvailabilityDiagnosticDetails, isGeminiWebAvailable } from "./gemini-web.ts";
import { clearGeminiWebConfigCache, getBrowserCookieSelectionFromConfig, grantBrowserCookieAccessForSession, isBrowserCookieAccessAllowed, isBrowserCookieAccessTurnedOff, revokeBrowserCookieAccessForSession, type BrowserCookieConsent } from "./gemini-web-config.ts";
import { detectBrowserProfiles } from "./chrome-cookies.ts";
import { isBraveAvailable } from "./brave.ts";
import { isCurrentModelHostedSearchEligible, isOpenAISearchAvailable, isOpenAISubscriptionModelSelected } from "./openai-search.ts";
import { isParallelAvailable } from "./parallel.ts";
import { isParallelMcpAvailable } from "./parallel-mcp.ts";
import { parseStringifiedArrays } from "./tool-arguments.ts";
import { isTinyFishAvailable } from "./tinyfish.ts";
import { isSearchinfinityAvailable } from "./searchinfinity.ts";
import { isQueritAvailable } from "./querit.ts";
import { isTavilyAvailable } from "./tavily.ts";
import { isTabstackAvailable } from "./tabstack.ts";
import { isYouAvailable } from "./you.ts";
import { isFirecrawlAvailable } from "./firecrawl.ts";
import { isJinaSearchAvailable } from "./jina-search.ts";
import { isKagiAvailable } from "./kagi.ts";
import { isBochaAvailable } from "./bocha.ts";
import { isOllamaAvailable } from "./ollama.ts";
import { isSearXNGAvailable } from "./searxng.ts";
import { isDegoogAvailable } from "./degoog.ts";
import { isDuckDuckGoAvailable } from "./duckduckgo.ts";
import { isAnySearchAvailable } from "./anysearch.ts";
import { isXaiSearchAvailable } from "./xai-search.ts";
import { isMistralAvailable } from "./mistral-search.ts";
import { isKimiSearchAvailable } from "./kimi-search.ts";
import { isKeenableAvailable } from "./keenable.ts";
import { isCeramicAvailable } from "./ceramic.ts";
import { isLinkupAvailable } from "./linkup.ts";
import { isNineRouterAvailable } from "./ninerouter.ts";
import { isCloudflareSearchAvailable } from "./cloudflare-search.ts";
import { isDeepSeekAvailable } from "./deepseek.ts";
import { isBaizhiAvailable } from "./baizhi.ts";
import { isZaiAvailable } from "./zai.ts";
import { isValyuAvailable } from "./valyu.ts";
import { buildSearchErrorPlan, type SearchErrorDetails, type SearchErrorPlan } from "./render-search-error.ts";
import { findModelWithProviderRouting, isModelInScope, resolveHelperModelSelector } from "./summary-model-scope.ts";
import { registerCuratorRunLifecycle, resolveWebSearchWorkflow, type WebSearchWorkflow } from "./curator-run.ts";
import { registerWebToolActivation } from "./tool-activation.ts";
import { showUpgradeNotice } from "./upgrade-notice.ts";
import {
	createWebToolCore,
	DEFAULT_TOOL_NAMES,
	expandQueryString,
	fetchAllContent,
	fetchUncoveredContent,
	getMaxInlineContentChars,
	isToolEnabled,
	loadConfig,
	markToolError,
	normalizeProviderInput,
	normalizeQueryList,
	noQueryResult,
	noQueryText,
	normalizeRecencyFilter,
	parseConfigRoot,
	registeredFetchToolNames,
	resolveFetchModeConfig,
	resolveRequestedProvider,
	runSearchQueries,
	storedContentSourceNames,
	stripThumbnails,
	toCuratorProvider,
	WEB_SEARCH_CONFIG_PATH,
	withRegisteredFetchOptions,
	type FetchedContentData,
	type FetchMode,
	type SearchReturnOptions,
	type SummaryWorkflow,
	type ToolNames,
	type WebSearchCallOptions,
	type WebSearchConfig,
} from "./web-tool-core.ts";

// Match pi-ai's StringEnum without loading its compat barrel during registration.
function StringEnum<T extends string[]>(values: T, options?: { description?: string; default?: T[number] }) {
	return Type.Unsafe<T[number]>({
		type: "string",
		enum: values,
		...(options?.description && { description: options.description }),
		...(options?.default && { default: options.default }),
	});
}

type ExtensionTheme = ExtensionContext["ui"]["theme"];

// structuredContent shapes that codemode scripts receive (web-tool-contract.ts),
// on success and on isError results.
const nullableString = (description: string) => Type.Union([Type.String(), Type.Null()], { description });
const webSearchOutputSchema = Type.Object({
	responseId: Type.String({ description: "Id of the stored search results" }),
	fetchId: nullableString("Stored page content id when includeContent fetched or started fetching content, else null"),
	queries: Type.Array(Type.Object({
		query: Type.String(),
		answer: Type.String({ description: "Provider answer text, empty when the provider returned only results" }),
		error: nullableString("Why this query failed, null on success"),
		provider: Type.Optional(Type.String()),
		providers: Type.Optional(Type.Array(Type.String())),
		results: Type.Array(Type.Object({ title: Type.String(), url: Type.String(), snippet: Type.String() })),
	})),
});
const fetchContentOutputSchema = Type.Object({
	responseId: nullableString("Id of the stored content, null when nothing was stored"),
	urls: Type.Array(Type.Object({
		url: Type.String(),
		title: Type.String(),
		content: Type.String({ description: "Full extracted content, not limited by the inline character cap" }),
		error: nullableString("Why this URL failed, null on success"),
		mimeType: Type.Optional(Type.String()),
		status: Type.Optional(Type.Number()),
		duration: Type.Optional(Type.Number()),
		extraction: Type.Optional(Type.Union([
			Type.Object({
				fields: Type.Record(Type.String(), Type.Object({
					status: Type.Union([Type.Literal("extracted"), Type.Literal("uncertain"), Type.Literal("null")], { description: "null means not on the page" }),
					value: Type.Optional(Type.Unknown({ description: "Typed value when extracted" })),
					guess: Type.Optional(Type.Unknown({ description: "Unconfirmed value when uncertain" })),
					confidence: Type.Optional(Type.Number()),
					line: Type.Optional(Type.String({ description: "Page line the text or number value was found on" })),
					notFound: Type.Optional(Type.Boolean({ description: "Uncertain because the text is not on the page" })),
				})),
				cut: Type.Boolean({ description: "Only the first part of the page was read" }),
			}),
			Type.Object({ error: Type.String({ description: "Why extraction failed for this fetched page" }) }),
		], { description: "Extract mode only, for each fetched URL" })),
	})),
});

/** Shared collapsed/expanded renderer for an error/cancel plan produced by
 * buildSearchErrorPlan(). Used by every tool renderResult's error branch so
 * Ctrl+O (app.tools.expand) reveals diagnostics instead of a dead-end single line. */
function renderSearchErrorPlan(plan: SearchErrorPlan, expanded: boolean, theme: ExtensionTheme) {
	if (expanded) {
		return new Text(plan.expanded.map((l, i) => i === 0 ? theme.fg("error", l) : theme.fg("toolOutput", l)).join("\n"), 0, 0);
	}
	const box = new Box(1, 0, (t) => theme.bg("toolErrorBg", t));
	box.addChild(new Text(theme.fg("error", plan.expanded[0]), 0, 0));
	for (const line of plan.collapsed) {
		box.addChild(new Text(theme.fg("dim", line), 0, 0));
	}
	if (plan.expandHint) {
		box.addChild(new Text(theme.fg("muted", plan.expandHint), 0, 0));
	}
	return box;
}

type CuratorWorkflow = "summary-review";
export type CuratorProvider = SearchProvider;

interface CuratorBootstrap {
	availableProviders: ProviderAvailability;
	defaultProvider: SearchProvider;
	timeoutSeconds: number;
}

function saveConfig(updates: Partial<WebSearchConfig>): void {
	let config: Record<string, unknown> = {};
	if (existsSync(WEB_SEARCH_CONFIG_PATH)) {
		config = parseConfigRoot(readFileSync(WEB_SEARCH_CONFIG_PATH, "utf-8"));
	}

	Object.assign(config, updates);
	const dir = getWebSearchConfigDir();
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	writeFileSync(WEB_SEARCH_CONFIG_PATH, JSON.stringify(config, null, 2) + "\n");
}

const TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const DEFAULT_SHORTCUTS = { curate: "ctrl+shift+s", activity: "ctrl+shift+w" } satisfies Record<string, KeyId>;
const DEFAULT_CURATOR_TIMEOUT_SECONDS = 20;
const DEFAULT_REMOTE_CURATOR_TIMEOUT_SECONDS = 60;
const MAX_CURATOR_TIMEOUT_SECONDS = 600;
const MAX_SUMMARY_GENERATION_DEADLINE_MS = 600_000;
const FETCH_MODE_DESCRIPTIONS: Record<FetchMode, string> = {
	readable: "main text as markdown",
	raw: "exact text body, direct HTTP only; no video or clone options",
	answer: "answer a prompt from fetched content only; no auth",
	extract: "read typed values named in fields; no auth",
};

// Keep primary query indexes stable for curator slots, then interleave additional
// provider entries deterministically instead of assigning by completion order.
function curatorResultIndex(queryIndex: number, entryIndex: number, queryCount: number): number {
	return entryIndex * queryCount + queryIndex;
}

function curatorResultIndexCapacity(queryCount: number): number {
	// Custom providers in a provider list add entries beyond the built-in count.
	return queryCount * Math.max(RESOLVED_SEARCH_PROVIDERS.length, getAllowedSearchProviders().length);
}

function isCommandEnabled(config: WebSearchConfig, name: "websearch" | "curator" | "search" | "google-account"): boolean {
	return config.commands?.[name]?.enabled !== false;
}

function resolveToolNames(config: WebSearchConfig): ToolNames {
	if (config.toolNames !== undefined && (!config.toolNames || typeof config.toolNames !== "object" || Array.isArray(config.toolNames))) {
		throw new Error(`toolNames in ${WEB_SEARCH_CONFIG_PATH} must be an object`);
	}
	const names = { ...DEFAULT_TOOL_NAMES };
	for (const key of Object.keys(DEFAULT_TOOL_NAMES) as Array<keyof ToolNames>) {
		const value = config.toolNames?.[key];
		if (value === undefined) continue;
		if (typeof value !== "string") throw new Error(`toolNames.${key} in ${WEB_SEARCH_CONFIG_PATH} must be a string`);
		const trimmed = value.trim();
		if (!TOOL_NAME_PATTERN.test(trimmed)) {
			throw new Error(`toolNames.${key} in ${WEB_SEARCH_CONFIG_PATH} must start with a letter and contain only letters, numbers, underscores, or hyphens`);
		}
		names[key] = trimmed;
	}
	const registeredKeys = (Object.keys(DEFAULT_TOOL_NAMES) as Array<keyof ToolNames>)
		.filter(key => isToolEnabled(config, key));
	const seen = new Map<string, keyof ToolNames>();
	for (const key of registeredKeys) {
		const name = names[key];
		if (name === "web_enable") throw new Error(`toolNames.${key} in ${WEB_SEARCH_CONFIG_PATH} uses reserved loader name web_enable`);
		const previous = seen.get(name);
		if (previous) throw new Error(`toolNames.${key} duplicates toolNames.${previous} in ${WEB_SEARCH_CONFIG_PATH}`);
		seen.set(name, key);
	}
	return names;
}

function loadConfigForExtensionInit(): WebSearchConfig {
	try {
		return loadConfig();
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error(`[pi-web-access] ${message}`);
		return {};
	}
}

function resolveCuratorSearchProvider(requested: unknown, current: SearchProviderSelection): SearchProviderSelection {
	const normalized = normalizeProviderInput(requested);
	if (!normalized || normalized === "auto") return current;
	return normalized === "all" && Array.isArray(current) ? current : normalized;
}

function normalizeCuratorTimeoutSeconds(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	const normalized = Math.floor(value);
	if (normalized < 1) return undefined;
	return Math.min(normalized, MAX_CURATOR_TIMEOUT_SECONDS);
}

function getCuratorTimeoutSeconds(): number {
	const source = loadConfig();
	const explicit = normalizeCuratorTimeoutSeconds(source.curatorTimeoutSeconds);
	if (explicit !== undefined) return explicit;
	// Remote users must notice and click a printed link, so allow more idle time.
	return resolveCuratorNetworkConfig().enabled ? DEFAULT_REMOTE_CURATOR_TIMEOUT_SECONDS : DEFAULT_CURATOR_TIMEOUT_SECONDS;
}

export function getSummaryGenerationDeadlineMs(): number {
	const value = loadConfig().summaryGenerationDeadlineMs;
	if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
		return SUMMARY_GENERATION_DEADLINE_MS;
	}
	return Math.min(value, MAX_SUMMARY_GENERATION_DEADLINE_MS);
}

export function getSummaryInstructions(): string | undefined {
	const value = loadConfig().summaryInstructions;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function readHelperModelKey(key: "summaryModel" | "queryRewriteModel"): string | undefined {
	const value: unknown = loadConfig()[key];
	if (value === undefined) return undefined;
	const message = `${key} in ${WEB_SEARCH_CONFIG_PATH} must be "current", "current:<level>", or "provider/model-id[:<level>]"`;
	if (typeof value !== "string") throw new Error(message);
	try {
		resolveHelperModelSelector(value, key);
	} catch {
		throw new Error(message);
	}
	return value.trim();
}

function shouldAutoOpenCuratorBrowser(config: WebSearchConfig): boolean {
	if (config.autoOpenBrowser === false) return false;
	if (resolveCuratorNetworkConfig().enabled && config.autoOpenBrowser !== true) return false;
	return true;
}

async function getProviderAvailability(ctx: ExtensionContext): Promise<ProviderAvailability> {
	const allowedProviders = new Set(getAllowedSearchProviders());
	const geminiWebAvail = allowedProviders.has("gemini") ? await getOptionalGeminiWebAvailability() : null;
	const geminiApiAvail = allowedProviders.has("gemini") && isGeminiApiAvailable();
	const providers = {
		openai: allowedProviders.has("openai") && await isOpenAISearchAvailable(ctx),
		brave: allowedProviders.has("brave") && isBraveAvailable(),
		parallel: allowedProviders.has("parallel") && isParallelAvailable(),
		"parallel-mcp": allowedProviders.has("parallel-mcp") && isParallelMcpAvailable(),
		tinyfish: allowedProviders.has("tinyfish") && isTinyFishAvailable(),
		searchinfinity: allowedProviders.has("searchinfinity") && isSearchinfinityAvailable(),
		querit: allowedProviders.has("querit") && isQueritAvailable(),
		tavily: allowedProviders.has("tavily") && isTavilyAvailable(),
		tabstack: allowedProviders.has("tabstack") && isTabstackAvailable(),
		you: allowedProviders.has("you") && isYouAvailable(),
		firecrawl: allowedProviders.has("firecrawl") && isFirecrawlAvailable(),
		jina: allowedProviders.has("jina") && isJinaSearchAvailable(),
		kagi: allowedProviders.has("kagi") && isKagiAvailable(),
		bocha: allowedProviders.has("bocha") && isBochaAvailable(),
		ollama: allowedProviders.has("ollama") && isOllamaAvailable(),
		searxng: allowedProviders.has("searxng") && isSearXNGAvailable(),
		degoog: allowedProviders.has("degoog") && isDegoogAvailable(),
		duckduckgo: allowedProviders.has("duckduckgo") && isDuckDuckGoAvailable(),
		perplexity: allowedProviders.has("perplexity") && isPerplexityAvailable(),
		exa: allowedProviders.has("exa") && isExaAvailable(),
		gemini: geminiApiAvail || !!geminiWebAvail,
		kimi: allowedProviders.has("kimi") && await isKimiSearchAvailable(ctx),
		anysearch: allowedProviders.has("anysearch") && isAnySearchAvailable(),
		xai: allowedProviders.has("xai") && await isXaiSearchAvailable(ctx),
		mistral: allowedProviders.has("mistral") && isMistralAvailable(),
		baizhi: allowedProviders.has("baizhi") && isBaizhiAvailable(),
		zai: allowedProviders.has("zai") && isZaiAvailable(),
		valyu: allowedProviders.has("valyu") && isValyuAvailable(),
		keenable: allowedProviders.has("keenable") && isKeenableAvailable(),
		ceramic: allowedProviders.has("ceramic") && isCeramicAvailable(),
		linkup: allowedProviders.has("linkup") && isLinkupAvailable(),
		ninerouter: allowedProviders.has("ninerouter") && isNineRouterAvailable(),
		cloudflare: allowedProviders.has("cloudflare") && isCloudflareSearchAvailable(),
		deepseek: allowedProviders.has("deepseek") && await isDeepSeekAvailable(ctx.modelRegistry),
	};
	return {
		all: ALL_SEARCH_PROVIDERS.some(provider => provider === "gemini" ? geminiApiAvail : providers[provider]),
		customProviders: getAvailableCustomSearchProviders(),
		...providers,
	};
}

async function getOptionalGeminiWebAvailability() {
	try {
		return await isGeminiWebAvailable();
	} catch {
		return null;
	}
}

function shouldPreferOpenAI(options: Pick<PendingCurate, "numResults" | "recencyFilter"> | undefined, preferOpenAICodexDefault: boolean): boolean {
	if (options?.recencyFilter) return false;
	if (typeof options?.numResults === "number" && Number.isFinite(options.numResults) && Math.floor(options.numResults) !== 5) {
		return false;
	}
	return preferOpenAICodexDefault;
}

async function loadCuratorBootstrap(
	requestedProvider: unknown,
	ctx: ExtensionContext,
	options?: Pick<PendingCurate, "numResults" | "recencyFilter">,
): Promise<CuratorBootstrap> {
	const provider = resolveRequestedProvider(requestedProvider);
	const availableProviders = await getProviderAvailability(ctx);
	if (Array.isArray(provider)) availableProviders.all = true;
	return {
		availableProviders,
		defaultProvider: resolveCuratorDefaultProvider(provider, availableProviders, ctx, options),
		timeoutSeconds: getCuratorTimeoutSeconds(),
	};
}

export function resolveCuratorDefaultProvider(
	provider: SearchProviderSelection,
	available: ProviderAvailability,
	ctx?: Parameters<typeof isOpenAISubscriptionModelSelected>[0],
	options?: Pick<PendingCurate, "numResults" | "recencyFilter">,
): SearchProvider {
	return resolveProvider(provider, available, options, isOpenAISubscriptionModelSelected(ctx), ctx);
}

function firstAvailableProvider(available: ProviderAvailability, preferOpenAI: boolean, fallback: ResolvedSearchProvider): ResolvedSearchProvider | "auto" {
	if (available.searxng) return "searxng";
	if (preferOpenAI && available.openai) return "openai";
	if (available.exa) return "exa";
	for (const provider of ALL_SEARCH_PROVIDERS) {
		if (provider === "ollama" && available.bocha) return "bocha";
		if (available[provider]) return provider;
	}
	const allowed = getAllowedSearchProviders();
	return allowed.includes(fallback) ? fallback : "auto";
}

function resolveProvider(
	provider: SearchProviderSelection,
	available: ProviderAvailability,
	options?: Pick<PendingCurate, "numResults" | "recencyFilter">,
	preferOpenAICodexDefault = false,
	ctx?: Pick<ExtensionContext, "model">,
): SearchProvider {
	if (Array.isArray(provider)) return "all";
	const preferOpenAI = shouldPreferOpenAI(options, preferOpenAICodexDefault);

	if (provider === "auto") {
		const routing = getConfiguredSearchRouting();
		if (routing) {
			for (const candidate of routing.providers) {
				if (candidate === "openai" && routing.useCurrentModel === true && !isCurrentModelHostedSearchEligible(ctx)) continue;
				if (available[candidate as BuiltinSearchProvider] || available.customProviders?.includes(candidate)) return candidate;
			}
			return routing.providers.find(candidate => candidate !== "openai" || routing.useCurrentModel !== true || isCurrentModelHostedSearchEligible(ctx)) ?? routing.providers[0];
		}
		return firstAvailableProvider(available, preferOpenAI, "exa");
	}
	if (provider === "all") {
		return available.all ? "all" : firstAvailableProvider(available, preferOpenAI, "exa");
	}
	if (ALL_SEARCH_PROVIDERS.includes(provider as BuiltinSearchProvider) && !available[provider as BuiltinSearchProvider]) {
		return firstAvailableProvider(available, provider === "openai" ? false : preferOpenAI, provider);
	}
	return provider;
}

let widgetVisible = false;
let widgetUnsubscribe: (() => void) | null = null;
const pendingCurates = new Map<string, PendingCurate>();
const activeCurators = new Map<string, CuratorServerHandle>();
const glimpseWins = new Map<string, GlimpseWindow>();

interface PendingCurate {
	phase: "searching" | "curating";
	workflow: CuratorWorkflow;
	summaryContext: SummaryGenerationContext;
	searchResults: Map<number, QueryResultData>;
	resultSlots: Map<number, number>;
	allInlineContent: ExtractedContent[];
	queryList: string[];
	includeContent: boolean;
	numResults?: number;
	recencyFilter?: "day" | "week" | "month" | "year";
	domainFilter?: string[];
	category?: string;
	objective?: string;
	availableProviders: ProviderAvailability;
	defaultProvider: SearchProvider;
	searchProvider: SearchProviderSelection;
	// The provider resolved from config when the call named none; searches still using it may fall back to searchRouting.
	configDefaultProvider?: SearchProviderSelection;
	summaryModels: Array<{ value: string; label: string }>;
	defaultSummaryModel: string | null;
	timeoutSeconds: number;
	proxy?: string;
	curatorUrl?: string;
	onUpdate: ((update: { content: Array<{ type: string; text: string }>; details?: Record<string, unknown> }) => void) | undefined;
	signal: AbortSignal | undefined;
	abortSearches: () => void;
	finish: (value: AgentToolResult<Record<string, unknown>>) => void;
	cancel: (reason?: "user" | "stale") => void;
	browserPromise?: Promise<void>;
	browserOpenError?: string;
}

function closeCurator(callId?: string): void {
	if (callId !== undefined) {
		const win = glimpseWins.get(callId);
		glimpseWins.delete(callId);
		try { win?.close(); } catch {}
		pendingCurates.get(callId)?.cancel("stale");
		pendingCurates.delete(callId);
		const curator = activeCurators.get(callId);
		activeCurators.delete(callId);
		try { curator?.close(); } catch {}
		return;
	}

	for (const win of glimpseWins.values()) {
		try { win.close(); } catch {}
	}
	glimpseWins.clear();
	for (const pc of pendingCurates.values()) {
		try { pc.cancel("stale"); } catch {}
	}
	pendingCurates.clear();
	for (const curator of activeCurators.values()) {
		try { curator.close(); } catch {}
	}
	activeCurators.clear();
}

async function openInBrowser(pi: ExtensionAPI, url: string): Promise<void> {
	const plat = platform();
	if (plat !== "darwin" && plat !== "win32") {
		await new Promise<void>((resolve, reject) => {
			const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
			const timer = setTimeout(resolve, 100);
			child.once("error", (err) => {
				clearTimeout(timer);
				reject(err);
			});
			child.once("exit", (code) => {
				clearTimeout(timer);
				if (code === 0) resolve();
				else reject(new Error(`Failed to open browser (exit code ${code ?? "unknown"})`));
			});
			child.unref();
		});
		return;
	}
	const result = plat === "darwin"
		? await pi.exec("open", [url])
		: await pi.exec("cmd", ["/c", "start", "", url]);
	if (result.code !== 0) {
		throw new Error(result.stderr || `Failed to open browser (exit code ${result.code})`);
	}
}

interface GlimpseWindow {
	on(event: "closed", handler: () => void): void;
	on(event: "message", handler: (data: unknown) => void): void;
	on(event: "ready", handler: (info: { screen?: { visibleHeight?: number } }) => void): void;
	close(): void;
	_write(obj: Record<string, unknown>): void;
}

let glimpseOpen: ((html: string, opts: Record<string, unknown>) => GlimpseWindow) | null | undefined;

function findGlimpseMjs(): string | null {
	try {
		const req = createRequire(import.meta.url);
		return req.resolve("glimpseui");
	} catch {
		// Optional dependency.
	}
	try {
		const globalRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf-8" }).trim();
		const entry = join(globalRoot, "glimpseui", "src", "glimpse.mjs");
		if (existsSync(entry)) return entry;
	} catch {
		// npm may be unavailable.
	}
	return null;
}

async function getGlimpseOpen() {
	if (glimpseOpen !== undefined) return glimpseOpen;
	const resolved = findGlimpseMjs();
	if (resolved) {
		try {
			glimpseOpen = (await import(resolved)).open;
			return glimpseOpen;
		} catch {}
	}
	glimpseOpen = null;
	return glimpseOpen;
}

function openInGlimpse(
	open: (html: string, opts: Record<string, unknown>) => GlimpseWindow,
	url: string,
	title: string,
): GlimpseWindow {
	const shellHTML = `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><title>${title}</title></head>
<body style="margin:0; background:#1a1a2e;">
  <script>window.location.replace(${JSON.stringify(url)});</script>
</body>
</html>`;
	const win = open(shellHTML, {
		width: 800,
		height: 900,
		title,
	});

	let maxHeight = 1200;
	win.on("ready", (info) => {
		const visibleHeight = info?.screen?.visibleHeight;
		if (typeof visibleHeight === "number" && visibleHeight > 0) {
			maxHeight = Math.floor(visibleHeight * 0.85);
		}
	});
	win.on("message", (data) => {
		if (!data || typeof data !== "object") return;
		const msg = data as Record<string, unknown>;
		if (msg.type !== "resize" || typeof msg.height !== "number") return;
		const clamped = Math.max(400, Math.min(Math.round(msg.height), maxHeight));
		win._write({ type: "resize", width: 800, height: clamped });
	});

	return win;
}

function extractDomain(url: string): string {
	try { return new URL(url).hostname; }
	catch { return url; }
}

function toCuratorSearchEntries(response: AttributedSearchResponse): CuratorSearchEntry[] {
	const providerResponses = response.provider === "all" && response.providerResponses?.length
		? response.providerResponses
		: [response];
	const entries: CuratorSearchEntry[] = providerResponses.map(result => ({
		answer: result.answer,
		results: result.results.map(source => ({ ...source, domain: extractDomain(source.url) })),
		provider: result.provider,
	}));
	for (const failure of response.providerErrors ?? []) {
		entries.push({
			answer: "",
			results: [],
			provider: failure.provider,
			error: failure.error,
		});
	}
	return entries;
}

function indexedCuratorEntryToQueryResult(entry: IndexedCuratorSearchEntry): QueryResultData {
	return {
		query: entry.query,
		answer: entry.answer,
		results: entry.results.map(source => ({
			title: source.title,
			url: source.url,
			snippet: source.snippet ?? "",
		})),
		error: entry.error ?? null,
		provider: entry.provider,
	};
}

function updateWidget(ctx: ExtensionContext): void {
	const theme = ctx.ui.theme;
	const entries = activityMonitor.getEntries();
	const lines: string[] = [];

	lines.push(theme.fg("accent", "─── Web Search Activity " + "─".repeat(36)));

	if (entries.length === 0) {
		lines.push(theme.fg("muted", "  No activity yet"));
	} else {
		for (const e of entries) {
			lines.push("  " + formatEntryLine(e, theme));
		}
	}

	lines.push(theme.fg("accent", "─".repeat(60)));

	const rateInfo = activityMonitor.getRateLimitInfo();
	const resetMs = rateInfo.oldestTimestamp ? Math.max(0, rateInfo.oldestTimestamp + rateInfo.windowMs - Date.now()) : 0;
	const resetSec = Math.ceil(resetMs / 1000);
	lines.push(
		theme.fg("muted", `Rate: ${rateInfo.used}/${rateInfo.max}`) +
			(resetMs > 0 ? theme.fg("dim", ` (resets in ${resetSec}s)`) : ""),
	);

	ctx.ui.setWidget("web-activity", lines);
}

function formatEntryLine(
	entry: ActivityEntry,
	theme: ExtensionTheme,
): string {
	const typeStr = entry.type === "api" ? "API" : "GET";
	const target =
		entry.type === "api"
			? `"${truncateToWidth(entry.query || "", 28, "")}"`
			: truncateToWidth(entry.url?.replace(/^https?:\/\//, "") || "", 30, "");

	const duration = entry.endTime
		? `${((entry.endTime - entry.startTime) / 1000).toFixed(1)}s`
		: `${((Date.now() - entry.startTime) / 1000).toFixed(1)}s`;

	let statusStr: string;
	let indicator: string;
	if (entry.error) {
		statusStr = "err";
		indicator = theme.fg("error", "✗");
	} else if (entry.status === null) {
		statusStr = "...";
		indicator = theme.fg("warning", "⋯");
	} else if (entry.status === 0) {
		statusStr = "abort";
		indicator = theme.fg("muted", "○");
	} else {
		statusStr = String(entry.status);
		indicator = entry.status >= 200 && entry.status < 300 ? theme.fg("success", "✓") : theme.fg("error", "✗");
	}

	return `${typeStr.padEnd(4)} ${target.padEnd(32)} ${statusStr.padStart(5)} ${duration.padStart(5)} ${indicator}`;
}

/** Extension instances with a live session, and when that session started. A host may run
 * several at once (one instance per session); clones are removed outright only when none
 * remains, and otherwise once no live session can have been given their paths. */
const liveInstances = new Map<object, number>();

function refreshUi(ctx: ExtensionContext): void {
	closeCurator();
	// Unsubscribe before clear() to avoid callback with stale ctx
	widgetUnsubscribe?.();
	widgetUnsubscribe = null;
	activityMonitor.clear();
	if (widgetVisible) {
		// Re-subscribe with new ctx
		widgetUnsubscribe = activityMonitor.onUpdate(() => updateWidget(ctx));
		updateWidget(ctx);
	}
}

export default function (pi: ExtensionAPI) {
	const initConfig = loadConfigForExtensionInit();
	// Fixes the process-wide policy, so definitions and every later check agree. Outside
	// loadConfigForExtensionInit, which logs config errors instead of throwing: a bad policy value
	// must stop the extension. An unparseable config leaves {} here (env only); every model route
	// re-reads that config and fails while it stays broken, and a fixed config applies on restart.
	const retrievalOnly = getRetrievalOnlyPolicy(initConfig);
	const retrievalOnlySuffix = retrievalOnly.enabled ? RETRIEVAL_ONLY_DESCRIPTION_SUFFIX : "";
	const fetchModeConfig = resolveFetchModeConfig(initConfig);
	const toolActivation = initConfig.toolActivation ?? "auto";
	if (toolActivation !== "auto" && toolActivation !== "dynamic" && toolActivation !== "eager" && toolActivation !== "none") {
		throw new Error(`toolActivation in ${WEB_SEARCH_CONFIG_PATH} must be "auto", "dynamic", "eager", or "none"`);
	}
	const toolExposure = initConfig.toolExposure ?? "direct";
	if (toolExposure !== "direct" && toolExposure !== "deferred") {
		throw new Error(`toolExposure in ${WEB_SEARCH_CONFIG_PATH} must be "direct" or "deferred"`);
	}
	if (toolExposure === "deferred" && toolActivation === "eager") {
		throw new Error(`toolExposure "deferred" in ${WEB_SEARCH_CONFIG_PATH} cannot be combined with toolActivation "eager"`);
	}
	if (toolActivation === "none" && toolExposure !== "deferred") {
		throw new Error(`toolActivation "none" in ${WEB_SEARCH_CONFIG_PATH} requires toolExposure "deferred"`);
	}
	const awaitSearchContent = initConfig.webSearch?.awaitContent ?? false;
	if (typeof awaitSearchContent !== "boolean") {
		throw new Error(`webSearch.awaitContent in ${WEB_SEARCH_CONFIG_PATH} must be a boolean`);
	}
	const allowedSearchProviders = initConfig.webSearch?.allowedProviders === undefined ? RESOLVED_SEARCH_PROVIDERS : getAllowedSearchProviders();
	const modelProviders = retrievalOnly.enabled ? [] : allowedSearchProviders.filter(provider => provider === "openai" || provider === "xai" || provider === "mistral" || provider === "gemini");
	// Depends on config only, never on credentials, so definitions stay byte-stable across environments.
	const providerDescription = `auto, all, a name, or comma-separated names; omit for the configured default.${initConfig.webSearch?.allowedProviders === undefined ? "" : ` Allowed: ${allowedSearchProviders.join(", ")}.`}`;
	const curatorRunState = registerCuratorRunLifecycle(pi);
	const toolNames = resolveToolNames(initConfig);
	const webSearchEnabled = isToolEnabled(initConfig, "webSearch");
	const sourceCheckEnabled = isToolEnabled(initConfig, "sourceCheck");
	const fetchContentEnabled = isToolEnabled(initConfig, "fetchContent");
	const getSearchContentEnabled = isToolEnabled(initConfig, "getSearchContent");
	const coreSettings = {
		toolNames,
		enabledTools: {
			webSearch: webSearchEnabled,
			sourceCheck: sourceCheckEnabled,
			fetchContent: fetchContentEnabled,
			getSearchContent: getSearchContentEnabled,
		},
		maxInlineContentChars: getMaxInlineContentChars(initConfig),
		fetchModes: fetchModeConfig,
	};
	// Names as registered this session, so fetch failure guidance never points
	// at tools that are disabled or were renamed after init.
	const registeredToolNames = registeredFetchToolNames(coreSettings);
	const storedContentSources = storedContentSourceNames(coreSettings);
	const fetchContentStorageNote = getSearchContentEnabled
		? `Full content is stored for retrieval with ${toolNames.getSearchContent}.`
		: "Full content is stored, but the retrieval tool is not registered.";
	const fetchModeDescription = fetchModeConfig.allowedModes
		.map(mode => `${mode}${mode === fetchModeConfig.defaultMode ? " (default)" : ""}: ${FETCH_MODE_DESCRIPTIONS[mode]}`)
		.join("; ");
	const curateKey = initConfig.shortcuts?.curate || DEFAULT_SHORTCUTS.curate;
	const activityKey = initConfig.shortcuts?.activity || DEFAULT_SHORTCUTS.activity;

	// Session state is this instance's. Pi runs one instance and switches its session; a host
	// that serves several sessions at once runs one instance per session, and one session
	// starting or ending must not clear another's results or abort its fetches.
	const instance = {};
	const pendingFetches = new Map<string, AbortController>();
	let sessionActive = false;
	/** Ids of the results this instance's session holds in memory. */
	const ownedResults = new Set<string>();

	function abortPendingFetches(): void {
		for (const controller of pendingFetches.values()) {
			controller.abort();
		}
		pendingFetches.clear();
	}

	function own(id: string): void {
		if (ownedResults.has(id)) return;
		ownedResults.add(id);
		holdResults([id]);
	}

	function publish(data: StoredSearchData): void {
		own(data.id);
		pi.appendEntry("web-search-results", data);
	}

	function endSession(): void {
		sessionActive = false;
		abortPendingFetches();
		releaseResults(ownedResults);
		ownedResults.clear();
		liveInstances.delete(instance);
		if (liveInstances.size === 0) clearCloneCache();
		else releaseClonesUnusedSince(Math.min(...liveInstances.values()));
	}

	function startSession(ctx: ExtensionContext): void {
		endSession();
		liveInstances.set(instance, Date.now());
		sessionActive = true;
		const restored = loadSessionResults(ctx);
		for (const data of restored) own(data.id);
		// Restored results may point at clone paths; they are in use for as long as this session is.
		touchClones(restored.flatMap((data) => (data.type === "fetch" ? (data.urls ?? data.urlMetadata ?? []).map((u) => u.url) : [])));
		refreshUi(ctx);
	}

	function startBackgroundFetch(urls: string[], proxy?: string, provided?: ExtractedContent[], modelRegistry?: ExtractOptions["modelRegistry"]): string | null {
		if (urls.length === 0) return null;
		const fetchId = generateId();
		const controller = new AbortController();
		pendingFetches.set(fetchId, controller);
		Promise.resolve()
			.then(() => fetchUncoveredContent(urls, provided, missing => runWithProxy(proxy, () => {
				const options = withRegisteredFetchOptions(undefined, registeredToolNames, proxy);
				return fetchAllContent(missing, controller.signal, modelRegistry ? { ...options, modelRegistry } : options);
			})))
			.then((fetched) => {
				if (!sessionActive || !pendingFetches.has(fetchId)) return;
				const data = {
					id: fetchId,
					type: "fetch",
					timestamp: Date.now(),
					urls: stripThumbnails(fetched),
				} satisfies FetchedContentData;
				publish(storeFetchedContentResult(fetchId, data));
				const ok = fetched.filter(f => !f.error).length;
				const availabilityStatus = ok === fetched.length ? "full" : ok > 0 ? "partial" : "none";
				const availability = availabilityStatus === "full"
					? "Full page content now available."
					: availabilityStatus === "partial"
						? "Partial page content now available."
						: "No page content was fetched. Stored fetch diagnostics are available.";
				pi.sendMessage(
					{
						customType: "web-search-content-ready",
						content: `Content fetched for ${ok}/${fetched.length} URLs [${fetchId}]. ${availability}`,
						display: true,
						details: {
							fetchId,
							successfulUrls: ok,
							totalUrls: fetched.length,
							availability: availabilityStatus,
						},
					},
					{ triggerTurn: true },
				);
			})
			.catch((err) => {
				if (!sessionActive || !pendingFetches.has(fetchId)) return;
				const message = err instanceof Error ? err.message : String(err);
				const isAbort = (err instanceof Error && err.name === "AbortError") || message.toLowerCase().includes("abort");
				if (!isAbort) {
					pi.sendMessage(
						{
							customType: "web-search-error",
							content: `Content fetch failed [${fetchId}]: ${message}`,
							display: true,
						},
						{ triggerTurn: false },
					);
				}
			})
			.finally(() => { pendingFetches.delete(fetchId); });
		return fetchId;
	}

	const core = createWebToolCore({
		settings: coreSettings,
		storeFetchedContent(id, data) {
			publish(storeFetchedContentResult(id, data));
		},
		publishResult(data) {
			publish(data);
		},
		startBackgroundFetch,
		answerFromPage: (request, ctx, signal) => answerFromPage(request, ctx!, signal),
	});
	const buildSearchReturn = core.buildSearchReturn;

	function normalizeSummaryMeta(meta: SummaryMeta | undefined, summaryText: string): SummaryMeta {
		const normalizedText = summaryText.trim();
		if (!meta) {
			return {
				model: null,
				durationMs: 0,
				tokenEstimate: normalizedText.length > 0 ? Math.max(1, Math.ceil(normalizedText.length / 4)) : 0,
				fallbackUsed: false,
				edited: false,
			};
		}

		return {
			model: meta.model,
			durationMs: Number.isFinite(meta.durationMs) && meta.durationMs >= 0 ? meta.durationMs : 0,
			tokenEstimate: Number.isFinite(meta.tokenEstimate) && meta.tokenEstimate >= 0
				? meta.tokenEstimate
				: (normalizedText.length > 0 ? Math.max(1, Math.ceil(normalizedText.length / 4)) : 0),
			fallbackUsed: meta.fallbackUsed === true,
			fallbackReason: meta.fallbackReason,
			phase: meta.phase,
			edited: meta.edited === true,
		};
	}

	function buildCurationCancelledReturn(
		reason: "user" | "stale",
		partial?: {
			queries?: QueryResultData[];
			queryCount?: number;
			browserConnected?: boolean;
			lastHeartbeatAgeMs?: number | null;
			curatorUrl?: string;
			browserOpenError?: string;
		},
	): AgentToolResult<Record<string, unknown>> {
		const message = `Search curation cancelled (${reason}).`;
		const cancelledQueries = partial?.queries?.length
			? partial.queries.map(q => ({
				query: q.query,
				provider: q.provider ?? null,
				error: q.error,
				resultCount: q.results?.length ?? 0,
			}))
			: undefined;
		const extraLines: string[] = [];
		if (partial?.curatorUrl) extraLines.push(`curator: ${partial.curatorUrl}`);
		if (partial?.browserOpenError) extraLines.push(`browser open error: ${partial.browserOpenError}`);
		return {
			content: [{ type: "text", text: message }],
			details: {
				error: message,
				cancelled: true,
				cancelReason: reason,
				browserConnected: partial?.browserConnected,
				lastHeartbeatAgeMs: partial?.lastHeartbeatAgeMs,
				queryCount: partial?.queryCount,
				cancelledQueries,
				extraLines: extraLines.length > 0 ? extraLines : undefined,
			},
		};
	}

	async function generateSummaryForSelectedIndices(
		selectedQueryIndices: number[],
		resultsByIndex: Map<number, QueryResultData>,
		summaryContext: SummaryGenerationContext,
		signal?: AbortSignal,
		modelOverride?: string,
		feedback?: string,
	): Promise<{ summary: string; meta: SummaryMeta }> {
		if (retrievalOnly.enabled) throw retrievalOnlyError("Summary generation", retrievalOnly);
		const selectedResults: QueryResultData[] = [];
		for (const qi of selectedQueryIndices) {
			const result = resultsByIndex.get(qi);
			if (result) selectedResults.push(result);
		}
		if (selectedResults.length === 0) {
			throw new Error("No selected results available for summary generation");
		}
		const configuredSummaryModel = readHelperModelKey("summaryModel");
		try {
			return await generateSummaryDraft(
				selectedResults,
				summaryContext,
				signal,
				modelOverride?.trim() || configuredSummaryModel,
				feedback,
				undefined,
				getSummaryGenerationDeadlineMs(),
				getSummaryInstructions(),
				{ preferredFallback: configuredSummaryModel === undefined },
			);
		} catch (err) {
			const isEmptyResponse = err instanceof Error && err.message.includes("Summary model returned empty response");
			if (!isEmptyResponse) throw err;
			const deterministic = buildDeterministicSummary(selectedResults);
			return {
				summary: deterministic.summary,
				meta: {
					...deterministic.meta,
					fallbackReason: "summary-model-empty-response",
				},
			};
		}
	}

	async function loadSummaryModelChoices(
		summaryContext: SummaryGenerationContext,
	): Promise<{ summaryModels: Array<{ value: string; label: string }>; defaultSummaryModel: string | null; preferredFallback: boolean }> {
		if (retrievalOnly.enabled) return { summaryModels: [], defaultSummaryModel: null, preferredFallback: false };
		const summaryModels: Array<{ value: string; label: string }> = [];
		const seen = new Set<string>();
		const availableValues = new Set<string>();

		const addModel = (value: string) => {
			if (seen.has(value)) return;
			seen.add(value);
			summaryModels.push({ value, label: value });
		};

		for (const model of summaryContext.modelRegistry.getAvailable()) {
			if (!isModelInScope(model, summaryContext.scopedModels)) continue;
			availableValues.add(`${model.provider}/${model.id}`);
			addModel(`${model.provider}/${model.id}`);
		}

		if (summaryContext.model && isModelInScope(summaryContext.model, summaryContext.scopedModels)) {
			addModel(`${summaryContext.model.provider}/${summaryContext.model.id}`);
		}

		const configuredSummaryModel = readHelperModelKey("summaryModel");
		const preferredDefaults = [
			{ provider: "anthropic", id: "claude-haiku-4-5" },
			{ provider: "openai-codex", id: "gpt-5.6-luna" },
			{ provider: "openai-codex", id: "gpt-5.6-terra" },
			{ provider: "google", id: "gemini-3.6-flash" },
			{ provider: "openai", id: "gpt-5-mini" },
			{ provider: "deepseek", id: "deepseek-v4-flash" },
		];

		let defaultSummaryModel: string | null = null;
		if (configuredSummaryModel !== undefined) {
			const spec = resolveHelperModelSelector(configuredSummaryModel, "summary model", summaryContext.model);
			// With no concrete value to show, list nothing so the curator sends Auto (the configured selector).
			if (!spec) return { summaryModels: [], defaultSummaryModel: configuredSummaryModel, preferredFallback: false };
			// The curator groups choices by provider, so `current` must be concrete. Unavailable models stay listed so failures are visible.
			defaultSummaryModel = `${spec.provider}/${spec.id}${spec.thinkingLevel ? `:${spec.thinkingLevel}` : ""}`;
			addModel(defaultSummaryModel);
		} else {
			for (const preferred of preferredDefaults) {
				const model = findModelWithProviderRouting(summaryContext.modelRegistry, preferred.provider, preferred.id);
				const value = model ? `${model.provider}/${model.id}` : null;
				if (value && availableValues.has(value)) {
					defaultSummaryModel = value;
					break;
				}
			}
		}
		return { summaryModels, defaultSummaryModel, preferredFallback: configuredSummaryModel === undefined };
	}

	function resolveSummaryForSubmit(
		payload: { selectedQueryIndices: number[]; summary?: string; summaryMeta?: SummaryMeta },
		resultsByIndex: Map<number, QueryResultData>,
	): { approvedSummary: string; summaryMeta: SummaryMeta } {
		const submittedSummary = typeof payload.summary === "string" ? payload.summary.trim() : "";
		if (submittedSummary.length > 0) {
			return {
				approvedSummary: submittedSummary,
				summaryMeta: normalizeSummaryMeta(payload.summaryMeta, submittedSummary),
			};
		}

		const selected = filterByQueryIndices(payload.selectedQueryIndices, resultsByIndex).results;
		const fallbackResults = selected.length > 0 ? selected : orderedSearchResults(resultsByIndex);
		const deterministic = buildDeterministicSummary(fallbackResults);
		return {
			approvedSummary: deterministic.summary,
			summaryMeta: deterministic.meta,
		};
	}

	function filterByQueryIndices(selectedQueryIndices: number[], results: Map<number, QueryResultData>) {
		const filteredResults: QueryResultData[] = [];
		const filteredUrls: string[] = [];
		for (const qi of selectedQueryIndices) {
			const r = results.get(qi);
			if (r) {
				filteredResults.push(r);
				for (const res of r.results) {
					if (!filteredUrls.includes(res.url)) filteredUrls.push(res.url);
				}
			}
		}
		return { results: filteredResults, urls: filteredUrls };
	}

	function orderedSearchResults(resultsByIndex: Map<number, QueryResultData>): QueryResultData[] {
		return [...resultsByIndex.entries()]
			.sort(([leftIndex], [rightIndex]) => leftIndex - rightIndex)
			.map(([, result]) => result);
	}

	function collectAllResultsAndUrls(resultsByIndex: Map<number, QueryResultData>) {
		const results = orderedSearchResults(resultsByIndex);
		const urls: string[] = [];
		for (const result of results) {
			for (const source of result.results) {
				if (!urls.includes(source.url)) urls.push(source.url);
			}
		}
		return { results, urls };
	}

	async function openCuratorBrowser(callId: string, pc: PendingCurate, ctx: ExtensionContext, searchesComplete = true): Promise<void> {
		if (pendingCurates.get(callId) !== pc) return;
		let handle: CuratorServerHandle | null = null;
		const sendCuratorFallbackUpdate = (message: string) => {
			if (!handle) return;
			pc.onUpdate?.({
				content: [{ type: "text", text: `${message}\nOpen manually: ${handle.url}` }],
				details: {
					phase: "curator-fallback",
					progress: searchesComplete ? 1 : 0.5,
					curatorUrl: handle.url,
					timeoutSeconds: pc.timeoutSeconds,
					shortcut: curateKey,
					browserOpenError: pc.browserOpenError,
				},
			});
		};
		try {
			pc.phase = "curating";

			const searchAbort = new AbortController();
			const addSearchSignal = pc.signal
				? AbortSignal.any([pc.signal, searchAbort.signal])
				: searchAbort.signal;

			const sessionToken = randomUUID();
			const { startCuratorServer } = await import("./curator-server.ts");
			handle = await startCuratorServer(
				{
					queries: pc.queryList,
					initialResultIndexCapacity: curatorResultIndexCapacity(pc.queryList.length),
					sessionToken,
					timeout: pc.timeoutSeconds,
					availableProviders: pc.availableProviders,
					defaultProvider: pc.defaultProvider,
					searchProvider: toCuratorProvider(pc.searchProvider) ?? "auto",
					summaryModels: pc.summaryModels,
					defaultSummaryModel: pc.defaultSummaryModel,
				},
				{
					async onSummarize(selectedQueryIndices, summarizeSignal, model, feedback) {
						return runWithProxy(pc.proxy, async () => {
							if (pendingCurates.get(callId) !== pc) throw new Error("Curator session is no longer active.");
							pc.onUpdate?.({
								content: [{ type: "text", text: "Generating summary draft..." }],
								details: { phase: "generating-summary", progress: 0.9, curatorUrl: pc.curatorUrl, timeoutSeconds: pc.timeoutSeconds, shortcut: curateKey },
							});
							const draft = await generateSummaryForSelectedIndices(
								selectedQueryIndices,
								pc.searchResults,
								pc.summaryContext,
								summarizeSignal,
								model,
								feedback,
							);
							if (pendingCurates.get(callId) !== pc) throw new Error("Curator session is no longer active.");
							pc.onUpdate?.({
								content: [{ type: "text", text: "Summary draft ready — waiting for approval..." }],
								details: { phase: "waiting-for-approval", progress: 1, curatorUrl: pc.curatorUrl, timeoutSeconds: pc.timeoutSeconds, shortcut: curateKey },
							});
							return draft;
						});
					},
					onSubmit(payload) {
						if (pendingCurates.get(callId) !== pc) return;
						if (payload.autoApproveRemainingSearches) curatorRunState.approveRemainingSearches();
						searchAbort.abort();
						const filtered = payload.selectedQueryIndices.length > 0
							? filterByQueryIndices(payload.selectedQueryIndices, pc.searchResults)
							: collectAllResultsAndUrls(pc.searchResults);
						const filteredInline = pc.allInlineContent.filter(c => filtered.urls.includes(c.url));
						const base: SearchReturnOptions = {
							queryList: filtered.results.map(r => r.query),
							results: filtered.results,
							urls: filtered.urls,
							includeContent: pc.includeContent,
							inlineContent: filteredInline.length > 0 ? filteredInline : undefined,
							curated: true,
							curatedFrom: pc.searchResults.size,
							proxy: pc.proxy,
							modelRegistry: ctx.modelRegistry,
						};
						if (!payload.rawResults) {
							const resolvedSummary = resolveSummaryForSubmit(payload, pc.searchResults);
							base.workflow = pc.workflow;
							base.approvedSummary = resolvedSummary.approvedSummary;
							base.summaryMeta = resolvedSummary.summaryMeta;
						}
						pc.finish(buildSearchReturn(base));
						closeCurator(callId);
					},
					onCancel(reason) {
						if (pendingCurates.get(callId) !== pc) return;
						searchAbort.abort();
						if (reason === "timeout") {
							const resolvedSummary = resolveSummaryForSubmit({ selectedQueryIndices: [], summary: undefined, summaryMeta: undefined }, pc.searchResults);
							const all = collectAllResultsAndUrls(pc.searchResults);
							const filteredInline = pc.allInlineContent.filter(c => all.urls.includes(c.url));
							pc.finish(buildSearchReturn({
								queryList: all.results.map(r => r.query),
								results: all.results,
								urls: all.urls,
								includeContent: pc.includeContent,
								inlineContent: filteredInline.length > 0 ? filteredInline : undefined,
								curated: true,
								curatedFrom: pc.searchResults.size,
								workflow: pc.workflow,
								approvedSummary: resolvedSummary.approvedSummary,
								summaryMeta: resolvedSummary.summaryMeta,
								proxy: pc.proxy,
								modelRegistry: ctx.modelRegistry,
							}));
						} else {
							const conn = activeCurators.get(callId)?.getConnectionState();
							pc.finish(buildCurationCancelledReturn(reason, {
								queries: orderedSearchResults(pc.searchResults),
								queryCount: pc.queryList.length,
								browserConnected: conn?.browserConnected,
								lastHeartbeatAgeMs: conn?.lastHeartbeatAgeMs,
								curatorUrl: pc.curatorUrl,
								browserOpenError: pc.browserOpenError,
							}));
						}
						closeCurator(callId);
					},
					onProviderChange(provider) {
						if (pendingCurates.get(callId) !== pc) return;
						const normalized = normalizeProviderInput(provider);
						if (!normalized || normalized === "auto" || Array.isArray(normalized)) return;
						pc.defaultProvider = normalized;
						pc.searchProvider = normalized;
						try {
							saveConfig({ provider: normalized });
						} catch (err) {
							const message = err instanceof Error ? err.message : String(err);
							console.error(`Failed to persist default provider: ${message}`);
						}
					},
					async onAddSearch(query, provider) {
						return runWithProxy(pc.proxy, async () => {
							if (pendingCurates.get(callId) !== pc) throw new Error("Curator session is no longer active.");
							const requestedProvider = resolveCuratorSearchProvider(provider, pc.searchProvider);
							const response = await search(query, {
								provider: requestedProvider,
								providerFromConfig: requestedProvider === pc.configDefaultProvider,
								numResults: pc.numResults,
								recencyFilter: pc.recencyFilter,
								domainFilter: pc.domainFilter,
								objective: pc.objective,
								includeContent: pc.includeContent,
								category: pc.category,
								signal: addSearchSignal,
								extensionContext: ctx,
							});
							if (pendingCurates.get(callId) !== pc) throw new Error("Curator session is no longer active.");
							if (response.inlineContent) pc.allInlineContent.push(...response.inlineContent);
							return toCuratorSearchEntries(response);
						});
					},
					onAddSearchResults(entries) {
						if (pendingCurates.get(callId) !== pc) return;
						for (const entry of entries) {
							pc.searchResults.set(entry.queryIndex, indexedCuratorEntryToQueryResult(entry));
						}
					},
					async onRewriteQuery(query, rewriteSignal) {
						return runWithProxy(pc.proxy, async () => {
							if (pendingCurates.get(callId) !== pc) throw new Error("Curator session is no longer active.");
							return rewriteSearchQuery(query, pc.summaryContext, rewriteSignal, readHelperModelKey("queryRewriteModel"));
						});
					},
				},
			);

			if (pendingCurates.get(callId) !== pc) {
				handle.close();
				return;
			}

			activeCurators.set(callId, handle);
			pc.curatorUrl = handle.url;

			for (const [qi, data] of pc.searchResults) {
				const slotIndex = pc.resultSlots.get(qi);
				if (data.error) {
					handle.pushError(qi, data.error, data.provider, { query: data.query, slotIndex });
				} else {
					handle.pushResult(qi, {
						answer: data.answer,
						results: data.results.map(r => ({ ...r, domain: extractDomain(r.url) })),
						provider: data.provider || pc.defaultProvider,
						query: data.query,
						slotIndex,
					});
				}
			}
			if (searchesComplete) handle.searchesDone();

			pc.onUpdate?.({
				content: [{ type: "text", text: searchesComplete ? "Waiting for summary approval in browser..." : "Searches streaming to browser..." }],
				details: {
					phase: "curating",
					progress: searchesComplete ? 1 : 0.5,
					curatorUrl: handle.url,
					timeoutSeconds: pc.timeoutSeconds,
					shortcut: curateKey,
				},
			});

			if (!shouldAutoOpenCuratorBrowser(loadConfig())) {
				sendCuratorFallbackUpdate("Search curator is running. Open the curator URL manually.");
				return;
			}

			const open = platform() === "darwin" ? await getGlimpseOpen() : null;
			if (open) {
				try {
					const win = openInGlimpse(open, handle.url, "Search Curator");
					glimpseWins.set(callId, win);
					win.on("closed", () => {
						if (glimpseWins.get(callId) === win) {
							glimpseWins.delete(callId);
							closeCurator(callId);
						}
					});
					return;
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					console.error(`Failed to open Glimpse curator window: ${message}`);
					glimpseWins.delete(callId);
				}
			}
			await openInBrowser(pi, handle.url);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			console.error(`Failed to open curator UI: ${message}`);
			if (handle && activeCurators.get(callId) === handle && pendingCurates.get(callId) === pc) {
				pc.browserOpenError = message;
				sendCuratorFallbackUpdate("Search curator is running, but the browser did not open automatically.");
			} else if (pendingCurates.get(callId) === pc || (handle && activeCurators.get(callId) === handle)) {
				closeCurator(callId);
			}
		}
	}

	pi.registerShortcut(curateKey, {
		description: "Review search results",
		handler: async (ctx) => {
			const entries = [...pendingCurates.entries()];
			if (entries.length === 0) return;
			const [callId, pc] = entries[entries.length - 1];

			if (pc.phase === "searching") {
				pc.browserPromise = openCuratorBrowser(callId, pc, ctx, false);
				ctx.ui.notify("Opening curator — remaining searches will stream in", "info");
				return;
			}
		},
	});

	pi.registerShortcut(activityKey, {
		description: "Toggle web search activity",
		handler: async (ctx) => {
			widgetVisible = !widgetVisible;
			if (widgetVisible) {
				widgetUnsubscribe = activityMonitor.onUpdate(() => updateWidget(ctx));
				updateWidget(ctx);
			} else {
				widgetUnsubscribe?.();
				widgetUnsubscribe = null;
				ctx.ui.setWidget("web-activity", undefined);
			}
		},
	});

	// web_search calls a tool made, such as a codemode script, reach the tool_call
	// handlers before execute with parentToolCallId set; execute consumes the id.
	// Ids of calls a later handler blocked are dropped when the session changes.
	const nestedSearchCallIds = new Set<string>();
	if (webSearchEnabled) pi.on("tool_call", (event) => {
		if (event.parentToolCallId && event.toolName === toolNames.webSearch) nestedSearchCallIds.add(event.toolCallId);
	});

	pi.on("session_start", async (_event, ctx) => {
		nestedSearchCallIds.clear();
		startSession(ctx);
		void showUpgradeNotice(ctx).catch((error) => console.error("Failed to show the pi-web-access upgrade notice:", error));
	});
	pi.on("session_tree", async (_event, ctx) => { nestedSearchCallIds.clear(); startSession(ctx); });

	pi.on("session_shutdown", () => {
		nestedSearchCallIds.clear();
		endSession();
		closeCurator();
		// Unsubscribe before clear() to avoid callback with stale ctx
		widgetUnsubscribe?.();
		widgetUnsubscribe = null;
		activityMonitor.clear();
		widgetVisible = false;
	});

	if (webSearchEnabled) pi.registerTool({
		name: toolNames.webSearch,
		label: "Web Search",
		// Pi validates the arguments against the schema after this, and the schema requires
		// `queries`: a call with the older `query` string becomes `queries` here, and a call with
		// neither gets the no-query error, which shows the shape to send, instead of a schema error.
		prepareArguments: (args) => {
			const parsed = parseStringifiedArrays(args, ["queries", "domainFilter"]);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed as never;
			const { query, ...rest } = parsed as Record<string, unknown>;
			const given = typeof rest.queries === "string" ? [rest.queries] : rest.queries;
			if (Array.isArray(given) && normalizeQueryList(given).length > 0) return { ...rest, queries: given } as never;
			const fromQuery = normalizeQueryList(expandQueryString(query));
			if (fromQuery.length === 0) throw new Error(noQueryText(parsed));
			return { ...rest, queries: fromQuery } as never;
		},
		description:
			`Search the web for sources or answers.${getSearchContentEnabled ? ` Full results are stored for ${toolNames.getSearchContent} by responseId.` : ""} Prefer 2-4 varied queries.${retrievalOnlySuffix}`,
		promptSnippet:
			"Web research. Prefer {queries:[...]} with 2-4 varied angles; omit provider unless overriding the default.",
		parameters: Type.Object({
			queries: Type.Array(Type.String(), { minItems: 1, description: "Up to 3 run at once; vary the angle" }),
			objective: Type.Optional(Type.String({ description: "Goal; Exa API, Parallel" })),
			numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Default 5" })),
			includeContent: Type.Optional(Type.Boolean({ description: "Also fetch full page content" })),
			recencyFilter: Type.Optional(StringEnum(["day", "week", "month", "year"])),
			domainFilter: Type.Optional(Type.Array(Type.String(), { description: "Prefix - to exclude" })),
			category: Type.Optional(Type.String({ description: "Exa only, e.g. news" })),
			...(modelProviders.length > 0 ? { model: Type.Optional(Type.String({ description: `Model ID; needs provider ${modelProviders.join(", ")}` })) } : {}) as { model: TOptional<TString> },
			provider: Type.Optional(Type.String({ description: providerDescription })),
			// Both non-default workflows write a summary with a model, so the policy leaves nothing to choose.
			...(retrievalOnly.enabled ? {} : {
				workflow: Type.Optional(
					StringEnum(["none", "summary-review", "auto-summary"], {
						description: "Default none; summary-review opens the curator",
					}),
				),
			}) as { workflow: TOptional<TUnsafe<"none" | "summary-review" | "auto-summary">> },
			proxy: Type.Optional(Type.String({ description: "Proxy URL; omit by default; \"\" forces direct" })),
		}),
		outputSchema: webSearchOutputSchema,
		exposure: toolExposure,

		async execute(callId, params, signal, onUpdate, ctx) {
			// Nested calls neither open the curator unless asked nor fetch content in the background.
			const nested = nestedSearchCallIds.delete(callId);
			return markToolError(await runWithProxy(typeof params.proxy === "string" ? params.proxy : undefined, async () => {
				// A caller of execute itself skips prepareArguments, so it may still pass `query`, which core.webSearch takes too.
				const { query } = params as { query?: unknown };
				const rawQueryList: unknown[] = Array.isArray(params.queries) && params.queries.length > 0
					? params.queries
					: (query !== undefined ? expandQueryString(query) : []);
				const queryList = normalizeQueryList(rawQueryList);
				// A saved default only adds a summary on top of the search, so the policy drops it; an explicit request is refused.
				const configWorkflow = retrievalOnly.enabled ? undefined : loadConfigForExtensionInit().workflow;
				// Checked before resolving, which turns summary-review into none when there is no UI.
				const requestedWorkflow = typeof params.workflow === "string" ? params.workflow.trim().toLowerCase() : "";
				if (retrievalOnly.enabled && (requestedWorkflow === "summary-review" || requestedWorkflow === "auto-summary")) {
					const error = retrievalOnlyError(`Workflow "${requestedWorkflow}"`, retrievalOnly).message;
					return { content: [{ type: "text", text: `Error: ${error}` }], details: { error } };
				}
				const workflow = nested && params.workflow === undefined
					? "none"
					: curatorRunState.resolve(params.workflow, configWorkflow, ctx?.hasUI !== false);
				const shouldCurate = workflow === "summary-review";
				const recencyFilter = normalizeRecencyFilter(params.recencyFilter);

				if (queryList.length === 0) {
					return noQueryResult(params);
				}

				if (shouldCurate && !ctx) {
					return {
						content: [{ type: "text", text: "Error: Curation requires an active extension context." }],
						details: { error: "Missing extension context" },
					};
				}

				if (shouldCurate && params.model?.trim()) {
					return {
						content: [{ type: "text", text: "Error: model cannot be used with workflow \"summary-review\". Pass workflow \"none\" or \"auto-summary\" to search with a specific model." }],
						details: { error: "model is not supported with summary-review" },
					};
				}

				if (shouldCurate) {
				closeCurator(callId);

				let resolvePromise: (value: AgentToolResult<Record<string, unknown>>) => void = () => {};
				const promise = new Promise<AgentToolResult<Record<string, unknown>>>((resolve) => {
					resolvePromise = resolve;
				});
				const includeContent = params.includeContent ?? false;
				const searchResults = new Map<number, QueryResultData>();
				const resultSlots = new Map<number, number>();
				const allInlineContent: ExtractedContent[] = [];
				const searchAbort = new AbortController();
				const searchSignal = signal
					? AbortSignal.any([signal, searchAbort.signal])
					: searchAbort.signal;
				let cancelled = false;

				const requestedProvider = resolveRequestedProvider(params.provider);
				const providerFromConfig = (parseProviderArgument(params.provider) ?? "auto") === "auto";
				const bootstrap = await loadCuratorBootstrap(requestedProvider, ctx, {
					numResults: params.numResults,
					recencyFilter,
				});
				const availableProviders = bootstrap.availableProviders;
				const defaultProvider = bootstrap.defaultProvider;
				const searchProvider = requestedProvider;
				const curatorTimeoutSeconds = bootstrap.timeoutSeconds;
				const curatorWorkflow: CuratorWorkflow = "summary-review";

				const summaryContext: SummaryGenerationContext = {
					model: ctx.model,
					modelRegistry: ctx.modelRegistry,
					sessionManager: ctx.sessionManager,
					scopedModels: ctx.scopedModels,
				};
				const summaryModelChoices = await loadSummaryModelChoices(summaryContext);

				const pc: PendingCurate = {
					phase: "searching",
					workflow: curatorWorkflow,
					summaryContext,
					searchResults,
					resultSlots,
					allInlineContent,
					queryList,
					includeContent,
					numResults: params.numResults,
					recencyFilter,
					domainFilter: params.domainFilter,
					category: params.category,
					objective: params.objective,
					availableProviders,
					defaultProvider,
					searchProvider,
					configDefaultProvider: providerFromConfig ? searchProvider : undefined,
					summaryModels: summaryModelChoices.summaryModels,
					defaultSummaryModel: summaryModelChoices.defaultSummaryModel,
					timeoutSeconds: curatorTimeoutSeconds,
					proxy: typeof params.proxy === "string" ? params.proxy : undefined,
					onUpdate: onUpdate as PendingCurate["onUpdate"],
					signal,
					abortSearches: () => {
						if (!searchAbort.signal.aborted) searchAbort.abort();
					},
					finish: () => {},
					cancel: () => {},
				};

				const finish = (value: AgentToolResult<Record<string, unknown>>) => {
					if (cancelled) return;
					cancelled = true;
					pc.abortSearches();
					signal?.removeEventListener("abort", onAbort);
					pendingCurates.delete(callId);
					resolvePromise(value);
				};

				const cancel = (reason: "user" | "stale" = "stale") => {
					if (cancelled) return;
					const conn = activeCurators.get(callId)?.getConnectionState();
					finish(buildCurationCancelledReturn(reason, {
						queries: orderedSearchResults(searchResults),
						queryCount: queryList.length,
						browserConnected: conn?.browserConnected,
						lastHeartbeatAgeMs: conn?.lastHeartbeatAgeMs,
						curatorUrl: pc.curatorUrl,
						browserOpenError: pc.browserOpenError,
					}));
				};

				pc.finish = finish;
				pc.cancel = cancel;

				const onAbort = () => closeCurator(callId);
				pendingCurates.set(callId, pc);
				signal?.addEventListener("abort", onAbort, { once: true });
				pc.browserPromise = openCuratorBrowser(callId, pc, ctx, false);

				let completedSearches = 0;
				await runSearchQueries(queryList, async (query, qi) => {
					if (signal?.aborted || cancelled || searchAbort.signal.aborted) return;
					onUpdate?.({
						content: [{ type: "text", text: `Searching "${query}" (${completedSearches}/${queryList.length} complete)...` }],
						details: { phase: "searching", progress: completedSearches / queryList.length, currentQuery: query },
					});
					const requestedProvider = pc.searchProvider;
					try {
						const response = await search(query, {
							provider: requestedProvider,
							// A provider picked in the curator UI replaces this value and stays strict.
							providerFromConfig: requestedProvider === pc.configDefaultProvider,
							numResults: params.numResults,
							recencyFilter,
							domainFilter: params.domainFilter,
							objective: params.objective,
							includeContent: params.includeContent,
							category: params.category,
							signal: searchSignal,
							extensionContext: ctx,
						});
						if (signal?.aborted || cancelled || searchAbort.signal.aborted) return;
						if (response.inlineContent) allInlineContent.push(...response.inlineContent);
						const entries = toCuratorSearchEntries(response);
						const curator = activeCurators.get(callId);
						for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
							const entry = entries[entryIndex];
							const resultIndex = curatorResultIndex(qi, entryIndex, queryList.length);
							const indexedEntry: IndexedCuratorSearchEntry = {
								...entry,
								queryIndex: resultIndex,
								query,
							};
							searchResults.set(resultIndex, indexedCuratorEntryToQueryResult(indexedEntry));
							resultSlots.set(resultIndex, qi);
							if (curator) {
								if (entry.error) {
									curator.pushError(resultIndex, entry.error, entry.provider, { query, slotIndex: qi });
								} else {
									curator.pushResult(resultIndex, { ...entry, query, slotIndex: qi });
								}
							}
						}
					} catch (err) {
						if (signal?.aborted || cancelled || searchAbort.signal.aborted) return;
						const message = err instanceof Error ? err.message : String(err);
						const failedProvider = toCuratorProvider(requestedProvider);
						searchResults.set(qi, { query, answer: "", results: [], error: message, provider: failedProvider });
						resultSlots.set(qi, qi);
						const curator = activeCurators.get(callId);
						if (curator) {
							curator.pushError(qi, message, failedProvider, { query, slotIndex: qi });
						}
					} finally {
						completedSearches++;
						if (!signal?.aborted && !cancelled && !searchAbort.signal.aborted) {
							onUpdate?.({
								content: [{ type: "text", text: `Completed ${completedSearches}/${queryList.length} searches.` }],
								details: { phase: "searching", progress: completedSearches / queryList.length, currentQuery: query },
							});
						}
					}
				});

				if (signal?.aborted || cancelled || searchAbort.signal.aborted) {
					cancel();
					return promise;
				}

				await pc.browserPromise;
				const curator = activeCurators.get(callId);
				if (curator && !cancelled) {
					curator.searchesDone();
					if (pc.browserOpenError) {
						pc.onUpdate?.({
							content: [{ type: "text", text: `All searches complete. Open the curator manually: ${pc.curatorUrl}` }],
							details: {
								phase: "curator-fallback",
								progress: 1,
								curatorUrl: pc.curatorUrl,
								timeoutSeconds: pc.timeoutSeconds,
								shortcut: curateKey,
								browserOpenError: pc.browserOpenError,
							},
						});
					} else {
						pc.onUpdate?.({
							content: [{ type: "text", text: "All searches complete — waiting for summary approval in browser..." }],
							details: {
								phase: "curating",
								progress: 1,
								curatorUrl: pc.curatorUrl,
								timeoutSeconds: pc.timeoutSeconds,
								shortcut: curateKey,
							},
						});
					}
				}

				return promise;
			}

			let summarize: WebSearchCallOptions["summarize"];
			if (workflow === "auto-summary") {
				summarize = async (searchResults) => {
					if (!ctx) {
						return {
							content: [{ type: "text", text: "Error: Auto-summary requires an active extension context." }],
							details: { error: "Missing extension context" },
						};
					}
					onUpdate?.({
						content: [{ type: "text", text: "Generating summary..." }],
						details: { phase: "generating-summary", progress: 1 },
					});
					const summaryContext: SummaryGenerationContext = {
						model: ctx.model,
						modelRegistry: ctx.modelRegistry,
						sessionManager: ctx.sessionManager,
						scopedModels: ctx.scopedModels,
					};
					const summaryModelChoices = await loadSummaryModelChoices(summaryContext);
					const generated = await generateSummaryDraft(
						searchResults,
						summaryContext,
						signal,
						summaryModelChoices.defaultSummaryModel ?? undefined,
						undefined,
						undefined,
						getSummaryGenerationDeadlineMs(),
						getSummaryInstructions(),
						{ preferredFallback: summaryModelChoices.preferredFallback },
					);
					return { approvedSummary: generated.summary, summaryMeta: generated.meta };
				};
			}
			// webSearch.awaitContent covers plain searches only; auto-summary keeps fetching in the background.
			const awaitContent = nested || (awaitSearchContent && workflow === "none");
			return core.webSearch(params, signal, { extensionContext: ctx, onUpdate, summarize, awaitContent, browserCookieConsent: browserCookieConsent(ctx) });
			}));
		},

		renderCall(args, theme) {
			const input = args as { query?: unknown; queries?: unknown };
			const rawQueryList: unknown[] = Array.isArray(input.queries) && input.queries.length > 0
				? input.queries
				: (input.query !== undefined ? expandQueryString(input.query) : []);
			const queryList = normalizeQueryList(rawQueryList);
			if (queryList.length === 0) {
				return new Text(theme.fg("toolTitle", theme.bold("search ")) + theme.fg("error", "(no query)"), 0, 0);
			}
			if (queryList.length === 1) {
				const q = queryList[0];
				return new Text(theme.fg("toolTitle", theme.bold("search ")) + theme.fg("accent", `"${q}"`), 0, 0);
			}
			const lines = [theme.fg("toolTitle", theme.bold("search ")) + theme.fg("accent", `${queryList.length} queries`)];
			for (const q of queryList.slice(0, 5)) {
				lines.push(theme.fg("muted", `  "${q}"`));
			}
			if (queryList.length > 5) {
				lines.push(theme.fg("muted", `  ... and ${queryList.length - 5} more`));
			}
			return new Text(lines.join("\n"), 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme) {
			type QueryDetail = {
				query: string;
				provider: string | null;
				answer: string | null;
				sources: Array<{ title: string; url: string }>;
				error: string | null;
			};
			const details = result.details as {
				queryCount?: number;
				successfulQueries?: number;
				totalResults?: number;
				error?: string;
				fetchId?: string;
				fetchUrls?: string[];
				phase?: string;
				progress?: number;
				currentQuery?: string;
				curated?: boolean;
				curatedFrom?: number;
				curatedQueries?: QueryDetail[];
				cancelled?: boolean;
				cancelReason?: string;
				browserConnected?: boolean;
				lastHeartbeatAgeMs?: number | null;
				cancelledQueries?: import("./render-search-error.ts").CancelledQueryDetail[];
				curatorUrl?: string;
				browserOpenError?: string;
				timeoutSeconds?: number;
				shortcut?: string;
				summary?: {
					text: string;
					workflow: SummaryWorkflow;
					model: string | null;
					durationMs: number;
					tokenEstimate: number;
					fallbackUsed: boolean;
					fallbackReason?: string;
					phase?: "summary-model" | "deterministic-fallback";
					edited?: boolean;
				};
			};

			if (isPartial) {
				if (details?.phase === "curator-fallback") {
					const lines = [theme.fg("warning", "Open the search curator manually:")];
					if (details?.curatorUrl) lines.push(theme.fg("muted", `  ${details.curatorUrl}`));
					if (details?.browserOpenError) lines.push(theme.fg("dim", `  auto-open failed: ${details.browserOpenError}`));
					const timeout = typeof details?.timeoutSeconds === "number" ? details.timeoutSeconds : undefined;
					const shortcut = typeof details?.shortcut === "string" ? details.shortcut : curateKey;
					lines.push(theme.fg("dim", timeout ? `  auto-submits after ${timeout}s idle; ${shortcut} reopens` : `  ${shortcut} reopens`));
					return new Text(lines.join("\n"), 0, 0);
				}
				if (details?.phase === "curating" || details?.phase === "waiting-for-approval" || details?.phase === "generating-summary") {
					const phaseText = details?.phase === "generating-summary"
						? "generating summary draft..."
						: details?.phase === "waiting-for-approval"
							? "summary draft ready; approve in browser..."
							: "waiting for summary approval in browser...";
					const lines = [theme.fg("accent", phaseText)];
					if (details?.curatorUrl) {
						lines.push(theme.fg("muted", `  ${details.curatorUrl}`));
					}
					const timeout = typeof details?.timeoutSeconds === "number" ? details.timeoutSeconds : undefined;
					const shortcut = typeof details?.shortcut === "string" ? details.shortcut : curateKey;
					if (timeout) {
						lines.push(theme.fg("dim", `  auto-submits after ${timeout}s idle; ${shortcut} reopens`));
					} else {
						lines.push(theme.fg("dim", `  ${shortcut} reopens`));
					}
					return new Text(lines.join("\n"), 0, 0);
				}
				if (details?.phase === "searching") {
					const progress = details?.progress ?? 0;
					const bar = "\u2588".repeat(Math.floor(progress * 10)) + "\u2591".repeat(10 - Math.floor(progress * 10));
					const query = details?.currentQuery || "";
					const display = query.length > 40 ? query.slice(0, 37) + "..." : query;
					return new Text(theme.fg("accent", `[${bar}] ${display}`), 0, 0);
				}
				const progress = details?.progress ?? 0;
				const bar = "\u2588".repeat(Math.floor(progress * 10)) + "\u2591".repeat(10 - Math.floor(progress * 10));
				return new Text(theme.fg("accent", `[${bar}] ${details?.phase || "searching"}`), 0, 0);
			}

			// Pi builds the result itself, with empty details, when it refuses the call (a schema error, or
			// prepareArguments throwing for a missing query) or execute throws.
			if (Object.keys(details ?? {}).length === 0) {
				return new Text(theme.fg("error", result.content.find((c) => c.type === "text")?.text ?? ""), 0, 0);
			}

			if (details?.error) {
				// Expandable Ctrl+O diagnostics: which queries completed, per-query errors,
				// browser connection state, cancel reason. See render-search-error.ts.
				const plan = buildSearchErrorPlan(details as SearchErrorDetails);
				if (plan) return renderSearchErrorPlan(plan, expanded, theme);
				return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
			}

			let statusLine: string;
			const queryInfo = details?.queryCount === 1 ? "" : `${details?.successfulQueries}/${details?.queryCount} queries, `;
			statusLine = theme.fg("success", `${queryInfo}${details?.totalResults ?? 0} sources`);
			if (details?.curated && details?.curatedFrom) {
				statusLine += theme.fg("muted", ` (${details.queryCount}/${details.curatedFrom} queries curated)`);
			}
			if (details?.fetchId && details?.fetchUrls) {
				statusLine += theme.fg("muted", ` (fetching ${details.fetchUrls.length} URLs)`);
			} else if (details?.fetchId) {
				statusLine += theme.fg("muted", " (content ready)");
			}

			// Build expanded lines first so collapsed view can reference total count
			const lines = [statusLine];
			if (details?.summary?.text) {
				lines.push("");
				lines.push(theme.fg("accent", `── Summary (${details.summary.workflow}) ` + "─".repeat(32)));
				lines.push("");
				for (const line of details.summary.text.split("\n")) {
					lines.push(`  ${line}`);
				}
				lines.push("");
				const metaParts = [
					details.summary.model ? `model=${details.summary.model}` : "model=deterministic",
					`duration=${details.summary.durationMs}ms`,
					`tokens~${details.summary.tokenEstimate}`,
					details.summary.fallbackUsed ? "fallback=true" : "fallback=false",
					details.summary.phase ? `phase=${details.summary.phase}` : "",
					details.summary.edited ? "edited=true" : "edited=false",
				];
				if (details.summary.fallbackReason) {
					metaParts.push(`reason=${details.summary.fallbackReason}`);
				}
				lines.push(theme.fg("dim", "  " + metaParts.filter(Boolean).join(" · ")));
			}

			const queryDetails = details?.curatedQueries;
			if (queryDetails?.length) {
				const kept = queryDetails.length;
				const from = details?.curatedFrom ?? kept;
				lines.push("");
				lines.push(theme.fg("accent", `\u2500\u2500 Curated Results (${kept} of ${from} queries kept) ` + "\u2500".repeat(24)));

				for (const cq of queryDetails) {
					lines.push("");
					const dq = cq.query.length > 65 ? cq.query.slice(0, 62) + "..." : cq.query;
					const providerLabel = cq.provider ? ` (${cq.provider})` : "";
					lines.push(theme.fg("accent", `  "${dq}"${providerLabel}`));

					if (cq.error) {
						lines.push(theme.fg("error", `  ${cq.error}`));
					} else if (cq.answer) {
						lines.push("");
						for (const line of cq.answer.split("\n")) {
							lines.push(`  ${line}`);
						}
					}

					if (cq.sources.length > 0) {
						lines.push("");
						for (const s of cq.sources) {
							const domain = s.url.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
							const title = s.title.length > 50 ? s.title.slice(0, 47) + "..." : s.title;
							lines.push(theme.fg("muted", `  \u25b8 ${title}`) + theme.fg("dim", ` \u00b7 ${domain}`));
						}
					}
				}
				lines.push("");
			} else {
				const textContent = result.content.find((c) => c.type === "text")?.text || "";
				const preview = textContent.length > 500 ? textContent.slice(0, 500) + "..." : textContent;
				for (const line of preview.split("\n")) {
					lines.push(theme.fg("dim", line));
				}
			}

			if (details?.fetchUrls && details.fetchUrls.length > 0) {
				if (details.curated) {
					lines.push(theme.fg("muted", `Fetching ${details.fetchUrls.length} URLs in background`));
				} else {
					lines.push(theme.fg("muted", "Fetching:"));
					for (const u of details.fetchUrls.slice(0, 5)) {
						const display = u.length > 60 ? u.slice(0, 57) + "..." : u;
						lines.push(theme.fg("dim", "  " + display));
					}
					if (details.fetchUrls.length > 5) {
						lines.push(theme.fg("dim", `  ... and ${details.fetchUrls.length - 5} more`));
					}
				}
			}

			const totalLines = lines.length;

			if (!expanded) {
				const box = new Box(1, 0);
				box.addChild(new Text(statusLine, 0, 0));

				let collapsedLines = 1; // statusLine
				const summaryPreview = details?.summary?.text?.trim() || "";
				if (summaryPreview) {
					const preview = summaryPreview.length > 120 ? summaryPreview.slice(0, 117) + "..." : summaryPreview;
					box.addChild(new Text(theme.fg("dim", preview), 0, 0));
					collapsedLines++;
				} else if (details?.curatedQueries?.length) {
					for (const cq of details.curatedQueries.slice(0, 3)) {
						const dq = cq.query.length > 55 ? cq.query.slice(0, 52) + "..." : cq.query;
						const srcCount = cq.sources?.length ?? 0;
						const suffix = cq.error ? theme.fg("error", " (error)") : theme.fg("dim", ` · ${srcCount} sources`);
						box.addChild(new Text(theme.fg("accent", `  "${dq}"`) + suffix, 0, 0));
						collapsedLines++;
					}
					if (details.curatedQueries.length > 3) {
						box.addChild(new Text(theme.fg("dim", `  ... and ${details.curatedQueries.length - 3} more`), 0, 0));
						collapsedLines++;
					}
				} else {
					const textContent = result.content.find((c) => c.type === "text")?.text || "";
					const firstContentLine = textContent.split("\n").find(l => {
						const t = l.trim();
						return t && !t.startsWith("[") && !t.startsWith("#") && !t.startsWith("---");
					});
					const fallbackLine = (firstContentLine?.trim() || "").replace(/\*\*/g, "");
					if (fallbackLine) {
						const preview = fallbackLine.length > 120 ? fallbackLine.slice(0, 117) + "..." : fallbackLine;
						box.addChild(new Text(theme.fg("dim", preview), 0, 0));
						collapsedLines++;
					}
				}
				const moreLines = Math.max(0, totalLines - collapsedLines);
				if (moreLines > 0) {
					box.addChild(new Text(theme.fg("muted", `\n... (${moreLines} more lines, ${totalLines} total, ctrl+o to expand)`), 0, 0));
				}
				return box;
			}

			return new Text(lines.join("\n"), 0, 0);
		},
	});

	if (sourceCheckEnabled) pi.registerTool({
		name: toolNames.sourceCheck,
		label: "Source Check",
		description: "Gather cited web passages about a claim for manual review.",
		promptSnippet: "Gather source evidence with passage citations for a claim.",
		parameters: Type.Object({
			claim: Type.String({ description: "Assertion to check" }),
			queries: Type.Optional(Type.Array(Type.String(), { description: "Default: the claim" })),
			numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Default 5" })),
			fetchContent: Type.Optional(Type.Boolean({ description: "Fetch top 5 pages for exact passages" })),
			recencyFilter: Type.Optional(StringEnum(["day", "week", "month", "year"])),
			domainFilter: Type.Optional(Type.Array(Type.String(), { description: "Prefix - to exclude" })),
			provider: Type.Optional(Type.String({ description: providerDescription })),
			proxy: Type.Optional(Type.String({ description: "Proxy URL; omit by default; \"\" forces direct" })),
		}),
		exposure: toolExposure,
		async execute(_callId, params, signal, _onUpdate, ctx) {
			return markToolError(await core.sourceCheck(params, signal, { extensionContext: ctx }));
		},
	});

	if (fetchContentEnabled) pi.registerTool({
		name: toolNames.fetchContent,
		label: "Fetch Content",
		description: `Fetch web pages, PDFs, GitHub repos, images, YouTube and local video, as the mode allows. ${fetchContentStorageNote}${retrievalOnlySuffix}`,
		promptSnippet:
			`Use to fetch URL content, direct images, GitHub repos, and videos.${fetchModeConfig.allowedModes.includes("extract") ? ' For specific values (a price, version, date or limit), use mode "extract" with fields instead of reading the whole page.' : ""}`,
		parameters: Type.Object({
			url: Type.Optional(Type.String()),
			urls: Type.Optional(Type.Array(Type.String())),
			forceClone: Type.Optional(Type.Boolean({ description: "Clone GitHub repos over the size limit" })),
			// prompt and model only steer model routes (answer mode, video analysis), which the policy closes.
			...(retrievalOnly.enabled ? {} : {
				prompt: Type.Optional(Type.String({
					description: fetchModeConfig.allowedModes.includes("answer")
						? "Question for video analysis or answer mode"
						: "Question for video analysis",
				})),
			}) as { prompt: TOptional<TString> },
			mode: Type.Optional(StringEnum(fetchModeConfig.allowedModes, {
				description: `${fetchModeDescription}.`,
			})),
			...(fetchModeConfig.allowedModes.includes("answer") ? {
				answerModel: Type.Optional(Type.String({
					description: "provider/model-id for answer mode",
				})),
			} : {}),
			...(fetchModeConfig.allowedModes.includes("extract") ? {
				fields: Type.Optional(Type.Record(Type.String(), Type.String(), {
					description: "For extract: name → \"type\" or \"type: what to find\"; types: text, number, integer, date, time, datetime, duration[.unit], list[.number|.date]",
				})),
			} : {}),
			timestamp: Type.Optional(Type.String({
				description: "Video frame time ('1:23:45') or range ('23:41-25:00'); needs ffmpeg",
			})),
			frames: Type.Optional(Type.Integer({
				minimum: 1,
				maximum: 12,
				description: "Frames over a range, 5s apart from one time, or over the video",
			})),
			...(retrievalOnly.enabled ? {} : { model: Type.Optional(Type.String({ description: "Gemini model for video analysis" })) }) as { model: TOptional<TString> },
			auth: Type.Optional(Type.Union([Type.String(), Type.Boolean()], {
				description: "authFetch profile name, or true for the only one",
			})),
			proxy: Type.Optional(Type.String({ description: "Proxy URL; omit by default; \"\" forces direct" })),
			redirects: Type.Optional(StringEnum(["same-origin"], {
				description: "Refuse cross-origin redirects",
			})),
		}),
		outputSchema: fetchContentOutputSchema,
		exposure: toolExposure,

		async execute(_toolCallId, params, signal, onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
			return markToolError(await core.fetchContent(params, signal, { extensionContext: ctx, onUpdate, browserCookieConsent: browserCookieConsent(ctx) }));
		},

		renderCall(args, theme) {
			let normalized: ReturnType<typeof normalizeFetchContentParams>;
			try {
				normalized = normalizeFetchContentParams(args);
			} catch {
				return new Text(theme.fg("toolTitle", theme.bold("fetch ")) + theme.fg("error", "(invalid parameters)"), 0, 0);
			}
			if (normalized.problems.length > 0) {
				return new Text(theme.fg("toolTitle", theme.bold("fetch ")) + theme.fg("error", "(invalid parameters)"), 0, 0);
			}
			const { urlList, options } = normalized;
			const { prompt, timestamp, frames, model, mode, answerModel, auth } = options;
			if (urlList.length === 0) {
				return new Text(theme.fg("toolTitle", theme.bold("fetch ")) + theme.fg("error", "(no URL)"), 0, 0);
			}
			const lines: string[] = [];
			if (urlList.length === 1) {
				lines.push(theme.fg("toolTitle", theme.bold("fetch ")) + theme.fg("accent", urlList[0]));
			} else {
				lines.push(theme.fg("toolTitle", theme.bold("fetch ")) + theme.fg("accent", `${urlList.length} URLs`));
				for (const u of urlList.slice(0, 5)) {
					lines.push(theme.fg("muted", "  " + u));
				}
				if (urlList.length > 5) {
					lines.push(theme.fg("muted", `  ... and ${urlList.length - 5} more`));
				}
			}
			if (mode && mode !== "readable") {
				lines.push(theme.fg("dim", "  mode: ") + theme.fg("warning", mode));
			}
			if (timestamp) {
				lines.push(theme.fg("dim", "  timestamp: ") + theme.fg("warning", timestamp));
			}
			if (typeof frames === "number") {
				lines.push(theme.fg("dim", "  frames: ") + theme.fg("warning", String(frames)));
			}
			if (prompt) {
				const display = prompt.length > 250 ? prompt.slice(0, 247) + "..." : prompt;
				lines.push(theme.fg("dim", "  prompt: ") + theme.fg("muted", `"${display}"`));
			}
			if (model) {
				lines.push(theme.fg("dim", "  model: ") + theme.fg("warning", model));
			}
			if (answerModel) {
				lines.push(theme.fg("dim", "  answer model: ") + theme.fg("warning", answerModel));
			}
			if (auth !== undefined) {
				lines.push(theme.fg("dim", "  auth: ") + theme.fg("warning", auth === true ? "true" : auth));
			}
			return new Text(lines.join("\n"), 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme) {
			const details = result.details as {
				urlCount?: number;
				successful?: number;
				totalChars?: number;
				error?: string;
				title?: string;
				truncated?: boolean;
				responseId?: string;
				phase?: string;
				progress?: number;
				hasImage?: boolean;
				imageCount?: number;
				prompt?: string;
				timestamp?: string;
				frames?: number;
				duration?: number;
			};

			if (isPartial) {
				const progress = details?.progress ?? 0;
				const bar = "\u2588".repeat(Math.floor(progress * 10)) + "\u2591".repeat(10 - Math.floor(progress * 10));
				return new Text(theme.fg("accent", `[${bar}] ${details?.phase || "fetching"}`), 0, 0);
			}

			if (details?.error) {
				const fd = details as typeof details & { urls?: string[] };
				const extras: string[] = [];
				if (typeof fd.urlCount === "number" || typeof fd.successful === "number") {
					extras.push(`urls: ${fd.successful ?? 0}/${fd.urlCount ?? 0} succeeded`);
				}
				if (fd.responseId) extras.push(`response id: ${fd.responseId}`);
				if (fd.urls && fd.urls.length > 0) {
					for (const u of fd.urls.slice(0, 8)) extras.push(`  \u25b8 ${u}`);
					if (fd.urls.length > 8) extras.push(`  ... and ${fd.urls.length - 8} more`);
				}
				const plan = buildSearchErrorPlan({ error: details.error, extraLines: extras });
				if (plan) return renderSearchErrorPlan(plan, expanded, theme);
				return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
			}

			if (details?.urlCount === 1) {
				const title = details?.title || "Untitled";
				const imgCount = details?.imageCount ?? (details?.hasImage ? 1 : 0);
				const imageBadge = imgCount > 1
					? theme.fg("accent", ` [${imgCount} images]`)
					: imgCount === 1
						? theme.fg("accent", " [image]")
						: "";
				let statusLine = theme.fg("success", title) + theme.fg("muted", ` (${details?.totalChars ?? 0} chars)`) + imageBadge;
				if (details?.truncated) {
					statusLine += theme.fg("warning", " [truncated]");
				}
				if (typeof details?.duration === "number") {
					statusLine += theme.fg("muted", ` | ${formatSeconds(Math.floor(details.duration))} total`);
				}
				const textContent = result.content.find((c) => c.type === "text")?.text || "";
				if (!expanded) {
					const brief = textContent.length > 200 ? textContent.slice(0, 200) + "..." : textContent;
					return new Text(statusLine + "\n" + theme.fg("dim", brief), 0, 0);
				}
				const lines = [statusLine];
				if (details?.prompt) {
					const display = details.prompt.length > 250 ? details.prompt.slice(0, 247) + "..." : details.prompt;
					lines.push(theme.fg("dim", `  prompt: "${display}"`));
				}
				if (details?.timestamp) {
					lines.push(theme.fg("dim", `  timestamp: ${details.timestamp}`));
				}
				if (typeof details?.frames === "number") {
					lines.push(theme.fg("dim", `  frames: ${details.frames}`));
				}
				const preview = textContent.length > 500 ? textContent.slice(0, 500) + "..." : textContent;
				lines.push(theme.fg("dim", preview));
				return new Text(lines.join("\n"), 0, 0);
			}

			const countColor = (details?.successful ?? 0) > 0 ? "success" : "error";
			const statusLine = theme.fg(countColor, `${details?.successful}/${details?.urlCount} URLs`) + theme.fg("muted", getSearchContentEnabled ? " (content stored)" : " (content fetched)");
			if (!expanded) {
				return new Text(statusLine, 0, 0);
			}
			const textContent = result.content.find((c) => c.type === "text")?.text || "";
			const preview = textContent.length > 500 ? textContent.slice(0, 500) + "..." : textContent;
			return new Text(statusLine + "\n" + theme.fg("dim", preview), 0, 0);
		},
	});

	if (getSearchContentEnabled) {
		const maxInlineContentChars = getMaxInlineContentChars(initConfig);
		pi.registerTool({
		name: toolNames.getSearchContent,
		label: "Get Search Content",
		description: `Page through or search stored content from ${storedContentSources} by responseId.`,
		promptSnippet:
			`Use after ${storedContentSources} to read stored content; findText finds passages without paging.`,
		parameters: Type.Object({
			responseId: Type.String(),
			query: Type.Optional(Type.String()),
			queryIndex: Type.Optional(Type.Integer({ minimum: 0 })),
			url: Type.Optional(Type.String()),
			urlIndex: Type.Optional(Type.Integer({ minimum: 0 })),
			offset: Type.Optional(Type.Integer({ minimum: 0 })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: maxInlineContentChars, description: `Characters to return (max ${maxInlineContentChars})` })),
			findText: Type.Optional(Type.Union([
				Type.String({ minLength: 1, maxLength: 500 }),
				Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 10 }),
			], { description: "Find passages instead of paging" })),
			findMode: Type.Optional(StringEnum(["exact", "case-insensitive", "fuzzy"])),
		}),
		exposure: toolExposure,

		async execute(_toolCallId, rawParams): Promise<AgentToolResult<Record<string, unknown>>> {
			return markToolError(await core.getSearchContent(rawParams));
		},

		renderCall(args, theme) {
			const { responseId, query, queryIndex, url, urlIndex, offset, findText } = args as {
				responseId?: string;
				query?: string;
				queryIndex?: number;
				url?: string;
				urlIndex?: number;
				offset?: number;
				findText?: string | string[];
			};
			let target = "";
			if (query) target = `query="${query}"`;
			else if (queryIndex !== undefined) target = `queryIndex=${queryIndex}`;
			else if (url) target = url.length > 30 ? url.slice(0, 27) + "..." : url;
			else if (urlIndex !== undefined) target = `urlIndex=${urlIndex}`;
			if (offset !== undefined) target += target ? ` @ ${offset}` : `offset=${offset}`;
			if (findText !== undefined) {
				const queries = Array.isArray(findText) ? findText : [findText];
				target += `${target ? " · " : ""}find ${queries.length}`;
			}
			return new Text(theme.fg("toolTitle", theme.bold("get_content ")) + theme.fg("accent", target || (typeof responseId === "string" ? responseId.slice(0, 8) : "")), 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as {
				error?: string;
				query?: string;
				url?: string;
				title?: string;
				resultCount?: number;
				contentLength?: number;
				offset?: number;
				returnedChars?: number;
				nextOffset?: number | null;
				matchCount?: number;
				returnedMatches?: number;
			};

			// Pi builds the result itself, with empty details, when it refuses the call (a schema error) or execute throws.
			if (Object.keys(details ?? {}).length === 0) {
				return new Text(theme.fg("error", result.content.find((c) => c.type === "text")?.text ?? ""), 0, 0);
			}

			if (details?.error) {
				const extras: string[] = [];
				if (details.query) extras.push(`query: ${details.query}`);
				if (details.url) extras.push(`url: ${details.url}`);
				else if (details.title) extras.push(`resource: ${details.title}`);
				const plan = buildSearchErrorPlan({ error: details.error, extraLines: extras });
				if (plan) return renderSearchErrorPlan(plan, expanded, theme);
				return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
			}

			let statusLine: string;
			if (typeof details?.matchCount === "number") {
				statusLine = theme.fg("success", details?.title || details?.query || "Content") + theme.fg("muted", ` (${details.matchCount} matches, ${details.returnedMatches ?? 0} shown)`);
			} else if (details?.query) {
				statusLine = theme.fg("success", `"${details.query}"`) + theme.fg("muted", ` (${details.resultCount} results)`);
			} else {
				const start = details?.offset ?? 0;
				const returned = details?.returnedChars ?? details?.contentLength ?? 0;
				const end = start + returned;
				const slice = details?.nextOffset !== undefined || start > 0
					? `, showing ${start}-${end}`
					: "";
				statusLine = theme.fg("success", details?.title || "Content") + theme.fg("muted", ` (${details?.contentLength ?? 0} chars${slice})`);
			}

			if (!expanded) {
				return new Text(statusLine, 0, 0);
			}

			const textContent = result.content.find((c) => c.type === "text")?.text || "";
			const preview = textContent.length > 500 ? textContent.slice(0, 500) + "..." : textContent;
			return new Text(statusLine + "\n" + theme.fg("dim", preview), 0, 0);
		},
	});
	}

	// Deferred tools are never declared on registration, so web_enable must stay the model's route
	// to them: auto's eager path would leave a session with neither the tools nor the loader.
	// "none" skips it on purpose: codemode scripts and tool_search still reach deferred tools.
	if (toolActivation !== "eager" && toolActivation !== "none") registerWebToolActivation(pi, [
		...(webSearchEnabled ? [{ name: toolNames.webSearch, capability: "search" as const }] : []),
		...(sourceCheckEnabled ? [{ name: toolNames.sourceCheck, capability: "source-check" as const }] : []),
		...(fetchContentEnabled ? [{ name: toolNames.fetchContent, capability: "fetch" as const }] : []),
		...(getSearchContentEnabled ? [{ name: toolNames.getSearchContent, capability: "stored-content" as const }] : []),
	], toolExposure === "deferred" ? "dynamic" : toolActivation);

	if (isCommandEnabled(initConfig, "websearch")) pi.registerCommand("websearch", {
		description: "Open web search curator",
		handler: async (args, ctx) => {
			const sessionToken = randomUUID();
			const commandCallId = `cmd:${sessionToken}`;
			closeCurator(commandCallId);

			const raw = args.trim();
			const queries = raw.length > 0
				? normalizeQueryList(raw.split(","))
				: [];

			let bootstrap: CuratorBootstrap;
			try {
				bootstrap = await loadCuratorBootstrap(undefined, ctx);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(`Failed to load web search config: ${message}`, "error");
				return;
			}
			const availableProviders = bootstrap.availableProviders;
			const initialProvider = bootstrap.defaultProvider;
			const curatorTimeoutSeconds = bootstrap.timeoutSeconds;
			let currentProvider: SearchProvider = initialProvider;
			const commandConfig = loadConfig();
			const rawSearchProvider = normalizeProviderInput(
				commandConfig.searchProvider ?? commandConfig.provider ?? "auto",
				`provider in ${WEB_SEARCH_CONFIG_PATH}`,
			) ?? "auto";
			let currentSearchProvider: SearchProviderSelection = Array.isArray(rawSearchProvider)
				? rawSearchProvider
				: rawSearchProvider === "auto" ? "auto" : initialProvider;
			// A curator provider pick replaces currentSearchProvider with a string, which stays strict.
			const configDefaultProvider = currentSearchProvider;
			const summaryContext: SummaryGenerationContext = {
				model: ctx.model,
				modelRegistry: ctx.modelRegistry,
				sessionManager: ctx.sessionManager,
				scopedModels: ctx.scopedModels,
			};
			const summaryModelChoices = await loadSummaryModelChoices(summaryContext);

			ctx.ui.notify("Opening web search curator...", "info");

			const collected = new Map<number, QueryResultData>();
			const searchAbort = new AbortController();
			let aborted = false;
			let commandHandle: CuratorServerHandle | null = null;
			const isCommandActive = () => commandHandle !== null && activeCurators.get(commandCallId) === commandHandle;

			function sendFollowUpFromReturn(payload: ReturnType<typeof buildSearchReturn>) {
				pi.sendMessage({
					customType: "web-search-results",
					content: payload.content,
					display: true,
					details: payload.details,
				}, { triggerTurn: true, deliverAs: "followUp" });
			}

			try {
				const { startCuratorServer } = await import("./curator-server.ts");
				const handle = await startCuratorServer(
					{
						queries,
						initialResultIndexCapacity: curatorResultIndexCapacity(queries.length),
						sessionToken,
						timeout: curatorTimeoutSeconds,
						availableProviders,
						defaultProvider: initialProvider,
						searchProvider: toCuratorProvider(currentSearchProvider) ?? "auto",
						summaryModels: summaryModelChoices.summaryModels,
						defaultSummaryModel: summaryModelChoices.defaultSummaryModel,
					},
					{
						async onSummarize(selectedQueryIndices, summarizeSignal, model, feedback) {
							if (commandHandle && !isCommandActive()) {
								throw new Error("Curator session is no longer active.");
							}
							return generateSummaryForSelectedIndices(
								selectedQueryIndices,
								collected,
								summaryContext,
								summarizeSignal,
								model,
								feedback,
							);
						},
						onSubmit(payload) {
							if (commandHandle && !isCommandActive()) return;
							aborted = true;
							searchAbort.abort();
							const filtered = payload.selectedQueryIndices.length > 0
								? filterByQueryIndices(payload.selectedQueryIndices, collected)
								: collectAllResultsAndUrls(collected);
							const base: SearchReturnOptions = {
								queryList: filtered.results.map(r => r.query),
								results: filtered.results,
								urls: filtered.urls,
								includeContent: false,
								curated: true,
								curatedFrom: collected.size,
							};
							if (!payload.rawResults) {
								const resolvedSummary = resolveSummaryForSubmit(payload, collected);
								base.workflow = "summary-review";
								base.approvedSummary = resolvedSummary.approvedSummary;
								base.summaryMeta = resolvedSummary.summaryMeta;
							}
							sendFollowUpFromReturn(buildSearchReturn(base));
							closeCurator(commandCallId);
						},
						onCancel(reason) {
							if (commandHandle && !isCommandActive()) return;
							aborted = true;
							searchAbort.abort();
							if (reason === "timeout") {
								const all = collectAllResultsAndUrls(collected);
								const resolvedSummary = resolveSummaryForSubmit({ selectedQueryIndices: [], summary: undefined, summaryMeta: undefined }, collected);
								sendFollowUpFromReturn(buildSearchReturn({
									queryList: all.results.map(r => r.query),
									results: all.results,
									urls: all.urls,
									includeContent: false,
									curated: true,
									curatedFrom: collected.size,
									workflow: "summary-review",
									approvedSummary: resolvedSummary.approvedSummary,
									summaryMeta: resolvedSummary.summaryMeta,
								}));
							}
							closeCurator(commandCallId);
						},
						onProviderChange(provider) {
							if (commandHandle && !isCommandActive()) return;
							const normalized = normalizeProviderInput(provider);
							if (!normalized || normalized === "auto" || Array.isArray(normalized)) return;
							currentProvider = normalized;
							currentSearchProvider = normalized;
							try {
								saveConfig({ provider: normalized });
							} catch (err) {
								const message = err instanceof Error ? err.message : String(err);
								console.error(`Failed to persist default provider: ${message}`);
							}
						},
						async onAddSearch(query, provider) {
							return runWithProxy(undefined, async () => {
								if (commandHandle && !isCommandActive()) {
									throw new Error("Curator session is no longer active.");
								}
								const requestedProvider = resolveCuratorSearchProvider(provider, currentSearchProvider);
								const response = await search(query, {
									provider: requestedProvider,
									providerFromConfig: requestedProvider === configDefaultProvider,
									signal: searchAbort.signal,
									extensionContext: ctx,
								});
								if (commandHandle && !isCommandActive()) {
									throw new Error("Curator session is no longer active.");
								}
								return toCuratorSearchEntries(response);
							});
						},
						onAddSearchResults(entries) {
							if (commandHandle && !isCommandActive()) return;
							for (const entry of entries) {
								collected.set(entry.queryIndex, indexedCuratorEntryToQueryResult(entry));
							}
						},
						async onRewriteQuery(query, rewriteSignal) {
							if (commandHandle && !isCommandActive()) {
								throw new Error("Curator session is no longer active.");
							}
							return rewriteSearchQuery(query, summaryContext, rewriteSignal, readHelperModelKey("queryRewriteModel"));
						},
					},
				);

				commandHandle = handle;
				activeCurators.set(commandCallId, handle);
				let browserOpenError: string | null = null;
				if (!shouldAutoOpenCuratorBrowser(loadConfig())) {
					ctx.ui.notify(`Search curator is running. Open manually: ${handle.url}`, "info");
				} else {
					const open = platform() === "darwin" ? await getGlimpseOpen() : null;
					if (open) {
						try {
							const win = openInGlimpse(open, handle.url, "Search Curator");
							glimpseWins.set(commandCallId, win);
							win.on("closed", () => {
								if (glimpseWins.get(commandCallId) === win) {
									glimpseWins.delete(commandCallId);
									closeCurator(commandCallId);
								}
							});
						} catch (err) {
							const message = err instanceof Error ? err.message : String(err);
							console.error(`Failed to open Glimpse curator window: ${message}`);
							glimpseWins.delete(commandCallId);
							try {
								await openInBrowser(pi, handle.url);
							} catch (browserErr) {
								browserOpenError = browserErr instanceof Error ? browserErr.message : String(browserErr);
							}
						}
					} else {
						try {
							await openInBrowser(pi, handle.url);
						} catch (browserErr) {
							browserOpenError = browserErr instanceof Error ? browserErr.message : String(browserErr);
						}
					}
					if (browserOpenError) {
						console.error(`Failed to open curator UI: ${browserOpenError}`);
						ctx.ui.notify(`Search curator is running, but the browser did not open automatically. Open manually: ${handle.url}`, "info");
					}
				}

				if (queries.length > 0) {
					(async () => {
						await runSearchQueries(queries, async (query, qi) => {
							if (aborted || !isCommandActive()) return;
							const requestedProvider = currentSearchProvider;
							try {
								const response = await runWithProxy(undefined, () => search(query, {
									provider: requestedProvider,
									providerFromConfig: requestedProvider === configDefaultProvider,
									signal: searchAbort.signal,
									extensionContext: ctx,
								}));
								if (aborted || !isCommandActive()) return;
								const entries = toCuratorSearchEntries(response);
								for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
									const entry = entries[entryIndex];
									const resultIndex = curatorResultIndex(qi, entryIndex, queries.length);
									const indexedEntry: IndexedCuratorSearchEntry = {
										...entry,
										queryIndex: resultIndex,
										query,
									};
									collected.set(resultIndex, indexedCuratorEntryToQueryResult(indexedEntry));
									if (entry.error) {
										handle.pushError(resultIndex, entry.error, entry.provider, { query, slotIndex: qi });
									} else {
										handle.pushResult(resultIndex, { ...entry, query, slotIndex: qi });
									}
								}
							} catch (err) {
								if (aborted || !isCommandActive()) return;
								const message = err instanceof Error ? err.message : String(err);
								const failedProvider = toCuratorProvider(requestedProvider);
								handle.pushError(qi, message, failedProvider, { query, slotIndex: qi });
								collected.set(qi, { query, answer: "", results: [], error: message, provider: failedProvider });
							}
						});
						if (!aborted && isCommandActive()) handle.searchesDone();
					})();
				} else {
					if (isCommandActive()) handle.searchesDone();
				}
			} catch (err) {
				closeCurator(commandCallId);
				const message = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(`Failed to open curator: ${message}`, "error");
			}
		},
	});

	if (isCommandEnabled(initConfig, "curator")) pi.registerCommand("curator", {
		description: "Toggle or configure the search curator workflow",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();

			let newWorkflow: WebSearchWorkflow;
			if (arg.length === 0) {
				const current = resolveWebSearchWorkflow(loadConfigForExtensionInit().workflow, true);
				newWorkflow = current === "none" ? "summary-review" : "none";
			} else if (arg === "on") {
				newWorkflow = "summary-review";
			} else if (arg === "off") {
				newWorkflow = "none";
			} else if (arg === "none" || arg === "summary-review" || arg === "auto-summary") {
				newWorkflow = arg;
			} else {
				ctx.ui.notify(`Unknown option: ${arg}. Use on, off, summary-review, or auto-summary.`, "error");
				return;
			}

			try {
				saveConfig({ workflow: newWorkflow });
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(`Failed to save config: ${message}`, "error");
				return;
			}

			const label = newWorkflow === "none"
				? `Curator disabled — ${toolNames.webSearch} will return raw results`
				: newWorkflow === "auto-summary"
					? `Auto-summary enabled — ${toolNames.webSearch} will generate a summary without opening the curator`
					: `Curator enabled — ${toolNames.webSearch} will open curator and auto-generate a summary draft`;
			pi.sendMessage({
				customType: "curator-config",
				content: [{ type: "text", text: label }],
				display: true,
				details: { workflow: newWorkflow },
			}, { triggerTurn: false, deliverAs: "followUp" });
		},
	});

	const googleAccountCommand = isCommandEnabled(initConfig, "google-account") ? "/google-account" : undefined;
	let browserCookieQuestion: { answer: Promise<boolean>; dismiss: AbortController; waiting: number } | null = null;
	// After a "No", Gemini-only routes return the setup hint for the rest of the session instead of asking again.
	let browserCookiesDeclined = false;

	function browserCookieConsent(ctx: ExtensionContext | undefined): BrowserCookieConsent {
		return {
			...(googleAccountCommand ? { command: googleAccountCommand } : {}),
			...(ctx?.hasUI ? { ask: (signal?: AbortSignal) => askForBrowserCookies(ctx, signal) } : {}),
		};
	}

	/** Parallel tool calls (several URLs in one fetch_content) share one question. A caller whose signal
	 * aborts stops waiting with false; the dialog closes once every caller has aborted, and an abort
	 * is not a "No", so a later call asks again. */
	function askForBrowserCookies(ctx: ExtensionContext, signal?: AbortSignal): Promise<boolean> {
		if (browserCookiesDeclined || signal?.aborted || isBrowserCookieAccessTurnedOff()) return Promise.resolve(false);
		if (!browserCookieQuestion) {
			const dismiss = new AbortController();
			const question = {
				dismiss,
				waiting: 0,
				answer: chooseBrowserCookieAccess(ctx, "Gemini needs your Google login.", dismiss.signal)
					.then((granted) => {
						if (!granted && !dismiss.signal.aborted) browserCookiesDeclined = true;
						return granted;
					})
					.finally(() => { if (browserCookieQuestion === question) browserCookieQuestion = null; }),
			};
			browserCookieQuestion = question;
		}
		const question = browserCookieQuestion;
		question.waiting++;
		return new Promise((resolve, reject) => {
			const onAbort = () => {
				if (--question.waiting === 0) {
					question.dismiss.abort();
					// A dialog that ignores the abort must not keep later calls from asking.
					if (browserCookieQuestion === question) browserCookieQuestion = null;
				}
				resolve(false);
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			question.answer.then(resolve, reject).finally(() => signal?.removeEventListener("abort", onAbort));
		});
	}

	/** Asks which browser's Google login Gemini Web may use, and for how long. True once access is on.
	 * Detection only checks that profile folders exist; no cookie is read before the user says yes. */
	async function chooseBrowserCookieAccess(ctx: ExtensionContext, reason: string, signal?: AbortSignal): Promise<boolean> {
		const found = detectBrowserProfiles();
		if (found.length === 0) return false;
		let chosen = found[0];
		if (found.length > 1) {
			const labels = found.map(({ name, profiles }) => `${name} (${profiles.join(", ")})`);
			const index = labels.indexOf(await ctx.ui.select(`${reason} Which browser are you signed into Google in?`, [...labels, "No"], { signal }) ?? "");
			if (index === -1 || signal?.aborted) return false;
			chosen = found[index];
		}
		const session = "Yes, this session";
		const always = "Yes, always (saves to web-search.json)";
		const answer = await ctx.ui.select(`${reason} Read ${chosen.name}'s browser cookies to use it?`, [session, always, "No"], { signal });
		if (signal?.aborted) return false;
		// Keep a configured profile when it belongs to the chosen browser, so the same Google account is used.
		const configured = getBrowserCookieSelectionFromConfig();
		const selection = { ...(!configured.browser || configured.browser === chosen.browser ? configured : {}), browser: chosen.browser };
		if (answer === session) {
			grantBrowserCookieAccessForSession(selection);
			return true;
		}
		if (answer !== always) return false;
		saveConfig({ allowBrowserCookies: true, browserCookies: selection });
		clearGeminiWebConfigCache();
		revokeBrowserCookieAccessForSession();
		return true;
	}

	function turnOffBrowserCookies(): string {
		revokeBrowserCookieAccessForSession();
		saveConfig({ allowBrowserCookies: false });
		return isBrowserCookieAccessAllowed()
			? "Browser cookie access is still on because PI_ALLOW_BROWSER_COOKIES=1 (or FEYNMAN_ALLOW_BROWSER_COOKIES=1) is set in the environment."
			: "Browser cookie access is off. Gemini Web no longer reads browser cookies.";
	}

	if (googleAccountCommand) pi.registerCommand("google-account", {
		description: "Show the active Google account for Gemini Web, or turn its browser cookie access on or off",
		handler: async (_args, ctx) => {
			const send = (text: string, details: Record<string, unknown>) => pi.sendMessage({
				customType: "google-account",
				content: [{ type: "text", text }],
				display: true,
				details,
			}, { triggerTurn: true, deliverAs: "followUp" });

			const wasAllowed = isBrowserCookieAccessAllowed();
			if (!wasAllowed && !(ctx.hasUI && await chooseBrowserCookieAccess(ctx, "Gemini Web can use your Google login from a browser."))) {
				send(`Gemini Web browser cookie access is off.\n${browserCookieAccessHint()}`, { available: false, cookieAccessAllowed: false });
				return;
			}

			let text: string;
			let details: Record<string, unknown>;
			const cookies = await isGeminiWebAvailable();
			if (!cookies) {
				const diagnostic = getGeminiWebAvailabilityDiagnostic();
				const diagnosticDetails = getGeminiWebAvailabilityDiagnosticDetails();
				const attempted = formatCookieAttempts(diagnosticDetails?.attempts ?? []);
				text = diagnostic
					? `Gemini Web is unavailable: ${diagnostic}${attempted ? ` Attempted browser profiles: ${attempted}.` : ""}`
					: `Gemini Web is unavailable. ${browserCookieAccessHint()}.`;
				details = { available: false, cookieAccessAllowed: true, diagnostic, cookieDiagnostic: diagnosticDetails };
			} else {
				const email = await getActiveGoogleEmail(cookies);
				text = email
					? `Active Google account: ${email}`
					: "Gemini Web is available, but the active Google account could not be determined.";
				details = { available: true, email: email ?? null };
			}

			if (wasAllowed && ctx.hasUI) {
				const choice = await ctx.ui.select(`${text}\nGemini Web reads your browser cookies.`, ["Keep it on", "Turn it off"]);
				if (choice === "Turn it off") {
					text = turnOffBrowserCookies();
					details = { available: false, cookieAccessAllowed: isBrowserCookieAccessAllowed() };
				}
			}
			send(text, details);
		},
	});

	function formatCookieAttempts(attempts: { browser: string; profile: string; status: string }[]): string {
		return attempts.map(({ browser, profile, status }) => `${browser}/${profile} (${status})`).join(", ");
	}

	if (isCommandEnabled(initConfig, "search")) pi.registerCommand("search", {
		description: "Browse stored web search results",
		handler: async (_args, ctx) => {
			const results = getAllResults().filter((r) => ownedResults.has(r.id));

			if (results.length === 0) {
				ctx.ui.notify("No stored search results", "info");
				return;
			}

			const options = results.map((r) => {
				const age = Math.floor((Date.now() - r.timestamp) / 60000);
				const ageStr = age < 60 ? `${age}m ago` : `${Math.floor(age / 60)}h ago`;
				if (r.type === "search" && r.queries) {
					const query = r.queries[0]?.query || "unknown";
					return `[${r.id.slice(0, 6)}] "${query}" (${r.queries.length} queries) - ${ageStr}`;
				}
				if (r.type === "fetch" && (r.urls || r.urlMetadata)) {
					return `[${r.id.slice(0, 6)}] ${(r.urls ?? r.urlMetadata ?? []).length} URLs fetched - ${ageStr}`;
				}
				return `[${r.id.slice(0, 6)}] ${r.type} - ${ageStr}`;
			});

			const choice = await ctx.ui.select("Stored Search Results", options);
			if (!choice) return;

			const match = choice.match(/^\[([a-z0-9]+)\]/);
			if (!match) return;

			const selected = results.find((r) => r.id.startsWith(match[1]));
			if (!selected) return;

			const actions = ["View details", "Delete"];
			const action = await ctx.ui.select(`Result ${selected.id.slice(0, 6)}`, actions);

			if (action === "Delete") {
				deleteHeldResult(selected.id);
				ownedResults.delete(selected.id);
				ctx.ui.notify(`Deleted ${selected.id.slice(0, 6)}`, "info");
			} else if (action === "View details") {
				let info = `ID: ${selected.id}\nType: ${selected.type}\nAge: ${Math.floor((Date.now() - selected.timestamp) / 60000)}m\n\n`;
				if (selected.type === "search" && selected.queries) {
					info += "Queries:\n";
					const queries = selected.queries.slice(0, 10);
					for (const q of queries) {
						info += `- "${q.query}" (${q.results.length} results)\n`;
					}
					if (selected.queries.length > 10) {
						info += `... and ${selected.queries.length - 10} more\n`;
					}
				}
				if (selected.type === "fetch" && (selected.urls || selected.urlMetadata)) {
					info += "URLs:\n";
					const urlItems = selected.urls ?? selected.urlMetadata ?? [];
					const urls = urlItems.slice(0, 10);
					for (const u of urls) {
						const urlDisplay = u.url.length > 50 ? u.url.slice(0, 47) + "..." : u.url;
						const contentLength = "content" in u ? u.content.length : u.contentLength;
						info += `- ${urlDisplay} (${u.error || `${contentLength} chars`})\n`;
					}
					if (urlItems.length > 10) {
						info += `... and ${urlItems.length - 10} more\n`;
					}
				}
				ctx.ui.notify(info, "info");
			}
		},
	});
}
