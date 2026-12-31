import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const extractUrl = new URL("../extract.ts", import.meta.url).href;

/** Runs extractContent on each HTML page of `{ name: html }` with a stubbed fetch and only the HTTP reader.
 * One child process reads them all, because config is read once per process; its timeout makes a page
 * that blocks extraction fail the test instead of hanging the suite. */
export function extractPages(pages) {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-web-access-pages-"));
	try {
		writeFileSync(join(agentDir, "web-search.json"), JSON.stringify({ fetchRouting: { providers: ["http"] } }));
		// Not an environment variable: Linux caps one at 128 KB.
		const pagesFile = join(agentDir, "pages.json");
		writeFileSync(pagesFile, JSON.stringify(pages));
		const child = spawnSync(process.execPath, ["--input-type=module"], {
			encoding: "utf8",
			timeout: 60_000,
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
