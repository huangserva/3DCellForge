import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import * as THREE from 'three'

import { buildTripoPartCompletionPayload, buildTripoSegmentPayload, normalizeTripoSegmentationModel } from '../server/providers/tripo.mjs'
import { buildFourViewQaRequestBody, inspectFourViewQa, normalizeFourViewQaResult, shouldUseProxyForVisionUrl } from '../server/providers/vision.mjs'
import { t } from '../src/i18n/messages.js'
import { computeGeometricAutoOrientation, isStaleQaResponse, normalizeOrientation, orientationToRadians } from '../src/lib/orientationQa.js'
import {
  applyExplodeOffset,
  applyLiveMaterialStyling,
  buildSpatialSplitParts,
  countObjectMeshes,
  createClippingPlane,
  EXPLODE_MAX_DISTANCE,
  prepareSceneParts,
} from '../src/lib/partSegmentation.js'
import { exportDeterministicMp4, isWebCodecsMp4Supported, resolveVideoExportPlan } from '../src/lib/videoExporter.js'
import { evaluateMotion, MOTION_PRESET_OPTIONS } from '../src/viewer/evaluateMotion.js'

const VALID_PNG_DATA_URL = `data:image/png;base64,${Buffer.alloc(2048, 9).toString('base64')}`

describe('Phase 2: Deterministic Motion Engine (evaluateMotion)', () => {
  it('returns identical deterministic states for identical normalized t across all 4 presets', () => {
    assert.equal(MOTION_PRESET_OPTIONS.length, 4)

    for (const preset of ['turntable360', 'explodeDemo', 'clippingDemo', 'arenaCompare']) {
      const a = evaluateMotion(preset, 0.37)
      const b = evaluateMotion(preset, 0.37)
      assert.deepEqual(a, b)
      assert.ok(a.cameraPosition.every((v) => Number.isFinite(v)))
    }

    // Clamps out-of-range / NaN inputs cleanly
    const low = evaluateMotion('turntable360', -5)
    const high = evaluateMotion('turntable360', 99)
    const nanState = evaluateMotion('turntable360', Number.NaN)
    assert.equal(low.t, 0)
    assert.equal(high.t, 1)
    assert.equal(nanState.t, 0)
    assert.deepEqual(low.cameraPosition, high.cameraPosition)
  })

  it('produces clean explode, clipping, and arena curtain envelopes', () => {
    assert.equal(evaluateMotion('explodeDemo', 0).explodeFactor, 0)
    assert.ok(evaluateMotion('explodeDemo', 0.52).explodeFactor > 0.95)
    assert.equal(evaluateMotion('explodeDemo', 1).explodeFactor, 0)

    const clipMid = evaluateMotion('clippingDemo', 0.55)
    assert.equal(clipMid.clipping.enabled, true)
    assert.ok(clipMid.clipping.position < 0)

    const arenaQuarter = evaluateMotion('arenaCompare', 0.16)
    assert.ok(arenaQuarter.curtainRatio > 0.7 && arenaQuarter.curtainRatio < 0.9)
  })
})

