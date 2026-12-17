import * as THREE from 'three'
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js'

export const AUTO_RIG_CLIP_PRESETS = [
  { id: 'idle', label: 'Idle Breathing', zhLabel: '待机呼吸', duration: 2.4 },
  { id: 'walk', label: 'Walk Cycle', zhLabel: '行走循环', duration: 1.6 },
  { id: 'wave', label: 'Greeting Wave', zhLabel: '挥手互动', duration: 2.0 },
  { id: 'showcase', label: 'Showcase Pose', zhLabel: '动态展示', duration: 3.2 },
]

/**
 * Builds a clean 9-bone hierarchical skeleton fitted to the given normalized bounding box.
 */
export function createAutoRigSkeleton(boundingBox) {
  const box = boundingBox && !boundingBox.isEmpty()
    ? boundingBox
    : new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1))

  const center = box.getCenter(new THREE.Vector3())
  const size = box.getSize(new THREE.Vector3())
  const h = Math.max(0.4, size.y)
  const w = Math.max(0.4, size.x)
  const minY = box.min.y

  const root = new THREE.Bone()
  root.name = 'Root'
  root.position.set(center.x, minY + h * 0.08, center.z)

  const pelvis = new THREE.Bone()
  pelvis.name = 'Pelvis'
  pelvis.position.set(0, h * 0.24, 0)
  root.add(pelvis)

  const spine = new THREE.Bone()
  spine.name = 'Spine'
  spine.position.set(0, h * 0.22, 0)
  pelvis.add(spine)

  const chest = new THREE.Bone()
  chest.name = 'Chest'
  chest.position.set(0, h * 0.22, 0)
  spine.add(chest)

  const head = new THREE.Bone()
  head.name = 'Head'
  head.position.set(0, h * 0.18, 0)
  chest.add(head)

  const leftArm = new THREE.Bone()
  leftArm.name = 'LeftArm'
  leftArm.position.set(-w * 0.26, h * 0.02, 0)
  chest.add(leftArm)

  const leftHand = new THREE.Bone()
  leftHand.name = 'LeftHand'
  leftHand.position.set(-w * 0.2, -h * 0.14, 0)
  leftArm.add(leftHand)

  const rightArm = new THREE.Bone()
  rightArm.name = 'RightArm'
  rightArm.position.set(w * 0.26, h * 0.02, 0)
  chest.add(rightArm)

  const rightHand = new THREE.Bone()
  rightHand.name = 'RightHand'
  rightHand.position.set(w * 0.2, -h * 0.14, 0)
  rightArm.add(rightHand)

  const bones = [root, pelvis, spine, chest, head, leftArm, leftHand, rightArm, rightHand]
  root.updateMatrixWorld(true)

  const skeleton = new THREE.Skeleton(bones)
  return { rootBone: root, bones, skeleton }
}

/**
 * Computes smooth 4-influence skinIndex & skinWeight attributes (normalized to sum === 1.0 per vertex)
 * using inverse-distance Gaussian falloff to each bone world position.
 */
