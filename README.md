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

export async function runTools(llm: LLM, messages: Message[]): Promise<Message[]> {
  const response = await llm.invoke(messages, { tools: manager.tools() })
  const results: Message[] = []
  for (const toolCall of response.toolCalls) {
    // toolCall.name is a full name such as "search__query" or "docs__query"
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

### Tool names

A client without a `prefix` lists every tool under the name the server gives it. A client with a `prefix` lists it as `{prefix}{prefixSeparator}{name}`:

| `prefix` | `prefixSeparator` | Server tool | Name in `tools()` |
|----------|-------------------|-------------|-------------------|
| none | any | `query` | `query` |
| `search` | not set (default `"__"`) | `query` | `search__query` |
| `search` | `"-"` | `query` | `search-query` |
| `search` | `"/"` | `query` | `search/query` |

- Model providers accept only tool names made of letters, digits, `_` and `-`. OpenAI allows at most 64 characters (`^[a-zA-Z0-9_-]{1,64}$`). Anthropic now allows 128 (`^[a-zA-Z0-9_-]{1,128}$`). This package keeps every name within 64, the limit that is safe for both.
- `prefix` is 1 to 32 of the characters `a-z`, `A-Z`, `0-9`, `_` and `-`. Any other value is rejected: `MCPClient.fromHttp()`, `MCPClient.fromStdio()` and `manager.addServer()` reject with a `TypeError` before they connect, and a config file with such a value is rejected with `MCPConfigParseError`.
- The tool names of the server are checked when the tools are listed. A name with another character (a dot, a slash, a space), an empty name, or a name longer than 64 characters on a client without a prefix makes the listing fail with `MCPInvalidToolNameError`. The error names the server and the tool. Names are never changed to make them fit.
- So with the default separator, every name in `tools()` matches `^[a-zA-Z0-9_-]{1,64}$`.
- `prefixSeparator` is one or more of the characters `a-z`, `A-Z`, `0-9`, `_` and `-`, or exactly `"/"`. Any other value is rejected: `MCPClient.fromHttp()`, `MCPClient.fromStdio()` and `manager.addServer()` reject with a `TypeError` before they connect, and a config file with such a value is rejected with `MCPConfigParseError`.
- `"/"` gives names such as `search/query`. Anthropic, OpenAI and Gemini do not accept them; use it only with a model provider that takes such names, or while code that depends on these names is being changed. It is the one exception to the check above: the `/` between prefix and name is allowed.
- **A prefixed name is at most 64 characters.** A longer one is shortened to exactly 64: the first 55 characters of the full name, then `_`, then 8 hex digits computed from the full name. The shortened name is the same on every listing and in every process, and `callTool()` accepts the shortened name (not the full one). The 8 hex digits keep long names apart that start alike. This holds for every separator.
- When two tools of one server would be listed under the same name, the listing fails with `MCPToolNameCollisionError` instead of hiding one of the two. Two different tools get the same name only when at least one of the names was shortened: the shortened name is also the prefixed name of another tool, or two long names with the same first 55 characters also get the same 8 hex digits. Both cases are unlikely. A server that lists one tool twice is not an error: the tool is listed once.
- Take the names from `tools()` and pass the `name` of a tool call back to `callTool()`. Do not build or split names by hand.

### Names `callTool` accepts

| Called on | Name | Result |
|-----------|------|--------|
| `MCPManager` | full name from `manager.tools()` (`search__query`; `query` for a client without a prefix) | call goes to the client that lists it |
| `MCPManager` | bare name of a tool on a client with a prefix (`query`) | rejects with `MCPToolNotFoundError` |
| `MCPManager` | name that no client lists (`nope__query`, or `search/query` when the separator is `"__"`) | rejects with `MCPToolNotFoundError` |
| `MCPClient` | its own prefixed name (`search__query`) | prefix removed, server receives `query` |
| `MCPClient` | bare name (`query`) | server receives `query` |
| `MCPClient` | name with the prefix of another client (`docs__query`) | rejects with `MCPToolNotFoundError` |

- The manager does not guess an owner for a bare name, since several servers may have it. Use the full name.
- When two clients list the same full name (for example two clients without a prefix, or prefix `a` with tool `b__c` next to prefix `a__b` with tool `c`), `manager.tools()` returns the tool of the later client and `manager.callTool()` calls that client.
- A name is matched against the listed names as a whole; it is never split. A tool whose own name contains the separator, and a prefix that contains it, work.
- A name from the last tool listing costs no extra round trip. An unknown name costs one `tools/list` per client (one client for `client.callTool()`, every client of the pool for `manager.callTool()`) and replaces the cached listing that `tools()` returns.
- A name that is not in the last tool listing makes the client (or every client of the manager) list its tools once more. If the name is still unknown, the call rejects with `MCPToolNotFoundError` and nothing is sent to a server.

## API Reference

### `MCPClient`

Wraps a single MCP server connection. Use the static factory methods to create instances; the constructor is private.

#### `MCPClient.fromHttp(url, options?): Promise<MCPClient>`

Connects to an MCP server over Streamable HTTP and discovers its tools.

```typescript
const client = await MCPClient.fromHttp('http://localhost:3100/mcp', {
  prefix: 'search',                            // optional: list all tools as "search__<name>"
  headers: { Authorization: 'Bearer <token>' }, // optional: sent with every request to the server
  rediscover: 'per-session',                   // optional: manager.observer() lists the tools of this client again
})
```

| Option | Type | Description |
|--------|------|-------------|
| `prefix` | `string` | Prepended to all tool names as `{prefix}__{name}`. Useful to namespace tools from different servers. `callTool()` accepts the prefixed name and the bare name. 1 to 32 of `a-z`, `A-Z`, `0-9`, `_`, `-`; any other value rejects with a `TypeError`. A prefixed name is at most 64 characters; see [Tool names](#tool-names). |
| `prefixSeparator` | `string` | What stands between the prefix and the tool name. Default `"__"`. One or more of `a-z`, `A-Z`, `0-9`, `_`, `-`, or exactly `"/"`; any other value rejects with a `TypeError`. No effect without `prefix`. |
| `headers` | `Record<string, string>` | HTTP headers sent with every request to the server, for example `Authorization`. HTTP only. |
| `rediscover` | `"per-session"` | Marks the client for the observer of [`manager.observer()`](#managerobserver-mcprediscoverobserver), which lists its tools again when a run starts. Nothing happens for a client that is not in an `MCPManager`, or without that observer. Omit for a tool list that is read once. |

Rejects with the error of the connection, or of the first tool listing (for example `MCPInvalidToolNameError` or `MCPToolNameCollisionError`). When the connection or the tool listing fails, the connection is closed before the promise rejects; an error of closing is dropped, so the caller gets the first error.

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
| `prefixSeparator` | `string` | Separator between prefix and tool name (same as HTTP). |
| `rediscover` | `"per-session"` | Marks the client for `manager.observer()` (same as HTTP). |

Rejects like `MCPClient.fromHttp()`. When the connection or the first tool listing fails, the connection is closed and the child process has ended before the promise rejects.

#### `client.tools(): Tool[]`

Returns the cached tool list from the last `discover()` call.

#### `client.discover(): Promise<void>`

Re-queries the server for its tool list and updates the cache. Called automatically on construction; call manually to refresh. A server that lists its tools in pages is read to the last page; if the server gives a cursor it already gave, the listing ends with the tools received so far.

Rejects with `MCPInvalidToolNameError` when the server lists a tool name that model providers do not accept, and with `MCPToolNameCollisionError` when two tools would get the same name (see [Tool names](#tool-names)). Rejects with an `Error` that names the server when the server sends more than 1000 pages, each with a new cursor. Rejects with `MCPNotConnectedError` after `disconnect()`. The cache stays as it was in each case.

#### `client.callTool({ name, arguments? }): Promise<MCPCallToolResult>`

Calls a tool of this server. `name` is a name from `client.tools()` (with the prefix) or the bare name of the tool on the server; see [Names `callTool` accepts](#names-calltool-accepts).

```typescript
const client = await MCPClient.fromHttp('http://localhost:3100/mcp', { prefix: 'search' })

await client.callTool({ name: 'search__query', arguments: { q: 'harness' } }) // prefixed name
await client.callTool({ name: 'query', arguments: { q: 'harness' } })         // bare name, same call
```

The result is the MCP tool result:

```typescript
type MCPCallToolResult = {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>
  isError?: boolean
}
```

A tool that fails on the server usually resolves with `isError: true` and the message in `content`: check it before you use the result. The call rejects with `MCPToolNotFoundError` for an unknown name, with `MCPNotConnectedError` after `disconnect()`, and with the error of the MCP SDK for protocol and transport errors.

#### `client.connected: boolean`

`false` after `client.disconnect()`. A server that crashed or closed the connection on its own does not make it `false`.

#### `client.disconnect(): Promise<void>`

Closes the underlying transport. Always call this when the client is no longer needed to avoid resource leaks.

---

### `MCPManager`

Manages a pool of `MCPClient` instances. Tool name conflicts are resolved last-write-wins (later clients in the pool overwrite earlier ones for the same tool name).

#### `new MCPManager(clients, options?)`

```typescript
const manager = new MCPManager([clientA, clientB], {
  rediscover: 'per-session', // applies to all clients that don't set their own rediscover option
  onRediscoverError: (err) => console.error(err), // a listing started by manager.observer() failed
})
```

| Option | Type | Description |
|--------|------|-------------|
| `rediscover` | `"per-session"` | Marks every client that does not set its own `rediscover` for [`manager.observer()`](#managerobserver-mcprediscoverobserver). |
| `onRediscoverError` | `(err: Error) => void` | Gets the error when a tool listing started by the observer of `manager.observer()` fails. Without it the error is dropped. |

#### `manager.tools(): Tool[]`

Returns the merged tool list across all connected servers. A client of the pool that was disconnected with `client.disconnect()` is skipped: its tools are not listed.

#### `manager.callTool({ name, arguments? }): Promise<MCPCallToolResult>`

Calls a tool on the server that owns it. `name` is the full name as returned by `manager.tools()`; see [Executing a Model's Tool Calls](#executing-a-models-tool-calls) and [Names `callTool` accepts](#names-calltool-accepts).

```typescript
const result = await manager.callTool({ name: 'search__query', arguments: { q: 'harness' } })
if (result.isError) {
  // the tool ran and failed; result.content has the message
}
```

Resolves and rejects like `client.callTool()` of the owning client. Rejects with `MCPToolNotFoundError` when no client lists the name.

A client of the pool that was disconnected with `client.disconnect()` is skipped, so calls for the tools of the other servers work. A call that only the disconnected client could serve rejects with `MCPNotConnectedError`; `err.server` is the URL or command of that server. Remove a disconnected client with `removeServer()`.

#### `manager.addServer(params): Promise<void>`

Connects to a new server and adds it to the pool. Accepts the same parameters as `MCPClient.fromHttp` (pass `{ url: '...' }`) or `MCPClient.fromStdio` (pass `{ command: '...' }`).

```typescript
await manager.addServer({ url: 'http://localhost:3200/mcp', prefix: 'tools' })
await manager.addServer({ command: 'my-mcp-server', prefix: 'local', prefixSeparator: '-' })
```

Rejects like the factory of `MCPClient`. The pool is then as it was, and no connection to the server is left open.

#### `manager.removeServer(key): Promise<void>`

Removes a server by its URL (HTTP) or command (stdio) and disconnects it. When several servers of the pool have that URL or command (two stdio servers started with `npx`, for example), the first one in the pool is removed; call again for the next one. The server leaves the pool before its connection is closed, so `tools()` and `callTool()` for the other servers keep working meanwhile; it stays out of the pool also when closing fails. Throws `MCPServerNotFoundError` if no server matches the key.

```typescript
await manager.removeServer('http://localhost:3200/mcp')
await manager.removeServer('my-mcp-server')
```

#### `manager.loadConfig(path): Promise<void>`

Loads server definitions from a config file and adds each as a new server, one after the other in file order. See [Config File Format](#config-file-format) below.

Rejects with `MCPConfigParseError` or `MCPConfigExtensionError` for a file that can not be used (nothing is added), and with the error of the connection when a server fails to connect: the servers before it in the file stay in the pool, connected; the failed one and the ones after it are not added. Take them out with `removeServer()`, or use [`MCPManager.fromConfig()`](#mcpmanagerfromconfigpath-promisemcpmanager), which leaves nothing open when it rejects.

#### `manager.watch(path, options?): Promise<() => Promise<void>>`

Watches a config file and applies every change of it to the pool. Changes are debounced by 100ms. Returns a `dispose` function to stop watching.

```typescript
const stopWatching = await manager.watch('./mcp.config.json', {
  onError: (err) => console.error('MCP reload error:', err),
})

// later
await stopWatching()
```

- `watch()` does not load the file when it is called: the first reload comes with the first change. Load the file first with `loadConfig()` or `MCPManager.fromConfig()`. It rejects when the file does not exist.
- A reload compares the file with the whole pool. A server of the file and a client of the pool are the same when these fields are equal: `url` and `headers` (HTTP), or `command`, `args` and `env` (stdio), and the fields that make the tool names: `prefix`, and `prefixSeparator` on a server with a prefix. Two stdio servers with the same command and different `args` are two servers. `args` are compared in order; `headers` and `env` by their keys and values; a missing field equals an empty one.
- A reload connects the servers of the file that no client of the pool equals, and removes every client of the pool that no server of the file equals, also one that came from the constructor or from `addServer()`. So a change of any of the fields above replaces that server: the new connection is made first, the old one is closed after. A change of `rediscover` alone is not applied. A file that lists the same server twice gets two clients, as with `loadConfig()`.
- A reload is all or nothing. It first connects the servers to add, outside the pool. Only when all of them are connected does the pool change, in one step: `tools()` and `callTool()` see the pool of before the reload or the pool of after it, never a part of each. The servers that left the pool are disconnected after that; a call that is still running on one of them fails with the error of the closed connection.
- Errors of a reload go to `onError`; without it they are dropped. A reload that fails changes nothing: when the file can not be read or is not valid, or a server fails to connect, the servers this reload connected are disconnected again and the pool keeps the clients it had, still connected. The next change of the file starts a new reload.
- When disconnecting a server that left the pool fails, `onError` gets the error; the pool is the new one all the same, and the other servers that left are still disconnected.
- Reloads of one manager run one after the other. Changes of the file while a reload is running lead to one more reload after it, with the content the file has then.
- `addServer()` and `removeServer()` do not wait for a reload that is running, and the reload takes the pool as it is when it changes it: a server you removed meanwhile is not disconnected a second time, a server you added meanwhile that the reload was connecting too is in the pool once (the connection of the reload is closed), and a server you added that is not in the file stays until the next reload. When you remove a client that the reload is replacing, the new client still joins the pool. When you remove a client whose entry in the file did not change, it stays out of the pool for this reload, and the next reload connects the server again. Either way a server that is in the file comes back: to remove it for good, take it out of the file.
- The function `watch()` resolves with stops watching for good. After it was called the pool is not changed any more: a reload that is running starts no further connect, disconnects the servers it connected and leaves the pool as it is, and a reload that has not started is dropped. Its promise resolves when the running reload has ended, so after `await stopWatching()` no connection of a reload is left behind. It can wait as long as the one connect that is in progress takes. With several `watch()` calls on one manager, stopping one also waits for a running reload of another.
- When the file watcher itself fails, `onError` gets the error and watching ends.
- A `.ts`, `.js` or `.mjs` config is reloaded too: every reload imports the file again, under a new URL (the file URL with a query), so Node reads it from disk. Two limits follow from how Node loads modules. Each reload leaves one more copy of the config module in Node's module cache until the process ends: a small amount of memory per reload. And the modules that the config file imports are loaded once per process: a change in one of them is not seen, only a change of the config file itself. A `.json` config has neither limit.

#### `manager.observer(): MCPRediscoverObserver`

Returns an observer for `@noetaris/harness`. When a run starts, it lists the tools again, in the background, for every client marked with `rediscover: 'per-session'`: by its own option, or by the option of the manager when the client sets none. Other clients keep their list.

```typescript
import { MCPClient, MCPManager } from '@noetaris/harness-mcp'

export const manager = new MCPManager([await MCPClient.fromHttp('http://localhost:3100/mcp')], {
  rediscover: 'per-session',
  onRediscoverError: (err) => console.error('MCP tools could not be listed again:', err),
})

// Give it to the agent: createAgent(id, harness, slots, { observer: rediscover })
export const rediscover = manager.observer()
```

- Pass it as the observer of the agent: `createAgent(id, harness, slots, { observer: rediscover })` for every run, or `agent.run(input, { observer: rediscover })` for one run. Next to another observer, pass `composeObservers([rediscover, other])`.
- Only a top-level run lists the tools again. The start of a fork branch does not. A client that was disconnected with `client.disconnect()` is skipped.
- It does not wait for the servers. Until a client has its answer, `tools()` returns its previous list, so a step that reads `manager.tools()` right at the start of a run can still get that list. When the first step needs the new list, call `await client.discover()` on your clients before `agent.run()` instead.
- When a listing fails, `onRediscoverError` gets the error (the first one, when several clients fail); without that option it is dropped. A client whose listing failed keeps its last list.
- The package does not depend on `@noetaris/harness`. The returned object has only `onRunStart`, typed to fit the `Observer` of the harness.

#### `MCPManager.fromConfig(path): Promise<MCPManager>`

Static factory. Creates a new manager and loads servers from a config file in one step.

```typescript
const manager = await MCPManager.fromConfig('./mcp.config.json')
```

Rejects like `manager.loadConfig()`. When a server fails to connect, the servers connected before it are disconnected before the promise rejects: no connection and no child process is left. The promise rejects with the error of the server that failed.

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
    { "url": "http://localhost:3100/mcp", "prefix": "search", "headers": { "Authorization": "Bearer <token>" } },
    { "url": "http://localhost:3200/mcp", "prefix": "docs", "prefixSeparator": "-" },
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

HTTP entries default to `transport: 'http'` and require a `url` field; `headers` is optional. Stdio entries require `transport: 'stdio'` and a `command` field; `args` and `env` are optional. Both support optional `prefix`, `prefixSeparator` and `rediscover` fields. All fields have the same meaning as the options of `MCPClient`; fields with other names are ignored.

A `.ts`, `.js` or `.mjs` file is loaded with `import()` and must have the config as its default export. `loadConfig()` and `MCPManager.fromConfig()` load it as a module like any other: a second load of the same file in one process gets the content of the first load. A reload of [`manager.watch()`](#managerwatchpath-options-promise--promisevoid) reads the file again. For a `.ts` file, Node itself must be able to run TypeScript (type stripping: on by default from Node 22.18, behind `--experimental-strip-types` before that), or the process runs under a TypeScript loader such as `tsx`.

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

#### `MCPInvalidToolNameError`

Thrown by `client.discover()` (and so by `MCPClient.fromHttp()`, `MCPClient.fromStdio()`, `manager.addServer()` and a `client.callTool()` that lists the tools again) when the server lists a tool whose name model providers do not accept; see [Tool names](#tool-names). The client keeps its last tool listing.

```typescript
import { MCPInvalidToolNameError } from '@noetaris/harness-mcp'

try {
  await client.discover()
} catch (err) {
  if (err instanceof MCPInvalidToolNameError) {
    console.error(err.server)   // URL or command of the server
    console.error(err.toolName) // the name of the tool on the server
  }
}
```

#### `MCPToolNameCollisionError`

Thrown by `client.discover()` (and so by `MCPClient.fromHttp()`, `MCPClient.fromStdio()`, `manager.addServer()` and a `client.callTool()` that lists the tools again) when two tools of one server would be listed under the same name. Two different tools get the same name only when at least one of the names is a prefixed name that was shortened to 64 characters: it equals the prefixed name of another tool, or the shortened name of another long tool name; see [Tool names](#tool-names). The client keeps its last tool listing.

```typescript
import { MCPToolNameCollisionError } from '@noetaris/harness-mcp'

try {
  await client.discover()
} catch (err) {
  if (err instanceof MCPToolNameCollisionError) {
    console.error(err.toolName)        // the name both tools would get
    console.error(err.serverToolNames) // the two tool names on the server
  }
}
```

#### `MCPNotConnectedError`

Thrown by `tools()`, `discover()` and `callTool()` of a client after `client.disconnect()`. Thrown by `manager.callTool()` for a tool that only a disconnected client of the pool lists. `err.server` is the URL (HTTP) or the command (stdio) of the server.

#### `MCPConfigParseError`

Thrown by `loadConfig()` and `MCPManager.fromConfig()` when the config does not have the format above, and for a `.json` file that can not be read or is not valid JSON. A `.ts`, `.js` or `.mjs` file that can not be loaded rejects with the error of `import()`. A reload of `watch()` does not throw: it passes the error to `onError`.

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

Thrown by `loadConfig()` and `MCPManager.fromConfig()` when the config file has an extension other than `.json`, `.ts`, `.js` or `.mjs`. `err.path` is the path and `err.extension` the extension.

```typescript
import { MCPConfigExtensionError } from '@noetaris/harness-mcp'
```

## Upgrading

### `bindObserver()` is replaced by `observer()`

`manager.bindObserver()` is removed. Nothing in `@noetaris/harness` called it, so `rediscover: 'per-session'` did nothing unless you wired it by hand.

- Pass `manager.observer()` to `createAgent()` or `agent.run()` as the observer. It lists the tools again at the start of each top-level run, and not for a fork branch.
- Code that called `manager.bindObserver({})` from its own `onRunStart` can drop that observer and use `manager.observer()`.

### Tool names and prefixes are checked

- A `prefix` must be 1 to 32 of the characters `a-z`, `A-Z`, `0-9`, `_` and `-`. Other values now reject with a `TypeError` (or `MCPConfigParseError` in a config file). Earlier they were used as given.
- A server tool name with another character, or longer than 64 characters on a client without a prefix, now makes the tool listing fail with `MCPInvalidToolNameError`. Earlier the name was listed as it was, and the model provider rejected the request later without naming the server.

### A disconnected client no longer stops the pool

`manager.tools()` and `manager.callTool()` skip a client that was disconnected with `client.disconnect()`. Earlier both threw `MCPNotConnectedError` for every name while such a client was in the pool.

- `manager.tools()` does not throw for a disconnected client any more. Its tools are left out.
- `manager.callTool()` rejects with `MCPNotConnectedError` only for a tool that no connected client lists and the disconnected client did. The error now has `server`.
- `client.discover()` rejects with `MCPNotConnectedError` after `disconnect()`.

### Prefixed tool names use `__` instead of `/`

A client with a `prefix` lists its tools as `{prefix}__{name}` (`search__query`); earlier versions listed `{prefix}/{name}` (`search/query`). Clients without a prefix are not affected.

- Code that takes the names from `tools()` and passes the `name` of a tool call to `callTool()` needs no change.
- Code that builds, splits or matches names on `/` (`name.startsWith('search/')`, `name.split('/')`), and stored data that holds the former names (saved conversations with tool calls, allow lists, logs, tests), must change to the new names. `callTool({ name: 'search/query' })` now rejects with `MCPToolNotFoundError`.
- To keep the former names, set `prefixSeparator: '/'` on each client, `addServer()` call and config entry that has a prefix. Anthropic, OpenAI and Gemini do not accept these names.
- A prefixed name longer than 64 characters is shortened, with any separator; see [Tool names](#tool-names).

### `callTool` checks the name against the tool listing

`client.callTool()` resolves the name against the tools the server lists.

- A name that is not in the listing is not sent to the server. The client lists the tools once more and then rejects with `MCPToolNotFoundError`; earlier the call went to the server, which answered with an `McpError` of the MCP SDK. Code that catches the SDK error for an unknown tool must catch `MCPToolNotFoundError` too.
- A tool that a server accepts but hides from its `tools/list` answer can not be called through `MCPClient` or `MCPManager`.
- `discover()` reads every page of a paged tool listing, so `tools()` can return more tools than before for such a server.

### `watch()` reloads are all or nothing, and module configs are reloaded

- A reload that fails to connect a server leaves the pool as it was. Earlier, a reload that replaced a server (changed `prefix` or `prefixSeparator`) and then failed on a later server could leave the new client in the pool and remove the old one.
- During a reload the pool does not show the servers that are being connected; earlier each new server appeared as soon as it had connected, next to the server it was going to replace.
- When disconnecting a removed server fails, the reload still removes the other servers; earlier it stopped there.
- A reload tells servers apart by `url` and `headers`, or by `command`, `args` and `env`; earlier by the URL or the command alone. Two stdio servers with the same command are no longer mixed up, and a change of `headers`, `args` or `env` now connects the server again; earlier it was not applied. A reload removes every client that no server of the file equals; earlier one client per URL or command.
- A server added in code is compared like any other. After `addServer({ url, headers })`, a file entry for that URL without `headers` is a different server: the next reload replaces the client with a connection without headers. Put the headers (or `args`, `env`) into the config entry.
- A file that lists the identical server twice gets two clients on a reload, as `loadConfig()` gives; earlier a reload gave one.
- `removeServer()` of a server that is in the watched file holds until the next reload, which connects the server again; take the server out of the file to remove it for good.
- The function that stops `watch()` resolves after a reload that is running has ended, and that reload no longer changes the pool; earlier it resolved at once and the reload was still applied.
- A `.ts`, `.js` or `.mjs` config is read again on every reload; earlier a reload got the content of the first load, so nothing changed.
- `MCPManager.fromConfig()` disconnects the servers it had connected when a later server fails. `MCPClient.fromHttp()`, `MCPClient.fromStdio()` and `manager.addServer()` close the connection when the first tool listing fails.

## License

MIT
