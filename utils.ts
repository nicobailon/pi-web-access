import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { RecencyFilter } from "./source-check.ts";

let cachedWebSearchConfigDir: string | undefined;

export function getWebSearchConfigDir(): string {
	if (cachedWebSearchConfigDir) return cachedWebSearchConfigDir;

	const explicitDir = process.env.PI_CODING_AGENT_DIR;
	if (explicitDir) return cachedWebSearchConfigDir = explicitDir;

	const xdgConfigHome = process.env.XDG_CONFIG_HOME;
	if (xdgConfigHome) {
		const xdgDir = join(xdgConfigHome, "pi");
		if (existsSync(join(xdgDir, "web-search.json"))) return cachedWebSearchConfigDir = xdgDir;

		const legacyDir = join(homedir(), ".pi");
		if (existsSync(join(legacyDir, "web-search.json"))) return cachedWebSearchConfigDir = legacyDir;
		return cachedWebSearchConfigDir = xdgDir;
	}
	const agentDir = join(homedir(), ".pi", "agent");
	if (existsSync(join(agentDir, "web-search.json"))) return cachedWebSearchConfigDir = agentDir;

	const legacyDir = join(homedir(), ".pi");
	if (existsSync(join(legacyDir, "web-search.json"))) return cachedWebSearchConfigDir = legacyDir;

	return cachedWebSearchConfigDir = agentDir;
}

export function getWebSearchConfigPath(): string {
	return join(getWebSearchConfigDir(), "web-search.json");
}

interface ApiBaseUrlOptions {
	configKey: string;
	configuredValue: unknown;
	defaultValue: string;
	environmentKey: string;
	environmentValue: string | undefined;
}

export function isLoopbackHostname(hostnameValue: string): boolean {
	const normalized = hostnameValue.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
	return normalized === "localhost"
		|| normalized === "::1"
		|| (isIP(normalized) === 4 && normalized.split(".", 1)[0] === "127");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function allowsHttpBaseUrls(): boolean {
	const environmentValue = process.env.PI_WEB_ACCESS_ALLOW_HTTP_BASE_URLS;
	if (environmentValue !== undefined) {
		const value = environmentValue.trim().toLowerCase();
		if (value === "true" || value === "1") return true;
		if (value === "false" || value === "0") return false;
		throw new Error("Invalid configuration: PI_WEB_ACCESS_ALLOW_HTTP_BASE_URLS must be true, false, 1, or 0");
	}
	const path = getWebSearchConfigPath();
	if (!existsSync(path)) return false;
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, "utf-8"));
	} catch (err) {
		throw new Error(`Failed to parse ${path}: ${err instanceof Error ? err.message : String(err)}`);
	}
	const value = isRecord(raw) ? raw.allowHttpBaseUrls : undefined;
	if (value !== undefined && typeof value !== "boolean") throw new Error(`allowHttpBaseUrls in ${path} must be a boolean`);
	return value === true;
}

export function resolveApiBaseUrl(options: ApiBaseUrlOptions): string {
	const fromEnvironment = options.environmentValue !== undefined;
	const value = fromEnvironment ? options.environmentValue : options.configuredValue;
	if (value === undefined) return options.defaultValue;

	const source = fromEnvironment
		? options.environmentKey
		: `${options.configKey} in ${getWebSearchConfigPath()}`;
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`${source} must be an absolute HTTP(S) URL`);
	}

	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		throw new Error(`${source} must be an absolute HTTP(S) URL`);
	}
	if (url.protocol !== "https:" && (url.protocol !== "http:" || (!isLoopbackHostname(url.hostname) && !allowsHttpBaseUrls()))) {
		throw new Error(`${source} must be an absolute HTTPS URL`);
	}
	if (url.username || url.password) {
		throw new Error(`${source} must not include credentials`);
	}
	if (url.search || url.hash) {
		throw new Error(`${source} must not include query parameters or fragments`);
	}

	url.search = "";
	url.hash = "";
	url.pathname = url.pathname.replace(/\/+$/, "");
	return url.toString().replace(/\/+$/, "");
}

