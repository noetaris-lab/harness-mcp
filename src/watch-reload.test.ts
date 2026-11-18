import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MCPClient } from './mcp-client.js'
import { MCPManager } from './mcp-manager.js'
import { MCPConfigParseError } from './mcp-config-loader.js'
import { startFakeServer, startFakeStdioServer, resetFakeServers, gate, type FakeServer } from './test-support/fake-mcp-server.js'

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', async () =>
  (await import('./test-support/fake-mcp-server.js')).httpTransportMock)

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', async () =>
  (await import('./test-support/fake-mcp-server.js')).stdioTransportMock)

// The file watcher is replaced: a test says when the file "changed". The config file itself is a
// real file, read by the real loader.
const watcher = vi.hoisted(() => ({ change: undefined as (() => void) | undefined }))

vi.mock('node:fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs')>(),
  watch: () => ({
    on(event: string, handler: () => void) {
      if (event === 'change') watcher.change = handler
      return this
    },
    close() {},
  }),
}))

type Entry =
  | { url: string; prefix?: string; prefixSeparator?: string; headers?: Record<string, string> }
  | { transport: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; prefix?: string }

let dir: string
let configPath: string
let stop: (() => Promise<void>) | undefined
let errors: Error[]

function writeConfig(entries: Entry[]): void {
  writeFileSync(configPath, JSON.stringify({ servers: entries }))
}

/** Rewrites the config file and reports the change to the manager that watches it. */
function changeConfig(entries: Entry[]): void {
  writeConfig(entries)
  watcher.change!()
}

async function watching(manager: MCPManager): Promise<void> {
  stop = await manager.watch(configPath, { onError: (err) => { errors.push(err) } })
}

const names = (manager: MCPManager): string[] => manager.tools().map(t => t.name)

beforeEach(() => {
  resetFakeServers()
  dir = mkdtempSync(join(tmpdir(), 'harness-mcp-watch-'))
  configPath = join(dir, 'mcp.config.json')
  errors = []
  watcher.change = undefined
})

afterEach(async () => {
  await stop?.()
  stop = undefined
  rmSync(dir, { recursive: true, force: true })
})

