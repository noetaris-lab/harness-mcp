import { MCPClient, MCPManager } from '../index.js'

export const manager = new MCPManager([await MCPClient.fromHttp('http://localhost:3100/mcp')], {
  rediscover: 'per-session',
  onRediscoverError: (err) => console.error('MCP tools could not be listed again:', err),
})

// An Observer of @noetaris/harness. onRunStart fires for a run and for every fork branch
// of it; only a branch has a branchPath.
export const rediscoverOnRunStart = {
  onRunStart: (ctx: { branchPath?: readonly string[] }) => {
    if (ctx.branchPath === undefined) manager.bindObserver({})
  },
}
