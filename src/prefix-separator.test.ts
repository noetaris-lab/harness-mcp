import { describe, it, expect, vi, beforeEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import * as api from './index.js'
import { MCPClient, MCPInvalidToolNameError, MCPManager, MCPToolNotFoundError } from './index.js'
import type { MCPCallToolResult, MCPClientOptions } from './index.js'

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

interface FakeServer {
  url: string
  /** Names of the tools the server has now. */
  tools: Set<string>
  /** The tool name of every tools/call request the server received, in order. */
  calls: string[]
  /** Number of tools/list requests the server received. */
  listCount: () => number
}

let serverSeq = 0

/** A server whose every tool answers with `<tag>:<tool name>`. */
async function startServer(tag: string, toolNames: string[]): Promise<FakeServer> {
  const url = `http://fake-${++serverSeq}.test/mcp`
  let listed = 0
  const fake: FakeServer = { url, tools: new Set(toolNames), calls: [], listCount: () => listed }
  const server = new Server({ name: 'fake', version: '0.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    listed++
    return { tools: [...fake.tools].map(name => ({ name, description: `${name} tool`, inputSchema: { type: 'object' as const } })) }
  })
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name } = request.params
    fake.calls.push(name)
    if (!fake.tools.has(name)) throw new McpError(ErrorCode.InvalidParams, `Tool ${name} not found`)
    return { content: [{ type: 'text', text: `${tag}:${name}` }] }
  })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide as Transport) // as: same exactOptionalPropertyTypes mismatch as the SDK client transports
  registry.transports.set(new URL(url).href, clientSide)
  return fake
}

const text = (result: MCPCallToolResult): string | undefined => result.content[0]?.text
const names = (source: { tools(): Array<{ name: string }> }): string[] => source.tools().map(t => t.name)

/** The rule for tool names that Anthropic and OpenAI apply. */
const PROVIDER_NAME = /^[a-zA-Z0-9_-]{1,64}$/

/** A bare tool name of exactly `length` characters. */
const nameOfLength = (length: number, fill = 'n'): string => fill.repeat(length)

/** Options with a separator of any type, as untyped code or a config file may pass it. */
const withSeparator = (prefixSeparator: unknown): MCPClientOptions =>
  ({ prefix: 'fs', prefixSeparator }) as MCPClientOptions // as: the invalid values under test are not assignable to the option type

beforeEach(() => {
  registry.transports.clear()
})

describe('prefixed tool names', () => {

  it('joins the prefix and the tool name with "__" by default', async () => {
    const server = await startServer('fs', ['echo', 'read_file'])

    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })

    expect(names(client)).toEqual(['fs__echo', 'fs__read_file'])
  })

  it('gives names that match the tool name rule of Anthropic and OpenAI by default', async () => {
    const server = await startServer('fs', ['echo', 'read-file', 'List_2'])

    const client = await MCPClient.fromHttp(server.url, { prefix: 'my-files' })

    expect(names(client)).toHaveLength(3)
    for (const name of names(client)) expect(name).toMatch(PROVIDER_NAME)
  })

  it('joins with "/" when prefixSeparator is "/"', async () => {
    const server = await startServer('fs', ['echo', 'read_file'])

    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs', prefixSeparator: '/' })

    expect(names(client)).toEqual(['fs/echo', 'fs/read_file'])
  })

  it.each(['-', '_', '--', 'x', '_of_'])('joins with the separator %j', async (prefixSeparator) => {
    const server = await startServer('fs', ['echo'])

    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs', prefixSeparator })

    expect(names(client)).toEqual([`fs${prefixSeparator}echo`])
  })

  it('leaves the names of a client without a prefix as the server gives them', async () => {
    const server = await startServer('plain', ['echo', 'dir__list', 'dir-list'])

    const plain = await MCPClient.fromHttp(server.url)
    const withOption = await MCPClient.fromHttp((await startServer('plain', ['echo'])).url, { prefixSeparator: '/' })

    expect(names(plain)).toEqual(['echo', 'dir__list', 'dir-list'])
    expect(names(withOption)).toEqual(['echo'])
  })

  it('keeps the separator after discover() is called again', async () => {
    const server = await startServer('fs', ['echo'])
    const byDefault = await MCPClient.fromHttp(server.url, { prefix: 'fs' })
    const slash = await MCPClient.fromHttp((await startServer('fs', ['echo'])).url, { prefix: 'fs', prefixSeparator: '/' })

    await byDefault.discover()
    await slash.discover()

    expect(names(byDefault)).toEqual(['fs__echo'])
    expect(names(slash)).toEqual(['fs/echo'])
  })

  it('names the tools of a stdio client in the same way', async () => {
    const client = await MCPClient.fromStdio({
      command: process.execPath,
      args: ['-e', STDIO_SERVER],
      prefix: 'local',
    })
    const slash = await MCPClient.fromStdio({
      command: process.execPath,
      args: ['-e', STDIO_SERVER],
      prefix: 'local',
      prefixSeparator: '/',
    })

    try {
      expect(names(client)).toEqual(['local__echo'])
      expect(names(slash)).toEqual(['local/echo'])
    } finally {
      await client.disconnect()
      await slash.disconnect()
    }
  })

})

