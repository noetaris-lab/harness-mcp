import { watch as fsWatch } from 'node:fs'
import { resolve } from 'node:path'
import type { Tool } from '@noetaris/harness-types'
import { MCPClient, MCPToolNotFoundError, connectionDetailsOf, lastToolsOf, sameToolNaming, type MCPCallToolResult, type MCPClientOptions, type MCPStdioParams } from './mcp-client.js'
import { loadMCPConfig } from './mcp-config-loader.js'

export interface MCPManagerOptions {
  /**
   * `"per-session"` marks every client that does not set its own `rediscover`:
   * the observer of {@link MCPManager.observer} lists the tools of the marked
   * clients again when a run starts.
   */
  rediscover?: 'per-session'
  /**
   * Gets the error when a tool listing started by the observer of
   * {@link MCPManager.observer} fails: the first one, when several clients
   * fail. Nothing waits for that listing, so no caller can catch the error.
   * Without this option the error is dropped.
   */
  onRediscoverError?: (err: Error) => void
}

export interface MCPWatchOptions {
  /**
   * Gets every error of a reload and the error of the file watcher. A reload
   * never throws; without this option its errors are dropped. What the
   * function throws is dropped too.
   */
  onError?: (err: Error) => void
}

export interface MCPHttpParams extends MCPClientOptions {
  url: string
  headers?: Record<string, string>
}

/**
 * What {@link MCPRediscoverObserver.onRunStart} reads of the run context of
 * `@noetaris/harness`. Only the context of a fork branch has `branchPath`.
 */
export interface MCPRunStartContext {
  readonly branchPath?: readonly string[]
}

/**
 * The observer that {@link MCPManager.observer} returns. It fits the
 * `Observer` of `@noetaris/harness`: pass it to `createAgent()` or
 * `agent.run()`.
 */
export interface MCPRediscoverObserver {
  onRunStart(ctx: MCPRunStartContext): void
}

export class MCPServerNotFoundError extends Error {
  readonly key: string
  constructor(key: string) {
    super(`no MCP server registered with key: ${key}`)
    this.name = 'MCPServerNotFoundError'
    this.key = key
  }
}

type ServerParams = MCPHttpParams | MCPStdioParams

const paramsKey = (params: ServerParams): string => 'url' in params ? params.url : params.command
const clientKey = (client: MCPClient): string | undefined => client.url ?? client.command

function sameList(a: string[] = [], b: string[] = []): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i])
}

function sameRecord(a: Record<string, string> = {}, b: Record<string, string> = {}): boolean {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && a[key] === b[key])
}

/**
 * True when `client` is the connection that the config entry `entry` asks for:
 * the same server, reached the same way, with the same tool names.
 */
function isClientOf(client: MCPClient, entry: ServerParams): boolean {
  if (clientKey(client) !== paramsKey(entry)) return false
  if (!sameToolNaming(client.options, entry)) return false
  const details = connectionDetailsOf(client)
  // every client of the factories has details; without them the URL or command decides
  if (details === undefined) return true
  return 'url' in entry
    ? sameRecord(details.headers, entry.headers)
    : sameList(details.args, entry.args) && sameRecord(details.env, entry.env)
}

/**
 * Compares the entries of a config file with a pool. Each entry takes one
 * client of the pool that is its connection; an entry that finds none is to
 * connect, a client that no entry took is leaving.
 */
function planReload(entries: ServerParams[], pool: MCPClient[]): { toConnect: ServerParams[]; leaving: MCPClient[] } {
  const leaving = [...pool]
  const toConnect = entries.filter((entry) => {
    const index = leaving.findIndex(c => isClientOf(c, entry))
    if (index === -1) return true
    leaving.splice(index, 1)
    return false
  })
  return { toConnect, leaving }
}

function connectServer(params: ServerParams): Promise<MCPClient> {
  if ('url' in params) {
    const { url, ...clientOptions } = params
    return MCPClient.fromHttp(url, clientOptions)
  }
  return MCPClient.fromStdio(params)
}

