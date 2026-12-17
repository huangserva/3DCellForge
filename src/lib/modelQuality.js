import { apiUrl, getProviderLabel } from '../services/modelApi.js'
import { isSplatUrl } from './splatUtils.js'

const MODEL_BYTES_CACHE = new Map()
const MODEL_METRICS_CACHE = new Map()

export function registerModelFileBytes(modelUrl, fileBytes) {
  if (!modelUrl || !Number.isFinite(Number(fileBytes)) || Number(fileBytes) <= 0) return
  MODEL_BYTES_CACHE.set(modelUrl, Number(fileBytes))
  MODEL_BYTES_CACHE.set(apiUrl(modelUrl), Number(fileBytes))
}

export function getKnownModelFileBytes(modelUrl) {
  if (!modelUrl) return 0
  const cached = MODEL_BYTES_CACHE.get(modelUrl) || MODEL_BYTES_CACHE.get(apiUrl(modelUrl))
  if (Number.isFinite(cached) && cached > 0) return cached

  if (typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
    const resolved = apiUrl(modelUrl)
    const entries = performance.getEntriesByType('resource') || []
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]
      if (!entry?.name) continue
      if (entry.name === resolved || entry.name.endsWith(modelUrl) || entry.name.endsWith(resolved)) {
        const size = entry.decodedBodySize || entry.encodedBodySize || entry.transferSize || 0
        if (size > 0) {
          registerModelFileBytes(modelUrl, size)
          return size
        }
      }
    }
  }

  return 0
}

export function cacheModelSceneMetrics(modelUrl, metrics) {
  if (!modelUrl || !metrics) return metrics
  MODEL_METRICS_CACHE.set(modelUrl, metrics)
  MODEL_METRICS_CACHE.set(apiUrl(modelUrl), metrics)
  if (metrics.fileBytes > 0) registerModelFileBytes(modelUrl, metrics.fileBytes)
  return metrics
}

export function getCachedModelSceneMetrics(modelUrl) {
  if (!modelUrl) return null
  return MODEL_METRICS_CACHE.get(modelUrl) || MODEL_METRICS_CACHE.get(apiUrl(modelUrl)) || null
}

export function extractSceneMetrics(scene, fileBytes = 0) {
  if (!scene || typeof scene.traverse !== 'function') {
    return {
      fileBytes: Number(fileBytes) || 0,
      nodeCount: 0,
      meshCount: 0,
      materialCount: 0,
      textureCount: 0,
      triangleCount: 0,
      inspectedAt: new Date().toISOString(),
    }
  }

  let nodeCount = 0
  let meshCount = 0
  let triangleCount = 0
  const materials = new Set()
  const textures = new Set()
  const textureSlots = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'alphaMap', 'bumpMap', 'displacementMap']

  scene.traverse((node) => {
    nodeCount += 1
    if (!node.isMesh) return

    meshCount += 1
    const geometry = node.geometry
    const positionCount = geometry?.attributes?.position?.count || 0
    triangleCount += geometry?.index?.count ? Math.floor(geometry.index.count / 3) : Math.floor(positionCount / 3)

    const nodeMaterials = Array.isArray(node.material) ? node.material : [node.material].filter(Boolean)
    nodeMaterials.forEach((material) => {
      materials.add(material)
      textureSlots.forEach((slot) => {
        if (material?.[slot]) textures.add(material[slot])
      })
    })
  })

  return {
    fileBytes: Number(fileBytes) || 0,
    nodeCount,
    meshCount,
    materialCount: materials.size,
    textureCount: textures.size,
    triangleCount,
    inspectedAt: new Date().toISOString(),
  }
}

