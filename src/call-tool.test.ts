import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { MCPClient, MCPManager, MCPNotConnectedError, MCPToolNotFoundError } from './index.js'
import type { MCPCallToolResult } from './index.js'
import { MAX_TOOL_LIST_PAGES } from './mcp-client.js'

// Each fake server is a real MCP server from the SDK, reached over an in-memory
// transport. The HTTP transport module is replaced so that MCPClient.fromHttp(url)
// connects to the fake server registered under that URL.
const registry = vi.hoisted(() => ({ transports: new Map<string, unknown>() }))

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class {
    constructor(url: URL) {
      const transport = registry.transports.get(url.href)
      if (transport === undefined) throw new Error(`no fake MCP server at ${url.href}`)
      return transport as object // as: a constructor that returns an object hands that object to the caller
    }
  },
}))

type ToolHandler = (args: Record<string, unknown> | undefined) => MCPCallToolResult

interface FakeServer {
  url: string
  /** Tools the server has now. Change it to model a server whose tool list changes. */
  tools: Map<string, ToolHandler>
  /** Every tools/call request the server received, in order. */
  calls: Array<{ name: string; arguments: Record<string, unknown> | undefined }>
  /** Number of tools/list requests the server received. */
  listCount: () => number
}

let serverSeq = 0

interface FakeServerOptions {
  /** Tools per tools/list page. Without it the server answers with one page. */
  pageSize?: number
  /** Answer every tools/list request with the first page and the same cursor. */
  repeatCursor?: boolean
  /** Answer every tools/list request with the first page and a cursor never sent before. */
  newCursorForever?: boolean
}

async function startServer(tools: Record<string, ToolHandler>, options: FakeServerOptions = {}): Promise<FakeServer> {
  const url = `http://fake-${++serverSeq}.test/mcp`
  let listed = 0
  const fake: FakeServer = {
    url,
    tools: new Map(Object.entries(tools)),
    calls: [],
    listCount: () => listed,
  }
  const server = new Server({ name: 'fake', version: '0.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    listed++
    const all = [...fake.tools.keys()].map(name => ({ name, description: `${name} tool`, inputSchema: { type: 'object' as const } }))
    const pageSize = options.pageSize
    if (pageSize === undefined) return { tools: all }
    if (options.repeatCursor === true) return { tools: all.slice(0, pageSize), nextCursor: 'again' }
    if (options.newCursorForever === true) return { tools: all.slice(0, pageSize), nextCursor: `c${listed}` }
    const start = request.params?.cursor !== undefined ? Number(request.params.cursor) : 0
    const end = start + pageSize
    return { tools: all.slice(start, end), ...(end < all.length && { nextCursor: String(end) }) }
  })
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params
    fake.calls.push({ name, arguments: args })
    const handler = fake.tools.get(name)
    if (handler === undefined) throw new McpError(ErrorCode.InvalidParams, `Tool ${name} not found`)
    return handler(args)
  })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide as Transport) // as: same exactOptionalPropertyTypes mismatch as the SDK client transports
  registry.transports.set(new URL(url).href, clientSide)
  return fake
}

/** A tool that answers with `<tag>:<JSON of its arguments>`. */
const reply = (tag: string): ToolHandler => (args) => ({
  content: [{ type: 'text', text: `${tag}:${JSON.stringify(args ?? null)}` }],
})

const text = (result: MCPCallToolResult): string | undefined => result.content[0]?.text

beforeEach(() => {
  registry.transports.clear()
})