// Other tools commonly set the bare OLLAMA_BASE_URL (a local Ollama server) and DEEPSEEK_BASE_URL
// (an OpenAI-compatible root ending in /v1), and the Tabstack SDKs read TABSTACK_BASE_URL as a /v1 root,
// so these providers read PI_-prefixed names instead.
const PI_PREFIXED_ENVIRONMENT_STEMS = new Set(["ollama", "deepseek", "tabstack"]);

/** Resolve a provider's API root without dropping its endpoint path or a gateway prefix. */
export function resolveProviderApiUrl(configStem: string, defaultUrl: string, configuredValue: unknown): string {
	const official = new URL(defaultUrl);
	const environmentKey = (PI_PREFIXED_ENVIRONMENT_STEMS.has(configStem) ? "PI_" : "")
		+ configStem.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase() + "_BASE_URL";
	const baseUrl = resolveApiBaseUrl({
		configKey: configStem + "BaseUrl",
		configuredValue,
		defaultValue: official.origin,
		environmentKey,
		environmentValue: process.env[environmentKey],
	});
	return baseUrl + official.pathname + official.search;
}

const API_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const API_REQUEST_BODY_HEADERS = ["Content-Encoding", "Content-Language", "Content-Location", "Content-Type"];
const MAX_API_REDIRECTS = 5;

export async function fetchWithCredentialRedirects(
	url: string,
	init: RequestInit,
	credentialHeaders: readonly string[],
	credentialQueryParams: readonly string[] = [],
): Promise<Response> {
	let current = new URL(url);
	const source = new URL(url);
	for (const name of credentialQueryParams) source.searchParams.delete(name);
	let requestInit = init;

	for (let redirects = 0; ; redirects++) {
		const response = await fetch(current, { ...requestInit, redirect: "manual" });
		if (!API_REDIRECT_STATUSES.has(response.status)) return response;

		const location = response.headers.get("location");
		if (!location) return response;
		if (redirects === MAX_API_REDIRECTS) {
			throw new Error(`Too many API redirects from ${source}`);
		}

		const next = new URL(location, current);
		if (next.protocol !== "http:" && next.protocol !== "https:") {
			throw new Error(`API redirect from ${current.origin} must use HTTP(S)`);
		}
		const method = requestInit.method?.toUpperCase() ?? "GET";
		if (
			((response.status === 301 || response.status === 302) && method === "POST")
			|| (response.status === 303 && method !== "GET" && method !== "HEAD")
		) {
			const headers = new Headers(requestInit.headers);
			for (const name of API_REQUEST_BODY_HEADERS) headers.delete(name);
			const { body: _body, ...withoutBody } = requestInit;
			requestInit = { ...withoutBody, method: "GET", headers };
		}
		if (next.origin !== current.origin) {
			for (const name of credentialQueryParams) next.searchParams.delete(name);
			const headers = new Headers(requestInit.headers);
			for (const name of credentialHeaders) headers.delete(name);
			requestInit = { ...requestInit, headers };
		}
		current = next;
	}
}

export interface CuratorNetworkConfig {
	/** Whether remote access was opted into via curatorRemote. */
	enabled: boolean;
	host: string;
	bind: string;
}

const LOCAL_CURATOR_NETWORK_DEFAULTS: CuratorNetworkConfig = { enabled: false, host: "localhost", bind: "127.0.0.1" };

