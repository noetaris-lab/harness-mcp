import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { readFile } from 'node:fs/promises'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { LLM, Message } from '@noetaris/harness-types'

// The files next to this one are code blocks of README.md as modules: they are type-checked with
// the sources and run here. The README shows the same code, with the package imported by its name.

const SOURCE_IMPORT = "from '../index.js'"
const README_IMPORT = "from '@noetaris/harness-mcp'"

// Each fake server is a real MCP server from the SDK, reached over an in-memory transport. The
// HTTP transport module is replaced so that MCPClient.fromHttp(url) connects to the fake server
// registered under that URL.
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
  /** Names of the tools the server has now. Every tool answers with `<tag>:<JSON of its arguments>`. */
  tools: Set<string>
  /** Every tools/call request the server received, in order. */
  calls: Array<{ name: string; arguments: Record<string, unknown> | undefined }>
  /** Number of tools/list requests the server received. */
  listCount: () => number
  close: () => Promise<void>
}

/** Starts a fake server at `url`; a server started there earlier is replaced. */
async function startServer(url: string, tag: string, toolNames: string[]): Promise<FakeServer> {
  let listed = 0
  const server = new Server({ name: 'fake', version: '0.0.0' }, { capabilities: { tools: {} } })
  const fake: FakeServer = {
    tools: new Set(toolNames),
    calls: [],
    listCount: () => listed,
    close: () => server.close(),
  }
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    listed++
    return { tools: [...fake.tools].map(name => ({ name, description: `${name} tool`, inputSchema: { type: 'object' as const } })) }
  })
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params
    fake.calls.push({ name, arguments: args })
    return { content: [{ type: 'text', text: `${tag}:${JSON.stringify(args ?? null)}` }] }
  })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide as Transport) // as: the SDK transports do not match Transport under exactOptionalPropertyTypes
  registry.transports.set(new URL(url).href, clientSide)
  return fake
}

/** Line ends unified, trailing blanks dropped, runs of empty lines folded into one. */
function normalise(code: string): string {
  return code
    .replaceAll('\r\n', '\n')
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** The code blocks between the README line `heading` and the next heading of any level. */
function codeBlocksUnder(readme: string, heading: string): string[] {
  const start = readme.indexOf(`\n${heading}\n`)
  if (start === -1) return []
  const rest = readme.slice(start + heading.length + 2)
  const end = rest.search(/^#{1,6} /m)
  const section = end === -1 ? rest : rest.slice(0, end)
  return [...section.matchAll(/^```[a-z]*\n([\s\S]*?)^```$/gm)].map(m => m[1] ?? '')
}

/** What the README must show for the module `file` of this folder. */
async function asShownInReadme(file: string): Promise<string> {
  const source = await readFile(new URL(file, import.meta.url), 'utf8')
  expect(source).toContain(SOURCE_IMPORT)
  return normalise(source.replace(SOURCE_IMPORT, README_IMPORT))
}

const readReadme = (): Promise<string> => readFile(new URL('../../README.md', import.meta.url), 'utf8')

afterAll(() => {
  vi.restoreAllMocks()
})

describe("README — Executing a Model's Tool Calls", () => {

  it('shows the code of src/readme/tool-calls.ts', async () => {
    const blocks = codeBlocksUnder(await readReadme(), "## Executing a Model's Tool Calls").map(normalise)

    expect(blocks).toEqual([await asShownInReadme('./tool-calls.ts')])
  })

  it('offers the tools of both servers to the model and sends each tool call to the server that owns it', async () => {
    const search = await startServer('http://localhost:3100/mcp', 'search', ['query'])
    const docs = await startServer('http://localhost:3200/mcp', 'docs', ['query'])
    const { runTools } = await import('./tool-calls.js')

    const offered: string[][] = []
    const llm: LLM = {
      invoke: async (_messages, options) => {
        offered.push((options?.tools ?? []).map(t => t.name))
        return {
          text: '',
          toolCalls: [
            { id: 'call-1', name: 'search__query', input: { q: 'harness' } },
            { id: 'call-2', name: 'docs__query', input: { q: 'mcp' } },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 0, outputTokens: 0 },
        }
      },
    }
    const messages: Message[] = [{ role: 'user', content: 'look it up' }]

    const results = await runTools(llm, messages)

    expect(offered).toEqual([['search__query', 'docs__query']])
    expect(results).toEqual([
      { role: 'tool', toolCallId: 'call-1', content: 'search:{"q":"harness"}' },
      { role: 'tool', toolCallId: 'call-2', content: 'docs:{"q":"mcp"}' },
    ])
    expect(search.calls).toEqual([{ name: 'query', arguments: { q: 'harness' } }])
    expect(docs.calls).toEqual([{ name: 'query', arguments: { q: 'mcp' } }])
  })
})

describe('README — manager.bindObserver', () => {
  const heading = '#### `manager.bindObserver(observer): void`'
  const toolNames = (manager: { tools(): Array<{ name: string }> }): string[] => manager.tools().map(t => t.name)

  let server: FakeServer
  let snippet: typeof import('./per-session-rediscovery.js')
  let consoleError: ReturnType<typeof vi.spyOn>

  beforeAll(async () => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    server = await startServer('http://localhost:3100/mcp', 'server', ['first'])
    snippet = await import('./per-session-rediscovery.js')
  })

  it('shows the code of src/readme/per-session-rediscovery.ts', async () => {
    const blocks = codeBlocksUnder(await readReadme(), heading).map(normalise)

    expect(blocks).toEqual([await asShownInReadme('./per-session-rediscovery.ts')])
  })

  it('lists the tools again when a run starts', async () => {
    expect(toolNames(snippet.manager)).toEqual(['first'])
    server.tools.add('second')

    snippet.rediscoverOnRunStart.onRunStart({})

    await vi.waitFor(() => expect(toolNames(snippet.manager)).toEqual(['first', 'second']))
  })

  it('does not list the tools again when a fork branch starts', async () => {
    const before = server.listCount()

    snippet.rediscoverOnRunStart.onRunStart({ branchPath: ['left'] })
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(server.listCount()).toBe(before)
  })

  it('reports a listing that fails to onRediscoverError and keeps the last tool list', async () => {
    const before = toolNames(snippet.manager)
    await server.close()

    snippet.rediscoverOnRunStart.onRunStart({})

    await vi.waitFor(() => expect(consoleError).toHaveBeenCalledTimes(1))
    expect(consoleError.mock.calls[0]?.[0]).toBe('MCP tools could not be listed again:')
    expect(consoleError.mock.calls[0]?.[1]).toBeInstanceOf(Error)
    expect(toolNames(snippet.manager)).toEqual(before)
  })
})