describe('MCPClient.callTool', () => {

  it('removes its own prefix when called with the prefixed name', async () => {
    const server = await startServer({ echo: reply('fs') })
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })

    const result = await client.callTool({ name: 'fs__echo', arguments: { message: 'hi' } })

    expect(server.calls).toEqual([{ name: 'echo', arguments: { message: 'hi' } }])
    expect(text(result)).toBe('fs:{"message":"hi"}')
  })

  it('still accepts the bare name on a client with a prefix', async () => {
    const server = await startServer({ echo: reply('fs') })
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })

    const result = await client.callTool({ name: 'echo', arguments: { message: 'hi' } })

    expect(server.calls).toEqual([{ name: 'echo', arguments: { message: 'hi' } }])
    expect(text(result)).toBe('fs:{"message":"hi"}')
  })

  it('calls the tool by its name on a client without a prefix', async () => {
    const server = await startServer({ echo: reply('plain') })
    const client = await MCPClient.fromHttp(server.url)

    const result = await client.callTool({ name: 'echo', arguments: { n: 1 } })

    expect(server.calls).toEqual([{ name: 'echo', arguments: { n: 1 } }])
    expect(text(result)).toBe('plain:{"n":1}')
  })

  it('accepts every name that tools() returns', async () => {
    const server = await startServer({ echo: reply('fs'), dir__list: reply('fs') })
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })

    for (const tool of client.tools()) {
      await client.callTool({ name: tool.name })
    }

    expect(server.calls.map(c => c.name)).toEqual(['echo', 'dir__list'])
  })

  it('rejects a name with the prefix of another client and sends nothing to the server', async () => {
    const server = await startServer({ echo: reply('fs') })
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })

    const attempt = client.callTool({ name: 'search__echo', arguments: {} })

    await expect(attempt).rejects.toBeInstanceOf(MCPToolNotFoundError)
    await expect(attempt).rejects.toMatchObject({ name: 'MCPToolNotFoundError', toolName: 'search__echo' })
    expect(server.calls).toEqual([])
  })

  it('rejects an unknown name on a client without a prefix and sends nothing to the server', async () => {
    const server = await startServer({ echo: reply('plain') })
    const client = await MCPClient.fromHttp(server.url)

    await expect(client.callTool({ name: 'missing' })).rejects.toBeInstanceOf(MCPToolNotFoundError)
    expect(server.calls).toEqual([])
  })

  it('keeps the rest of the name when the tool name itself contains the separator', async () => {
    const server = await startServer({ 'dir__list': reply('fs') })
    const prefixed = await MCPClient.fromHttp(server.url, { prefix: 'fs' })

    await prefixed.callTool({ name: 'fs__dir__list' })
    await prefixed.callTool({ name: 'dir__list' })

    expect(server.calls.map(c => c.name)).toEqual(['dir__list', 'dir__list'])
  })

  it('calls a tool whose name contains the separator on a client without a prefix', async () => {
    const server = await startServer({ 'dir__list': reply('plain') })
    const client = await MCPClient.fromHttp(server.url)

    await client.callTool({ name: 'dir__list' })

    expect(server.calls.map(c => c.name)).toEqual(['dir__list'])
  })

  it('reads a name as the prefixed name first when it is also the bare name of another tool', async () => {
    const server = await startServer({ read: reply('read'), 'fs__read': reply('nested') })
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })

    const short = await client.callTool({ name: 'fs__read' })
    const long = await client.callTool({ name: 'fs__fs__read' })

    expect(text(short)).toBe('read:null')
    expect(text(long)).toBe('nested:null')
    expect(server.calls.map(c => c.name)).toEqual(['read', 'fs__read'])
  })

  it('lists the tools again once and calls a tool the server added after the last listing', async () => {
    const server = await startServer({ echo: reply('fs') })
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })
    server.tools.set('added', reply('new'))

    const result = await client.callTool({ name: 'fs__added', arguments: { a: 1 } })

    expect(text(result)).toBe('new:{"a":1}')
    expect(server.listCount()).toBe(2)
    expect(client.tools().map(t => t.name)).toEqual(['fs__echo', 'fs__added'])
  })

  it('lists the tools again exactly once before it rejects an unknown name', async () => {
    const server = await startServer({ echo: reply('fs') })
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })

    await expect(client.callTool({ name: 'fs__missing' })).rejects.toBeInstanceOf(MCPToolNotFoundError)

    expect(server.listCount()).toBe(2)
    expect(server.calls).toEqual([])
  })

  it('does not list the tools again for a known name', async () => {
    const server = await startServer({ echo: reply('fs') })
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })

    await client.callTool({ name: 'fs__echo' })
    await client.callTool({ name: 'echo' })

    expect(server.listCount()).toBe(1)
  })

  it('returns a result with isError unchanged', async () => {
    const failing: MCPCallToolResult = { content: [{ type: 'text', text: 'disk full' }], isError: true }
    const server = await startServer({ write: () => failing })
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })

    const result = await client.callTool({ name: 'fs__write', arguments: {} })

    expect(result).toEqual(failing)
  })

  it('passes a call without arguments', async () => {
    const server = await startServer({ ping: reply('fs') })
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })

    const result = await client.callTool({ name: 'fs__ping' })

    expect(server.calls).toEqual([{ name: 'ping', arguments: undefined }])
    expect(text(result)).toBe('fs:null')
  })

  it('throws MCPNotConnectedError for a prefixed name after disconnect()', async () => {
    const server = await startServer({ echo: reply('fs') })
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })
    await client.disconnect()

    await expect(client.callTool({ name: 'fs__echo' })).rejects.toBeInstanceOf(MCPNotConnectedError)
    expect(server.calls).toEqual([])
  })

})