// A stdio MCP server in one script: answers initialize and tools/list with one tool named echo.
const STDIO_SERVER = `
  let buffer = ''
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    let end
    while ((end = buffer.indexOf('\\n')) !== -1) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1)
      if (line.trim() === '') continue
      const message = JSON.parse(line)
      if (message.id === undefined) continue
      const result = message.method === 'initialize'
        ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'stdio-fake', version: '0.0.0' } }
        : { tools: [{ name: 'echo', description: 'echo tool', inputSchema: { type: 'object' } }] }
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n')
    }
  })
`

describe('MCPClient.callTool with a prefixed name', () => {

  it('sends the bare name to the server when called with the "__" name', async () => {
    const server = await startServer('fs', ['echo'])
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })

    const result = await client.callTool({ name: 'fs__echo' })

    expect(text(result)).toBe('fs:echo')
    expect(server.calls).toEqual(['echo'])
  })

  it('still accepts the bare name', async () => {
    const server = await startServer('fs', ['echo'])
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })

    await client.callTool({ name: 'echo' })

    expect(server.calls).toEqual(['echo'])
  })

  it('does not accept the "/" name on a client with the default separator', async () => {
    const server = await startServer('fs', ['echo'])
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })

    await expect(client.callTool({ name: 'fs/echo' })).rejects.toBeInstanceOf(MCPToolNotFoundError)
    expect(server.calls).toEqual([])
  })

  it('accepts the "/" name and not the "__" name on a client with prefixSeparator "/"', async () => {
    const server = await startServer('fs', ['echo'])
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs', prefixSeparator: '/' })

    const result = await client.callTool({ name: 'fs/echo' })

    expect(text(result)).toBe('fs:echo')
    await expect(client.callTool({ name: 'fs__echo' })).rejects.toBeInstanceOf(MCPToolNotFoundError)
    expect(server.calls).toEqual(['echo'])
  })

  it('calls a tool whose own name contains "__"', async () => {
    const server = await startServer('fs', ['dir__list', '__init', 'end__'])
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })

    expect(names(client)).toEqual(['fs__dir__list', 'fs____init', 'fs__end__'])
    for (const name of names(client)) await client.callTool({ name })
    await client.callTool({ name: 'dir__list' })

    expect(server.calls).toEqual(['dir__list', '__init', 'end__', 'dir__list'])
  })

  it('reads a name as the prefixed name first when it is also the bare name of another tool', async () => {
    const server = await startServer('fs', ['read', 'fs__read'])
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })

    await client.callTool({ name: 'fs__read' })
    await client.callTool({ name: 'fs__fs__read' })

    expect(server.calls).toEqual(['read', 'fs__read'])
  })

  it('calls the tools of a client whose prefix contains the separator', async () => {
    const server = await startServer('ab', ['c', 'd__e'])
    const client = await MCPClient.fromHttp(server.url, { prefix: 'a__b' })

    expect(names(client)).toEqual(['a__b__c', 'a__b__d__e'])
    for (const name of names(client)) await client.callTool({ name })

    expect(server.calls).toEqual(['c', 'd__e'])
  })

  it('finds a tool that the server added later under its "__" name', async () => {
    const server = await startServer('fs', ['echo'])
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })
    server.tools.add('added')

    const result = await client.callTool({ name: 'fs__added' })

    expect(text(result)).toBe('fs:added')
    expect(names(client)).toEqual(['fs__echo', 'fs__added'])
  })

})

