import type { LLM, Message } from '@noetaris/harness-types'
import { MCPClient, MCPManager } from '../index.js'

const manager = new MCPManager([
  await MCPClient.fromHttp('http://localhost:3100/mcp', { prefix: 'search' }),
  await MCPClient.fromHttp('http://localhost:3200/mcp', { prefix: 'docs' }),
])

export async function runTools(llm: LLM, messages: Message[]): Promise<Message[]> {
  const response = await llm.invoke(messages, { tools: manager.tools() })
  const results: Message[] = []
  for (const toolCall of response.toolCalls) {
    // toolCall.name is a full name such as "search__query" or "docs__query"
    const result = await manager.callTool({
      name: toolCall.name,
      arguments: toolCall.input as Record<string, unknown>,
    })
    const text = result.content.map(c => c.text ?? '').join('\n')
    results.push({ role: 'tool', toolCallId: toolCall.id, content: text })
  }
  return results
}
