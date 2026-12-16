import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { optimizeGlbBuffer } from '../server/glb-optimizer.mjs'
import { saveLocalModel } from '../server/model-store.mjs'
import { buildFalInput, FAL_MODEL_DEFINITIONS, normalizeFalModelId } from '../server/providers/fal.mjs'
import { buildRodinTaskSpec } from '../server/providers/rodin.mjs'
import { buildTripoTaskPayload, normalizeTripoModelVersion } from '../server/providers/tripo.mjs'
import { buildVisionRequestBody, analyzeAssetImage, assertNoClientVisionOverride, resolveVisionConfig, sanitizeVisionRaw } from '../server/providers/vision.mjs'
import { createTaskStore } from '../server/task-store.mjs'
import { MAX_CUSTOM_MODELS } from '../src/config/appConfig.js'
import { normalizeSettings } from '../src/domain/settingsSchema.js'
import { reconcilePersistedTasks, recoverAndResumePersistedTasks } from '../src/domain/taskRecovery.js'
import { t } from '../src/i18n/messages.js'
import { cacheModelSceneMetrics, extractSceneMetrics, getCachedModelSceneMetrics, getModelQuality, registerModelFileBytes } from '../src/lib/modelQuality.js'
import { resolvePostFxActive } from '../src/viewer/viewerPresets.js'

const VALID_PNG_DATA_URL = `data:image/png;base64,${Buffer.alloc(2048, 7).toString('base64')}`

describe('Phase 1: GLB optimization & fallback safety', () => {
  it('safely falls back to original GLB when optimizer throws or receives non-decodable GLB', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), '3dcellforge-m2-'))
    const dummyGlb = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(128, 1)])

    try {
      const optResult = await optimizeGlbBuffer(dummyGlb)
      assert.equal(optResult.fallback, true)
      assert.equal(optResult.buffer, dummyGlb)

      const saved = await saveLocalModel('fallback-test', dummyGlb, 'glb', {
        modelDir: tempDir,
        optimize: true,
        optimizer: async () => {
          throw new Error('simulated optimizer crash')
        },
      })

      assert.equal(saved.optimization.fallback, true)
      assert.equal(saved.fileBytes, dummyGlb.length)
      const persisted = await readFile(saved.filePath)
      assert.deepEqual(persisted, dummyGlb)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('keeps compressed built-in demo GLBs valid and under 5 MB each', async () => {
    for (const name of ['tripo-plant-cell-test.glb', 'tripo-epithelial-cell-test.glb']) {
      const filePath = path.resolve('public/generated-models', name)
      const info = await stat(filePath)
      const header = (await readFile(filePath)).subarray(0, 4).toString('ascii')
      assert.equal(header, 'glTF')
      assert.ok(info.size < 5_000_000, `${name} should be < 5MB after compression, got ${info.size}`)
    }
  })
})