describe('MCPManager.watch() — a reload that fails', () => {

  it.each([
    { change: 'prefix', before: { prefix: 'old' }, after: { prefix: 'new' }, oldName: 'old__x' },
    { change: 'prefixSeparator', before: { prefix: 'p', prefixSeparator: '-' }, after: { prefix: 'p' }, oldName: 'p-x' },
  ])('keeps the old client of a server whose $change changed when a server after it fails to connect', async ({ before, after, oldName }) => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const b = startFakeServer('http://b/mcp', ['y'])
    b.listError = new Error('b is broken')
    const clientA = await MCPClient.fromHttp(a.url, before)
    const manager = new MCPManager([clientA])
    await watching(manager)

    changeConfig([{ url: a.url, ...after }, { url: b.url }])
    await vi.waitFor(() => expect(errors).toHaveLength(1))

    expect(errors[0]!.message).toMatch(/b is broken/)
    expect(names(manager)).toEqual([oldName])
    expect(clientA.tools().map(t => t.name)).toEqual([oldName])
    await expect(manager.callTool({ name: oldName })).resolves.toMatchObject({ content: [{ text: `${a.url}:x` }] })
    // the connection of the old client is the only one left
    expect([a.opened(), a.open(), b.open()]).toEqual([2, 1, 0])
  })

  it('disconnects every server the reload connected and leaves the pool as it was', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const b = startFakeServer('http://b/mcp', ['y'])
    const c = startFakeServer('http://c/mcp', ['z'])
    c.listError = new Error('c is broken')
    const manager = new MCPManager([await MCPClient.fromHttp(a.url)])
    await watching(manager)

    changeConfig([{ url: a.url }, { url: b.url }, { url: c.url }])
    await vi.waitFor(() => expect(errors).toHaveLength(1))

    expect(errors[0]!.message).toMatch(/c is broken/)
    expect(names(manager)).toEqual(['x'])
    expect([a.open(), b.opened(), b.open(), c.open()]).toEqual([1, 1, 0, 0])
  })

  it('reports the error of the connection when disconnecting a server of the reload fails too', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const b = startFakeServer('http://b/mcp', ['y'])
    b.closeError = new Error('close is broken')
    const c = startFakeServer('http://c/mcp', ['z'])
    c.listError = new Error('c is broken')
    const manager = new MCPManager([await MCPClient.fromHttp(a.url)])
    await watching(manager)

    changeConfig([{ url: a.url }, { url: b.url }, { url: c.url }])
    await vi.waitFor(() => expect(errors).toHaveLength(1))

    expect(errors[0]!.message).toMatch(/c is broken/)
    expect(names(manager)).toEqual(['x'])
  })

  it('applies the next change of the file after a reload that failed', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const b = startFakeServer('http://b/mcp', ['y'])
    b.listError = new Error('b is broken')
    const manager = new MCPManager([await MCPClient.fromHttp(a.url, { prefix: 'old' })])
    await watching(manager)
    changeConfig([{ url: a.url, prefix: 'new' }, { url: b.url }])
    await vi.waitFor(() => expect(errors).toHaveLength(1))

    b.listError = undefined
    changeConfig([{ url: a.url, prefix: 'new' }, { url: b.url }])
    await vi.waitFor(() => expect(names(manager)).toEqual(['new__x', 'y']))

    expect(errors).toHaveLength(1)
    expect([a.open(), b.open()]).toEqual([1, 1])
  })

  it('leaves the pool as it was when the file is not valid', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const manager = new MCPManager([await MCPClient.fromHttp(a.url)])
    await watching(manager)

    writeFileSync(configPath, '{ "servers": ')
    watcher.change!()
    await vi.waitFor(() => expect(errors).toHaveLength(1))

    expect(errors[0]).toBeInstanceOf(MCPConfigParseError)
    expect(names(manager)).toEqual(['x'])
    expect(a.open()).toBe(1)
  })

})

describe('MCPManager.watch() — a reload that succeeds', () => {

  it('replaces a server whose prefix changed and closes the old connection', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const b = startFakeServer('http://b/mcp', ['y'])
    const clientA = await MCPClient.fromHttp(a.url, { prefix: 'old' })
    const manager = new MCPManager([clientA, await MCPClient.fromHttp(b.url)])
    await watching(manager)

    changeConfig([{ url: a.url, prefix: 'new' }, { url: b.url }])
    await vi.waitFor(() => expect(names(manager)).toEqual(['y', 'new__x']))
    await vi.waitFor(() => expect(a.open()).toBe(1))

    expect(() => clientA.tools()).toThrow(/not connected/)
    expect([a.opened(), b.opened(), b.open()]).toEqual([2, 1, 1])
    expect(errors).toEqual([])
  })

  it('removes every server that is not in the file any more, also when disconnecting one of them fails', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    a.closeError = new Error('close of a is broken')
    const b = startFakeServer('http://b/mcp', ['y'])
    const c = startFakeServer('http://c/mcp', ['z'])
    const manager = new MCPManager([await MCPClient.fromHttp(a.url), await MCPClient.fromHttp(b.url)])
    await watching(manager)

    changeConfig([{ url: c.url }])
    await vi.waitFor(() => expect(errors).toHaveLength(1))

    expect(errors[0]!.message).toMatch(/close of a is broken/)
    expect(names(manager)).toEqual(['z'])
    await vi.waitFor(() => expect([a.open(), b.open(), c.open()]).toEqual([0, 0, 1]))
  })

})