function trimmedString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Resolves the curator server bind address and URL host from `curatorRemote`. */
export function resolveCuratorNetworkConfig(): CuratorNetworkConfig {
	const configPath = getWebSearchConfigPath();
	if (!existsSync(configPath)) return LOCAL_CURATOR_NETWORK_DEFAULTS;

	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(configPath, "utf-8"));
	} catch {
		return LOCAL_CURATOR_NETWORK_DEFAULTS;
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return LOCAL_CURATOR_NETWORK_DEFAULTS;

	const curatorRemote = (raw as Record<string, unknown>).curatorRemote;
	if (curatorRemote === true) return { enabled: true, host: hostname(), bind: "0.0.0.0" };

	if (curatorRemote && typeof curatorRemote === "object" && !Array.isArray(curatorRemote)) {
		const obj = curatorRemote as Record<string, unknown>;
		return {
			enabled: true,
			host: trimmedString(obj.host) ?? hostname(),
			bind: trimmedString(obj.bind) ?? "0.0.0.0",
		};
	}

	return LOCAL_CURATOR_NETWORK_DEFAULTS;
}

export function formatSeconds(s: number): string {
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const sec = s % 60;
	if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
	return `${m}:${String(sec).padStart(2, "0")}`;
}

export function readExecError(err: unknown): { code?: string; stderr: string; message: string } {
	if (!err || typeof err !== "object") {
		return { stderr: "", message: String(err) };
	}
	const code = (err as { code?: string }).code;
	const message = (err as { message?: string }).message ?? "";
	const stderrRaw = (err as { stderr?: Buffer | string }).stderr;
	const stderr = Buffer.isBuffer(stderrRaw)
		? stderrRaw.toString("utf-8")
		: typeof stderrRaw === "string"
			? stderrRaw
			: "";
	return { code, stderr, message };
}

export function isTimeoutError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	if ((err as { killed?: boolean }).killed) return true;
	const name = (err as { name?: string }).name;
	const code = (err as { code?: string }).code;
	const message = (err as { message?: string }).message ?? "";
	return name === "AbortError" || code === "ETIMEDOUT" || message.toLowerCase().includes("timed out");
}

export function trimErrorText(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 200);
}

// The single source of the 1/7/30/365 policy: how far back each recencyFilter step reaches.
// Providers format the cutoff their own way (full ISO timestamp, date-only, query clause, or day
// count), so only the offset is shared.
const RECENCY_OFFSET_DAYS: Record<RecencyFilter, number> = { day: 1, week: 7, month: 30, year: 365 };

/** Days behind `now` that a recencyFilter step reaches back. */
export function recencyOffsetDays(filter: RecencyFilter): number {
	return RECENCY_OFFSET_DAYS[filter];
}

/** The instant a recencyFilter step starts from, relative to the current time. */
export function recencyCutoff(filter: RecencyFilter): Date {
	return new Date(Date.now() - RECENCY_OFFSET_DAYS[filter] * 86_400_000);
}

// For sites that bot-check anything that doesn't look like a browser (Gemini Web, DuckDuckGo's
// HTML search answers a self-identifying or empty User-Agent with its bot check on the first request).
export const BROWSER_USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

// Fit frames in 2000×2000 like Pi's tool-result images, so answer mode, which sends frames to another
// model without that resize, never uploads full 4K frames. Smaller frames are not enlarged.
export const FRAME_SCALE_FILTER = "scale=w='min(2000,iw)':h='min(2000,ih)':force_original_aspect_ratio=decrease";

export function mapFfmpegError(err: unknown): string {
	const { code, stderr, message } = readExecError(err);
	if (code === "ENOENT") return "ffmpeg is not installed. Install with: brew install ffmpeg";
	if (isTimeoutError(err)) return "ffmpeg timed out extracting frame";
	if (stderr.includes("403")) return "Stream URL returned 403 — may have expired, try again";
	const snippet = trimErrorText(stderr || message);
	return snippet ? `ffmpeg failed: ${snippet}` : "ffmpeg failed";
}

// Pi can load this module several times in one process (extension reloads use fresh module
// instances), while the fetch wrapper below is process-global. Every instance must therefore write
// the proxy context into the one store the installed wrapper reads.
const sharedProxyState = globalThis as { [key: symbol]: AsyncLocalStorage<string | null> | undefined };
const proxyStorage = sharedProxyState[Symbol.for("pi-web-access.proxyStorage")] ??= new AsyncLocalStorage<string | null>();

