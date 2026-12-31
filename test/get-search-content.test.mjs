import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import initializeExtension from "../index.ts";
import { buildResearchArtifact, storeResearchArtifact } from "../source-check.ts";
import { clearResults, storeResult } from "../storage.ts";

function getContentTool() {
	clearResults();
	const tools = [];
	initializeExtension({
		registerTool(tool) { tools.push(tool); },
		registerCommand() {},
		registerShortcut() {},
		on() {},
	});
	const tool = tools.find((registered) => registered.name === "get_search_content");
	assert.ok(tool, "get_search_content tool was not registered");
	return tool;
}

function storeFetchedContent(content) {
	storeResult("large-fetch", {
		id: "large-fetch",
		type: "fetch",
		timestamp: Date.now(),
		urls: [{
			url: "https://example.com/large",
			title: "Large Page",
			content,
			error: null,
		}],
	});
}

function storeSearchContent() {
	storeResult("search-result", {
		id: "search-result",
		type: "search",
		timestamp: Date.now(),
		queries: [{
			query: "CotEditor scripts",
			answer: "",
			results: [
				{ title: "ScriptManager.swift", url: "https://example.com/script-manager", snippet: "UNIX script support" },
				{ title: "UNIX script", url: "https://example.com/unix-script", snippet: "Script support" },
				{ title: "ScriptMenu", url: "https://example.com/script-menu", snippet: "Menu integration" },
			],
			error: null,
		}],
	});
}

test("get_search_content schemas constrain numeric parameters", () => {
	const properties = getContentTool().parameters.properties;

	for (const name of ["queryIndex", "urlIndex", "offset"]) {
		assert.equal(properties[name].type, "integer");
		assert.equal(properties[name].minimum, 0);
		assert.equal(properties[name].maximum, undefined);
		for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			assert.equal(Value.Check(properties[name], value), false, `${name} accepts ${value}`);
		}
	}

	assert.equal(properties.limit.type, "integer");
	assert.equal(properties.limit.minimum, 1);
	assert.equal(properties.limit.maximum, 30_000);
	for (const value of [0, 1.5, 30_001, Number.NaN, Number.POSITIVE_INFINITY]) {
		assert.equal(Value.Check(properties.limit, value), false, `limit accepts ${value}`);
	}
	for (const value of [1, 30_000]) {
		assert.equal(Value.Check(properties.limit, value), true, `limit rejects ${value}`);
	}
});

test("get_search_content returns a bounded first slice for large fetched content", async () => {
	const tool = getContentTool();
	storeFetchedContent("A".repeat(30_000) + "TAIL");

	const result = await tool.execute("call", { responseId: "large-fetch", urlIndex: 0 });
	const text = result.content[0].text;

	assert.equal(result.details.contentLength, 30_004);
	assert.equal(result.details.offset, 0);
	assert.equal(result.details.returnedChars, 30_000);
	assert.equal(result.details.nextOffset, 30_000);
	assert.equal(result.details.truncated, true);
	assert.match(text, /Showing chars 0-30000 of 30004/);
	assert.match(text, /offset: 30000/);
	assert.doesNotMatch(text, /TAIL/);
});

test("get_search_content returns requested fetched content slices", async () => {
	const tool = getContentTool();
	storeFetchedContent("A".repeat(30_000) + "BCDEFGHIJ");

	const result = await tool.execute("call", {
		responseId: "large-fetch",
		url: "https://example.com/large",
		offset: 30_000,
		limit: 5,
	});
	const text = result.content[0].text;

	assert.equal(result.details.offset, 30_000);
	assert.equal(result.details.limit, 5);
	assert.equal(result.details.returnedChars, 5);
	assert.equal(result.details.nextOffset, 30_005);
	assert.match(text, /BCDEF/);
	assert.doesNotMatch(text, /GHIJ/);
	assert.match(text, /urlIndex: 0, offset: 30005, limit: 5/);
});