describe('prefixSeparator values', () => {

  it.each([
    ['an empty string', ''],
    ['a dot', '.'],
    ['a space', ' '],
    ['a colon', ':'],
    ['two slashes', '//'],
    ['a slash with other characters', '_/_'],
    ['a non-ASCII letter', 'é'],
    ['a number', 5],
    ['null', null],
  ])('rejects %s with a TypeError before it connects', async (_label, prefixSeparator) => {
    const server = await startServer('fs', ['echo'])

    const attempt = MCPClient.fromHttp(server.url, withSeparator(prefixSeparator))

    await expect(attempt).rejects.toBeInstanceOf(TypeError)
    await expect(attempt).rejects.toThrow(/prefixSeparator/)
    expect(server.listCount()).toBe(0)
  })

  it('rejects an invalid separator on a client without a prefix too', async () => {
    const server = await startServer('plain', ['echo'])

    const attempt = MCPClient.fromHttp(server.url, { prefixSeparator: '.' })

    await expect(attempt).rejects.toBeInstanceOf(TypeError)
    expect(server.listCount()).toBe(0)
  })

  it('rejects an invalid separator for a stdio client before it starts the command', async () => {
    const attempt = MCPClient.fromStdio({ command: 'no-such-mcp-server-command', prefix: 'x', prefixSeparator: '.' })

    await expect(attempt).rejects.toBeInstanceOf(TypeError)
    await expect(attempt).rejects.toThrow(/prefixSeparator/)
  })

  it('rejects MCPManager.addServer with an invalid separator and adds no server', async () => {
    const server = await startServer('fs', ['echo'])
    const manager = new MCPManager([])

    const attempt = manager.addServer({ url: server.url, ...withSeparator('.') })

    await expect(attempt).rejects.toBeInstanceOf(TypeError)
    expect(manager.tools()).toEqual([])
  })

})

describe('prefix values', () => {

  it.each([
    ['an empty string', ''],
    ['a dot', 'my.server'],
    ['a slash', 'my/server'],
    ['a space', 'my server'],
    ['a non-ASCII letter', 'serveré'],
    ['33 characters', 'p'.repeat(33)],
    ['a number', 5],
    ['null', null],
  ])('rejects %s with a TypeError before it connects', async (_label, prefix) => {
    const server = await startServer('fs', ['echo'])

    const attempt = MCPClient.fromHttp(server.url, { prefix } as MCPClientOptions) // as: the invalid values under test are not assignable to the option type

    await expect(attempt).rejects.toBeInstanceOf(TypeError)
    await expect(attempt).rejects.toThrow(/prefix must be/)
    expect(server.listCount()).toBe(0)
  })

  it('accepts 32 characters, digits, "_" and "-"', async () => {
    const server = await startServer('fs', ['echo'])
    const prefix = `a-B_9${'p'.repeat(27)}`

    const client = await MCPClient.fromHttp(server.url, { prefix })

    expect(names(client)).toEqual([`${prefix}__echo`])
  })

  it('rejects an invalid prefix for a stdio client before it starts the command', async () => {
    const attempt = MCPClient.fromStdio({ command: 'no-such-mcp-server-command', prefix: 'a.b' })

    await expect(attempt).rejects.toBeInstanceOf(TypeError)
  })

})

