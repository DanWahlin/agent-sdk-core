# Agent SDK Core

<p align="center">
  <img src="images/logo.png" alt="agent-sdk-core logo" width="400">
</p>

## What is agent-sdk-core?

A shared TypeScript package that provides a unified interface for working with AI coding agent SDKs — GitHub Copilot, Claude Code, OpenAI Codex, OpenCode, Hermes Agent, OpenClaw, and Grok. Instead of writing separate integration code for each SDK in every project, this package gives you one consistent API for creating agent sessions, streaming events, and managing connections.

## Why use it?

Each AI coding agent SDK has its own API patterns:
- **Copilot** uses event subscriptions with `session.on(callback)` + `sendAndWait()`
- **Claude Code** uses async generators with `for await (const msg of query(...))`
- **Codex** uses threaded streams with `thread.runStreamed()`
- **OpenCode** uses an HTTP client/server model with REST sessions + SSE event streaming
- **Hermes Agent** uses the Agent Client Protocol over a spawned Hermes ACP process
- **OpenClaw** uses the Agent Client Protocol over `openclaw acp`; the direct Gateway WebSocket provider remains available as `OpenClawGatewayProvider`
- **Grok** uses the Agent Client Protocol over `grok agent --model <model> stdio`

This package normalizes all providers into a single `AgentProvider` / `AgentSession` interface with a unified `AgentEvent` stream. You write your event handling once, and it works with any agent.

It also provides optional utilities that most agent-powered apps need: WebSocket server/client helpers with heartbeat and reconnection, a progress aggregator for TTS-friendly summaries, and agent CLI detection.