describe('MCPManager.watch() — the pool while a reload is running', () => {

  it('shows the pool of before the reload until every new server is connected', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const b = startFakeServer('http://b/mcp', ['y'])
    const manager = new MCPManager([await MCPClient.fromHttp(a.url, { prefix: 'old' })])
    await watching(manager)
    const slow = gate()
    b.listGate = slow.promise

    changeConfig([{ url: a.url, prefix: 'new' }, { url: b.url }])
    await vi.waitFor(() => expect(b.listed()).toBe(1))

    expect(names(manager)).toEqual(['old__x'])
    await expect(manager.callTool({ name: 'old__x' })).resolves.toMatchObject({ content: [{ text: `${a.url}:x` }] })

    slow.release()
    await vi.waitFor(() => expect(names(manager)).toEqual(['new__x', 'y']))
    await expect(manager.callTool({ name: 'new__x' })).resolves.toMatchObject({ content: [{ text: `${a.url}:x` }] })
    await vi.waitFor(() => expect(a.open()).toBe(1))
    expect(errors).toEqual([])
  })

  it('keeps a server that addServer() added while the reload was connecting', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const b = startFakeServer('http://b/mcp', ['y'])
    const c = startFakeServer('http://c/mcp', ['z'])
    const manager = new MCPManager([await MCPClient.fromHttp(a.url)])
    await watching(manager)
    const slow = gate()
    b.listGate = slow.promise

    changeConfig([{ url: a.url }, { url: b.url }])
    await vi.waitFor(() => expect(b.listed()).toBe(1))
    await manager.addServer({ url: c.url })
    slow.release()

    await vi.waitFor(() => expect(names(manager)).toEqual(['x', 'z', 'y']))
  })

  it('runs the reload of a second change after the reload of the first one has ended', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const b = startFakeServer('http://b/mcp', ['y'])
    const manager = new MCPManager([await MCPClient.fromHttp(a.url)])
    await watching(manager)
    const slow = gate()
    b.listGate = slow.promise

    changeConfig([{ url: a.url }, { url: b.url }])
    await vi.waitFor(() => expect(b.listed()).toBe(1))
    // the file changes again while the first reload still waits for b: b is not wanted any more
    changeConfig([{ url: a.url }])
    await new Promise(resolve => setTimeout(resolve, 150)) // longer than the debounce: a second reload would have started
    expect(names(manager)).toEqual(['x'])
    b.listGate = undefined
    slow.release()

    await vi.waitFor(() => expect(b.open()).toBe(0))
    expect(names(manager)).toEqual(['x'])
    expect([a.opened(), a.open(), b.opened()]).toEqual([1, 1, 1])
    expect(errors).toEqual([])
  })

  it('runs one more reload, with the last content, for several changes during a reload', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const b = startFakeServer('http://b/mcp', ['y'])
    const c = startFakeServer('http://c/mcp', ['z'])
    const manager = new MCPManager([await MCPClient.fromHttp(a.url)])
    await watching(manager)
    const slow = gate()
    b.listGate = slow.promise

    changeConfig([{ url: a.url }, { url: b.url }])
    await vi.waitFor(() => expect(b.listed()).toBe(1))
    changeConfig([{ url: a.url }])
    await new Promise(resolve => setTimeout(resolve, 150))
    changeConfig([{ url: c.url }])
    await new Promise(resolve => setTimeout(resolve, 150))
    slow.release()

    await vi.waitFor(() => expect(names(manager)).toEqual(['z']))
    await vi.waitFor(() => expect([a.open(), b.open(), c.open()]).toEqual([0, 0, 1]))
    expect([a.opened(), b.opened(), c.opened()]).toEqual([1, 1, 1])
    expect(errors).toEqual([])
  })

})