describe('tool names model providers do not accept', () => {

  it.each([
    ['a slash', 'dir/list'],
    ['a dot', 'dir.list'],
    ['a space', 'dir list'],
    ['a colon', 'dir:list'],
    ['a non-ASCII letter', 'listé'],
  ])('rejects a tool name with %s, naming the server and the tool', async (_label, toolName) => {
    const server = await startServer('fs', ['echo', toolName])

    const error = await MCPClient.fromHttp(server.url, { prefix: 'fs' }).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(MCPInvalidToolNameError)
    expect(error).toMatchObject({ name: 'MCPInvalidToolNameError', server: server.url, toolName })
    expect((error as Error).message).toContain(server.url)
    expect((error as Error).message).toContain(JSON.stringify(toolName))
  })

  it('rejects such a name on a client without a prefix too', async () => {
    const server = await startServer('plain', ['dir/list'])

    await expect(MCPClient.fromHttp(server.url)).rejects.toBeInstanceOf(MCPInvalidToolNameError)
  })

  it('keeps the last listing when a later listing has such a name', async () => {
    const server = await startServer('fs', ['echo'])
    const client = await MCPClient.fromHttp(server.url, { prefix: 'fs' })
    server.tools.add('dir/list')

    await expect(client.discover()).rejects.toBeInstanceOf(MCPInvalidToolNameError)

    expect(names(client)).toEqual(['fs__echo'])
  })

  it('makes manager.addServer reject and adds no server', async () => {
    const server = await startServer('fs', ['dir.list'])
    const manager = new MCPManager([])

    await expect(manager.addServer({ url: server.url, prefix: 'fs' })).rejects.toBeInstanceOf(MCPInvalidToolNameError)

    expect(manager.tools()).toEqual([])
  })

})