export function normalizeProxyUrl(value: unknown, source: string): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string") throw new Error(`${source} must be an http(s) or socks proxy URL string`);
	const trimmed = value.trim();
	if (!trimmed) return null;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new Error(`${source} must be a valid proxy URL: ${JSON.stringify(trimmed)}`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:" &&
		parsed.protocol !== "socks4:" && parsed.protocol !== "socks4a:" &&
		parsed.protocol !== "socks5:" && parsed.protocol !== "socks5h:") {
		throw new Error(`${source} must use the http://, https://, or socks scheme: ${trimmed}`);
	}
	if (!parsed.hostname) throw new Error(`${source} must include a proxy host: ${trimmed}`);
	parsed.hash = "";
	parsed.search = "";
	const serialized = parsed.toString();
	// WHATWG URL drops default ports, but curl defaults proxy URLs to 1080.
	// Keep HTTP(S) defaults explicit, including credentials and IPv6 hosts.
	if (!parsed.port && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
		const authorityEnd = serialized.indexOf("/", parsed.protocol.length + 2);
		const port = parsed.protocol === "https:" ? 443 : 80;
		return `${serialized.slice(0, authorityEnd)}:${port}${serialized.slice(authorityEnd)}`;
	}
	return serialized;
}

function redactProxyUrl(value: string): string {
	const parsed = new URL(value);
	if (parsed.username) parsed.username = "redacted";
	if (parsed.password) parsed.password = "redacted";
	return parsed.toString();
}

export function parseCurlCommand(curl: unknown, label: string): string[] | null {
	if (curl === undefined || curl === null) return null;
	const command: unknown[] | null = typeof curl === "string" ? [curl] : Array.isArray(curl) ? curl : null;
	if (!command || command.length === 0 || command.some((part) => typeof part !== "string" || part.trim().length === 0 || part.includes("\0"))) {
		throw new Error(`${label} must be a command name or path, or a non-empty array of a command and its arguments`);
	}
	return command.map((part) => (part as string).trim());
}

function readProxyConfig() {
	let config: { proxy?: unknown; lockProxy?: unknown; proxyCurl?: unknown } = {};
	const path = getWebSearchConfigPath();
	if (existsSync(path)) {
		let raw: unknown;
		try {
			raw = JSON.parse(readFileSync(path, "utf-8"));
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			throw new Error(`Failed to load proxy config from ${path}: ${message}`);
		}
		if (raw && typeof raw === "object" && !Array.isArray(raw)) config = raw as typeof config;
	}
	return config;
}

function loadProxyConfig(): { proxy: string | null; locked: boolean } {
	const path = getWebSearchConfigPath();
	const config = readProxyConfig();
	if (config.lockProxy !== undefined && typeof config.lockProxy !== "boolean") throw new Error(`lockProxy in ${path} must be true or false`);
	const locked = config.lockProxy === true;
	const proxy = config.proxy === undefined ? null : normalizeProxyUrl(config.proxy, `proxy in ${path}`);
	if (locked && proxy === null) throw new Error(`lockProxy is set in ${path} but no proxy is configured there; set proxy or remove lockProxy`);
	return { proxy, locked };
}

export function loadConfiguredProxy(): string | null {
	return loadProxyConfig().proxy;
}

export function runWithProxy<T>(proxy: string | undefined, fn: () => T): T {
	const { proxy: configured, locked } = loadProxyConfig();
	if (proxy === undefined) {
		if (configured === null) return fn();
		installGlobalProxyFetch();
		return proxyStorage.run(configured, fn);
	}
	const normalized = normalizeProxyUrl(proxy, "proxy");
	if (locked && normalized !== configured) {
		throw new Error(`proxy argument rejected: lockProxy is set in ${getWebSearchConfigPath()}; omit proxy to use the configured proxy`);
	}
	if (normalized !== null) installGlobalProxyFetch();
	return proxyStorage.run(normalized, fn);
}

export function getActiveProxy(): string | null {
	return proxyStorage.getStore() ?? null;
}

