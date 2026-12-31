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
		// Not an environment variable: Linux caps one at 128 KB.
		const pagesFile = join(agentDir, "pages.json");
		writeFileSync(pagesFile, JSON.stringify(pages));
		const child = spawnSync(process.execPath, ["--input-type=module"], {
			encoding: "utf8",
			timeout: 30_000,
			env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
			input: `
				import { readFileSync } from "node:fs";
				import { extractContent } from ${JSON.stringify(extractUrl)};
				const results = {};
				for (const [name, html] of Object.entries(JSON.parse(readFileSync(${JSON.stringify(pagesFile)}, "utf8")))) {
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

test("a page nested more than 512 levels deep fails at once instead of blocking", () => {
	const pages = extractPages({
		chain: `<body>${"<div>".repeat(600)}<p>Text.</p>${"</div>".repeat(600)}</body>`,
		// Unclosed tags in a loop nest every row inside the one before it.
		rows: `<body>${'<div class="row">Row'.repeat(20_000)}</body>`,
		// In HTML a slash does not close a div, so this nests too.
		selfClosing: `<body>${'<div class="r"/>Row'.repeat(2_000)}</body>`,
		// Items without end tags nest as well, and cost far more below a chain of divs.
		mixed: `<body>${"<div>".repeat(500)}${"<li><p>Item".repeat(2_700)}</body>`,
	});
	for (const [name, page] of Object.entries(pages)) {
		assert.match(page.error, /^Page nests its HTML elements more than 512 levels deep/, name);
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
	// Each item nests in the one before it in linkedom: 200 items are about 400 levels deep.
	const items = Array.from({ length: 200 }, (_, i) => `<li><p>Item ${i}. ${SENTENCE}`).join("\n");
	const { page } = extractPages({ page: `<!doctype html><html><head><title>List</title></head><body><ul>${items}</ul></body></html>` });
	assert.equal(page.error, null);
	assert.match(page.content, /Item 0\.[\s\S]*Item 199\./);
});
