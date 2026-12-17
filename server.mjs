import http from 'node:http'
import { API_HOST, API_PORT, FAL_API_KEY, GLB_OPTIMIZE_ENABLED, HUNYUAN_API_BASE, MESHY_API_KEY, RODIN_API_KEY, TRIPO_API_KEY } from './server/config.mjs'
import { assertLocalDiagnosticsRequest, readJsonBody, sendJson, setCorsHeaders } from './server/http-utils.mjs'
import { createRequestId, logEvent, readRecentLogs, summarizeError, summarizePayload } from './server/logger.mjs'
import { importLocalModel, proxyModel, serveLocalModel } from './server/model-store.mjs'
import { deletePersistedTask, listPersistedTasks, upsertPersistedTask } from './server/task-store.mjs'
import { createFalTask, getFalHealth, getFalTask } from './server/providers/fal.mjs'
import { createHunyuanTask, getHunyuanHealth, getHunyuanTask } from './server/providers/hunyuan.mjs'
import { createMeshyTask, getMeshyHealth, getMeshyTask } from './server/providers/meshy.mjs'
import { probeLocalGpuHealth } from './server/providers/local-gpu-common.mjs'
import { createLocalSharpTask, getLocalSharpHealth, getLocalSharpTask } from './server/providers/local-sharp.mjs'
import { createLocalTrellis2Task, getLocalTrellis2Health, getLocalTrellis2Task } from './server/providers/local-trellis2.mjs'
import { createRodinTask, getRodinHealth, getRodinTask } from './server/providers/rodin.mjs'
import { createTripoSegmentTask, createTripoTask, getTripoHealth, getTripoTask } from './server/providers/tripo.mjs'
import { analyzeAssetImage, getVisionHealth, inspectFourViewQa } from './server/providers/vision.mjs'
import { getAutoRigProviderHealth, requestCloudAutoRig } from './server/providers/autorig.mjs'
import { getBlenderBridgeConfigSummary, probeBlenderBridgeHealth, sendLocalAssetToBlender } from './server/providers/blender-bridge.mjs'

const DEFAULT_GENERATION_PROVIDER = 'rodin'

