import { createFalClient } from '@fal-ai/client'
import { fetch as undiciFetch } from 'undici'

import { FAL_API_KEY, FAL_DEFAULT_MODEL, OUTBOUND_PROXY_AGENT } from '../config.mjs'
import { parseDataUrl } from '../http-utils.mjs'
import { cacheRemoteModelAs, getLocalModelBytes, hasLocalModel, localModelUrl } from '../model-store.mjs'
import { isSuccessStatus } from '../object-utils.mjs'

export const FAL_MODEL_DEFINITIONS = [
  {
    id: 'fal-ai/trellis-2',
    label: 'TRELLIS.2 (O-Voxel PBR)',
    pricingHint: '~$0.25–0.35 / run',
    imageField: 'image_url',
    defaults: { resolution: 1024, texture_size: 2048 },
    supportsSeed: true,
    supportsMultiView: false,
  },
  {
    id: 'fal-ai/hunyuan-3d/v3.1/pro/image-to-3d',
    label: 'Hunyuan3D v3.1 Pro',
    pricingHint: '~$0.22–0.45 / run',
    imageField: 'input_image_url',
    defaults: { enable_pbr: true },
    supportsSeed: true,
    supportsMultiView: false,
  },
  {
    id: 'fal-ai/hyper3d/rodin/v2.5',
    label: 'Hyper3D Rodin v2.5',
    pricingHint: '~$0.40 / run',
    imageField: 'input_image_urls',
    defaults: {
      geometry_file_format: 'glb',
      material: 'PBR',
      quality: 'medium',
      tier: 'Gen-2.5',
    },
    supportsPrompt: true,
    supportsSeed: true,
    supportsMultiView: true,
  },
  {
    id: 'tripo3d/h3.5/image-to-3d',
    label: 'Tripo H3.5 Flagship',
    pricingHint: '~$0.30–0.45 / run',
    imageField: 'image_url',
    defaults: { pbr: true, texture: 'HD' },
    supportsSeed: true,
    supportsMultiView: false,
  },
  {
    id: 'tripo3d/p2/image-to-3d',
    label: 'Tripo P2 (Native Quad)',
    pricingHint: '~$1.00–1.30 / run',
    imageField: 'image_url',
    defaults: { pbr: true, quad: true },
    supportsSeed: true,
    supportsMultiView: false,
  },
  {
    id: 'fal-ai/sam-3/3d-objects',
    label: 'SAM 3D Objects (In-the-Wild)',
    pricingHint: '~$0.20–0.35 / run',
    imageField: 'image_url',
    defaults: {},
    supportsPrompt: true,
    supportsSeed: true,
    supportsMultiView: false,
  },
]

export const LEGACY_FAL_MODEL_ALIASES = {
  'fal-ai/trellis': 'fal-ai/trellis-2',
  'fal-ai/hunyuan3d/v2': 'fal-ai/hunyuan-3d/v3.1/pro/image-to-3d',
  'fal-ai/hyper3d/rodin': 'fal-ai/hyper3d/rodin/v2.5',
  'tripo3d/tripo/v2.5/image-to-3d': 'tripo3d/h3.5/image-to-3d',
  'fal-ai/triposr': 'fal-ai/trellis-2',
}

export const FAL_MODEL_IDS = new Set(FAL_MODEL_DEFINITIONS.map((model) => model.id))
const FALLBACK_FAL_MODEL = FAL_MODEL_DEFINITIONS[0].id
let falClient = null

export function getFalHealth() {
  return {
    configured: Boolean(FAL_API_KEY),
    defaultModel: normalizeFalModelId(FAL_DEFAULT_MODEL),
    models: FAL_MODEL_DEFINITIONS.map(({ id, label, pricingHint }) => ({ id, label, pricingHint })),
  }
}

