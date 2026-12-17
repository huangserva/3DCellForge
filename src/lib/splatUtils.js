export const SPLAT_EXTENSIONS = ['splat', 'spz', 'ply', 'ksplat']
export const MESH_EXTENSIONS = ['glb', 'gltf']
export const ALL_LOCAL_3D_EXTENSIONS = [...MESH_EXTENSIONS, ...SPLAT_EXTENSIONS]

export function getExtensionFromPath(value = '') {
  const clean = String(value || '').split('?')[0].split('#')[0].trim().toLowerCase()
  const idx = clean.lastIndexOf('.')
  return idx >= 0 ? clean.slice(idx + 1) : ''
}

export function isSplatUrl(value = '') {
  return SPLAT_EXTENSIONS.includes(getExtensionFromPath(value))
}

export function isSplatFileName(fileName = '') {
  return isSplatUrl(fileName)
}

export function isSupported3dFileName(fileName = '') {
  return ALL_LOCAL_3D_EXTENSIONS.includes(getExtensionFromPath(fileName))
}

export function inferAssetFormat(value = '', explicitFormat = '') {
  if (explicitFormat === '3dgs' || explicitFormat === 'glb') return explicitFormat
  if (isSplatUrl(value)) return '3dgs'
  if (MESH_EXTENSIONS.includes(getExtensionFromPath(value))) return 'glb'
  return 'starter'
}

export function inferSplatFileType(value = '') {
  const ext = getExtensionFromPath(value)
  if (ext === 'spz') return 'spz'
  if (ext === 'ply') return 'ply'
  if (ext === 'ksplat') return 'ksplat'
  return 'splat'
}

export function formatSplatCount(count) {
  const n = Number(count) || 0
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(Math.max(0, Math.round(n)))
}

export function isImmediateGenerationReady(task) {
  if (!task?.modelUrl) return false
  const status = String(task.status || '').toLowerCase()
  return ['success', 'succeeded', 'completed', 'complete', 'done'].includes(status)
}

export function buildCompletedGenerationRecord(existing = {}, { provider, requestedProvider, task, finalStatus, label = '3D' } = {}) {
  const resolved = finalStatus || task || {}
  const modelUrl = resolved.modelUrl || task?.modelUrl || ''
  const assetFormat = inferAssetFormat(modelUrl, resolved.assetFormat || task?.assetFormat || '')
  const splatCount = Number(resolved.splatCount ?? task?.splatCount ?? existing?.splatCount ?? 0) || 0
  const fileBytes = Number(resolved.fileBytes ?? task?.fileBytes ?? existing?.fileBytes ?? 0) || 0
  const is3dgs = assetFormat === '3dgs'

  return {
    ...existing,
    provider,
    requestedProvider,
    assetFormat,
    ...(splatCount > 0 ? { splatCount } : {}),
    status: 'success',
    progress: 100,
    taskId: task?.taskId || resolved.taskId || existing?.taskId || '',
    modelUrl,
    rawModelUrl: resolved.rawModelUrl || task?.rawModelUrl || '',
    fileBytes,
    message: is3dgs ? `${label} 3DGS splat loaded.` : `${label} GLB loaded.`,
  }
}