export function computeBoneSkinWeights(positionAttr, bonePositions, falloffRadius = 0.65) {
  const vertexCount = positionAttr.count
  const skinIndices = new Uint16Array(vertexCount * 4)
  const skinWeights = new Float32Array(vertexCount * 4)
  const boneCount = bonePositions.length
  const invTwoSigma2 = 1 / Math.max(1e-4, 2 * falloffRadius * falloffRadius)

  const topIdx = [0, 0, 0, 0]
  const topW = [0, 0, 0, 0]

  for (let v = 0; v < vertexCount; v += 1) {
    const vx = positionAttr.getX(v)
    const vy = positionAttr.getY(v)
    const vz = positionAttr.getZ(v)

    topIdx[0] = 0; topIdx[1] = 0; topIdx[2] = 0; topIdx[3] = 0
    topW[0] = -1; topW[1] = -1; topW[2] = -1; topW[3] = -1

    for (let b = 0; b < boneCount; b += 1) {
      const bp = bonePositions[b]
      const dx = vx - bp.x
      const dy = vy - bp.y
      const dz = vz - bp.z
      const d2 = dx * dx + dy * dy + dz * dz
      const w = Math.exp(-d2 * invTwoSigma2) + 1e-5 / (1 + d2)

      // Keep top 4 influences
      let minSlot = 0
      if (topW[1] < topW[minSlot]) minSlot = 1
      if (topW[2] < topW[minSlot]) minSlot = 2
      if (topW[3] < topW[minSlot]) minSlot = 3
      if (w > topW[minSlot]) {
        topW[minSlot] = w
        topIdx[minSlot] = b
      }
    }

    let sum = 0
    for (let k = 0; k < 4; k += 1) {
      if (topW[k] < 0) topW[k] = 0
      sum += topW[k]
    }
    const norm = sum > 1e-8 ? 1 / sum : 1
    const base = v * 4
    for (let k = 0; k < 4; k += 1) {
      skinIndices[base + k] = topIdx[k]
      skinWeights[base + k] = sum > 1e-8 ? topW[k] * norm : (k === 0 ? 1 : 0)
    }
  }

  return {
    skinIndexAttr: new THREE.Uint16BufferAttribute(skinIndices, 4),
    skinWeightAttr: new THREE.Float32BufferAttribute(skinWeights, 4),
  }
}

function makeEulerQuatTrack(boneName, times, eulerTriples) {
  const values = []
  const q = new THREE.Quaternion()
  const e = new THREE.Euler()
  for (const [rx, ry, rz] of eulerTriples) {
    e.set(rx, ry, rz, 'XYZ')
    q.setFromEuler(e)
    values.push(q.x, q.y, q.z, q.w)
  }
  return new THREE.QuaternionKeyframeTrack(`${boneName}.quaternion`, times, values)
}

/**
 * Generates 4 real Three.js AnimationClips (Idle, Walk, Wave, Showcase) targeting the 9-bone rig.
 */
