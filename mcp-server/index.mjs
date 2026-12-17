#!/usr/bin/env node
/**
 * 3DCellForge Standard MCP Server (stdio JSON-RPC 2.0)
 *
 * Supports both MCP Content-Length / Content-Type framed transport and newline-delimited JSON-RPC.
 * Enforces hard stdio buffer & Content-Length limits to prevent OOM (M5) and supports multi-header frames (L5).
 * Communicates strictly with local 3DCellForge Studio API (loopback enforced).
 */
import { createMcpDispatcher } from './mcp-core.mjs'

const DEFAULT_MAX_STDIO_MESSAGE_BYTES = 32 * 1024 * 1024
const MAX_STDIO_MESSAGE_BYTES = Math.max(
  512,
  Number(process.env.MCP_MAX_MESSAGE_BYTES) || DEFAULT_MAX_STDIO_MESSAGE_BYTES,
)
const MAX_HEADER_BYTES = 8192

const dispatcher = createMcpDispatcher()
let transportMode = 'auto' // 'framed' | 'ndjson'
let rawBuffer = Buffer.alloc(0)
let closedForOversize = false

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

function rejectOversized(reason) {
  closedForOversize = true
  rawBuffer = Buffer.alloc(0)
  writeResponse({
    jsonrpc: '2.0',
    id: null,
    error: {
      code: -32600,
      message: `${reason} (limit: ${MAX_STDIO_MESSAGE_BYTES} bytes).`,
    },
  })
  process.stdin.pause()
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

function looksLikeHeaderFrame(buffer) {
  const sample = buffer.slice(0, Math.min(buffer.length, 128)).toString('utf8')
  return /^\s*(?:Content-Length|Content-Type)\s*:/i.test(sample)
}

function drainBuffer() {
  while (rawBuffer.length > 0 && !closedForOversize) {
    if (looksLikeHeaderFrame(rawBuffer)) {
      transportMode = 'framed'
      const headerEnd = rawBuffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) {
        if (rawBuffer.length > MAX_HEADER_BYTES) {
          rejectOversized('Framed MCP header exceeds maximum allowed size')
        }
        return
      }
      if (headerEnd > MAX_HEADER_BYTES) {
        rejectOversized('Framed MCP header exceeds maximum allowed size')
        return
      }
      const headerText = rawBuffer.slice(0, headerEnd).toString('utf8')
      const match = headerText.match(/(?:^|\r\n)\s*Content-Length\s*:\s*(\d+)/i)
      if (!match) {
        rawBuffer = rawBuffer.slice(headerEnd + 4)
        writeResponse({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid framed request: missing Content-Length header.' },
        })
        continue
      }
      const contentLength = Number(match[1])
      if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > MAX_STDIO_MESSAGE_BYTES) {
        rejectOversized('Framed Content-Length exceeds maximum allowed size')
        return
      }
      const totalNeeded = headerEnd + 4 + contentLength
      if (rawBuffer.length < totalNeeded) return
      const bodyText = rawBuffer.slice(headerEnd + 4, totalNeeded).toString('utf8')
      rawBuffer = rawBuffer.slice(totalNeeded)
      void processIncoming(bodyText)
      continue
    }

    const newlineIndex = rawBuffer.indexOf(0x0a)
    if (newlineIndex === -1) {
      if (rawBuffer.length > MAX_STDIO_MESSAGE_BYTES) {
        rejectOversized('NDJSON stdio frame exceeds maximum allowed size')
      }
      return
    }
    if (newlineIndex > MAX_STDIO_MESSAGE_BYTES) {
      rejectOversized('NDJSON stdio frame exceeds maximum allowed size')
      return
    }
    const line = rawBuffer.slice(0, newlineIndex).toString('utf8').trim()
    rawBuffer = rawBuffer.slice(newlineIndex + 1)
    if (!line) continue
    if (transportMode === 'auto') transportMode = 'ndjson'
    void processIncoming(line)
  }
}

process.stdin.on('data', (chunk) => {
  if (closedForOversize) return
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
  if (rawBuffer.length + buf.length > MAX_STDIO_MESSAGE_BYTES + MAX_HEADER_BYTES) {
    rejectOversized('Stdio input buffer exceeds maximum allowed size')
    return
  }
  rawBuffer = Buffer.concat([rawBuffer, buf])
  drainBuffer()
})

process.stdin.on('error', () => {
  process.exit(0)
})