describe('a server that lists its tools in pages', () => {

  it('tools() returns the tools of every page', async () => {
    const server = await startServer({ one: reply('1'), two: reply('2'), three: reply('3') }, { pageSize: 1 })

    const client = await MCPClient.fromHttp(server.url, { prefix: 'p' })

    expect(client.tools().map(t => t.name)).toEqual(['p__one', 'p__two', 'p__three'])
    expect(server.listCount()).toBe(3)
  })

  it('MCPClient.callTool reaches a tool of a later page by the prefixed and the bare name', async () => {
    const server = await startServer({ one: reply('1'), two: reply('2'), three: reply('3') }, { pageSize: 2 })
    const client = await MCPClient.fromHttp(server.url, { prefix: 'p' })

    const prefixed = await client.callTool({ name: 'p__three' })
    const bare = await client.callTool({ name: 'three' })

    expect(text(prefixed)).toBe('3:null')
    expect(text(bare)).toBe('3:null')
    expect(server.calls.map(c => c.name)).toEqual(['three', 'three'])
  })

  it('MCPManager lists and calls a tool of a later page', async () => {
    const server = await startServer({ one: reply('1'), two: reply('2'), three: reply('3') }, { pageSize: 2 })
    const manager = new MCPManager([await MCPClient.fromHttp(server.url, { prefix: 'p' })])

    const result = await manager.callTool({ name: 'p__three', arguments: { x: 1 } })

    expect(manager.tools().map(t => t.name)).toEqual(['p__one', 'p__two', 'p__three'])
    expect(text(result)).toBe('3:{"x":1}')
  })

  it('stops listing when the server repeats a cursor and keeps the tools received so far', async () => {
    const server = await startServer({ one: reply('1'), two: reply('2') }, { pageSize: 1, repeatCursor: true })

    const client = await MCPClient.fromHttp(server.url)

    expect(client.tools().map(t => t.name)).toEqual(['one'])
    expect(server.listCount()).toBe(2)
  })

  it('gives up with an error naming the server when every page has a new cursor', async () => {
    const server = await startServer({ one: reply('1') }, { pageSize: 1, newCursorForever: true })

    const attempt = MCPClient.fromHttp(server.url)

    await expect(attempt).rejects.toThrow(`MCP server ${server.url} sent more than ${MAX_TOOL_LIST_PAGES} pages`)
    expect(server.listCount()).toBe(MAX_TOOL_LIST_PAGES)
  })

})

