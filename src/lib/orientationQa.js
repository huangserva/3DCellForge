import * as THREE from 'three'

export const DEFAULT_ORIENTATION = { yawDeg: 0, pitchDeg: 0, rollDeg: 0 }

export function isStaleQaResponse({
  mounted = true,
  aborted = false,
  activeRequestId = 0,
  requestId = 0,
  activeAssetKey = '',
  requestAssetKey = '',
} = {}) {
  return !mounted || aborted || activeRequestId !== requestId || activeAssetKey !== requestAssetKey
}

export function normalizeOrientation(value = {}) {
  const wrap = (deg) => {
    const n = Number(deg)
    if (!Number.isFinite(n)) return 0
    const mod = ((Math.round(n) % 360) + 360) % 360
    return mod > 180 ? mod - 360 : mod
  }
  return {
    yawDeg: wrap(value?.yawDeg),
    pitchDeg: wrap(value?.pitchDeg),
    rollDeg: wrap(value?.rollDeg),
  }
}

export function orientationToRadians(orientation = DEFAULT_ORIENTATION) {
  const norm = normalizeOrientation(orientation)
  const d2r = Math.PI / 180
  return [norm.pitchDeg * d2r, norm.yawDeg * d2r, norm.rollDeg * d2r]
}

/**
 * Pure offline 0-cost geometric orientation analyzer.
 * Evaluates bounding-box inertia axes and footprint stability across 6 cardinal resting directions
 * to recommend an upright, front-facing quarter-turn correction.
 */
