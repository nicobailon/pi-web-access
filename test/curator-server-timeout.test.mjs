import assert from "node:assert/strict";
import { access, unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";

const curatorPageShim = new URL("../curator-page.js", import.meta.url);
let wroteCuratorPageShim = false;

const TEST_TIMEOUT_MS = 8000;

async function loadServer() {
	try {
		await access(curatorPageShim);
	} catch {
		await writeFile(
			curatorPageShim,
			'export { generateCuratorPage } from "./curator-page.ts";\n',
			"utf8",
		);
		wroteCuratorPageShim = true;
	}

	return import(`../curator-server.ts?test=${Date.now()}`);
}

after(async () => {
	if (!wroteCuratorPageShim) return;
	await unlink(curatorPageShim).catch(() => {});
});

function baseOptions(timeout = 1) {
	return {
		queries: ["test query"],
		sessionToken: "test-token",
		timeout,
		availableProviders: { all: true, openai: false, brave: false, parallel: false, tinyfish: false, searchinfinity: false, querit: false, tavily: false, searxng: false, perplexity: false, exa: true, gemini: false, kimi: false, anysearch: false },
		defaultProvider: "exa",
		searchProvider: "exa",
		summaryModels: [],
		defaultSummaryModel: null,
	};
}

function baseCallbacks(resolveCancel) {
	return {
		onSubmit: () => {},
		onCancel: resolveCancel,
		onProviderChange: () => {},
		onAddSearch: async () => [{ answer: "", results: [], provider: "exa" }],
		onAddSearchResults: () => {},
		onSummarize: async () => ({
			summary: "",
			meta: { model: null, durationMs: 0, tokenEstimate: 0, fallbackUsed: true },
		}),
		onRewriteQuery: async (query) => query,
	};
}

function withTimeout(promise, label) {
	return Promise.race([
		promise,
		new Promise((_, reject) => {
			setTimeout(() => reject(new Error(`${label} timed out`)), TEST_TIMEOUT_MS);
		}),
	]);
}

async function readEventStreamUntil(response, marker, label) {
	assert.equal(response.status, 200);
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	try {
		await withTimeout((async () => {
			while (!text.includes(marker)) {
				const chunk = await reader.read();
				if (chunk.done) break;
				text += decoder.decode(chunk.value, { stream: true });
			}
		})(), label);
	} finally {
		await reader.cancel().catch(() => {});
	}
	return text;
}

test("curator times out when searches finish but no browser connects", async () => {
	const { startCuratorServer } = await loadServer();
	let resolveCancel;
	const cancelPromise = new Promise((resolve) => { resolveCancel = resolve; });
	const handle = await startCuratorServer(baseOptions(1), baseCallbacks(resolveCancel));

	try {
		handle.pushResult(0, { answer: "answer", results: [], provider: "exa" });
		handle.searchesDone();

		const reason = await withTimeout(cancelPromise, "no-browser timeout");
		assert.equal(reason, "timeout");
	} finally {
		handle.close();
	}
});

test("curator replays search events after SSE reconnect", async () => {
	const { startCuratorServer } = await loadServer();
	const handle = await startCuratorServer(baseOptions(20), baseCallbacks(() => {}));

	try {
		const eventsUrl = new URL("/events", handle.url);
		eventsUrl.searchParams.set("session", "test-token");
		const firstResponse = await fetch(eventsUrl);
		assert.equal(firstResponse.status, 200);

		handle.pushResult(0, { answer: "answer", results: [], provider: "exa" });
		await firstResponse.body.cancel().catch(() => {});

		const secondResponse = await fetch(eventsUrl);
		const body = await readEventStreamUntil(secondResponse, "event: result", "sse replay");
		assert.match(body, /event: result/);
		assert.match(body, /"answer":"answer"/);
	} finally {
		handle.close();
	}
});

test("curator add-search indexes do not collide with reserved initial provider results", async () => {
	const { startCuratorServer } = await loadServer();
	const handle = await startCuratorServer({
		...baseOptions(20),
		queries: ["initial one", "initial two"],
		initialResultIndexCapacity: 6,
	}, baseCallbacks(() => {}));

	try {
		const searchResponse = await fetch(new URL("/search", handle.url), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token: "test-token", query: "added search" }),
		});
		assert.equal(searchResponse.status, 200);
		const added = await searchResponse.json();
		assert.equal(added.queryIndex, 6);

		// Index 2 is a later provider result for the first initial query. Before
		// reserving the initial range, the added search also received index 2.
		handle.pushResult(2, {
			query: "initial one",
			slotIndex: 0,
			answer: "late provider answer",
			results: [],
			provider: "brave",
		});
		handle.searchesDone();

		const eventsUrl = new URL("/events", handle.url);
		eventsUrl.searchParams.set("session", "test-token");
		const events = await readEventStreamUntil(await fetch(eventsUrl), "event: done", "reserved-index replay");
		assert.match(events, /"query":"initial one"[\s\S]*"queryIndex":2/);
	} finally {
		handle.close();
	}
});

