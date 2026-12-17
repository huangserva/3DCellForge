import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { createMcpDispatcher, MCP_PROTOCOL_VERSION, validateStudioApiBase } from './mcp-core.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')

async function createSyntheticSamplePngDataUrl() {
  const width = 48
  const height = 48
  const buf = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4
      const dx = x - width / 2
      const dy = y - height / 2
      const inObject = dx * dx + dy * dy < 12 * 12
      if (inObject) {
        buf[o] = 210
        buf[o + 1] = 85
        buf[o + 2] = 60
        buf[o + 3] = 255
      } else {
        buf[o] = 244
        buf[o + 1] = 247
        buf[o + 2] = 252
        buf[o + 3] = 255
      }
    }
  }
  const png = await sharp(buf, { raw: { width, height, channels: 4 } }).png().toBuffer()
  return `data:image/png;base64,${png.toString('base64')}`
}

test('validateStudioApiBase enforces loopback-only http URL', () => {
  assert.equal(validateStudioApiBase('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787')
  assert.equal(validateStudioApiBase('http://localhost:8787'), 'http://localhost:8787')
  assert.throws(() => validateStudioApiBase('http://169.254.169.254/latest'), /blocked/i)
  assert.throws(() => validateStudioApiBase('https://evil.example.com'), /http:\/\//i)
})

test('MCP initialize + tools/list exposes all 6 required tools', async () => {
  const dispatcher = createMcpDispatcher({ repoRoot: REPO_ROOT })
  const initRes = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  assert.equal(initRes.result.protocolVersion, MCP_PROTOCOL_VERSION)
  assert.equal(initRes.result.serverInfo.name, '3dcellforge-mcp')

  const listRes = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  const names = listRes.result.tools.map((t) => t.name)
  assert.deepEqual(names, [
    'list_demo_assets',
    'get_engine_status',
    'submit_3d_job',
    'check_3d_job',
    'run_local_preprocess',
    'send_to_blender',
  ])
})

test('MCP list_demo_assets returns built-in GLB and 3DGS assets', async () => {
  const dispatcher = createMcpDispatcher({ repoRoot: REPO_ROOT })
  const res = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'list_demo_assets', arguments: { format: 'all' } },
  })
  assert.equal(res.result.isError, false)
  const payload = res.result.structuredContent
  assert.ok(payload.count >= 4, 'Should list built-in GLB + 3DGS assets')
  assert.ok(payload.assets.some((a) => a.format === 'glb'))
  assert.ok(payload.assets.some((a) => a.format === '3dgs'))
})

test('MCP run_local_preprocess generates real alpha cutout and depth map offline and honors sensitivity scale (M5)', async () => {
  const dispatcher = createMcpDispatcher({ repoRoot: REPO_ROOT })
  // Build synthetic image with white background (248), soft mid-gray halo (205), and bold red core (210,85,60)
  const width = 48
  const height = 48
  const buf = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4
      const dist = Math.hypot(x - 24, y - 24)
      if (dist < 8) {
        buf[o] = 210; buf[o + 1] = 60; buf[o + 2] = 50; buf[o + 3] = 255
      } else if (dist < 16) {
        buf[o] = 195; buf[o + 1] = 200; buf[o + 2] = 208; buf[o + 3] = 255
      } else {
        buf[o] = 248; buf[o + 1] = 250; buf[o + 2] = 252; buf[o + 3] = 255
      }
    }
  }
  const png = await sharp(buf, { raw: { width, height, channels: 4 } }).png().toBuffer()
  const sampleDataUrl = `data:image/png;base64,${png.toString('base64')}`

  const lowSens = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'run_local_preprocess',
      arguments: { imageDataUrl: sampleDataUrl, sensitivity: 0.14, feather: 1, depthMode: 'heatmap' },
    },
  })
  const highSens = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'run_local_preprocess',
      arguments: { imageDataUrl: sampleDataUrl, sensitivity: 0.68, feather: 1, depthMode: 'heatmap' },
    },
  })

  assert.equal(lowSens.result.isError, false)
  assert.equal(highSens.result.isError, false)
  const lowOut = lowSens.result.structuredContent
  const highOut = highSens.result.structuredContent
  assert.equal(lowOut.ok, true)
  assert.ok(lowOut.foregroundRatio > highOut.foregroundRatio, `Expected lower sensitivity (${lowOut.foregroundRatio}) to keep more foreground than high sensitivity (${highOut.foregroundRatio})`)
  assert.ok(highOut.foregroundRatio > 0.04, 'Core foreground must survive high sensitivity')
  assert.ok(lowOut.cutoutDataUrl.startsWith('data:image/png;base64,'))
  assert.ok(lowOut.depthDataUrl.startsWith('data:image/png;base64,'))

  // Also verify percentage shorthand (e.g. 34 -> 0.34) still preserves foreground cleanly
  const pctRes = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'run_local_preprocess', arguments: { imageDataUrl: await createSyntheticSamplePngDataUrl(), sensitivity: 34, feather: 2 } },
  })
  assert.equal(pctRes.result.isError, false)
  assert.ok(pctRes.result.structuredContent.foregroundRatio > 0.1)
})