describe('MCPManager.watch() — which server of the file is which client of the pool', () => {

  const stdio = (args: string[], more: { prefix?: string; env?: Record<string, string> } = {}): Entry =>
    ({ transport: 'stdio', command: 'npx', args, ...more })

  it('keeps two stdio servers of one command apart: nothing is connected again when nothing changed', async () => {
    const one = startFakeStdioServer('npx', ['one'], ['x'])
    const two = startFakeStdioServer('npx', ['two'], ['y'])
    const marker = startFakeServer('http://marker/mcp', ['m'])
    const manager = new MCPManager([
      await MCPClient.fromStdio({ command: 'npx', args: ['one'], prefix: 'a' }),
      await MCPClient.fromStdio({ command: 'npx', args: ['two'], prefix: 'b' }),
    ])
    await watching(manager)

    // the marker server shows that the reload has ended
    changeConfig([stdio(['one'], { prefix: 'a' }), stdio(['two'], { prefix: 'b' }), { url: marker.url }])
    await vi.waitFor(() => expect(names(manager)).toContain('m'))

    expect(names(manager)).toEqual(['a__x', 'b__y', 'm'])
    expect([one.opened(), one.open(), two.opened(), two.open()]).toEqual([1, 1, 1, 1])
    expect(errors).toEqual([])
  })

  it('removes the client of the stdio entry that left the file, not the other one of the same command', async () => {
    const one = startFakeStdioServer('npx', ['one'], ['x'])
    const two = startFakeStdioServer('npx', ['two'], ['y'])
    const manager = new MCPManager([
      await MCPClient.fromStdio({ command: 'npx', args: ['one'] }),
      await MCPClient.fromStdio({ command: 'npx', args: ['two'] }),
    ])
    await watching(manager)

    changeConfig([stdio(['one'])])
    await vi.waitFor(() => expect(two.open()).toBe(0))

    expect(names(manager)).toEqual(['x'])
    expect([one.opened(), one.open(), two.opened()]).toEqual([1, 1, 1])
    expect(errors).toEqual([])
  })

  it('replaces only the stdio server whose args changed', async () => {
    const one = startFakeStdioServer('npx', ['one'], ['x'])
    const two = startFakeStdioServer('npx', ['two'], ['y'])
    const three = startFakeStdioServer('npx', ['three'], ['z'])
    const manager = new MCPManager([
      await MCPClient.fromStdio({ command: 'npx', args: ['one'] }),
      await MCPClient.fromStdio({ command: 'npx', args: ['two'] }),
    ])
    await watching(manager)

    changeConfig([stdio(['three']), stdio(['two'])])
    await vi.waitFor(() => expect(one.open()).toBe(0))

    expect(names(manager)).toEqual(['y', 'z'])
    expect([two.opened(), two.open(), three.opened(), three.open()]).toEqual([1, 1, 1, 1])
    expect(errors).toEqual([])
  })

  it('connects a stdio server again when its env changed', async () => {
    const one = startFakeStdioServer('npx', ['one'], ['x'])
    const manager = new MCPManager([await MCPClient.fromStdio({ command: 'npx', args: ['one'], env: { KEY: 'old' } })])
    await watching(manager)

    changeConfig([stdio(['one'], { env: { KEY: 'new' } })])
    await vi.waitFor(() => expect([one.opened(), one.open()]).toEqual([2, 1]))

    expect(names(manager)).toEqual(['x'])
    expect(errors).toEqual([])
  })

  it('connects an HTTP server again when its headers changed', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const manager = new MCPManager([await MCPClient.fromHttp(a.url, { headers: { Authorization: 'Bearer old' } })])
    await watching(manager)

    changeConfig([{ url: a.url, headers: { Authorization: 'Bearer new' } }])
    await vi.waitFor(() => expect([a.opened(), a.open()]).toEqual([2, 1]))

    expect(names(manager)).toEqual(['x'])
    expect(errors).toEqual([])
  })

  it('keeps a server whose args, env and headers are written again with the same values', async () => {
    const one = startFakeStdioServer('npx', ['one'], ['x'])
    const a = startFakeServer('http://a/mcp', ['y'])
    const marker = startFakeServer('http://marker/mcp', ['m'])
    const manager = new MCPManager([
      await MCPClient.fromStdio({ command: 'npx', args: ['one'], env: { A: '1', B: '2' } }),
      await MCPClient.fromHttp(a.url, { headers: { 'X-A': '1', 'X-B': '2' } }),
    ])
    await watching(manager)

    changeConfig([stdio(['one'], { env: { B: '2', A: '1' } }), { url: a.url, headers: { 'X-B': '2', 'X-A': '1' } }, { url: marker.url }])
    await vi.waitFor(() => expect(names(manager)).toContain('m'))

    expect([one.opened(), a.opened()]).toEqual([1, 1])
    expect(errors).toEqual([])
  })


  it('keeps a server when the args and headers objects it was added with are changed afterwards', async () => {
    const one = startFakeStdioServer('npx', ['one'], ['x'])
    const a = startFakeServer('http://a/mcp', ['y'])
    const marker = startFakeServer('http://marker/mcp', ['m'])
    const manager = new MCPManager([])
    const args = ['one']
    const env = { KEY: 'value' }
    const headers = { Authorization: 'Bearer token' }
    await manager.addServer({ command: 'npx', args, env })
    await manager.addServer({ url: a.url, headers })
    await watching(manager)

    args[0] = 'other'
    env.KEY = 'other'
    headers.Authorization = 'other'
    changeConfig([stdio(['one'], { env: { KEY: 'value' } }), { url: a.url, headers: { Authorization: 'Bearer token' } }, { url: marker.url }])
    await vi.waitFor(() => expect(names(manager)).toContain('m'))

    expect([one.opened(), a.opened()]).toEqual([1, 1])
    expect(errors).toEqual([])
  })

  it('gives a server that the file lists twice two clients, and keeps both on the next reload', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const marker = startFakeServer('http://marker/mcp', ['m'])
    const manager = new MCPManager([await MCPClient.fromHttp(a.url)])
    await watching(manager)

    changeConfig([{ url: a.url }, { url: a.url }])
    await vi.waitFor(() => expect(a.opened()).toBe(2))
    changeConfig([{ url: a.url }, { url: a.url }, { url: marker.url }])
    await vi.waitFor(() => expect(names(manager)).toContain('m'))

    expect([a.opened(), a.open()]).toEqual([2, 2])
    expect(errors).toEqual([])
    await manager.removeServer(a.url)
    await manager.removeServer(a.url)
  })

  it('takes empty args, env and headers for missing ones', async () => {
    const bare = startFakeStdioServer('npx', [], ['x'])
    const a = startFakeServer('http://a/mcp', ['y'])
    const marker = startFakeServer('http://marker/mcp', ['m'])
    const manager = new MCPManager([
      await MCPClient.fromStdio({ command: 'npx' }),
      await MCPClient.fromHttp(a.url, { headers: {} }),
    ])
    await watching(manager)

    changeConfig([stdio([], { env: {} }), { url: a.url }, { url: marker.url }])
    await vi.waitFor(() => expect(names(manager)).toContain('m'))

    expect([bare.opened(), a.opened()]).toEqual([1, 1])
    expect(errors).toEqual([])
  })

})