describe('Phase 2: Semantic Parts Explode, Spatial Split & Section Plane', () => {
  it('splits a single mesh into spatial sub-parts and returns to zero drift on explode reset', () => {
    const group = new THREE.Group()
    const geo = new THREE.BoxGeometry(2, 2, 2, 4, 4, 4)
    const mat = new THREE.MeshStandardMaterial({ color: '#cccccc' })
    const mesh = new THREE.Mesh(geo, mat)
    group.add(mesh)

    const box = new THREE.Box3().setFromObject(group)
    const split = buildSpatialSplitParts(mesh, box)
    assert.ok(split && split.partMeshes.length >= 4)
    split.createdGeometries.forEach((g) => g.dispose())

    const prepared = prepareSceneParts(group, { spatialSplitSingleMesh: true })
    assert.equal(prepared.syntheticSplit, true)
    assert.ok(prepared.parts.length >= 4)

    // Explode and verify non-zero displacement, then reset to 0 and verify exact zero drift
    applyExplodeOffset(group, 0.85, 0.7)
    let movedCount = 0
    group.traverse((node) => {
      if (node.isMesh && node.position.length() > 0.05) movedCount += 1
    })
    assert.ok(movedCount >= 4)

    applyExplodeOffset(group, 0, 0.7)
    group.traverse((node) => {
      if (node.isMesh && node.userData?.basePosition) {
        assert.ok(node.position.distanceTo(node.userData.basePosition) < 1e-6)
      }
    })

    prepared.createdGeometries.forEach((g) => g.dispose())
    geo.dispose()
    mat.dispose()
  })

  it('builds valid section clipping planes with axis and invert flags', () => {
    assert.equal(createClippingPlane({ enabled: false }), null)
    const planeY = createClippingPlane({ enabled: true, axis: 'y', position: 0.4, invert: false })
    assert.equal(planeY.normal.y, -1)
    assert.ok(planeY.constant > 0)

    const planeXInv = createClippingPlane({ enabled: true, axis: 'x', position: 0.4, invert: true })
    assert.equal(planeXInv.normal.x, 1)
    assert.ok(planeXInv.constant < 0)
  })

  it('builds Tripo v2.0 mesh segmentation and part completion payloads offline', () => {
    assert.equal(normalizeTripoSegmentationModel('unknown'), 'v2.0-20260430')
    assert.throws(() => buildTripoSegmentPayload({}), (err) => err.status === 400)

    const seg = buildTripoSegmentPayload({
      taskId: 'tripo-task-abc',
      modelVersion: 'v2.0-20260430',
      granularity: 'detailed',
      splitByConnectivity: true,
    })
    assert.deepEqual(seg, {
      type: 'mesh_segmentation',
      original_model_task_id: 'tripo-task-abc',
      model_version: 'v2.0-20260430',
      segmentation_granularity: 'detailed',
      split_by_connectivity: true,
    })

    const comp = buildTripoPartCompletionPayload({ taskId: 'tripo-task-abc', partNames: ['wheel', 'chassis'] })
    assert.deepEqual(comp, {
      type: 'mesh_completion',
      original_model_task_id: 'tripo-task-abc',
      part_names: ['wheel', 'chassis'],
    })
  })
})

describe('Phase 2: 60fps MP4 Export Plan & Fallback Guard', () => {
  it('computes exact even dimensions and frame counts for 720p/1080p 30/60fps', () => {
    const plan60 = resolveVideoExportPlan({ resolution: '720p', fps: 60, durationSec: 2, preset: 'turntable360' })
    assert.equal(plan60.width, 1280)
    assert.equal(plan60.height, 720)
    assert.equal(plan60.fps, 60)
    assert.equal(plan60.totalFrames, 120)

    const plan1080 = resolveVideoExportPlan({ resolution: '1080p', fps: 30, durationSec: 4, preset: 'arenaCompare' })
    assert.equal(plan1080.width, 1920)
    assert.equal(plan1080.height, 1080)
    assert.equal(plan1080.totalFrames, 120)
  })

  it('gracefully reports unavailable WebCodecs in Node/unsupported environments', async () => {
    assert.equal(isWebCodecsMp4Supported(), false)
    await assert.rejects(
      () => exportDeterministicMp4({ stageApi: null }),
      /WebCodecs VideoEncoder is not available/i,
    )
  })
})

describe('Phase 2: 4-View QA, Auto-Orientation & SSRF Protection', () => {
  it('computes offline geometric auto-orientation for sideways and upside-down point clouds', () => {
    // Sideways broad model: wide in Z (3.0) and Y (2.0), thin in X (0.5) => should recommend +90 yaw
    const sidewaysPts = []
    for (let i = 0; i < 60; i += 1) {
      const z = -1.5 + (i / 59) * 3.0
      const y = -1.0 + ((i % 10) / 9) * 2.0
      const x = ((i % 3) - 1) * 0.25
      sidewaysPts.push([x, y, z])
    }
    const sidewaysRes = computeGeometricAutoOrientation(sidewaysPts)
    assert.equal(sidewaysRes.recommended.yawDeg, 90)
    assert.equal(sidewaysRes.metrics.needsCorrection, true)

    // Normalize orientation angles cleanly
    assert.deepEqual(normalizeOrientation({ yawDeg: 270, pitchDeg: -450, rollDeg: 360 }), {
      yawDeg: -90,
      pitchDeg: -90,
      rollDeg: 0,
    })
    const [rx, ry, rz] = orientationToRadians({ yawDeg: 90, pitchDeg: 0, rollDeg: 0 })
    assert.ok(Math.abs(ry - Math.PI / 2) < 1e-6 && rx === 0 && rz === 0)
  })

  it('blocks SSRF visionBaseUrl/apiKey overrides on 4-view QA endpoint and normalizes QA output', async () => {
    await assert.rejects(
      () => inspectFourViewQa({ fourViewDataUrl: VALID_PNG_DATA_URL, visionBaseUrl: 'https://attacker.example/steal' }),
      (err) => err.status === 400 && /visionBaseUrl/i.test(err.message),
    )
    await assert.rejects(
      () => inspectFourViewQa({ fourViewDataUrl: VALID_PNG_DATA_URL, endpoint: 'http://169.254.169.254/latest' }),
      (err) => err.status === 400,
    )

    const reqBody = buildFourViewQaRequestBody(VALID_PNG_DATA_URL, 'Bronze Mask', 'gemini-2.5-flash')
    assert.equal(reqBody.model, 'gemini-2.5-flash')
    assert.equal(reqBody.response_format.type, 'json_object')

    const normalized = normalizeFourViewQaResult({
      completenessScore: 91.4,
      textureIssues: ['Minor seam on back'],
      recommendedYawDeg: 268,
      recommendedPitchDeg: -4,
      summary: 'Strong silhouette with slight back seam.',
    })
    assert.equal(normalized.completenessScore, 91)
    assert.equal(normalized.recommendedYawDeg, -90)
    assert.equal(normalized.recommendedPitchDeg, 0)
    assert.deepEqual(normalized.textureIssues, ['Minor seam on back'])

    // Bilingual Phase 2 i18n keys exist in both en and zh
    for (const key of ['navArena', 'partsAndCut', 'exportMp4', 'qaButton', 'arenaCurtain', 'clippingSectionTitle']) {
      assert.ok(t('en', key).length > 0)
      assert.ok(t('zh', key).length > 0)
    }
  })
})

