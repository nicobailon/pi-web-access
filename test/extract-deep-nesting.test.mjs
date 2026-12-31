import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const extractUrl = new URL("../extract.ts", import.meta.url).href;

// A child process with a timeout, so a page that blocks extraction fails the test instead of hanging the suite.
function extractPages(pages) {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-web-access-deep-nesting-"));
	try {
		writeFileSync(join(agentDir, "web-search.json"), JSON.stringify({ fetchRouting: { providers: ["http"] } }));
		const child = spawnSync(process.execPath, ["--input-type=module"], {
			encoding: "utf8",
			timeout: 30_000,
			env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PAGES: JSON.stringify(pages) },
			input: `
				import { extractContent } from ${JSON.stringify(extractUrl)};
				const results = {};
				for (const [name, html] of Object.entries(JSON.parse(process.env.PAGES))) {
					globalThis.fetch = async () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
					const { title, content, error } = await extractContent("https://example.com/page", undefined, { lookup: async () => [{ address: "93.184.216.34", family: 4 }] });
					results[name] = { title, content, error };
				}
				console.log(JSON.stringify(results));
			`,
		});
		assert.equal(child.status, 0, `${child.error ?? ""}\n${child.stderr}`);
		return JSON.parse(child.stdout);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
}

const SENTENCE = "A paragraph of article text, with enough words and commas to be kept by the reader. ";

test("a page nested more than 512 levels deep returns its plain text instead of blocking", () => {
	const head = `<!doctype html><html><head><title>Deep &amp; narrow</title><script>const template = "<div><div>";</script></head>`;
	const { chain, rows, selfClosing } = extractPages({
		chain: `${head}<body>${"<div>".repeat(600)}<p>Kept text &amp; more.</p>${"</div>".repeat(600)}</body></html>`,
		// Unclosed tags in a loop nest every row inside the one before it.
		rows: `${head}<body>${Array.from({ length: 20_000 }, (_, i) => `<div class="row">Row ${i}`).join("\n")}</body></html>`,
		// In HTML a slash does not close a div, so this nests too.
		selfClosing: `${head}<body>${Array.from({ length: 2_000 }, (_, i) => `<div class="r"/>Row ${i}`).join("\n")}</body></html>`,
	});
	const error = "Page nests its elements more than 512 levels deep, so it was not read as an article; only its plain text was kept";
	assert.deepEqual({ ...chain, error: chain.error.split("\n")[0] }, { title: "Deep & narrow", content: "Kept text & more.", error });
	for (const [page, last] of [[rows, 19_999], [selfClosing, 1_999]]) {
		assert.equal(page.error.split("\n")[0], error);
		assert.match(page.content, new RegExp(`^Row 0 Row 1 Row 2 [\\s\\S]* Row ${last}$`));
	}
});

test("a page as deep as real pages still extracts as an article", () => {
	const { page } = extractPages({
		page: `<!doctype html><html><head><title>Thread</title></head><body>${"<section>".repeat(80)}<article><h2>Reply</h2><p>${SENTENCE.repeat(8)}<a href="https://example.com/source">source</a></p></article>${"</section>".repeat(80)}</body></html>`,
	});
	assert.equal(page.error, null);
	assert.match(page.content, /\[source\]\(https:\/\/example\.com\/source\)/);
});

test("a long list that leaves out its optional end tags still extracts as an article", () => {
	// Each item nests in the one before it in linkedom: 1,500 items are about 3,000 levels deep.
	const items = Array.from({ length: 1_500 }, (_, i) => `<li><p>Item ${i}. ${SENTENCE}`).join("\n");
	const { page } = extractPages({ page: `<!doctype html><html><head><title>List</title></head><body><ul>${items}</ul></body></html>` });
	assert.equal(page.error, null);
	assert.match(page.content, /Item 0\.[\s\S]*Item 1499\./);
});