const server = http.createServer(async (request, response) => {
  const requestId = createRequestId()
  const startedAt = Date.now()
  let url = null

  try {
    setCorsHeaders(response)
    response.setHeader('X-Request-Id', requestId)

    if (request.method === 'OPTIONS') {
      response.writeHead(204)
      response.end()
      return
    }

    url = new URL(request.url, `http://${request.headers.host}`)
    await logEvent('info', 'http.request', {
      requestId,
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
    })

    if (request.method === 'GET' && url.pathname === '/api/3d/health') {
      const payload = {
        ok: true,
        service: '3D Model Studio API',
        glbOptimization: GLB_OPTIMIZE_ENABLED,
        providers: {
          tripo: getTripoHealth(),
          rodin: getRodinHealth(),
          hunyuan: getHunyuanHealth(),
          fal: getFalHealth(),
          meshy: getMeshyHealth(),
          vision: getVisionHealth(),
          'local-trellis2': getLocalTrellis2Health(),
          'local-sharp': getLocalSharpHealth(),
          autorig: getAutoRigProviderHealth(),
          blender: getBlenderBridgeConfigSummary(),
        },
      }
      sendJson(response, 200, payload)
      await logEvent('info', 'http.response', { requestId, path: url.pathname, status: 200, durationMs: Date.now() - startedAt })
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/local-gpu/health') {
      assertLocalDiagnosticsRequest(request)
      const health = await probeLocalGpuHealth()
      sendJson(response, 200, health)
      await logEvent('info', 'local_gpu.health', { requestId, online: health.online, busy: health.busy, durationMs: Date.now() - startedAt })
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/blender/health') {
      assertLocalDiagnosticsRequest(request)
      const health = await probeBlenderBridgeHealth()
      sendJson(response, 200, health)
      await logEvent('info', 'blender.health', { requestId, online: health.online, durationMs: Date.now() - startedAt })
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/blender/send') {
      assertLocalDiagnosticsRequest(request)
      const payload = await readJsonBody(request)
      const result = await sendLocalAssetToBlender(payload)
      sendJson(response, 200, result)
      await logEvent('info', 'blender.send.success', {
        requestId,
        fileName: result.fileName,
        bytes: result.bytes,
        durationMs: Date.now() - startedAt,
      })
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/3d/autorig') {
      assertLocalDiagnosticsRequest(request)
      const payload = await readJsonBody(request)
      const result = await requestCloudAutoRig(payload)
      sendJson(response, 200, result)
      await logEvent('info', 'autorig.request', {
        requestId,
        mode: result.mode,
        status: result.status,
        durationMs: Date.now() - startedAt,
      })
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/3d/logs') {
      assertLocalDiagnosticsRequest(request)
      const payload = await readRecentLogs(url.searchParams.get('limit') || 100)
      sendJson(response, 200, payload)
      await logEvent('info', 'http.response', { requestId, path: url.pathname, status: 200, durationMs: Date.now() - startedAt, entries: payload.entries.length })
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/3d/tasks') {
      assertLocalDiagnosticsRequest(request)
      const activeOnly = url.searchParams.get('activeOnly') === 'true'
      const tasks = await listPersistedTasks({ activeOnly })
      sendJson(response, 200, { tasks })
      await logEvent('info', 'tasks.list.success', { requestId, activeOnly, count: tasks.length, durationMs: Date.now() - startedAt })
      return
    }

    if (request.method === 'DELETE' && url.pathname.startsWith('/api/3d/tasks/')) {
      assertLocalDiagnosticsRequest(request)
      const taskId = decodePathParam(url.pathname.replace('/api/3d/tasks/', ''))
      const deleted = await deletePersistedTask(taskId)
      sendJson(response, 200, { ok: true, deleted, taskId })
      await logEvent('info', 'tasks.delete.success', { requestId, taskId, deleted, durationMs: Date.now() - startedAt })
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/3d/analyze') {
      assertLocalDiagnosticsRequest(request)
      const payload = await readJsonBody(request)
      await logEvent('info', 'asset.analyze.start', {
        requestId,
        payload: summarizePayload(payload),
      })
      const insight = await analyzeAssetImage(payload)

      sendJson(response, 200, insight)
      await logEvent('info', 'asset.analyze.success', {
        requestId,
        provider: insight.provider,
        configured: insight.configured,
        status: insight.status,
        categoryId: insight.categoryId,
        durationMs: Date.now() - startedAt,
      })
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/3d/qa-inspect') {
      assertLocalDiagnosticsRequest(request)
      const payload = await readJsonBody(request)
      await logEvent('info', 'asset.qa_inspect.start', {
        requestId,
        payload: summarizePayload(payload),
      })
      const qa = await inspectFourViewQa(payload)
      sendJson(response, 200, qa)
      await logEvent('info', 'asset.qa_inspect.success', {
        requestId,
        provider: qa.provider,
        configured: qa.configured,
        status: qa.status,
        completenessScore: qa.completenessScore,
        durationMs: Date.now() - startedAt,
      })
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/3d/segment') {
      assertLocalDiagnosticsRequest(request)
      const payload = await readJsonBody(request)
      await logEvent('info', 'asset.segment.start', {
        requestId,
        originalTaskId: payload.originalTaskId || payload.taskId || '',
        mode: payload.mode || 'segmentation',
      })
      const task = await createTripoSegmentTask(payload)
      await upsertPersistedTask({
        taskId: task.taskId,
        provider: 'tripo',
        kind: task.kind,
        originalTaskId: task.originalTaskId,
        cellId: payload.cellId || '',
        cellName: payload.cellName || '',
        modelVersion: task.modelVersion || '',
        status: task.status || 'queued',
        progress: 0,
        modelUrl: '',
        rawModelUrl: '',
        fileBytes: 0,
        error: '',
      })
      sendJson(response, 200, task)
      await logEvent('info', 'asset.segment.success', {
        requestId,
        taskId: task.taskId,
        kind: task.kind,
        durationMs: Date.now() - startedAt,
      })
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/3d/generate') {
      const payload = await readJsonBody(request)
      const provider = payload.provider || DEFAULT_GENERATION_PROVIDER
      if (provider === 'local-trellis2' || provider === 'local-sharp') {
        assertLocalDiagnosticsRequest(request)
      }
      await logEvent('info', 'generation.create.start', {
        requestId,
        provider,
        payload: summarizePayload(payload),
      })
      const task = await createGenerationTask(provider, payload)
      await upsertPersistedTask({
        taskId: task.taskId,
        provider,
        assetFormat: task.assetFormat || 'glb',
        splatCount: task.splatCount || 0,
        cellId: payload.cellId || '',
        cellName: payload.cellName || payload.fileName || '',
        modelId: task.modelId || payload.modelId || '',
        modelVersion: task.modelVersion || payload.modelVersion || '',
        status: task.status || 'queued',
        progress: task.status === 'success' ? 100 : 0,
        modelUrl: task.modelUrl || '',
        rawModelUrl: task.rawModelUrl || '',
        fileBytes: task.fileBytes || 0,
        error: task.error || '',
      })

      sendJson(response, 200, task)
      await logEvent('info', 'generation.create.success', {
        requestId,
        provider,
        taskId: task.taskId,
        status: task.status,
        durationMs: Date.now() - startedAt,
      })
      return
    }

    if (request.method === 'GET' && url.pathname.startsWith('/api/3d/status/')) {
      const taskId = decodePathParam(url.pathname.replace('/api/3d/status/', ''))
      const provider = url.searchParams.get('provider') || DEFAULT_GENERATION_PROVIDER
      if (provider === 'local-trellis2' || provider === 'local-sharp') {
        assertLocalDiagnosticsRequest(request)
      }
      const task = await getGenerationTask(provider, taskId)
      await upsertPersistedTask({
        taskId,
        provider,
        assetFormat: task.assetFormat || '',
        splatCount: task.splatCount || 0,
        status: task.status,
        progress: task.progress ?? null,
        modelUrl: task.modelUrl || '',
        rawModelUrl: task.rawModelUrl || '',
        fileBytes: task.fileBytes || 0,
        error: task.error || '',
      })

      sendJson(response, 200, task)
      await logEvent('info', 'generation.status', {
        requestId,
        provider,
        taskId,
        status: task.status,
        progress: task.progress,
        hasModelUrl: Boolean(task.modelUrl),
        error: task.error,
        durationMs: Date.now() - startedAt,
      })
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/3d/model') {
      await proxyModel(url, response)
      await logEvent('info', 'model.proxy.success', { requestId, durationMs: Date.now() - startedAt })
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/3d/local-model') {
      const model = await importLocalModel(request, url)
      await upsertPersistedTask({
        taskId: model.taskId,
        provider: 'local',
        assetFormat: model.assetFormat || 'glb',
        cellName: model.fileName,
        status: 'success',
        progress: 100,
        modelUrl: model.modelUrl,
        fileBytes: model.fileBytes || 0,
        optimization: model.optimization,
      })
      sendJson(response, 200, model)
      await logEvent('info', 'model.import.success', {
        requestId,
        taskId: model.taskId,
        modelUrl: model.modelUrl,
        fileName: model.fileName,
        fileBytes: model.fileBytes,
        optimized: model.optimization?.optimized,
        durationMs: Date.now() - startedAt,
      })
      return
    }

    if (request.method === 'GET' && url.pathname.startsWith('/api/3d/local-model/')) {
      await serveLocalModel(url, response)
      await logEvent('info', 'model.local.success', { requestId, path: url.pathname, durationMs: Date.now() - startedAt })
      return
    }

    sendJson(response, 404, { error: 'Not found' })
    await logEvent('warn', 'http.not_found', { requestId, path: url.pathname, durationMs: Date.now() - startedAt })
  } catch (error) {
    if (response.headersSent) {
      await logEvent('error', 'http.stream_error', {
        requestId,
        path: url?.pathname,
        durationMs: Date.now() - startedAt,
        error: summarizeError(error),
      })
      response.destroy(error)
      return
    }

    const status = error.status || 500
    sendJson(response, status, {
      error: error.message || 'Server error',
      detail: error.detail,
    })
    await logEvent(status >= 500 ? 'error' : 'warn', 'http.error', {
      requestId,
      method: request.method,
      path: url?.pathname,
      status,
      durationMs: Date.now() - startedAt,
      error: summarizeError(error),
    })
  }
})

