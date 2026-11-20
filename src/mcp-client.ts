import { createHash } from "node:crypto"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"
import type { Tool } from "@noetaris/harness-types"
import { PACKAGE_VERSION } from "./version.js"

export interface MCPClientOptions {
  /**
   * Namespace for the tools of this server. `tools()` returns every tool as
   * `{prefix}{prefixSeparator}{name}`, by default `{prefix}__{name}`;
   * `callTool()` accepts that name and the bare name.
   *
   * 1 to 32 of the characters `a-z`, `A-Z`, `0-9`, `_` and `-`. Any other
   * value makes `MCPClient.fromHttp()` and `MCPClient.fromStdio()` reject with
   * a `TypeError` before they connect.
   *
   * A prefixed name longer than 64 characters is shortened to 64: its first
   * 55 characters, `_`, and 8 hex digits that depend on the whole name.
   */
  prefix?: string
  /**
   * What stands between `prefix` and the tool name. Default: `"__"`.
   *
   * One or more of the characters `a-z`, `A-Z`, `0-9`, `_` and `-`, or exactly
   * `"/"`. Names with `"/"` are not accepted by Anthropic, OpenAI and Gemini.
   * Has no effect without `prefix`.
   *
   * Any other value makes `MCPClient.fromHttp()` and `MCPClient.fromStdio()`
   * reject with a `TypeError` before they connect.
   */
  prefixSeparator?: string
  /**
   * `"per-session"` marks the client for the observer of
   * `MCPManager.observer()`, which lists the tools of the marked clients again
   * when a run starts. Has no effect on a client that is not in an
   * `MCPManager`.
   */
  rediscover?: "per-session"
}

export interface MCPStdioParams extends MCPClientOptions {
  command: string
  args?: string[]
  env?: Record<string, string>
}

type TransportKind = "http" | "stdio"

export type MCPCallToolResult = {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>
  isError?: boolean
}

/**
 * Thrown by a client after `disconnect()`, and by `MCPManager.callTool()` for a
 * tool that only a disconnected client of the pool lists.
 */
export class MCPNotConnectedError extends Error {
  /** The URL (HTTP) or the command (stdio) of the server. */
  readonly server: string | undefined
  constructor(server?: string) {
    super(server !== undefined
      ? `not connected: the client of MCP server ${server} has been disconnected`
      : "not connected: client has been disconnected")
    this.name = "MCPNotConnectedError"
    this.server = server
  }
}

/**
 * Thrown by `MCPClient.callTool()` and `MCPManager.callTool()` when no tool has
 * the given name, also after the tools were listed again.
 */
export class MCPToolNotFoundError extends Error {
  /** The name that was passed to `callTool()`. */
  readonly toolName: string
  constructor(toolName: string) {
    super(`no MCP tool named: ${toolName}`)
    this.name = "MCPToolNotFoundError"
    this.toolName = toolName
  }
}

/**
 * Thrown by `MCPClient.discover()`, and by what calls it, when the server lists
 * a tool whose name model providers do not accept: the name has a character
 * other than `a-z`, `A-Z`, `0-9`, `_` and `-`, is empty, or is longer than 64
 * characters on a client without a prefix. The client keeps its last tool
 * listing.
 */
export class MCPInvalidToolNameError extends Error {
  /** The URL (HTTP) or the command (stdio) of the server. */
  readonly server: string
  /** The name of the tool on the server. */
  readonly toolName: string
  constructor(server: string, toolName: string, reason: string) {
    super(`MCP server ${server} lists a tool named ${JSON.stringify(toolName)}, which model providers do not accept: ${reason}`)
    this.name = "MCPInvalidToolNameError"
    this.server = server
    this.toolName = toolName
  }
}

/**
 * Thrown by `MCPClient.discover()`, and by what calls it, when two tools of one
 * server would be listed under the same name. Two different tools get the same
 * name only when at least one of the names is a prefixed name that was shortened
 * to 64 characters: it equals the prefixed name of another tool, or the
 * shortened name of another long tool name. The client keeps its last tool
 * listing.
 */