export function buildProceduralAnimationClips(rootBasePos = new THREE.Vector3()) {
  const rx = rootBasePos.x
  const ry = rootBasePos.y
  const rz = rootBasePos.z

  // 1. Idle Breathing (2.4s)
  const idle = new THREE.AnimationClip('idle', 2.4, [
    new THREE.VectorKeyframeTrack('Root.position', [0, 1.2, 2.4], [rx, ry, rz, rx, ry + 0.055, rz, rx, ry, rz]),
    makeEulerQuatTrack('Spine', [0, 1.2, 2.4], [[0, 0, 0], [0.07, 0.04, 0.02], [0, 0, 0]]),
    makeEulerQuatTrack('Chest', [0, 1.2, 2.4], [[0, 0, 0], [-0.06, -0.05, 0], [0, 0, 0]]),
    makeEulerQuatTrack('Head', [0, 0.8, 1.6, 2.4], [[0, 0, 0], [0.05, 0.14, 0.03], [-0.04, -0.12, -0.03], [0, 0, 0]]),
    makeEulerQuatTrack('LeftArm', [0, 1.2, 2.4], [[0, 0, 0], [0.06, 0, 0.12], [0, 0, 0]]),
    makeEulerQuatTrack('RightArm', [0, 1.2, 2.4], [[0, 0, 0], [-0.06, 0, -0.12], [0, 0, 0]]),
  ])

  // 2. Walk Cycle (1.6s)
  const walk = new THREE.AnimationClip('walk', 1.6, [
    new THREE.VectorKeyframeTrack(
      'Root.position',
      [0, 0.4, 0.8, 1.2, 1.6],
      [rx, ry, rz, rx, ry + 0.11, rz, rx, ry, rz, rx, ry + 0.11, rz, rx, ry, rz],
    ),
    makeEulerQuatTrack('Pelvis', [0, 0.4, 0.8, 1.2, 1.6], [
      [0, 0.16, 0.05],
      [0, 0, 0],
      [0, -0.16, -0.05],
      [0, 0, 0],
      [0, 0.16, 0.05],
    ]),
    makeEulerQuatTrack('Spine', [0, 0.4, 0.8, 1.2, 1.6], [
      [0.06, -0.14, -0.04],
      [0.03, 0, 0],
      [0.06, 0.14, 0.04],
      [0.03, 0, 0],
      [0.06, -0.14, -0.04],
    ]),
    makeEulerQuatTrack('LeftArm', [0, 0.8, 1.6], [[0.38, 0, 0.08], [-0.36, 0, 0.04], [0.38, 0, 0.08]]),
    makeEulerQuatTrack('RightArm', [0, 0.8, 1.6], [[-0.36, 0, -0.04], [0.38, 0, -0.08], [-0.36, 0, -0.04]]),
    makeEulerQuatTrack('Head', [0, 0.8, 1.6], [[0, 0.08, 0], [0, -0.08, 0], [0, 0.08, 0]]),
  ])

  // 3. Greeting Wave (2.0s)
  const wave = new THREE.AnimationClip('wave', 2.0, [
    makeEulerQuatTrack('Spine', [0, 0.5, 1.5, 2.0], [[0, 0, 0], [0.04, -0.08, -0.08], [0.04, -0.06, -0.06], [0, 0, 0]]),
    makeEulerQuatTrack('RightArm', [0, 0.4, 0.8, 1.2, 1.6, 2.0], [
      [0, 0, 0],
      [-0.25, 0, 0.85],
      [-0.2, 0.18, 0.55],
      [-0.25, -0.18, 0.92],
      [-0.2, 0.14, 0.6],
      [0, 0, 0],
    ]),
    makeEulerQuatTrack('RightHand', [0, 0.6, 1.0, 1.4, 2.0], [
      [0, 0, 0],
      [0, 0, 0.35],
      [0, 0, -0.35],
      [0, 0, 0.35],
      [0, 0, 0],
    ]),
    makeEulerQuatTrack('Head', [0, 0.5, 1.5, 2.0], [[0, 0, 0], [-0.05, 0.16, 0.08], [-0.04, 0.12, 0.05], [0, 0, 0]]),
  ])

  // 4. Showcase Dynamic Pose (3.2s)
  const showcase = new THREE.AnimationClip('showcase', 3.2, [
    makeEulerQuatTrack('Root', [0, 0.8, 1.6, 2.4, 3.2], [
      [0, 0, 0],
      [0.06, Math.PI * 0.5, 0],
      [0, Math.PI, 0],
      [-0.06, Math.PI * 1.5, 0],
      [0, Math.PI * 2, 0],
    ]),
    makeEulerQuatTrack('Chest', [0, 1.6, 3.2], [[0, 0, 0], [0.12, 0, 0.06], [0, 0, 0]]),
    makeEulerQuatTrack('LeftArm', [0, 1.6, 3.2], [[0, 0, 0], [0.18, 0, 0.32], [0, 0, 0]]),
    makeEulerQuatTrack('RightArm', [0, 1.6, 3.2], [[0, 0, 0], [-0.18, 0, -0.32], [0, 0, 0]]),
  ])

  return [idle, walk, wave, showcase]
}

/**
 * Converts a normalized static Three.js mesh group into a fully skinned, animatable rig
 * with clean ownership tracking so every created geometry, material, and skeleton can be disposed.
 */
