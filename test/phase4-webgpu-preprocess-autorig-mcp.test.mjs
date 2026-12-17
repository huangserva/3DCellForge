import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import * as THREE from 'three'
import {
  applyActionPlaybackSettings,
  AUTO_RIG_CLIP_PRESETS,
  buildAutoRiggedAsset,
  cloneNativeRiggedScene,
  computeBoneSkinWeights,
  createAutoRigSkeleton,
  exportRiggedObjectAsGlb,
} from '../src/lib/autoRigEngine.js'
import { exportObjectAsGlb } from '../src/lib/downloads.js'
import {
  computeBackgroundMask,
  computeDepthField,
  depthToHeatmapRgb,
} from '../src/lib/localPreprocess.js'
import {
  createShaderModeMaterial,
  createWireOverlayMaterial,
  requiresWebGl2ForShaderMode,
  SHADER_MODE_OPTIONS,
} from '../src/viewer/shaderModes.js'
import { resolveRendererPlan } from '../src/viewer/viewerPresets.js'
import { requestCloudAutoRig } from '../server/providers/autorig.mjs'
import {
  assertNoClientBlenderOverride,
  buildSignedBridgeHeaders,
  probeBlenderBridgeHealth,
  resolveSafeLocalAssetPath,
  sendLocalAssetToBlender,
  validateLoopbackBlenderUrl,
} from '../server/providers/blender-bridge.mjs'

// ---------------------------------------------------------------------------
// Module A: WebGPU / TSL Fallback & Procedural Shader Modes
// ---------------------------------------------------------------------------
test('Phase 4 Module A: resolveRendererPlan handles WebGPU active & safe WebGL2 fallbacks', () => {
  const gpuReady = resolveRendererPlan({ requestedBackend: 'webgpu', webGpuAvailable: true, requiresWebGl2: false })
  assert.equal(gpuReady.effectiveBackend, 'webgpu')
  assert.equal(gpuReady.fallback, false)

  const noGpu = resolveRendererPlan({ requestedBackend: 'webgpu', webGpuAvailable: false, requiresWebGl2: false })
  assert.equal(noGpu.effectiveBackend, 'webgl2')
  assert.equal(noGpu.fallback, true)

  const splatCompat = resolveRendererPlan({ requestedBackend: 'webgpu', webGpuAvailable: true, requiresWebGl2: true })
  assert.equal(splatCompat.effectiveBackend, 'webgl2')
  assert.equal(splatCompat.fallback, true)

  const explicitWebgl = resolveRendererPlan({ requestedBackend: 'webgl2', webGpuAvailable: true, requiresWebGl2: false })
  assert.equal(explicitWebgl.effectiveBackend, 'webgl2')
  assert.equal(explicitWebgl.fallback, false)
})

test('Phase 4 Module A: all 6 procedural shader modes construct & dispose cleanly', () => {
  assert.equal(SHADER_MODE_OPTIONS.length, 6)
  assert.equal(createShaderModeMaterial('pbr'), null)

  for (const mode of ['clay', 'fresnel', 'triplanar', 'wireOverlay', 'scan']) {
    const mat = createShaderModeMaterial(mode)
    assert.ok(mat && mat.isMaterial, `Expected Three.js material for mode=${mode}`)
    mat.dispose()
  }

  const wire = createWireOverlayMaterial()
  assert.equal(wire.wireframe, true)
  wire.dispose()
})

test('Phase 4 Module A: AssetStage geometry useMemo excludes shaderMode, clippingPlane, selectedPartId', () => {
  const src = readFileSync(path.resolve('src/viewer/AssetStage.jsx'), 'utf8')
  const match = src.match(/createdGeometries:\s*splitGeos,\s*\}\s*\},\s*\[([^\]]+)\]/)
  assert.ok(match, 'Should locate GeneratedGlbModel geometry useMemo dependency array')
  const deps = match[1]
  assert.ok(!deps.includes('shaderMode'), 'shaderMode must not trigger geometry rebuild')
  assert.ok(!deps.includes('clippingPlane'), 'clippingPlane must not trigger geometry rebuild')
  assert.ok(!deps.includes('selectedPartId'), 'selectedPartId must not trigger geometry rebuild')
})