export function hasScopedProxyDecision(): boolean {
	return proxyStorage.getStore() !== undefined;
}

function noProxyEntryMatches(hostname: string, entry: string): boolean {
	if (!entry) return false;
	if (entry === "*") return true;
	let host = entry;
	if (host.startsWith("[")) {
		const close = host.indexOf("]");
		if (close > 0) host = host.slice(0, close + 1);
	} else {
		const colon = host.lastIndexOf(":");
		if (colon > -1 && /^\d+$/.test(host.slice(colon + 1))) host = host.slice(0, colon);
	}
	host = host.toLowerCase().replace(/^\[|\]$/g, "");
	if (!host) return false;
	return hostname === host || hostname.endsWith(host.startsWith(".") ? host : `.${host}`);
}

/** True when a URL must NOT be sent through the active proxy. */
export function isProxyBypassedUrl(url: URL): boolean {
	const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "::1") return true;
	// GCE metadata server (and any GCE_METADATA_HOST override) must be reached directly, never via proxy.
	const gceHost = process.env.GCE_METADATA_HOST?.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
	if (hostname === "metadata.google.internal" || hostname === "169.254.169.254" || (gceHost && noProxyEntryMatches(hostname, gceHost))) return true;
	const noProxy = process.env.NO_PROXY || process.env.no_proxy;
	if (noProxy && noProxy.split(",").some((entry) => noProxyEntryMatches(hostname, entry.trim()))) return true;
	return false;
}

export interface ProxiedRequestInit extends RequestInit {
	/** Caller-supplied proxy; bypasses AsyncLocalStorage for pLimit-safe contexts. */
	__proxy?: string;
}

interface ProxiedFetch {
	(input: RequestInfo | URL, init?: ProxiedRequestInit): Promise<Response>;
	__piWebAccessSharedProxyFetch?: boolean;
	/** Marker set by versions before the shared store. */
	__piWebAccessProxyFetch?: boolean;
}

/** Wraps globalThis.fetch so every http(s) call routes through curl while a proxy is active. Idempotent. */
export function installGlobalProxyFetch(): void {
	const current = globalThis.fetch as ProxiedFetch;
	// Wrappers from versions before the shared store read their own module's context, so they are
	// wrapped again rather than trusted; this wrapper passes direct calls through to them unchanged.
	if (typeof current !== "function" || current.__piWebAccessSharedProxyFetch === true) return;
	const nativeFetch = current;
	const wrapped: ProxiedFetch = (async (input: RequestInfo | URL, init?: ProxiedRequestInit) => {
		// Prefer caller-attached __proxy (survives pLimit context loss) over AsyncLocalStorage.
		// Unlike the scoped value, an attached proxy has not necessarily been normalized.
		const proxy = init?.__proxy !== undefined ? normalizeProxyUrl(init.__proxy, "proxy") : getActiveProxy();
		if (!proxy) return nativeFetch(input, init);
		let url: URL | null = null;
		try {
			url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
		} catch {
			url = null;
		}
		if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || isProxyBypassedUrl(url)) {
			return nativeFetch(input, init);
		}
		if (input instanceof Request) {
			const request = new Request(input, init);
			request.signal.throwIfAborted();
			// Abort body buffering as well as the curl process.
			const body = request.body === null ? null : new Uint8Array(await new Response(
				request.body.pipeThrough(new TransformStream(), { signal: request.signal }),
			).arrayBuffer());
			init = { ...init, method: request.method, headers: request.headers, body, signal: request.signal, redirect: request.redirect };
		}
		const command = parseCurlCommand(readProxyConfig().proxyCurl, `proxyCurl in ${getWebSearchConfigPath()}`);
		return fetchViaCurl(url, init ?? {}, {
			command: command ?? ["curl"],
			proxy,
			notFound: command ? `proxyCurl command not found: ${command[0]}` : undefined,
		});
	});
	wrapped.__piWebAccessSharedProxyFetch = true;
	// On top of a pre-fix wrapper, also carry its marker so that copy stops wrapping again.
	if (current.__piWebAccessProxyFetch === true) wrapped.__piWebAccessProxyFetch = true;
	globalThis.fetch = wrapped;
}

