import { fetch as undiciFetch } from 'undici'

import {
  MESHY_AI_MODEL,
  MESHY_API_BASE,
  MESHY_API_KEY,
  MESHY_ENABLE_PBR,
  OUTBOUND_PROXY_AGENT,
  hasOutboundProxy,
} from '../config.mjs'
import { parseDataUrl } from '../http-utils.mjs'
import { cacheRemoteModelAs, hasLocalModel, localModelUrl } from '../model-store.mjs'

const IMAGE_TO_3D_PATH = '/openapi/v1/image-to-3d'
const MESHY_IMAGE_LIMIT = 20 * 1024 * 1024

export function getMeshyHealth() {
  return {
    configured: Boolean(MESHY_API_KEY),
    baseUrl: MESHY_API_BASE,
    aiModel: MESHY_AI_MODEL,
    enablePbr: MESHY_ENABLE_PBR,
  }
}

export async function createMeshyTask(payload) {
  requireMeshyKey()

  const body = buildMeshyImageTaskBody(payload)
  const raw = await meshyRequest(IMAGE_TO_3D_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const taskId = typeof raw.result === 'string' ? raw.result : ''

  if (!taskId) {
    const error = new Error('Meshy task response did not include a task id.')
    error.detail = raw
    throw error
  }

  return {
    provider: 'meshy',
    taskId,
    status: 'queued',
    raw,
  }
}

export async function getMeshyTask(taskId) {
  if (!taskId) {
    throw Object.assign(new Error('taskId is required.'), { status: 400 })
  }

  if (await hasLocalModel(taskId, 'glb')) {
    return {
      provider: 'meshy',
      taskId,
      status: 'success',
      progress: 100,
      modelUrl: localModelUrl(taskId, 'glb'),
      rawModelUrl: '',
      error: '',
      raw: { cached: true },
    }
  }

  requireMeshyKey()
  const raw = await meshyRequest(`${IMAGE_TO_3D_PATH}/${encodeURIComponent(taskId)}`, { method: 'GET' })
  let status = normalizeMeshyStatus(raw.status)
  const rawModelUrl = status === 'success' ? findMeshyModelUrl(raw) : ''
  let modelUrl = ''
  let error = status === 'failed' ? getMeshyTaskError(raw) : ''

  if (status === 'success') {
    if (!rawModelUrl) {
      status = 'failed'
      error = 'Meshy task succeeded but did not return a GLB model URL.'
    } else {
      try {
        modelUrl = await cacheRemoteModelAs(taskId, rawModelUrl, 'glb')
      } catch (cacheError) {
        // Fall back to the backend proxy so the viewer still loads the model.
        modelUrl = `/api/3d/model?url=${encodeURIComponent(rawModelUrl)}`
        error = cacheError.message || 'Meshy model cache failed.'
      }
    }
  }

  return {
    provider: 'meshy',
    taskId,
    status,
    progress: status === 'success' ? 100 : (Number.isFinite(raw.progress) ? raw.progress : null),
    modelUrl,
    rawModelUrl,
    error,
    raw: summarizeMeshyTask(raw),
  }
}

export function buildMeshyImageTaskBody(payload = {}) {
  const image = parseDataUrl(payload.imageDataUrl)
  if (image.buffer.length > MESHY_IMAGE_LIMIT) {
    throw Object.assign(new Error('Meshy accepts reference images up to 20 MB.'), { status: 400 })
  }

  return {
    image_url: `data:${image.mime};base64,${image.buffer.toString('base64')}`,
    ai_model: payload.aiModel || MESHY_AI_MODEL,
    should_texture: true,
    enable_pbr: MESHY_ENABLE_PBR,
    target_formats: ['glb'],
  }
}

export function normalizeMeshyStatus(status) {
  const value = String(status || '').trim().toUpperCase()
  if (value === 'SUCCEEDED') return 'success'
  if (value === 'FAILED') return 'failed'
  if (value === 'CANCELED' || value === 'CANCELLED') return 'canceled'
  if (value === 'PENDING') return 'queued'
  return 'running'
}

export function findMeshyModelUrl(raw) {
  const url = raw?.model_urls?.glb
  return typeof url === 'string' && /^https:\/\//i.test(url) ? url : ''
}

function getMeshyTaskError(raw) {
  return raw?.task_error?.message || 'Meshy generation failed.'
}

function summarizeMeshyTask(raw) {
  if (!raw || typeof raw !== 'object') return raw
  return {
    id: raw.id,
    status: raw.status,
    progress: raw.progress,
    created_at: raw.created_at,
    started_at: raw.started_at,
    finished_at: raw.finished_at,
    task_error: raw.task_error,
  }
}

function requireMeshyKey() {
  if (!MESHY_API_KEY) {
    const error = new Error('MESHY_API_KEY is not configured on the backend.')
    error.status = 500
    throw error
  }
}

async function meshyRequest(requestPath, options = {}) {
  let response
  try {
    response = await undiciFetch(`${MESHY_API_BASE.replace(/\/$/, '')}${requestPath}`, {
      ...options,
      ...(OUTBOUND_PROXY_AGENT ? { dispatcher: OUTBOUND_PROXY_AGENT } : {}),
      headers: {
        Authorization: `Bearer ${MESHY_API_KEY}`,
        Accept: 'application/json',
        ...(options.headers || {}),
      },
    })
  } catch (error) {
    const wrapped = new Error(`Meshy network request failed: ${error.message}`)
    wrapped.detail = {
      path: requestPath,
      cause: error.cause?.message || error.cause?.code || '',
      proxy: hasOutboundProxy(),
    }
    throw wrapped
  }

  const text = await response.text()
  let data
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    data = { message: text.slice(0, 500) || 'Non-JSON response from Meshy.' }
  }

  if (!response.ok) {
    const error = new Error(data.message || `Meshy request failed with ${response.status}.`)
    error.status = response.status || 502
    error.detail = data
    throw error
  }

  return data
}