export class MCPToolNameCollisionError extends Error {
  /** The name both tools would be listed under. */
  readonly toolName: string
  /** The names of the two tools on the server, in the order the server listed them. */
  readonly serverToolNames: [string, string]
  constructor(toolName: string, serverToolNames: [string, string]) {
    super(`two tools of one MCP server would both be listed as "${toolName}": "${serverToolNames[0]}" and "${serverToolNames[1]}"`)
    this.name = "MCPToolNameCollisionError"
    this.toolName = toolName
    this.serverToolNames = serverToolNames
  }
}

const DEFAULT_PREFIX_SEPARATOR = "__"
/** A server that sends more pages than this for one tool listing is taken as broken. */
export const MAX_TOOL_LIST_PAGES = 1000
const MAX_PREFIXED_NAME_LENGTH = 64
const NAME_HASH_LENGTH = 8

const MAX_PREFIX_LENGTH = 32
const SAFE_NAME = /^[a-zA-Z0-9_-]+$/

/**
 * Says what is wrong with a `prefix` value; `undefined` when it is valid.
 */
export function prefixProblem(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === "string" && SAFE_NAME.test(value) && value.length <= MAX_PREFIX_LENGTH) return undefined
  return `prefix must be 1 to ${MAX_PREFIX_LENGTH} of the characters a-z, A-Z, 0-9, "_" and "-": got ${JSON.stringify(value) ?? String(value)}`
}

/**
 * Says why model providers do not accept the server tool name `name` as it
 * is listed with these options; `undefined` when they accept it. The prefix
 * and the separator are checked when the client is created; `"/"` as the
 * separator is the one choice that is let through.
 */
function toolNameProblem(options: MCPClientOptions, name: string): string | undefined {
  if (!SAFE_NAME.test(name)) return "only the characters a-z, A-Z, 0-9, \"_\" and \"-\" are allowed, and at least one"
  // a prefixed name is shortened to fit
  if (options.prefix === undefined && name.length > MAX_PREFIXED_NAME_LENGTH) return `it is longer than ${MAX_PREFIXED_NAME_LENGTH} characters`
  return undefined
}

/**
 * Says what is wrong with a `prefixSeparator` value; `undefined` when it is valid.
 */
export function prefixSeparatorProblem(value: unknown): string | undefined {
  if (value === undefined || value === "/") return undefined
  if (typeof value === "string" && /^[a-zA-Z0-9_-]+$/.test(value)) return undefined
  return `prefixSeparator must be "/" or one or more of the characters a-z, A-Z, 0-9, "_" and "-": got ${JSON.stringify(value) ?? String(value)}`
}

/**
 * True when two sets of options give the tools of a server the same names.
 */
export function sameToolNaming(a: MCPClientOptions, b: MCPClientOptions): boolean {
  if (a.prefix !== b.prefix) return false
  return a.prefix === undefined
    || (a.prefixSeparator ?? DEFAULT_PREFIX_SEPARATOR) === (b.prefixSeparator ?? DEFAULT_PREFIX_SEPARATOR)
}

/**
 * The name under which a client with these options lists the server tool
 * `name`. Nothing else knows how a prefix and a tool name are joined: a call
 * is resolved by looking the name up among the names built here.
 */
function listedToolName(options: MCPClientOptions, name: string): string {
  if (options.prefix === undefined) return name
  const full = `${options.prefix}${options.prefixSeparator ?? DEFAULT_PREFIX_SEPARATOR}${name}`
  if (full.length <= MAX_PREFIXED_NAME_LENGTH) return full
  // the hash of the whole name keeps two long names apart that start alike
  const hash = createHash("sha256").update(full).digest("hex").slice(0, NAME_HASH_LENGTH)
  return `${full.slice(0, MAX_PREFIXED_NAME_LENGTH - NAME_HASH_LENGTH - 1)}_${hash}`
}

/** What a factory was given to reach the server, beyond the URL or the command. */
export interface MCPConnectionDetails {
  headers?: Record<string, string>
  args?: string[]
  env?: Record<string, string>
}

const connectionDetails = new WeakMap<MCPClient, MCPConnectionDetails>()

let readLastTools: (client: MCPClient) => Tool[]

/**
 * The tools of the last listing of a client, also after `disconnect()`, when
 * `tools()` throws.
 */
export function lastToolsOf(client: MCPClient): Tool[] {
  return readLastTools(client)
}