/** A fetch for the extension's own page requests that runs the `fetchContent.curl` command instead of
 * Node's fetch. It uses a proxy the way the proxy transport does: a per-call `__proxy` wins, `""`
 * connects directly, and loopback and NO_PROXY hosts are never proxied. With no proxy decision,
 * `envProxy` names the env proxy the SSRF check trusted for the URL. Callers pass a URL. */
export function createCurlFetch(
	command: readonly string[],
	{ maxBytes, envProxy }: { maxBytes: number; envProxy: (url: URL) => string | null },
): typeof fetch {
	return async (input: RequestInfo | URL, init?: ProxiedRequestInit) => {
		const url = new URL(input instanceof Request ? input.url : input);
		let proxy: string | null;
		if (init?.__proxy !== undefined || hasScopedProxyDecision()) {
			const chosen = init?.__proxy !== undefined ? normalizeProxyUrl(init.__proxy, "proxy") : getActiveProxy();
			proxy = chosen && !isProxyBypassedUrl(url) ? chosen : null;
		} else {
			proxy = envProxy(url);
		}
		return fetchViaCurl(url, init ?? {}, {
			command,
			proxy,
			maxBytes,
			notFound: `fetchContent.curl command not found: ${command[0]}`,
		});
	};
}

// GET bodies are decoded by --compressed, so their length/encoding headers no longer match.
// HEAD has no body, and its Content-Length is usually why the caller asked.
function parseHeaderDump(dump: string, keepLengthHeaders: boolean): { status: number; statusText: string; headers: Array<[string, string]> } {
	const blocks = dump.split(/\r?\n\r?\n/).filter((block) => /^HTTP\/[\d.]+\s+\d{3}/.test(block.trim()));
	const block = (blocks.length > 0 ? blocks[blocks.length - 1] : "").trim();
	const lines = block.split(/\r?\n/);
	let status = 0;
	let statusText = "";
	const headers: Array<[string, string]> = [];
	for (const line of lines) {
		const match = /^HTTP\/[\d.]+\s+(\d{3})(?:\s+(.*))?$/.exec(line.trim());
		if (match) {
			status = Number(match[1]);
			statusText = match[2] ?? "";
			headers.length = 0;
			continue;
		}
		const separator = line.indexOf(":");
		if (separator > 0) {
			const name = line.slice(0, separator).trim();
			if (!keepLengthHeaders && (name.toLowerCase() === "content-encoding" || name.toLowerCase() === "content-length")) continue;
			headers.push([name, line.slice(separator + 1).trim()]);
		}
	}
	return { status, statusText, headers };
}

class CurlTransportError extends Error {}

interface CurlTransport {
	/** Executable and any leading arguments, e.g. ["curl"] or ["curl-impersonate", "--impersonate", "chrome146"]. */
	command: readonly string[];
	/** Proxy written to curl's -K config file (never argv), or null to connect directly. */
	proxy: string | null;
	/** Error message when the executable is missing; defaults to the proxy transport's message. */
	notFound?: string;
	/** Largest body to download; curl stops a bigger one instead of saving all of it. */
	maxBytes?: number;
}

