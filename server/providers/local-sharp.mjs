import { parseDataUrl } from '../http-utils.mjs'
import { getLocalModelBytes, hasLocalModel, localModelUrl, saveLocalModel } from '../model-store.mjs'
import {
  assertNoClientLocalGpuOverride,
  localGpuBridgeRequest,
  normalizeBridgeStatus,
  sanitizeBridgeDisplayHost,
  sanitizeBridgeRaw,
} from './local-gpu-common.mjs'

export const SHARP_OUTPUT_FORMATS = new Set(['spz', 'ply', 'splat'])

export function getLocalSharpHealth() {
  return {
    provider: 'local-sharp',
    configured: true,
    cost: '$0 (Local GPU · <1s)',
    outputFormat: '3dgs',
    supportedExtensions: [...SHARP_OUTPUT_FORMATS],
    endpoint: sanitizeBridgeDisplayHost(),
  }
}

export function normalizeSharpOutputFormat(value) {
  const ext = String(value || '').trim().toLowerCase()
  return SHARP_OUTPUT_FORMATS.has(ext) ? ext : 'splat'
}

export function buildLocalSharpPayload(payload = {}) {
  assertNoClientLocalGpuOverride(payload)
  const image = parseDataUrl(payload.imageDataUrl)
  const outputFormat = normalizeSharpOutputFormat(payload.outputFormat || payload.format || 'spz')

  return {
    image_base64: image.buffer.toString('base64'),
    mime_type: image.mime,
    output_format: outputFormat,
    focal_length_px: Number.isFinite(Number(payload.focalLengthPx)) ? Number(payload.focalLengthPx) : null,
  }
}

export async function createLocalSharpTask(payload = {}, options = {}) {
  const requestBody = buildLocalSharpPayload(payload)
  const raw = await localGpuBridgeRequest('/v1/sharp/image-to-3dgs', {
    method: 'POST',
    body: requestBody,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs || 45_000,
  })

  const taskId = String(raw.task_id || raw.taskId || `sharp-${Date.now()}`)
  const ext = normalizeSharpOutputFormat(raw.output_format || raw.format || requestBody.output_format)
  const splatBase64 = raw.splat_base64 || raw.model_base64 || raw.spz_base64 || raw.ply_base64 || ''
  let modelUrl = ''
  let fileBytes = 0

  if (splatBase64) {
    const saved = await saveLocalModel(taskId, splatBase64, ext, {
      modelDir: options.modelDir,
      optimize: false,
    })
    modelUrl = saved.modelUrl
    fileBytes = saved.fileBytes
  }

  return {
    provider: 'local-sharp',
    taskId,
    assetFormat: '3dgs',
    outputFormat: ext,
    status: modelUrl ? 'success' : normalizeBridgeStatus(raw.status || 'queued'),
    progress: modelUrl ? 100 : (Number(raw.progress) || 0),
    modelUrl,
    rawModelUrl: '',
    fileBytes,
    splatCount: Number(raw.splat_count ?? raw.splatCount ?? 0) || 0,
    elapsedMs: Number(raw.elapsed_ms ?? raw.elapsedMs ?? 0) || 0,
    raw: sanitizeBridgeRaw(raw),
  }
}

export async function getLocalSharpTask(taskId, options = {}) {
  if (!taskId) {
    throw Object.assign(new Error('taskId is required.'), { status: 400 })
  }

  if (!options.skipLocalCache) {
    for (const ext of ['spz', 'splat', 'ply']) {
      if (await hasLocalModel(taskId, ext)) {
        const fileBytes = await getLocalModelBytes(taskId, ext)
        return {
          provider: 'local-sharp',
          taskId,
          assetFormat: '3dgs',
          outputFormat: ext,
          status: 'success',
          progress: 100,
          modelUrl: localModelUrl(taskId, ext),
          rawModelUrl: '',
          fileBytes,
          splatCount: ext === 'splat' ? Math.floor(fileBytes / 32) : 0,
          error: '',
          raw: {},
        }
      }
    }
  }

  const raw = await localGpuBridgeRequest(`/v1/tasks/${encodeURIComponent(taskId)}`, {
    method: 'GET',
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs || 15_000,
  })

  const status = normalizeBridgeStatus(raw.status || 'running')
  const ext = normalizeSharpOutputFormat(raw.output_format || raw.format || 'splat')
  const splatBase64 = raw.splat_base64 || raw.model_base64 || raw.spz_base64 || raw.ply_base64 || ''
  let modelUrl = ''
  let fileBytes = 0

  if (splatBase64) {
    const saved = await saveLocalModel(taskId, splatBase64, ext, {
      modelDir: options.modelDir,
      optimize: false,
    })
    modelUrl = saved.modelUrl
    fileBytes = saved.fileBytes
  }

  return {
    provider: 'local-sharp',
    taskId,
    assetFormat: '3dgs',
    outputFormat: ext,
    status: modelUrl ? 'success' : status,
    progress: modelUrl ? 100 : (raw.progress ?? null),
    modelUrl,
    rawModelUrl: '',
    fileBytes,
    splatCount: Number(raw.splat_count ?? raw.splatCount ?? 0) || 0,
    error: String(raw.error || ''),
    raw: sanitizeBridgeRaw(raw),
  }
}
