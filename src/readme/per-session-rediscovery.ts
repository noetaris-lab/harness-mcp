import { MCPClient, MCPManager } from '../index.js'

export const manager = new MCPManager([await MCPClient.fromHttp('http://localhost:3100/mcp')], {
  rediscover: 'per-session',
  onRediscoverError: (err) => console.error('MCP tools could not be listed again:', err),
})

// Give it to the agent: createAgent(id, harness, slots, { observer: rediscover })
export const rediscover = manager.observer()