async function fetchViaCurl(url: URL, init: RequestInit, transport: CurlTransport): Promise<Response> {
	let current = url;
	let currentInit = init;
	for (let redirects = 0; ; redirects++) {
		const response = await fetchViaCurlOnce(current, currentInit, transport);
		const location = response.headers.get("location");
		if (!location || ![301, 302, 303, 307, 308].includes(response.status)) {
			if (redirects > 0) Object.defineProperty(response, "redirected", { value: true, configurable: true });
			return response;
		}
		if (currentInit.redirect === "manual") return response;
		if (currentInit.redirect === "error") throw new TypeError(`Proxy fetch redirect blocked from ${current.toString()}`);
		if (redirects === 20) throw new Error(`Too many proxy redirects from ${url.toString()}`);

		const next = new URL(location, current);
		if (next.protocol !== "http:" && next.protocol !== "https:") throw new Error(`Proxy redirect from ${current.origin} must use HTTP(S)`);

		let headers = new Headers(currentInit.headers);
		let nextInit: RequestInit;
		const method = currentInit.method?.toUpperCase() ?? "GET";
		if (((response.status === 301 || response.status === 302) && method === "POST") || (response.status === 303 && method !== "GET" && method !== "HEAD")) {
			for (const name of ["Content-Encoding", "Content-Language", "Content-Location", "Content-Type"]) headers.delete(name);
			const { body: _body, ...withoutBody } = currentInit;
			nextInit = { ...withoutBody, method: "GET", headers };
		} else {
			nextInit = { ...currentInit, headers };
		}

		if (next.origin !== current.origin) {
			headers = new Headers();
			nextInit = { ...nextInit, headers };
		}
		current = next;
		currentInit = nextInit;
	}
}

