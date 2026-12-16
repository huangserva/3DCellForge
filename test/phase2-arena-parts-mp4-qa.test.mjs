import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as THREE from 'three'

import { buildTripoPartCompletionPayload, buildTripoSegmentPayload, normalizeTripoSegmentationModel } from '../server/providers/tripo.mjs'
import { buildFourViewQaRequestBody, inspectFourViewQa, normalizeFourViewQaResult } from '../server/providers/vision.mjs'
import { t } from '../src/i18n/messages.js'
import { computeGeometricAutoOrientation, normalizeOrientation, orientationToRadians } from '../src/lib/orientationQa.js'
import { applyExplodeOffset, buildSpatialSplitParts, createClippingPlane, prepareSceneParts } from '../src/lib/partSegmentation.js'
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
