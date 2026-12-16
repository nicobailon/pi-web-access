import { hasCredentialSource, resolveCredential } from "./credential-source.ts";
import {
	checkCustomProviderName,
	errorMessage,
	optionalString,
	parseCustomProviderRequest,
	readPath,
	sendCustomProviderRequest,
	type CustomProviderRequestConfig,
} from "./custom-provider-request.ts";
import { applyDomainFilter } from "./domain-filter-normalization.ts";
import type { SearchOptions, SearchResponse } from "./perplexity.ts";
import { formatSearchResultsAsAnswer } from "./search-answer-formatting.ts";
import { normalizeSearchResultCount } from "./search-result-count-normalization.ts";
import { isRecord } from "./utils.ts";

export interface CustomSearchProviderConfig extends CustomProviderRequestConfig {
	results: string;
	fields: { title: string; url: string; snippet?: string };
}

const RESULT_KEYS = ["results", "fields"];
const SEARCH_TIMEOUT_MS = 60_000;

function parseEntry(value: unknown, label: string): CustomSearchProviderConfig {
	const request = parseCustomProviderRequest(value, label, RESULT_KEYS);
	const entry = value as Record<string, unknown>;
	const results = entry.results ?? "";
	if (typeof results !== "string") throw new Error(`${label}.results must be a string path`);
	const fields = entry.fields;
	if (!isRecord(fields)) throw new Error(`${label}.fields must be an object with title and url`);
	const unknownFields = Object.keys(fields).filter((key) => key !== "title" && key !== "url" && key !== "snippet");
	if (unknownFields.length > 0) throw new Error(`${label}.fields has unknown field${unknownFields.length === 1 ? "" : "s"}: ${unknownFields.join(", ")}`);
	const title = optionalString(fields, "title", `${label}.fields`);
	const resultUrl = optionalString(fields, "url", `${label}.fields`);
	if (title === undefined || resultUrl === undefined) throw new Error(`${label}.fields needs title and url`);
	const snippet = optionalString(fields, "snippet", `${label}.fields`);
	return { ...request, results, fields: { title, url: resultUrl, ...(snippet !== undefined ? { snippet } : {}) } };
}

/** Validates `customSearchProviders`; `reserved` holds names a custom provider may not take. */
export function parseCustomSearchProviders(value: unknown, reserved: readonly string[], configPath: string): Map<string, CustomSearchProviderConfig> {
	const providers = new Map<string, CustomSearchProviderConfig>();
	if (value === undefined) return providers;
	if (!isRecord(value)) throw new Error(`customSearchProviders in ${configPath} must be an object`);
	for (const [name, entry] of Object.entries(value)) {
		checkCustomProviderName(name, ["auto", "all", ...reserved], `customSearchProviders.${name} in ${configPath}`);
		try {
			providers.set(name, parseEntry(entry, `customSearchProviders.${name}`));
		} catch (err) {
			const message = errorMessage(err);
			throw new Error(message.includes(configPath) ? message : `${message} (in ${configPath})`);
		}
	}
	return providers;
}

export function isCustomSearchProviderAvailable(name: string, config: CustomSearchProviderConfig): boolean {
	return config.apiKey === undefined || hasCredentialSource({ provider: name, configuredValue: config.apiKey });
}

// Recency has no generic request form, so `recencyFilter` is not applied; domain filters are applied to the returned URLs.
export async function searchWithCustomProvider(
	name: string,
	config: CustomSearchProviderConfig,
	query: string,
	options: SearchOptions = {},
): Promise<SearchResponse> {
	const apiKey = config.apiKey === undefined
		? null
		: await resolveCredential({ provider: name, configuredValue: config.apiKey, signal: options.signal });
	if (config.apiKey !== undefined && !apiKey) throw new Error(`${name} API key not found: set apiKey in customSearchProviders.${name}`);
	const numResults = normalizeSearchResultCount(options.numResults);
	// Domain filters run on the returned URLs, so ask for a few extra results.
	const count = options.domainFilter?.length ? Math.min(20, numResults + 5) : numResults;
	const data = await sendCustomProviderRequest(name, config, {
		placeholders: { query, count },
		apiKey,
		timeoutMs: SEARCH_TIMEOUT_MS,
		activity: { type: "api", query },
		signal: options.signal,
	});
	// SERP APIs often omit the results array when nothing matched.
	const entries = readPath(data, config.results) ?? [];
	if (!Array.isArray(entries)) {
		throw new Error(`${name} API returned invalid response: expected an array at ${config.results ? `"${config.results}"` : "the top level"}`);
	}
	const mapped: SearchResponse["results"] = [];
	for (const entry of entries) {
		const title = readPath(entry, config.fields.title);
		const link = readPath(entry, config.fields.url);
		if (typeof title !== "string" || !title.trim() || typeof link !== "string") continue;
		const parsed = URL.parse(link.trim());
		if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) continue;
		const snippet = config.fields.snippet === undefined ? undefined : readPath(entry, config.fields.snippet);
		mapped.push({ title: title.trim(), url: parsed.href, snippet: typeof snippet === "string" ? snippet.trim() : "" });
	}
	const results = applyDomainFilter(mapped, options.domainFilter).slice(0, numResults);
	return { answer: formatSearchResultsAsAnswer(results), results };
}