export function buildAutoRiggedAsset(sourceObject) {
  const rigRoot = new THREE.Group()
  rigRoot.name = 'AutoRiggedAsset'

  sourceObject.updateMatrixWorld(true)
  const box = new THREE.Box3().setFromObject(sourceObject)
  const size = box.getSize(new THREE.Vector3())
  const falloffRadius = Math.max(0.28, Math.max(size.x, size.y, size.z) * 0.24)

  const { rootBone, bones, skeleton } = createAutoRigSkeleton(box)
  rigRoot.add(rootBone)
  rigRoot.updateMatrixWorld(true)

  const boneWorldPositions = bones.map((bone) => {
    const pos = new THREE.Vector3()
    bone.getWorldPosition(pos)
    return pos
  })

  const createdGeometries = []
  const createdMaterials = []
  const skinnedMeshes = []

  const tmpVertex = new THREE.Vector3()
  sourceObject.traverse((node) => {
    if (!node.isMesh || !node.geometry?.attributes?.position) return
    const clonedGeo = node.geometry.clone()
    // Dequantize (e.g. Meshopt Int16/Interleaved attributes) into Float32 before baking node.matrixWorld
    const rawPos = clonedGeo.attributes.position
    const floatPositions = new Float32Array(rawPos.count * 3)
    for (let i = 0; i < rawPos.count; i += 1) {
      tmpVertex.fromBufferAttribute(rawPos, i).applyMatrix4(node.matrixWorld)
      floatPositions[i * 3] = tmpVertex.x
      floatPositions[i * 3 + 1] = tmpVertex.y
      floatPositions[i * 3 + 2] = tmpVertex.z
    }
    clonedGeo.setAttribute('position', new THREE.Float32BufferAttribute(floatPositions, 3))
    if (clonedGeo.attributes.normal) {
      const rawNorm = clonedGeo.attributes.normal
      const normalMat = new THREE.Matrix3().getNormalMatrix(node.matrixWorld)
      const floatNormals = new Float32Array(rawNorm.count * 3)
      for (let i = 0; i < rawNorm.count; i += 1) {
        tmpVertex.fromBufferAttribute(rawNorm, i).applyMatrix3(normalMat).normalize()
        floatNormals[i * 3] = tmpVertex.x
        floatNormals[i * 3 + 1] = tmpVertex.y
        floatNormals[i * 3 + 2] = tmpVertex.z
      }
      clonedGeo.setAttribute('normal', new THREE.Float32BufferAttribute(floatNormals, 3))
    } else {
      clonedGeo.computeVertexNormals()
    }
    clonedGeo.computeBoundingBox()
    clonedGeo.computeBoundingSphere()

    const { skinIndexAttr, skinWeightAttr } = computeBoneSkinWeights(
      clonedGeo.attributes.position,
      boneWorldPositions,
      falloffRadius,
    )
    clonedGeo.setAttribute('skinIndex', skinIndexAttr)
    clonedGeo.setAttribute('skinWeight', skinWeightAttr)
    createdGeometries.push(clonedGeo)

    const cloneMat = (srcMat) => {
      const m = srcMat?.clone ? srcMat.clone() : new THREE.MeshStandardMaterial({ color: '#d8e3e8', roughness: 0.45 })
      m.side = THREE.DoubleSide
      m.needsUpdate = true
      createdMaterials.push(m)
      return m
    }
    const mat = Array.isArray(node.material) ? node.material.map(cloneMat) : cloneMat(node.material)

    const skinned = new THREE.SkinnedMesh(clonedGeo, mat)
    skinned.name = node.name || `RiggedMesh_${skinnedMeshes.length + 1}`
    skinned.castShadow = true
    skinned.receiveShadow = true
    skinned.bind(skeleton)
    rigRoot.add(skinned)
    skinnedMeshes.push(skinned)
  })

  const clips = buildProceduralAnimationClips(rootBone.position.clone())

  const dispose = () => {
    skeleton.dispose()
    createdGeometries.forEach((g) => g.dispose())
    createdMaterials.forEach((m) => m.dispose())
  }

  return {
    rigRoot,
    rootBone,
    bones,
    skeleton,
    clips,
    skinnedMeshes,
    boneCount: bones.length,
    dispose,
  }
}

/**
 * Clones a native rigged GLB scene using SkeletonUtils.clone (re-binding SkinnedMeshes to cloned Bones)
 * and deep-clones every Mesh material so cleanup NEVER disposes useGLTF's shared cached materials (M1).
 */
