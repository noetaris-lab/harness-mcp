import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'

// Fake MCP servers for tests: each one is a real MCP server from the SDK, reached over an
// in-memory transport. A test file replaces the HTTP transport module with `httpTransportMock`,
// so that MCPClient.fromHttp(url) connects to the fake server started at that URL:
//
//   vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', async () =>
//     (await import('./test-support/fake-mcp-server.js')).httpTransportMock)
//
// `stdioTransportMock` does the same for MCPClient.fromStdio({ command, args }) and the fake
// servers of startFakeStdioServer(); no process is started.

export interface FakeServer {
  /** The URL of an HTTP server; for a stdio server the command and its arguments, joined by blanks. */
  readonly url: string
  /** Names of the tools the server has now. Every tool answers with `<url>:<name>`. */
  tools: Set<string>
  /** While set, every tools/list request fails with this error. */
  listError: Error | undefined
  /** While set, every tools/list request waits for it before it answers. */
  listGate: Promise<void> | undefined
  /** While set, closing the client side of a connection made from now on rejects with this error. */
  closeError: Error | undefined
  /** Number of connections clients opened so far. */
  opened: () => number
  /** Number of connections that are open now. */
  open: () => number
  /** Number of tools/list requests received so far. */
  listed: () => number
}

const servers = new Map<string, { connect: () => Transport }>()

/** Starts a fake server at `url`; a server started there earlier is replaced. */
export function startFakeServer(url: string, toolNames: string[]): FakeServer {
  return startFake(new URL(url).href, url, toolNames)
}

const stdioId = (command: string, args: string[] | undefined): string => `stdio:${JSON.stringify([command, ...args ?? []])}`

/** Starts a fake server that `command` with exactly these `args` reaches; an earlier one is replaced. */
export function startFakeStdioServer(command: string, args: string[], toolNames: string[]): FakeServer {
  return startFake(stdioId(command, args), [command, ...args].join(' '), toolNames)
}

function startFake(id: string, url: string, toolNames: string[]): FakeServer {
  let opened = 0
  let open = 0
  let listed = 0
  const fake: FakeServer = {
    url,
    tools: new Set(toolNames),
    listError: undefined,
    listGate: undefined,
    closeError: undefined,
    opened: () => opened,
    open: () => open,
    listed: () => listed,
  }
  const connect = (): Transport => {
    const server = new Server({ name: 'fake', version: '0.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      listed++
      if (fake.listGate !== undefined) await fake.listGate
      if (fake.listError !== undefined) throw fake.listError
      return { tools: [...fake.tools].map(name => ({ name, description: `${name} tool`, inputSchema: { type: 'object' as const } })) }
    })
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      return { content: [{ type: 'text', text: `${url}:${request.params.name}` }] }
    })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    opened++
    open++
    server.onclose = () => { open-- }
    // the transport keeps what the client sends until the server side has started
    void server.connect(serverSide as Transport) // as: the SDK transports do not match Transport under exactOptionalPropertyTypes
    const closeError = fake.closeError
    if (closeError !== undefined) {
      const close = clientSide.close.bind(clientSide)
      let closing = false
      clientSide.close = async () => {
        // the server side closes this side in turn: only the call of the client fails
        if (closing) return close()
        closing = true
        await close()
        throw closeError
      }
    }
    return clientSide as Transport // as: same mismatch as above
  }
  servers.set(id, { connect })
  return fake
}

/** Forgets every fake server. Connections that are still open stay open. */
export function resetFakeServers(): void {
  servers.clear()
}

export const httpTransportMock = {
  StreamableHTTPClientTransport: class {
    constructor(url: URL) {
      const server = servers.get(url.href)
      if (server === undefined) throw new Error(`no fake MCP server at ${url.href}`)
      return server.connect() as object // as: a constructor that returns an object hands that object to the caller
    }
  },
}

export const stdioTransportMock = {
  StdioClientTransport: class {
    constructor(params: { command: string; args?: string[] }) {
      const server = servers.get(stdioId(params.command, params.args))
      if (server === undefined) throw new Error(`no fake MCP server for ${params.command} ${(params.args ?? []).join(' ')}`)
      return server.connect() as object // as: a constructor that returns an object hands that object to the caller
    }
  },
}

/** A promise and the function that resolves it. */
export function gate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}
