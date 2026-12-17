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
