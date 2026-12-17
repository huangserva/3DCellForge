import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { getModelExtension, validateModelBuffer } from '../server/model-store.mjs'
import {
  assertNoClientLocalGpuOverride,
  probeLocalGpuHealth,
  validateLocalGpuBridgeUrl,
} from '../server/providers/local-gpu-common.mjs'
import { buildLocalSharpPayload, createLocalSharpTask } from '../server/providers/local-sharp.mjs'
import { buildLocalTrellis2Payload, createLocalTrellis2Task } from '../server/providers/local-trellis2.mjs'
import { t } from '../src/i18n/messages.js'
import { getModelQuality } from '../src/lib/modelQuality.js'
import {
  buildCompletedGenerationRecord,
  formatSplatCount,
  inferAssetFormat,
  inferSplatFileType,
  isImmediateGenerationReady,
  isSplatUrl,
  isSupported3dFileName,
} from '../src/lib/splatUtils.js'

// Valid 1x1 PNG data URL (meets server parseDataUrl minimum size)
const PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])
const VALID_PNG_DATA_URL = `data:image/png;base64,${Buffer.concat([PNG_HEADER, Buffer.alloc(1024, 7)]).toString('base64')}`

function makeMinimalGlbBuffer() {
  const jsonBytes = Buffer.from(JSON.stringify({ asset: { version: '2.0' } }), 'utf8')
  const pad = (4 - (jsonBytes.length % 4)) % 4
  const chunk = Buffer.concat([jsonBytes, Buffer.alloc(pad, 0x20)])
  const header = Buffer.alloc(12)
  header.write('glTF', 0, 'ascii')
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(12 + 8 + chunk.length, 8)
  const chunkHeader = Buffer.alloc(8)
  chunkHeader.writeUInt32LE(chunk.length, 0)
  chunkHeader.writeUInt32LE(0x4e4f534a, 4)
  return Buffer.concat([header, chunkHeader, chunk])
}

describe('Phase 3: Built-in 3DGS Splat Assets & Format Validation', () => {
  it('ships compact valid 32-byte-aligned .splat demo assets seeded into catalog', () => {
    const bioPath = path.resolve('public/generated-models/sharp-biocell-gs.splat')
    const crystalPath = path.resolve('public/generated-models/sharp-crystal-sculpture-gs.splat')

    for (const filePath of [bioPath, crystalPath]) {
      const size = statSync(filePath).size
      assert.ok(size >= 32_000 && size <= 500_000, `Demo splat ${filePath} should be compact (${size} B)`)
      assert.equal(size % 32, 0, 'SPLAT binary must be 32-byte aligned')
      validateModelBuffer(readFileSync(filePath), 'splat')
    }

    const cellDataSrc = readFileSync(path.resolve('src/domain/cellData.js'), 'utf8')
    assert.ok(cellDataSrc.includes("id: 'sharp-biocell-gs'"))
    assert.ok(cellDataSrc.includes("id: 'sharp-crystal-gs'"))
    assert.ok(cellDataSrc.includes('/generated-models/sharp-biocell-gs.splat'))
    assert.ok(cellDataSrc.includes('/generated-models/sharp-crystal-sculpture-gs.splat'))
  })

  it('recognizes and validates .splat, .spz, .ply, and .ksplat alongside .glb/.gltf', () => {
    assert.equal(getModelExtension('scene.splat'), 'splat')
    assert.equal(getModelExtension('scene.spz'), 'spz')
    assert.equal(getModelExtension('scene.ply'), 'ply')
    assert.equal(getModelExtension('scene.ksplat'), 'ksplat')
    assert.equal(isSplatUrl('/generated-models/sharp-biocell-gs.splat'), true)
    assert.equal(isSplatUrl('/generated-models/tripo-plant-cell-test.glb'), false)
    assert.equal(inferAssetFormat('foo.spz'), '3dgs')
    assert.equal(inferSplatFileType('foo.ply'), 'ply')
    assert.equal(formatSplatCount(7200), '7.2K')
    assert.equal(isSupported3dFileName('demo.spz'), true)
    assert.equal(isSupported3dFileName('demo.ply'), true)
    assert.equal(isSupported3dFileName('demo.splat'), true)
    assert.equal(isSupported3dFileName('demo.glb'), true)
    assert.equal(isSupported3dFileName('photo.png'), false)

    // Valid headers pass; malformed buffers throw 400
    validateModelBuffer(Buffer.alloc(64, 1), 'splat')
    validateModelBuffer(Buffer.concat([Buffer.from([0x1f, 0x8b]), Buffer.alloc(64, 2)]), 'spz')
    validateModelBuffer(Buffer.from('ply\nformat ascii 1.0\nend_header\n0 0 0\n', 'ascii'), 'ply')

    assert.throws(() => validateModelBuffer(Buffer.alloc(45, 1), 'splat'), (err) => err.status === 400)
    assert.throws(() => validateModelBuffer(Buffer.alloc(64, 0), 'spz'), (err) => err.status === 400)
    assert.throws(() => validateModelBuffer(Buffer.alloc(64, 65), 'ply'), (err) => err.status === 400)
  })
})