describe('prefixed names longer than 64 characters', () => {

  // prefix "p" + "__" is 3 characters
  it.each([
    ['63 characters', 60],
    ['64 characters', 61],
  ])('keeps a prefixed name of %s as it is', async (_label, bareLength) => {
    const bare = nameOfLength(bareLength)
    const server = await startServer('p', [bare])

    const client = await MCPClient.fromHttp(server.url, { prefix: 'p' })

    expect(names(client)).toEqual([`p__${bare}`])
    expect(names(client)[0]).toHaveLength(bareLength + 3)
  })

  it.each([
    ['65 characters', 62],
    ['66 characters', 63],
    ['200 characters', 197],
  ])('shortens a prefixed name of %s to 64 characters that the providers accept', async (_label, bareLength) => {
    const bare = nameOfLength(bareLength)
    const server = await startServer('p', [bare])

    const client = await MCPClient.fromHttp(server.url, { prefix: 'p' })
    const [name] = names(client)

    expect(name).toHaveLength(64)
    expect(name).toMatch(PROVIDER_NAME)
    expect(name!.startsWith('p__nnnn')).toBe(true)
  })

  it('calls the tool by the shortened name and by its bare name', async () => {
    const bare = nameOfLength(80)
    const server = await startServer('p', [bare])
    const client = await MCPClient.fromHttp(server.url, { prefix: 'p' })
    const [name] = names(client)

    const result = await client.callTool({ name: name! })
    await client.callTool({ name: bare })

    expect(text(result)).toBe(`p:${bare}`)
    expect(server.calls).toEqual([bare, bare])
  })

  it('does not accept the unshortened name', async () => {
    const bare = nameOfLength(80)
    const server = await startServer('p', [bare])
    const client = await MCPClient.fromHttp(server.url, { prefix: 'p' })

    await expect(client.callTool({ name: `p__${bare}` })).rejects.toBeInstanceOf(MCPToolNotFoundError)
    expect(server.calls).toEqual([])
  })

  it('gives the same shortened name on every listing and on every client', async () => {
    const bare = nameOfLength(80)
    const first = await MCPClient.fromHttp((await startServer('p', [bare])).url, { prefix: 'p' })
    const second = await MCPClient.fromHttp((await startServer('p', ['other', bare])).url, { prefix: 'p' })
    const before = names(first)[0]

    await first.discover()

    expect(names(first)[0]).toBe(before)
    expect(names(second)[1]).toBe(before)
  })

  it('gives two long tools that differ only at the end two names and calls each', async () => {
    const one = `${nameOfLength(90)}_one`
    const two = `${nameOfLength(90)}_two`
    const server = await startServer('p', [one, two, 'short'])
    const client = await MCPClient.fromHttp(server.url, { prefix: 'p' })

    const listed = names(client)
    for (const name of listed) await client.callTool({ name })

    expect(new Set(listed).size).toBe(3)
    expect(listed[2]).toBe('p__short')
    expect(server.calls).toEqual([one, two, 'short'])
  })

  it('gives the same long tool of two prefixes two names', async () => {
    const bare = nameOfLength(80)
    const a = await MCPClient.fromHttp((await startServer('a', [bare])).url, { prefix: 'a' })
    const b = await MCPClient.fromHttp((await startServer('b', [bare])).url, { prefix: 'b' })
    const manager = new MCPManager([a, b])

    const listed = names(manager)
    const answers = []
    for (const name of listed) answers.push(text(await manager.callTool({ name })))

    expect(new Set(listed).size).toBe(2)
    expect(answers).toEqual([`a:${bare}`, `b:${bare}`])
  })

  it('shortens a name made of the longest prefix and a long tool name', async () => {
    const prefix = nameOfLength(32, 'p')
    const server = await startServer('long', [nameOfLength(40, 'e'), nameOfLength(40, 'r')])
    const client = await MCPClient.fromHttp(server.url, { prefix })

    const listed = names(client)
    for (const name of listed) await client.callTool({ name })

    expect(listed.map(n => n.length)).toEqual([64, 64])
    expect(new Set(listed).size).toBe(2)
    expect(server.calls).toEqual([nameOfLength(40, 'e'), nameOfLength(40, 'r')])
  })

  it('applies the limit with prefixSeparator "/" as well', async () => {
    const atLimit = nameOfLength(62)
    const over = nameOfLength(63, 'm')
    const server = await startServer('p', [atLimit, over])

    const client = await MCPClient.fromHttp(server.url, { prefix: 'p', prefixSeparator: '/' })
    const listed = names(client)
    await client.callTool({ name: listed[1]! })

    expect(listed[0]).toBe(`p/${atLimit}`)
    expect(listed[1]).toHaveLength(64)
    expect(listed[1]!.startsWith('p/mmmm')).toBe(true)
    expect(server.calls).toEqual([over])
  })

  it('lists a name of exactly 64 characters on a client without a prefix', async () => {
    const bare = nameOfLength(64)
    const server = await startServer('plain', [bare])

    const client = await MCPClient.fromHttp(server.url)

    expect(names(client)).toEqual([bare])
  })

  it('rejects a name longer than 64 characters on a client without a prefix, naming the server and the tool', async () => {
    const bare = nameOfLength(65)
    const server = await startServer('plain', [bare])

    const error = await MCPClient.fromHttp(server.url).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(MCPInvalidToolNameError)
    expect(error).toMatchObject({ server: server.url, toolName: bare })
    expect((error as Error).message).toContain(server.url)
    expect((error as Error).message).toContain(bare)
  })

  it('rejects the listing with MCPToolNameCollisionError when a shortened name is also the name of another tool', async () => {
    const long = nameOfLength(80)
    const probe = await MCPClient.fromHttp((await startServer('p', [long])).url, { prefix: 'p' })
    const shortened = names(probe)[0]!
    // a second tool whose prefixed name is exactly the shortened name of the long one
    const twin = shortened.slice('p__'.length)
    const server = await startServer('p', [long, twin])

    const attempt = MCPClient.fromHttp(server.url, { prefix: 'p' })

    expect(api).toHaveProperty('MCPToolNameCollisionError')
    await expect(attempt).rejects.toMatchObject({
      name: 'MCPToolNameCollisionError',
      toolName: shortened,
      serverToolNames: [long, twin],
    })
  })

  it('keeps the last good listing when a later listing has such a collision', async () => {
    const long = nameOfLength(80)
    const server = await startServer('p', [long])
    const client = await MCPClient.fromHttp(server.url, { prefix: 'p' })
    const shortened = names(client)[0]!
    server.tools.add(shortened.slice('p__'.length))

    await expect(client.discover()).rejects.toMatchObject({ name: 'MCPToolNameCollisionError' })

    expect(names(client)).toEqual([shortened])
    await client.callTool({ name: shortened })
    expect(server.calls).toEqual([long])
  })

})