test("get_search_content pages never split a surrogate pair", async () => {
	const tool = getContentTool();
	const content = `a${"😀".repeat(6)}b`;
	storeFetchedContent(content);
	storeResult("emoji-search", {
		id: "emoji-search",
		type: "search",
		timestamp: Date.now(),
		queries: [{ query: "emoji", answer: "", results: [{ title: "Emoji", url: "https://example.com/emoji", snippet: content }], error: null }],
	});
	const searchContent = (await tool.execute("call", { responseId: "emoji-search", queryIndex: 0 })).content[0].text;
	const header = "# Large Page\n\n";
	const sources = [
		{ full: content, page: (offset, limit) => ({ responseId: "large-fetch", urlIndex: 0, offset, limit }), skip: header.length },
		{ full: searchContent, page: (offset, limit) => ({ responseId: "emoji-search", queryIndex: 0, offset, limit }), skip: 0 },
	];
	for (const { full, page, skip } of sources) {
		for (const limit of [1, 2, 3]) {
			const pages = [];
			for (let offset = 0; offset !== null && offset < full.length;) {
				const result = await tool.execute("call", page(offset, limit));
				const slice = result.content[0].text.slice(skip, skip + result.details.returnedChars);
				assert.ok(slice.length > 0 && slice.isWellFormed(), `ill-formed page at offset ${offset} with limit ${limit}: ${JSON.stringify(slice)}`);
				if (result.details.nextOffset !== null) assert.match(result.content[0].text, new RegExp(`offset: ${result.details.nextOffset}, limit: ${limit}`));
				pages.push(slice);
				offset = result.details.nextOffset;
			}
			assert.equal(pages.join(""), full);
		}
	}
});

test("get_search_content keeps surrogate pairs whole when a full page shrinks for its instructions", async () => {
	const tool = getContentTool();
	// One of the two prefix parities puts the shrunken page end inside a pair.
	for (const prefix of ["", "a"]) {
		const snippet = `${prefix}${"😀".repeat(20_000)}`;
		storeResult("emoji-overflow", {
			id: "emoji-overflow",
			type: "search",
			timestamp: Date.now(),
			queries: [{ query: "emoji", answer: "", results: [{ title: "Emoji", url: "https://example.com/emoji", snippet }], error: null }],
		});
		const pages = [];
		for (let offset = 0; offset !== null;) {
			const result = await tool.execute("call", { responseId: "emoji-overflow", queryIndex: 0, offset, limit: 30_000 });
			const text = result.content[0].text;
			const slice = text.slice(0, result.details.returnedChars);
			assert.ok(text.length <= 30_000, `page at offset ${offset} is ${text.length} chars`);
			assert.ok(slice.isWellFormed(), `ill-formed page at offset ${offset} (prefix ${JSON.stringify(prefix)})`);
			pages.push(slice);
			offset = result.details.nextOffset;
		}
		assert.ok(pages.length > 1);
		assert.ok(pages.join("").includes(snippet), "joined pages lose content");
	}
});

test("get_search_content rejects unsafe fetched content ranges", async () => {
	const tool = getContentTool();
	storeFetchedContent("short content");

	const tooLarge = await tool.execute("call", { responseId: "large-fetch", urlIndex: 0, limit: 30_001 });
	assert.equal(tooLarge.details.error, "Invalid limit");
	assert.match(tooLarge.content[0].text, /received 30001/);
	assert.match(tooLarge.content[0].text, /limit must be an integer from 1 to 30000/);

	const invalidOffset = await tool.execute("call", { responseId: "large-fetch", urlIndex: 0, offset: 1.5 });
	assert.equal(invalidOffset.details.error, "Invalid offset");
	assert.match(invalidOffset.content[0].text, /received 1\.5/);
	assert.match(invalidOffset.content[0].text, /Use 0 or a larger integer/);

	const outOfRange = await tool.execute("call", { responseId: "large-fetch", urlIndex: 0, offset: 99 });
	assert.equal(outOfRange.details.error, "Offset out of range");
	assert.match(outOfRange.content[0].text, /Received offset 99/);
	assert.match(outOfRange.content[0].text, /valid range is 0-13/);

	const missingFindText = await tool.execute("call", { responseId: "large-fetch", urlIndex: 0, findMode: "fuzzy" });
	assert.equal(missingFindText.details.error, "findMode requires findText");
	assert.match(missingFindText.content[0].text, /findMode "fuzzy" requires findText/);

	const artifact = buildResearchArtifact({
		query: "stored claim",
		results: [{ url: "https://example.com/research", title: "Research source", snippet: "The bridge defaults match this research passage.", rank: 1 }],
		summary: "Unique bridge research summary marker.",
	});
	artifact.id = "stored-research";
	storeResearchArtifact(artifact);
	const researchInvalidLimit = await tool.execute("call", { responseId: "stored-research", limit: 30_001 });
	assert.equal(researchInvalidLimit.details.error, "Invalid limit");
	assert.match(researchInvalidLimit.content[0].text, /received 30001/);
	assert.match(researchInvalidLimit.content[0].text, /limit must be an integer from 1 to 30000/);

	const researchOutOfRange = await tool.execute("call", { responseId: "stored-research", offset: 99_999 });
	assert.equal(researchOutOfRange.details.error, "Offset out of range");
	assert.match(researchOutOfRange.content[0].text, /responseId "stored-research"/);
	assert.match(researchOutOfRange.content[0].text, /valid range is 0-/);
	const researchPage = await tool.execute("call", { responseId: "stored-research", limit: 10 });
	assert.match(researchPage.content[0].text, /responseId: "stored-research", offset: 10, limit: 10 \}\) for the next slice/);
	const researchLastPage = await tool.execute("call", { responseId: "stored-research", offset: researchPage.details.contentLength - 5 });
	assert.doesNotMatch(researchLastPage.content[0].text, /next slice/);
	const largeArtifact = buildResearchArtifact({ query: "large claim", results: [], summary: "S".repeat(40_000) });
	largeArtifact.id = "large-research";
	storeResearchArtifact(largeArtifact);
	const fullPage = await tool.execute("call", { responseId: "large-research", limit: 30_000 });
	assert.ok(fullPage.content[0].text.length <= 30_000);
	assert.match(fullPage.content[0].text, new RegExp(`offset: ${fullPage.details.nextOffset}, limit: 30000 \\}\\) for the next slice`));

	const researchFind = await tool.execute("call", {
		responseId: "stored-research",
		offset: 0,
		limit: 10_000,
		findText: "Unique bridge research summary marker",
	});
	assert.equal(researchFind.details.type, "research");
	assert.equal(researchFind.details.findMode, "case-insensitive");
	assert.equal(researchFind.details.matchCount, 1);
	assert.match(researchFind.content[0].text, /^Text matches \(case-insensitive\)/);
	assert.match(researchFind.content[0].text, /Unique bridge research summary marker/);
});