describe('Phase 3: Local 4090 GPU Bridge SSRF Guard & Offline Provider Contracts', () => {
  it('blocks client-supplied bridgeUrl/endpoint/token overrides and untrusted external hosts (SSRF red line)', () => {
    assert.throws(
      () => assertNoClientLocalGpuOverride({ bridgeUrl: 'http://169.254.169.254/latest' }),
      (err) => err.status === 400 && /bridgeUrl/i.test(err.message),
    )
    assert.throws(
      () => buildLocalTrellis2Payload({ imageDataUrl: VALID_PNG_DATA_URL, endpoint: 'https://evil.example' }),
      (err) => err.status === 400,
    )
    assert.throws(
      () => buildLocalSharpPayload({ imageDataUrl: VALID_PNG_DATA_URL, localGpuUrl: 'http://10.0.0.1:8090' }),
      (err) => err.status === 400,
    )

    // Server allowlist validation
    assert.equal(validateLocalGpuBridgeUrl('http://127.0.0.1:8090/', ''), 'http://127.0.0.1:8090')
    assert.equal(validateLocalGpuBridgeUrl('http://localhost:8090', ''), 'http://localhost:8090')
    assert.throws(() => validateLocalGpuBridgeUrl('http://169.254.169.254/latest', '169.254.169.254'), (err) => err.status === 403)
    assert.throws(() => validateLocalGpuBridgeUrl('https://attacker.example:8090', ''), (err) => err.status === 403)
    assert.equal(validateLocalGpuBridgeUrl('http://gpu-box.local:8090', 'gpu-box.local'), 'http://gpu-box.local:8090')
  })

  it('probes /api/local-gpu/health online and degrades gracefully when bridge is offline', async () => {
    const online = await probeLocalGpuHealth({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          online: true,
          gpu_name: 'NVIDIA GeForce RTX 4090',
          vram_total_mb: 24564,
          vram_used_mb: 3200,
          vram_free_mb: 21364,
          busy: false,
          engines: {
            trellis2: { available: true, mode: 'ready', min_vram_mb: 16384 },
            sharp: { available: true, mode: 'ready', min_vram_mb: 4096 },
          },
        }),
      }),
    })
    assert.equal(online.online, true)
    assert.equal(online.gpuName, 'NVIDIA GeForce RTX 4090')
    assert.equal(online.vramFreeMb, 21364)
    assert.equal(online.engines.trellis2.available, true)
    assert.equal(online.engines.sharp.available, true)

    const offline = await probeLocalGpuHealth({
      fetchImpl: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:8090')
      },
    })
    assert.equal(offline.online, false)
    assert.equal(offline.code, 'local_gpu_offline')
    assert.ok(offline.startupHint.includes('start_bridge.sh'))
  })

  it('executes offline TRELLIS.2 (GLB) and Apple SHARP (3DGS .splat) contracts end-to-end with mock bridge', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), '3dcf-phase3-test-'))
    try {
      const fakeGlbB64 = makeMinimalGlbBuffer().toString('base64')
      const trellisRes = await createLocalTrellis2Task(
        { imageDataUrl: VALID_PNG_DATA_URL, resolution: '1024', prompt: 'test cell' },
        {
          modelDir: tmpDir,
          optimize: false,
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              task_id: 'trellis2-mock-01',
              status: 'success',
              glb_base64: fakeGlbB64,
              elapsed_ms: 4200,
            }),
          }),
        },
      )
      assert.equal(trellisRes.provider, 'local-trellis2')
      assert.equal(trellisRes.status, 'success')
      assert.equal(trellisRes.assetFormat, 'glb')
      assert.match(trellisRes.modelUrl, /\.glb$/)

      const fakeSplatB64 = Buffer.alloc(32 * 16, 42).toString('base64')
      const sharpRes = await createLocalSharpTask(
        { imageDataUrl: VALID_PNG_DATA_URL, outputFormat: 'splat' },
        {
          modelDir: tmpDir,
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              task_id: 'sharp-mock-01',
              status: 'success',
              output_format: 'splat',
              splat_count: 16,
              splat_base64: fakeSplatB64,
              elapsed_ms: 680,
            }),
          }),
        },
      )
      assert.equal(sharpRes.provider, 'local-sharp')
      assert.equal(sharpRes.status, 'success')
      assert.equal(sharpRes.assetFormat, '3dgs')
      assert.equal(sharpRes.splatCount, 16)
      assert.match(sharpRes.modelUrl, /\.splat$/)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('Phase 3: Spark.js Disposal, Quality Scoring & Bilingual i18n', () => {
  it('scores 3DGS assets properly, cleans up Spark.js resources, and provides bilingual keys', () => {
    const bioCell = {
      id: 'sharp-biocell-gs',
      name: 'SHARP BioCell 3DGS',
      custom: true,
      generation: {
        provider: 'local-sharp',
        status: 'success',
        assetFormat: '3dgs',
        modelUrl: '/generated-models/sharp-biocell-gs.splat',
        fileBytes: 230400,
        splatCount: 7200,
      },
    }
    const quality = getModelQuality(bioCell, { assetFormat: '3dgs', splatCount: 7200, fileBytes: 230400 }, [])
    assert.equal(quality.is3dgs, true)
    assert.equal(quality.splatCount, 7200)
    assert.ok(quality.score >= 80)

    const splatSrc = readFileSync(path.resolve('src/viewer/SplatAsset.jsx'), 'utf8')
    assert.ok(splatSrc.includes('spark.dispose()'), 'SparkRendererHost must dispose SparkRenderer on unmount')
    assert.ok(splatSrc.includes('splatMesh.dispose()'), 'GaussianSplatModel must dispose SplatMesh on unmount')

    const arenaSrc = readFileSync(path.resolve('src/viewer/ArenaCompareStage.jsx'), 'utf8')
    assert.ok(arenaSrc.includes('LazySplatStageBundle'), 'Arena must support GLB vs 3DGS via lazy Spark.js bundle')

    for (const key of ['localGpuTitle', 'localGpuOffline', 'localGpuOnline', 'statSplats', 'addImageGlbSplat', 'mix3dgsOff']) {
      assert.ok(t('en', key).length > 0)
      assert.ok(t('zh', key).length > 0)
    }
  })

  it('M1/L4: pairs SparkRenderer & SplatMesh create/dispose strictly inside useEffect without useMemo or volatile callback deps, and code-splits Spark.js', () => {
    const splatSrc = readFileSync(path.resolve('src/viewer/SplatAsset.jsx'), 'utf8')
    assert.equal(splatSrc.includes('useMemo'), false, 'SplatAsset must NOT allocate GPU resources inside useMemo')
    assert.match(splatSrc, /new SparkRenderer\(\{ renderer: gl \}\)[\s\S]*?spark\.dispose\(\)[\s\S]*?\}, \[gl\]\)/)
    assert.match(splatSrc, /new SplatMesh\(\{ url, fileType \}\)[\s\S]*?splatMesh\.dispose\(\)[\s\S]*?\}, \[fileType, url\]\)/)
    assert.ok(splatSrc.includes('optionsRef.current'), 'Volatile callbacks must be forwarded via ref')

    const assetStageSrc = readFileSync(path.resolve('src/viewer/AssetStage.jsx'), 'utf8')
    const arenaSrc = readFileSync(path.resolve('src/viewer/ArenaCompareStage.jsx'), 'utf8')
    assert.ok(assetStageSrc.includes("lazy(() => import('./SplatAsset.jsx'))"))
    assert.ok(arenaSrc.includes("lazy(() => import('./SplatAsset.jsx'))"))
  })

  it('M3/L1/L3: fast-paths synchronous local 4090 results preserving assetFormat/splatCount, guards local status endpoint, and isolates 3DGS UI controls', () => {
    // M3 synchronous fast-path & field preservation
    const syncSharpTask = {
      taskId: 'sharp-sync-01',
      status: 'success',
      assetFormat: '3dgs',
      splatCount: 9140,
      fileBytes: 292480,
      modelUrl: '/api/3d/local-model/sharp-sync-01.splat',
    }
    assert.equal(isImmediateGenerationReady(syncSharpTask), true)
    assert.equal(isImmediateGenerationReady({ taskId: 'rodin-1', status: 'queued', modelUrl: '' }), false)

    const record = buildCompletedGenerationRecord({}, {
      provider: 'local-sharp',
      requestedProvider: 'local-sharp',
      task: syncSharpTask,
      finalStatus: syncSharpTask,
      label: '4090 · SHARP 3DGS',
    })
    assert.equal(record.assetFormat, '3dgs')
    assert.equal(record.splatCount, 9140)
    assert.equal(record.fileBytes, 292480)
    assert.match(record.message, /3DGS splat loaded/i)

    // M3: GET /api/3d/status enforces assertLocalDiagnosticsRequest for local-trellis2 & local-sharp
    const serverSrc = readFileSync(path.resolve('server.mjs'), 'utf8')
    assert.match(
      serverSrc,
      /url\.pathname\.startsWith\('\/api\/3d\/status\/'\)[\s\S]*?provider === 'local-trellis2' \|\| provider === 'local-sharp'[\s\S]*?assertLocalDiagnosticsRequest\(request\)/,
    )

    // M3: App.jsx skips waitFor3dModel when isImmediateGenerationReady(task) is true
    const appSrc = readFileSync(path.resolve('src/App.jsx'), 'utf8')
    assert.ok(appSrc.includes('if (!isImmediateGenerationReady(task))'))

    // L1 & L3: CenterStage hides Parts/Cut for 3DGS, uses raw download link for 3DGS, and keys hybridSplatState by selectedCell
    const centerSrc = readFileSync(path.resolve('src/components/CenterStage.jsx'), 'utf8')
    assert.ok(centerSrc.includes('!demoMode && !is3dgsAsset'))
    assert.ok(centerSrc.includes('className="stage-export-link"'))
    assert.ok(centerSrc.includes('hybridSplatState.cellId === selectedCell'))
  })
})