describe('MCPManager with prefixed clients', () => {

  it('lists and calls the tools of two servers under their "__" names', async () => {
    const a = await startServer('A', ['echo'])
    const b = await startServer('B', ['echo'])
    const manager = new MCPManager([
      await MCPClient.fromHttp(a.url, { prefix: 'a' }),
      await MCPClient.fromHttp(b.url, { prefix: 'b' }),
    ])

    const fromA = await manager.callTool({ name: 'a__echo' })
    const fromB = await manager.callTool({ name: 'b__echo' })

    expect(names(manager)).toEqual(['a__echo', 'b__echo'])
    expect([text(fromA), text(fromB)]).toEqual(['A:echo', 'B:echo'])
  })

  it('rejects the "/" name of a client with the default separator', async () => {
    const a = await startServer('A', ['echo'])
    const manager = new MCPManager([await MCPClient.fromHttp(a.url, { prefix: 'a' })])

    await expect(manager.callTool({ name: 'a/echo' })).rejects.toBeInstanceOf(MCPToolNotFoundError)
    expect(a.calls).toEqual([])
  })

  it('routes for clients with different separators in one pool', async () => {
    const a = await startServer('A', ['echo'])
    const b = await startServer('B', ['echo'])
    const c = await startServer('C', ['echo'])
    const manager = new MCPManager([
      await MCPClient.fromHttp(a.url, { prefix: 'a' }),
      await MCPClient.fromHttp(b.url, { prefix: 'b', prefixSeparator: '/' }),
      await MCPClient.fromHttp(c.url, { prefix: 'c', prefixSeparator: '-' }),
    ])

    const answers = []
    for (const name of names(manager)) answers.push(text(await manager.callTool({ name })))

    expect(names(manager)).toEqual(['a__echo', 'b/echo', 'c-echo'])
    expect(answers).toEqual(['A:echo', 'B:echo', 'C:echo'])
  })

  it('addServer takes prefixSeparator and uses "__" without it', async () => {
    const a = await startServer('A', ['echo'])
    const b = await startServer('B', ['echo'])
    const manager = new MCPManager([])

    await manager.addServer({ url: a.url, prefix: 'a' })
    await manager.addServer({ url: b.url, prefix: 'b', prefixSeparator: '/' })
    const fromB = await manager.callTool({ name: 'b/echo' })

    expect(names(manager)).toEqual(['a__echo', 'b/echo'])
    expect(text(fromB)).toBe('B:echo')
  })

  it('gives the call to the later client when two prefixes and tool names join to the same name', async () => {
    const first = await startServer('first', ['b__c'])
    const second = await startServer('second', ['c'])
    const manager = new MCPManager([
      await MCPClient.fromHttp(first.url, { prefix: 'a' }),
      await MCPClient.fromHttp(second.url, { prefix: 'a__b' }),
    ])

    const result = await manager.callTool({ name: 'a__b__c' })

    expect(names(manager)).toEqual(['a__b__c'])
    expect(text(result)).toBe('second:c')
    expect(first.calls).toEqual([])
  })

  it('loads prefixSeparator from a config file', async () => {
    const a = await startServer('A', ['echo'])
    const b = await startServer('B', ['echo'])
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-separator-'))
    const configPath = path.join(dir, 'mcp.config.json')
    fs.writeFileSync(configPath, JSON.stringify({
      servers: [
        { url: a.url, prefix: 'a' },
        { url: b.url, prefix: 'b', prefixSeparator: '/' },
      ],
    }))

    try {
      const manager = await MCPManager.fromConfig(configPath)

      expect(names(manager)).toEqual(['a__echo', 'b/echo'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

})