// ---------------------------------------------------------------------------
// Module B: Zero-Cost Local Image Preprocess (Cutout + Depth)
// ---------------------------------------------------------------------------
test('Phase 4 Module B: computeBackgroundMask & computeDepthField separate foreground & estimate depth', () => {
  const width = 40
  const height = 40
  const rgba = new Uint8ClampedArray(width * height * 4)

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4
      const dx = x - 20
      const dy = y - 20
      const inside = dx * dx + dy * dy <= 10 * 10
      rgba[o] = inside ? 215 : 244
      rgba[o + 1] = inside ? 64 : 246
      rgba[o + 2] = inside ? 48 : 250
      rgba[o + 3] = 255
    }
  }

  const { alphaMask, foregroundRatio } = computeBackgroundMask(rgba, width, height, {
    sensitivity: 0.34,
    feather: 1,
  })
  assert.equal(alphaMask[0], 0, 'Top-left background corner should become transparent')
  assert.equal(alphaMask[20 * width + 20], 255, 'Center foreground pixel should remain opaque')
  assert.ok(foregroundRatio > 0.12 && foregroundRatio < 0.45, `Unexpected foregroundRatio=${foregroundRatio}`)

  const depth = computeDepthField(rgba, alphaMask, width, height)
  assert.ok(depth[0] < 0.1, `Background depth should stay near floor, got ${depth[0]}`)
  assert.ok(depth[20 * width + 20] > 0.5, 'Center of foreground object should have elevated depth')

  const [r, g, b] = depthToHeatmapRgb(0.85)
  assert.ok(r >= 0 && r <= 255 && g >= 0 && g <= 255 && b >= 0 && b <= 255)
})

// ---------------------------------------------------------------------------
// Module C: Auto-Rig Procedural Skeleton, Skinning & Animation Clips
// ---------------------------------------------------------------------------
test('Phase 4 Module C: createAutoRigSkeleton + computeBoneSkinWeights + buildAutoRiggedAsset', () => {
  const box = new THREE.Box3(new THREE.Vector3(-0.8, -1.0, -0.5), new THREE.Vector3(0.8, 1.0, 0.5))
  const { bones, rootBone } = createAutoRigSkeleton(box)
  assert.equal(bones.length, 9)
  assert.equal(rootBone.name, 'Root')

  const geo = new THREE.BoxGeometry(1.2, 2.0, 0.8, 4, 8, 4)
  const bonePositions = bones.map((b) => new THREE.Vector3().setFromMatrixPosition(b.matrixWorld))
  const { skinIndexAttr, skinWeightAttr } = computeBoneSkinWeights(geo.attributes.position, bonePositions)
  const vertexCount = geo.attributes.position.count
  assert.equal(skinIndexAttr.count, vertexCount)
  assert.equal(skinWeightAttr.count, vertexCount)

  for (let i = 0; i < vertexCount; i += 1) {
    const sum = skinWeightAttr.getX(i) + skinWeightAttr.getY(i) + skinWeightAttr.getZ(i) + skinWeightAttr.getW(i)
    assert.ok(Math.abs(sum - 1) < 1e-4, `Vertex ${i} skin weights must sum to 1, got ${sum}`)
  }

  const scene = new THREE.Group()
  const mat = new THREE.MeshStandardMaterial({ color: '#6ea8fe' })
  const mesh = new THREE.Mesh(geo, mat)
  scene.add(mesh)

  const rigged = buildAutoRiggedAsset(scene)
  assert.equal(rigged.boneCount, 9)
  assert.equal(rigged.clips.length, AUTO_RIG_CLIP_PRESETS.length)

  let skinnedCount = 0
  rigged.rigRoot.traverse((node) => {
    if (node.isSkinnedMesh) {
      skinnedCount += 1
      assert.ok(
        node.geometry.attributes.position.array instanceof Float32Array,
        'Rigged SkinnedMesh position attribute must be dequantized Float32Array',
      )
    }
  })
  assert.equal(skinnedCount, 1, 'Expected converted THREE.SkinnedMesh inside rigged root')

  rigged.dispose()
  geo.dispose()
  mat.dispose()

  // Also verify quantized Int16BufferAttribute (Meshopt-style) dequantizes without overflow
  const quantGeo = new THREE.BufferGeometry()
  quantGeo.setAttribute('position', new THREE.Int16BufferAttribute(new Int16Array([0, 0, 0, 1000, 0, 0, 0, 1000, 0]), 3, true))
  const quantMesh = new THREE.Mesh(quantGeo, new THREE.MeshStandardMaterial())
  quantMesh.scale.setScalar(2.5)
  const quantGroup = new THREE.Group()
  quantGroup.add(quantMesh)
  const quantRigged = buildAutoRiggedAsset(quantGroup)
  const riggedPos = quantRigged.skinnedMeshes[0].geometry.attributes.position
  assert.ok(riggedPos.array instanceof Float32Array)
  assert.ok(Math.abs(riggedPos.getX(1) - (1000 / 32767) * 2.5) < 1e-3, 'Quantized vertex must dequantize accurately')
  quantRigged.dispose()
  quantGeo.dispose()
  quantMesh.material.dispose()
})

