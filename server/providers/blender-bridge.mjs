import crypto from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  BLENDER_BRIDGE_TOKEN,
  BLENDER_BRIDGE_URL,
  LOCAL_MODEL_DIR,
} from '../config.mjs'

const MAX_BLENDER_ASSET_BYTES = 180 * 1024 * 1024

const FORBIDDEN_OVERRIDE_KEYS = [
  'bridgeUrl',
  'blenderBridgeUrl',
  'baseUrl',
  'endpoint',
  'apiUrl',
  'url',
  'token',
  'secret',
  'apiKey',
  'authorization',
]

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const ALLOWED_EXTENSIONS = new Set(['.glb', '.gltf', '.ply', '.splat', '.spz'])
const PUBLIC_GENERATED_DIR = path.resolve('public/generated-models')

export function assertNoClientBlenderOverride(payload = {}) {
  if (!payload || typeof payload !== 'object') return
  for (const key of FORBIDDEN_OVERRIDE_KEYS) {
    if (payload[key] !== undefined && payload[key] !== null && String(payload[key]).trim() !== '') {
      throw Object.assign(
        new Error(`Client override "${key}" is not allowed. Configure BLENDER_BRIDGE_URL and BLENDER_BRIDGE_TOKEN in server environment variables.`),
        { status: 400 },
      )
    }
  }
}

export function validateLoopbackBlenderUrl(rawUrl = BLENDER_BRIDGE_URL) {
  let parsed
  try {
    parsed = new URL(String(rawUrl || '').trim())
  } catch {
    throw Object.assign(new Error('Invalid BLENDER_BRIDGE_URL configuration.'), { status: 500 })
  }

  if (parsed.protocol !== 'http:') {
    throw Object.assign(new Error('BLENDER_BRIDGE_URL must use http:// on loopback.'), { status: 403 })
  }
  const host = parsed.hostname.toLowerCase()
  if (!LOOPBACK_HOSTS.has(host)) {
    throw Object.assign(
      new Error(`Blender bridge host "${host}" is blocked. Only 127.0.0.1 / localhost loopback is allowed.`),
      { status: 403 },
    )
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error('Credentials in BLENDER_BRIDGE_URL are not permitted.'), { status: 403 })
  }
  return parsed.toString().replace(/\/$/, '')
}

