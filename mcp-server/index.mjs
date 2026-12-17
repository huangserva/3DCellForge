#!/usr/bin/env node
/**
 * 3DCellForge Standard MCP Server (stdio JSON-RPC 2.0)
 *
 * Supports both MCP Content-Length framed transport and newline-delimited JSON-RPC.
 * Communicates strictly with local 3DCellForge Studio API (loopback enforced).
 */
import { createMcpDispatcher } from './mcp-core.mjs'

const dispatcher = createMcpDispatcher()
let transportMode = 'auto' // 'framed' | 'ndjson'
let rawBuffer = Buffer.alloc(0)

function writeResponse(payload) {
  if (!payload) return
  const json = JSON.stringify(payload)
  if (transportMode === 'framed') {
    const byteLength = Buffer.byteLength(json, 'utf8')
    process.stdout.write(`Content-Length: ${byteLength}\r\n\r\n${json}`)
  } else {
    process.stdout.write(`${json}\n`)
  }
}

async function processIncoming(text) {
  let message
  try {
    message = JSON.parse(text)
  } catch {
    writeResponse({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error: invalid JSON.' },
    })
    return
  }
  const reply = await dispatcher.handleMessage(message)
  if (reply) writeResponse(reply)
}

function drainBuffer() {
  while (rawBuffer.length > 0) {
    // Strip leading whitespace only when probing auto/ndjson
    const prefix = rawBuffer.slice(0, 64).toString('utf8')
    if (/^\s*Content-Length:/i.test(prefix)) {
      transportMode = 'framed'
      const headerEnd = rawBuffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) return
      const headerText = rawBuffer.slice(0, headerEnd).toString('utf8')
      const match = headerText.match(/Content-Length:\s*(\d+)/i)
      if (!match) {
        rawBuffer = rawBuffer.slice(headerEnd + 4)
        continue
      }
      const contentLength = Number(match[1])
      const totalNeeded = headerEnd + 4 + contentLength
      if (rawBuffer.length < totalNeeded) return
      const bodyText = rawBuffer.slice(headerEnd + 4, totalNeeded).toString('utf8')
      rawBuffer = rawBuffer.slice(totalNeeded)
      void processIncoming(bodyText)
      continue
    }

    const newlineIndex = rawBuffer.indexOf(0x0a)
    if (newlineIndex === -1) return
    const line = rawBuffer.slice(0, newlineIndex).toString('utf8').trim()
    rawBuffer = rawBuffer.slice(newlineIndex + 1)
    if (!line) continue
    if (transportMode === 'auto') transportMode = 'ndjson'
    void processIncoming(line)
  }
}

process.stdin.on('data', (chunk) => {
  rawBuffer = Buffer.concat([rawBuffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
  drainBuffer()
})

process.stdin.on('error', () => {
  process.exit(0)
})