test('Phase 4 Module C: requestCloudAutoRig blocks SSRF client overrides & falls back when unconfigured', async () => {
  await assert.rejects(
    () => requestCloudAutoRig({ modelUrl: '/generated-models/tripo-plant-test.glb', apiBase: 'http://169.254.169.254' }),
    (err) => err.status === 400,
  )
  await assert.rejects(
    () => requestCloudAutoRig({ modelUrl: '/generated-models/tripo-plant-test.glb', apiKey: 'stolen-key' }),
    (err) => err.status === 400,
  )

  const fallback = await requestCloudAutoRig({ modelUrl: '/generated-models/tripo-plant-cell-test.glb' })
  assert.equal(fallback.mode, 'procedural-local')
  assert.equal(fallback.configured, false)
})

// ---------------------------------------------------------------------------
// Module D: Blender Bridge Security (Loopback, SSRF, Path Traversal, HMAC)
// ---------------------------------------------------------------------------
test('Phase 4 Module D: blender-bridge enforces SSRF block, loopback host, safe paths, and HMAC', async () => {
  assert.throws(
    () => assertNoClientBlenderOverride({ modelUrl: '/generated-models/a.glb', bridgeUrl: 'http://evil.invalid' }),
    (err) => err.status === 400,
  )
  assert.throws(
    () => assertNoClientBlenderOverride({ modelUrl: '/generated-models/a.glb', token: 'override' }),
    (err) => err.status === 400,
  )

  assert.equal(validateLoopbackBlenderUrl('http://127.0.0.1:8795/'), 'http://127.0.0.1:8795')
  assert.throws(() => validateLoopbackBlenderUrl('http://192.168.1.99:8795'), (err) => err.status === 403)
  assert.throws(() => validateLoopbackBlenderUrl('https://attacker.example/hook'), (err) => err.status === 403)

  const resolved = await resolveSafeLocalAssetPath('/generated-models/tripo-plant-cell-test.glb')
  assert.equal(resolved.fileName, 'tripo-plant-cell-test.glb')
  assert.equal(resolved.extension, '.glb')

  await assert.rejects(
    () => resolveSafeLocalAssetPath('/generated-models/../../etc/passwd'),
    (err) => err.status === 400,
  )
  await assert.rejects(
    () => resolveSafeLocalAssetPath('/generated-models/payload.sh'),
    (err) => err.status === 400,
  )
  await assert.rejects(
    () => resolveSafeLocalAssetPath('https://evil.example/a.glb'),
    (err) => err.status === 400,
  )

  const bodyBuf = Buffer.from(JSON.stringify({ file_name: 'tripo-plant-cell-test.glb' }), 'utf8')
  const headers = buildSignedBridgeHeaders(bodyBuf, 'test-shared-secret')
  assert.equal(headers.Authorization, 'Bearer test-shared-secret')
  const expectedSig = `sha256=${crypto
    .createHmac('sha256', 'test-shared-secret')
    .update(bodyBuf)
    .digest('hex')}`
  assert.equal(headers['X-Bridge-Signature'], expectedSig)

  const sentRequests = []
  const mockFetch = async (url, init = {}) => {
    sentRequests.push({ url, headers: init.headers })
    if (url.endsWith('/health')) {
      return new Response(JSON.stringify({ online: true, staged_count: 0, pending_imports: 0 }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true, job_id: 'bld-abc123', file_name: 'tripo-plant-cell-test.glb', file_bytes: 1024, status: 'staged_for_blender' }), { status: 200 })
  }

  const health = await probeBlenderBridgeHealth({ fetchImpl: mockFetch, bridgeUrl: 'http://127.0.0.1:8795' })
  assert.equal(health.online, true)

  const result = await sendLocalAssetToBlender(
    { modelUrl: '/generated-models/tripo-plant-cell-test.glb', assetName: 'Plant Test' },
    { fetchImpl: mockFetch, bridgeUrl: 'http://127.0.0.1:8795', token: 'test-shared-secret' },
  )
  assert.equal(result.ok, true)
  assert.equal(result.itemId, 'bld-abc123')
  assert.ok(sentRequests[1].headers['X-Bridge-Signature'].startsWith('sha256='))
})