/** Disconnects every client, also after one of them failed. Resolves with the errors. */
async function disconnectAll(clients: MCPClient[]): Promise<unknown[]> {
  const results = await Promise.allSettled(clients.map(c => c.disconnect()))
  return results.flatMap(r => r.status === 'rejected' ? [r.reason as unknown] : []) // as: a rejection reason is typed any
}

export class MCPManager {
  private clients: MCPClient[]
  private readonly options: MCPManagerOptions
  /** Ends when the last config reload that was started has ended. Never rejects. */
  private reloads: Promise<void> = Promise.resolve()

  constructor(clients: MCPClient[], options: MCPManagerOptions = {}) {
    this.clients = [...clients]
    this.options = options
  }

  /**
   * The tools of all connected clients in one list. When two clients list the
   * same name, the tool of the later client is returned. A client of the pool
   * that was disconnected with `disconnect()` is skipped.
   */
  tools(): Tool[] {
    const map = new Map<string, Tool>()
    for (const client of this.connectedClients()) {
      for (const tool of client.tools()) {
        map.set(tool.name, tool)
      }
    }
    return [...map.values()]
  }

  /**
   * Calls a tool on the server that owns it.
   *
   * `name` is the full name as returned by `tools()`, so the `name` of a
   * model's tool call can be passed as it is. The bare name of a tool on a
   * client with a prefix is not accepted here: it may exist on several
   * servers. When two clients list the same full name, the later client gets
   * the call, the one whose tool `tools()` returns.
   *
   * A name that no client lists makes the manager list the tools of every
   * connected client once more before it gives up.
   *
   * A client of the pool that was disconnected with `disconnect()` is skipped:
   * calls for the tools of the other clients work.
   *
   * Resolves and rejects like `MCPClient.callTool()` of the owning client.
   *
   * @throws MCPToolNotFoundError when no client lists a tool of that name.
   * @throws MCPNotConnectedError when no connected client lists the name but a
   * disconnected client of the pool did in its last listing; the error names
   * that server.
   */
  async callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<MCPCallToolResult> {
    let owner = this.ownerOf(params.name)
    if (owner === undefined) {
      // a server that cannot be listed now does not own the name either
      await Promise.allSettled(this.connectedClients().map(c => c.discover()))
      owner = this.ownerOf(params.name)
    }
    if (owner === undefined) {
      const gone = [...this.clients].reverse().find(c => !c.connected && lastToolsOf(c).some(t => t.name === params.name))
      // a disconnected client rejects with MCPNotConnectedError, which names its server
      if (gone !== undefined) return gone.callTool(params)
      throw new MCPToolNotFoundError(params.name)
    }
    return owner.callTool(params)
  }

  /**
   * Connects to a server, lists its tools and adds it to the end of the pool.
   *
   * Rejects with the error of the connection or of the tool listing. The pool
   * is then as it was, and no connection to the server is left open.
   */
  async addServer(params: MCPHttpParams | MCPStdioParams): Promise<void> {
    this.clients.push(await connectServer(params))
  }

  /**
   * Takes a server out of the pool and disconnects it. `key` is the URL of an
   * HTTP server or the command of a stdio server. When several clients have
   * that URL or command, the first one in the pool is removed: call again for
   * the next one.
   *
   * The client leaves the pool before its connection is closed, and stays
   * out also when closing fails.
   *
   * @throws MCPServerNotFoundError when no client has that URL or command.
   */
  async removeServer(key: string): Promise<void> {
    const index = this.clients.findIndex(c => c.url === key || c.command === key)
    if (index === -1) {
      throw new MCPServerNotFoundError(key)
    }
    // noUncheckedIndexedAccess: index is validated above so the value is defined
    const client = this.clients[index]!
    // out of the pool first: tools() and callTool() for the other servers keep working while this one closes
    this.clients.splice(index, 1)
    await client.disconnect()
  }

  /**
   * An observer for `@noetaris/harness` that lists the tools again when a
   * top-level run starts, for every connected client marked with
   * `rediscover: 'per-session'`: by its own option, or by the option of the
   * manager when the client sets none. The start of a fork branch is not a
   * new run and lists nothing.
   *
   * Pass it to `createAgent()` or `agent.run()` as the observer, or combine
   * it with others through `composeObservers()`.
   *
   * The listing runs in the background: until a client has its answer,
   * `tools()` returns its previous list. A listing that fails goes to
   * {@link MCPManagerOptions.onRediscoverError}; the client keeps its last list.
   */
  observer(): MCPRediscoverObserver {
    return {
      onRunStart: (ctx) => {
        if (ctx.branchPath === undefined) this.rediscoverMarked()
      },
    }
  }