Currently used by three projects: [copilot-kanban-agent](https://github.com/DanWahlin/copilot-kanban-board), agentmic, and zingit.

## Features

- **Unified Provider Interface** — Single `AgentProvider`/`AgentSession` API that works across Copilot, Claude Code, Codex, OpenCode, Hermes, OpenClaw, and Grok
- **Rich Event Stream** — 11 granular `AgentEvent` types (thinking, output, command, command_output, file_read, file_write, file_edit, tool_call, test_result, error, complete) with metadata for files, diffs, commands, replacement deltas, and test results
- **Session Resume** — Continue previous agent sessions via `resumeSessionId` (Copilot `resumeSession()`, Codex `resumeThread()`, Claude `resume` option, OpenCode `session.get()`)
- **Image/Attachment Support** — Pass screenshots, inline binary payloads, and files via a unified `AgentAttachment` type on both `execute()` and `send()` calls. Copilot accepts native blob/file attachments, Claude accepts native image blocks, Codex accepts local image inputs, and Hermes/OpenClaw/Grok ACP accept images plus file/blob resources. Config-level attachments merge with first-call per-message attachments.
- **Middleware Hooks** — Inject `onPreToolUse` (e.g., worktree path rewriting) and `onPermissionRequest` (e.g., tool deny-lists) without modifying provider code
- **Agent Detection** — `detectAgents()` checks which CLI tools are installed and available on the system
- **Progress Aggregator** — Batches events over a configurable interval and produces TTS-friendly summaries ("Reading 3 files", "All 5 tests passing")
- **WebSocket Server Utilities** — `createWSServer()` factory with heartbeat ping/pong, `broadcast()` to all clients, configurable path and payload limits
- **WebSocket Client** — `WSClient` class with exponential backoff reconnection, offline message queue, listener-based pub/sub with auto-cleanup
- **Generic WSMessage Envelope** — `WSMessage<T>` typed generic that each consumer extends with its own message vocabulary
- **Tool Classification** — Shared `classifyToolKind()` maps SDK tool names to granular event types across all providers
- **Peer Dependencies** — SDKs are optional peer deps — install only the agents you use

## How to use it

1. **Install the package** and whichever SDK peer dependencies you need (`@github/copilot-sdk`, `@anthropic-ai/claude-agent-sdk`, `@openai/codex-sdk`, `@opencode-ai/sdk`; `ws` is only needed for `OpenClawGatewayProvider`)
2. **Detect available agents** — call `detectAgents()` at startup to discover which CLIs are installed on the system
3. **Create a provider** — instantiate `CopilotProvider`, `ClaudeProvider`, `CodexProvider`, `OpenCodeProvider`, `HermesProvider`, `OpenClawProvider`, or `GrokProvider` with optional config, then call `provider.start()`
4. **Create a session** — call `provider.createSession()` with a `contextId`, `workingDirectory`, `systemPrompt`, and an `onEvent` callback that receives the unified `AgentEvent` stream
5. **Execute a prompt** — call `session.execute(prompt)` which streams events through your callback as the agent works (thinking, file reads/writes, commands, output, etc.)
6. **Handle events** — your `onEvent` callback receives typed `AgentEvent` objects that you route to your UI — render them in a panel, accumulate as text, broadcast via WebSocket, whatever your app needs
7. **Optionally send follow-ups** — call `session.send(message)` to continue the conversation without creating a new session. Both `execute()` and `send()` accept an optional `attachments` parameter for per-message images/files.
8. **Optionally use ProgressAggregator** — feed events into it to get batched TTS-friendly summaries like "Modified 3 files, all tests passing"
9. **Optionally use WSClient/createWSServer** — set up WebSocket infrastructure with built-in heartbeat, reconnection, and message queuing
10. **Clean up** — call `session.destroy()` then `provider.stop()` when done

## Installation

```bash
npm install @codewithdan/agent-sdk-core
```

Providers are individually optional — install only the SDKs you use:

```bash
# For Copilot
npm install @github/copilot-sdk

# For Claude Code
npm install @anthropic-ai/claude-agent-sdk

# For Codex
npm install @openai/codex-sdk

# For OpenCode
npm install @opencode-ai/sdk

# For OpenClaw ACP bridge support
# Requires the `openclaw` CLI on PATH. No extra peer dependency needed.

# For Grok ACP support
# Requires the `grok` CLI on PATH. No extra peer dependency needed.

# Optional: for direct OpenClaw Gateway WebSocket support via OpenClawGatewayProvider
npm install ws
```

### npm workspaces and optional peer dependencies

Provider SDK packages are optional peer dependencies. They must be installed where Node can resolve them from `@codewithdan/agent-sdk-core`, not merely somewhere else in the monorepo.

This matters in npm workspaces because hoisting can put `@codewithdan/agent-sdk-core` at the workspace root while a provider SDK lands inside an app workspace. In that shape, `new CodexProvider().start()` can fail with a package-resolution error even though the app workspace lists `@openai/codex-sdk`.

Rule of thumb: install each provider SDK in the same package/workspace scope that resolves `@codewithdan/agent-sdk-core`.

```bash
# If agent-sdk-core is hoisted to the monorepo root, run this from the repo root:
npm install @codewithdan/agent-sdk-core @openai/codex-sdk

# If only a workspace package installs agent-sdk-core, install the peer in that same workspace:
npm install @codewithdan/agent-sdk-core @openai/codex-sdk -w packages/server
```

If a peer is missing or installed in the wrong workspace, provider startup now reports a targeted message such as:

```text
Codex provider requires optional peer dependency @openai/codex-sdk, but it is not resolvable from @codewithdan/agent-sdk-core. Install @openai/codex-sdk in the same package/workspace scope where @codewithdan/agent-sdk-core is resolved.
```

## Quick Start

```typescript
import { CopilotProvider, detectAgents } from '@codewithdan/agent-sdk-core';

// Check which agents are available
const agents = await detectAgents();
console.log(agents); // [{ name: 'copilot', available: true, ... }, ...]

// Create and use a provider
const provider = new CopilotProvider();
await provider.start();

const session = await provider.createSession({
  contextId: 'my-task-1',
  workingDirectory: '/path/to/project',
  systemPrompt: 'You are a helpful coding assistant.',
  onEvent: (event) => {
    console.log(event.type, event.content);
    // thinking, output, command, file_read, file_write, error, complete, ...
  },
});

const result = await session.execute('Fix the failing tests');
console.log(result.status); // 'complete' or 'failed'

// Send follow-up with an image attachment
await session.send('Now fix this CSS issue too', [
  { type: 'base64_image', data: screenshotBase64, mediaType: 'image/png', displayName: 'bug-screenshot.png' },
]);

await session.destroy();
await provider.stop();
```

## Package Structure

```
@codewithdan/agent-sdk-core
├── types/          # Event types, provider interfaces, WS message envelope
├── providers/      # Copilot, Claude, Codex, OpenCode, Hermes, OpenClaw, Grok providers + detection + ProgressAggregator
└── ws/             # WebSocket server and client utilities
```

### Subpath Imports

```typescript
// Everything
import { CopilotProvider, AgentEvent, WSClient } from '@codewithdan/agent-sdk-core';

// Types only (no runtime code)
import type { AgentEvent, WSMessage } from '@codewithdan/agent-sdk-core/types';

// Providers only
import { ClaudeProvider } from '@codewithdan/agent-sdk-core/providers';

// WebSocket utilities only
import { WSClient, createWSServer } from '@codewithdan/agent-sdk-core/ws';
```

## Event Types

Providers emit `AgentEvent` objects with 11 granular event types:

| Type | Description |
|------|-------------|
| `thinking` | Agent reasoning / intent |
| `output` | General text output |
| `command` | Command or tool started |
| `command_output` | Command execution result |
| `file_read` | Agent read a file |
| `file_write` | Agent wrote/modified a file |
| `file_edit` | Alias — consumers that don't distinguish read/write |
| `tool_call` | Generic tool invocation |
| `test_result` | Test execution results |
| `error` | Error occurred |
| `complete` | Agent finished |

Each event includes:

```typescript
interface AgentEvent {
  id: string;           // UUID
  contextId: string;    // Consumer-defined (taskId, runId, etc.)
  type: AgentEventType;
  content: string;
  timestamp: number;
  metadata?: {
    file?: string;
    command?: string;
    diff?: string;
    agentType?: 'copilot' | 'claude' | 'codex' | 'opencode' | 'hermes' | 'openclaw' | 'grok';
    duration?: number;
    error?: string;
    testsPassing?: number;
    testsFailing?: number;
    replace?: boolean; // output delta replaces prior text snapshot instead of appending
  };
}
```

## Providers

### CopilotProvider

```typescript
const provider = new CopilotProvider({
  model: 'claude-opus-4-20250514',  // optional, defaults to env COPILOT_MODEL
  deniedTools: 'dangerous_tool',     // optional, comma-separated deny list
});
```

Features: streaming events, session resume, native blob attachments for inline base64 image/binary payloads, file path attachments, worktree path rewriting hooks, permission deny-list, spinner filtering.

### ClaudeProvider

```typescript
const provider = new ClaudeProvider({
  model: 'claude-opus-4-20250514',  // optional, defaults to env CLAUDE_MODEL
});
```

Features: async generator streaming, multimodal image support (base64), query lock for concurrency, session resume.

### CodexProvider

```typescript
const provider = new CodexProvider({
  model: 'gpt-5.2-codex',  // optional, defaults to env CODEX_MODEL
});
```

Features: thread-based sessions, thread resume, local image input, structured file change events, AbortController.

### OpenCodeProvider

```typescript
const provider = new OpenCodeProvider({
  model: 'anthropic/claude-sonnet-4-20250514',  // optional, defaults to env OPENCODE_MODEL
  baseUrl: 'http://localhost:4096',              // optional, connect to existing server
  hostname: '127.0.0.1',                         // optional, for embedded server
  port: 4096,                                    // optional, for embedded server
});
```

The `model` option uses a `providerID/modelID` format (e.g., `anthropic/claude-sonnet-4-20250514`, `openai/gpt-4o`). This matches OpenCode's native model identifier format.

**Modes:**
- **Embedded server** (default) — `start()` launches an OpenCode server process and connects a client to it. Best for self-contained usage.
- **Connect to existing** — pass `baseUrl` to connect to an already-running `opencode serve` instance. Useful for shared or long-lived servers.

Features: HTTP client/server architecture, REST session management, real-time SSE event streaming, session resume, system prompt injection, structured error reporting.

### HermesProvider

```typescript
const provider = new HermesProvider({
  command: 'hermes',      // optional, defaults to env HERMES_COMMAND or "hermes"
  acceptHooks: true,      // optional, auto-approve Hermes shell hooks for headless ACP startup
});
```

Features: Agent Client Protocol integration, session resume, image/file/blob attachments, permission hooks, safe environment forwarding, process cleanup.

### OpenClawProvider

```typescript
const provider = new OpenClawProvider({
  command: 'openclaw',                  // optional, defaults to env OPENCLAW_COMMAND or "openclaw"
  gatewayUrl: 'ws://127.0.0.1:18789',   // optional, forwarded to `openclaw acp --url`
  gatewayToken: process.env.OPENCLAW_GATEWAY_TOKEN, // optional, passed through env only
  sessionKey: 'agentmic',               // optional, forwarded to `openclaw acp --session`
});
```

Features: Agent Client Protocol integration through `openclaw acp`, session resume, image/file/blob attachments, permission hooks, safe environment forwarding, process cleanup, and compatibility aliases for the old Gateway option names (`url`, `token`, `password`). Secrets are passed via child environment variables or token/password files, not process arguments.

Use `OpenClawGatewayProvider` only when you need direct Gateway protocol features that ACP intentionally hides, such as `chat.history`, signed device identity auth, replacement-delta metadata, or low-level Gateway run-id diagnostics. The Gateway provider remains exported but is no longer the default `OpenClawProvider` path.

### GrokProvider

```typescript
const provider = new GrokProvider({
  command: 'grok',     // optional, defaults to GROK_COMMAND, GROK_BIN, or "grok"
  model: 'grok-4.5',   // optional, defaults to GROK_MODEL or "grok-4.5"
  env: {               // optional; only safe base, GROK_*, and XAI_* variables are forwarded
    XAI_API_KEY: process.env.XAI_API_KEY,
  },
});
```

Features: Agent Client Protocol integration through `grok agent --model <model> stdio`, session resume, image/file/blob attachments, fail-closed permission hooks, safe environment forwarding, and process cleanup. Tool permissions are denied unless `onPermissionRequest` explicitly approves them; the provider does not pass Grok's global `--always-approve` flag.

### Session Config

All providers accept the same `AgentSessionConfig`:

```typescript
const session = await provider.createSession({
  contextId: 'unique-id',           // Required
  workingDirectory: '/path',         // Required
  systemPrompt: 'instructions',     // Required
  onEvent: (event) => {},           // Required — receives AgentEvent stream
  repoPath: '/original/repo',       // Optional — for worktree rewriting
  resumeSessionId: 'prev-session',  // Optional — resume prior session
  attachments: [{                   // Optional — images/files
    type: 'base64_image',
    data: '...',
    mediaType: 'image/png',
  }],
  hooks: {                          // Optional — middleware injection
    onPreToolUse: (input) => input,
    onPermissionRequest: async (req) => ({ kind: 'approved' }), // may return a Promise
  },
  model: 'claude-sonnet-4-20250514', // Optional — model for this session only
  effort: 'high',                    // Optional — 'low' | 'medium' | 'high'
  mcpServers: {                      // Optional — remote MCP servers for this session
    docs: { type: 'http', url: 'http://localhost:3000/mcp' },
  },
  permissions: 'ask',                // Optional — 'ask' | 'auto' (Claude only) | 'bypass'
});
```

Claude, Copilot, and the ACP providers await `onPermissionRequest`. Claude sends its permission prompts in the Copilot request shape: `kind: 'shell'` with `fullCommandText` and the absolute `possiblePaths` the command names, `kind: 'write'` or `'read'` with `path`. ACP requests carry the tool call `title` and `paths`. Without the hook, Claude denies the prompt.

For inline binary payloads, pass `type: 'base64_blob'` with any valid MIME type, for example `application/pdf` or `application/octet-stream`. Copilot forwards these as native blobs. Hermes, OpenClaw, and Grok ACP convert them into embedded ACP resources. These ACP providers also accept `type: 'file'` attachments inside the configured working directory and convert them into embedded resources, while `local_image` is converted into an ACP image block.

## ProgressAggregator

Batches events into human-readable summaries for TTS or status displays:

```typescript
import { ProgressAggregator } from '@codewithdan/agent-sdk-core';

const aggregator = new ProgressAggregator((summary, events) => {
  console.log(summary);
  // "Reading 3 files, Running npm test"
  // "Modified 2 files: App.tsx, index.ts"
  // "Finished. 2 files modified. All 5 tests passing."
}, 12000); // flush every 12s

// Feed events as they arrive
session.onEvent = (event) => aggregator.push(event);

// When done
aggregator.stop(); // flushes remaining events
```

## WebSocket Utilities

### Server

```typescript
import { createWSServer, broadcast } from '@codewithdan/agent-sdk-core';

const { wss, cleanup } = createWSServer({
  server: httpServer,     // or: port: 3000
  path: '/ws',
  maxPayload: 10 * 1024 * 1024,
  heartbeatInterval: 30000,
  onMessage: (ws, data) => { /* route messages */ },
});

// Broadcast to all connected clients
broadcast(wss, { type: 'agent_event', payload: event });
```

### Client

```typescript
import { WSClient } from '@codewithdan/agent-sdk-core';

const client = new WSClient({
  url: 'ws://localhost:3001/ws',
  maxAttempts: 10,       // exponential backoff reconnection
  maxBackoffMs: 30000,
  maxQueueSize: 10,      // offline message buffer
});

const unsubscribe = client.subscribe((msg) => {
  console.log(msg.type, msg.payload);
});

client.send({ type: 'chat', payload: { text: 'hello' } });

// Later
unsubscribe(); // auto-disconnects when no subscribers
```

## Generic WSMessage Envelope

```typescript
interface WSMessage<T = unknown> {
  type: string;     // each app defines its own message types
  payload: T;
  timestamp?: number;
}
```

## Environment Variables

| Variable | Default | Used by |
|----------|---------|---------|
| `COPILOT_MODEL` | SDK configured default | CopilotProvider optional override |
| `COPILOT_DENIED_TOOLS` | _(none)_ | CopilotProvider |
| `CLAUDE_MODEL` | Claude Code configured default | ClaudeProvider optional override |
| `CODEX_MODEL` | Codex configured default | CodexProvider optional override |
| `OPENCODE_MODEL` | OpenCode configured default | OpenCodeProvider optional override |
| `HERMES_COMMAND` | `hermes` | HermesProvider |
| `HERMES_*` | _(none)_ | HermesProvider safe forwarded env |
| `OPENCLAW_COMMAND` | `openclaw` | OpenClawProvider ACP bridge command |
| `OPENCLAW_MODEL` | `gateway configured default` | OpenClawProvider display model |
| `OPENCLAW_GATEWAY_URL` | OpenClaw config default | OpenClawProvider via `gatewayUrl`/`url` |
| `OPENCLAW_GATEWAY_TOKEN` / `OPENCLAW_TOKEN` | _(none)_ | OpenClawProvider env-backed token auth |
| `OPENCLAW_GATEWAY_PASSWORD` / `OPENCLAW_PASSWORD` | _(none)_ | OpenClawProvider env-backed password auth |
| `OPENCLAW_SESSION_KEY` | OpenClaw ACP default | OpenClawProvider via `sessionKey` |
| `OPENCLAW_DEVICE_ID` / `OPENCLAW_DEVICE_PUBLIC_KEY` / `OPENCLAW_DEVICE_PRIVATE_KEY` / `OPENCLAW_DEVICE_TOKEN` | _(none)_ | OpenClawGatewayProvider signed device auth |
| `OPENCLAW_AGENT_ID` | _(none)_ | OpenClawGatewayProvider |
| `GROK_COMMAND` / `GROK_BIN` | `grok` | GrokProvider command override |
| `GROK_MODEL` | `grok-4.5` | GrokProvider model |
| `GROK_*` / `XAI_*` | _(none)_ | GrokProvider safe forwarded env |

Model environment variables can also be set via the provider constructor's `model` option. The constructor value takes precedence over the environment variable. For OpenCode, the model must be in `providerID/modelID` format (e.g., `anthropic/claude-sonnet-4-20250514` or `openai/gpt-4o`).

## Tests

```bash
npm test          # unit tests (types, event mapping, WS, validation, diagnostics, attachments, providers)
OPENCLAW_ACP_LIVE=1 node --import tsx/esm --test tests/openclaw-acp-live.test.ts     # live OpenClaw ACP bridge smoke, no model turn
OPENCLAW_LIVE=1 node --import tsx/esm --test tests/openclaw-live.test.ts             # live direct Gateway smoke, no model turn
npm run test:e2e  # live e2e tests against configured providers (requires CLIs/services installed)
```

The e2e suite exercises live provider flows such as streaming events, multiple concurrent sessions, session resume, abort, follow-up messages, and clean shutdown where supported. Live providers are opt-in; for example, run `GROK_E2E=1 npm run test:e2e` to exercise Grok when its CLI is installed and authenticated.

## License

MIT