describe('MCPManager.watch() — addServer() and removeServer() while a reload is connecting', () => {

  it('closes a removed server once when the reload removes it too', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const b = startFakeServer('http://b/mcp', ['y'])
    const c = startFakeServer('http://c/mcp', ['z'])
    const clientB = await MCPClient.fromHttp(b.url)
    const disconnect = vi.spyOn(clientB, 'disconnect')
    const manager = new MCPManager([await MCPClient.fromHttp(a.url), clientB])
    await watching(manager)
    const slow = gate()
    c.listGate = slow.promise

    changeConfig([{ url: a.url }, { url: c.url }])
    await vi.waitFor(() => expect(c.listed()).toBe(1))
    await manager.removeServer(b.url)
    slow.release()

    await vi.waitFor(() => expect(names(manager)).toEqual(['x', 'z']))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(disconnect).toHaveBeenCalledOnce()
    expect([a.open(), b.open(), c.open()]).toEqual([1, 0, 1])
    expect(errors).toEqual([])
  })

  it('puts the new client in the pool when the client it replaces was removed meanwhile', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const c = startFakeServer('http://c/mcp', ['z'])
    const manager = new MCPManager([await MCPClient.fromHttp(a.url, { prefix: 'old' })])
    await watching(manager)
    const slow = gate()
    c.listGate = slow.promise

    changeConfig([{ url: a.url, prefix: 'new' }, { url: c.url }])
    await vi.waitFor(() => expect(c.listed()).toBe(1))
    await manager.removeServer(a.url)
    expect(names(manager)).toEqual([])
    slow.release()

    await vi.waitFor(() => expect(names(manager)).toEqual(['new__x', 'z']))
    await vi.waitFor(() => expect([a.opened(), a.open(), c.open()]).toEqual([2, 1, 1]))
    expect(errors).toEqual([])
  })

  it('keeps one client for a server that addServer() added while the reload was connecting the same server', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const b = startFakeServer('http://b/mcp', ['y'])
    const manager = new MCPManager([await MCPClient.fromHttp(a.url)])
    await watching(manager)
    const slow = gate()
    b.listGate = slow.promise

    changeConfig([{ url: a.url }, { url: b.url }])
    await vi.waitFor(() => expect(b.listed()).toBe(1))
    b.listGate = undefined
    await manager.addServer({ url: b.url })
    slow.release()

    await vi.waitFor(() => expect([b.opened(), b.open()]).toEqual([2, 1]))
    expect(names(manager)).toEqual(['x', 'y'])
    expect(errors).toEqual([])
  })

})