  /** Starts a tool listing of every marked client and does not wait for it. */
  private rediscoverMarked(): void {
    const applicable = this.connectedClients().filter(c => this.shouldRediscover(c))
    if (applicable.length > 0) {
      // Fire-and-forget rediscovery: catch so a rejecting discover() is routed
      // to onRediscoverError rather than becoming an unhandled promise rejection.
      Promise.all(applicable.map(c => c.discover())).catch((err) => {
        this.options.onRediscoverError?.(err as Error) // as: caught value is typed unknown; caller expects Error
      })
    }
  }

  /**
   * Loads a config file and adds each of its servers to the pool, one after
   * the other in file order.
   *
   * Rejects with `MCPConfigParseError` or `MCPConfigExtensionError` for a file
   * that can not be used: nothing is added. Rejects with the error of the
   * connection when a server fails to connect: the servers before it in the
   * file stay in the pool, connected; the failed one and the ones after it
   * are not added. Take them out with `removeServer()`, or use
   * {@link MCPManager.fromConfig}, which keeps nothing open when it rejects.
   *
   * A `.ts`, `.js` or `.mjs` file is loaded as a module: a second load in the
   * same process gets the content of the first load.
   */
  async loadConfig(path: string): Promise<void> {
    const entries = await loadMCPConfig(path)
    for (const entry of entries) {
      await this.addServer(entry)
    }
  }

