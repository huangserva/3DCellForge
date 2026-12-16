import { fetch as undiciFetch } from 'undici'

import {
  MESHY_AI_MODEL,
  MESHY_API_BASE,
  MESHY_API_KEY,
  MESHY_ENABLE_PBR,
  MESHY_TEXTURE_MODEL,
  OUTBOUND_PROXY_AGENT,
  hasOutboundProxy,
} from '../config.mjs'
import { parseDataUrl } from '../http-utils.mjs'
import { cacheRemoteModelAs, getLocalModelBytes, hasLocalModel, localModelUrl } from '../model-store.mjs'

// Meshy API v2: create on the endpoint, read every task on the Tasks route.
const IMAGE_TO_3D_PATH = '/openapi/v2/image-to-3d'
const TASKS_PATH = '/openapi/v2/tasks'
const MESHY_IMAGE_LIMIT = 20 * 1024 * 1024

export function getMeshyHealth() {
  return {
    configured: Boolean(MESHY_API_KEY),
    baseUrl: MESHY_API_BASE,
    aiModel: MESHY_AI_MODEL,
    textureModel: MESHY_TEXTURE_MODEL,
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
  // v2 returns the task object (202); `id` is the task id.
  const taskId = typeof raw.id === 'string' ? raw.id : ''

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
      fileBytes: await getLocalModelBytes(taskId, 'glb'),
      error: '',
      raw: { cached: true },
    }
  }

  requireMeshyKey()
  const raw = await meshyRequest(`${TASKS_PATH}/${encodeURIComponent(taskId)}`, { method: 'GET' })
  let status = normalizeMeshyStatus(raw.status)
  const rawModelUrl = status === 'success' ? findMeshyModelUrl(raw) : ''
  let modelUrl = ''
  let fileBytes = 0
  let error = status === 'failed' ? getMeshyTaskError(raw) : ''

  if (status === 'success') {
    if (!rawModelUrl) {
      status = 'failed'
      error = 'Meshy task succeeded but did not return a GLB model URL.'
    } else {
      try {
        modelUrl = await cacheRemoteModelAs(taskId, rawModelUrl, 'glb')
        fileBytes = await getLocalModelBytes(taskId, 'glb')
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
    fileBytes,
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
    // v2 requires a texture model whenever the model is textured.
    texture_model: payload.textureModel || MESHY_TEXTURE_MODEL,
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
  const url = raw?.output?.model_urls?.glb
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
    expires_at: raw.expires_at,
    consumed_credits: raw.consumed_credits,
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
    const error = new Error(meshyErrorMessage(response.status, data))
    error.status = response.status || 502
    error.detail = data
    throw error
  }

  return data
}

// v2 request errors are { type, code, message, doc_url }: branch on `code`, keep Meshy's message.
export function meshyErrorMessage(status, data = {}) {
  const code = typeof data?.code === 'string' ? data.code : ''
  const message = typeof data?.message === 'string' ? data.message.slice(0, 300) : ''
  const what = `Meshy HTTP ${status}${code ? ` ${code}` : ''}${message ? `: ${message}` : ''}`
  if (status === 401) return `${what}. Check MESHY_API_KEY.`
  if (status === 402) return `${what}. Check the Meshy account's credits, credit limits and plan.`
  if (code.startsWith('moderation_blocked') && code !== 'moderation_blocked_ip_filtering') {
    return `${what}. Meshy's content moderation blocked the image; try another one.`
  }
  if (status === 403) {
    if (code === 'ip_not_authorized') return `${what}. The request came from outside the API key's IP allowlist.`
    return `${what}.`
  }
  if (status === 429) {
    if (code === 'pending_task_limit_reached') return `${what}. Too many Meshy tasks are queued or running; wait for one to finish.`
    if (code === 'concurrent_task_limit_reached') return `${what}. Wait for a running task to finish, or add credits.`
    return `${what}. Wait a moment and retry.`
  }
  return message ? what : `Meshy request failed with ${status}.`
}
