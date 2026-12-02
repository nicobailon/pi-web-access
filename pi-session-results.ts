// Shared Pi journal and result lifetime for the native extension and embedded MCP.
// No model/auth ownership belongs here; each host supplies the real Pi context.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clearCloneCache, releaseClonesUnusedSince, touchClones } from "./github-extract.ts";
import { holdResults, loadSessionResults, releaseResults, type StoredSearchData } from "./storage.ts";

/** Clones remain live while any session may still reference their paths. */
const liveInstances = new Map<object, number>();

export function createPiSessionResults(pi: Pick<ExtensionAPI, "appendEntry">) {
	const instance = {};
	const ownedResults = new Set<string>();
	function own(id: string): void {
		if (ownedResults.has(id)) return;
		ownedResults.add(id);
		holdResults([id]);
	}
	function close(): void {
		releaseResults(ownedResults);
		ownedResults.clear();
		liveInstances.delete(instance);
		if (liveInstances.size === 0) clearCloneCache();
		else releaseClonesUnusedSince(Math.min(...liveInstances.values()));
	}
	return {
		ownedResults,
		publish(data: StoredSearchData): void {
			own(data.id);
			pi.appendEntry("web-search-results", data);
		},
		start(ctx: ExtensionContext): void {
			close();
			liveInstances.set(instance, Date.now());
			const restored = loadSessionResults(ctx);
			for (const data of restored) own(data.id);
			touchClones(restored.flatMap(data => data.type === "fetch" ? (data.urls ?? data.urlMetadata ?? []).map(url => url.url) : []));
		},
		close,
	};
}