server.listen(API_PORT, API_HOST, () => {
  console.log(`3D Model Studio API running at http://${API_HOST}:${API_PORT}`)
  console.log(TRIPO_API_KEY ? 'Tripo API key loaded from environment.' : 'TRIPO_API_KEY is missing. Add it to .env.local.')
  console.log(RODIN_API_KEY ? 'Rodin API key loaded from environment.' : 'RODIN_API_KEY is missing. Add it to .env.local.')
  console.log(MESHY_API_KEY ? 'Meshy API key loaded from environment.' : 'MESHY_API_KEY is missing. Add it to .env.local.')
  console.log(FAL_API_KEY ? 'Fal API key loaded from environment.' : 'FAL_API_KEY is missing. Add it to .env.local.')
  console.log(getVisionHealth().configured ? 'Vision analysis provider configured.' : 'Vision analysis is not configured. Add VISION_API_KEY or OPENAI_API_KEY to .env.local.')
  console.log(`Hunyuan3D local provider: ${HUNYUAN_API_BASE}`)
  console.log(`GLB auto-optimization: ${GLB_OPTIMIZE_ENABLED ? 'enabled (meshopt + WebP)' : 'disabled'}`)
  logEvent('info', 'api.start', {
    host: API_HOST,
    port: API_PORT,
    glbOptimization: GLB_OPTIMIZE_ENABLED,
    providers: {
      tripo: Boolean(TRIPO_API_KEY),
      rodin: Boolean(RODIN_API_KEY),
      fal: Boolean(FAL_API_KEY),
      meshy: Boolean(MESHY_API_KEY),
      hunyuan: Boolean(HUNYUAN_API_BASE),
      vision: getVisionHealth().configured,
    },
  })
})

function createGenerationTask(provider, payload) {
  if (provider === 'local-trellis2') return createLocalTrellis2Task(payload)
  if (provider === 'local-sharp') return createLocalSharpTask(payload)
  if (provider === 'hunyuan') return createHunyuanTask(payload)
  if (provider === 'fal') return createFalTask(payload)
  if (provider === 'tripo') return createTripoTask(payload)
  if (provider === 'meshy') return createMeshyTask(payload)
  return createRodinTask(payload)
}

function getGenerationTask(provider, taskId) {
  if (provider === 'local-trellis2') return getLocalTrellis2Task(taskId)
  if (provider === 'local-sharp') return getLocalSharpTask(taskId)
  if (provider === 'hunyuan') return getHunyuanTask(taskId)
  if (provider === 'fal') return getFalTask(taskId)
  if (provider === 'tripo') return getTripoTask(taskId)
  if (provider === 'meshy') return getMeshyTask(taskId)
  return getRodinTask(taskId)
}

function decodePathParam(raw) {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw Object.assign(new Error('Invalid URL-encoded path parameter.'), { status: 400 })
  }
}
