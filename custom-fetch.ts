import { redactCredential } from "./credential-source.ts";
import {
	optionalString,
	parseCustomProviders,
	parseCustomProviderRequest,
	readPath,
	resolveCustomProviderKey,
	sendCustomProviderRequest,
	type CustomProviderRequestConfig,
} from "./custom-provider-request.ts";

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
	return parseCustomProviders("customFetchProviders", value, reserved, configPath, parseEntry);
}

/** Reads `url` through a custom reader; throws when the reply has an error value or no content, so routing moves on. */
export async function extractWithCustomProvider(
	name: string,
	config: CustomFetchProviderConfig,
	url: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<{ title: string; content: string }> {
	const apiKey = await resolveCustomProviderKey(name, "customFetchProviders", config, signal);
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