async function fetchViaCurlOnce(url: URL, init: RequestInit, { command, proxy, notFound, maxBytes }: CurlTransport): Promise<Response> {
	const method = (init.method ?? "GET").toUpperCase();
	const headers = new Headers(init.headers);

	const dir = await mkdtemp(join(tmpdir(), "pi-web-access-proxy-"));
	const headerFile = join(dir, "headers");
	const bodyFile = join(dir, "body");
	const requestBodyFile = join(dir, "request-body");
	const requestHeaderFile = join(dir, "request-headers");
	const proxyConfigFile = join(dir, "proxy");

	const args: string[] = [
		"--silent",
		"--show-error",
		"--compressed",
		// The caller checks each redirect, so curl must not follow one, even with -L in the command or ~/.curlrc.
		"--no-location",
		// URLs are validated as written, so curl must send [ ] { } literally instead of expanding them into other URLs.
		"--globoff",
		"--connect-timeout", "20",
		// The proxy URL can hold a password, so it goes through a config file in the private dir, never argv,
		// which other processes can read. An empty proxy also stops curl from using proxy environment variables,
		// which Node's fetch ignores.
		"-K", proxyConfigFile,
		// The caller already chose the proxy; curl must not send a host direct because of its own NO_PROXY reading.
		...(proxy ? ["--noproxy", ""] : []),
		"-D", headerFile,
		"--output", bodyFile,
		"--write-out", "%{json}",
	];

	if (method === "HEAD") args.push("--head");
	else if (method !== "GET") args.push("-X", method);
	if (maxBytes !== undefined) args.push("--max-filesize", String(maxBytes));

	// Header values (cookies, API keys) go through a file in the private dir, never argv, which other processes can read.
	const headerLines: string[] = [];
	for (const [name, value] of headers.entries()) {
		if (value === "") continue;
		headerLines.push(`${name}: ${value}`);
	}

	const body = init.body;
	let requestBody: Buffer | undefined;
	if (body !== undefined && body !== null) {
		if (typeof body === "string") requestBody = Buffer.from(body, "utf-8");
		else if (body instanceof URLSearchParams) requestBody = Buffer.from(body.toString(), "utf-8");
		else if (body instanceof ArrayBuffer) requestBody = Buffer.from(body);
		else if (ArrayBuffer.isView(body)) requestBody = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
		else throw new Error(`Unsupported request body type for proxy fetch: ${typeof body}`);
		args.push("--data-binary", `@${requestBodyFile}`);
		if (method === "GET") args.unshift("-X", "GET");
	} else if ((method === "POST" || method === "PUT") && !headers.has("content-length")) {
		// Native fetch sends a zero length for a bodyless POST/PUT; some origins answer 411 without it.
		headerLines.push("Content-Length: 0");
	}
	if (headerLines.length > 0) args.push("-H", `@${requestHeaderFile}`);

	args.push(url.toString());

	const signal = init.signal ?? null;
	let stdout: string;
	try {
		// Written inside the try so a failed or partial write still removes the dir and any secrets in it.
		if (requestBody) await writeFile(requestBodyFile, requestBody, { mode: 0o600 });
		// Escaping newlines keeps a malformed proxy value from adding other curl options to the file.
		const quotedProxy = (proxy ?? "").replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\n").replace(/\r/g, "\\r");
		await writeFile(proxyConfigFile, `proxy = "${quotedProxy}"\n`, { mode: 0o600 });
		if (headerLines.length > 0) await writeFile(requestHeaderFile, `${headerLines.join("\n")}\n`, { mode: 0o600 });
		stdout = await new Promise<string>((resolve, reject) => {
			if (signal?.aborted) {
				reject(new DOMException("The operation was aborted.", "AbortError"));
				return;
			}
			const child = spawn(command[0], [...command.slice(1), ...args], { windowsHide: true });
			let out = "";
			let stderr = "";
			const onAbort = () => { try { child.kill(); } catch {} };
			if (signal) {
				signal.addEventListener("abort", onAbort, { once: true });
			}
			child.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString("utf-8"); });
			child.stderr?.on("data", (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString("utf-8"); });
			child.once("error", (err: NodeJS.ErrnoException) => {
				signal?.removeEventListener("abort", onAbort);
				reject(new CurlTransportError(err.code === "ENOENT"
					? notFound ?? "curl executable not found on PATH; proxy transport requires curl"
					: `${command[0]} failed to start: ${err.message}`));
			});
			child.once("close", (code) => {
				signal?.removeEventListener("abort", onAbort);
				if (signal?.aborted) return reject(new DOMException("The operation was aborted.", "AbortError"));
				// A failed transfer can still write headers, part of the body and the write-out JSON.
				// Exit 63 is --max-filesize; report it like the size limit of a Node fetch.
				if (code === 63 && maxBytes !== undefined) {
					return reject(new CurlTransportError(`Response too large (over ${Math.round(maxBytes / 1024 / 1024)}MB)`));
				}
				if (code !== 0) {
					return reject(new CurlTransportError(`${command[0]} exited with code ${code ?? "unknown"}${proxy ? ` via ${redactProxyUrl(proxy)}` : ""}${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
				}
				resolve(out);
			});
		});
	} catch (err) {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
		if (err instanceof CurlTransportError) throw new Error(err.message);
		throw err;
	}

	let bodyBuffer = Buffer.alloc(0);
	let dump = "";
	try {
		[dump, bodyBuffer] = await Promise.all([readFile(headerFile, "utf-8"), readFile(bodyFile)]);
	} catch {
		// HEAD or empty responses may not produce output files.
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}

	const { status, statusText, headers: responseHeaders } = parseHeaderDump(dump, method === "HEAD");
	if (status === 0) {
		throw new Error(proxy
			? `Proxy fetch to ${url.toString()} via ${redactProxyUrl(proxy)} returned no HTTP status`
			: `${command[0]} fetch to ${url.toString()} returned no HTTP status`);
	}

	let finalUrl = url.toString();
	let redirected = false;
	try {
		const trimmed = stdout.trim();
		if (trimmed.startsWith("{")) {
			const writeOut = JSON.parse(trimmed) as { url_effective?: string; num_redirects?: number };
			if (writeOut.url_effective) finalUrl = writeOut.url_effective;
			redirected = (writeOut.num_redirects ?? 0) > 0;
		}
	} catch {
		// Older curl without %{json}; the header dump already provided the status.
	}

	const nullBody = method === "HEAD" || status === 204 || status === 205 || status === 304;
	const response = new Response(nullBody ? null : new Uint8Array(bodyBuffer), {
		status,
		statusText: statusText || undefined,
		headers: new Headers(responseHeaders),
	});
	Object.defineProperty(response, "url", { value: finalUrl, configurable: true });
	Object.defineProperty(response, "redirected", { value: redirected, configurable: true });
	return response;
}