describe('Phase 2 Review Regressions (M1, M2, M3 & L1–L5)', () => {
  it('M1: updates clipping planes and part selection highlight in-place with zero geometry or material rebuild', () => {
    const group = new THREE.Group()
    const geo = new THREE.BoxGeometry(2, 2, 2, 4, 4, 4)
    const mat = new THREE.MeshStandardMaterial({ color: '#8ab4c8', emissive: '#000000', emissiveIntensity: 0 })
    const mesh = new THREE.Mesh(geo, mat)
    group.add(mesh)

    const prepared = prepareSceneParts(group, { spatialSplitSingleMesh: true })
    assert.ok(prepared.parts.length >= 4)

    // Give each sub-mesh its own cloned material with recorded base emissive (matching GeneratedGlbModel)
    const meshSnapshots = []
    group.traverse((node) => {
      if (!node.isMesh) return
      const clonedMat = mat.clone()
      clonedMat.userData = { __baseEmissiveHex: 0x000000, __baseEmissiveIntensity: 0 }
      node.material = clonedMat
      meshSnapshots.push({ node, geometryRef: node.geometry, materialRef: clonedMat })
    })

    const targetPartId = prepared.parts[0].id
    const plane1 = createClippingPlane({ enabled: true, axis: 'x', position: 0.1, invert: false })
    const plane2 = createClippingPlane({ enabled: true, axis: 'x', position: 0.45, invert: true })

    applyLiveMaterialStyling(group, { viewMode: 'solid', clippingPlane: plane1, selectedPartId: targetPartId })
    for (const snap of meshSnapshots) {
      assert.strictEqual(snap.node.geometry, snap.geometryRef, 'Geometry must never be rebuilt on clip/select')
      assert.strictEqual(snap.node.material, snap.materialRef, 'Material must be mutated in-place')
      assert.deepEqual(snap.node.material.clippingPlanes, [plane1])
      if (snap.node.userData.semanticPart === targetPartId) {
        assert.ok(snap.node.material.emissiveIntensity >= 0.38)
      } else {
        assert.equal(snap.node.material.emissiveIntensity, 0)
      }
    }

    // Drag clipping slider & clear selection — still exact same geometry/material references
    applyLiveMaterialStyling(group, { viewMode: 'solid', clippingPlane: plane2, selectedPartId: '' })
    for (const snap of meshSnapshots) {
      assert.strictEqual(snap.node.geometry, snap.geometryRef)
      assert.strictEqual(snap.node.material, snap.materialRef)
      assert.deepEqual(snap.node.material.clippingPlanes, [plane2])
      assert.equal(snap.node.material.emissiveIntensity, 0)
    }

    // Disable clipping cleanly
    applyLiveMaterialStyling(group, { viewMode: 'solid', clippingPlane: null, selectedPartId: '' })
    for (const snap of meshSnapshots) {
      assert.deepEqual(snap.node.material.clippingPlanes, [])
      snap.materialRef.dispose()
    }

    // Verify AssetStage useMemo dependency array excludes clippingPlane & selectedPartId
    const assetStageSrc = readFileSync(path.resolve('src/viewer/AssetStage.jsx'), 'utf8')
    const memoDepMatch = assetStageSrc.match(/return\s*\{[\s\S]*?createdGeometries:\s*splitGeos,\s*\}\s*\},\s*\[([^\]]+)\]/)
    assert.ok(memoDepMatch, 'GeneratedGlbModel geometry useMemo dependency list must be present')
    assert.equal(memoDepMatch[1].includes('clippingPlane'), false, 'clippingPlane must NOT be in geometry useMemo deps')
    assert.equal(memoDepMatch[1].includes('selectedPartId'), false, 'selectedPartId must NOT be in geometry useMemo deps')

    prepared.createdGeometries.forEach((g) => g.dispose())
    geo.dispose()
    mat.dispose()
  })

  it('M2: restores pre-export explode displacement on cancel/finish and auto-splits single-mesh GLB for explodeDemo', () => {
    const group = new THREE.Group()
    const geo = new THREE.BoxGeometry(2, 2, 2, 4, 4, 4)
    const mat = new THREE.MeshStandardMaterial({ color: '#cccccc' })
    const mesh = new THREE.Mesh(geo, mat)
    group.add(mesh)

    // Before split, single-mesh count is 1
    assert.equal(countObjectMeshes(group), 1)

    // Simulate prepareForPreset('explodeDemo') triggering spatial split
    const prepared = prepareSceneParts(group, { spatialSplitSingleMesh: true })
    assert.ok(countObjectMeshes(group) >= 4)

    // User had explodeFactor = 0.45 before export; export drives frames to 0.99 and then cancels
    const initialExplode = 0.45
    applyExplodeOffset(group, initialExplode, EXPLODE_MAX_DISTANCE)
    const savedPositions = []
    group.traverse((node) => {
      if (node.isMesh) savedPositions.push({ node, pos: node.position.clone() })
    })

    // Mid-export frame (t=0.52 => explodeFactor ~0.99)
    const midFrame = evaluateMotion('explodeDemo', 0.52)
    applyExplodeOffset(group, midFrame.explodeFactor, EXPLODE_MAX_DISTANCE)
    assert.ok(savedPositions.some(({ node, pos }) => node.position.distanceTo(pos) > 0.1))

    // Restore on cancel/finish back to initialExplode (0.45)
    applyExplodeOffset(group, initialExplode, EXPLODE_MAX_DISTANCE)
    for (const { node, pos } of savedPositions) {
      assert.ok(node.position.distanceTo(pos) < 1e-6, 'Post-export explode displacement must match pre-export state')
    }

    // Verify videoExporter invokes prepareForPreset and AssetStage restores explodeFactor + clears ref on unmount
    const exporterSrc = readFileSync(path.resolve('src/lib/videoExporter.js'), 'utf8')
    const assetStageSrc = readFileSync(path.resolve('src/viewer/AssetStage.jsx'), 'utf8')
    assert.ok(exporterSrc.includes('stageApi.prepareForPreset'), 'videoExporter must invoke prepareForPreset')
    assert.ok(assetStageSrc.includes('onObjectReady?.(null)'), 'GeneratedGlbModel unmount must clear glbObjectRef')
    assert.ok(assetStageSrc.includes('saved?.explodeFactor'), 'restoreCameraState must restore explodeFactor')

    prepared.createdGeometries.forEach((g) => g.dispose())
    geo.dispose()
    mat.dispose()
  })

  it('M3: resets FourViewQaPanel on model switch and guards stale/aborted async Vision QA callbacks', () => {
    // Runtime verification of stale/aborted/cross-model guard
    assert.equal(isStaleQaResponse({ mounted: true, aborted: false, activeRequestId: 2, requestId: 2, activeAssetKey: 'cell-b', requestAssetKey: 'cell-b' }), false)
    assert.equal(isStaleQaResponse({ mounted: true, aborted: false, activeRequestId: 2, requestId: 2, activeAssetKey: 'cell-b', requestAssetKey: 'cell-a' }), true, 'Cross-model response must be rejected')
    assert.equal(isStaleQaResponse({ mounted: true, aborted: true, activeRequestId: 2, requestId: 2, activeAssetKey: 'cell-a', requestAssetKey: 'cell-a' }), true, 'Aborted response must be rejected')
    assert.equal(isStaleQaResponse({ mounted: false, aborted: false, activeRequestId: 2, requestId: 2, activeAssetKey: 'cell-a', requestAssetKey: 'cell-a' }), true, 'Unmounted response must be rejected')
    assert.equal(isStaleQaResponse({ mounted: true, aborted: false, activeRequestId: 3, requestId: 2, activeAssetKey: 'cell-a', requestAssetKey: 'cell-a' }), true, 'Superseded requestId must be rejected')

    const centerStageSrc = readFileSync(path.resolve('src/components/CenterStage.jsx'), 'utf8')
    const qaPanelSrc = readFileSync(path.resolve('src/components/FourViewQaPanel.jsx'), 'utf8')

    // CenterStage binds key={selectedCell} and assetKey={selectedCell} on FourViewQaPanel
    assert.match(centerStageSrc, /<FourViewQaPanel[\s\S]*?key=\{selectedCell\}[\s\S]*?assetKey=\{selectedCell\}/)

    // FourViewQaPanel aborts in-flight Vision QA requests and rejects stale asset/request callbacks
    assert.ok(qaPanelSrc.includes('new AbortController()'))
    assert.ok(qaPanelSrc.includes('isStaleQaResponse'))
    assert.ok(qaPanelSrc.includes('signal: controller.signal'))
    assert.ok(qaPanelSrc.includes('fourView?.assetKey === requestAssetKey'))
  })

  it('L1/L4/L5: filters NaN vertices, uses localCenter for split radial vectors, and skips proxy for loopback Vision URLs', () => {
    // L1: Point cloud containing NaN & Infinity coordinates must still produce finite scores
    const noisyPts = [
      [Number.NaN, 0, 0],
      [0, Number.POSITIVE_INFINITY, 0],
      [-1, -1, -1],
      [1, -1, -1],
      [-1, 1, -1],
      [1, 1, -1],
      [-1, -1, 1],
      [1, -1, 1],
      [-1, 1, 1],
      [1, 1, 1],
    ]
    const geoRes = computeGeometricAutoOrientation(noisyPts)
    assert.equal(geoRes.metrics.sampleCount, 8)
    assert.ok(Number.isFinite(geoRes.metrics.symmetryScore))
    assert.ok(Number.isFinite(geoRes.metrics.stabilityScore))

    // L4: Offset mesh radial directions stay symmetric around localCenter (not skewed by root offset)
    const offsetGeo = new THREE.BoxGeometry(2, 2, 2, 4, 4, 4)
    const offsetMat = new THREE.MeshStandardMaterial()
    const offsetMesh = new THREE.Mesh(offsetGeo, offsetMat)
    offsetMesh.position.set(50, -30, 20)
    const outerBox = new THREE.Box3().setFromObject(offsetMesh)
    const split = buildSpatialSplitParts(offsetMesh, outerBox)
    const leftPart = split.partMeshes.find((m) => m.userData.semanticPart === 'part-left-wing')
    const rightPart = split.partMeshes.find((m) => m.userData.semanticPart === 'part-right-wing')
    assert.ok(leftPart && rightPart)
    assert.ok(leftPart.userData.explodeDirection.x < -0.5, 'Left wing must explode along -X in local space')
    assert.ok(rightPart.userData.explodeDirection.x > 0.5, 'Right wing must explode along +X in local space')
    split.createdGeometries.forEach((g) => g.dispose())
    offsetGeo.dispose()
    offsetMat.dispose()

    // L5: Local loopback Vision endpoints bypass outbound proxy while remote HTTPS endpoints use proxy
    assert.equal(shouldUseProxyForVisionUrl('http://127.0.0.1:11434/v1/chat/completions'), false)
    assert.equal(shouldUseProxyForVisionUrl('http://localhost:8000/v1/chat/completions'), false)
    assert.equal(shouldUseProxyForVisionUrl('https://api.openai.com/v1/chat/completions'), true)
  })

  it('M1-R2 & L1-R2: polls Tripo segmentation with (taskId, provider) order and gates arena curtain track to arenaCompare', () => {
    const centerStageSrc = readFileSync(path.resolve('src/components/CenterStage.jsx'), 'utf8')
    const arenaStageSrc = readFileSync(path.resolve('src/viewer/ArenaCompareStage.jsx'), 'utf8')

    // M1-R2: waitFor3dModel signature is (taskId, provider, onStatus) — must pass task.taskId first, 'tripo' second
    assert.match(centerStageSrc, /waitFor3dModel\(\s*task\.taskId\s*,\s*['"]tripo['"]/)
    assert.doesNotMatch(centerStageSrc, /waitFor3dModel\(\s*['"]tripo['"]\s*,\s*task\.taskId/)

    // L1-R2: Only arenaCompare preset enables curtain mode override in ArenaDualRenderer
    assert.match(arenaStageSrc, /frameState\?\.preset\s*===\s*['"]arenaCompare['"]\s*&&\s*Number\.isFinite\(frameState\?\.curtainRatio\)/)
  })
})
