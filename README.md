# @noetaris/harness-mcp

MCP (Model Context Protocol) client integration for [@noetaris/harness](https://github.com/noetaris-lab/harness). Connect your agents to MCP servers over HTTP or stdio and expose their tools directly to the harness tool-calling pipeline.

## Overview

`@noetaris/harness-mcp` provides two main building blocks:

- **`MCPClient`** — connects to a single MCP server (HTTP or stdio), discovers its tools, and exposes them as `Tool[]` compatible with the harness tool schema
- **`MCPManager`** — manages a pool of `MCPClient` instances, merges their tool lists, routes a tool call to the server that owns the tool, and supports live config reload via file watching

Config files (`.json`, `.ts`, `.js`, `.mjs`) can be loaded with `MCPManager.fromConfig()` or watched for changes with `MCPManager.watch()`.

## Installation

```bash
pnpm add @noetaris/harness-mcp
```

This package does not declare `@noetaris/harness-types` as a peer dependency — it
uses `Tool` only via `import type`, which is erased at compile time, so nothing is
required at runtime. Install `@noetaris/harness-types` as a **dev dependency** only if
you want the matching `Tool` type for your own TypeScript code:

```bash
pnpm add -D @noetaris/harness-types
```

## Quick Start

```typescript
import { MCPClient, MCPManager } from '@noetaris/harness-mcp'

// single HTTP server
const client = await MCPClient.fromHttp('http://localhost:3100/mcp')
console.log(client.tools()) // Tool[]

// multiple servers via manager
const manager = new MCPManager([client])
await manager.addServer({ command: 'npx', args: ['my-mcp-server'] })
console.log(manager.tools()) // merged Tool[] — last-write-wins on duplicate names

// execute a tool: the manager finds the server that owns the name
const result = await manager.callTool({ name: 'echo', arguments: { message: 'hi' } })
console.log(result.content) // [{ type: 'text', text: 'hi' }]
```

## Executing a Model's Tool Calls

Give the model `manager.tools()`, then pass each tool call it returns to `manager.callTool()`. The `name` of the tool call is the name from `manager.tools()`, so there is nothing to look up or strip:

```typescript
import type { LLM, Message } from '@noetaris/harness-types'
import { MCPClient, MCPManager } from '@noetaris/harness-mcp'

const manager = new MCPManager([
  await MCPClient.fromHttp('http://localhost:3100/mcp', { prefix: 'search' }),
  await MCPClient.fromHttp('http://localhost:3200/mcp', { prefix: 'docs' }),
])

async function runTools(llm: LLM, messages: Message[]): Promise<Message[]> {
  const response = await llm.invoke(messages, { tools: manager.tools() })
  const results: Message[] = []
  for (const toolCall of response.toolCalls) {
    // toolCall.name is a full name such as "search/query" or "docs/query"
    const result = await manager.callTool({
      name: toolCall.name,
      arguments: toolCall.input as Record<string, unknown>,
    })
    const text = result.content.map(c => c.text ?? '').join('\n')
    results.push({ role: 'tool', toolCallId: toolCall.id, content: text })
  }
  return results
}
```

Both servers above may have a tool named `query`: the prefix keeps the two apart, in the tool list and in the call.

### Names `callTool` accepts

| Called on | Name | Result |
|-----------|------|--------|
| `MCPManager` | full name from `manager.tools()` (`search/query`; `query` for a client without a prefix) | call goes to the client that lists it |
| `MCPManager` | bare name of a tool on a client with a prefix (`query`) | rejects with `MCPToolNotFoundError` |
| `MCPManager` | name that no client lists (`nope/query`) | rejects with `MCPToolNotFoundError` |
| `MCPClient` | its own prefixed name (`search/query`) | prefix removed, server receives `query` |
| `MCPClient` | bare name (`query`) | server receives `query` |
| `MCPClient` | name with the prefix of another client (`docs/query`) | rejects with `MCPToolNotFoundError` |

- The manager does not guess an owner for a bare name, since several servers may have it. Use the full name.
- When two clients list the same full name (for example two clients without a prefix), `manager.tools()` returns the tool of the later client and `manager.callTool()` calls that client.
- A name is matched against the listed names as a whole; it is never split. A tool whose own name contains `/` works with and without a prefix.
- A name from the last tool listing costs no extra round trip. An unknown name costs one `tools/list` per client (one client for `client.callTool()`, every client of the pool for `manager.callTool()`) and replaces the cached listing that `tools()` returns.
- A name that is not in the last tool listing makes the client (or every client of the manager) list its tools once more. If the name is still unknown, the call rejects with `MCPToolNotFoundError` and nothing is sent to a server.

## API Reference

### `MCPClient`

Wraps a single MCP server connection. Use the static factory methods to create instances; the constructor is private.

#### `MCPClient.fromHttp(url, options?): Promise<MCPClient>`

Connects to an MCP server over Streamable HTTP and discovers its tools.

```typescript
const client = await MCPClient.fromHttp('http://localhost:3100/mcp', {
  prefix: 'search',     // optional: prefix all tool names with "search/"
  rediscover: 'per-session', // optional: re-run tool discovery on each harness session start
})
```

| Option | Type | Description |
|--------|------|-------------|
| `prefix` | `string` | Prepended to all tool names as `{prefix}/{name}`. Useful to namespace tools from different servers. `callTool()` accepts the prefixed name and the bare name. |
| `rediscover` | `"per-session"` | Re-discovers tools at the start of each harness run (via `bindObserver`). Omit for static tool lists. |

#### `MCPClient.fromStdio(params): Promise<MCPClient>`

Launches a subprocess and connects to it over stdio.

```typescript
const client = await MCPClient.fromStdio({
  command: 'npx',
  args: ['@acme/mcp-server', '--port', '0'],
  env: { API_KEY: process.env.API_KEY! },
  prefix: 'acme',
})
```

| Parameter | Type | Description |
|-----------|------|-------------|
| `command` | `string` | The executable to run. |
| `args` | `string[]` | Arguments passed to the command. |
| `env` | `Record<string, string>` | Environment variables for the subprocess. |
| `prefix` | `string` | Tool name prefix (same as HTTP). |
| `rediscover` | `"per-session"` | Per-session rediscovery (same as HTTP). |

#### `client.tools(): Tool[]`

Returns the cached tool list from the last `discover()` call.

#### `client.discover(): Promise<void>`

Re-queries the server for its tool list and updates the cache. Called automatically on construction; call manually to refresh. A server that lists its tools in pages is read to the last page; if the server gives a cursor it already gave, the listing ends with the tools received so far.

#### `client.callTool({ name, arguments? }): Promise<MCPCallToolResult>`

Calls a tool of this server. `name` is a name from `client.tools()` (with the prefix) or the bare name of the tool on the server; see [Names `callTool` accepts](#names-calltool-accepts).

```typescript
const client = await MCPClient.fromHttp('http://localhost:3100/mcp', { prefix: 'search' })

await client.callTool({ name: 'search/query', arguments: { q: 'harness' } }) // prefixed name
await client.callTool({ name: 'query', arguments: { q: 'harness' } })        // bare name, same call
```

The result is the MCP tool result:

```typescript
type MCPCallToolResult = {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>
  isError?: boolean
}
```

A tool that fails on the server usually resolves with `isError: true` and the message in `content`: check it before you use the result. The call rejects with `MCPToolNotFoundError` for an unknown name, with `MCPNotConnectedError` after `disconnect()`, and with the error of the MCP SDK for protocol and transport errors.

#### `client.disconnect(): Promise<void>`

Closes the underlying transport. Always call this when the client is no longer needed to avoid resource leaks.

---

### `MCPManager`

Manages a pool of `MCPClient` instances. Tool name conflicts are resolved last-write-wins (later clients in the pool overwrite earlier ones for the same tool name).

#### `new MCPManager(clients, options?)`

```typescript
const manager = new MCPManager([clientA, clientB], {
  rediscover: 'per-session', // applies to all clients that don't set their own rediscover option
})
```

#### `manager.tools(): Tool[]`

Returns the merged tool list across all connected servers. Throws `MCPNotConnectedError` when a client of the pool is disconnected.

#### `manager.callTool({ name, arguments? }): Promise<MCPCallToolResult>`

Calls a tool on the server that owns it. `name` is the full name as returned by `manager.tools()`; see [Executing a Model's Tool Calls](#executing-a-models-tool-calls) and [Names `callTool` accepts](#names-calltool-accepts).

```typescript
const result = await manager.callTool({ name: 'search/query', arguments: { q: 'harness' } })
if (result.isError) {
  // the tool ran and failed; result.content has the message
}
```

Resolves and rejects like `client.callTool()` of the owning client. Rejects with `MCPToolNotFoundError` when no client lists the name, and with `MCPNotConnectedError` when a client of the pool is disconnected (as `manager.tools()` does): remove a disconnected client with `removeServer()`.

#### `manager.addServer(params): Promise<void>`

Connects to a new server and adds it to the pool. Accepts the same parameters as `MCPClient.fromHttp` (pass `{ url: '...' }`) or `MCPClient.fromStdio` (pass `{ command: '...' }`).

```typescript
await manager.addServer({ url: 'http://localhost:3200/mcp', prefix: 'tools' })
await manager.addServer({ command: 'my-mcp-server', prefix: 'local' })
```

#### `manager.removeServer(key): Promise<void>`

Removes a server by its URL (HTTP) or command (stdio) and disconnects it. The server leaves the pool before its connection is closed, so `tools()` and `callTool()` for the other servers keep working meanwhile; it stays out of the pool also when closing fails. Throws `MCPServerNotFoundError` if no server matches the key.

```typescript
await manager.removeServer('http://localhost:3200/mcp')
await manager.removeServer('my-mcp-server')
```

#### `manager.loadConfig(path): Promise<void>`

Loads server definitions from a config file and adds each as a new server. See [Config File Format](#config-file-format) below.

#### `manager.watch(path, options?): Promise<() => Promise<void>>`

Watches a config file for changes and hot-reloads servers. Changes are debounced by 100ms. Returns a `dispose` function to stop watching.

```typescript
const stopWatching = await manager.watch('./mcp.config.json', {
  onError: (err) => console.error('MCP reload error:', err),
})

// later
await stopWatching()
```

If a reload fails to add a new server, previously added servers from that reload batch are rolled back before `onError` is called.

#### `manager.bindObserver(observer): void`

Binds the manager to a harness observer. Clients configured with `rediscover: 'per-session'` will call `discover()` at the start of each harness run. Pass the observer you register with `harness.addObserver()`.

```typescript
const manager = new MCPManager([client], { rediscover: 'per-session' })
harness.addObserver(manager.bindObserver.bind(manager))
```

#### `MCPManager.fromConfig(path): Promise<MCPManager>`

Static factory. Creates a new manager and loads servers from a config file in one step.

```typescript
const manager = await MCPManager.fromConfig('./mcp.config.json')
```

---

### Config File Format

Config files can be `.json`, `.ts`, `.js`, or `.mjs`. The schema is:

```typescript
interface MCPConfigSchema {
  servers: MCPServerEntry[]
}
```

**JSON example:**

```json
{
  "servers": [
    { "url": "http://localhost:3100/mcp", "prefix": "search" },
    {
      "transport": "stdio",
      "command": "npx",
      "args": ["@acme/mcp-server"],
      "env": { "API_KEY": "secret" },
      "prefix": "acme",
      "rediscover": "per-session"
    }
  ]
}
```

**TypeScript example (`mcp.config.ts`):**

```typescript
export default {
  servers: [
    { url: 'http://localhost:3100/mcp' },
    { transport: 'stdio' as const, command: 'my-server' },
  ],
}
```

HTTP entries default to `transport: 'http'` and require a `url` field. Stdio entries require `transport: 'stdio'` and a `command` field. Both support optional `prefix` and `rediscover` fields.

---

### Error Classes

#### `MCPServerNotFoundError`

Thrown by `removeServer()` when no client matches the given key.

```typescript
import { MCPServerNotFoundError } from '@noetaris/harness-mcp'

try {
  await manager.removeServer('http://gone.invalid')
} catch (err) {
  if (err instanceof MCPServerNotFoundError) {
    console.error(err.key) // 'http://gone.invalid'
  }
}
```

#### `MCPToolNotFoundError`

Thrown by `client.callTool()` and `manager.callTool()` when no tool has the given name, also after the tools were listed again. Nothing was sent to a server.

```typescript
import { MCPToolNotFoundError } from '@noetaris/harness-mcp'

try {
  await manager.callTool({ name: toolCall.name, arguments: {} })
} catch (err) {
  if (err instanceof MCPToolNotFoundError) {
    console.error(err.toolName) // the name that was passed
    // e.g. answer the model with a tool message that says the tool does not exist
  }
}
```

#### `MCPNotConnectedError`

Thrown by `tools()` and `callTool()` of a client after `client.disconnect()`, and by the same methods of a manager that still holds such a client.

#### `MCPConfigParseError`

Thrown by `loadConfig()` and `watch()` when the config file is structurally invalid.

```typescript
import { MCPConfigParseError } from '@noetaris/harness-mcp'

try {
  await manager.loadConfig('./bad-config.json')
} catch (err) {
  if (err instanceof MCPConfigParseError) {
    console.error(err.path)   // file path
    console.error(err.detail) // what was wrong
  }
}
```

#### `MCPConfigExtensionError`

Thrown when the config file has an unsupported extension.

```typescript
import { MCPConfigExtensionError } from '@noetaris/harness-mcp'
```

## Upgrading

### `callTool` checks the name against the tool listing

`client.callTool()` resolves the name against the tools the server lists.

- A name that is not in the listing is not sent to the server. The client lists the tools once more and then rejects with `MCPToolNotFoundError`; earlier the call went to the server, which answered with an `McpError` of the MCP SDK. Code that catches the SDK error for an unknown tool must catch `MCPToolNotFoundError` too.
- A tool that a server accepts but hides from its `tools/list` answer can not be called through `MCPClient` or `MCPManager`.
- `discover()` reads every page of a paged tool listing, so `tools()` can return more tools than before for such a server.

## License

MIT