test("get_search_content defaults to the only stored URL when url and urlIndex are omitted", async () => {
	const tool = getContentTool();
	storeFetchedContent("short content with a unique needle");

	const findResult = await tool.execute("call", { responseId: "large-fetch", findText: "needle" });
	assert.equal(findResult.details.error, undefined);
	assert.equal(findResult.details.url, "https://example.com/large");
	assert.match(findResult.content[0].text, /needle/);

	const sliceResult = await tool.execute("call", { responseId: "large-fetch" });
	assert.equal(sliceResult.details.error, undefined);
	assert.equal(sliceResult.details.url, "https://example.com/large");
	assert.match(sliceResult.content[0].text, /short content with a unique needle/);
});

function storeMultiFetch() {
	storeResult("multi-fetch", {
		id: "multi-fetch",
		type: "fetch",
		timestamp: Date.now(),
		urls: [
			{ url: "https://example.com/first", title: "First", content: "first content", error: null },
			{ url: "https://example.com/second", title: "Second", content: "second content with a needle", error: null },
			{ url: "https://example.com/broken", title: "", content: "", error: "HTTP 500" },
		],
	});
}

function storeMultiSearch() {
	storeResult("multi-search", {
		id: "multi-search",
		type: "search",
		timestamp: Date.now(),
		queries: [
			{ query: "taiwan news", answer: "Taipei summary", results: [{ title: "Taipei Times", url: "https://example.com/taipei", snippet: "Asia market" }], error: null },
			{ query: "japan news", answer: "Tokyo summary", results: [{ title: "Japan Times", url: "https://example.com/tokyo", snippet: "Asia trade" }], error: null },
			{ query: "korea news", answer: "", results: [], error: "provider failed" },
		],
	});
}

test("get_search_content lists the entries of a multi-URL or multi-query response called without an index", async () => {
	const tool = getContentTool();
	storeMultiFetch();
	storeMultiSearch();

	const urls = await tool.execute("call", { responseId: "multi-fetch" });
	assert.equal(urls.isError, undefined);
	assert.equal(urls.content[0].text, [
		'responseId "multi-fetch" holds 3 stored URLs. Pass urlIndex to read one, or findText to search all of them.',
		"0: First — https://example.com/first (13 chars)",
		"1: Second — https://example.com/second (28 chars)",
		"2: https://example.com/broken (error: HTTP 500)",
	].join("\n"));

	const queries = await tool.execute("call", { responseId: "multi-search" });
	assert.equal(queries.isError, undefined);
	assert.match(queries.content[0].text, /^responseId "multi-search" holds 3 stored queries\. Pass queryIndex to read one/);
	assert.match(queries.content[0].text, /\n0: "taiwan news" \(\d+ chars\)\n1: "japan news" \(\d+ chars\)\n2: "korea news" \(error: provider failed\)$/);
});

