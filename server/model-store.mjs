import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { access, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fetch as undiciFetch } from 'undici'
import {
  GLB_MAX_TEXTURE_SIZE,
  GLB_OPTIMIZE_ENABLED,
  LOCAL_MODEL_DIR,
  MODEL_UPLOAD_LIMIT,
  OUTBOUND_PROXY_AGENT,
  TRIPO_API_BASE,
  TRIPO_API_KEY,
} from './config.mjs'
import { optimizeGlbBuffer } from './glb-optimizer.mjs'
import { readRawBody, sanitizeFileName } from './http-utils.mjs'

export async function saveLocalModel(taskId, modelData, ext = 'glb', options = {}) {
  const rawBuffer = Buffer.isBuffer(modelData) ? modelData : parseModelBase64(modelData)
  validateModelBuffer(rawBuffer, ext)

  let finalBuffer = rawBuffer
  let optimization = {
    optimized: false,
    fallback: false,
    reason: '',
    originalBytes: rawBuffer.length,
    optimizedBytes: rawBuffer.length,
    savedBytes: 0,
    reductionRatio: 0,
  }

  const shouldOptimize = ext === 'glb' && (options.optimize ?? GLB_OPTIMIZE_ENABLED)
  if (shouldOptimize) {
    const optimizerFn = options.optimizer || optimizeGlbBuffer
    try {
      const result = await optimizerFn(rawBuffer, {
        enabled: true,
        maxTextureSize: options.maxTextureSize || GLB_MAX_TEXTURE_SIZE,
      })
      if (result?.buffer && Buffer.isBuffer(result.buffer)) {
        validateModelBuffer(result.buffer, 'glb')
        finalBuffer = result.buffer
      }
      optimization = {
        optimized: Boolean(result?.optimized),
        fallback: Boolean(result?.fallback),
        reason: result?.reason || '',
        originalBytes: result?.originalBytes ?? rawBuffer.length,
        optimizedBytes: finalBuffer.length,
        savedBytes: Math.max(0, rawBuffer.length - finalBuffer.length),
        reductionRatio: rawBuffer.length > 0 ? Number(((rawBuffer.length - finalBuffer.length) / rawBuffer.length).toFixed(4)) : 0,
      }
    } catch (error) {
      finalBuffer = rawBuffer
      optimization = {
        optimized: false,
        fallback: true,
        reason: error instanceof Error ? error.message : 'GLB optimizer threw; kept original.',
        originalBytes: rawBuffer.length,
        optimizedBytes: rawBuffer.length,
        savedBytes: 0,
        reductionRatio: 0,
      }
    }
  }

  const targetDir = options.modelDir || LOCAL_MODEL_DIR
  await mkdir(targetDir, { recursive: true })
  const targetPath = path.join(targetDir, `${sanitizeModelId(taskId)}.${ext}`)
  const tempPath = `${targetPath}.${Date.now()}.${randomUUID()}.tmp`
  try {
    await writeFile(tempPath, finalBuffer)
    await rename(tempPath, targetPath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }

  return {
    filePath: targetPath,
    fileBytes: finalBuffer.length,
    modelUrl: localModelUrl(taskId, ext),
    optimization,
  }
}

export async function hasLocalModel(taskId, ext = 'glb') {
  try {
    await access(localModelPath(taskId, ext))
    return true
  } catch {
    return false
  }
}

export async function getLocalModelBytes(taskId, ext = 'glb') {
  try {
    const info = await stat(localModelPath(taskId, ext))
    return info.size || 0
  } catch {
    return 0
  }
}

export function localModelPath(taskId, ext = 'glb') {
  return path.join(LOCAL_MODEL_DIR, `${sanitizeModelId(taskId)}.${ext}`)
}

export function localModelUrl(taskId, ext = 'glb') {
  return `/api/3d/local-model/${encodeURIComponent(sanitizeModelId(taskId))}.${ext}`
}

const SPLAT_EXTS = new Set(['splat', 'spz', 'ply', 'ksplat'])

function getModelContentType(ext) {
  if (ext === 'gltf') return 'model/gltf+json'
  if (ext === 'glb') return 'model/gltf-binary'
  if (ext === 'spz') return 'application/x-spz'
  if (ext === 'ply') return 'application/octet-stream'
  if (ext === 'splat' || ext === 'ksplat') return 'application/octet-stream'
  return 'application/octet-stream'
}

export async function serveLocalModel(url, response) {
  const rawFileName = decodeURIComponent(url.pathname.replace('/api/3d/local-model/', ''))
  const ext = getModelExtension(rawFileName)
  const modelId = rawFileName.replace(/\.(?:glb|gltf|splat|spz|ply|ksplat)$/i, '')
  const buffer = await readFile(localModelPath(modelId, ext))
  response.writeHead(200, {
    'Content-Type': getModelContentType(ext),
    'Content-Length': String(buffer.length),
    'Cache-Control': 'private, max-age=3600',
  })
  response.end(buffer)
}

export async function importLocalModel(request, url) {
  const fileName = sanitizeFileName(url.searchParams.get('fileName') || 'local-model.glb')
  const ext = getModelExtension(fileName)
  const buffer = await readRawBody(request, MODEL_UPLOAD_LIMIT)
  validateModelBuffer(buffer, ext)

  const baseName = fileName.replace(/\.(?:glb|gltf|splat|spz|ply|ksplat)$/i, '') || 'local-model'
  const modelId = `local-${Date.now()}-${baseName}`
  const saved = await saveLocalModel(modelId, buffer, ext)

  return {
    provider: 'local',
    taskId: sanitizeModelId(modelId),
    status: 'success',
    progress: 100,
    assetFormat: SPLAT_EXTS.has(ext) ? '3dgs' : 'glb',
    modelUrl: saved.modelUrl,
    rawModelUrl: '',
    fileName,
    fileBytes: saved.fileBytes,
    optimization: saved.optimization,
  }
}

export async function cacheRemoteModel(taskId, rawModelUrl) {
  return cacheRemoteModelAs(taskId, rawModelUrl, getModelExtension(rawModelUrl))
}

export async function cacheRemoteModelAs(taskId, rawModelUrl, ext = 'glb') {
  if (await hasLocalModel(taskId, ext)) return localModelUrl(taskId, ext)

  await mkdir(LOCAL_MODEL_DIR, { recursive: true })
  const targetPath = localModelPath(taskId, ext)
  const downloadTempPath = `${targetPath}.${Date.now()}.dl.tmp`

  try {
    const remote = await fetchRemoteModel(rawModelUrl)
    await pipeline(Readable.fromWeb(remote.body), createWriteStream(downloadTempPath))
    const rawBuffer = await readFile(downloadTempPath)
    await rm(downloadTempPath, { force: true }).catch(() => {})
    const saved = await saveLocalModel(taskId, rawBuffer, ext)
    return saved.modelUrl
  } catch (error) {
    await rm(downloadTempPath, { force: true }).catch(() => {})
    throw error
  }
}

export async function proxyModel(url, response) {
  const rawUrl = url.searchParams.get('url')
  if (!rawUrl || !isAllowedProxyModelUrl(rawUrl)) {
    throw Object.assign(new Error('A valid HTTPS or localhost model URL is required.'), { status: 400 })
  }

  const fetchOptions = shouldUseProxy(rawUrl) && OUTBOUND_PROXY_AGENT ? { dispatcher: OUTBOUND_PROXY_AGENT } : {}
  const remote = await undiciFetch(rawUrl, fetchOptions)
  if (!remote.ok || !remote.body) {
    const retry = await fetchWithTripoAuth(rawUrl, fetchOptions)
    if (!retry.ok || !retry.body) {
      throw Object.assign(new Error(`Model download failed with ${retry.status || remote.status}.`), { status: 502 })
    }
    await streamRemoteModel(retry, response)
    return
  }

  await streamRemoteModel(remote, response)
}

export function getModelExtension(value) {
  const pathname = /^https?:\/\//i.test(String(value)) ? new URL(value).pathname : String(value)
  const ext = path.extname(pathname).replace('.', '').toLowerCase()
  if (ext === 'gltf') return 'gltf'
  if (ext === 'glb') return 'glb'
  if (SPLAT_EXTS.has(ext)) return ext
  throw Object.assign(new Error('Only GLB, GLTF, or 3DGS (.splat, .spz, .ply, .ksplat) models are supported.'), { status: 400 })
}

export function validateModelBuffer(buffer, ext = 'glb') {
  if (!Buffer.isBuffer(buffer) || buffer.length < 32) {
    throw Object.assign(new Error('Model file is too small or invalid.'), { status: 400 })
  }

  if (ext === 'glb') {
    if (buffer.subarray(0, 4).toString('ascii') !== 'glTF') {
      throw Object.assign(new Error('GLB files must start with a glTF binary header.'), { status: 400 })
    }
    return
  }

  if (ext === 'splat') {
    if (buffer.length % 32 !== 0) {
      throw Object.assign(new Error('SPLAT files must contain 32-byte Gaussian records.'), { status: 400 })
    }
    return
  }

  if (ext === 'spz') {
    if (buffer[0] !== 0x1f || buffer[1] !== 0x8b) {
      throw Object.assign(new Error('SPZ files must start with a gzip binary header.'), { status: 400 })
    }
    return
  }

  if (ext === 'ply') {
    const head = buffer.subarray(0, 16).toString('ascii')
    if (!head.startsWith('ply\n') && !head.startsWith('ply\r\n')) {
      throw Object.assign(new Error('PLY files must start with a valid PLY header.'), { status: 400 })
    }
    return
  }

  if (ext === 'ksplat') {
    if (buffer.length < 64) {
      throw Object.assign(new Error('KSPLAT file is too small or invalid.'), { status: 400 })
    }
    return
  }

  try {
    JSON.parse(buffer.toString('utf8'))
  } catch {
    throw Object.assign(new Error('GLTF files must be valid JSON.'), { status: 400 })
  }
}

export function sanitizeModelId(value) {
  return sanitizeFileName(String(value)).replace(/\.(?:glb|gltf|splat|spz|ply|ksplat)$/i, '').replace(/\s+/g, '-').slice(0, 96) || `model-${Date.now()}`
}

export function shouldUseProxy(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    return !['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)
  } catch {
    return true
  }
}

export function shouldAttachTripoAuth(rawUrl) {
  if (!TRIPO_API_KEY) return false

  try {
    const host = new URL(rawUrl).hostname
    const tripoHost = new URL(TRIPO_API_BASE).hostname
    return host === tripoHost || host.endsWith('.tripo3d.ai')
  } catch {
    return false
  }
}

async function fetchRemoteModel(rawUrl) {
  const fetchOptions = shouldUseProxy(rawUrl) && OUTBOUND_PROXY_AGENT ? { dispatcher: OUTBOUND_PROXY_AGENT } : {}
  const remote = await undiciFetch(rawUrl, fetchOptions)
  if (remote.ok && remote.body) return remote

  const retry = await fetchWithTripoAuth(rawUrl, fetchOptions)
  if (retry.ok && retry.body) return retry

  throw Object.assign(new Error(`Model download failed with ${retry.status || remote.status}.`), { status: 502 })
}

async function fetchWithTripoAuth(rawUrl, fetchOptions) {
  if (!shouldAttachTripoAuth(rawUrl)) {
    return { ok: false, status: 401, body: null }
  }

  return undiciFetch(rawUrl, {
    headers: { Authorization: `Bearer ${TRIPO_API_KEY}` },
    ...fetchOptions,
  })
}

function parseModelBase64(modelBase64) {
  const raw = String(modelBase64 || '').replace(/^data:.*?;base64,/, '')
  return Buffer.from(raw, 'base64')
}

function isAllowedProxyModelUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'https:') return true
    if (parsed.protocol !== 'http:') return false
    return ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)
  } catch {
    return false
  }
}

async function streamRemoteModel(remote, response) {
  response.writeHead(200, {
    'Content-Type': remote.headers.get('content-type') || 'model/gltf-binary',
    'Cache-Control': 'private, max-age=3600',
  })

  await pipeline(Readable.fromWeb(remote.body), response)
}
