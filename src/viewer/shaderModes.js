import * as THREE from 'three'

export const SHADER_MODE_OPTIONS = [
  { id: 'pbr', label: 'PBR', zhLabel: 'PBR 标准', description: 'Standard physically based studio materials.' },
  { id: 'clay', label: 'Clay', zhLabel: '泥塑白模', description: 'Studio clay Matcap for pure silhouette & surface defect review.' },
  { id: 'fresnel', label: 'Fresnel', zhLabel: '菲涅耳轮廓', description: 'View-dependent rim Fresnel shader highlighting surface contours.' },
  { id: 'triplanar', label: 'Triplanar', zhLabel: '三平面细节', description: 'Procedural world-space triplanar micro-relief & normal contrast.' },
  { id: 'wireOverlay', label: 'Wire+Solid', zhLabel: '实体+线框', description: 'Solid studio shading overlaid with topology wireframe lines.' },
  { id: 'scan', label: 'Scan', zhLabel: '扫描体检', description: 'Animated diagnostic scanline & elevation grid inspection shader.' },
]

export const SHADER_MODE_IDS = new Set(SHADER_MODE_OPTIONS.map((item) => item.id))
export const GLSL_SHADER_MODES = new Set(['fresnel', 'triplanar', 'scan'])

export function normalizeShaderMode(mode) {
  return SHADER_MODE_IDS.has(mode) ? mode : 'pbr'
}

/**
 * Three.js WebGPURenderer (0.184) does not support raw GLSL ShaderMaterial.
 * Returns true for shader modes that require automatic WebGL2 fallback (M4).
 */
export function requiresWebGl2ForShaderMode(mode) {
  return GLSL_SHADER_MODES.has(normalizeShaderMode(mode))
}

/**
 * Generates a pure procedural studio clay Matcap texture on an offscreen 2D canvas (0 external PNG assets).
 */
export function createProceduralClayMatcapTexture(size = 256) {
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  const half = size * 0.5
  const img = ctx.createImageData(size, size)
  const data = img.data

  const keyDir = new THREE.Vector3(0.45, 0.62, 0.64).normalize()
  const rimDir = new THREE.Vector3(-0.62, 0.35, 0.7).normalize()
  const n = new THREE.Vector3()

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const nx = (x + 0.5 - half) / half
      const ny = -(y + 0.5 - half) / half
      const r2 = nx * nx + ny * ny
      const nz = r2 <= 1 ? Math.sqrt(Math.max(0, 1 - r2)) : 0
      n.set(nx, ny, nz).normalize()

      const diff = Math.max(0, n.dot(keyDir))
      const rim = Math.pow(1 - Math.max(0, nz), 2.4) * Math.max(0, n.dot(rimDir) * 0.5 + 0.5)
      const spec = Math.pow(Math.max(0, n.dot(new THREE.Vector3(0.32, 0.48, 0.82).normalize())), 18) * 0.24
      const hemi = 0.26 + 0.2 * (ny * 0.5 + 0.5)

      const shade = Math.min(1.0, hemi + diff * 0.66 + rim * 0.22 + spec)
      // Warm sculptor's clay palette
      const idx = (y * size + x) * 4
      data[idx + 0] = Math.round(Math.min(255, shade * 238 + 8))
      data[idx + 1] = Math.round(Math.min(255, shade * 224 + 6))
      data[idx + 2] = Math.round(Math.min(255, shade * 208 + 5))
      data[idx + 3] = 255
    }
  }

  ctx.putImageData(img, 0, 0)
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.needsUpdate = true
  return texture
}

