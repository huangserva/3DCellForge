import { parseDataUrl } from '../http-utils.mjs'
import { getLocalModelBytes, hasLocalModel, localModelUrl, saveLocalModel } from '../model-store.mjs'
import {
  assertNoClientLocalGpuOverride,
  localGpuBridgeRequest,
  normalizeBridgeStatus,
  sanitizeBridgeRaw,
  sanitizeBridgeDisplayHost,
} from './local-gpu-common.mjs'

export const TRELLIS2_RESOLUTIONS = new Set(['512', '1024', '1536'])

export function getLocalTrellis2Health() {
  return {
    provider: 'local-trellis2',
    configured: true,
    cost: '$0 (Local GPU)',
    outputFormat: 'glb',
    endpoint: sanitizeBridgeDisplayHost(),
  }
}

export function buildLocalTrellis2Payload(payload = {}) {
  assertNoClientLocalGpuOverride(payload)
  const image = parseDataUrl(payload.imageDataUrl)
  const resolution = TRELLIS2_RESOLUTIONS.has(String(payload.resolution || '')) ? String(payload.resolution) : '1024'
  const seed = Number.isFinite(Number(payload.seed)) ? Math.max(0, Math.round(Number(payload.seed))) : 42
  const textureSize = [1024, 2048, 4096].includes(Number(payload.textureSize)) ? Number(payload.textureSize) : 2048
  const decimateTarget = Math.max(10_000, Math.min(300_000, Number(payload.decimateTarget) || 120_000))

  return {
    image_base64: image.buffer.toString('base64'),
    mime_type: image.mime,
    prompt: String(payload.prompt || '').slice(0, 500),
    resolution,
    texture_size: textureSize,
    decimate_target: decimateTarget,
    pbr: payload.pbr !== false,
    seed,
  }
}

export async function createLocalTrellis2Task(payload = {}, options = {}) {
  const requestBody = buildLocalTrellis2Payload(payload)
  const raw = await localGpuBridgeRequest('/v1/trellis2/image-to-3d', {
    method: 'POST',
    body: requestBody,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  })

  const taskId = String(raw.task_id || raw.taskId || `trellis2-${Date.now()}`)
  const modelBase64 = raw.glb_base64 || raw.model_base64 || raw.modelBase64 || ''
  let modelUrl = ''
  let fileBytes = 0
  let optimization = null

  if (modelBase64) {
    const saved = await saveLocalModel(taskId, modelBase64, 'glb', {
      modelDir: options.modelDir,
      optimize: options.optimize,
    })
    modelUrl = saved.modelUrl
    fileBytes = saved.fileBytes
    optimization = saved.optimization
  }

  return {
    provider: 'local-trellis2',
    taskId,
    assetFormat: 'glb',
    status: modelUrl ? 'success' : normalizeBridgeStatus(raw.status || 'queued'),
    progress: modelUrl ? 100 : (Number(raw.progress) || 0),
    modelUrl,
    rawModelUrl: '',
    fileBytes,
    optimization,
    elapsedMs: Number(raw.elapsed_ms ?? raw.elapsedMs ?? 0) || 0,
    raw: sanitizeBridgeRaw(raw),
  }
}

export async function getLocalTrellis2Task(taskId, options = {}) {
  if (!taskId) {
    throw Object.assign(new Error('taskId is required.'), { status: 400 })
  }

  if (!options.skipLocalCache && await hasLocalModel(taskId, 'glb')) {
    return {
      provider: 'local-trellis2',
      taskId,
      assetFormat: 'glb',
      status: 'success',
      progress: 100,
      modelUrl: localModelUrl(taskId, 'glb'),
      rawModelUrl: '',
      fileBytes: await getLocalModelBytes(taskId, 'glb'),
      error: '',
      raw: {},
    }
  }

  const raw = await localGpuBridgeRequest(`/v1/tasks/${encodeURIComponent(taskId)}`, {
    method: 'GET',
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs || 15_000,
  })

  const status = normalizeBridgeStatus(raw.status || 'running')
  const modelBase64 = raw.glb_base64 || raw.model_base64 || ''
  let modelUrl = ''
  let fileBytes = 0

  if (modelBase64) {
    const saved = await saveLocalModel(taskId, modelBase64, 'glb', {
      modelDir: options.modelDir,
      optimize: options.optimize,
    })
    modelUrl = saved.modelUrl
    fileBytes = saved.fileBytes
  }

  return {
    provider: 'local-trellis2',
    taskId,
    assetFormat: 'glb',
    status: modelUrl ? 'success' : status,
    progress: modelUrl ? 100 : (raw.progress ?? null),
    modelUrl,
    rawModelUrl: '',
    fileBytes,
    error: String(raw.error || ''),
    raw: sanitizeBridgeRaw(raw),
  }
}
