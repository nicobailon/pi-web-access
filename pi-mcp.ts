// Opt-in embedded MCP entry. Importing the standalone CLI never imports this host.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createPiSessionResults } from "./pi-session-results.ts";
import { deleteResult, storeFetchedContentResult } from "./storage.ts";
import { getRetrievalOnlyPolicy } from "./retrieval-only.ts";
import {
	createWebToolCore, DEFAULT_TOOL_NAMES, getMaxInlineContentChars, isToolEnabled,
	loadConfig, markToolError, resolveFetchModeConfig,
	type ToolNames, type WebToolCoreSettings, type WebToolCoreInstance,
} from "./web-tool-core.ts";
import type { WebToolCore, WebToolResult } from "./web-tool-contract.ts";
import { createMcpServer as createServer, type McpServerInfo } from "./mcp-server.ts";
export type { McpServerInfo } from "./mcp-server.ts";
export type { WebToolCore, WebToolResult } from "./web-tool-contract.ts";

export interface PiWebToolCore extends WebToolCore {
	readonly enabledToolNames: readonly string[];
	/** Abort and settle pending calls, unsubscribe, then release this session's results. */
	close(): Promise<void>;
}

/** The embedded entry admits Pi-authenticated search providers, but keeps all MCP input checks. */
export function createMcpServer(core: PiWebToolCore, info: McpServerInfo, enabledTools?: readonly string[]) {
	return createServer(core, info, enabledTools, { piContext: true });
}

/**
 * Bind once from session_start to the actual context Pi supplied. Its live getters,
 * model registry and auth owner remain intact; this does not recreate or copy them.
 * A replacement runtime needs a new core. The host must await close on shutdown.
 * Searches send the query, not the session transcript. No curator, summaries,
 * background turns or page-answer model calls are installed by this adapter.
 */
export function createPiWebToolCore({ pi, context }: {
	pi: Pick<ExtensionAPI, "appendEntry" | "on">;
	context: ExtensionContext;
}): PiWebToolCore {
	const config = loadConfig();
	getRetrievalOnlyPolicy(config);
	const settings: WebToolCoreSettings = {
		toolNames: { ...DEFAULT_TOOL_NAMES },
		enabledTools: {
			webSearch: isToolEnabled(config, "webSearch"),
			sourceCheck: isToolEnabled(config, "sourceCheck"),
			fetchContent: isToolEnabled(config, "fetchContent"),
			getSearchContent: isToolEnabled(config, "getSearchContent"),
		},
		maxInlineContentChars: getMaxInlineContentChars(config),
		fetchModes: resolveFetchModeConfig(config),
	};
	const results = createPiSessionResults(pi);
	const pending = new Set<Promise<void>>();
	let closing: Promise<void> | undefined;
	let closed = false;

	function bind(ctx: ExtensionContext) {
		results.start(ctx);
		return { context: ctx, lifetime: new AbortController() };
	}
	function callCore(signal: AbortSignal) {
		return createWebToolCore({
			settings,
			storeFetchedContent(id, data) {
				signal.throwIfAborted();
				results.publish(storeFetchedContentResult(id, data));
			},
			publishResult(data) {
				// The core stores search data before publication. Cancelled calls must
				// neither retain it nor append it to the current or a replacement branch.
				if (signal.aborted) {
					deleteResult(data.id);
					signal.throwIfAborted();
				}
				results.publish(data);
			},
			extractOptions: { rejectDirectImages: "Direct image fetch is not supported over MCP; fetch_content returns text there." },
		});
	}
	let active = bind(context);
	const unsubscribeTree = pi.on("session_tree", (_event, ctx) => {
		if (closed) return;
		active.lifetime.abort();
		active = bind(ctx);
	});
	const error = (message: string): WebToolResult => ({ content: [{ type: "text", text: message }], details: { error: message }, isError: true });

	function run(key: keyof ToolNames, signal: AbortSignal | undefined,
		operation: (core: WebToolCoreInstance, context: ExtensionContext, signal: AbortSignal) => Promise<WebToolResult>): Promise<WebToolResult> {
		if (closed) return Promise.reject(new Error("Pi web core is closed."));
		if (!settings.enabledTools[key]) return Promise.resolve(error("This web tool is disabled."));
		const branch = active;
		const signals = [branch.lifetime.signal, signal, branch.context.signal].filter((value): value is AbortSignal => value !== undefined);
		const combined = AbortSignal.any(signals);
		const work = (async () => {
			combined.throwIfAborted();
			const result = await operation(callCore(combined), branch.context, combined);
			combined.throwIfAborted();
			return markToolError(result);
		})();
		const settled = work.then(() => undefined, () => undefined);
		pending.add(settled);
		void settled.then(() => pending.delete(settled));
		return work;
	}
	return {
		enabledToolNames: (['webSearch', 'sourceCheck', 'fetchContent', 'getSearchContent'] satisfies (keyof ToolNames)[])
			.filter(key => settings.enabledTools[key]).map(key => DEFAULT_TOOL_NAMES[key]),
		webSearch(params, signal) {
			return run("webSearch", signal, (core, context, signal) => core.webSearch(params, signal, { extensionContext: context, awaitContent: true }));
		},
		fetchContent(params, signal) {
			return run("fetchContent", signal, (core, context, signal) => {
				if (params.mode === "answer" || (params.mode === undefined && settings.fetchModes.defaultMode === "answer")) {
					return Promise.resolve(error('Page answers are not enabled by the Pi MCP host; use mode "readable" or "raw".'));
				}
				return core.fetchContent(params, signal, { extensionContext: context });
			});
		},
		getSearchContent(params, signal) {
			return run("getSearchContent", signal, (core, context, signal) => {
				const owned = results.ownedResults.has(params.responseId) && context.sessionManager.getBranch().some(entry =>
					entry.type === "custom" && entry.customType === "web-search-results" &&
					typeof entry.data === "object" && entry.data !== null && "id" in entry.data && entry.data.id === params.responseId);
				return owned ? core.getSearchContent(params, signal) : Promise.resolve(error("Stored web content is not owned by this session branch."));
			});
		},
		sourceCheck(params, signal) {
			return run("sourceCheck", signal, (core, context, signal) => core.sourceCheck(params, signal, { extensionContext: context }));
		},
		close() {
			if (closing) return closing;
			closed = true;
			unsubscribeTree();
			active.lifetime.abort();
			closing = Promise.allSettled(pending).then(() => { results.close(); });
			return closing;
		},
	};
}