test("curator submit rejects contradictory summary metadata", async () => {
	const { startCuratorServer } = await loadServer();
	const handle = await startCuratorServer(baseOptions(20), baseCallbacks(() => {}));

	try {
		for (const summaryMeta of [
			{ model: null, durationMs: 0, tokenEstimate: 0, fallbackUsed: false, phase: "deterministic-fallback" },
			{ model: "model", durationMs: 0, tokenEstimate: 0, fallbackUsed: true, phase: "summary-model" },
		]) {
			const response = await fetch(new URL("/submit", handle.url), {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ token: "test-token", selected: [], summaryMeta }),
			});
			assert.equal(response.status, 400);
			assert.deepEqual(await response.json(), { ok: false, error: "Invalid summaryMeta" });
		}
	} finally {
		handle.close();
	}
});

test("curator assigns one selectable result index per provider", async () => {
	const { startCuratorServer } = await loadServer();
	const indexedEntries = [];
	let summarySelection = [];
	const callbacks = baseCallbacks(() => {});
	callbacks.onAddSearch = async () => [
		{
			answer: "Exa answer",
			results: [{ title: "Exa", url: "https://example.com/exa", domain: "example.com" }],
			provider: "exa",
		},
		{
			answer: "Brave answer",
			results: [{ title: "Brave", url: "https://example.com/brave", domain: "example.com" }],
			provider: "brave",
		},
	];
	callbacks.onAddSearchResults = (entries) => indexedEntries.push(...entries);
	callbacks.onSummarize = async (selected) => {
		summarySelection = selected;
		return {
			summary: "Combined summary",
			meta: { model: null, durationMs: 0, tokenEstimate: 0, fallbackUsed: true },
		};
	};

	const handle = await startCuratorServer(baseOptions(20), callbacks);
	try {
		const searchResponse = await fetch(new URL("/search", handle.url), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token: "test-token", query: "combined query", provider: "all" }),
		});
		assert.equal(searchResponse.status, 200);
		const searchBody = await searchResponse.json();
		assert.deepEqual(searchBody.entries.map(entry => entry.provider), ["exa", "brave"]);
		assert.deepEqual(searchBody.entries.map(entry => entry.queryIndex), [1, 2]);
		assert.deepEqual(indexedEntries.map(entry => entry.queryIndex), [1, 2]);

		const summarizeResponse = await fetch(new URL("/summarize", handle.url), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token: "test-token", selected: [1, 2] }),
		});
		assert.equal(summarizeResponse.status, 200);
		assert.deepEqual(summarySelection, [1, 2]);
	} finally {
		handle.close();
	}
});

test("curator offers an available custom provider as a button and accepts it", async () => {
	const { startCuratorServer } = await loadServer();
	const providerChanges = [];
	const searchedWith = [];
	const callbacks = baseCallbacks(() => {});
	callbacks.onProviderChange = (provider) => providerChanges.push(provider);
	callbacks.onAddSearch = async (_query, provider) => {
		searchedWith.push(provider);
		return [{ answer: "", results: [], provider }];
	};
	const options = baseOptions(20);
	const handle = await startCuratorServer({
		...options,
		availableProviders: { ...options.availableProviders, customProviders: ["serper"] },
		defaultProvider: "serper",
		searchProvider: "serper",
	}, callbacks);
	try {
		const page = await (await fetch(handle.url)).text();
		assert.match(page, /data-provider="serper"[^>]*>serper<\/button>/);
		const post = (path, body) => fetch(new URL(path, handle.url), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token: "test-token", ...body }),
		});
		assert.equal((await post("/provider", { provider: "serper" })).status, 200);
		assert.equal((await post("/search", { query: "q", provider: "serper" })).status, 200);
		assert.equal((await post("/provider", { provider: "nosuch" })).status, 400);
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(providerChanges, ["serper"]);
		assert.deepEqual(searchedWith, ["serper"]);
	} finally {
		handle.close();
	}
});

test("curator heartbeat timeout finalizes connected idle browser sessions", async () => {
	const { startCuratorServer } = await loadServer();
	let resolveCancel;
	const cancelPromise = new Promise((resolve) => { resolveCancel = resolve; });
	const handle = await startCuratorServer(baseOptions(20), baseCallbacks(resolveCancel));

	try {
		await fetch(handle.url);
		handle.pushResult(0, { answer: "answer", results: [], provider: "exa" });
		handle.searchesDone();

		const response = await fetch(new URL("/heartbeat", handle.url), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token: "test-token", idleMs: 21000, timeoutSec: 20 }),
		});
		assert.equal(response.status, 200);

		const reason = await withTimeout(cancelPromise, "idle heartbeat timeout");
		assert.equal(reason, "timeout");
	} finally {
		handle.close();
	}
});