test("get_search_content runs findText across every entry when no index is given", async () => {
	const tool = getContentTool();
	storeMultiFetch();
	storeMultiSearch();

	const urls = await tool.execute("call", { responseId: "multi-fetch", findText: "needle" });
	assert.equal(urls.isError, undefined);
	assert.equal(urls.details.matchCount, 1);
	assert.match(urls.content[0].text, /## urlIndex 1: Second — https:\/\/example\.com\/second\n\nText matches \(case-insensitive\)/);
	assert.match(urls.content[0].text, /second content with a needle/);
	assert.match(urls.content[0].text, /No matches in urlIndex 0\./);
	assert.match(urls.content[0].text, /Not searched \(failed\): urlIndex 2 \(HTTP 500\)\./);

	const queries = await tool.execute("call", { responseId: "multi-search", findText: ["Asia", "Tokyo"], findMode: "exact" });
	assert.equal(queries.isError, undefined);
	assert.equal(queries.details.matchCount, 3);
	assert.match(queries.content[0].text, /## queryIndex 0: "taiwan news"\n\nText matches \(exact\)[\s\S]*Asia market/);
	assert.match(queries.content[0].text, /## queryIndex 1: "japan news"\n\nText matches \(exact\)[\s\S]*Tokyo summary/);
});

test("get_search_content keeps multi-entry lists and findText results within maxInlineContentChars", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-web-access-multi-entry-"));
	writeFileSync(join(agentDir, "web-search.json"), JSON.stringify({ maxInlineContentChars: 1000 }));
	const child = spawnSync(process.execPath, ["--input-type=module"], {
		input: `
			import initializeExtension from ${JSON.stringify(new URL("../index.ts", import.meta.url).href)};
			import { storeResult } from ${JSON.stringify(new URL("../storage.ts", import.meta.url).href)};
			const page = (i) => ({ url: "https://example.com/page-" + i + "-" + "p".repeat(40), title: "Page " + i, content: "pad ".repeat(30) + "needle" + " pad".repeat(30), error: null });
			storeResult("many", { id: "many", type: "fetch", timestamp: Date.now(), urls: Array.from({ length: 60 }, (_, i) => page(i)) });
			storeResult("matches", { id: "matches", type: "fetch", timestamp: Date.now(), urls: [
				...Array.from({ length: 4 }, (_, i) => page(i)),
				{ url: "https://example.com/broken", title: "", content: "", error: "HTTP 500 " + "e".repeat(200) },
			] });
			const tools = [];
			initializeExtension({ registerTool(tool) { tools.push(tool); }, registerCommand() {}, registerShortcut() {}, on() {}, appendEntry() {} });
			const tool = tools.find(t => t.name === "get_search_content");
			const list = await tool.execute("call", { responseId: "many" });
			const find = await tool.execute("call", { responseId: "matches", findText: "needle" });
			console.log(JSON.stringify({ list: list.content[0].text, find: find.content[0].text, findDetails: find.details }));
		`,
		encoding: "utf8",
		env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
	});
	assert.equal(child.status, 0, child.stderr);
	const { list, find, findDetails } = JSON.parse(child.stdout);

	assert.ok(list.length <= 1000, `list is ${list.length} chars`);
	assert.match(list, /^responseId "many" holds 60 stored URLs\./);
	const shown = list.split("\n").filter(line => /^\d+: Page /.test(line)).length;
	assert.ok(shown > 0 && shown < 60);
	assert.ok(list.endsWith(`\n${60 - shown} more not listed (urlIndex ${shown}-59).`));

	assert.ok(find.length <= 1000, `findText result is ${find.length} chars`);
	assert.match(find, /## urlIndex 0: Page 0/);
	assert.match(find, /Not searched \(failed\): urlIndex 4 \(HTTP 500 e+\)\./);
	assert.match(find, /Matches in urlIndex (\d, )*3 omitted to stay under 1000 chars; repeat with urlIndex to read them\.$/);
	assert.equal(findDetails.matchCount, 4);
	assert.ok(findDetails.returnedMatches > 0 && findDetails.returnedMatches < 4);
});

test("get_search_content reads a single-query search without query or queryIndex", async () => {
	const tool = getContentTool();
	storeSearchContent();

	const result = await tool.execute("call", { responseId: "search-result" });
	assert.equal(result.isError, undefined);
	assert.equal(result.details.query, "CotEditor scripts");
	assert.match(result.content[0].text, /ScriptManager\.swift/);
});

test("get_search_content normalizes bridge defaults for search matches", async () => {
	const tool = getContentTool();
	storeSearchContent();

	const result = await tool.execute("call", {
		responseId: "search-result",
		query: "",
		queryIndex: 0,
		url: "",
		urlIndex: 0,
		offset: 0,
		limit: 10_000,
		findText: ["ScriptManager.swift", "UNIX script", "ScriptMenu"],
		findMode: "case-insensitive",
	});

	assert.equal(result.details.findMode, "case-insensitive");
	assert.equal(result.details.matchCount, 4);
	assert.match(result.content[0].text, /ScriptManager\.swift/);
	assert.match(result.content[0].text, /ScriptMenu/);
});

test("get_search_content reads the page when findText is an empty array", async () => {
	const tool = getContentTool();
	storeFetchedContent("Example page body");

	assert.equal(Value.Check(tool.parameters.properties.findText, []), true);
	const result = await tool.execute("call", {
		responseId: "large-fetch",
		urlIndex: 0,
		findText: [],
		findMode: "exact",
	});

	assert.equal(result.details.error, undefined);
	assert.match(result.content[0].text, /Example page body/);
});

test("get_search_content pages complete search data and validates search ranges", async () => {
	const tool = getContentTool();
	const lateSnippet = `LATE_SNIPPET_${"S".repeat(116_000)}`;
	const source = {
		query: "oversized stored search",
		answer: `answer ${"A".repeat(40_000)} OMITTED_ANSWER`,
		results: [
			{ title: "First", url: "https://example.com/first", snippet: "first snippet" },
			{ title: "Late", url: "https://example.com/late", snippet: lateSnippet },
		],
		error: null,
		provider: "fixture-provider",
	};
	storeResult("oversized-search", { id: "oversized-search", type: "search", timestamp: Date.now(), queries: [source] });

	const first = await tool.execute("call", { responseId: "oversized-search", queryIndex: 0, limit: 30_000 });
	assert.ok(first.details.returnedChars < 30_000);
	assert.equal(first.details.nextOffset, first.details.returnedChars);
	assert.equal(first.details.truncated, true);
	assert.ok(first.content[0].text.length <= 30_000);
	assert.ok(first.details.contentLength > 156_000);
	assert.match(first.content[0].text, /Provider:\*\* fixture-provider/);
	assert.doesNotMatch(first.content[0].text, /LATE_SNIPPET/);

	const late = await tool.execute("call", {
		responseId: "oversized-search",
		queryIndex: 0,
		findText: ["OMITTED_ANSWER", "LATE_SNIPPET"],
		findMode: "exact",
	});
	assert.equal(late.details.matchCount, 2);
	assert.match(late.content[0].text, /OMITTED_ANSWER/);
	assert.match(late.content[0].text, /LATE_SNIPPET/);

	const one = await tool.execute("call", { responseId: "oversized-search", queryIndex: 0, limit: 1 });
	assert.equal(one.details.returnedChars, 1);
	assert.equal(one.details.nextOffset, 1);
	assert.ok(one.content[0].text.length <= 30_000);
	assert.match(one.content[0].text, /offset: 1, limit: 1/);

	const eof = await tool.execute("call", { responseId: "oversized-search", queryIndex: 0, offset: first.details.contentLength, limit: 1 });
	assert.equal(eof.content[0].text, "");
	assert.equal(eof.details.returnedChars, 0);
	assert.equal(eof.details.nextOffset, null);
	assert.equal(eof.details.truncated, false);

	const invalidLimit = await tool.execute("call", { responseId: "oversized-search", queryIndex: 0, limit: 30_001 });
	assert.equal(invalidLimit.details.error, "Invalid limit");
	const invalidOffset = await tool.execute("call", { responseId: "oversized-search", queryIndex: 0, offset: -1 });
	assert.equal(invalidOffset.details.error, "Invalid offset");
	const outOfRange = await tool.execute("call", { responseId: "oversized-search", queryIndex: 0, offset: first.details.contentLength + 1 });
	assert.equal(outOfRange.details.error, "Offset out of range");
});

test("get_search_content returns small fetched content without continuation noise", async () => {
	const tool = getContentTool();
	storeFetchedContent("small content");

	const result = await tool.execute("call", { responseId: "large-fetch", urlIndex: 0 });
	const text = result.content[0].text;

	assert.equal(result.details.returnedChars, "small content".length);
	assert.equal(result.details.nextOffset, null);
	assert.match(text, /small content/);
	assert.doesNotMatch(text, /Showing chars/);
});

test("get_search_content finds bounded passages in stored fetched content", async () => {
	const tool = getContentTool();
	storeFetchedContent(`prefix ${"A".repeat(2_000)} Installation requires Node 22. ${"B".repeat(2_000)} suffix`);

	const result = await tool.execute("call", {
		responseId: "large-fetch",
		query: "",
		queryIndex: 0,
		url: "",
		urlIndex: 0,
		offset: 0,
		limit: 10_000,
		findText: "installation",
	});

	assert.equal(result.details.matchCount, 1);
	assert.equal(result.details.findMode, "case-insensitive");
	assert.match(result.content[0].text, /Installation requires Node 22/);
	assert.ok(result.content[0].text.length < 1_000);
});

test("get_search_content represents every matching maximum-length query under overflow", async () => {
	const tool = getContentTool();
	const sequence = "a".repeat(499) + "0123456789";
	const queries = Array.from({ length: 10 }, (_, index) => sequence.slice(index, index + 500));
	const gap = "Z".repeat(1_000);
	const occurrence = query => `${"x".repeat(500)}${query}${"x".repeat(500)}`;
	const content = [
		...queries.slice(0, 9).map(occurrence),
		sequence,
		occurrence(queries[0]),
		occurrence(queries[1]),
		occurrence(queries[9]),
	].join(gap);
	storeFetchedContent(content);

	assert.equal(new Set(queries).size, 10);
	assert.ok(queries.every(query => query.length === 500));
	assert.equal(Value.Check(tool.parameters.properties.findText, queries), true);
	const result = await tool.execute("call", {
		responseId: "large-fetch",
		urlIndex: 0,
		findText: queries,
		findMode: "exact",
	});
	const excerpts = result.content[0].text.split("\n\n").slice(1).join("\n\n");

	assert.equal(result.details.matchCount, 22);
	assert.ok(result.details.returnedMatches <= result.details.matchCount);
	const snippets = excerpts.split("\n\n").filter(section => /^\d+\. /.test(section))
		.map(section => section.split("\n").slice(1).join("\n")).join("");
	for (const [index, query] of queries.entries()) {
		assert.ok(excerpts.includes(`Q${index + 1} = "${query}"`), "missing legend entry");
		assert.ok(snippets.includes(query), "missing representative occurrence");
	}
	if (result.details.returnedMatches < result.details.matchCount) {
		assert.match(excerpts, /Showing \d+ of 22 matches\./);
	}
	assert.ok(excerpts.length <= 20_000);
});

test("get_search_content explains how to retry a JSON-encoded findText array", async () => {
	const tool = getContentTool();
	const terms = ["example.com", "reserved"];
	const encoded = JSON.stringify(terms);
	storeFetchedContent("The reserved domain is example.com.");
	const args = { responseId: "large-fetch", urlIndex: 0 };

	const rejected = await tool.execute("call", { ...args, findText: `  ${encoded}  ` });
	assert.equal(rejected.isError, true);
	assert.match(rejected.content[0].text, /findText is a JSON-encoded array; pass an array of strings directly/);

	const found = await tool.execute("call", { ...args, findText: terms });
	assert.match(found.content[0].text, /"example\.com" ×1/);
	assert.match(found.content[0].text, /"reserved" ×1/);

	storeFetchedContent(`JSON example: ${encoded}`);
	const literal = await tool.execute("call", { ...args, findText: [encoded] });
	assert.equal(literal.details.matchCount, 1);
	assert.doesNotMatch(literal.content[0].text, /no matches/i);
});

test("get_search_content draws its header while arguments are still streaming", () => {
	const tool = getContentTool();
	const theme = { bold: (text) => text, fg: (_color, text) => text };
	const header = (args) => tool.renderCall(args, theme).render(80).join("\n").trim();

	assert.equal(header({}), "get_content");
	assert.equal(header({ offset: 10 }), "get_content offset=10");
	assert.equal(header({ responseId: "abcdefgh-1234" }), "get_content abcdefgh");
});
