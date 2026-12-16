import * as THREE from 'three'

const SPATIAL_ZONE_SPECS = [
  { id: 'part-top-crest', name: 'Upper Crest / Crown', zhName: '顶部冠层组件', color: '#4f86c6', dir: [0, 1, 0.18] },
  { id: 'part-bottom-base', name: 'Lower Base Shell', zhName: '底部基座组件', color: '#c97b5d', dir: [0, -1, 0.12] },
  { id: 'part-left-wing', name: 'Left Lateral Wall', zhName: '左侧外壳组件', color: '#6ba368', dir: [-1, 0.08, 0.2] },
  { id: 'part-right-wing', name: 'Right Lateral Wall', zhName: '右侧外壳组件', color: '#9c6ade', dir: [1, 0.08, 0.2] },
  { id: 'part-front-core', name: 'Front Core Assembly', zhName: '前部核心组件', color: '#d99b38', dir: [0, 0.1, 1] },
  { id: 'part-rear-shell', name: 'Rear Backing Shell', zhName: '背部支撑组件', color: '#5b9aa9', dir: [0, -0.05, -1] },
]

export const PART_PALETTE = SPATIAL_ZONE_SPECS.map((item) => item.color)
export const EXPLODE_MAX_DISTANCE = 0.5

export function createClippingPlane(clippingConfig) {
  if (!clippingConfig?.enabled) return null
  const axis = ['x', 'y', 'z'].includes(clippingConfig.axis) ? clippingConfig.axis : 'y'
  const position = Math.max(-1.2, Math.min(1.2, Number(clippingConfig.position) || 0))
  const invert = Boolean(clippingConfig.invert)
  const sign = invert ? 1 : -1

  // World-space cut offset scaled to normalized model half-extent (~1.75)
  const worldOffset = position * 1.75
  const normal = new THREE.Vector3(
    axis === 'x' ? sign : 0,
    axis === 'y' ? sign : 0,
    axis === 'z' ? sign : 0,
  )
  // Plane equation: normal . p + constant = 0 => for cut at coordinate = worldOffset:
  // if normal = -axis, constant = +worldOffset keeps points where coord <= worldOffset
  const constant = invert ? -worldOffset : worldOffset
  return new THREE.Plane(normal, constant)
}

/**
 * Splits a single unified mesh into spatial cluster sub-meshes so any single-mesh GLB
 * can immediately preview exploded assembly and part highlighting offline without paid API calls.
 */
