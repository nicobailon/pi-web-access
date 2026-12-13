import { existsSync, readFileSync } from "node:fs";
import { activityMonitor } from "./activity.ts";
import type { ExtractedContent, ExtractOptions } from "./extract.ts";
import type { SearchOptions, SearchResponse } from "./perplexity.ts";
import { hasCredentialSource, redactCredential, resolveCredential } from "./credential-source.ts";
import { loadFetchContentDomainPolicy, loadSsrfConfig, validateRemoteUrl } from "./ssrf-protection.ts";
import { fetchWithCredentialRedirects, getWebSearchConfigPath, isRecord, resolveApiBaseUrl } from "./utils.ts";

const EXA_API_BASE_URL = "https://api.exa.ai";
const EXA_MCP_URL = "https://mcp.exa.ai/mcp";
const CONFIG_PATH = getWebSearchConfigPath();
const EXA_MCP_ADVANCED_TOOL = "web_search_advanced_exa";
const EXA_MCP_BASIC_TOOL = "web_search_exa";
const CONTENTS_TIMEOUT_MS = 60_000;
const MAX_EXA_OBJECTIVE_LENGTH = 4096;

interface WebSearchConfig {
	exaApiKey?: unknown;
	exaBaseUrl?: unknown;
}

interface ExaSearchResponse {
	results?: Array<{
		title?: string;
		url?: string;
		publishedDate?: string;
		author?: string;
		text?: string;
		highlights?: unknown;
		highlightScores?: number[];
		entities?: unknown;
	}>;
}

interface ExaMcpRpcResponse {
	result?: {
		_meta?: Record<string, unknown>;
		content?: Array<{ type?: string; text?: string }>;
		isError?: boolean;
	};
	error?: {
		code?: number;
		message?: string;
	};
}

export interface ExaSearchOptions extends SearchOptions {
	includeContent?: boolean;
	objective?: string;
	/** Restrict results to an Exa content category (e.g. "publication", "news", "company"). */
	category?: string;
	/** Retrieval depth; absent keeps Exa's `auto`. `deep-lite` adds synthesis at a lower price than `deep`. */
	searchType?: ExaSearchType;
	/** ISO 8601 date or date-time; only results published after it are returned. */
	publishedAfter?: string;
	/** ISO 8601 date or date-time; only results published before it are returned. */
	publishedBefore?: string;
}

/** Exa's current search types; its legacy `instant`/`fast`/`deep-reasoning` aliases are not offered. */
export const EXA_SEARCH_TYPES = ["auto", "lite", "deep-lite", "deep"] as const;

export type ExaSearchType = (typeof EXA_SEARCH_TYPES)[number];

type McpParsedResult = { title: string; url: string; content: string; publishedDate?: string; author?: string };

const MAX_LISTED_AUTHORS = 3;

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

async function getApiKey(signal?: AbortSignal): Promise<string | null> {
	return resolveCredential({
		provider: "Exa",
		configuredValue: loadConfig().exaApiKey,
		environmentValue: process.env.EXA_API_KEY,
		signal,
	});
}

function getApiBaseUrl(): string {
	return resolveApiBaseUrl({
		configKey: "exaBaseUrl",
		configuredValue: loadConfig().exaBaseUrl,
		defaultValue: EXA_API_BASE_URL,
		environmentKey: "EXA_BASE_URL",
		environmentValue: process.env.EXA_BASE_URL,
	});
}

function exaApiHeaders(apiKey: string): Record<string, string> {
	return {
		"x-api-key": apiKey,
		"Content-Type": "application/json",
		"x-exa-integration": "pi-web-access",
	};
}