test("curator state replay keeps current results and compacts superseded history", async () => {
	const { startCuratorServer } = await loadServer();
	const handle = await startCuratorServer(baseOptions(20), baseCallbacks(() => {}));

	try {
		for (let i = 0; i < 205; i++) {
			handle.pushResult(i, { answer: `answer ${i}`, results: [], provider: "exa", query: `query ${i}` });
		}
		handle.pushError(0, "updated", "exa", { query: "query 0" });

		const response = await fetch(new URL("/state?session=test-token", handle.url));
		assert.equal(response.status, 200);
		const body = await response.json();
		assert.equal(body.events.length, 205);
		assert.equal(body.events[0].event, "search-error");
		assert.equal(body.events[0].data.queryIndex, 0);
		assert.equal(body.events[204].data.queryIndex, 204);
	} finally {
		handle.close();
	}
});

test("time spent waiting for searches does not use up the review countdown", async () => {
	const { startCuratorServer } = await loadServer();
	let cancelReason = null;
	const handle = await startCuratorServer(baseOptions(20), baseCallbacks((reason) => { cancelReason = reason; }));

	try {
		await fetch(new URL("/heartbeat", handle.url), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token: "test-token", idleMs: 21000, timeoutSec: 20 }),
		});
		handle.pushResult(0, { answer: "answer", results: [], provider: "exa" });
		handle.searchesDone();
		// Idle sessions are checked every second.
		await new Promise((resolve) => setTimeout(resolve, 1500));
		assert.equal(cancelReason, null);
	} finally {
		handle.close();
	}
});

test("a reloaded curator page gets the searches the user added", async () => {
	const { startCuratorServer } = await loadServer();
	const callbacks = baseCallbacks(() => {});
	callbacks.onAddSearch = async (query) => {
		if (query === "broken") throw new Error("search failed");
		return [{ answer: "added answer", results: [], provider: "exa" }];
	};
	const handle = await startCuratorServer(baseOptions(20), callbacks);

	try {
		for (const query of ["added", "broken"]) {
			await fetch(new URL("/search", handle.url), {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ token: "test-token", query }),
			});
		}
		const { events } = await (await fetch(new URL("/state?session=test-token", handle.url))).json();
		assert.deepEqual(events.map(({ event, data }) => [event, data.query, data.answer, data.error]), [
			["result", "added", "added answer", undefined],
			["search-error", "broken", "", "search failed"],
		]);
	} finally {
		handle.close();
	}
});

test("an added search that finishes after the page reloaded reaches the new page", async () => {
	const { startCuratorServer } = await loadServer();
	const callbacks = baseCallbacks(() => {});
	let finishSearch;
	callbacks.onAddSearch = () => new Promise((resolve) => { finishSearch = resolve; });
	const handle = await startCuratorServer(baseOptions(20), callbacks);

	try {
		handle.searchesDone();
		const search = fetch(new URL("/search", handle.url), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token: "test-token", query: "added" }),
		});
		const newPage = await fetch(new URL("/events?session=test-token", handle.url));
		while (!finishSearch) await new Promise((resolve) => setTimeout(resolve, 10));
		finishSearch([{ answer: "late answer", results: [], provider: "exa" }]);
		await search;
		const events = await readEventStreamUntil(newPage, "late answer", "late added search");
		assert.match(events, /event: done[\s\S]*event: result\n.*late answer/);
	} finally {
		handle.close();
	}
});

test("curator state replay keeps all-provider entries that share one slot", async () => {
	const { startCuratorServer } = await loadServer();
	const handle = await startCuratorServer(baseOptions(20), baseCallbacks(() => {}));

	try {
		handle.pushResult(0, { answer: "exa answer", results: [], provider: "exa", query: "query", slotIndex: 0 });
		handle.pushResult(1, { answer: "brave answer", results: [], provider: "brave", query: "query", slotIndex: 0 });

		const response = await fetch(new URL("/state?session=test-token", handle.url));
		assert.equal(response.status, 200);
		const body = await response.json();
		assert.deepEqual(body.events.map((event) => event.data.provider), ["exa", "brave"]);
		assert.deepEqual(body.events.map((event) => event.data.queryIndex), [0, 1]);
		assert.deepEqual(body.events.map((event) => event.data.slotIndex), [0, 0]);
	} finally {
		handle.close();
	}
});

test("curator exposes and signals approve remaining searches for this prompt", async () => {
	const { startCuratorServer } = await loadServer();
	let resolveSubmit;
	const submitPromise = new Promise((resolve) => { resolveSubmit = resolve; });
	const callbacks = baseCallbacks(() => {});
	callbacks.onSubmit = resolveSubmit;
	const handle = await startCuratorServer(baseOptions(20), callbacks);

	try {
		const pageResponse = await fetch(handle.url);
		assert.equal(pageResponse.status, 200);
		assert.match(await pageResponse.text(), /Approve \+ auto-summary remaining searches for this prompt/);

		const response = await fetch(new URL("/submit", handle.url), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				token: "test-token",
				selected: [0],
				summary: "Approved draft",
				autoApproveRemainingSearches: true,
			}),
		});
		assert.equal(response.status, 200);
		const payload = await withTimeout(submitPromise, "approve remaining submit");
		assert.equal(payload.summary, "Approved draft");
		assert.equal(payload.autoApproveRemainingSearches, true);
	} finally {
		handle.close();
	}
});