export function buildSpatialSplitParts(mesh, modelBox) {
  const geometry = mesh?.geometry
  if (!geometry?.attributes?.position) return null

  const posAttr = geometry.attributes.position
  const normAttr = geometry.attributes.normal
  const uvAttr = geometry.attributes.uv
  const indexAttr = geometry.index
  const triCount = indexAttr ? Math.floor(indexAttr.count / 3) : Math.floor(posAttr.count / 3)
  if (triCount < 12) return null

  const localBox = new THREE.Box3().setFromBufferAttribute(posAttr)
  const localCenter = localBox.getCenter(new THREE.Vector3())
  const localSize = localBox.getSize(new THREE.Vector3())
  const halfX = Math.max(1e-4, localSize.x * 0.5)
  const halfY = Math.max(1e-4, localSize.y * 0.5)
  const halfZ = Math.max(1e-4, localSize.z * 0.5)

  // Bucket each triangle into one of 6 directional spatial zones based on dominant normalized axis
  const buckets = Array.from({ length: 6 }, () => ({
    positions: [],
    normals: normAttr ? [] : null,
    uvs: uvAttr ? [] : null,
    triCount: 0,
  }))

  for (let tri = 0; tri < triCount; tri += 1) {
    const i0 = indexAttr ? indexAttr.getX(tri * 3) : tri * 3
    const i1 = indexAttr ? indexAttr.getX(tri * 3 + 1) : tri * 3 + 1
    const i2 = indexAttr ? indexAttr.getX(tri * 3 + 2) : tri * 3 + 2

    const cx = ((posAttr.getX(i0) + posAttr.getX(i1) + posAttr.getX(i2)) / 3 - localCenter.x) / halfX
    const cy = ((posAttr.getY(i0) + posAttr.getY(i1) + posAttr.getY(i2)) / 3 - localCenter.y) / halfY
    const cz = ((posAttr.getZ(i0) + posAttr.getZ(i1) + posAttr.getZ(i2)) / 3 - localCenter.z) / halfZ

    const ax = Math.abs(cx)
    const ay = Math.abs(cy)
    const az = Math.abs(cz)

    let zoneIndex
    if (ay >= ax && ay >= az) {
      zoneIndex = cy >= 0 ? 0 : 1
    } else if (ax >= ay && ax >= az) {
      zoneIndex = cx < 0 ? 2 : 3
    } else {
      zoneIndex = cz >= 0 ? 4 : 5
    }

    const bucket = buckets[zoneIndex]
    bucket.triCount += 1
    const indices = [i0, i1, i2]
    for (const idx of indices) {
      bucket.positions.push(posAttr.getX(idx), posAttr.getY(idx), posAttr.getZ(idx))
      if (bucket.normals) {
        bucket.normals.push(normAttr.getX(idx), normAttr.getY(idx), normAttr.getZ(idx))
      }
      if (bucket.uvs) {
        bucket.uvs.push(uvAttr.getX(idx), uvAttr.getY(idx))
      }
    }
  }

  const createdGeometries = []
  const partMeshes = []
  const metadata = []
  void modelBox

  buckets.forEach((bucket, zoneIndex) => {
    if (bucket.triCount === 0) return
    const spec = SPATIAL_ZONE_SPECS[zoneIndex]
    const subGeo = new THREE.BufferGeometry()
    subGeo.setAttribute('position', new THREE.Float32BufferAttribute(bucket.positions, 3))
    if (bucket.normals) {
      subGeo.setAttribute('normal', new THREE.Float32BufferAttribute(bucket.normals, 3))
    } else {
      subGeo.computeVertexNormals()
    }
    if (bucket.uvs) {
      subGeo.setAttribute('uv', new THREE.Float32BufferAttribute(bucket.uvs, 2))
    }
    subGeo.computeBoundingBox()
    subGeo.computeBoundingSphere()
    createdGeometries.push(subGeo)

    const subMesh = new THREE.Mesh(subGeo, mesh.material)
    subMesh.name = spec.name
    subMesh.position.copy(mesh.position)
    subMesh.rotation.copy(mesh.rotation)
    subMesh.scale.copy(mesh.scale)
    subMesh.castShadow = true
    subMesh.receiveShadow = true

    const subCenter = subGeo.boundingBox.getCenter(new THREE.Vector3())
    const radialDir = subCenter.clone().sub(localCenter)
    if (radialDir.lengthSq() < 1e-6) {
      radialDir.set(...spec.dir)
    }
    radialDir.normalize()

    subMesh.userData = {
      semanticPart: spec.id,
      partLabel: spec.name,
      partZhLabel: spec.zhName,
      partColor: spec.color,
      basePosition: subMesh.position.clone(),
      explodeDirection: radialDir,
      syntheticSplit: true,
    }

    partMeshes.push(subMesh)
    metadata.push({
      id: spec.id,
      name: spec.name,
      zhName: spec.zhName,
      color: spec.color,
      triangleCount: bucket.triCount,
      synthetic: true,
    })
  })

  return { partMeshes, createdGeometries, metadata }
}

/**
 * Extracts normalized part descriptors from a Three.js scene graph, computing radial explode vectors
 * and recording immutable base positions so zeroing explodeFactor leaves zero drift.
 */