export function getModelQuality(cell, metrics, generationHistory = []) {
  const generation = cell.custom ? cell.generation || {} : {}
  const status = String(generation.status || (cell.custom ? 'pending' : 'built-in')).toLowerCase()
  const hasModelUrl = Boolean(generation.modelUrl)
  const is3dgs = generation.assetFormat === '3dgs' || metrics?.assetFormat === '3dgs' || isSplatUrl(generation.modelUrl)
  const hasGlb = hasModelUrl && !is3dgs
  const provider = generation.provider || (cell.custom ? 'unknown' : 'built-in')
  const history = generationHistory.find((entry) => entry.cellId === cell.id && ['success', 'failed'].includes(String(entry.status).toLowerCase()))
  const durationMs = history?.durationMs
  const failed = status === 'failed'
  const loadingMetrics = hasModelUrl && !metrics
  const metricError = metrics?.error || ''
  const fileBytes = metrics?.fileBytes || generation.fileBytes || getKnownModelFileBytes(generation.modelUrl) || 0
  const splatCount = metrics?.splatCount || generation.splatCount || 0
  const effectiveMetrics = metrics ? { ...metrics, fileBytes, splatCount } : (is3dgs ? { fileBytes, splatCount, assetFormat: '3dgs' } : null)
  const score = calculateScore({ cell, generation, metrics: effectiveMetrics, durationMs, failed, hasGlb, is3dgs })

  return {
    score,
    verdict: getVerdict(score, { cell, failed, hasGlb: hasModelUrl, is3dgs, metricError }),
    providerLabel: provider === 'built-in' ? 'Built-in' : getProviderLabel(provider),
    status,
    hasGlb,
    is3dgs,
    assetFormat: is3dgs ? '3dgs' : hasGlb ? 'glb' : 'starter',
    splatCount,
    durationMs,
    loadingMetrics,
    metricError,
    fileBytes,
    nodeCount: metrics?.nodeCount || 0,
    meshCount: metrics?.meshCount || 0,
    materialCount: metrics?.materialCount || 0,
    textureCount: metrics?.textureCount || 0,
    triangleCount: metrics?.triangleCount || 0,
  }
}

function calculateScore({ cell, generation, metrics, durationMs, failed, hasGlb, is3dgs }) {
  if (failed) return 12
  if (generation?.status && !['success', 'local'].includes(String(generation.status).toLowerCase()) && !hasGlb && !is3dgs) return 38

  let score = cell.custom ? 28 : 68
  if (is3dgs) {
    score += 38
    if ((metrics?.splatCount || 0) >= 50000) score += 22
    else if ((metrics?.splatCount || 0) >= 5000) score += 18
    else if ((metrics?.splatCount || 0) > 0) score += 12
    if ((metrics?.fileBytes || 0) >= 100_000) score += 4
    return Math.max(0, Math.min(98, Math.round(score)))
  }

  if (hasGlb) score += 28
  else if (generation?.provider === 'cinematic') score += 12

  if (metrics?.triangleCount >= 50000) score += 16
  else if (metrics?.triangleCount >= 10000) score += 13
  else if (metrics?.triangleCount >= 2000) score += 9
  else if (metrics?.triangleCount > 0) score += 5

  if (metrics?.textureCount >= 4) score += 12
  else if (metrics?.textureCount > 0) score += 8
  else if (hasGlb) score += 2

  if (metrics?.meshCount >= 8) score += 7
  else if (metrics?.meshCount >= 2) score += 4

  if (metrics?.fileBytes >= 2_000_000) score += 5
  else if (metrics?.fileBytes >= 500_000) score += 4
  if (Number.isFinite(durationMs) && durationMs > 0 && durationMs < 180_000) score += 4

  return Math.max(0, Math.min(98, Math.round(score)))
}

function getVerdict(score, { cell, failed, hasGlb, metricError }) {
  if (failed) return 'Failed'
  if (metricError) return 'GLB loaded, metrics limited'
  if (cell.custom && !hasGlb && cell.generation?.provider === 'cinematic') return 'Preview only'
  if (cell.custom && !hasGlb) return 'Waiting for GLB'
  if (score >= 86) return 'Demo-ready'
  if (score >= 72) return 'Solid'
  if (score >= 55) return 'Usable'
  return 'Needs better source'
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return 'n/a'
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(bytes >= 10_000_000 ? 0 : 1)} MB`
  if (bytes >= 1000) return `${Math.round(bytes / 1000)} KB`
  return `${Math.round(bytes)} B`
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'n/a'
  if (ms >= 60_000) return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
  return `${Math.max(1, Math.round(ms / 1000))}s`
}

export function formatNumber(value) {
  if (!Number.isFinite(value) || value <= 0) return '0'
  return new Intl.NumberFormat(undefined, { notation: value >= 100000 ? 'compact' : 'standard' }).format(value)
}