// ---------------------------------------------------------------------------
// Phase 4 R1 Review Regressions (M1, M2, M3, M4, L2, L3, L4)
// ---------------------------------------------------------------------------
test('Phase 4 R1 M1: cloneNativeRiggedScene deep-clones materials & rebinds SkinnedMesh without disposing source', () => {
  const srcGroup = new THREE.Group()
  const box = new THREE.Box3(new THREE.Vector3(-0.5, -1, -0.5), new THREE.Vector3(0.5, 1, 0.5))
  const { rootBone, bones, skeleton } = createAutoRigSkeleton(box)
  srcGroup.add(rootBone)
  srcGroup.updateMatrixWorld(true)

  const geo = new THREE.BoxGeometry(0.8, 1.6, 0.8, 2, 4, 2)
  const bonePositions = bones.map((b) => new THREE.Vector3().setFromMatrixPosition(b.matrixWorld))
  const { skinIndexAttr, skinWeightAttr } = computeBoneSkinWeights(geo.attributes.position, bonePositions)
  geo.setAttribute('skinIndex', skinIndexAttr)
  geo.setAttribute('skinWeight', skinWeightAttr)

  const srcMaterial = new THREE.MeshStandardMaterial({ color: '#44aa88' })
  let srcDisposed = false
  const origDispose = srcMaterial.dispose.bind(srcMaterial)
  srcMaterial.dispose = () => {
    srcDisposed = true
    origDispose()
  }

  const srcSkinned = new THREE.SkinnedMesh(geo, srcMaterial)
  srcSkinned.bind(skeleton)
  srcGroup.add(srcSkinned)

  const cloned = cloneNativeRiggedScene(srcGroup)
  assert.equal(cloned.boneCount, 9)

  let clonedSkinned = null
  cloned.rootObject.traverse((node) => {
    if (node.isSkinnedMesh) clonedSkinned = node
  })
  assert.ok(clonedSkinned, 'Cloned scene must retain SkinnedMesh')
  assert.notEqual(clonedSkinned.material, srcMaterial, 'Cloned material must NOT share reference with source GLTF cache')
  assert.notEqual(clonedSkinned.skeleton.bones[0], bones[0], 'Cloned SkinnedMesh must rebind to cloned bones')

  cloned.dispose()
  assert.equal(srcDisposed, false, 'Disposing RiggedModelHost must NEVER dispose cached source material (UAF prevention)')

  skeleton.dispose()
  geo.dispose()
  origDispose()
})

