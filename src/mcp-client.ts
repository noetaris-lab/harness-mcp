import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"
import type { Tool } from "@noetaris/harness-types"

export interface MCPClientOptions {
  /**
   * Namespace for the tools of this server. `tools()` returns every tool as
   * `{prefix}/{name}`; `callTool()` accepts that name and the bare name.
   */
  prefix?: string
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

export class MCPNotConnectedError extends Error {
  constructor() {
    super("not connected: client has been disconnected")
    this.name = "MCPNotConnectedError"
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
 * The name under which a client with `prefix` lists the server tool `name`.
 * Nothing else knows how a prefix and a tool name are joined: a call is
 * resolved by looking the name up among the names built here.
 */
function prefixedToolName(prefix: string | undefined, name: string): string {
  return prefix !== undefined ? `${prefix}/${name}` : name
}

export class MCPClient {
  readonly url: string | undefined
  readonly command: string | undefined
  readonly options: MCPClientOptions
  readonly transportKind: TransportKind

  private sdk: Client
  private cachedTools: Tool[] = []
  /** Name as listed by `tools()` -> name on the server. */
  private serverNames = new Map<string, string>()
  /** Names on the server, as of the last listing. */
  private bareNames = new Set<string>()
  private connected = true

  private constructor(
    transportKind: TransportKind,
    options: MCPClientOptions,
    url?: string,
    command?: string,
  ) {
    this.transportKind = transportKind
    this.options = options
    this.url = url
    this.command = command
    this.sdk = new Client({ name: "@noetaris/harness-mcp", version: "0.1.0" })
  }

  static async fromHttp(url: string, options: MCPClientOptions & { headers?: Record<string, string> } = {}): Promise<MCPClient> {
    const { headers, ...baseOptions } = options
    const client = new MCPClient("http", baseOptions, url, undefined)
    const transport = new StreamableHTTPClientTransport(
      new URL(url),
      headers !== undefined ? { requestInit: { headers } } : undefined,
    )
    await client.sdk.connect(transport as Transport) // as: StreamableHTTPClientTransport implements Transport but the SDK typings don't extend the base interface directly
    await client.discover()
    return client
  }

  static async fromStdio(params: MCPStdioParams): Promise<MCPClient> {
    const { command, args, env, ...options } = params
    const client = new MCPClient("stdio", options, undefined, command)
    const stdioParams = { command, ...(args !== undefined && { args }), ...(env !== undefined && { env }) }
    const transport = new StdioClientTransport(stdioParams)
    await client.sdk.connect(transport as Transport) // as: StdioClientTransport implements Transport but the SDK typings don't extend the base interface directly
    await client.discover()
    return client
  }

  /**
   * Asks the server for its tool list and replaces the cached one. Follows the
   * pages of the listing to the end; a cursor the server already gave ends the
   * listing with the tools received so far.
   */
  async discover(): Promise<void> {
    const prefix = this.options.prefix
    const serverNames = new Map<string, string>()
    const tools = new Map<string, Tool>() // by name: a page sent twice adds nothing
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    do {
      const page = await this.sdk.listTools(cursor !== undefined ? { cursor } : undefined)
      for (const t of page.tools) {
        const name = prefixedToolName(prefix, t.name)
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
    if (!this.connected) {
      throw new MCPNotConnectedError()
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
    if (!this.connected) {
      throw new MCPNotConnectedError()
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
    this.connected = false
    await this.sdk.close()
  }
}
