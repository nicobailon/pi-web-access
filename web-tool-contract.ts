// Host-neutral contract for the web tools. The Pi extension (index.ts) and the
// MCP server (mcp-server.ts) both drive tools through WebToolCore so tool
// behavior lives in one place; each host keeps its own schemas and transport.

import type { Usage } from "@earendil-works/pi-ai/compat";
import type { FindMode } from "./content-find.ts";
import type { ExaSearchType } from "./exa.ts";
import type { PageExtraction } from "./field-extract.ts";
import type { RecencyFilter } from "./source-check.ts";

export type WebToolContent =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

export interface WebToolResult {
	content: WebToolContent[];
	details: Record<string, unknown>;
	isError?: boolean;
	/** Data for programmatic callers such as Pi codemode scripts; never sent to the model or over MCP. */
	structuredContent?: WebSearchStructuredContent | FetchContentStructuredContent;
	/** Combined usage of the model calls the tool made, which Pi adds to the session's totals; absent when it made none. */
	usage?: Usage;
}

export type WebSearchStructuredContent = {
	responseId: string;
	fetchId: string | null;
	queries: Array<{
		query: string;
		answer: string;
		error: string | null;
		provider?: string;
		providers?: string[];
		results: Array<{ title: string; url: string; snippet: string }>;
	}>;
};

export type FetchContentStructuredContent = {
	responseId: string | null;
	/** In extract mode, each fetched URL also has its `extraction`: typed fields per name, or why extraction failed. */
	urls: Array<{ url: string; title: string; content: string; error: string | null; mimeType?: string; status?: number; duration?: number; extraction?: PageExtraction }>;
};

export interface WebSearchCallParams {
	model?: string;
	objective?: string;
	query?: string;
	queries?: string[];
	numResults?: number;
	includeContent?: boolean;
	recencyFilter?: RecencyFilter;
	domainFilter?: string[];
	category?: string;
	/** Exa only: retrieval depth. */
	searchType?: ExaSearchType;
	/** Exa only: ISO 8601 date or date-time; only results published after it are returned. */
	publishedAfter?: string;
	/** Exa only: ISO 8601 date or date-time; only results published before it are returned. */
	publishedBefore?: string;
	provider?: string | string[];
	proxy?: string;
}

export interface FetchContentCallParams {
	url?: string;
	urls?: string[];
	mode?: string;
	forceClone?: boolean;
	proxy?: string;
}

export interface GetSearchContentCallParams {
	responseId: string;
	query?: string;
	queryIndex?: number;
	url?: string;
	urlIndex?: number;
	offset?: number;
	limit?: number;
	findText?: string | string[];
	findMode?: FindMode;
}

export interface SourceCheckCallParams {
	claim: string;
	queries?: string[];
	numResults?: number;
	fetchContent?: boolean;
	recencyFilter?: RecencyFilter;
	domainFilter?: string[];
	provider?: string | string[];
	proxy?: string;
}

export interface WebToolCore {
	webSearch(params: WebSearchCallParams, signal?: AbortSignal): Promise<WebToolResult>;
	fetchContent(params: FetchContentCallParams, signal?: AbortSignal): Promise<WebToolResult>;
	getSearchContent(params: GetSearchContentCallParams, signal?: AbortSignal): Promise<WebToolResult>;
	sourceCheck(params: SourceCheckCallParams, signal?: AbortSignal): Promise<WebToolResult>;
}