  /**
   * Watches a config file and applies every change of it to the pool. Resolves
   * with a function that stops watching.
   *
   * A reload connects the servers that are new in the file (or whose tool
   * names change) first, outside the pool. Only when all of them are
   * connected does the pool change, in one step: `tools()` and `callTool()`
   * see the pool of before the reload or the pool of after it. The servers
   * that left the pool are disconnected after that.
   *
   * A reload that fails changes nothing: when the file can not be loaded or a
   * server fails to connect, the servers this reload connected are
   * disconnected, the pool keeps the clients it had, and the error goes to
   * `onError`. An error of disconnecting a server that left the pool goes to
   * `onError` too; the pool is the new one all the same.
   *
   * A reload compares each server of the file with the clients of the pool:
   * by URL and `headers` (HTTP) or by `command`, `args` and `env` (stdio), and
   * by the options that make the tool names (`prefix`, and `prefixSeparator`
   * with a prefix). A client that fits no entry of the file leaves the pool;
   * an entry that no client fits is connected. `rediscover` is not compared.
   *
   * Reloads of one manager run one after the other. Changes of the file
   * during a reload lead to one more reload, with the content the file has
   * then.
   *
   * A file that lists the same server twice gets two clients. `addServer()`
   * and `removeServer()` do not wait for a reload, and a reload takes the pool
   * as it is when it changes it:
   * - a server added meanwhile that the reload connected too is in the pool once;
   * - a server added meanwhile that is not in the file stays until the next reload;
   * - a client removed meanwhile that the reload removes too is disconnected once;
   * - a client removed meanwhile that the reload replaces: the new client joins the pool;
   * - a client removed meanwhile whose entry did not change stays out until the next reload, which connects the server again.
   *
   * The returned function stops watching for good: after it was called the
   * pool is not changed any more. A reload that is running then disconnects
   * the server it is connecting, starts no other connect and leaves the pool
   * as it is; the promise of the function resolves when that is done. With
   * several `watch()` calls on one manager it also waits for a reload of
   * another one that is running.
   *
   * A `.ts`, `.js` or `.mjs` config is read again on every reload. Each of
   * these loads stays in Node's module cache until the process ends, and the
   * modules the config file imports are not loaded again: a change in one of
   * them is not seen.
   */
  async watch(path: string, options?: MCPWatchOptions): Promise<() => Promise<void>> {
    const resolvedPath = resolve(path)
    const onError = options?.onError
    let disposed = false
    let debounceTimer: ReturnType<typeof setTimeout> | undefined
    let reloadWaiting = false

    const applyConfig = async (): Promise<void> => {
      let entries: ServerParams[]
      try {
        entries = await loadMCPConfig(resolvedPath, { fresh: true })
      } catch (err) {
        onError?.(err as Error) // as: caught value is typed unknown; caller expects Error
        return
      }

      const before = planReload(entries, this.clients)
      const connected = new Map<ServerParams, MCPClient>()
      try {
        for (const entry of before.toConnect) {
          // stopped meanwhile: the connect that was in progress is closed below, no other is started
          if (disposed) break
          connected.set(entry, await connectServer(entry))
        }
      } catch (err) {
        // the pool was not touched; an error of a disconnect is dropped so that onError gets the cause
        await disconnectAll([...connected.values()])
        onError?.(err as Error) // as: caught value is typed unknown; caller expects Error
        return
      }
      if (disposed) {
        await disconnectAll([...connected.values()])
        return
      }

      // The pool may have changed during the connects (addServer(), removeServer()): compare
      // again. A server that is in the pool by now is not added a second time, a client that
      // left the pool meanwhile is not disconnected a second time, and a server that was added
      // meanwhile stays until the next reload.
      const now = planReload(entries, this.clients)
      const joining = now.toConnect.flatMap(entry => connected.get(entry) ?? [])
      const leaving = now.leaving.filter(c => before.leaving.includes(c))
      const surplus = [...connected.values()].filter(c => !joining.includes(c))
      // one assignment: tools() and callTool() see the pool of before or the pool of after
      this.clients = [...this.clients.filter(c => !leaving.includes(c)), ...joining]
      await disconnectAll(surplus)
      for (const err of await disconnectAll(leaving)) {
        onError?.(err as Error) // as: rejection reason is typed unknown; caller expects Error
      }
    }

    const reload = (): void => {
      // a reload that has not started yet reads the file when it starts
      if (reloadWaiting) return
      reloadWaiting = true
      this.reloads = this.reloads
        .then(() => {
          reloadWaiting = false
          return disposed ? undefined : applyConfig()
        })
        .catch(() => { /* an onError that throws must not stop the reloads after it */ })
    }

    const watcher = fsWatch(resolvedPath)

    watcher.on('change', () => {
      if (disposed) return
      clearTimeout(debounceTimer)
      debounceTimer = setTimeout(reload, 100)
    })

    watcher.on('error', (err: Error) => {
      disposed = true
      clearTimeout(debounceTimer)
      watcher.close()
      onError?.(err)
    })

    return async (): Promise<void> => {
      if (!disposed) {
        disposed = true
        clearTimeout(debounceTimer)
        watcher.close()
      }
      // a reload that is running sees `disposed` and leaves the pool alone; wait until it has closed what it connected
      await this.reloads
    }
  }

  /**
   * Creates a manager with the servers of a config file.
   *
   * Rejects like {@link MCPManager.loadConfig}. When a server fails to
   * connect, the servers connected before it are disconnected before the
   * returned promise rejects, with the error of the server that failed.
   */
  static async fromConfig(path: string): Promise<MCPManager> {
    const manager = new MCPManager([])
    try {
      await manager.loadConfig(path)
    } catch (err) {
      // nobody else has this manager: its clients could not be closed later
      const connected = manager.clients
      manager.clients = []
      await disconnectAll(connected)
      throw err
    }
    return manager
  }

  /** The clients of the pool that were not disconnected, in pool order. */
  private connectedClients(): MCPClient[] {
    return this.clients.filter(c => c.connected)
  }

  /** The client whose tool `tools()` returns under `name`: the last connected one that lists it. */
  private ownerOf(name: string): MCPClient | undefined {
    let owner: MCPClient | undefined
    for (const client of this.connectedClients()) {
      if (client.tools().some(t => t.name === name)) owner = client
    }
    return owner
  }

  private shouldRediscover(client: MCPClient): boolean {
    if (client.options.rediscover === 'per-session') return true
    if (client.options.rediscover === undefined && this.options.rediscover === 'per-session') return true
    return false
  }
}
