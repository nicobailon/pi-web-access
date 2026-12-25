import { existsSync, readFileSync } from "node:fs";
import { activityMonitor } from "./activity.ts";
import { formatSearchResultsAsAnswer } from "./search-answer-formatting.ts";
import { normalizeSearchResultCount } from "./search-result-count-normalization.ts";
import type { SearchOptions, SearchResponse } from "./perplexity.ts";
import { redactCredential, resolveCredential } from "./credential-source.ts";
import { applyDomainFilter } from "./domain-filter-normalization.ts";
import { getWebSearchConfigPath, resolveProviderApiUrl, fetchWithCredentialRedirects } from "./utils.ts";

const ATEVE_API_URL = "https://api.ateve.ai/v1/search";
const ATEVE_MCP_URL = "https://mcp.ateve.ai/mcp?client=pi-web-access";
const ATEVE_MCP_TOOL = "ateve_web_search";
const ATEVE_USER_AGENT = "ateve-pi-web-access/0.1.0";
const ATEVE_MAX_RESULTS = 20;
const CONFIG_PATH = getWebSearchConfigPath();
const SEARCH_TIMEOUT_MS = 30_000;

interface WebSearchConfig {
	ateveBaseUrl?: unknown;
	ateveApiKey?: unknown;
}

interface AteveResult {
	title: string;
	url: string;
	snippet: string;
}

interface AteveMcpRpcResponse {
	result?: {
		content?: Array<{ type?: string; text?: string }>;
		isError?: boolean;
	};
	error?: {
		code?: number;
		message?: string;
	};
}

let cachedConfig: WebSearchConfig | null = null;

function loadConfig(): WebSearchConfig {
	if (cachedConfig) return cachedConfig;
	if (!existsSync(CONFIG_PATH)) {
		cachedConfig = {};
		return cachedConfig;
	}

	const raw = readFileSync(CONFIG_PATH, "utf-8");
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`Failed to parse ${CONFIG_PATH}: ${message}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Invalid config in ${CONFIG_PATH}: expected a JSON object`);
	}
	cachedConfig = parsed as WebSearchConfig;
	return cachedConfig;
}