describe('MCPManager.watch() — stopping and a failing onError', () => {

  it('does not change the pool after watching was stopped, and resolves when the running reload has ended', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const b = startFakeServer('http://b/mcp', ['y'])
    const manager = new MCPManager([await MCPClient.fromHttp(a.url)])
    await watching(manager)
    const slow = gate()
    b.listGate = slow.promise
    changeConfig([{ url: a.url }, { url: b.url }])
    await vi.waitFor(() => expect(b.listed()).toBe(1))

    let stopped = false
    const stopping = stop!().then(() => { stopped = true })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(stopped).toBe(false)
    slow.release()
    await stopping

    // the server the reload had connected is closed again, and nothing is added later
    expect(names(manager)).toEqual(['x'])
    expect([a.open(), b.opened(), b.open()]).toEqual([1, 1, 0])
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(names(manager)).toEqual(['x'])
    expect(errors).toEqual([])
  })

  it('starts no further connect after watching was stopped', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const b = startFakeServer('http://b/mcp', ['y'])
    const c = startFakeServer('http://c/mcp', ['z'])
    const d = startFakeServer('http://d/mcp', ['w'])
    const manager = new MCPManager([await MCPClient.fromHttp(a.url)])
    await watching(manager)
    const slow = gate()
    b.listGate = slow.promise
    changeConfig([{ url: a.url }, { url: b.url }, { url: c.url }, { url: d.url }])
    await vi.waitFor(() => expect(b.listed()).toBe(1))

    const stopping = stop!()
    slow.release()
    await stopping

    expect([b.opened(), c.opened(), d.opened()]).toEqual([1, 0, 0])
    expect(b.open()).toBe(0)
    expect(names(manager)).toEqual(['x'])
    expect(errors).toEqual([])
  })

  it('resolves at once when no reload is running, also when called a second time', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const manager = new MCPManager([await MCPClient.fromHttp(a.url)])
    await watching(manager)

    await expect(stop!()).resolves.toBeUndefined()
    await expect(stop!()).resolves.toBeUndefined()

    watcher.change?.()
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(names(manager)).toEqual(['x'])
    expect(a.open()).toBe(1)
  })

  it('leaves a kept server that removeServer() took out during a reload out of the pool until the next reload', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const b = startFakeServer('http://b/mcp', ['y'])
    const manager = new MCPManager([await MCPClient.fromHttp(a.url)])
    await watching(manager)
    const slow = gate()
    b.listGate = slow.promise
    changeConfig([{ url: a.url }, { url: b.url }])
    await vi.waitFor(() => expect(b.listed()).toBe(1))

    await manager.removeServer(a.url)
    slow.release()
    await vi.waitFor(() => expect(names(manager)).toEqual(['y']))
    expect(a.opened()).toBe(1)

    b.listGate = undefined
    changeConfig([{ url: a.url }, { url: b.url }])
    await vi.waitFor(() => expect(names(manager)).toEqual(['y', 'x']))
    expect([a.opened(), a.open(), b.opened()]).toEqual([2, 1, 1])
    expect(errors).toEqual([])
  })

  it('goes on with the next reload after an onError that throws', async () => {
    const a = startFakeServer('http://a/mcp', ['x'])
    const manager = new MCPManager([])
    let reported = 0
    stop = await manager.watch(configPath, {
      onError: () => {
        reported++
        throw new Error('onError is broken')
      },
    })
    writeFileSync(configPath, 'not json')
    watcher.change!()
    await vi.waitFor(() => expect(reported).toBe(1))

    changeConfig([{ url: a.url }])

    await vi.waitFor(() => expect(names(manager)).toEqual(['x']))
  })

})