test('Phase 4 R1 M2: exportRiggedObjectAsGlb strips 9 joint markers, wire overlays & non-PBR shader, then restores scene', async () => {
  const scene = new THREE.Group()
  const geo = new THREE.BoxGeometry(1, 2, 0.6, 2, 4, 2)
  const mat = new THREE.MeshStandardMaterial({ color: '#88cc99' })
  scene.add(new THREE.Mesh(geo, mat))

  const rigged = buildAutoRiggedAsset(scene)
  const origMat = rigged.skinnedMeshes[0].material
  rigged.skinnedMeshes[0].userData.__origRigMaterial = origMat

  // Attach 9 debug cyan joint spheres to bones + 1 wire overlay + Fresnel ShaderMaterial override
  const markerGeo = new THREE.SphereGeometry(0.06, 8, 8)
  const markerMat = new THREE.MeshBasicMaterial({ color: '#00f0ff' })
  rigged.bones.forEach((bone) => {
    const marker = new THREE.Mesh(markerGeo, markerMat)
    marker.userData.__isJointMarker = true
    bone.add(marker)
  })
  const wireMat = createWireOverlayMaterial()
  const wireOverlay = new THREE.Mesh(rigged.skinnedMeshes[0].geometry, wireMat)
  wireOverlay.userData.__isWireOverlay = true
  rigged.rigRoot.add(wireOverlay)
  const fresnelMat = createShaderModeMaterial('fresnel')
  rigged.skinnedMeshes[0].material = fresnelMat

  const prevFileReader = globalThis.FileReader
  globalThis.FileReader = class NodeFileReader {
    readAsArrayBuffer(blob) {
      blob.arrayBuffer().then((buf) => {
        this.result = buf
        this.onloadend?.()
      })
    }
  }
  let exported
  try {
    exported = await exportRiggedObjectAsGlb(rigged.rigRoot, rigged.clips, 'clean-rig.glb', { skipDownload: true })
  } finally {
    globalThis.FileReader = prevFileReader
  }
  assert.ok(exported.bytes > 100)
  // Parse GLB JSON chunk (bytes 20 .. 20+jsonLen) to verify clean export graph
  const view = new DataView(exported.buffer)
  const jsonLen = view.getUint32(12, true)
  const gltfJson = JSON.parse(new TextDecoder().decode(new Uint8Array(exported.buffer, 20, jsonLen)))
  assert.equal(gltfJson.meshes.length, 1, 'Exported GLB must contain ONLY the 1 clean SkinnedMesh (0 joint markers, 0 wire overlays)')
  assert.equal(gltfJson.skins.length, 1, 'Exported GLB must keep its skin')
  assert.equal(gltfJson.animations.length, 4, 'Exported GLB must keep all 4 animation clips')

  // Verify live scene was completely restored after export
  let liveMarkers = 0
  let liveOverlays = 0
  rigged.rigRoot.traverse((node) => {
    if (node.userData?.__isJointMarker) liveMarkers += 1
    if (node.userData?.__isWireOverlay) liveOverlays += 1
  })
  assert.equal(liveMarkers, 9, 'Live scene must keep all 9 joint markers after export')
  assert.equal(liveOverlays, 1, 'Live scene must keep wire overlay after export')
  assert.equal(rigged.skinnedMeshes[0].material, fresnelMat, 'Live scene must restore active shader mode after export')

  fresnelMat.dispose()
  wireMat.dispose()
  markerGeo.dispose()
  markerMat.dispose()
  rigged.dispose()
  geo.dispose()
  mat.dispose()
})

test('Phase 4 R1 M3: pausing, changing speed, or toggling loop preserves AnimationAction timeline position', () => {
  const scene = new THREE.Group()
  const geo = new THREE.BoxGeometry(1, 2, 0.5)
  const mat = new THREE.MeshStandardMaterial()
  scene.add(new THREE.Mesh(geo, mat))

  const rigged = buildAutoRiggedAsset(scene)
  const mixer = new THREE.AnimationMixer(rigged.rigRoot)
  const action = mixer.clipAction(rigged.clips[0])
  action.play()
  mixer.update(0.85)
  assert.ok(Math.abs(action.time - 0.85) < 1e-4)

  // Pause, change speed, toggle loop -> action.time MUST stay at 0.85s
  applyActionPlaybackSettings(action, { playing: false, loop: true, speed: 1 })
  assert.equal(action.paused, true)
  assert.ok(Math.abs(action.time - 0.85) < 1e-4, 'Pausing must not reset timeline to 0')

  applyActionPlaybackSettings(action, { playing: true, loop: false, speed: 2 })
  assert.equal(action.paused, false)
  assert.equal(action.timeScale, 2)
  assert.equal(action.clampWhenFinished, true)
  assert.ok(Math.abs(action.time - 0.85) < 1e-4, 'Speed/loop change must not reset timeline to 0')

  // Source check on RiggedModelHost.jsx confirming clip switch effect excludes playing/loop/speed
  const hostSrc = readFileSync(path.resolve('src/viewer/RiggedModelHost.jsx'), 'utf8')
  assert.ok(
    hostSrc.includes('}, [activeClipId, sourceScene, nativeAnimations])'),
    'Clip switch effect must depend ONLY on [activeClipId, sourceScene, nativeAnimations]',
  )

  mixer.stopAllAction()
  mixer.uncacheRoot(rigged.rigRoot)
  rigged.dispose()
  geo.dispose()
  mat.dispose()
})