export async function resolveSafeLocalAssetPath(modelUrl, options = {}) {
  const raw = String(modelUrl || '').trim()
  if (!raw || raw.includes('\0') || /^https?:\/\//i.test(raw)) {
    throw Object.assign(new Error('Only local workspace/generated 3D assets can be sent to Blender.'), { status: 400 })
  }

  // Strip query string / hash
  const cleanUrl = raw.split(/[?#]/)[0]
  const publicDir = options.publicDir ? path.resolve(options.publicDir) : PUBLIC_GENERATED_DIR
  const localDir = options.localDir ? path.resolve(options.localDir) : LOCAL_MODEL_DIR

  let rootDir
  let relPart

  if (cleanUrl.startsWith('/generated-models/')) {
    rootDir = publicDir
    relPart = cleanUrl.slice('/generated-models/'.length)
  } else if (cleanUrl.startsWith('/api/3d/local-model/')) {
    rootDir = localDir
    relPart = cleanUrl.slice('/api/3d/local-model/'.length)
  } else {
    throw Object.assign(
      new Error('Unsupported asset path. Allowed prefixes: /generated-models/ or /api/3d/local-model/.'),
      { status: 400 },
    )
  }

  let decoded
  try {
    decoded = decodeURIComponent(relPart)
  } catch {
    throw Object.assign(new Error('Malformed URL encoding in asset path.'), { status: 400 })
  }

  if (!decoded || decoded.includes('\0') || decoded.includes('/') || decoded.includes('\\') || decoded.includes('..')) {
    throw Object.assign(new Error('Invalid filename or path traversal detected.'), { status: 400 })
  }

  const ext = path.extname(decoded).toLowerCase()
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw Object.assign(
      new Error(`Unsupported extension "${ext}". Allowed: ${Array.from(ALLOWED_EXTENSIONS).join(', ')}.`),
      { status: 400 },
    )
  }

  const candidate = path.resolve(rootDir, decoded)
  if (path.dirname(candidate) !== rootDir || !candidate.startsWith(`${rootDir}${path.sep}`)) {
    throw Object.assign(new Error('Asset path escaped allowed root directory.'), { status: 400 })
  }

  if (!existsSync(candidate)) {
    throw Object.assign(new Error(`Local 3D asset not found: ${decoded}`), { status: 404 })
  }

  // Resolve symlinks to ensure real file stays within rootDir and verify regular file + size cap (L2)
  const [realRoot, realFile] = await Promise.all([realpath(rootDir), realpath(candidate)])
  if (!realFile.startsWith(`${realRoot}${path.sep}`)) {
    throw Object.assign(new Error('Symlink escape outside allowed asset directory is blocked.'), { status: 403 })
  }

  const fileStat = await stat(realFile)
  if (!fileStat.isFile()) {
    throw Object.assign(new Error('Target 3D asset path must be a regular file.'), { status: 400 })
  }
  if (fileStat.size > MAX_BLENDER_ASSET_BYTES) {
    throw Object.assign(new Error('Target 3D asset exceeds 180 MiB Blender bridge limit.'), { status: 413 })
  }

  return {
    filePath: realFile,
    fileName: path.basename(realFile),
    extension: ext,
    size: fileStat.size,
  }
}

export function buildSignedBridgeHeaders(bodyBuffer, token = BLENDER_BRIDGE_TOKEN) {
  const headers = {
    'Content-Type': 'application/json',
  }
  const cleanToken = String(token || '').trim()
  if (cleanToken) {
    const hmac = crypto.createHmac('sha256', cleanToken)
    hmac.update(bodyBuffer)
    headers.Authorization = `Bearer ${cleanToken}`
    headers['X-Bridge-Signature'] = `sha256=${hmac.digest('hex')}`
  }
  return headers
}

export function getBlenderBridgeConfigSummary() {
  let validLoopback
  let bridgeHost = '127.0.0.1'
  try {
    const validated = validateLoopbackBlenderUrl(BLENDER_BRIDGE_URL)
    bridgeHost = new URL(validated).host
    validLoopback = true
  } catch {
    validLoopback = false
  }
  return {
    configured: validLoopback,
    tokenConfigured: Boolean(String(BLENDER_BRIDGE_TOKEN || '').trim()),
    bridgeHost,
  }
}

export async function probeBlenderBridgeHealth({ fetchImpl = fetch, bridgeUrl = BLENDER_BRIDGE_URL, timeoutMs = 2200 } = {}) {
  const baseUrl = validateLoopbackBlenderUrl(bridgeUrl)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(`${baseUrl}/health`, {
      method: 'GET',
      signal: controller.signal,
    })
    if (!response.ok) {
      return {
        online: false,
        authRequired: false,
        bridgeHost: new URL(baseUrl).host,
        error: `HTTP ${response.status}`,
      }
    }
    const data = await response.json().catch(() => ({}))
    return {
      online: Boolean(data.online || data.ok),
      service: data.service || '3DCellForge Blender Bridge',
      authRequired: true,
      tokenConfigured: Boolean(String(BLENDER_BRIDGE_TOKEN || '').trim()),
      stagedCount: Number(data.staged_count ?? data.stagedCount ?? 0),
      pendingCount: Number(data.pending_imports ?? data.pendingCount ?? 0),
      bridgeHost: new URL(baseUrl).host,
      allowedExtensions: data.allowed_extensions || data.allowedExtensions || Array.from(ALLOWED_EXTENSIONS),
      error: '',
    }
  } catch (err) {
    return {
      online: false,
      authRequired: false,
      tokenConfigured: Boolean(String(BLENDER_BRIDGE_TOKEN || '').trim()),
      bridgeHost: new URL(baseUrl).host,
      error: err?.name === 'AbortError' ? 'Connection timed out' : (err?.message || 'Blender bridge unreachable'),
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function sendLocalAssetToBlender(payload = {}, options = {}) {
  assertNoClientBlenderOverride(payload)
  const baseUrl = validateLoopbackBlenderUrl(options.bridgeUrl || BLENDER_BRIDGE_URL)
  const token = options.token !== undefined ? options.token : BLENDER_BRIDGE_TOKEN
  const fetchImpl = options.fetchImpl || fetch

  const resolved = await resolveSafeLocalAssetPath(payload.modelUrl, options)
  const bytes = await readFile(resolved.filePath)
  const bodyJson = JSON.stringify({
    file_name: resolved.fileName,
    asset_name: String(payload.assetName || resolved.fileName).slice(0, 80),
    data_base64: bytes.toString('base64'),
  })
  const bodyBuffer = Buffer.from(bodyJson, 'utf8')
  const headers = buildSignedBridgeHeaders(bodyBuffer, token)

  const controller = new AbortController()
  const timeoutMs = Math.max(500, Number(options.timeoutMs) || 15_000)
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try {
    response = await fetchImpl(`${baseUrl}/v1/import`, {
      method: 'POST',
      headers,
      body: bodyBuffer,
      signal: controller.signal,
    })
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw Object.assign(new Error('Blender bridge import request timed out.'), { status: 504 })
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
  const data = await response.json().catch(() => ({}))
  if (!response.ok || !data.ok) {
    throw Object.assign(
      new Error(data.message || data.error || `Blender bridge rejected asset with HTTP ${response.status}`),
      { status: response.status >= 400 && response.status < 500 ? response.status : 502 },
    )
  }

  return {
    ok: true,
    itemId: data.job_id || data.item?.id || '',
    fileName: data.file_name || data.item?.fileName || resolved.fileName,
    bytes: data.file_bytes || data.item?.bytes || bytes.length,
    status: data.status || 'staged_for_blender',
    bridgeHost: new URL(baseUrl).host,
  }
}