export async function createFalTask(payload) {
  const client = getFalClient()
  const modelId = normalizeFalModelId(payload.modelId || payload.falModelId || FAL_DEFAULT_MODEL)
  const modelDef = getFalModelDefinition(modelId)
  const maxImages = modelDef.supportsMultiView ? 5 : 1
  const rawImages = (Array.isArray(payload.images) && payload.images.length > 0
    ? payload.images
    : [payload.imageDataUrl]).slice(0, maxImages)

  const uploadedUrls = []
  for (const dataUrl of rawImages) {
    const image = parseDataUrl(dataUrl)
    const blob = new Blob([image.buffer], { type: image.mime })
    const uploadedUrl = await client.storage.upload(blob, { lifecycle: { expiresIn: '1d' } })
    uploadedUrls.push(uploadedUrl)
  }

  const input = buildFalInput(modelId, uploadedUrls.length > 1 ? uploadedUrls : uploadedUrls[0], payload)
  const raw = await client.queue.submit(modelId, { input })
  const requestId = raw.request_id || raw.requestId

  if (!requestId) {
    const error = new Error('Fal task response did not include a request id.')
    error.detail = raw
    throw error
  }

  return {
    provider: 'fal',
    modelId,
    taskId: encodeFalTaskId({ modelId, requestId }),
    status: normalizeFalStatus(raw.status),
    raw,
  }
}

export async function getFalTask(taskId) {
  const client = getFalClient()

  if (!taskId) {
    throw Object.assign(new Error('taskId is required.'), { status: 400 })
  }

  const task = decodeFalTaskId(taskId)
  const cacheId = getFalCacheId(task)
  if (await hasLocalModel(cacheId, 'glb')) {
    return {
      provider: 'fal',
      modelId: task.modelId,
      taskId,
      status: 'success',
      progress: 100,
      modelUrl: localModelUrl(cacheId, 'glb'),
      rawModelUrl: '',
      fileBytes: await getLocalModelBytes(cacheId, 'glb'),
      error: '',
      raw: { cached: true },
    }
  }

  const statusRaw = await client.queue.status(task.modelId, { requestId: task.requestId, logs: true })
  const status = normalizeFalStatus(statusRaw.status)
  let modelUrl = ''
  let rawModelUrl = ''
  let fileBytes = 0
  let cacheError = ''
  let result = null

  if (status === 'success') {
    result = await client.queue.result(task.modelId, { requestId: task.requestId })
    const modelFile = findFalModelFile(result.data ?? result)
    rawModelUrl = modelFile.url

    if (rawModelUrl) {
      try {
        modelUrl = await cacheRemoteModelAs(cacheId, rawModelUrl, modelFile.ext)
        fileBytes = await getLocalModelBytes(cacheId, modelFile.ext)
      } catch (error) {
        cacheError = error.message || 'Fal model cache failed.'
        modelUrl = `/api/3d/model?url=${encodeURIComponent(rawModelUrl)}`
      }
    } else {
      cacheError = 'Fal response did not include a GLB or GLTF URL.'
    }
  }

  return {
    provider: 'fal',
    modelId: task.modelId,
    taskId,
    status,
    progress: getFalProgress(statusRaw, status),
    modelUrl,
    rawModelUrl,
    fileBytes,
    error: statusRaw.error || cacheError || '',
    raw: result?.data ?? result ?? statusRaw,
  }
}

export function buildFalInput(modelId, imageUrlOrUrls, payload = {}) {
  const model = getFalModelDefinition(modelId)
  const input = { ...model.defaults }
  const imageUrls = Array.isArray(imageUrlOrUrls) ? imageUrlOrUrls.filter(Boolean) : [imageUrlOrUrls].filter(Boolean)
  const primaryImageUrl = imageUrls[0] || ''

  if (model.imageField === 'input_image_urls') {
    input.input_image_urls = imageUrls
    if (imageUrls.length > 1) {
      input.condition_mode = payload.conditionMode || 'concat'
    }
  } else {
    input[model.imageField] = primaryImageUrl
  }

  if (model.supportsPrompt && payload.prompt) input.prompt = payload.prompt
  if (model.supportsSeed && payload.seed !== undefined && Number.isFinite(Number(payload.seed))) {
    input.seed = Number(payload.seed)
  }

  return input
}

export function encodeFalTaskId(task) {
  return `fal-${Buffer.from(JSON.stringify(task)).toString('base64url')}`
}

export function decodeFalTaskId(taskId) {
  const raw = String(taskId || '')
  if (!raw.startsWith('fal-')) {
    return { modelId: normalizeFalModelId(FAL_DEFAULT_MODEL), requestId: raw }
  }

  try {
    const parsed = JSON.parse(Buffer.from(raw.slice(4), 'base64url').toString('utf8'))
    return {
      modelId: normalizeFalModelId(parsed.modelId || FAL_DEFAULT_MODEL),
      requestId: parsed.requestId || parsed.request_id || raw,
    }
  } catch {
    return { modelId: normalizeFalModelId(FAL_DEFAULT_MODEL), requestId: raw }
  }
}

