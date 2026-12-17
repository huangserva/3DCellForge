import { existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeBackgroundMask, computeDepthField, depthToHeatmapRgb } from '../src/lib/localPreprocess.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..')
export const MCP_PROTOCOL_VERSION = '2024-11-05'
export const MCP_SERVER_INFO = {
  name: '3dcellforge-mcp',
  version: '2.4.0',
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const ALLOWED_PROVIDERS = new Set(['rodin', 'tripo', 'fal', 'meshy', 'hunyuan', 'local-trellis2', 'local-sharp'])
export const MAX_IMAGE_DATA_URL_BYTES = 28 * 1024 * 1024
const FORBIDDEN_OVERRIDE_KEYS = new Set([
  'baseUrl',
  'apiBase',
  'studioUrl',
  'bridgeUrl',
  'blenderBridgeUrl',
  'endpoint',
  'token',
  'apiKey',
  'secret',
  'authorization',
])

export const MCP_TOOLS = [
  {
    name: 'list_demo_assets',
    description: 'List built-in starter 3D GLB and 3DGS (.splat/.spz) assets available in 3DCellForge with exact byte sizes.',
    inputSchema: {
      type: 'object',
      properties: {
        format: {
          type: 'string',
          enum: ['all', 'glb', '3dgs'],
          description: 'Optional filter by asset format (default: all).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_engine_status',
    description: 'Inspect configured cloud/local 3D engines, 4090 GPU bridge status, and Blender bridge health via the local 3DCellForge API.',
    inputSchema: {
      type: 'object',
      properties: {
        includeBlender: { type: 'boolean', description: 'Also probe local Blender bridge health (default: true).' },
        includeLocalGpu: { type: 'boolean', description: 'Also probe local 4090 GPU bridge health (default: true).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'submit_3d_job',
    description: 'Submit an image-to-3D generation job to 3DCellForge (supports rodin, tripo, fal, meshy, hunyuan, local-trellis2, local-sharp).',
    inputSchema: {
      type: 'object',
      required: ['provider', 'imageDataUrl'],
      properties: {
        provider: {
          type: 'string',
          enum: Array.from(ALLOWED_PROVIDERS),
          description: 'Target 3D generation provider.',
        },
        imageDataUrl: {
          type: 'string',
          description: 'Base64 data URL (data:image/png;base64,... or data:image/jpeg;base64,...).',
        },
        fileName: { type: 'string', description: 'Source filename label.' },
        prompt: { type: 'string', description: 'Optional text guidance.' },
        modelId: { type: 'string', description: 'Optional Fal model ID.' },
        modelVersion: { type: 'string', description: 'Optional Tripo model version.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'check_3d_job',
    description: 'Poll status of a submitted 3DCellForge generation task.',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'provider'],
      properties: {
        taskId: { type: 'string', description: 'Task identifier returned by submit_3d_job.' },
        provider: {
          type: 'string',
          enum: Array.from(ALLOWED_PROVIDERS),
          description: 'Provider that owns the task.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'run_local_preprocess',
    description: 'Run zero-cost offline background removal (alpha cutout PNG) and depth-map generation locally on an input PNG/JPEG data URL.',
    inputSchema: {
      type: 'object',
      required: ['imageDataUrl'],
      properties: {
        imageDataUrl: {
          type: 'string',
          description: 'Input image as data:image/png;base64,... or data:image/jpeg;base64,...',
        },
        sensitivity: {
          type: 'number',
          description: 'Background removal threshold in [0.12, 0.75] (default: 0.34; percentage values 12-75 are auto-scaled by 1/100).',
        },
        feather: {
          type: 'number',
          description: 'Edge feather radius in pixels [0, 4] (default: 2).',
        },
        depthMode: { type: 'string', enum: ['heatmap', 'grayscale'], description: 'Depth map palette (default: heatmap).' },
        maxDim: { type: 'number', description: 'Maximum processing dimension 64-512 (default: 256).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'send_to_blender',
    description: 'Send a local 3DCellForge asset (/generated-models/... or /api/3d/local-model/...) to the loopback Blender live-sync bridge.',
    inputSchema: {
      type: 'object',
      required: ['modelUrl'],
      properties: {
        modelUrl: {
          type: 'string',
          description: 'Local asset URL starting with /generated-models/ or /api/3d/local-model/.',
        },
        assetName: {
          type: 'string',
          description: 'Optional display name inside Blender.',
        },
      },
      additionalProperties: false,
    },
  },
]

export function validateStudioApiBase(rawUrl = process.env.STUDIO_API_BASE || 'http://127.0.0.1:8787') {
  let parsed
  try {
    parsed = new URL(String(rawUrl || '').trim())
  } catch {
    throw new Error('Invalid STUDIO_API_BASE URL.')
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('STUDIO_API_BASE must use http:// on loopback.')
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`STUDIO_API_BASE host "${parsed.hostname}" is blocked; only loopback hosts are permitted.`)
  }
  return parsed.toString().replace(/\/$/, '')
}

function assertNoOverrideKeys(args = {}) {
  if (!args || typeof args !== 'object') return
  for (const key of Object.keys(args)) {
    if (FORBIDDEN_OVERRIDE_KEYS.has(key)) {
      throw new Error(`Argument "${key}" is forbidden for security reasons. Configure endpoints via server environment variables.`)
    }
  }
}

export function normalizePreprocessParams({ sensitivity = 0.34, feather = 2 } = {}) {
  const rawSens = Number(sensitivity)
  const scaledSens = Number.isFinite(rawSens) ? (rawSens > 1 ? rawSens / 100 : rawSens) : 0.34
  const normalizedSensitivity = Math.max(0.12, Math.min(0.75, scaledSens))

  const rawFeather = Number(feather)
  const normalizedFeather = Number.isFinite(rawFeather) ? Math.max(0, Math.min(4, Math.round(rawFeather))) : 2

  return { sensitivity: normalizedSensitivity, feather: normalizedFeather }
}

async function runNodeLocalPreprocess({ imageDataUrl, sensitivity = 0.34, feather = 2, depthMode = 'heatmap', maxDim = 256 }) {
  const raw = String(imageDataUrl || '').trim()
  if (Buffer.byteLength(raw, 'utf8') > MAX_IMAGE_DATA_URL_BYTES) {
    throw new Error('Input imageDataUrl exceeds 28 MB limit.')
  }
  const match = raw.match(/^data:image\/(?:png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/)
  if (!match) {
    throw new Error('imageDataUrl must be a valid base64 PNG, JPEG, or WebP data URL.')
  }
  const inputBuffer = Buffer.from(match[1], 'base64')
  if (inputBuffer.length > 20 * 1024 * 1024) {
    throw new Error('Input image exceeds 20 MB limit.')
  }

  const sharpMod = await import('sharp')
  const sharp = sharpMod.default || sharpMod
  const clampedDim = Math.max(64, Math.min(512, Math.round(Number(maxDim) || 256)))

  const { data, info } = await sharp(inputBuffer)
    .resize({ width: clampedDim, height: clampedDim, fit: 'inside', withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  const width = info.width
  const height = info.height
  const rgba = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength)

  const startedAt = Date.now()
  const normalized = normalizePreprocessParams({ sensitivity, feather })
  const { alphaMask, foregroundRatio } = computeBackgroundMask(rgba, width, height, normalized)
  const depth = computeDepthField(rgba, alphaMask, width, height)

  const cutoutRgba = Buffer.alloc(width * height * 4)
  const depthRgba = Buffer.alloc(width * height * 4)
  for (let i = 0; i < width * height; i += 1) {
    const o = i * 4
    cutoutRgba[o] = rgba[o]
    cutoutRgba[o + 1] = rgba[o + 1]
    cutoutRgba[o + 2] = rgba[o + 2]
    cutoutRgba[o + 3] = alphaMask[i]

    const d = depth[i]
    if (depthMode === 'grayscale') {
      const g = Math.round(d * 255)
      depthRgba[o] = g
      depthRgba[o + 1] = g
      depthRgba[o + 2] = g
      depthRgba[o + 3] = 255
    } else {
      const [r, g, b] = depthToHeatmapRgb(d)
      depthRgba[o] = r
      depthRgba[o + 1] = g
      depthRgba[o + 2] = b
      depthRgba[o + 3] = 255
    }
  }

  const [cutoutPng, depthPng] = await Promise.all([
    sharp(cutoutRgba, { raw: { width, height, channels: 4 } }).png().toBuffer(),
    sharp(depthRgba, { raw: { width, height, channels: 4 } }).png().toBuffer(),
  ])

  return {
    ok: true,
    runtime: 'node-local-zero-cost',
    width,
    height,
    foregroundRatio: Number(foregroundRatio.toFixed(4)),
    depthMode,
    durationMs: Date.now() - startedAt,
    cutoutBytes: cutoutPng.length,
    depthBytes: depthPng.length,
    cutoutDataUrl: `data:image/png;base64,${cutoutPng.toString('base64')}`,
    depthDataUrl: `data:image/png;base64,${depthPng.toString('base64')}`,
  }
}

export function createMcpDispatcher(options = {}) {
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : DEFAULT_REPO_ROOT
  const fetchImpl = options.fetchImpl || fetch
  const studioApiBase = validateStudioApiBase(options.studioApiBase || process.env.STUDIO_API_BASE || 'http://127.0.0.1:8787')

  async function callTool(name, args = {}) {
    assertNoOverrideKeys(args)

    if (name === 'list_demo_assets') {
      const filter = String(args.format || 'all').toLowerCase()
      const dir = path.join(repoRoot, 'public', 'generated-models')
      if (!existsSync(dir)) {
        return { assets: [], count: 0 }
      }
      const names = (await readdir(dir)).sort()
      const assets = []
      for (const fileName of names) {
        const ext = path.extname(fileName).toLowerCase()
        if (!['.glb', '.gltf', '.splat', '.spz', '.ply'].includes(ext)) continue
        const is3dgs = ['.splat', '.spz', '.ply'].includes(ext)
        if (filter === 'glb' && is3dgs) continue
        if (filter === '3dgs' && !is3dgs) continue
        const info = await stat(path.join(dir, fileName))
        assets.push({
          fileName,
          format: is3dgs ? '3dgs' : 'glb',
          extension: ext.slice(1),
          bytes: info.size,
          modelUrl: `/generated-models/${fileName}`,
        })
      }
      return { assets, count: assets.length }
    }

    if (name === 'get_engine_status') {
      const includeBlender = args.includeBlender !== false
      const includeLocalGpu = args.includeLocalGpu !== false

      const safeFetchJson = async (endpoint) => {
        try {
          const res = await fetchImpl(`${studioApiBase}${endpoint}`, { method: 'GET' })
          const data = await res.json().catch(() => ({}))
          return { reachable: res.ok, status: res.status, data }
        } catch (err) {
          return { reachable: false, status: 0, error: err?.message || 'Unreachable' }
        }
      }

      const [studio, localGpu, blender] = await Promise.all([
        safeFetchJson('/api/3d/health'),
        includeLocalGpu ? safeFetchJson('/api/local-gpu/health') : Promise.resolve(null),
        includeBlender ? safeFetchJson('/api/blender/health') : Promise.resolve(null),
      ])

      return {
        studioApiHost: new URL(studioApiBase).host,
        studio,
        ...(includeLocalGpu ? { localGpu } : {}),
        ...(includeBlender ? { blender } : {}),
      }
    }

    if (name === 'submit_3d_job') {
      const provider = String(args.provider || '').trim()
      if (!ALLOWED_PROVIDERS.has(provider)) {
        throw new Error(`Unsupported provider "${provider}". Allowed: ${Array.from(ALLOWED_PROVIDERS).join(', ')}.`)
      }
      const imageDataUrl = String(args.imageDataUrl || '').trim()
      if (Buffer.byteLength(imageDataUrl, 'utf8') > MAX_IMAGE_DATA_URL_BYTES) {
        throw new Error('imageDataUrl exceeds maximum allowed 28 MB size limit.')
      }
      if (!/^data:image\/(?:png|jpeg|jpg|webp);base64,/i.test(imageDataUrl)) {
        throw new Error('imageDataUrl must be a base64 image data URL.')
      }
      const res = await fetchImpl(`${studioApiBase}/api/3d/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          imageDataUrl,
          fileName: String(args.fileName || 'mcp-input.png').slice(0, 120),
          prompt: String(args.prompt || '').slice(0, 500),
          ...(args.modelId ? { modelId: String(args.modelId) } : {}),
          ...(args.modelVersion ? { modelVersion: String(args.modelVersion) } : {}),
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || data.error) {
        throw new Error(data.error || `submit_3d_job failed with HTTP ${res.status}`)
      }
      return data
    }

    if (name === 'check_3d_job') {
      const provider = String(args.provider || '').trim()
      const taskId = String(args.taskId || '').trim()
      if (!ALLOWED_PROVIDERS.has(provider)) {
        throw new Error(`Unsupported provider "${provider}".`)
      }
      if (!taskId || !/^[A-Za-z0-9_.:-]{2,128}$/.test(taskId)) {
        throw new Error('Invalid taskId format.')
      }
      const res = await fetchImpl(
        `${studioApiBase}/api/3d/status/${encodeURIComponent(taskId)}?provider=${encodeURIComponent(provider)}`,
        { method: 'GET' },
      )
      const data = await res.json().catch(() => ({}))
      if (!res.ok || data.error) {
        throw new Error(data.error || `check_3d_job failed with HTTP ${res.status}`)
      }
      return data
    }

    if (name === 'run_local_preprocess') {
      return runNodeLocalPreprocess(args)
    }

    if (name === 'send_to_blender') {
      const modelUrl = String(args.modelUrl || '').trim()
      if (!modelUrl || modelUrl.includes('..') || modelUrl.includes('\\') || /^https?:\/\//i.test(modelUrl)) {
        throw new Error('modelUrl must be a safe local path (/generated-models/... or /api/3d/local-model/...).')
      }
      if (!modelUrl.startsWith('/generated-models/') && !modelUrl.startsWith('/api/3d/local-model/')) {
        throw new Error('modelUrl must start with /generated-models/ or /api/3d/local-model/.')
      }
      const res = await fetchImpl(`${studioApiBase}/api/blender/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelUrl,
          assetName: String(args.assetName || path.basename(modelUrl)).slice(0, 120),
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || data.error) {
        throw new Error(data.error || `send_to_blender failed with HTTP ${res.status}`)
      }
      return data
    }

    throw Object.assign(new Error(`Unknown tool: ${name}`), { rpcCode: -32601 })
  }

  async function handleMessage(message) {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') {
      return {
        jsonrpc: '2.0',
        id: message?.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' },
      }
    }

    const { id, method, params = {} } = message
    // Notifications (no id) do not emit a JSON-RPC response
    if (id === undefined) {
      return null
    }

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: MCP_SERVER_INFO,
          },
        }
      }

      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} }
      }

      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: MCP_TOOLS },
        }
      }

      if (method === 'tools/call') {
        const toolName = String(params?.name || '')
        const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
        if (!toolName) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Missing tools/call parameter: name' },
          }
        }
        try {
          const payload = await callTool(toolName, toolArgs)
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
              structuredContent: payload,
              isError: false,
            },
          }
        } catch (toolError) {
          if (toolError.rpcCode === -32601) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32601, message: toolError.message },
            }
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ ok: false, error: toolError.message }) }],
              isError: true,
            },
          }
        }
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      }
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err?.message || 'Internal MCP server error' },
      }
    }
  }

  return { handleMessage, callTool }
}