export function computeGeometricAutoOrientation(points = []) {
  const validPoints = Array.isArray(points)
    ? points.filter((pt) => Array.isArray(pt) && pt.length >= 3 && Number.isFinite(pt[0]) && Number.isFinite(pt[1]) && Number.isFinite(pt[2]))
    : []

  if (validPoints.length < 4) {
    return {
      recommended: { yawDeg: 0, pitchDeg: 0, rollDeg: 0 },
      metrics: {
        sampleCount: validPoints.length,
        extents: [0, 0, 0],
        stabilityScore: 0,
        symmetryScore: 0,
        flatnessAxis: 'y',
        needsCorrection: false,
      },
      summary: 'Insufficient vertices for geometric analysis.',
    }
  }

  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity

  let sumX = 0
  let sumY = 0
  let sumZ = 0

  for (const pt of validPoints) {
    const x = pt[0]
    const y = pt[1]
    const z = pt[2]
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z
    sumX += x
    sumY += y
    sumZ += z
  }

  const n = validPoints.length
  const meanX = sumX / n
  const meanY = sumY / n
  const dx = Math.max(1e-5, maxX - minX)
  const dy = Math.max(1e-5, maxY - minY)
  const dz = Math.max(1e-5, maxZ - minZ)
  void sumZ

  // Evaluate footprint support (percentage of vertices within bottom 10% slice along each axis)
  const bottomSliceCount = (axisIdx, minVal, span) => {
    const threshold = minVal + span * 0.12
    let count = 0
    for (const pt of validPoints) {
      if (pt[axisIdx] <= threshold) count += 1
    }
    return count / n
  }

  const topSliceCount = (axisIdx, maxVal, span) => {
    const threshold = maxVal - span * 0.12
    let count = 0
    for (const pt of validPoints) {
      if (pt[axisIdx] >= threshold) count += 1
    }
    return count / n
  }

  // Footprint area proxy per resting axis (area of perpendicular plane)
  const areaXY = dx * dy // if resting on Z
  const areaXZ = dx * dz // if resting on Y
  const areaYZ = dy * dz // if resting on X

  const supportYBottom = bottomSliceCount(1, minY, dy)
  const supportYTop = topSliceCount(1, maxY, dy)
  const supportZBottom = bottomSliceCount(2, minZ, dz)
  const supportXBottom = bottomSliceCount(0, minX, dx)

  // Center of gravity normalized height along Y (0 = bottom, 1 = top)
  const cogY = (meanY - minY) / dy

  // Detect clearly tipped / flat-on-side models (e.g. a thin plate standing vertically along X or Z)
  let pitchDeg = 0
  let rollDeg = 0
  let yawDeg = 0
  let flatnessAxis = 'y'
  const reasons = []

  // If the object is dramatically thinner along Z than X & Y (like a slab facing camera), keep upright;
  // if dramatically thinner along X and standing sideways (dy > dx * 2.2 && dz > dx * 1.8), rotate yaw +90° to face front
  if (dz > dx * 1.65 && dy >= dx * 1.2) {
    yawDeg = 90
    flatnessAxis = 'x'
    reasons.push('Rotated +90° yaw so the primary broadside faces the camera (+Z).')
  } else if (dx > dy * 2.1 && dz > dy * 2.1) {
    flatnessAxis = 'y'
    if (supportYTop > supportYBottom * 1.65 && cogY > 0.58) {
      pitchDeg = 180
      reasons.push('Flipped 180° pitch because top surface has a wider stable base.')
    }
  } else if (dy > dz * 2.2 && dx > dz * 2.2 && supportZBottom > supportYBottom * 1.5 && areaXY > areaXZ * 1.8) {
    // Tall thin specimen standing vertically on edge: optional slight tilt recommendation or keep upright if balanced
    flatnessAxis = 'z'
    reasons.push('Detected broad front-facing silhouette along Z; kept upright.')
  } else if (supportXBottom > supportYBottom * 2.0 && areaYZ > areaXZ * 1.7) {
    rollDeg = 90
    flatnessAxis = 'x'
    reasons.push('Tilted +90° roll to rest on the widest stable footprint.')
  }

  // Bilateral X-axis symmetry heuristic
  let symDiff = 0
  for (let i = 0; i < n; i += 1) {
    symDiff += Math.abs((validPoints[i][0] - meanX) / dx)
  }
  const avgDisp = symDiff / n
  const symmetryScore = Math.max(40, Math.min(99, Math.round((1 - Math.abs(meanX - (minX + maxX) * 0.5) / dx) * 100 - Math.max(0, avgDisp - 0.32) * 30)))
  const stabilityScore = Math.max(35, Math.min(99, Math.round(50 + Math.min(0.45, supportYBottom) * 100 - Math.max(0, cogY - 0.55) * 40)))
  const needsCorrection = yawDeg !== 0 || pitchDeg !== 0 || rollDeg !== 0

  return {
    recommended: { yawDeg, pitchDeg, rollDeg },
    metrics: {
      sampleCount: n,
      extents: [Number(dx.toFixed(3)), Number(dy.toFixed(3)), Number(dz.toFixed(3))],
      stabilityScore,
      symmetryScore,
      cogHeightRatio: Number(cogY.toFixed(3)),
      flatnessAxis,
      needsCorrection,
    },
    summary: reasons.length > 0
      ? reasons.join(' ')
      : 'Model bounding box and resting footprint are already well-aligned.',
  }
}

export function sampleObjectVertices(rootObject, maxSamples = 4000) {
  if (!rootObject || typeof rootObject.traverse !== 'function') return []
  rootObject.updateMatrixWorld(true)

  const rawPoints = []
  const temp = new THREE.Vector3()
  const meshes = []
  let totalVertices = 0

  rootObject.traverse((node) => {
    if (!node.isMesh || !node.geometry?.attributes?.position) return
    meshes.push(node)
    totalVertices += node.geometry.attributes.position.count
  })

  if (totalVertices === 0) return []
  const stride = Math.max(1, Math.floor(totalVertices / maxSamples))

  for (const mesh of meshes) {
    const pos = mesh.geometry.attributes.position
    for (let i = 0; i < pos.count; i += stride) {
      temp.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld)
      if (Number.isFinite(temp.x) && Number.isFinite(temp.y) && Number.isFinite(temp.z)) {
        rawPoints.push([temp.x, temp.y, temp.z])
      }
    }
  }

  return rawPoints
}

