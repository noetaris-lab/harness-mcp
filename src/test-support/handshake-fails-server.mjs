// An MCP stdio "server" that answers initialize with a protocol version no client supports, so
// that the connection fails during the handshake. It writes its process id to the file given as
// the first argument, so that a test can check whether the process is still there. It ends when
// its stdin is closed.
import { writeFileSync } from 'node:fs'

const pidFile = process.argv[2]
if (pidFile !== undefined) writeFileSync(pidFile, String(process.pid))

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let end
  while ((end = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, end)
    buffer = buffer.slice(end + 1)
    if (line.trim() === '') continue
    const message = JSON.parse(line)
    if (message.method !== 'initialize') continue
    const result = { protocolVersion: '1999-01-01', capabilities: {}, serverInfo: { name: 'handshake-fails', version: '0.0.0' } }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n')
  }
})