describe('Phase 1: 2026 provider contracts (offline)', () => {
  it('exposes all 6 updated 2026 Fal endpoints and builds valid inputs', () => {
    const ids = FAL_MODEL_DEFINITIONS.map((m) => m.id)
    assert.deepEqual(ids, [
      'fal-ai/trellis-2',
      'fal-ai/hunyuan-3d/v3.1/pro/image-to-3d',
      'fal-ai/hyper3d/rodin/v2.5',
      'tripo3d/h3.5/image-to-3d',
      'tripo3d/p2/image-to-3d',
      'fal-ai/sam-3/3d-objects',
    ])

    assert.equal(normalizeFalModelId('fal-ai/hunyuan3d/v2'), 'fal-ai/hunyuan-3d/v3.1/pro/image-to-3d')
    assert.equal(normalizeFalModelId('fal-ai/trellis'), 'fal-ai/trellis-2')

    const rodinMulti = buildFalInput('fal-ai/hyper3d/rodin/v2.5', ['https://a.test/1.png', 'https://a.test/2.png'], { prompt: 'supercar' })
    assert.deepEqual(rodinMulti.input_image_urls, ['https://a.test/1.png', 'https://a.test/2.png'])
    assert.equal(rodinMulti.condition_mode, 'concat')
    assert.equal(rodinMulti.tier, 'Gen-2.5')

    const samInput = buildFalInput('fal-ai/sam-3/3d-objects', 'https://a.test/photo.jpg', { prompt: 'bronze mask' })
    assert.equal(samInput.image_url, 'https://a.test/photo.jpg')
    assert.equal(samInput.prompt, 'bronze mask')
  })

  it('supports Tripo H3.5 flagship default and P2 native quad payload', () => {
    assert.equal(normalizeTripoModelVersion(''), 'v3.5-20261108')
    assert.equal(normalizeTripoModelVersion('P2'), 'P2-20260801')

    const h35 = buildTripoTaskPayload({ file: { type: 'png', object: { bucket: 'b', key: 'k' } } })
    assert.equal(h35.model_version, 'v3.5-20261108')
    assert.equal(h35.pbr, true)
    assert.equal(h35.quad, undefined)

    const p2 = buildTripoTaskPayload({ file: { type: 'png', object: { bucket: 'b', key: 'k' } }, modelVersion: 'P2-20260801' })
    assert.equal(p2.model_version, 'P2-20260801')
    assert.equal(p2.quad, true)
  })

  it('supports Rodin Gen-2.5 and multi-view images[] contract', () => {
    const single = buildRodinTaskSpec({ imageDataUrl: VALID_PNG_DATA_URL, fileName: 'front.png' })
    assert.equal(single.images.length, 1)
    assert.equal(single.fields.tier, 'Gen-2.5')
    assert.equal(single.fields.condition_mode, undefined)

    const multi = buildRodinTaskSpec({
      images: [VALID_PNG_DATA_URL, VALID_PNG_DATA_URL, VALID_PNG_DATA_URL],
      conditionMode: 'concat',
      prompt: 'carrier',
    })
    assert.equal(multi.images.length, 3)
    assert.equal(multi.fields.condition_mode, 'concat')
    assert.equal(multi.fields.prompt, 'carrier')
  })

  it('allows arbitrary OpenAI-compatible vision endpoints and models', () => {
    const cfg = resolveVisionConfig({
      provider: 'gemini-compat',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      model: 'gemini-2.5-flash',
      apiKey: 'dummy-test-token',
    })

    assert.equal(cfg.configured, true)
    assert.equal(cfg.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai')
    assert.equal(cfg.model, 'gemini-2.5-flash')

    const body = buildVisionRequestBody(VALID_PNG_DATA_URL, 'mask.png', cfg.model)
    assert.equal(body.model, 'gemini-2.5-flash')
    assert.equal(body.response_format.type, 'json_object')
  })

  it('rejects client-supplied visionBaseUrl/apiKey overrides to prevent SSRF & key exfiltration (H1/L1)', async () => {
    assert.throws(
      () => assertNoClientVisionOverride({ visionBaseUrl: 'https://attacker.example/steal' }),
      (err) => err.status === 400 && /not allowed/i.test(err.message),
    )
    assert.throws(
      () => assertNoClientVisionOverride({ apiBase: 'http://127.0.0.1:9999' }),
      (err) => err.status === 400,
    )
    await assert.rejects(
      () => analyzeAssetImage({ imageDataUrl: VALID_PNG_DATA_URL, visionBaseUrl: 'https://evil.example/v1' }),
      (err) => err.status === 400 && /visionBaseUrl/i.test(err.message),
    )

    const sanitized = sanitizeVisionRaw({ Authorization: 'Bearer secret', apiKey: 'sk-leak', api_key: 'sk-leak2', safe: 'ok' })
    assert.equal(sanitized.Authorization, '[secret omitted]')
    assert.equal(sanitized.apiKey, '[secret omitted]')
    assert.equal(sanitized.api_key, '[secret omitted]')
    assert.equal(sanitized.safe, 'ok')
  })
})

describe('Phase 1: Task persistence recovery & single-pass scene metrics', () => {
  it('persists tasks atomically across store restarts and strips large base64 payloads', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), '3dcellforge-tasks-'))
    const storePath = path.join(tempDir, 'tasks.json')

    try {
      const storeA = createTaskStore(storePath)
      await storeA.upsertTask({
        taskId: 'task-running-1',
        provider: 'rodin',
        status: 'running',
        progress: 42,
        imageDataUrl: 'data:image/png;base64,SHOULD_BE_STRIPPED',
      })
      await storeA.upsertTask({
        taskId: 'task-done-2',
        provider: 'tripo',
        status: 'success',
        progress: 100,
        modelUrl: '/api/3d/local-model/task-done-2.glb',
      })

      // Simulate server/page restart with a fresh store instance
      const storeB = createTaskStore(storePath)
      const activeTasks = await storeB.listTasks({ activeOnly: true })
      assert.equal(activeTasks.length, 1)
      assert.equal(activeTasks[0].taskId, 'task-running-1')
      assert.equal(activeTasks[0].imageDataUrl, undefined)

      await storeB.upsertTask({
        taskId: 'task-running-1',
        status: 'success',
        progress: 100,
        modelUrl: '/api/3d/local-model/task-running-1.glb',
      })

      const activeAfterFinish = await storeB.listTasks({ activeOnly: true })
      assert.equal(activeAfterFinish.length, 0)
      const restored = await storeB.getTask('task-running-1')
      assert.equal(restored.modelUrl, '/api/3d/local-model/task-running-1.glb')
      assert.equal(await storeB.deleteTask('task-done-2'), true)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('extracts scene metrics directly without extra network fetch', () => {
    const fakeTexture = { id: 'tex-1' }
    const fakeMaterial = { map: fakeTexture, normalMap: { id: 'tex-2' } }
    const fakeScene = {
      traverse(callback) {
        callback({ isMesh: false })
        callback({
          isMesh: true,
          geometry: { index: { count: 30000 }, attributes: { position: { count: 15000 } } },
          material: fakeMaterial,
        })
      },
    }

    registerModelFileBytes('/generated-models/test.glb', 3_500_000)
    const metrics = extractSceneMetrics(fakeScene, 3_500_000)
    cacheModelSceneMetrics('/generated-models/test.glb', metrics)

    assert.equal(metrics.triangleCount, 10000)
    assert.equal(metrics.textureCount, 2)
    assert.equal(metrics.meshCount, 1)
    assert.deepEqual(getCachedModelSceneMetrics('/generated-models/test.glb'), metrics)

    const quality = getModelQuality(
      { id: 'c1', custom: true, generation: { provider: 'tripo', status: 'success', modelUrl: '/generated-models/test.glb' } },
      metrics,
      [],
    )
    assert.equal(quality.fileBytes, 3_500_000)
    assert.ok(quality.score >= 75)
  })

  it('migrates legacy settings, removes 8-asset cap, and resolves bilingual i18n keys', () => {
    const migrated = normalizeSettings({
      settingsVersion: 5,
      falModelId: 'fal-ai/hunyuan3d/v2',
      language: 'zh',
    })
    assert.equal(migrated.falModelId, 'fal-ai/hunyuan-3d/v3.1/pro/image-to-3d')
    assert.equal(migrated.environmentPreset, 'studio')
    assert.equal(migrated.postFxEnabled, true)
    assert.equal(migrated.rendererBackend, 'webgl2')
    assert.equal(migrated.tripoModelVersion, 'v3.5-20261108')
    assert.ok(MAX_CUSTOM_MODELS >= 100)
    assert.equal(t('zh', 'modelLibrary'), '模型库')
    assert.equal(t('en', 'modelLibrary'), 'Model Library')
  })

  it('synchronously triggers polling on persisted active tasks under React 19 async batching (M1)', async () => {
    let stateCells = [
      {
        id: 'cell-active-1',
        name: 'Bronze Mask',
        custom: true,
        generation: { provider: 'rodin', status: 'processing', taskId: 'rodin-task-99', progress: 10, modelUrl: '' },
      },
    ]

    const polled = []
    const resumedIds = new Set()

    const outcome = await recoverAndResumePersistedTasks({
      getCurrentCells: () => stateCells,
      applyCells: (next) => {
        // Simulate React 19 deferred state commit (async microtask)
        queueMicrotask(() => { stateCells = next })
      },
      updateCellGeneration: (cellId, patchFn) => {
        stateCells = stateCells.map((cell) => (cell.id === cellId ? { ...cell, generation: patchFn(cell.generation) } : cell))
      },
      listTasks: async () => ({
        tasks: [{ taskId: 'rodin-task-99', provider: 'rodin', status: 'running', progress: 55 }],
      }),
      waitForModel: async (taskId, provider, onProgress) => {
        polled.push({ taskId, provider })
        onProgress({ status: 'running', progress: 80 })
        return { status: 'success', modelUrl: '/api/3d/local-model/rodin-task-99.glb', fileBytes: 2_400_000 }
      },
      getProviderLabel: () => 'Hyper3D',
      resumedTaskIds: resumedIds,
    })

    // Wait a tick for the fire-and-forget waitForModel promise chain to settle
    await new Promise((resolve) => setTimeout(resolve, 10))

    assert.equal(outcome.resumedCount, 1)
    assert.equal(polled.length, 1)
    assert.deepEqual(polled[0], { taskId: 'rodin-task-99', provider: 'rodin' })
    assert.equal(stateCells[0].generation.status, 'success')
    assert.equal(stateCells[0].generation.modelUrl, '/api/3d/local-model/rodin-task-99.glb')
    assert.equal(stateCells[0].generation.fileBytes, 2_400_000)

    // Reconciling directly is pure and does not mutate input array
    const pure = reconcilePersistedTasks(stateCells, [{ taskId: 'rodin-task-99', status: 'success', modelUrl: '/api/3d/local-model/rodin-task-99.glb', fileBytes: 2_400_000 }])
    assert.equal(pure.pendingToResume.length, 0)
  })

  it('disables PostFx cleanly on fallback so native ACES tone mapping is restored (M3)', () => {
    assert.equal(resolvePostFxActive({ enabled: true, rendererBackend: 'webgl2', hasValidContext: true, failedKey: '', currentResetKey: 'm1-balanced' }), true)
    assert.equal(resolvePostFxActive({ enabled: true, rendererBackend: 'webgl2', hasValidContext: true, failedKey: 'm1-balanced', currentResetKey: 'm1-balanced' }), false)
    assert.equal(resolvePostFxActive({ enabled: true, rendererBackend: 'webgl2', hasValidContext: true, failedKey: 'm1-balanced', currentResetKey: 'm2-balanced' }), true)
    assert.equal(resolvePostFxActive({ enabled: true, rendererBackend: 'webgpu', hasValidContext: true, failedKey: '', currentResetKey: 'm1-balanced' }), false)
  })
})
