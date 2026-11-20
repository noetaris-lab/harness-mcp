import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MCPClient, MCPToolNameCollisionError } from './mcp-client.js'
import { MCPManager } from './mcp-manager.js'
import { startFakeServer, resetFakeServers } from './test-support/fake-mcp-server.js'

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', async () =>
  (await import('./test-support/fake-mcp-server.js')).httpTransportMock)

const LIST_FAILS_SERVER = fileURLToPath(new URL('./test-support/list-fails-server.mjs', import.meta.url))
const HANDSHAKE_FAILS_SERVER = fileURLToPath(new URL('./test-support/handshake-fails-server.mjs', import.meta.url))

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

let dir: string

beforeEach(() => {
  resetFakeServers()
  dir = mkdtempSync(join(tmpdir(), 'harness-mcp-cleanup-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('MCPClient factories — a first tool listing that fails', () => {

  it('fromHttp closes the connection and rejects with the error of the listing', async () => {
    const server = startFakeServer('http://a/mcp', ['x'])
    server.listError = new Error('tool listing is broken')

    await expect(MCPClient.fromHttp('http://a/mcp')).rejects.toThrow(/tool listing is broken/)

    expect(server.opened()).toBe(1)
    expect(server.open()).toBe(0)
  })

  it('fromHttp closes the connection when two tools would get the same name', async () => {
    // a long name is shortened under a prefix; the second tool has the name the first is shortened to
    const long = 'n'.repeat(70)
    const probe = startFakeServer('http://probe/mcp', [long])
    const probeClient = await MCPClient.fromHttp(probe.url, { prefix: 'p' })
    const shortened = probeClient.tools()[0]!.name
    await probeClient.disconnect()
    const server = startFakeServer('http://a/mcp', [long, shortened.slice('p__'.length)])

    await expect(MCPClient.fromHttp(server.url, { prefix: 'p' })).rejects.toBeInstanceOf(MCPToolNameCollisionError)

    expect(server.open()).toBe(0)
  })

  it('fromHttp rejects with the error of the listing when closing fails too', async () => {
    const server = startFakeServer('http://a/mcp', ['x'])
    server.listError = new Error('tool listing is broken')
    server.closeError = new Error('close is broken')

    await expect(MCPClient.fromHttp('http://a/mcp')).rejects.toThrow(/tool listing is broken/)

    expect(server.open()).toBe(0)
  })

  it('fromHttp keeps the connection open when the listing succeeds', async () => {
    const server = startFakeServer('http://a/mcp', ['x'])

    const client = await MCPClient.fromHttp('http://a/mcp')

    expect(server.open()).toBe(1)
    await client.disconnect()
    expect(server.open()).toBe(0)
  })

  describe('fromStdio with a real child process', () => {
    let pid: number | undefined

    afterEach(() => {
      if (pid !== undefined && isRunning(pid)) process.kill(pid, 'SIGKILL')
      pid = undefined
    })

    it('has ended the child process when it rejects', async () => {
      const pidFile = join(dir, 'pid')

      const attempt = MCPClient.fromStdio({ command: process.execPath, args: [LIST_FAILS_SERVER, pidFile] })

      await expect(attempt).rejects.toThrow(/tool listing is broken/)
      pid = Number(readFileSync(pidFile, 'utf8'))
      expect(pid).toBeGreaterThan(0)
      expect(isRunning(pid)).toBe(false)
    }, 15_000)

    it('has ended the child process when the connection fails during the handshake', async () => {
      const pidFile = join(dir, 'pid')

      const attempt = MCPClient.fromStdio({ command: process.execPath, args: [HANDSHAKE_FAILS_SERVER, pidFile] })

      await expect(attempt).rejects.toThrow(/protocol version is not supported/)
      pid = Number(readFileSync(pidFile, 'utf8'))
      expect(pid).toBeGreaterThan(0)
      expect(isRunning(pid)).toBe(false)
    }, 15_000)
  })

})

describe('MCPManager — a server that fails to connect', () => {

  function writeConfig(urls: string[]): string {
    const path = join(dir, 'mcp.config.json')
    writeFileSync(path, JSON.stringify({ servers: urls.map(url => ({ url })) }))
    return path
  }

  it('fromConfig closes the servers it connected before the one that failed', async () => {
    const first = startFakeServer('http://first/mcp', ['x'])
    const second = startFakeServer('http://second/mcp', ['y'])
    const broken = startFakeServer('http://broken/mcp', ['z'])
    broken.listError = new Error('tool listing is broken')
    const never = startFakeServer('http://never/mcp', ['w'])

    const attempt = MCPManager.fromConfig(writeConfig([first.url, second.url, broken.url, never.url]))

    await expect(attempt).rejects.toThrow(/tool listing is broken/)
    expect([first.opened(), second.opened(), broken.opened(), never.opened()]).toEqual([1, 1, 1, 0])
    expect([first.open(), second.open(), broken.open()]).toEqual([0, 0, 0])
  })

  it('fromConfig rejects with the error of the connection when closing an earlier server fails too', async () => {
    const first = startFakeServer('http://first/mcp', ['x'])
    first.closeError = new Error('close is broken')
    const second = startFakeServer('http://second/mcp', ['y'])
    const broken = startFakeServer('http://broken/mcp', ['z'])
    broken.listError = new Error('tool listing is broken')

    const attempt = MCPManager.fromConfig(writeConfig([first.url, second.url, broken.url]))

    await expect(attempt).rejects.toThrow(/tool listing is broken/)
    expect([first.open(), second.open(), broken.open()]).toEqual([0, 0, 0])
  })

  it('loadConfig keeps the servers before the one that failed in the pool, connected', async () => {
    const first = startFakeServer('http://first/mcp', ['x'])
    const broken = startFakeServer('http://broken/mcp', ['z'])
    broken.listError = new Error('tool listing is broken')
    const manager = new MCPManager([])

    await expect(manager.loadConfig(writeConfig([first.url, broken.url]))).rejects.toThrow(/tool listing is broken/)

    expect(manager.tools().map(t => t.name)).toEqual(['x'])
    expect([first.open(), broken.open()]).toEqual([1, 0])
    await manager.removeServer(first.url)
    expect(first.open()).toBe(0)
  })

  it('addServer leaves the pool as it was and closes the connection that failed', async () => {
    const first = startFakeServer('http://first/mcp', ['x'])
    const broken = startFakeServer('http://broken/mcp', ['z'])
    broken.listError = new Error('tool listing is broken')
    const manager = new MCPManager([await MCPClient.fromHttp(first.url)])

    await expect(manager.addServer({ url: broken.url })).rejects.toThrow(/tool listing is broken/)

    expect(manager.tools().map(t => t.name)).toEqual(['x'])
    expect([first.open(), broken.open()]).toEqual([1, 0])
    await manager.removeServer(first.url)
  })

})
