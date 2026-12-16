import { activityMonitor, type ActivityEntry } from "./activity.ts";
import { redactCredential, resolveCredential } from "./credential-source.ts";
import { fetchWithCredentialRedirects, isRecord, resolveApiBaseUrl } from "./utils.ts";

/** The request half of a config-defined provider: where to send it and where the API key goes. */
export interface CustomProviderRequestConfig {
	url: string;
	method: "GET" | "POST";
	apiKey?: string;
	apiKeyHeader?: string;
	apiKeyPrefix?: string;
	apiKeyQuery?: string;
	headers: Record<string, string>;
	query: Record<string, string>;
	body?: Record<string, unknown>;
}

/** Placeholder values filled into `query` values and `body` strings as `{name}`. */
export type CustomProviderPlaceholders = Record<string, string | number>;

const NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const REQUEST_KEYS = ["url", "method", "apiKey", "apiKeyHeader", "apiKeyPrefix", "apiKeyQuery", "headers", "query", "body"];

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Validates a `customSearchProviders`/`customFetchProviders` section; `reserved` holds names a custom provider may not take. */
export function parseCustomProviders<T>(
	section: string,
	value: unknown,
	reserved: readonly string[],
	configPath: string,
	parseEntry: (entry: unknown, label: string) => T,
): Map<string, T> {
	const providers = new Map<string, T>();
	if (value === undefined) return providers;
	if (!isRecord(value)) throw new Error(`${section} in ${configPath} must be an object`);
	for (const [name, entry] of Object.entries(value)) {
		const label = `${section}.${name} in ${configPath}`;
		if (!NAME_PATTERN.test(name)) throw new Error(`${label}: a provider name may contain only lowercase letters, digits, and "-"`);
		if (reserved.includes(name)) throw new Error(`${label}: "${name}" is already a built-in provider name`);
		try {
			providers.set(name, parseEntry(entry, `${section}.${name}`));
		} catch (err) {
			const message = errorMessage(err);
			throw new Error(message.includes(configPath) ? message : `${message} (in ${configPath})`);
		}
	}
	return providers;
}

/** The provider's key, or null when it takes none; a configured key that can't be found throws. */
export async function resolveCustomProviderKey(name: string, section: string, config: { apiKey?: string }, signal?: AbortSignal): Promise<string | null> {
	if (config.apiKey === undefined) return null;
	const apiKey = await resolveCredential({ provider: name, configuredValue: config.apiKey, signal });
	if (!apiKey) throw new Error(`${name} API key not found: set apiKey in ${section}.${name}`);
	return apiKey;
}

export function optionalString(entry: Record<string, unknown>, key: string, label: string): string | undefined {
	const value = entry[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !value.trim()) throw new Error(`${label}.${key} must be a non-empty string`);
	return value;
}

function stringMap(entry: Record<string, unknown>, key: string, label: string): Record<string, string> {
	const value = entry[key];
	if (value === undefined) return {};
	if (!isRecord(value)) throw new Error(`${label}.${key} must be an object of strings`);
	for (const [name, item] of Object.entries(value)) {
		if (typeof item !== "string") throw new Error(`${label}.${key}.${name} must be a string`);
	}
	return value as Record<string, string>;
}

/** Validates an entry's request fields; `resultKeys` are the other fields the caller's entry allows and parses itself. */
export function parseCustomProviderRequest(value: unknown, label: string, resultKeys: readonly string[]): CustomProviderRequestConfig {
	if (!isRecord(value)) throw new Error(`${label} must be an object`);
	const unknown = Object.keys(value).filter((key) => !REQUEST_KEYS.includes(key) && !resultKeys.includes(key));
	if (unknown.length > 0) throw new Error(`${label} has unknown field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`);
	const rawUrl = optionalString(value, "url", label);
	if (rawUrl === undefined) throw new Error(`${label}.url is required`);
	// Validated like a base URL, but sent exactly as configured: a trailing slash can be part of the endpoint.
	resolveApiBaseUrl({ configKey: `${label}.url`, configuredValue: rawUrl, defaultValue: rawUrl, environmentKey: "", environmentValue: undefined });
	const url = new URL(rawUrl.trim()).href;
	const method = value.method ?? "GET";
	if (method !== "GET" && method !== "POST") throw new Error(`${label}.method must be "GET" or "POST"`);
	const apiKey = optionalString(value, "apiKey", label);
	const apiKeyHeader = optionalString(value, "apiKeyHeader", label);
	const apiKeyPrefix = value.apiKeyPrefix === undefined ? undefined : typeof value.apiKeyPrefix === "string" ? value.apiKeyPrefix : null;
	if (apiKeyPrefix === null) throw new Error(`${label}.apiKeyPrefix must be a string`);
	const apiKeyQuery = optionalString(value, "apiKeyQuery", label);
	if (apiKey === undefined && (apiKeyHeader || apiKeyQuery || apiKeyPrefix !== undefined)) {
		throw new Error(`${label} sets where the API key goes but has no apiKey`);
	}
	if (apiKey !== undefined && (apiKeyHeader === undefined) === (apiKeyQuery === undefined)) {
		throw new Error(`${label}.apiKey needs exactly one of apiKeyHeader or apiKeyQuery`);
	}
	if (apiKeyPrefix !== undefined && apiKeyHeader === undefined) throw new Error(`${label}.apiKeyPrefix needs apiKeyHeader`);
	if (value.body !== undefined) {
		if (method !== "POST") throw new Error(`${label}.body needs method "POST"`);
		if (!isRecord(value.body)) throw new Error(`${label}.body must be a JSON object`);
	}
	return {
		url,
		method,
		...(apiKey !== undefined ? { apiKey } : {}),
		...(apiKeyHeader !== undefined ? { apiKeyHeader } : {}),
		...(apiKeyPrefix !== undefined ? { apiKeyPrefix } : {}),
		...(apiKeyQuery !== undefined ? { apiKeyQuery } : {}),
		headers: stringMap(value, "headers", label),
		query: stringMap(value, "query", label),
		...(value.body !== undefined ? { body: value.body as Record<string, unknown> } : {}),
	};
}