test('Phase 4 R1 M4: WebGPU automatically falls back to WebGL2 for GLSL ShaderMaterial modes (Fresnel/Triplanar/Scan)', () => {
  for (const glslMode of ['fresnel', 'triplanar', 'scan']) {
    assert.equal(requiresWebGl2ForShaderMode(glslMode), true)
    const plan = resolveRendererPlan({
      requestedBackend: 'webgpu',
      webGpuAvailable: true,
      requiresWebGl2: requiresWebGl2ForShaderMode(glslMode),
      requiresWebGl2Reason: 'GLSL shader mode requires WebGL2',
    })
    assert.equal(plan.effectiveBackend, 'webgl2', `${glslMode} must fall back to WebGL2 on WebGPU`)
    assert.equal(plan.fallback, true)
    assert.match(plan.reason, /GLSL/i)
  }

  for (const compatMode of ['pbr', 'clay', 'wireOverlay']) {
    assert.equal(requiresWebGl2ForShaderMode(compatMode), false)
    const plan = resolveRendererPlan({
      requestedBackend: 'webgpu',
      webGpuAvailable: true,
      requiresWebGl2: requiresWebGl2ForShaderMode(compatMode),
    })
    assert.equal(plan.effectiveBackend, 'webgpu', `${compatMode} stays WebGPU when adapter is ready`)
    assert.equal(plan.fallback, false)
  }
})

test('Phase 4 R1 L2/L3/L4: rejects directory .glb, decouples shader rebuild from clippingPlane, and keeps setSettings updater pure', async () => {
  // L2: directory named dir.glb must be rejected with HTTP 400 (not EISDIR 500)
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), '3dcf-l2-test-'))
  try {
    mkdirSync(path.join(tmpDir, 'fake-dir.glb'))
    await assert.rejects(
      () => resolveSafeLocalAssetPath('/generated-models/fake-dir.glb', { publicDir: tmpDir }),
      (err) => err.status === 400,
    )
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }

  // L3: AssetStage shader creation effect must NOT depend on clippingPlane
  const stageSrc = readFileSync(path.resolve('src/viewer/AssetStage.jsx'), 'utf8')
  assert.ok(
    stageSrc.includes('}, [object, rigConfig?.enabled, shaderMode, viewMode])'),
    'Shader material creation effect must exclude clippingPlane so slider drags do not rebuild Clay Matcap / GLSL',
  )

  // L4: handleToggleRendererBackend must not invoke setToast inside setSettings updater
  const appSrc = readFileSync(path.resolve('src/App.jsx'), 'utf8')
  const toggleBlock = appSrc.match(/function handleToggleRendererBackend\(\)\s*\{[\s\S]*?\n {2}\}/)
  assert.ok(toggleBlock)
  assert.ok(
    toggleBlock[0].includes('setSettings((current) => ({ ...current, rendererBackend: next }))'),
    'setSettings updater must remain pure without nested setToast side effects',
  )
})

