let cachedWebGLSupport = null

export function canUseWebGL() {
  if (cachedWebGLSupport !== null) return cachedWebGLSupport

  try {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl')
    cachedWebGLSupport = Boolean(gl)
    gl?.getExtension('WEBGL_lose_context')?.loseContext()
    return cachedWebGLSupport
  } catch {
    cachedWebGLSupport = false
    return false
  }
}