test('MCP get_engine_status, submit_3d_job, check_3d_job, send_to_blender honor mocks & block SSRF/traversal', async () => {
  const calls = []
  const mockFetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (url.endsWith('/api/3d/health')) {
      return new Response(JSON.stringify({ ok: true, providers: { tripo: { configured: false } } }), { status: 200 })
    }
    if (url.endsWith('/api/local-gpu/health')) {
      return new Response(JSON.stringify({ online: false }), { status: 200 })
    }
    if (url.endsWith('/api/blender/health')) {
      return new Response(JSON.stringify({ online: true, bridgeHost: '127.0.0.1:8795' }), { status: 200 })
    }
    if (url.endsWith('/api/3d/generate')) {
      return new Response(JSON.stringify({ taskId: 'mock_task_1', status: 'queued', provider: 'tripo' }), { status: 200 })
    }
    if (url.includes('/api/3d/status/mock_task_1')) {
      return new Response(JSON.stringify({ taskId: 'mock_task_1', status: 'success', modelUrl: '/generated-models/tripo-plant-test.glb' }), { status: 200 })
    }
    if (url.endsWith('/api/blender/send')) {
      return new Response(JSON.stringify({ ok: true, fileName: 'tripo-plant-test.glb', bytes: 1234 }), { status: 200 })
    }
    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })
  }

  const dispatcher = createMcpDispatcher({ repoRoot: REPO_ROOT, fetchImpl: mockFetch })

  const statusRes = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'get_engine_status', arguments: {} },
  })
  assert.equal(statusRes.result.isError, false)
  assert.equal(statusRes.result.structuredContent.blender.data.online, true)

  const submitRes = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: {
      name: 'submit_3d_job',
      arguments: {
        provider: 'tripo',
        imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        fileName: 'leaf.png',
      },
    },
  })
  assert.equal(submitRes.result.isError, false)
  assert.equal(submitRes.result.structuredContent.taskId, 'mock_task_1')

  const checkRes = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 12,
    method: 'tools/call',
    params: { name: 'check_3d_job', arguments: { taskId: 'mock_task_1', provider: 'tripo' } },
  })
  assert.equal(checkRes.result.isError, false)
  assert.equal(checkRes.result.structuredContent.status, 'success')

  const sendRes = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 13,
    method: 'tools/call',
    params: { name: 'send_to_blender', arguments: { modelUrl: '/generated-models/tripo-plant-test.glb', assetName: 'Plant' } },
  })
  assert.equal(sendRes.result.isError, false)
  assert.equal(sendRes.result.structuredContent.ok, true)

  // Security: SSRF override & path traversal must return isError: true
  const ssrfRes = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 14,
    method: 'tools/call',
    params: { name: 'send_to_blender', arguments: { modelUrl: '/generated-models/tripo-plant-test.glb', bridgeUrl: 'http://evil.invalid' } },
  })
  assert.equal(ssrfRes.result.isError, true)

  const traversalRes = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 15,
    method: 'tools/call',
    params: { name: 'send_to_blender', arguments: { modelUrl: '/generated-models/../../etc/passwd' } },
  })
  assert.equal(traversalRes.result.isError, true)
})