test('Phase 4 R2 M1-R2 & L1-R2: exportObjectAsGlb handles SkeletonHelper without crash and cloneNativeRiggedScene disposes cloned skeleton', async () => {
  const stageRoot = new THREE.Group()
  const srcScene = new THREE.Group()
  const geo = new THREE.BoxGeometry(1, 2, 0.6, 2, 4, 2)
  const mat = new THREE.MeshStandardMaterial({ color: '#6ea8fe' })
  srcScene.add(new THREE.Mesh(geo, mat))

  const rigged = buildAutoRiggedAsset(srcScene)
  const origRigMat = rigged.skinnedMeshes[0].material
  rigged.skinnedMeshes[0].userData.__origRigMaterial = origRigMat

  // Attach real SkeletonHelper + 9 joint spheres + wire overlay + Fresnel shader inside stageRoot (exact RiggedModelHost layout)
  const helper = new THREE.SkeletonHelper(rigged.rigRoot)
  const markerGeo = new THREE.SphereGeometry(0.06, 8, 8)
  const markerMat = new THREE.MeshBasicMaterial({ color: '#00f0ff' })
  rigged.bones.forEach((bone) => {
    const marker = new THREE.Mesh(markerGeo, markerMat)
    marker.userData.__isJointMarker = true
    bone.add(marker)
  })
  const wireMat = createWireOverlayMaterial()
  const wireOverlay = new THREE.Mesh(rigged.skinnedMeshes[0].geometry, wireMat)
  wireOverlay.userData.__isWireOverlay = true
  rigged.rigRoot.add(wireOverlay)
  const fresnelMat = createShaderModeMaterial('fresnel')
  rigged.skinnedMeshes[0].material = fresnelMat

  stageRoot.add(rigged.rigRoot)
  stageRoot.add(helper)

  const prevFileReader = globalThis.FileReader
  globalThis.FileReader = class NodeFileReader {
    readAsArrayBuffer(blob) {
      blob.arrayBuffer().then((buf) => {
        this.result = buf
        this.onloadend?.()
      })
    }
  }
  let exportedBlob
  try {
    exportedBlob = await exportObjectAsGlb(stageRoot)
  } finally {
    globalThis.FileReader = prevFileReader
  }

  assert.ok(exportedBlob instanceof Blob)
  const buf = await exportedBlob.arrayBuffer()
  const view = new DataView(buf)
  const jsonLen = view.getUint32(12, true)
  const gltfJson = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, jsonLen)))
  assert.equal(gltfJson.meshes.length, 1, 'Bottom-bar 3D Export must export ONLY the 1 clean SkinnedMesh (no SkeletonHelper/markers/wire)')
  assert.equal(gltfJson.skins.length, 1, 'Bottom-bar 3D Export must preserve skin')

  // Verify live viewport still keeps SkeletonHelper, 9 markers, wire overlay, and Fresnel material
  assert.ok(stageRoot.children.includes(helper), 'SkeletonHelper must remain attached to live stage after export')
  assert.equal(rigged.skinnedMeshes[0].material, fresnelMat, 'Active Fresnel material must be restored after export')

  // L1-R2: cloneNativeRiggedScene disposes cloned Skeleton without touching source Skeleton
  let srcSkeletonDisposed = false
  const origSkelDispose = rigged.skeleton.dispose.bind(rigged.skeleton)
  rigged.skeleton.dispose = () => {
    srcSkeletonDisposed = true
    origSkelDispose()
  }
  rigged.skinnedMeshes[0].material = origRigMat
  stageRoot.remove(helper)
  const nativeCloned = cloneNativeRiggedScene(rigged.rigRoot)
  assert.equal(nativeCloned.ownedSkeletons.size, 1)
  let clonedSkeletonDisposed = false
  const [clonedSkel] = Array.from(nativeCloned.ownedSkeletons)
  const origClonedSkelDispose = clonedSkel.dispose.bind(clonedSkel)
  clonedSkel.dispose = () => {
    clonedSkeletonDisposed = true
    origClonedSkelDispose()
  }
  nativeCloned.dispose()
  assert.equal(clonedSkeletonDisposed, true, 'cloneNativeRiggedScene.dispose() must dispose cloned Skeleton')
  assert.equal(srcSkeletonDisposed, false, 'cloneNativeRiggedScene.dispose() must NOT dispose source Skeleton')

  helper.dispose()
  fresnelMat.dispose()
  wireMat.dispose()
  markerGeo.dispose()
  markerMat.dispose()
  rigged.skeleton.dispose = origSkelDispose
  rigged.dispose()
  geo.dispose()
  mat.dispose()
})