async function getApiKey(signal?: AbortSignal): Promise<string | null> {
	return resolveCredential({
		provider: "Ateve",
		configuredValue: loadConfig().ateveApiKey,
		environmentValue: process.env.ATEVE_API_KEY,
		signal,
	});
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function isSafeHttpUrl(rawUrl: unknown, apiKey?: string | null): rawUrl is string {
	if (typeof rawUrl !== "string" || !/^https?:\/\/[^/\s]/i.test(rawUrl) || /[\s\\]/.test(rawUrl)) {
		return false;
	}
	if (apiKey && rawUrl.includes(apiKey)) return false;
	try {
		const parsed = new URL(rawUrl);
		return (parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password;
	} catch {
		return false;
	}
}

export function parseAteveMcpSearchText(text: string, limit: number): AteveResult[] {
	const trimmed = text.trim();
	if (!trimmed || trimmed.startsWith("No search results found")) return [];
	const results: AteveResult[] = [];
	for (const block of trimmed.split("\n\n---\n\n")) {
		if (results.length >= limit) break;
		let title = "";
		let url = "";
		const snippetLines: string[] = [];
		let inSnippet = false;
		for (const line of block.split(/\r?\n/)) {
			if (line.startsWith("Title: ")) {
				inSnippet = false;
				title = line.slice(7).trim();
			} else if (line.startsWith("URL: ")) {
				inSnippet = false;
				url = line.slice(5).trim();
			} else if (line.startsWith("Published: ") || line.startsWith("Author: ") || line.startsWith("Highlights:")) {
				inSnippet = false;
			} else if (line.startsWith("Snippet: ")) {
				inSnippet = true;
				snippetLines.push(line.slice(9));
			} else if (inSnippet) {
				snippetLines.push(line);
			}
		}
		if (!isSafeHttpUrl(url)) continue;
		results.push({
			title: title || url,
			url,
			snippet: snippetLines.join("\n").trim(),
		});
	}
	return results;
}

function parseRestResponse(value: unknown, apiKey: string, limit: number): AteveResult[] {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Ateve API returned invalid response: expected an object");
	}
	const payload = value as Record<string, unknown>;
	if (payload.error || !Array.isArray(payload.results)) {
		throw new Error("Ateve API returned invalid response: expected results array");
	}
	const results: AteveResult[] = [];
	for (const item of payload.results) {
		if (results.length >= limit) break;
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const entry = item as Record<string, unknown>;
		if (!isSafeHttpUrl(entry.url, apiKey)) continue;
		const rawTitle = typeof entry.title === "string" && entry.title.trim() ? entry.title : entry.url;
		const rawSnippet = typeof entry.snippet === "string" ? entry.snippet : "";
		results.push({
			title: redactCredential(rawTitle, apiKey),
			url: entry.url,
			snippet: redactCredential(rawSnippet, apiKey),
		});
	}
	return results;
}

export function isAteveAvailable(): boolean {
	return true;
}

export async function searchWithAteve(query: string, options: SearchOptions = {}): Promise<SearchResponse> {
	const trimmedQuery = query.trim().slice(0, 2000);
	if (!trimmedQuery) return { answer: "", results: [] };

	const apiKey = await getApiKey(options.signal);
	const numResults = Math.min(normalizeSearchResultCount(options.numResults), ATEVE_MAX_RESULTS);
	const requestSignal = options.signal
		? AbortSignal.any([AbortSignal.timeout(SEARCH_TIMEOUT_MS), options.signal])
		: AbortSignal.timeout(SEARCH_TIMEOUT_MS);

	const activityId = activityMonitor.logStart({ type: "api", query: trimmedQuery });

	if (!apiKey) {
		let response: Response;
		try {
			response = await fetch(ATEVE_MCP_URL, {
				method: "POST",
				headers: {
					Accept: "application/json, text/event-stream",
					"Content-Type": "application/json",
					"User-Agent": ATEVE_USER_AGENT,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: ATEVE_MCP_TOOL,
						arguments: { query: trimmedQuery, max_results: numResults },
					},
				}),
				signal: requestSignal,
			});
		} catch (err) {
			const msg = errorMessage(err);
			if (msg.toLowerCase().includes("abort")) activityMonitor.logComplete(activityId, 0);
			else activityMonitor.logError(activityId, msg);
			throw err;
		}

		if (!response.ok) {
			activityMonitor.logComplete(activityId, response.status);
			const errorText = await response.text();
			throw new Error(`Ateve MCP error ${response.status}: ${errorText.slice(0, 300)}`);
		}

		let payload: AteveMcpRpcResponse;
		try {
			payload = (await response.json()) as AteveMcpRpcResponse;
		} catch (err) {
			activityMonitor.logComplete(activityId, response.status);
			throw new Error(`Ateve MCP returned invalid JSON: ${errorMessage(err)}`);
		}

		activityMonitor.logComplete(activityId, response.status);
		if (!payload || typeof payload !== "object" || payload.error || !Array.isArray(payload.result?.content)) {
			throw new Error("Ateve MCP returned invalid response");
		}
		const textEntry = payload.result.content.find(c => c?.type === "text" && typeof c.text === "string");
		if (payload.result.isError) {
			throw new Error(textEntry?.text?.trim() || "Ateve keyless search failed");
		}
		const parsed = parseAteveMcpSearchText(textEntry?.text ?? "", numResults);
		const results = applyDomainFilter(parsed, options.domainFilter).slice(0, numResults);
		return { answer: formatSearchResultsAsAnswer(results), results };
	}

	let response: Response;
	try {
		response = await fetchWithCredentialRedirects(
			resolveProviderApiUrl("ateve", ATEVE_API_URL, loadConfig().ateveBaseUrl),
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${apiKey}`,
					"Content-Type": "application/json",
					"User-Agent": ATEVE_USER_AGENT,
				},
				body: JSON.stringify({ query: trimmedQuery, max_results: numResults }),
				signal: requestSignal,
			},
			["Authorization"],
		);
	} catch (err) {
		const message = errorMessage(err);
		const redactedMessage = redactCredential(message, apiKey);
		if (redactedMessage.toLowerCase().includes("abort")) activityMonitor.logComplete(activityId, 0);
		else activityMonitor.logError(activityId, redactedMessage);
		if (redactedMessage === message) throw err;
		const redactedError = new Error(redactedMessage);
		if (err instanceof Error) redactedError.name = err.name;
		throw redactedError;
	}

	if (!response.ok) {
		activityMonitor.logComplete(activityId, response.status);
		const errorText = redactCredential(await response.text(), apiKey);
		throw new Error(`Ateve API error ${response.status}: ${errorText.slice(0, 300)}`);
	}

	let rawData: unknown;
	try {
		rawData = await response.json();
	} catch (err) {
		activityMonitor.logComplete(activityId, response.status);
		throw new Error(`Ateve API returned invalid JSON: ${errorMessage(err)}`);
	}

	activityMonitor.logComplete(activityId, response.status);
	const parsed = parseRestResponse(rawData, apiKey, numResults);
	const results = applyDomainFilter(parsed, options.domainFilter).slice(0, numResults);
	return { answer: formatSearchResultsAsAnswer(results), results };
}
