import { redactCredential, resolveCredential } from "./credential-source.ts";
import {
	checkCustomProviderName,
	errorMessage,
	optionalString,
	parseCustomProviderRequest,
	readPath,
	sendCustomProviderRequest,
	type CustomProviderRequestConfig,
} from "./custom-provider-request.ts";
import { isRecord } from "./utils.ts";

export interface CustomFetchProviderConfig extends CustomProviderRequestConfig {
	content: string;
	title?: string;
	error?: string;
}

const RESULT_KEYS = ["content", "title", "error"];

function parseEntry(value: unknown, label: string): CustomFetchProviderConfig {
	const request = parseCustomProviderRequest(value, label, RESULT_KEYS);
	const entry = value as Record<string, unknown>;
	const content = optionalString(entry, "content", label);
	if (content === undefined) throw new Error(`${label}.content is required`);
	const title = optionalString(entry, "title", label);
	const error = optionalString(entry, "error", label);
	return { ...request, content, ...(title !== undefined ? { title } : {}), ...(error !== undefined ? { error } : {}) };
}

/** Validates `customFetchProviders`; `reserved` holds names a custom reader may not take. */
export function parseCustomFetchProviders(value: unknown, reserved: readonly string[], configPath: string): Map<string, CustomFetchProviderConfig> {
	const providers = new Map<string, CustomFetchProviderConfig>();
	if (value === undefined) return providers;
	if (!isRecord(value)) throw new Error(`customFetchProviders in ${configPath} must be an object`);
	for (const [name, entry] of Object.entries(value)) {
		checkCustomProviderName(name, reserved, `customFetchProviders.${name} in ${configPath}`);
		try {
			providers.set(name, parseEntry(entry, `customFetchProviders.${name}`));
		} catch (err) {
			const message = errorMessage(err);
			throw new Error(message.includes(configPath) ? message : `${message} (in ${configPath})`);
		}
	}
	return providers;
}

/** Reads `url` through a custom reader; throws when the reply has an error value or no content, so routing moves on. */
export async function extractWithCustomProvider(
	name: string,
	config: CustomFetchProviderConfig,
	url: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<{ title: string; content: string }> {
	const apiKey = config.apiKey === undefined
		? null
		: await resolveCredential({ provider: name, configuredValue: config.apiKey, signal });
	if (config.apiKey !== undefined && !apiKey) throw new Error(`${name} API key not found: set apiKey in customFetchProviders.${name}`);
	const data = await sendCustomProviderRequest(name, config, {
		placeholders: { url },
		apiKey,
		timeoutMs,
		activity: { type: "fetch", url },
		signal,
	});
	const error = config.error === undefined ? undefined : readPath(data, config.error);
	if (error !== undefined && error !== null && error !== false && error !== "") {
		const text = typeof error === "string" ? error : JSON.stringify(error);
		throw new Error(`${name} returned an error: ${redactCredential(text, apiKey).slice(0, 300)}`);
	}
	const content = readPath(data, config.content);
	if (typeof content !== "string" || !content.trim()) throw new Error(`${name} returned no content at "${config.content}"`);
	const title = config.title === undefined ? undefined : readPath(data, config.title);
	return { title: typeof title === "string" ? title.trim() : "", content: content.trim() };
}
