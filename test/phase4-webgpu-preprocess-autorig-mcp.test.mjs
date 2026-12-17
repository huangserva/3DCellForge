import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import * as THREE from 'three'
import {
  AUTO_RIG_CLIP_PRESETS,
  buildAutoRiggedAsset,
  computeBoneSkinWeights,
  createAutoRigSkeleton,
} from '../src/lib/autoRigEngine.js'
import {
  computeBackgroundMask,
  computeDepthField,
  depthToHeatmapRgb,
} from '../src/lib/localPreprocess.js'
import {
  createShaderModeMaterial,
  createWireOverlayMaterial,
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