test('MCP stdio child process responds cleanly to framed initialize + tools/list', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, 'index.mjs')], {
    cwd: REPO_ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const sendFramed = (obj) => {
    const body = JSON.stringify(obj)
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`)
  }

  const responses = []
  let buf = Buffer.alloc(0)
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP stdio timeout')), 5000)
    child.stdout.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (true) {
        const idx = buf.indexOf('\r\n\r\n')
        if (idx === -1) break
        const header = buf.slice(0, idx).toString('utf8')
        const lenMatch = header.match(/Content-Length:\s*(\d+)/i)
        if (!lenMatch) break
        const len = Number(lenMatch[1])
        if (buf.length < idx + 4 + len) break
        const json = buf.slice(idx + 4, idx + 4 + len).toString('utf8')
        buf = buf.slice(idx + 4 + len)
        responses.push(JSON.parse(json))
        if (responses.length >= 2) {
          clearTimeout(timer)
          resolve()
        }
      }
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })

  sendFramed({ jsonrpc: '2.0', id: 101, method: 'initialize', params: {} })
  sendFramed({ jsonrpc: '2.0', id: 102, method: 'tools/list', params: {} })

  await done
  child.kill()

  assert.equal(responses[0].id, 101)
  assert.equal(responses[0].result.protocolVersion, MCP_PROTOCOL_VERSION)
  assert.equal(responses[1].id, 102)
  assert.equal(responses[1].result.tools.length, 6)
})

test('MCP stdio enforces hard buffer/Content-Length limit (M5) & supports Content-Type-first headers (L5)', async () => {
  // 1. Multi-header frame with Content-Type before Content-Length (L5)
  const childMulti = spawn(process.execPath, [path.join(__dirname, 'index.mjs')], {
    cwd: REPO_ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const multiBody = JSON.stringify({ jsonrpc: '2.0', id: 201, method: 'ping', params: {} })
  const multiReply = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Multi-header timeout')), 4000)
    let out = ''
    childMulti.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8')
      const idx = out.indexOf('\r\n\r\n')
      if (idx !== -1 && out.includes('"id":201')) {
        clearTimeout(timer)
        resolve(JSON.parse(out.slice(idx + 4)))
      }
    })
    childMulti.stdin.write(
      `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(multiBody, 'utf8')}\r\n\r\n${multiBody}`,
    )
  })
  childMulti.kill()
  assert.equal(multiReply.id, 201)
  assert.deepEqual(multiReply.result, {})

  // 2. Oversized Content-Length rejected cleanly with JSON-RPC -32600 (M5)
  const childLimit = spawn(process.execPath, [path.join(__dirname, 'index.mjs')], {
    cwd: REPO_ROOT,
    env: { ...process.env, MCP_MAX_MESSAGE_BYTES: '1024' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const oversizeReply = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Oversize timeout')), 4000)
    let out = ''
    childLimit.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8')
      const idx = out.indexOf('\r\n\r\n')
      if (idx !== -1 && out.includes('-32600')) {
        clearTimeout(timer)
        resolve(JSON.parse(out.slice(idx + 4)))
      }
    })
    childLimit.stdin.write('Content-Length: 9999999\r\n\r\n{}')
  })
  childLimit.kill()
  assert.equal(oversizeReply.error.code, -32600)
  assert.match(oversizeReply.error.message, /exceeds maximum/i)
})