function fill(template: string, placeholders: CustomProviderPlaceholders): string {
	return template.replace(/\{([a-z]+)\}/g, (match, key: string) => Object.hasOwn(placeholders, key) ? String(placeholders[key]) : match);
}

// A body value that is exactly a numeric placeholder, such as "{count}", is sent as a JSON number.
function fillBody(value: unknown, placeholders: CustomProviderPlaceholders): unknown {
	if (typeof value === "string") {
		const exact = /^\{([a-z]+)\}$/.exec(value)?.[1];
		if (exact !== undefined && Object.hasOwn(placeholders, exact) && typeof placeholders[exact] === "number") return placeholders[exact];
		return fill(value, placeholders);
	}
	if (Array.isArray(value)) return value.map((item) => fillBody(item, placeholders));
	if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillBody(item, placeholders)]));
	return value;
}

/** Reads a dot path such as "results.0.content"; a number segment indexes an array. */
export function readPath(value: unknown, path: string): unknown {
	if (path === "") return value;
	let current = value;
	for (const key of path.split(".")) {
		if (Array.isArray(current) && /^\d+$/.test(key)) current = current[Number(key)];
		else if (isRecord(current)) current = current[key];
		else return undefined;
	}
	return current;
}

export interface CustomProviderRequestOptions {
	placeholders: CustomProviderPlaceholders;
	/** The resolved key, or null when the provider takes none. */
	apiKey: string | null;
	timeoutMs: number;
	activity: Pick<ActivityEntry, "type" | "query" | "url">;
	signal?: AbortSignal;
}

/** Sends the configured request and returns the parsed JSON reply, with the key redacted from any error. */
export async function sendCustomProviderRequest(name: string, config: CustomProviderRequestConfig, options: CustomProviderRequestOptions): Promise<unknown> {
	const { apiKey, placeholders, signal, timeoutMs } = options;
	const url = new URL(config.url);
	for (const [key, value] of Object.entries(config.query)) url.searchParams.set(key, fill(value, placeholders));
	if (apiKey && config.apiKeyQuery) url.searchParams.set(config.apiKeyQuery, apiKey);
	const redact = (text: string) => redactCredential(text, apiKey);
	const activityId = activityMonitor.logStart(options.activity);
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	let response: Response;
	let data: unknown;
	try {
		// Built inside the try: an invalid header value is quoted, key included, in the error, so it must be redacted.
		// Headers matches names case-insensitively, so a configured "content-type" isn't sent twice.
		const headers = new Headers({ Accept: "application/json", ...config.headers });
		if (config.body !== undefined) headers.set("Content-Type", "application/json");
		if (apiKey && config.apiKeyHeader) headers.set(config.apiKeyHeader, (config.apiKeyPrefix ?? "") + apiKey);
		response = await fetchWithCredentialRedirects(url.toString(), {
			method: config.method,
			headers,
			...(config.body !== undefined ? { body: JSON.stringify(fillBody(config.body, placeholders)) } : {}),
			signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
		}, config.apiKeyHeader ? [config.apiKeyHeader] : [], config.apiKeyQuery ? [config.apiKeyQuery] : []);
		if (!response.ok) {
			throw new Error(`${name} API error ${response.status}: ${redact(await response.text()).slice(0, 300)}`);
		}
		try {
			data = await response.json();
		} catch (err) {
			// Only a parse failure is invalid JSON; a dropped connection keeps its own classification.
			// The parser's message quotes the body, which can hold a partial key that redaction can't match.
			if (!(err instanceof SyntaxError)) throw err;
			throw new Error(`${name} API returned invalid JSON`);
		}
	} catch (err) {
		if (signal?.aborted) {
			activityMonitor.logComplete(activityId, 0);
			throw new Error("Aborted");
		}
		// A proxy can turn the provider timeout into a plain abort; name it so routing falls back.
		if (timeoutSignal.aborted || (err instanceof Error && err.name === "TimeoutError")) {
			const timedOut = new Error(`${name} request timed out after ${timeoutMs / 1000}s`);
			activityMonitor.logError(activityId, timedOut.message);
			throw timedOut;
		}
		const message = redact(errorMessage(err));
		activityMonitor.logError(activityId, message);
		if (message === errorMessage(err)) throw err;
		const redacted = new Error(message);
		if (err instanceof Error) redacted.name = err.name;
		throw redacted;
	}
	activityMonitor.logComplete(activityId, response.status);
	return data;
}
