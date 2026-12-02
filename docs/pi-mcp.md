# Embedded MCP with a live Pi session

`pi-web-access/pi-mcp` is an opt-in compiled library entry for an application that already owns a Pi session in the same process. It exports `createPiWebToolCore` and a Pi-aware wrapper of the transport-neutral `createMcpServer`. The ordinary `pi-web-access-mcp` command stays standalone: it has no Pi context and still rejects Pi-only authentication and page-answer mode.

Bind the core from the real session's `session_start` callback. Do not manufacture an ExtensionContext, spread it into a snapshot, or open another model/auth runtime for web tools. Pi contexts have live getters and become invalid when their runtime is disposed. New/resumed/forked runtimes need a new core.

```ts
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { createMcpServer, createPiWebToolCore } from 'pi-web-access/pi-mcp';

// The owning application supplies a transport connected to its intended client.
export function installWebMcp(pi: ExtensionAPI, openTransport: () => Promise<Transport>) {
  let core: ReturnType<typeof createPiWebToolCore> | undefined;
  let server: ReturnType<typeof createMcpServer> | undefined;
  pi.on('session_start', async (_event, context) => {
    core = createPiWebToolCore({ pi, context });
    server = createMcpServer(core, { name: 'session-web', version: '1.0.0' }, core.enabledToolNames);
    await server.connect(await openTransport());
  });
  pi.on('session_shutdown', async () => {
    await core?.close();
    await server?.close();
    core = undefined;
    server = undefined;
  });
}
```

This is not a new server command or a remote-auth delegation protocol. A stdio child does not inherit its parent's actual Pi context. For an in-process Pi MCP client, use its public `createMcpExtension({ createTransport })` hook. The official SDK's `InMemoryTransport.createLinkedPair()` can connect the server, but its callback-property interface is not Pi's subscription-based `McpTransport`: the host must adapt and validate parsed JSON-RPC messages, forward errors/close/cancellation, start the server asynchronously in `start()`, and supply a fresh transport/server for reconnects. Reuse the same session core across those reconnects. Do not install a second MCP extension or replace unrelated configured server transports.

## Contract

- The core lists only the four tools enabled by the operator's existing web configuration. It adds no provider, credential source, network listener or login/refresh owner.
- Existing search/fetch execution receives the actual context and therefore its model registry and provider authentication. The query goes to the configured search provider; the conversation transcript is not replayed or uploaded. A virtual model remains the actual selection; existing independent search-provider configuration may choose a physical model from that registry.
- Curator, summary workflows, UI commands, background agent turns and page-answer calls are not installed. `includeContent` waits for content. Existing browser-cookie consent and retrieval-only policy remain in force.
- Results use the same Pi journal/restore/release code as the native extension. Retrieval requires ownership on the active branch, not possession of a response ID. Tree changes cancel outstanding calls and restore that branch. Closing one core does not clear other live cores' results.
- Request, current Pi-turn and lifetime cancellation are combined. `close()` is idempotent, aborts and settles outstanding calls, and releases results. Await it before disposing the context and settling the owning ModelRuntime's native credential writes.
- Tool arguments still cross the existing MCP schema boundary. The `createMcpServer` exported by this entry admits explicit `provider: "kimi"` (including provider lists) for `web_search` and `source_check`, using the bound Pi registry for authentication. The standalone server still rejects explicit Kimi; neither entry accepts model/auth overrides or page-answer mode. The application owns any additional tenant policy, endpoint authentication, provider-override restrictions, per-call accounting and session lifecycle. A live context does not authorize hosted resale, cross-tenant use or unrestricted file access.

The compiled entry and declarations are included by `npm run build`. Pi packages remain host-provided optional peers; the standalone CLI does not import this entry or acquire Pi authentication.