/**
 * Connects `sdk` over `transport`. When that fails, the transport is closed
 * before the returned promise rejects: a stdio child process has ended by then.
 */
async function connectOrClose(sdk: Client, transport: Transport): Promise<void> {
  // the SDK starts a close of its own on a failed handshake and does not wait for it: keep that one
  const close = transport.close.bind(transport)
  let firstClose: Promise<void> | undefined
  transport.close = () => {
    const closing = Promise.resolve().then(close)
    firstClose ??= closing
    return closing
  }
  try {
    await sdk.connect(transport)
  } catch (err) {
    try {
      await (firstClose ?? transport.close())
    } catch {
      // the caller gets the error of the connection
    }
    throw err
  }
}

/**
 * The headers (HTTP) or the arguments and environment (stdio) a client was
 * created with. Kept apart from the client so that they do not show on it:
 * headers and environment often hold secrets.
 */
export function connectionDetailsOf(client: MCPClient): MCPConnectionDetails | undefined {
  return connectionDetails.get(client)
}

export class MCPClient {
  readonly url: string | undefined
  readonly command: string | undefined
  readonly options: MCPClientOptions
  readonly transportKind: TransportKind

  private sdk: Client
  static {
    readLastTools = client => client.cachedTools
  }

  private cachedTools: Tool[] = []
  /** Name as listed by `tools()` -> name on the server. */
  private serverNames = new Map<string, string>()
  /** Names on the server, as of the last listing. */
  private bareNames = new Set<string>()
  private open = true

  private constructor(
    transportKind: TransportKind,
    options: MCPClientOptions,
    url?: string,
    command?: string,
  ) {
    const problem = prefixProblem(options.prefix) ?? prefixSeparatorProblem(options.prefixSeparator)
    if (problem !== undefined) throw new TypeError(problem)
    this.transportKind = transportKind
    this.options = options
    this.url = url
    this.command = command
    this.sdk = new Client({ name: "@noetaris/harness-mcp", version: PACKAGE_VERSION })
  }

  /** False after `disconnect()`. A server that went away on its own does not make this false. */
  get connected(): boolean {
    return this.open
  }

  /** The URL (HTTP) or the command (stdio) of the server, for error messages. */
  private get server(): string {
    return this.url ?? this.command ?? "(unknown)"
  }

  /**
   * Connects to an MCP server over Streamable HTTP and lists its tools.
   *
   * When the connection or the first tool listing fails, the connection is
   * closed before the returned promise rejects; it rejects with the error of
   * the connection or of the listing.
   */
  static async fromHttp(url: string, options: MCPClientOptions & { headers?: Record<string, string> } = {}): Promise<MCPClient> {
    const { headers, ...baseOptions } = options
    const client = new MCPClient("http", baseOptions, url, undefined)
    // copies: what the caller does with its objects later does not change what the client was created with
    connectionDetails.set(client, headers !== undefined ? { headers: { ...headers } } : {})
    const transport = new StreamableHTTPClientTransport(
      new URL(url),
      headers !== undefined ? { requestInit: { headers } } : undefined,
    )
    await connectOrClose(client.sdk, transport as Transport) // as: StreamableHTTPClientTransport implements Transport but the SDK typings don't extend the base interface directly
    await client.firstDiscover()
    return client
  }

  /**
   * Launches `command` as a child process, connects to it over stdio and lists
   * its tools.
   *
   * When the connection or the first tool listing fails, the connection is
   * closed and the child process has ended before the returned promise
   * rejects; it rejects with the error of the connection or of the listing.
   */
  static async fromStdio(params: MCPStdioParams): Promise<MCPClient> {
    const { command, args, env, ...options } = params
    const client = new MCPClient("stdio", options, undefined, command)
    connectionDetails.set(client, { ...(args !== undefined && { args: [...args] }), ...(env !== undefined && { env: { ...env } }) })
    const stdioParams = { command, ...(args !== undefined && { args }), ...(env !== undefined && { env }) }
    const transport = new StdioClientTransport(stdioParams)
    await connectOrClose(client.sdk, transport as Transport) // as: StdioClientTransport implements Transport but the SDK typings don't extend the base interface directly
    await client.firstDiscover()
    return client
  }