const FRESNEL_VERT = /* glsl */ `
  #include <common>
  #include <skinning_pars_vertex>
  varying vec3 vNormalView;
  varying vec3 vViewPos;
  varying vec3 vWorldPos;
  #include <clipping_planes_pars_vertex>
  void main() {
    #include <beginnormal_vertex>
    #include <skinbase_vertex>
    #include <skinnormal_vertex>
    #include <defaultnormal_vertex>
    #include <begin_vertex>
    #include <skinning_vertex>
    vec4 mvPosition = modelViewMatrix * vec4(transformed, 1.0);
    vViewPos = -mvPosition.xyz;
    vNormalView = normalize(normalMatrix * objectNormal);
    vWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
    gl_Position = projectionMatrix * mvPosition;
    #include <clipping_planes_vertex>
  }
`

const FRESNEL_FRAG = /* glsl */ `
  uniform vec3 uBaseColor;
  uniform vec3 uRimColor;
  uniform float uRimPower;
  varying vec3 vNormalView;
  varying vec3 vViewPos;
  #include <clipping_planes_pars_fragment>
  void main() {
    #include <clipping_planes_fragment>
    vec3 N = normalize(vNormalView);
    if (!gl_FrontFacing) N = -N;
    vec3 V = normalize(vViewPos);
    float ndv = clamp(dot(N, V), 0.0, 1.0);
    float fresnel = pow(1.0 - ndv, uRimPower);
    vec3 L = normalize(vec3(0.45, 0.72, 0.55));
    float lambert = clamp(dot(N, L), 0.0, 1.0) * 0.72 + 0.28;
    vec3 col = mix(uBaseColor * lambert, uRimColor, clamp(fresnel * 1.35, 0.0, 1.0));
    gl_FragColor = vec4(col, 1.0);
  }
`

const TRIPLANAR_FRAG = /* glsl */ `
  uniform vec3 uTintColor;
  uniform float uScale;
  varying vec3 vNormalView;
  varying vec3 vViewPos;
  varying vec3 vWorldPos;
  #include <clipping_planes_pars_fragment>

  float gridPattern(vec2 p) {
    vec2 g = abs(fract(p - 0.5) - 0.5) / fwidth(p);
    float line = min(g.x, g.y);
    return 1.0 - min(line, 1.0);
  }

  float triNoise(vec2 p) {
    return sin(p.x * 11.0) * cos(p.y * 11.0) * 0.5 + 0.5;
  }

  void main() {
    #include <clipping_planes_fragment>
    vec3 N = normalize(vNormalView);
    if (!gl_FrontFacing) N = -N;
    vec3 wN = abs(N);
    vec3 blend = pow(wN, vec3(4.0));
    blend /= max(blend.x + blend.y + blend.z, 1e-4);

    vec3 wp = vWorldPos * uScale;
    float gx = gridPattern(wp.yz * 2.4) * 0.28 + triNoise(wp.yz * 1.8) * 0.14;
    float gy = gridPattern(wp.xz * 2.4) * 0.28 + triNoise(wp.xz * 1.8) * 0.14;
    float gz = gridPattern(wp.xy * 2.4) * 0.28 + triNoise(wp.xy * 1.8) * 0.14;
    float detail = gx * blend.x + gy * blend.y + gz * blend.z;

    vec3 L = normalize(vec3(0.5, 0.75, 0.45));
    float diff = clamp(dot(N, L), 0.0, 1.0) * 0.7 + 0.3;
    vec3 V = normalize(vViewPos);
    float rim = pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 3.0) * 0.28;
    vec3 base = uTintColor * diff + vec3(0.08, 0.24, 0.34) * detail + vec3(0.45, 0.82, 0.98) * rim;
    gl_FragColor = vec4(base, 1.0);
  }
`

const SCAN_FRAG = /* glsl */ `
  uniform float uTime;
  uniform vec3 uScanColor;
  varying vec3 vNormalView;
  varying vec3 vViewPos;
  varying vec3 vWorldPos;
  #include <clipping_planes_pars_fragment>
  void main() {
    #include <clipping_planes_fragment>
    vec3 N = normalize(vNormalView);
    if (!gl_FrontFacing) N = -N;
    vec3 V = normalize(vViewPos);
    float ndv = clamp(dot(N, V), 0.0, 1.0);
    float rim = pow(1.0 - ndv, 2.2);

    float sweepY = sin(uTime * 1.65) * 1.45;
    float band = exp(-abs(vWorldPos.y - sweepY) * 9.5);
    float contours = smoothstep(0.86, 0.96, abs(sin(vWorldPos.y * 18.0)));

    vec3 darkBody = vec3(0.08, 0.14, 0.21) * (0.45 + 0.55 * ndv);
    vec3 col = darkBody + uScanColor * (rim * 0.85 + band * 1.15 + contours * 0.32);
    gl_FragColor = vec4(col, 0.96);
  }
`

