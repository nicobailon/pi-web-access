import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const extractUrl = new URL("../extract.ts", import.meta.url).href;
// The deadline covers the request and the body read; work after the body is in keeps its result.
const expected = {
	"body-timer": "deadline",
	"body-elapsed": "deadline",
	"import-timer": "content",
	"import-elapsed": "content",
	"html-processing": "content",
	"image-processing": "content",
	"caller-abort": "Aborted",
};
for (const [scenario, outcome] of Object.entries(expected)) {
	test(`direct extraction deadline: ${scenario} -> ${outcome}`, () => {
		const loader = `
			export async function resolve(s, c, next) {
				if (s === "linkedom") {
					const real = await next(s, c);
					const source = 'export * from ' + JSON.stringify(real.url) + '; globalThis.paused(); await globalThis.gate;';
					return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
				}
				if (s === "turndown") {
					const real = await next(s, c);
					const source = 'import Real from ' + JSON.stringify(real.url) + '; export default class extends Real { turndown(html) { const result = super.turndown(html); globalThis.processing(); return result; } }';
					return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
				}
				if (s === "@earendil-works/pi-coding-agent") {
					return { url: "data:text/javascript," + encodeURIComponent('export async function resizeImage() { globalThis.processing(); return { width: 1, height: 1, data: "AA==", mimeType: "image/png" }; }'), shortCircuit: true };
				}
				return next(s, c);
			}
		`;
		const child = spawnSync(process.execPath, ["--input-type=module"], {
			encoding: "utf8", timeout: 10_000,
			input: `
				import assert from "node:assert/strict";
				import { register } from "node:module";
				import { mock } from "node:test";
				import { mkdtemp, writeFile, rm } from "node:fs/promises";
				import { tmpdir } from "node:os";
				import { join } from "node:path";
				register("data:text/javascript," + encodeURIComponent(${JSON.stringify(loader)}), import.meta.url);
				const root = await mkdtemp(join(tmpdir(), "extract-cold-deadline-"));
				process.env.PI_CODING_AGENT_DIR = root;
				await writeFile(join(root, "web-search.json"), JSON.stringify({ fetch: { timeout: 0.1 }, fetchRouting: { providers: ["http"] } }));
				const scenario = ${JSON.stringify(scenario)};
				const outcome = ${JSON.stringify(outcome)};
				const image = scenario === "image-processing" || scenario === "caller-abort";
				const page = '<html><head><title>Article</title></head><body><article><h1>Article</h1><p>' + 'A useful article with enough readable text for successful extraction. '.repeat(30) + '</p></article></body></html>';
				let bodyController;
				const body = !scenario.startsWith("body") ? page : new ReadableStream({
					start(c) { bodyController = c; c.enqueue(new TextEncoder().encode(page.slice(0, 40))); },
					async pull(c) { globalThis.paused(); await globalThis.gate; c.enqueue(new TextEncoder().encode(page.slice(40))); c.close(); },
				});
				globalThis.fetch = async (_url, { signal }) => {
					signal.addEventListener("abort", () => bodyController?.error(signal.reason));
					return new Response(image ? "image" : body, { headers: { "content-type": image ? "image/png" : "text/html" } });
				};
				const { extractContent } = await import(${JSON.stringify(extractUrl)});
				const started = new Promise(resolve => { globalThis.paused = resolve; });
				let release;
				globalThis.gate = new Promise(resolve => { release = resolve; });
				const controller = new AbortController();
				globalThis.processing = () => {
					if (scenario.endsWith("processing") || scenario === "caller-abort") mock.timers.setTime(101);
					if (scenario === "caller-abort") controller.abort();
				};
				mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
				try {
					const pending = extractContent("https://example.com/article", controller.signal, { lookup: async () => [{ address: "93.184.216.34", family: 4 }] });
					if (!image) {
						await started;
						if (scenario.endsWith("-timer")) mock.timers.tick(100);
						if (scenario.endsWith("-elapsed")) mock.timers.setTime(101);
						// body-timer stays stalled: only the deadline aborting the request can end it.
						if (scenario !== "body-timer") release();
					}
					const result = await pending;
					if (outcome === "content") {
						assert.equal(result.error, null, JSON.stringify(result));
						if (image) assert.equal(result.thumbnail?.mimeType, "image/png");
						else assert.match(result.content, /A useful article/);
					} else {
						if (outcome === "Aborted") assert.equal(result.error, "Aborted");
						else assert.ok(result.error?.startsWith("The operation was aborted."), JSON.stringify(result));
						assert.equal(result.content, "");
						assert.equal(result.thumbnail, undefined);
					}
				} finally {
					mock.timers.reset();
					await rm(root, { recursive: true, force: true });
				}
			`,
		});
		assert.equal(child.status, 0, `${child.error ?? ""}\n${child.stderr}`);
	});
}