  /** The tool listing of a factory: a client that is not returned must not stay connected. */
  private async firstDiscover(): Promise<void> {
    try {
      await this.discover()
    } catch (err) {
      await this.disconnect().catch(() => { /* the caller gets the error of the listing */ })
      throw err
    }
  }

  /**
   * Asks the server for its tool list and replaces the cached one. Follows the
   * pages of the listing to the end; a cursor the server already gave ends the
   * listing with the tools received so far.
   *
   * @throws MCPNotConnectedError after `disconnect()`.
   * @throws MCPInvalidToolNameError when a tool name is not accepted by model
   * providers; the cached list stays as it was.
   * @throws MCPToolNameCollisionError when two tools would get the same name;
   * the cached list stays as it was.
   * @throws Error when the server sends more than {@link MAX_TOOL_LIST_PAGES}
   * pages; the cached list stays as it was.
   */
  async discover(): Promise<void> {
    if (!this.open) {
      throw new MCPNotConnectedError(this.server)
    }
    const serverNames = new Map<string, string>()
    const tools = new Map<string, Tool>() // by name: a page sent twice adds nothing
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    let pages = 0
    do {
      if (pages === MAX_TOOL_LIST_PAGES) {
        throw new Error(`MCP server ${this.server} sent more than ${MAX_TOOL_LIST_PAGES} pages of tools, each with a new cursor`)
      }
      pages++
      const page = await this.sdk.listTools(cursor !== undefined ? { cursor } : undefined)
      for (const t of page.tools) {
        const nameProblem = toolNameProblem(this.options, t.name)
        if (nameProblem !== undefined) throw new MCPInvalidToolNameError(this.server, t.name, nameProblem)
        const name = listedToolName(this.options, t.name)
        const other = serverNames.get(name)
        if (other !== undefined && other !== t.name) throw new MCPToolNameCollisionError(name, [other, t.name])
        serverNames.set(name, t.name)
        tools.set(name, {
          name,
          description: t.description ?? "",
          inputSchema: t.inputSchema as Record<string, unknown>, // as: MCP SDK types inputSchema as a specific JSON Schema type; harness Tool uses the wider Record<string, unknown>
        })
      }
      if (cursor !== undefined) seenCursors.add(cursor)
      cursor = page.nextCursor
    } while (cursor !== undefined && !seenCursors.has(cursor))
    this.cachedTools = [...tools.values()]
    this.serverNames = serverNames
    this.bareNames = new Set(serverNames.values())
  }

  /**
   * The tools of the last listing. With a `prefix`, every name carries it.
   *
   * @throws MCPNotConnectedError after `disconnect()`.
   */
  tools(): Tool[] {
    if (!this.open) {
      throw new MCPNotConnectedError(this.server)
    }
    return this.cachedTools
  }

  /**
   * Calls a tool of this server.
   *
   * `name` is a name from `tools()` (with this client's prefix) or the bare
   * name of the tool on the server. The server always receives the bare name.
   * When a name can be read both ways, it is read as a name from `tools()`.
   *
   * A name that is not in the last listing makes the client list the tools
   * once more; a name that is still unknown is not sent to the server.
   *
   * A tool that fails on the server usually resolves with `isError: true`;
   * protocol and transport errors reject with the error of the MCP SDK.
   *
   * @throws MCPNotConnectedError after `disconnect()`.
   * @throws MCPToolNotFoundError when this client has no tool of that name,
   * for example a name with the prefix of another client.
   */
  async callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<MCPCallToolResult> {
    if (!this.open) {
      throw new MCPNotConnectedError(this.server)
    }
    let serverName = this.serverToolName(params.name)
    if (serverName === undefined) {
      await this.discover()
      serverName = this.serverToolName(params.name)
    }
    if (serverName === undefined) {
      throw new MCPToolNotFoundError(params.name)
    }
    const result = await this.sdk.callTool({ ...params, name: serverName })
    return result as MCPCallToolResult // as: SDK callTool returns a wider union type; MCPCallToolResult matches the content structure
  }

  private serverToolName(name: string): string | undefined {
    return this.serverNames.get(name) ?? (this.bareNames.has(name) ? name : undefined)
  }

  async disconnect(): Promise<void> {
    this.open = false
    await this.sdk.close()
  }
}