describe('MCPManager.callTool', () => {

  it('calls a tool of another server while removeServer() is still disconnecting', async () => {
    const serverA = await startServer({ echo: reply('A') })
    const serverB = await startServer({ echo: reply('B') })
    const manager = new MCPManager([
      await MCPClient.fromHttp(serverA.url, { prefix: 'a' }),
      await MCPClient.fromHttp(serverB.url, { prefix: 'b' }),
    ])

    const removal = manager.removeServer(serverA.url)
    const tools = manager.tools().map(t => t.name)
    const result = await manager.callTool({ name: 'b__echo' })
    await removal

    expect(tools).toEqual(['b__echo'])
    expect(text(result)).toBe('B:null')
  })

  it('routes a full name to the client that owns it when two servers have a tool of the same bare name', async () => {
    const serverA = await startServer({ echo: reply('A') })
    const serverB = await startServer({ echo: reply('B') })
    const manager = new MCPManager([
      await MCPClient.fromHttp(serverA.url, { prefix: 'a' }),
      await MCPClient.fromHttp(serverB.url, { prefix: 'b' }),
    ])

    const fromA = await manager.callTool({ name: 'a__echo', arguments: { message: 'one' } })
    const fromB = await manager.callTool({ name: 'b__echo', arguments: { message: 'two' } })

    expect(text(fromA)).toBe('A:{"message":"one"}')
    expect(text(fromB)).toBe('B:{"message":"two"}')
    expect(serverA.calls).toEqual([{ name: 'echo', arguments: { message: 'one' } }])
    expect(serverB.calls).toEqual([{ name: 'echo', arguments: { message: 'two' } }])
  })

  it('can call every name that tools() returns', async () => {
    const serverA = await startServer({ echo: reply('A'), dir__list: reply('A') })
    const serverB = await startServer({ echo: reply('B') })
    const serverC = await startServer({ plain: reply('C') })
    const manager = new MCPManager([
      await MCPClient.fromHttp(serverA.url, { prefix: 'a' }),
      await MCPClient.fromHttp(serverB.url, { prefix: 'b' }),
      await MCPClient.fromHttp(serverC.url),
    ])

    const answers: Array<string | undefined> = []
    for (const tool of manager.tools()) {
      answers.push(text(await manager.callTool({ name: tool.name })))
    }

    expect(manager.tools().map(t => t.name)).toEqual(['a__echo', 'a__dir__list', 'b__echo', 'plain'])
    expect(answers).toEqual(['A:null', 'A:null', 'B:null', 'C:null'])
    expect(serverA.calls.map(c => c.name)).toEqual(['echo', 'dir__list'])
  })

  it('returns the same result as the owning client', async () => {
    const failing: MCPCallToolResult = { content: [{ type: 'text', text: 'disk full' }], isError: true }
    const server = await startServer({ write: () => failing })
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })
    const manager = new MCPManager([client])

    const viaManager = await manager.callTool({ name: 'fs__write', arguments: { path: '/x' } })
    const viaClient = await client.callTool({ name: 'fs__write', arguments: { path: '/x' } })

    expect(viaManager).toEqual(failing)
    expect(viaManager).toEqual(viaClient)
  })

  it('rejects a full name whose prefix matches no client', async () => {
    const serverA = await startServer({ echo: reply('A') })
    const manager = new MCPManager([await MCPClient.fromHttp(serverA.url, { prefix: 'a' })])

    const attempt = manager.callTool({ name: 'nope__echo', arguments: {} })

    await expect(attempt).rejects.toBeInstanceOf(MCPToolNotFoundError)
    await expect(attempt).rejects.toMatchObject({ toolName: 'nope__echo' })
    expect(serverA.calls).toEqual([])
  })

  it('rejects a bare name that two prefixed clients have', async () => {
    const serverA = await startServer({ echo: reply('A') })
    const serverB = await startServer({ echo: reply('B') })
    const manager = new MCPManager([
      await MCPClient.fromHttp(serverA.url, { prefix: 'a' }),
      await MCPClient.fromHttp(serverB.url, { prefix: 'b' }),
    ])

    await expect(manager.callTool({ name: 'echo' })).rejects.toBeInstanceOf(MCPToolNotFoundError)
    expect(serverA.calls).toEqual([])
    expect(serverB.calls).toEqual([])
  })

  it('rejects a bare name even when exactly one prefixed client has it', async () => {
    const serverA = await startServer({ echo: reply('A') })
    const serverB = await startServer({ other: reply('B') })
    const manager = new MCPManager([
      await MCPClient.fromHttp(serverA.url, { prefix: 'a' }),
      await MCPClient.fromHttp(serverB.url, { prefix: 'b' }),
    ])

    await expect(manager.callTool({ name: 'echo' })).rejects.toBeInstanceOf(MCPToolNotFoundError)
    expect(serverA.calls).toEqual([])
  })

  it('routes the name of a client without a prefix, and not to a prefixed client with the same bare name', async () => {
    const prefixed = await startServer({ echo: reply('prefixed') })
    const plain = await startServer({ echo: reply('plain') })
    const manager = new MCPManager([
      await MCPClient.fromHttp(plain.url),
      await MCPClient.fromHttp(prefixed.url, { prefix: 'p' }),
    ])

    const result = await manager.callTool({ name: 'echo' })

    expect(text(result)).toBe('plain:null')
    expect(prefixed.calls).toEqual([])
  })

  it('routes a name that two clients expose to the later client, the one whose tool tools() returns', async () => {
    const first = await startServer({ echo: reply('first') })
    const second = await startServer({ echo: reply('second') })
    const manager = new MCPManager([
      await MCPClient.fromHttp(first.url),
      await MCPClient.fromHttp(second.url),
    ])

    const result = await manager.callTool({ name: 'echo' })

    expect(text(result)).toBe('second:null')
    expect(first.calls).toEqual([])
  })

  it('lists the tools again once and calls a tool a server added after the last listing', async () => {
    const serverA = await startServer({ echo: reply('A') })
    const serverB = await startServer({ echo: reply('B') })
    const manager = new MCPManager([
      await MCPClient.fromHttp(serverA.url, { prefix: 'a' }),
      await MCPClient.fromHttp(serverB.url, { prefix: 'b' }),
    ])
    serverB.tools.set('added', reply('new'))

    const result = await manager.callTool({ name: 'b__added' })

    expect(text(result)).toBe('new:null')
    expect(manager.tools().map(t => t.name)).toContain('b__added')
  })

  it('lists the tools of every server again exactly once before it rejects an unknown name', async () => {
    const serverA = await startServer({ echo: reply('A') })
    const serverB = await startServer({ echo: reply('B') })
    const manager = new MCPManager([
      await MCPClient.fromHttp(serverA.url, { prefix: 'a' }),
      await MCPClient.fromHttp(serverB.url, { prefix: 'b' }),
    ])

    await expect(manager.callTool({ name: 'a__missing' })).rejects.toBeInstanceOf(MCPToolNotFoundError)

    expect(serverA.listCount()).toBe(2)
    expect(serverB.listCount()).toBe(2)
  })

  it('does not list the tools again for a known name', async () => {
    const serverA = await startServer({ echo: reply('A') })
    const manager = new MCPManager([await MCPClient.fromHttp(serverA.url, { prefix: 'a' })])

    await manager.callTool({ name: 'a__echo' })

    expect(serverA.listCount()).toBe(1)
  })

  it('rejects with the error of the server when the tool is gone from the server but still listed', async () => {
    const serverA = await startServer({ echo: reply('A') })
    const manager = new MCPManager([await MCPClient.fromHttp(serverA.url, { prefix: 'a' })])
    serverA.tools.delete('echo')

    await expect(manager.callTool({ name: 'a__echo' })).rejects.toBeInstanceOf(McpError)
  })

  it('skips a disconnected client of the pool: the tools of the other clients still work', async () => {
    const serverA = await startServer({ echo: reply('A') })
    const serverB = await startServer({ echo: reply('B') })
    const clientB = await MCPClient.fromHttp(serverB.url, { prefix: 'b' })
    const manager = new MCPManager([await MCPClient.fromHttp(serverA.url, { prefix: 'a' }), clientB])
    await clientB.disconnect()

    const result = await manager.callTool({ name: 'a__echo' })

    expect(text(result)).toBe('A:null')
    expect(manager.tools().map(t => t.name)).toEqual(['a__echo'])
  })

  it('rejects with MCPNotConnectedError naming the server for a tool that only a disconnected client lists', async () => {
    const serverA = await startServer({ echo: reply('A') })
    const serverB = await startServer({ echo: reply('B') })
    const clientB = await MCPClient.fromHttp(serverB.url, { prefix: 'b' })
    const manager = new MCPManager([await MCPClient.fromHttp(serverA.url, { prefix: 'a' }), clientB])
    await clientB.disconnect()

    const error = await manager.callTool({ name: 'b__echo' }).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(MCPNotConnectedError)
    expect((error as MCPNotConnectedError).server).toBe(serverB.url)
    expect((error as Error).message).toContain(serverB.url)
    expect(serverB.calls).toEqual([])
  })

  it('calls the connected client when a disconnected later client lists the same name', async () => {
    const serverA = await startServer({ echo: reply('A') })
    const serverB = await startServer({ echo: reply('B') })
    const clientB = await MCPClient.fromHttp(serverB.url)
    const manager = new MCPManager([await MCPClient.fromHttp(serverA.url), clientB])
    await clientB.disconnect()

    const result = await manager.callTool({ name: 'echo' })

    expect(text(result)).toBe('A:null')
  })

  it('does not list the tools of a disconnected client again for an unknown name', async () => {
    const serverA = await startServer({ echo: reply('A') })
    const serverB = await startServer({ echo: reply('B') })
    const clientB = await MCPClient.fromHttp(serverB.url, { prefix: 'b' })
    const manager = new MCPManager([await MCPClient.fromHttp(serverA.url, { prefix: 'a' }), clientB])
    await clientB.disconnect()

    await expect(manager.callTool({ name: 'nope' })).rejects.toBeInstanceOf(MCPToolNotFoundError)

    expect(serverA.listCount()).toBe(2)
    expect(serverB.listCount()).toBe(1)
  })

  it('routes to a server added with addServer() and no longer to one removed with removeServer()', async () => {
    const serverA = await startServer({ echo: reply('A') })
    const serverB = await startServer({ echo: reply('B') })
    const manager = new MCPManager([await MCPClient.fromHttp(serverA.url, { prefix: 'a' })])

    await manager.addServer({ url: serverB.url, prefix: 'b' })
    const added = await manager.callTool({ name: 'b__echo' })
    await manager.removeServer(serverA.url)

    expect(text(added)).toBe('B:null')
    await expect(manager.callTool({ name: 'a__echo' })).rejects.toBeInstanceOf(MCPToolNotFoundError)
    expect(serverA.calls).toEqual([])
  })

  it('keeps concurrent calls apart', async () => {
    const serverA = await startServer({ echo: reply('A') })
    const serverB = await startServer({ echo: reply('B') })
    const manager = new MCPManager([
      await MCPClient.fromHttp(serverA.url, { prefix: 'a' }),
      await MCPClient.fromHttp(serverB.url, { prefix: 'b' }),
    ])

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        manager.callTool({ name: i % 2 === 0 ? 'a__echo' : 'b__echo', arguments: { i } })),
    )

    expect(results.map(text)).toEqual(
      Array.from({ length: 10 }, (_, i) => `${i % 2 === 0 ? 'A' : 'B'}:{"i":${i}}`),
    )
    expect(serverA.calls).toHaveLength(5)
    expect(serverB.calls).toHaveLength(5)
  })

  it('rejects when the pool is empty', async () => {
    const manager = new MCPManager([])

    await expect(manager.callTool({ name: 'echo' })).rejects.toBeInstanceOf(MCPToolNotFoundError)
  })

})