describe('MCPManager.watch() — a config file that is a module', () => {

  const moduleSource = (prefix: string, url: string, typed: boolean): string => typed
    ? `interface Entry { url: string; prefix: string }\nconst servers: Entry[] = [{ url: '${url}', prefix: '${prefix}' }]\nexport default { servers }\n`
    : `export default { servers: [{ url: '${url}', prefix: '${prefix}' }] }\n`

  let a: FakeServer

  beforeEach(() => {
    a = startFakeServer('http://a/mcp', ['x'])
    // a .js file is an ES module here
    writeFileSync(join(dir, 'package.json'), '{ "type": "module" }')
  })

  it.each(['.mjs', '.js', '.ts'])('applies every change of a %s config', async (extension) => {
    configPath = join(dir, `mcp.config${extension}`)
    const typed = extension === '.ts'
    writeFileSync(configPath, moduleSource('one', a.url, typed))
    const manager = await MCPManager.fromConfig(configPath)
    expect(names(manager)).toEqual(['one__x'])
    await watching(manager)

    writeFileSync(configPath, moduleSource('two', a.url, typed))
    watcher.change!()
    await vi.waitFor(() => expect(names(manager)).toEqual(['two__x']))

    writeFileSync(configPath, moduleSource('three', a.url, typed))
    watcher.change!()
    await vi.waitFor(() => expect(names(manager)).toEqual(['three__x']))

    // the content of an earlier load again
    writeFileSync(configPath, moduleSource('one', a.url, typed))
    watcher.change!()
    await vi.waitFor(() => expect(names(manager)).toEqual(['one__x']))

    expect(errors).toEqual([])
    await vi.waitFor(() => expect(a.open()).toBe(1))
    await manager.removeServer(a.url)
  })

  it('reports a module that can not be loaded and applies the next change', async () => {
    configPath = join(dir, 'mcp.config.mjs')
    writeFileSync(configPath, moduleSource('one', a.url, false))
    const manager = await MCPManager.fromConfig(configPath)
    await watching(manager)

    writeFileSync(configPath, 'export default {{{\n')
    watcher.change!()
    await vi.waitFor(() => expect(errors).toHaveLength(1))
    expect(names(manager)).toEqual(['one__x'])

    writeFileSync(configPath, moduleSource('two', a.url, false))
    watcher.change!()
    await vi.waitFor(() => expect(names(manager)).toEqual(['two__x']))

    expect(errors).toHaveLength(1)
    await manager.removeServer(a.url)
  })

  it('loadConfig() gives the content the file had at its first load in this process', async () => {
    configPath = join(dir, 'mcp.config.mjs')
    writeFileSync(configPath, moduleSource('one', a.url, false))
    const first = await MCPManager.fromConfig(configPath)
    writeFileSync(configPath, moduleSource('two', a.url, false))

    const second = await MCPManager.fromConfig(configPath)

    expect(names(second)).toEqual(['one__x'])
    await first.removeServer(a.url)
    await second.removeServer(a.url)
  })

})