export function prepareSceneParts(rootObject, { spatialSplitSingleMesh = false } = {}) {
  const meshes = []
  rootObject.traverse((node) => {
    if (node.isMesh) meshes.push(node)
  })

  const rootBox = new THREE.Box3().setFromObject(rootObject)
  const rootCenter = rootBox.getCenter(new THREE.Vector3())
  const createdGeometries = []

  if (meshes.length === 1 && spatialSplitSingleMesh) {
    const singleMesh = meshes[0]
    const split = buildSpatialSplitParts(singleMesh, rootBox)
    if (split && split.partMeshes.length > 1) {
      const parent = singleMesh.parent
      if (parent) {
        const container = new THREE.Group()
        container.name = 'spatial-parts-container'
        split.partMeshes.forEach((subMesh) => container.add(subMesh))
        parent.add(container)
        parent.remove(singleMesh)
        createdGeometries.push(...split.createdGeometries)
        return { parts: split.metadata, createdGeometries, syntheticSplit: true }
      }
    }
  }

  const parts = meshes.map((mesh, index) => {
    const meshBox = new THREE.Box3().setFromObject(mesh)
    const meshCenter = meshBox.getCenter(new THREE.Vector3())
    const dir = meshCenter.clone().sub(rootCenter)
    if (dir.lengthSq() < 1e-6) {
      const angle = (index / Math.max(1, meshes.length)) * Math.PI * 2
      dir.set(Math.cos(angle), 0.25, Math.sin(angle))
    }
    dir.normalize()

    const geometry = mesh.geometry
    const triCount = geometry?.index?.count
      ? Math.floor(geometry.index.count / 3)
      : Math.floor((geometry?.attributes?.position?.count || 0) / 3)

    const id = mesh.userData?.semanticPart || `part-${index + 1}`
    const cleanName = (mesh.name || '').replace(/^tripo_node_[a-f0-9-]+$/i, '').trim() || `Part ${index + 1}`
    const color = PART_PALETTE[index % PART_PALETTE.length]

    mesh.userData = {
      ...mesh.userData,
      semanticPart: id,
      partLabel: cleanName,
      partZhLabel: cleanName === `Part ${index + 1}` ? `零件 ${index + 1}` : cleanName,
      partColor: color,
      basePosition: mesh.position.clone(),
      explodeDirection: dir,
      syntheticSplit: false,
    }

    return {
      id,
      name: cleanName,
      zhName: mesh.userData.partZhLabel,
      color,
      triangleCount: triCount,
      synthetic: false,
    }
  })

  return { parts, createdGeometries, syntheticSplit: false }
}

export function countObjectMeshes(rootObject) {
  if (!rootObject || typeof rootObject.traverse !== 'function') return 0
  let count = 0
  rootObject.traverse((node) => {
    if (node.isMesh) count += 1
  })
  return count
}

export function applyLiveMaterialStyling(rootObject, { viewMode = 'solid', clippingPlane = null, selectedPartId = '' } = {}) {
  if (!rootObject || typeof rootObject.traverse !== 'function') return
  const xrayMode = viewMode === 'layers'
  const focusMode = viewMode === 'focus'

  rootObject.traverse((node) => {
    if (!node.isMesh || !node.material) return
    const partId = node.userData?.semanticPart || ''
    const partColor = node.userData?.partColor || ''
    const isSelectedPart = Boolean(selectedPartId) && partId === selectedPartId
    const mats = Array.isArray(node.material) ? node.material : [node.material]

    mats.forEach((material) => {
      if (!material) return
      material.clippingPlanes = clippingPlane ? [clippingPlane] : []
      material.clipShadows = Boolean(clippingPlane)

      if (xrayMode) {
        if (material.color?.set) {
          material.color.set(isSelectedPart ? '#f59e0b' : '#60c8df')
        }
        material.opacity = isSelectedPart ? 0.8 : 0.36
      } else if ('emissive' in material && material.emissive) {
        const baseHex = typeof material.userData?.__baseEmissiveHex === 'number'
          ? material.userData.__baseEmissiveHex
          : 0x000000
        const baseIntensity = typeof material.userData?.__baseEmissiveIntensity === 'number'
          ? material.userData.__baseEmissiveIntensity
          : 0

        if (isSelectedPart) {
          material.emissive.set(partColor || '#38bdf8')
          material.emissiveIntensity = Math.max(baseIntensity, 0.38)
        } else if (focusMode) {
          material.emissive.set('#12384d')
          material.emissiveIntensity = Math.max(baseIntensity, 0.12)
        } else {
          material.emissive.setHex(baseHex)
          material.emissiveIntensity = baseIntensity
        }
      }
    })
  })
}

export function applyExplodeOffset(rootObject, explodeFactor = 0, maxDistance = EXPLODE_MAX_DISTANCE) {
  if (!rootObject || typeof rootObject.traverse !== 'function') return
  const clamped = Math.max(0, Math.min(1, Number(explodeFactor) || 0))
  rootObject.traverse((node) => {
    if (!node.isMesh || !node.userData?.basePosition) return
    node.position.copy(node.userData.basePosition)
    if (clamped > 0 && node.userData.explodeDirection) {
      node.position.addScaledVector(node.userData.explodeDirection, clamped * maxDistance)
    }
  })
}
