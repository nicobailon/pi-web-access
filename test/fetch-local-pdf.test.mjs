import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { makePdf } from "./pdf-fixture.mjs";

const envNames = ["PI_CODING_AGENT_DIR", "TMPDIR", "TMP", "TEMP"];
const previousEnv = new Map(envNames.map(name => [name, process.env[name]]));
const originalFetch = globalThis.fetch;
const root = await mkdtemp(join(tmpdir(), "pi-fetch-local-pdf-"));
for (const name of envNames) process.env[name] = root;
const configPath = join(root, "web-search.json");
const pdfPath = join(root, "annual report.pdf");
await writeFile(pdfPath, new Uint8Array(makePdf("Local PDF body.")));
const notesPath = join(root, "notes.txt");
await writeFile(notesPath, "plain text");

const { default: initializeExtension } = await import("../index.ts");
const { localFilePath } = await import("../video-extract.ts");
const tools = [];
initializeExtension({
	registerTool(tool) { tools.push(tool); },
	registerCommand() {},
	registerShortcut() {},
	on() {},
	appendEntry() {},
});
const fetchTool = tools.find(tool => tool.name === "fetch_content");
assert.ok(fetchTool);

async function writeConfig(pdf = {}) {
	await writeFile(configPath, JSON.stringify({ pdf: { provider: "unpdf", ...pdf } }));
}

function execute(params) {
	return fetchTool.execute("test-call", params, undefined, undefined, undefined);
}

beforeEach(async () => {
	await writeConfig();
	globalThis.fetch = async () => { throw new Error("Unexpected network request in local PDF test"); };
});

after(async () => {
	globalThis.fetch = originalFetch;
	for (const [name, value] of previousEnv) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	await rm(root, { recursive: true, force: true });
});

test("fetch_content reads a local PDF by absolute path, relative path, or file:// URL", async () => {
	const relativePath = relative(process.cwd(), pdfPath);
	const inputs = [pdfPath, relativePath.startsWith("..") ? relativePath : `./${relativePath}`, pathToFileURL(pdfPath).href];
	for (const url of inputs) {
		const result = await execute({ url });
		assert.equal(result.details.successful, 1, url);
		assert.match(result.content[0].text, /^PDF extracted and saved to: .+\n\n/, url);
		assert.match(result.content[0].text, /Local PDF body\./, url);
	}
});

test("local PDFs follow pdf.enabled and pdf.maxSizeMB, and missing or non-PDF files get a clear error", async () => {
	const errorText = async url => (await execute({ url })).content[0].text;

	await writeConfig({ enabled: false });
	assert.match(await errorText(pdfPath), /PDF extraction is disabled by pdf\.enabled/);

	await writeConfig({ maxSizeMB: 0.0001 });
	assert.match(await errorText(pdfPath), /PDF exceeds configured pdf\.maxSizeMB limit/);

	await writeConfig();
	assert.match(await errorText(join(root, "missing.pdf")), /Local file not found: .*missing\.pdf/);
	assert.match(await errorText(join(root, "missing.mp4")), /Local file not found: .*missing\.mp4/);
	assert.match(await errorText(notesPath), /Local files: only PDFs, and videos when video is enabled, can be read/);
});

test("local inputs include Windows drive-letter and UNC paths and decoded file:// URLs on any OS", () => {
	for (const path of ["C:\\docs\\report.pdf", "C:/docs/report.pdf", "\\\\server\\share\\report.pdf"]) {
		assert.equal(localFilePath(path), path);
	}
	assert.equal(localFilePath(pathToFileURL(pdfPath).href), pdfPath);
	assert.equal(localFilePath("https://example.com/report.pdf"), null);
	assert.equal(localFilePath("report.pdf"), null);
});

test("a file:// URL with a drive letter becomes a native Windows path", { skip: process.platform !== "win32" }, () => {
	assert.equal(localFilePath("file:///C:/docs/report.pdf"), "C:\\docs\\report.pdf");
});