/**
 * Builds a procedural diagnostic material for the requested shader mode, returning `{ material, disposables }`.
 */
export function createShaderModeMaterial(shaderMode = 'pbr', { clayMatcapTexture = null, clippingPlane = null } = {}) {
  const mode = normalizeShaderMode(shaderMode)
  if (mode === 'pbr') return null

  const clippingPlanes = clippingPlane ? [clippingPlane] : []

  if (mode === 'clay') {
    const material = clayMatcapTexture
      ? new THREE.MeshMatcapMaterial({
          matcap: clayMatcapTexture,
          side: THREE.DoubleSide,
          clippingPlanes,
          clipShadows: Boolean(clippingPlane),
        })
      : new THREE.MeshStandardMaterial({
          color: '#dcd2c2',
          roughness: 0.72,
          metalness: 0.02,
          side: THREE.DoubleSide,
          clippingPlanes,
          clipShadows: Boolean(clippingPlane),
        })
    return material
  }

  if (mode === 'fresnel') {
    return new THREE.ShaderMaterial({
      vertexShader: FRESNEL_VERT,
      fragmentShader: FRESNEL_FRAG,
      uniforms: {
        uBaseColor: { value: new THREE.Color('#1f3b4d') },
        uRimColor: { value: new THREE.Color('#38e8ff') },
        uRimPower: { value: 2.35 },
      },
      side: THREE.DoubleSide,
      clipping: true,
      clippingPlanes,
    })
  }

  if (mode === 'triplanar') {
    return new THREE.ShaderMaterial({
      vertexShader: FRESNEL_VERT,
      fragmentShader: TRIPLANAR_FRAG,
      uniforms: {
        uTintColor: { value: new THREE.Color('#cfdbe0') },
        uScale: { value: 2.8 },
      },
      side: THREE.DoubleSide,
      clipping: true,
      clippingPlanes,
    })
  }

  if (mode === 'scan') {
    return new THREE.ShaderMaterial({
      vertexShader: FRESNEL_VERT,
      fragmentShader: SCAN_FRAG,
      uniforms: {
        uTime: { value: 0 },
        uScanColor: { value: new THREE.Color('#22d3ee') },
      },
      transparent: true,
      side: THREE.DoubleSide,
      clipping: true,
      clippingPlanes,
    })
  }

  if (mode === 'wireOverlay') {
    return new THREE.MeshStandardMaterial({
      color: '#dfe8ec',
      roughness: 0.56,
      metalness: 0.05,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
      side: THREE.DoubleSide,
      clippingPlanes,
      clipShadows: Boolean(clippingPlane),
    })
  }

  return null
}

export function createWireOverlayMaterial(clippingPlane = null) {
  return new THREE.MeshBasicMaterial({
    color: '#0284c7',
    wireframe: true,
    transparent: true,
    opacity: 0.34,
    depthWrite: false,
    clippingPlanes: clippingPlane ? [clippingPlane] : [],
  })
}

export function advanceScanShaderTime(rootObject, elapsedTime) {
  if (!rootObject || typeof rootObject.traverse !== 'function') return
  rootObject.traverse((node) => {
    if (!node.isMesh || !node.material) return
    const mats = Array.isArray(node.material) ? node.material : [node.material]
    mats.forEach((mat) => {
      if (mat?.uniforms?.uTime) {
        mat.uniforms.uTime.value = elapsedTime
      }
    })
  })
}
