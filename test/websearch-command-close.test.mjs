import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const configDir = await mkdtemp(join(tmpdir(), "pi-web-access-websearch-close-"));
await writeFile(join(configDir, "web-search.json"), JSON.stringify({ provider: "brave", autoOpenBrowser: false }));
const previous = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, BRAVE_API_KEY: process.env.BRAVE_API_KEY };
process.env.PI_CODING_AGENT_DIR = configDir;
process.env.BRAVE_API_KEY = "brave-test-key";
const originalFetch = globalThis.fetch;
after(() => {
	globalThis.fetch = originalFetch;
	for (const [key, value] of Object.entries(previous)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});
const { default: initializeExtension } = await import("../index.ts");

function startSession() {
	const commands = new Map();
	const handlers = new Map();
	const notices = [];
	initializeExtension({
		registerTool() {},
		registerCommand(name, command) { commands.set(name, command); },
		registerShortcut() {},
		on(event, handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
		appendEntry() {},
		sendMessage() {},
	});
	const ctx = {
		hasUI: true,
		model: undefined,
		modelRegistry: { getAvailable: () => [], find: () => undefined },
		scopedModels: [],
		sessionManager: { getBranch: () => [] },
		ui: { setWidget() {}, notify: (message) => notices.push(message) },
	};
	const emit = async (event) => {
		for (const handler of handlers.get(event) ?? []) await handler({ type: event }, ctx);
	};
	return { emit, notices, websearch: (args) => commands.get("websearch").handler(args, ctx) };
}

test("ending the session cancels the searches /websearch still has running", async () => {
	let cancelled;
	let searching;
	const wasCancelled = new Promise((resolve) => { cancelled = resolve; });
	const isSearching = new Promise((resolve) => { searching = resolve; });
	globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
		init.signal.addEventListener("abort", () => { cancelled(true); reject(new Error("Aborted")); }, { once: true });
		searching();
	});
	const session = startSession();
	await session.emit("session_start");
	await session.websearch("cats");
	await isSearching;

	await session.emit("session_shutdown");
	assert.equal(await Promise.race([wasCancelled, new Promise((resolve) => setTimeout(resolve, 2000, false))]), true);
});

test("/websearch does not open a curator for a session that ended while it was starting", async () => {
	globalThis.fetch = async () => Response.json({ web: { results: [] } });
	const session = startSession();
	await session.emit("session_start");
	const starting = session.websearch("cats");
	await session.emit("session_shutdown");
	await starting;
	assert.equal(session.notices.some((message) => message.includes("http://")), false);
});
