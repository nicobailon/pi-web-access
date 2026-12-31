import assert from "node:assert/strict";
import { test } from "node:test";
import { extractPages } from "./extract-pages.mjs";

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

test("a long list that leaves out its optional end tags still extracts as an article", () => {
	// Each item nests in the one before it in linkedom: 200 items are about 400 levels deep.
	const items = Array.from({ length: 200 }, (_, i) => `<li><p>Item ${i}. ${SENTENCE}`).join("\n");
	const { page } = extractPages({ page: `<!doctype html><html><head><title>List</title></head><body><ul>${items}</ul></body></html>` });
	assert.equal(page.error, null);
	assert.match(page.content, /Item 0\.[\s\S]*Item 199\./);
});