export function normalizeFalStatus(value) {
  const status = String(value || '').toLowerCase()
  if (!status) return 'queued'
  if (['in_queue', 'queued', 'pending'].includes(status)) return 'queued'
  if (['in_progress', 'running', 'processing'].includes(status)) return 'running'
  if (['failed', 'error', 'cancelled', 'canceled'].includes(status)) return 'failed'
  if (isSuccessStatus(status)) return 'success'
  return status
}

export function normalizeFalModelId(value) {
  const modelId = String(value || '').trim().replace(/^\/+|\/+$/g, '')
  if (FAL_MODEL_IDS.has(modelId)) return modelId
  if (LEGACY_FAL_MODEL_ALIASES[modelId]) return LEGACY_FAL_MODEL_ALIASES[modelId]
  return FALLBACK_FAL_MODEL
}

export function findFalModelFile(value) {
  const candidates = []
  collectFalModelFiles(value, candidates, '')
  candidates.sort((a, b) => a.score - b.score)
  const candidate = candidates[0]
  return candidate ? { url: candidate.url, ext: candidate.ext } : { url: '', ext: 'glb' }
}

function getFalClient() {
  requireFalKey()
  if (falClient) return falClient

  falClient = createFalClient({
    credentials: FAL_API_KEY,
    fetch: (url, options = {}) => undiciFetch(url, {
      ...options,
      ...(OUTBOUND_PROXY_AGENT ? { dispatcher: OUTBOUND_PROXY_AGENT } : {}),
    }),
  })
  return falClient
}

function getFalModelDefinition(modelId) {
  const normalized = normalizeFalModelId(modelId)
  return FAL_MODEL_DEFINITIONS.find((model) => model.id === normalized) || FAL_MODEL_DEFINITIONS[0]
}

function getFalCacheId(task) {
  return `fal-${String(task.requestId || '').replace(/^fal-/, '')}`
}

function getFalProgress(raw, status) {
  if (status === 'success') return 100
  if (status === 'failed') return null
  if (status === 'queued') return 0
  if (typeof raw.progress === 'number') return raw.progress
  if (typeof raw.percent === 'number') return raw.percent
  return null
}

function requireFalKey() {
  if (!FAL_API_KEY) {
    const error = new Error('FAL_API_KEY is not configured on the backend.')
    error.status = 500
    throw error
  }
}

function collectFalModelFiles(value, candidates, key) {
  if (!value) return

  if (typeof value === 'string') {
    const ext = inferModelExtension({ url: value })
    if (ext) candidates.push({ url: value, ext, score: scoreFalModelCandidate(key, ext) })
    return
  }

  if (Array.isArray(value)) {
    value.forEach((item) => collectFalModelFiles(item, candidates, key))
    return
  }

  if (typeof value !== 'object') return

  const url = value.url || value.file_url || value.download_url || value.uri || value.href
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
    const ext = inferModelExtension({ url, fileName: value.file_name || value.fileName || value.name, contentType: value.content_type || value.contentType || value.mime_type })
    if (ext) candidates.push({ url, ext, score: scoreFalModelCandidate(key, ext) })
  }

  for (const [childKey, child] of Object.entries(value)) {
    collectFalModelFiles(child, candidates, childKey)
  }
}

function inferModelExtension({ url, fileName, contentType }) {
  const source = `${url || ''} ${fileName || ''}`.toLowerCase()
  if (/\.glb(?:[?#\s]|$)/i.test(source)) return 'glb'
  if (/\.gltf(?:[?#\s]|$)/i.test(source)) return 'gltf'

  const type = String(contentType || '').toLowerCase()
  if (type.includes('model/gltf-binary') || type.includes('application/octet-stream')) return 'glb'
  if (type.includes('model/gltf+json')) return 'gltf'

  return ''
}

function scoreFalModelCandidate(key, ext) {
  const name = String(key || '').toLowerCase()
  const keyScore = name.includes('pbr') ? 0 : name.includes('glb') ? 1 : name.includes('mesh') ? 2 : name.includes('base') ? 3 : 4
  const extScore = ext === 'glb' ? 0 : 1
  return keyScore * 10 + extScore
}
