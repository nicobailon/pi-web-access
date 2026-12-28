import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const extractUrl = new URL("../extract.ts", import.meta.url).href;

const TITLE = "Closing the <body> tag";
const SENTENCE = "This page is valid HTML, because the tags for these elements are optional, and browsers imply them. ";
const paragraphs = ["First", "Second", "Third"].map((word) => `<p>${word} paragraph. ${SENTENCE.repeat(3)}</p>`).join("\n");
const headContent = `<meta charset="utf-8">\n<title>${TITLE}</title>`;
const nested = `<main><div>${paragraphs}</div></main>`;

// Config is read once per process, so all pages of a call share one child.
function extractPages(pages) {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-web-access-implied-tags-"));
	try {
		writeFileSync(join(agentDir, "web-search.json"), JSON.stringify({ fetchRouting: { providers: ["http"] } }));
		const child = spawnSync(process.execPath, ["--input-type=module"], {
			encoding: "utf8",
			timeout: 60_000,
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
		assert.equal(child.status, 0, child.stderr);
		return JSON.parse(child.stdout);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
}

test("a page that omits html, head or body tags extracts like the page that has them", () => {
	const results = extractPages({
		complete: `<!DOCTYPE html><html><head>${headContent}</head><body>${nested}</body></html>`,
		"no tags": `<!DOCTYPE html>\n${headContent}\n${nested}`,
		"no container": `<!DOCTYPE html>\n${headContent}\n${paragraphs}`,
		"html only": `<!DOCTYPE html><html lang="en">${headContent}${nested}</html>`,
		"head only": `<!DOCTYPE html><head>${headContent}</head>${nested}`,
		"html and head": `<!DOCTYPE html><html><head>${headContent}</head>${nested}</html>`,
		"body only": `<!DOCTYPE html>${headContent}<body>${nested}</body>`,
		"html and body": `<!DOCTYPE html><html>${headContent}<body>${nested}</body></html>`,
		"head not closed": `<!DOCTYPE html><html><head>${headContent}<body>${nested}</body></html>`,
		"text before the first element": `<!DOCTYPE html>${headContent}Written by Ada. ${nested}`,
	});
	const { complete, ...others } = results;
	assert.equal(complete.error, null);
	assert.match(complete.content, /First paragraph[\s\S]*Second paragraph[\s\S]*Third paragraph/);
	for (const [name, result] of Object.entries(others)) {
		assert.equal(result.error, null, name);
		assert.equal(result.title, TITLE, name);
		assert.ok(result.content.includes(complete.content.trim()), `${name}: ${result.content}`);
	}
});

test("a short page without a body tag is complete, and one that runs scripts says it may not be", () => {
	const results = extractPages({
		static: "<!DOCTYPE html><title>Notice</title><main><p>The office is closed on Monday.</p></main>",
		scripted: "<!DOCTYPE html><title>Notice</title><main><p>Loading the notice.</p></main><script src=\"app.js\"></script>",
	});
	assert.equal(results.static.error, null);
	assert.match(results.static.content, /closed on Monday/);
	assert.match(results.scripted.error, /runs scripts, so content may load dynamically/);
});
