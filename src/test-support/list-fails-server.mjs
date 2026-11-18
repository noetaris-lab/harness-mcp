// An MCP stdio server whose tools/list always fails. It writes its process id to the file
// given as the first argument, so that a test can check whether the process is still there.
import { writeFileSync } from 'node:fs'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const pidFile = process.argv[2]
if (pidFile !== undefined) writeFileSync(pidFile, String(process.pid))

const server = new Server({ name: 'list-fails', version: '0.0.0' }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async () => {
  throw new Error('tool listing is broken')
})

await server.connect(new StdioServerTransport())
