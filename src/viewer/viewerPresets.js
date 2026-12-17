export const RENDERER_BACKEND_OPTIONS = [
  { id: 'webgl2', label: 'WebGL2 (Default)' },
  { id: 'webgpu', label: 'WebGPU (Experimental)' },
]

export function isWebGpuSupported() {
  return typeof navigator !== 'undefined' && Boolean(navigator.gpu)
}

export function resolveRendererPlan({
  requestedBackend = 'webgl2',
  requiresWebGl2 = false,
  requiresWebGl2Reason = '',
  webGpuAvailable = isWebGpuSupported(),
} = {}) {
  const normalized = requestedBackend === 'webgpu' ? 'webgpu' : 'webgl2'
  if (normalized === 'webgpu' && requiresWebGl2) {
    return {
      requestedBackend: 'webgpu',
      effectiveBackend: 'webgl2',
      fallback: true,
      reason: requiresWebGl2Reason || 'Spark.js 3DGS requires WebGL2',
    }
  }
  if (normalized === 'webgpu' && !webGpuAvailable) {
    return {
      requestedBackend: 'webgpu',
      effectiveBackend: 'webgl2',
      fallback: true,
      reason: 'WebGPU unavailable in this browser',
    }
  }
  return {
    requestedBackend: normalized,
    effectiveBackend: normalized,
    fallback: false,
    reason: '',
  }
}

export function resolvePostFxActive({
  enabled = true,
  rendererBackend = 'webgl2',
  hasValidContext = true,
  failedKey = '',
  currentResetKey = '',
} = {}) {
  const fallbackActive = Boolean(failedKey) && failedKey === currentResetKey
  return Boolean(enabled) && rendererBackend !== 'webgpu' && Boolean(hasValidContext) && !fallbackActive
}

export const ENVIRONMENT_PRESETS = [
  {
    id: 'studio',
    label: 'Studio Softbox',
    zhLabel: '影棚柔光',
    background: '#fbf5e8',
    envIntensity: 1.08,
    ambientIntensity: 0.22,
    keyLight: { position: [4.2, 5.4, 5.2], intensity: 2.45, color: '#fff7ea' },
    fillLight: { position: [-4.8, 2.2, 3.4], intensity: 0.92, color: '#d4e8ff' },
    rimLight: { position: [-1.4, 3.4, -4.8], intensity: 1.25, color: '#eef7ff' },
  },
  {
    id: 'gallery',
    label: 'Museum Gallery',
    zhLabel: '博物馆展厅',
    background: '#1c1916',
    envIntensity: 1.15,
    ambientIntensity: 0.16,
    keyLight: { position: [2.6, 5.8, 3.8], intensity: 2.85, color: '#ffd8a8' },
    fillLight: { position: [-4.2, 1.4, 2.8], intensity: 0.72, color: '#9ec5e8' },
    rimLight: { position: [0.6, 3.2, -5.2], intensity: 1.45, color: '#ffe6c4' },
  },
  {
    id: 'outdoor',
    label: 'Outdoor Daylight',
    zhLabel: '户外天光',
    background: '#e7f0f5',
    envIntensity: 1.2,
    ambientIntensity: 0.28,
    keyLight: { position: [5.5, 6.8, 4.5], intensity: 2.65, color: '#fffaf0' },
    fillLight: { position: [-5.0, 3.5, 2.5], intensity: 1.1, color: '#b9dcff' },
    rimLight: { position: [0, 2.2, -5.5], intensity: 0.9, color: '#ffffff' },
  },
]

export const ENVIRONMENT_PRESET_IDS = new Set(ENVIRONMENT_PRESETS.map((preset) => preset.id))

export function getEnvironmentPreset(presetId = 'studio') {
  return ENVIRONMENT_PRESETS.find((preset) => preset.id === presetId) || ENVIRONMENT_PRESETS[0]
}

const PRESENTATION_DURATION_BY_PROFILE = {
  artifact: 9000,
  road: 7800,
  aircraft: 7200,
  vessel: 8600,
  specimen: 8200,
  product: 7600,
}

export function evaluatePresentationMotion(motionProfile = 'product', elapsedSeconds = 0) {
  const durationMs = PRESENTATION_DURATION_BY_PROFILE[motionProfile] || 7600
  const durationSeconds = Math.max(1, durationMs / 1000)
  const phase = (elapsedSeconds % durationSeconds) / durationSeconds
  const sweep = 0.5 - Math.cos(phase * Math.PI * 2) * 0.5
  const wave = Math.sin(phase * Math.PI * 2)
  const lift = Math.sin(phase * Math.PI * 4)

  if (motionProfile === 'artifact') {
    return {
      rootPosition: [wave * 0.035, -0.03 + lift * 0.01, 0.02 - sweep * 0.1],
      rootRotation: [-0.06 + lift * 0.012, -0.74 + sweep * 1.48, wave * 0.01],
      rootScale: 1.02 + sweep * 0.05,
      cameraPosition: [1.05 + wave * 0.36, 0.74 + lift * 0.035, 4.78 - sweep * 0.32],
      cameraTarget: [0, 0.08, 0],
    }
  }

  if (motionProfile === 'road') {
    return {
      rootPosition: [wave * 0.08, -0.08 + wave * 0.018, -0.7 + sweep * 1.12],
      rootRotation: [-0.09 + lift * 0.01, -0.34 + sweep * 0.52, wave * 0.012],
      rootScale: 0.9 + sweep * 0.18,
      cameraPosition: [2.45 - sweep * 0.72, 0.62 + wave * 0.05, 4.92 - sweep * 0.42],
      cameraTarget: [0, 0.02, 0.08 + sweep * 0.2],
    }
  }

  if (motionProfile === 'aircraft') {
    const x = -0.82 + sweep * 1.64
    const y = 0.2 + wave * 0.18
    return {
      rootPosition: [x, y, -0.14 + sweep * 0.22],
      rootRotation: [-0.08 + wave * 0.04, -0.82 + sweep * 1.42, -wave * 0.32],
      rootScale: 0.92 + sweep * 0.1,
      cameraPosition: [2.65 - sweep * 1.08, 1.46 + lift * 0.06, 5.04 - sweep * 0.34],
      cameraTarget: [x * 0.32, 0.08 + y * 0.22, -0.08],
    }
  }

  if (motionProfile === 'vessel') {
    return {
      rootPosition: [-0.62 + sweep * 1.24, -0.05 + wave * 0.008, 0.02],
      rootRotation: [-0.035, -0.2 + sweep * 0.4, wave * 0.006],
      rootScale: 1,
      cameraPosition: [4.45 - sweep * 1.42, 1.04 + lift * 0.025, 5.28],
      cameraTarget: [0.05, 0.04, 0],
    }
  }

  if (motionProfile === 'specimen') {
    return {
      rootPosition: [wave * 0.05, lift * 0.018, 0.06 - sweep * 0.12],
      rootRotation: [-0.12 + lift * 0.035, -0.54 + sweep * 1.08, wave * 0.025],
      rootScale: 1,
      cameraPosition: [wave * 0.42, 0.32 + lift * 0.035, 5.55 - sweep * 0.58],
      cameraTarget: [0, 0.08, 0],
    }
  }

  return {
    rootPosition: [wave * 0.04, lift * 0.02, 0.08 - sweep * 0.18],
    rootRotation: [-0.08 + lift * 0.02, -0.48 + sweep * 0.96, wave * 0.018],
    rootScale: 1,
    cameraPosition: [0.82 + wave * 0.58, 0.56 + lift * 0.04, 5.2 - sweep * 0.44],
    cameraTarget: [0, 0.06, 0],
  }
}