export const FOUR_VIEW_CAMERAS = [
  { id: 'front', label: 'FRONT (+Z)', zhLabel: '正面 (+Z)', pos: [0, 0.12, 5.75] },
  { id: 'right', label: 'RIGHT (+X)', zhLabel: '右侧 (+X)', pos: [5.75, 0.12, 0] },
  { id: 'back', label: 'BACK (-Z)', zhLabel: '背面 (-Z)', pos: [0, 0.12, -5.75] },
  { id: 'left', label: 'LEFT (-X)', zhLabel: '左侧 (-X)', pos: [-5.75, 0.12, 0] },
]

/**
 * Renders 4 canonical orthogonal-style views (FRONT / RIGHT / BACK / LEFT) from the active
 * Three.js WebGLRenderer without creating any extra WebGL contexts, then composites a crisp 2x2 QA grid PNG.
 */
export function captureFourViewComposite({ gl, scene, camera, language = 'en', cellSize = 440 }) {
  if (!gl || !scene || !camera) {
    throw new Error('Active 3D renderer is not ready for 4-view capture.')
  }

  const savedPosition = camera.position.clone()
  const savedQuaternion = camera.quaternion.clone()
  const savedFov = camera.fov
  const savedAspect = camera.aspect
  const savedToneMapping = gl.toneMapping
  const savedExposure = gl.toneMappingExposure

  const gridCanvas = document.createElement('canvas')
  gridCanvas.width = cellSize * 2
  gridCanvas.height = cellSize * 2
  const ctx = gridCanvas.getContext('2d')
  ctx.fillStyle = '#f5efdf'
  ctx.fillRect(0, 0, gridCanvas.width, gridCanvas.height)

  const views = []

  try {
    // Ensure native ACES tone mapping during direct gl.render calls (bypasses EffectComposer cleanly)
    gl.toneMapping = THREE.ACESFilmicToneMapping
    gl.toneMappingExposure = 1.06

    const sourceCanvas = gl.domElement
    const srcW = sourceCanvas.width || 1
    const srcH = sourceCanvas.height || 1
    const cropSize = Math.min(srcW, srcH)
    const cropX = Math.floor((srcW - cropSize) * 0.5)
    const cropY = Math.floor((srcH - cropSize) * 0.5)

    FOUR_VIEW_CAMERAS.forEach((view, index) => {
      camera.position.set(view.pos[0], view.pos[1], view.pos[2])
      camera.lookAt(0, 0, 0)
      camera.updateMatrixWorld(true)

      gl.render(scene, camera)

      const col = index % 2
      const row = Math.floor(index / 2)
      const destX = col * cellSize
      const destY = row * cellSize

      ctx.drawImage(sourceCanvas, cropX, cropY, cropSize, cropSize, destX, destY, cellSize, cellSize)

      // Subtle quadrant border & label pill
      ctx.strokeStyle = 'rgba(30, 41, 59, 0.16)'
      ctx.lineWidth = 2
      ctx.strokeRect(destX + 1, destY + 1, cellSize - 2, cellSize - 2)

      const labelText = language === 'zh' ? view.zhLabel : view.label
      ctx.fillStyle = 'rgba(18, 24, 33, 0.78)'
      ctx.beginPath()
      ctx.roundRect(destX + 12, destY + 12, 118, 26, 6)
      ctx.fill()
      ctx.fillStyle = '#ffffff'
      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, sans-serif'
      ctx.fillText(labelText, destX + 22, destY + 29)

      views.push({ id: view.id, label: labelText })
    })
  } finally {
    camera.position.copy(savedPosition)
    camera.quaternion.copy(savedQuaternion)
    camera.fov = savedFov
    camera.aspect = savedAspect
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld(true)
    gl.toneMapping = savedToneMapping
    gl.toneMappingExposure = savedExposure
    gl.render(scene, camera)
  }

  return {
    dataUrl: gridCanvas.toDataURL('image/png'),
    width: gridCanvas.width,
    height: gridCanvas.height,
    views,
  }
}