export function cloneNativeRiggedScene(sourceScene) {
  const cloned = SkeletonUtils.clone(sourceScene)
  const ownedMaterials = []
  const ownedSkeletons = new Set()
  let boneCount = 0

  const cloneMat = (srcMat) => {
    const m = srcMat?.clone ? srcMat.clone() : new THREE.MeshStandardMaterial({ color: '#d8e3e8', roughness: 0.45 })
    m.side = THREE.DoubleSide
    m.needsUpdate = true
    ownedMaterials.push(m)
    return m
  }

  cloned.traverse((node) => {
    if (node.isBone) boneCount += 1
    if (node.isSkinnedMesh && node.skeleton) ownedSkeletons.add(node.skeleton)
    if (!node.isMesh || !node.material) return
    node.material = Array.isArray(node.material) ? node.material.map(cloneMat) : cloneMat(node.material)
  })

  const dispose = () => {
    ownedMaterials.forEach((m) => m?.dispose?.())
    ownedSkeletons.forEach((s) => s?.dispose?.())
  }

  return { rootObject: cloned, boneCount, ownedMaterials, ownedSkeletons, dispose }
}

/**
 * Updates an active AnimationAction's playback settings (pause, speed, loop) in-place
 * WITHOUT resetting action.time back to 0 (M3).
 */
export function applyActionPlaybackSettings(action, { playing = true, loop = true, speed = 1 } = {}) {
  if (!action) return
  action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1)
  action.clampWhenFinished = !loop
  action.timeScale = Number.isFinite(Number(speed)) ? Number(speed) : 1
  action.paused = !playing
}

/**
 * Temporarily strips debug joint markers, wireframe overlays, and SkeletonHelpers and restores
 * original PBR materials before GLTFExporter runs; call restore() in finally (M2).
 */
export function prepareCleanExportState(rootObject) {
  const detached = []
  const swappedMaterials = []

  if (!rootObject) {
    return { restore: () => {} }
  }

  const toDetach = []
  rootObject.traverse((node) => {
    if (node === rootObject) return
    if (node.userData?.__isJointMarker || node.userData?.__isWireOverlay || node.isSkeletonHelper) {
      toDetach.push(node)
    }
  })

  for (const node of toDetach) {
    if (node.parent) {
      detached.push({ node, parent: node.parent })
      node.parent.remove(node)
    }
  }

  rootObject.traverse((node) => {
    if (!node.isMesh) return
    const originalMat = node.userData?.__origRigMaterial || node.userData?.__baseMaterial
    if (originalMat && node.material !== originalMat) {
      swappedMaterials.push({ node, prevMaterial: node.material })
      node.material = originalMat
    }
  })

  const restore = () => {
    for (const { node, prevMaterial } of swappedMaterials) {
      node.material = prevMaterial
    }
    for (const { node, parent } of detached) {
      parent.add(node)
    }
  }

  return { restore, detachedCount: detached.length, restoredMaterialCount: swappedMaterials.length }
}

/**
 * Exports a rigged + animated Three.js Group to a real binary GLB file containing skeleton & animations.
 * Automatically strips debug joint markers, wireframe overlays, and non-PBR ShaderMaterials (M2).
 */
export async function exportRiggedObjectAsGlb(rigRoot, clips = [], fileName = 'auto-rigged-asset.glb', { skipDownload = false } = {}) {
  if (!rigRoot) throw new Error('No rigged 3D object available for export.')
  const { GLTFExporter } = await import('three/examples/jsm/exporters/GLTFExporter.js')
  const exporter = new GLTFExporter()
  const { restore } = prepareCleanExportState(rigRoot)

  let arrayBuffer
  try {
    arrayBuffer = await new Promise((resolve, reject) => {
      exporter.parse(
        rigRoot,
        (result) => {
          if (result instanceof ArrayBuffer) {
            resolve(result)
          } else {
            resolve(new TextEncoder().encode(JSON.stringify(result)).buffer)
          }
        },
        (err) => reject(err instanceof Error ? err : new Error('GLTFExporter failed.')),
        { binary: true, animations: clips },
      )
    })
  } finally {
    restore()
  }

  if (!skipDownload && typeof document !== 'undefined') {
    const blob = new Blob([arrayBuffer], { type: 'model/gltf-binary' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = fileName.endsWith('.glb') ? fileName : `${fileName}.glb`
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  return { bytes: arrayBuffer.byteLength, clipCount: clips.length, buffer: arrayBuffer }
}