function requestSignal(signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(60000);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function recencyToStartDate(filter: string): string {
	const now = new Date();
	const offsets: Record<string, number> = {
		day: 1,
		week: 7,
		month: 30,
		year: 365,
	};
	const days = offsets[filter] ?? 0;
	return new Date(now.getTime() - days * 86400000).toISOString();
}

function mapDomainFilter(domainFilter: string[] | undefined): { includeDomains?: string[]; excludeDomains?: string[] } {
	if (!domainFilter?.length) return {};
	const includeDomains = domainFilter
		.filter(d => !d.startsWith("-") && d.trim().length > 0)
		.map(d => d.trim());
	const excludeDomains = domainFilter
		.filter(d => d.startsWith("-"))
		.map(d => d.slice(1).trim())
		.filter(Boolean);
	return {
		...(includeDomains.length ? { includeDomains } : {}),
		...(excludeDomains.length ? { excludeDomains } : {}),
	};
}

/**
 * The single floor Exa sees: the absolute date when set, else the recency window's start.
 * assertPublishedWindow rejects a call that sets both, so the absolute date simply wins here.
 */
function resolvedStartDate(options: ExaSearchOptions): string | null {
	return options.publishedAfter ?? (options.recencyFilter ? recencyToStartDate(options.recencyFilter) : null);
}

function exaSearchArgs(query: string, options: ExaSearchOptions): Record<string, unknown> {
	const startDate = resolvedStartDate(options);
	return {
		query,
		type: options.searchType ?? "auto",
		numResults: options.numResults ?? 5,
		...mapDomainFilter(options.domainFilter),
		...(options.category ? { category: options.category } : {}),
		...(startDate ? { startPublishedDate: startDate } : {}),
		...(options.publishedBefore ? { endPublishedDate: options.publishedBefore } : {}),
	};
}

/**
 * Exa answers a malformed date with a 400, so a typo fails here instead of costing a request.
 * Date.parse alone would also take "12/10/2026", so the ISO shape is checked first. A result is
 * compared against this instant, so a bare date means 00:00Z of that day: an end date without a
 * time therefore excludes that day's own publications unless it carries one.
 */
const ISO_DATE_SHAPE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

function assertIsoDate(label: "publishedAfter" | "publishedBefore", value: string | undefined): void {
	if (!value) return;
	if (!ISO_DATE_SHAPE.test(value) || Number.isNaN(Date.parse(value))) {
		throw new Error(`Exa ${label} must be an ISO 8601 date or date-time, got "${value}"`);
	}
	// Date.parse rolls an impossible day such as 2026-02-30 into March instead of failing,
	// so the calendar day is checked against the month's real length (leap years included).
	const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})/.exec(value) as RegExpExecArray;
	const daysInMonth = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
	if (Number(day) > daysInMonth) {
		throw new Error(`Exa ${label} must be an ISO 8601 date or date-time, got "${value}"`);
	}
}

/** Two floors, or an inverted window, are caller mistakes Exa would answer with silence. */
function assertPublishedWindow(options: ExaSearchOptions): void {
	if (options.publishedAfter && options.recencyFilter) {
		throw new Error("Exa publishedAfter sets the same floor as recencyFilter; pass one, not both");
	}
	assertIsoDate("publishedAfter", options.publishedAfter);
	assertIsoDate("publishedBefore", options.publishedBefore);
	const floor = resolvedStartDate(options);
	if (floor && options.publishedBefore && Date.parse(floor) > Date.parse(options.publishedBefore)) {
		if (options.publishedAfter) {
			throw new Error(`Exa publishedAfter (${options.publishedAfter}) is later than publishedBefore (${options.publishedBefore})`);
		}
		throw new Error(`Exa recencyFilter (${options.recencyFilter}) starts later than publishedBefore (${options.publishedBefore})`);
	}
}

function normalizeHighlights(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function fallbackSourceLabel(url: string | undefined, index: number): string {
	try {
		const hostname = url ? new URL(url).hostname : "";
		if (hostname) return hostname;
	} catch {
		// Invalid URLs use the generic label.
	}
	return `Source ${index + 1}`;
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 && value.trim() !== "N/A" ? value.trim() : null;
}

function publicationProperties(entities: unknown): Record<string, unknown> | null {
	const entity: unknown = Array.isArray(entities) ? entities.find(item => isRecord(item) && item.type === "publication") : undefined;
	return isRecord(entity) && isRecord(entity.properties) ? entity.properties : null;
}

function listAuthors(names: string[]): string | null {
	if (names.length === 0) return null;
	const listed = names.slice(0, MAX_LISTED_AUTHORS).join(", ");
	return names.length > MAX_LISTED_AUTHORS ? `${listed} et al.` : listed;
}

/** One line of the date, authors and, for Exa's `publication` category, the citation count and DOI. */
function formatResultMetadata(item: { publishedDate?: string; author?: string; entities?: unknown }): string {
	const paper = publicationProperties(item.entities);
	const parts: string[] = [];
	const date = (nonEmptyString(item.publishedDate) ?? nonEmptyString(paper?.date))?.slice(0, 10)
		?? (typeof paper?.year === "number" ? String(paper.year) : null);
	if (date) parts.push(`Published: ${date}`);
	const paperAuthors = Array.isArray(paper?.authors) ? paper.authors.flatMap(author => nonEmptyString(isRecord(author) ? author.name : null) ?? []) : [];
	// Exa's top-level `author` joins every paper author with ", ".
	const authors = listAuthors(paperAuthors) ?? listAuthors(nonEmptyString(item.author)?.split(", ").map(name => name.trim()).filter(Boolean) ?? []);
	if (authors) parts.push(`Authors: ${authors}`);
	if (typeof paper?.citationCount === "number") parts.push(`Citations: ${paper.citationCount}`);
	const doi = nonEmptyString(paper?.doi);
	if (doi) parts.push(`DOI: ${doi}`);
	return parts.length > 0 ? `\n${parts.join(" | ")}` : "";
}

function buildAnswerFromSearchResults(results: ExaSearchResponse["results"]): string {
	if (!results?.length) return "";
	const parts: string[] = [];
	for (let i = 0; i < results.length; i++) {
		const item = results[i];
		if (!item?.url) continue;
		const highlights = normalizeHighlights(item.highlights);
		const content = highlights.length > 0
			? highlights.join(" ")
			: typeof item.text === "string" ? item.text.trim().slice(0, 1000) : "";
		if (!content) continue;
		const sourceTitle = item.title || fallbackSourceLabel(item.url, i);
		parts.push(`${content}\nSource: ${sourceTitle} (${item.url})${formatResultMetadata(item)}`);
	}
	return parts.join("\n\n");
}

function mapResults(results: ExaSearchResponse["results"]): SearchResponse["results"] {
	if (!Array.isArray(results)) return [];
	const mapped: SearchResponse["results"] = [];
	for (let i = 0; i < results.length; i++) {
		const item = results[i];
		if (!item?.url) continue;
		mapped.push({
			title: item.title || fallbackSourceLabel(item.url, i),
			url: item.url,
			snippet: "",
		});
	}
	return mapped;
}

function mapInlineContent(results: ExaSearchResponse["results"]): ExtractedContent[] {
	if (!results?.length) return [];
	return results.flatMap((r, i) => r?.url && typeof r.text === "string" && r.text.length > 0
		? [{ url: r.url, title: r.title || fallbackSourceLabel(r.url, i), content: r.text, error: null }]
		: []);
}

function toSearchResponse(
	answer: string,
	results: SearchResponse["results"],
	inlineContent: ExtractedContent[] | null,
): SearchResponse {
	const response: SearchResponse = { answer, results };
	if (inlineContent?.length) response.inlineContent = inlineContent;
	return response;
}

export async function callExaMcp(
	toolName: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<string> {
	const response = await fetch(`${EXA_MCP_URL}?tools=${toolName}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"Accept": "application/json, text/event-stream",
			"x-exa-source": "pi-web-access",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: toolName,
				arguments: args,
			},
		}),
		signal: requestSignal(signal),
	});

	if (!response.ok) {
		const errorText = await response.text();
		if (response.status === 429) {
			throw new Error(
				`Exa MCP rate limit reached (429). Add "exaApiKey" to ${CONFIG_PATH} for unthrottled Exa search: ${errorText.slice(0, 200)}`,
			);
		}
		throw new Error(`Exa MCP error ${response.status}: ${errorText.slice(0, 300)}`);
	}

	const body = await response.text();
	const dataLines = body.split("\n").filter(line => line.startsWith("data:"));

	let parsed: ExaMcpRpcResponse | null = null;
	for (const line of dataLines) {
		const payload = line.slice(5).trim();
		if (!payload) continue;
		try {
			const candidate = JSON.parse(payload) as ExaMcpRpcResponse;
			if (candidate?.result || candidate?.error) {
				parsed = candidate;
				break;
			}
		} catch {
		}
	}

	if (!parsed) {
		try {
			const candidate = JSON.parse(body) as ExaMcpRpcResponse;
			if (candidate?.result || candidate?.error) {
				parsed = candidate;
			}
		} catch {
		}
	}

	if (!parsed) {
		throw new Error("Exa MCP returned an empty response");
	}

	if (parsed.error) {
		const code = typeof parsed.error.code === "number" ? ` ${parsed.error.code}` : "";
		const message = parsed.error.message || "Unknown error";
		throw new Error(`Exa MCP error${code}: ${message}`);
	}

	// The free endpoint answers a rate limit with HTTP 200 and this flag, not a 429.
	if (parsed.result?._meta?.["ai.exa/rateLimited"] === true) {
		throw new Error(
			`Exa's free MCP search hit its rate limit. Add "exaApiKey" to ${CONFIG_PATH} or set EXA_API_KEY for unthrottled Exa search.`,
		);
	}

	if (parsed.result?.isError) {
		const message = parsed.result.content
			?.find(item => item.type === "text" && typeof item.text === "string")
			?.text?.trim();
		throw new Error(message || "Exa MCP returned an error");
	}

	const text = parsed.result?.content
		?.find(item => item.type === "text" && typeof item.text === "string" && item.text.trim().length > 0)
		?.text;

	if (!text) {
		throw new Error("Exa MCP returned empty content");
	}

	return text;
}

function parseMcpResults(text: string): McpParsedResult[] | null {
	const blocks = text.split(/(?=^Title: )/m).filter(block => block.trim().length > 0);
	const parsed = blocks.map(block => {
		const title = block.match(/^Title: (.+)/m)?.[1]?.trim() ?? "";
		const url = block.match(/^URL: (.+)/m)?.[1]?.trim() ?? "";
		let content = "";
		let contentStart = block.length;
		const textStart = block.indexOf("\nText: ");
		if (textStart >= 0) {
			content = block.slice(textStart + 7).trim();
			contentStart = textStart;
		} else {
			const hlMatch = block.match(/\nHighlights:\s*\n/);
			if (hlMatch?.index != null) {
				content = block.slice(hlMatch.index + hlMatch[0].length).trim();
				contentStart = hlMatch.index;
			}
		}
		content = content.replace(/\n---\s*$/, "").trim();
		// Read metadata from the header only, so a quoted "Author:" line in the page text is not taken as the source's.
		const header = block.slice(0, contentStart);
		const publishedDate = header.match(/^Published: (.+)/m)?.[1]?.trim();
		const author = header.match(/^Author: (.+)/m)?.[1]?.trim();
		return { title, url, content, publishedDate, author };
	}).filter(result => result.url.length > 0);
	return parsed.length > 0 ? parsed : null;
}

function buildAnswerFromMcpResults(results: McpParsedResult[]): string {
	if (results.length === 0) return "";
	const parts: string[] = [];
	for (let i = 0; i < results.length; i++) {
		const result = results[i];
		const snippet = result.content.replace(/\s+/g, " ").trim().slice(0, 500);
		if (!snippet) continue;
		const sourceTitle = result.title || fallbackSourceLabel(result.url, i);
		parts.push(`${snippet}\nSource: ${sourceTitle} (${result.url})${formatResultMetadata(result)}`);
	}
	return parts.join("\n\n");
}

function mapMcpInlineContent(results: McpParsedResult[]): ExtractedContent[] {
	return results.flatMap((result, i) => result.content.length > 0
		? [{ url: result.url, title: result.title || fallbackSourceLabel(result.url, i), content: result.content, error: null }]
		: []);
}

function buildMcpQuery(query: string, options: ExaSearchOptions): string {
	const parts = [query];
	if (options.domainFilter?.length) {
		for (const d of options.domainFilter) {
			parts.push(d.startsWith("-") ? `-site:${d.slice(1)}` : `site:${d}`);
		}
	}
	if (options.recencyFilter) {
		const now = new Date();
		switch (options.recencyFilter) {
			case "day": parts.push("past 24 hours"); break;
			case "week": parts.push("past week"); break;
			case "month": parts.push(`${now.toLocaleString("en", { month: "long" })} ${now.getFullYear()}`); break;
			case "year": parts.push(String(now.getFullYear())); break;
		}
	}
	if (options.category) parts.push(options.category);
	return parts.join(" ");
}

function isAbortMessage(message: string): boolean {
	return message.toLowerCase().includes("abort");
}

function parseJsonMcpResults(text: string): ExaSearchResponse["results"] | null {
	try {
		const results = (JSON.parse(text) as ExaSearchResponse).results;
		return Array.isArray(results) ? results : null;
	} catch {
		return null;
	}
}

/**
 * Normalizes one Exa MCP search tool's payload. `web_search_advanced_exa`
 * returns the raw Exa search JSON; `web_search_exa` returns a formatted text block.
 */
function toMcpSearchResponse(text: string, options: ExaSearchOptions): SearchResponse {
	const jsonResults = parseJsonMcpResults(text);
	if (jsonResults) {
		return toSearchResponse(
			buildAnswerFromSearchResults(jsonResults),
			mapResults(jsonResults),
			options.includeContent ? mapInlineContent(jsonResults) : null,
		);
	}

	const textResults = parseMcpResults(text);
	if (!textResults) {
		throw new Error(`Exa MCP returned no parseable results: ${text.trim().slice(0, 200)}`);
	}

	return toSearchResponse(
		buildAnswerFromMcpResults(textResults),
		mapResults(textResults),
		options.includeContent ? mapMcpInlineContent(textResults) : null,
	);
}

/** Filtered searches need the advanced tool, which not every deployment exposes. */
async function searchWithFilteredExaMcp(
	query: string,
	options: ExaSearchOptions,
	basicArgs: Record<string, unknown>,
): Promise<SearchResponse> {
	let text: string;
	try {
		text = await callExaMcp(EXA_MCP_ADVANCED_TOOL, {
			...exaSearchArgs(query, options),
			enableHighlights: true,
			textMaxCharacters: options.includeContent ? 50000 : 3000,
		}, options.signal);
	} catch (err) {
		if (isAbortMessage(err instanceof Error ? err.message : String(err))) throw err;
		// The basic tool ignores every argument except query/numResults, so the
		// filters degrade into the query text.
		return toMcpSearchResponse(await callExaMcp(EXA_MCP_BASIC_TOOL, basicArgs, options.signal), options);
	}
	// An unreadable advanced reply is not retried on the basic tool, which would drop the filters.
	return toMcpSearchResponse(text, options);
}

async function searchWithExaMcp(query: string, options: ExaSearchOptions = {}): Promise<SearchResponse> {
	const activityId = activityMonitor.logStart({ type: "api", query });
	const basicArgs = { query: buildMcpQuery(query, options), numResults: options.numResults ?? 5 };
	const filtered = !!options.includeContent || !!options.recencyFilter || !!options.domainFilter?.length || !!options.category || options.searchType !== undefined || !!options.publishedAfter || !!options.publishedBefore;

	try {
		const response = filtered
			? await searchWithFilteredExaMcp(query, options, basicArgs)
			: toMcpSearchResponse(await callExaMcp(EXA_MCP_BASIC_TOOL, basicArgs, options.signal), options);
		activityMonitor.logComplete(activityId, 200);
		return response;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (isAbortMessage(message)) {
			activityMonitor.logComplete(activityId, 0);
		} else {
			activityMonitor.logError(activityId, message);
		}
		throw err;
	}
}

export function isExaAvailable(): boolean {
	return true;
}

export function hasExaApiKey(): boolean {
	return hasCredentialSource({
		provider: "Exa",
		configuredValue: loadConfig().exaApiKey,
		environmentValue: process.env.EXA_API_KEY,
	});
}

export async function searchWithExa(query: string, options: ExaSearchOptions = {}): Promise<SearchResponse> {
	assertPublishedWindow(options);
	const apiKey = await getApiKey(options.signal);
	if (!apiKey) {
		return searchWithExaMcp(query, options);
	}
	if (options.objective !== undefined && [...options.objective].length > MAX_EXA_OBJECTIVE_LENGTH) {
		throw new Error(`Exa objective must be ${MAX_EXA_OBJECTIVE_LENGTH} characters or fewer`);
	}

	const apiBaseUrl = getApiBaseUrl();
	const activityId = activityMonitor.logStart({ type: "api", query });

	try {
		const response = await fetchWithCredentialRedirects(`${apiBaseUrl}/search`, {
			method: "POST",
			headers: exaApiHeaders(apiKey),
			body: JSON.stringify({
				...exaSearchArgs(query, options),
				...(options.objective !== undefined ? { objective: options.objective } : {}),
				contents: options.includeContent
					? { text: true, highlights: true }
					: { highlights: true },
			}),
			signal: requestSignal(options.signal),
		}, ["x-api-key"]);

		if (!response.ok) {
			const errorText = redactCredential(await response.text(), apiKey);
			throw new Error(`Exa API error ${response.status}: ${errorText.slice(0, 300)}`);
		}

		const data = await response.json() as ExaSearchResponse;
		activityMonitor.logComplete(activityId, response.status);

		return toSearchResponse(
			buildAnswerFromSearchResults(data.results),
			mapResults(data.results),
			options.includeContent ? mapInlineContent(data.results) : null,
		);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		const redactedMessage = redactCredential(message, apiKey);
		if (isAbortMessage(redactedMessage)) {
			activityMonitor.logComplete(activityId, 0);
		} else {
			activityMonitor.logError(activityId, redactedMessage);
		}
		if (redactedMessage === message) throw err;
		throw new Error(redactedMessage);
	}
}

/**
 * Read one page through Exa's /contents endpoint with the configured Exa key.
 * Opt-in via `fetchRouting.providers`; returns null when Exa has no text for the page.
 */
export async function extractWithExa(
	url: string,
	signal?: AbortSignal,
	options: Pick<ExtractOptions, "timeoutMs" | "lookup"> = {},
): Promise<ExtractedContent | null> {
	const apiKey = await getApiKey(signal);
	if (!apiKey) throw new Error("Exa fetch requires exaApiKey or EXA_API_KEY");
	const activityId = activityMonitor.logStart({ type: "fetch", url });
	const timeoutMs = options.timeoutMs ?? CONTENTS_TIMEOUT_MS;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	try {
		const ssrf = loadSsrfConfig();
		await validateRemoteUrl(url, {
			allowRanges: ssrf.allowRanges,
			trustEnvProxy: ssrf.trustEnvProxy,
			domainPolicy: loadFetchContentDomainPolicy(),
			...(options.lookup ? { lookup: options.lookup } : {}),
		});
		const response = await fetchWithCredentialRedirects(`${getApiBaseUrl()}/contents`, {
			method: "POST",
			headers: exaApiHeaders(apiKey),
			body: JSON.stringify({ urls: [url], text: true }),
			signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
		}, ["x-api-key"]);
		if (!response.ok) {
			throw new Error(`Exa contents error ${response.status}: ${redactCredential(await response.text(), apiKey).slice(0, 300)}`);
		}
		const data: unknown = await response.json();
		if (!isRecord(data) || !Array.isArray(data.results)) {
			throw new Error("Exa contents returned an unexpected response shape");
		}
		const failed = Array.isArray(data.statuses)
			? data.statuses.find((status): status is Record<string, unknown> => isRecord(status) && status.status === "error")
			: undefined;
		if (failed) {
			const detail = isRecord(failed.error) ? failed.error : {};
			const tag = typeof detail.tag === "string" ? detail.tag : "unknown error";
			const httpStatus = typeof detail.httpStatusCode === "number" ? ` (HTTP ${detail.httpStatusCode})` : "";
			throw new Error(`Exa could not read ${url}: ${tag}${httpStatus}`);
		}
		const page: unknown = data.results[0];
		const content = isRecord(page) && typeof page.text === "string" ? page.text.trim() : "";
		activityMonitor.logComplete(activityId, response.status);
		if (!content) return null;
		return {
			url,
			title: isRecord(page) && typeof page.title === "string" ? page.title.trim() : "",
			content,
			error: null,
		};
	} catch (err) {
		if (signal?.aborted) {
			activityMonitor.logComplete(activityId, 0);
			throw new Error("Aborted");
		}
		const message = timeoutSignal.aborted || (err instanceof Error && err.name === "TimeoutError")
			? `Exa contents request timed out after ${Math.round(timeoutMs / 1000)}s`
			: redactCredential(err instanceof Error ? err.message : String(err), apiKey);
		activityMonitor.logError(activityId, message);
		throw new Error(message);
	}
}
