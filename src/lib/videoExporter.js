import { BufferTarget, CanvasSource, Mp4OutputFormat, Output } from 'mediabunny'
import { evaluateMotion } from '../viewer/evaluateMotion.js'

export const VIDEO_RESOLUTION_OPTIONS = [
  { id: '720p', label: '720p HD (1280×720)', width: 1280, height: 720, bitrate: 6_000_000 },
  { id: '1080p', label: '1080p Full HD (1920×1080)', width: 1920, height: 1080, bitrate: 10_000_000 },
]

export const VIDEO_FPS_OPTIONS = [
  { id: 30, label: '30 fps' },
  { id: 60, label: '60 fps' },
]

export const VIDEO_DURATION_OPTIONS = [
  { id: 2, label: '2s' },
  { id: 4, label: '4s' },
  { id: 6, label: '6s' },
  { id: 8, label: '8s' },
]

export function isWebCodecsMp4Supported() {
  return typeof globalThis !== 'undefined'
    && typeof globalThis.VideoEncoder === 'function'
    && typeof globalThis.VideoFrame === 'function'
}

export function resolveVideoExportPlan({ resolution = '720p', fps = 60, durationSec = 4, preset = 'turntable360' } = {}) {
  const res = VIDEO_RESOLUTION_OPTIONS.find((item) => item.id === resolution) || VIDEO_RESOLUTION_OPTIONS[0]
  const safeFps = Number(fps) === 30 ? 30 : 60
  const safeDuration = Math.max(1, Math.min(12, Number(durationSec) || 4))
  const totalFrames = Math.max(2, Math.round(safeFps * safeDuration))

  return {
    resolutionId: res.id,
    width: res.width,
    height: res.height,
    bitrate: res.bitrate,
    fps: safeFps,
    durationSec: safeDuration,
    totalFrames,
    preset,
  }
}

function drawStageFrameToExportCanvas(sourceCanvas, ctx, width, height, { background = '#f5efdf', title = '', badge = '' } = {}) {
  ctx.fillStyle = background
  ctx.fillRect(0, 0, width, height)

  const srcW = sourceCanvas.width || 1
  const srcH = sourceCanvas.height || 1
  const scale = Math.min(width / srcW, height / srcH)
  const drawW = Math.round(srcW * scale)
  const drawH = Math.round(srcH * scale)
  const offsetX = Math.floor((width - drawW) * 0.5)
  const offsetY = Math.floor((height - drawH) * 0.5)

  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(sourceCanvas, 0, 0, srcW, srcH, offsetX, offsetY, drawW, drawH)

  if (title || badge) {
    const padX = Math.round(width * 0.024)
    const padY = Math.round(height * 0.032)
    ctx.save()
    ctx.fillStyle = 'rgba(15, 23, 42, 0.72)'
    const boxW = Math.min(width - padX * 2, Math.max(260, (title.length + badge.length) * 10 + 48))
    ctx.beginPath()
    ctx.roundRect(padX, height - padY - 38, boxW, 38, 10)
    ctx.fill()
    ctx.fillStyle = '#ffffff'
    ctx.font = '600 15px -apple-system, BlinkMacSystemFont, sans-serif'
    ctx.fillText(title || '3D Model Studio', padX + 14, height - padY - 14)
    if (badge) {
      ctx.fillStyle = '#7dd3fc'
      ctx.font = '600 13px -apple-system, BlinkMacSystemFont, sans-serif'
      ctx.fillText(badge, padX + boxW - Math.min(boxW * 0.45, badge.length * 8.2 + 16), height - padY - 14)
    }
    ctx.restore()
  }
}

export async function exportDeterministicMp4({
  stageApi,
  resolution = '720p',
  fps = 60,
  durationSec = 4,
  preset = 'turntable360',
  background = '#f5efdf',
  title = '3D Model Studio',
  onProgress,
  signal,
}) {
  if (!isWebCodecsMp4Supported()) {
    throw new Error('WebCodecs VideoEncoder is not available in this browser. Use Screenshot PNG fallback or open in Chromium/Firefox.')
  }

  if (!stageApi || typeof stageApi.renderDeterministicFrame !== 'function' || typeof stageApi.getCanvas !== 'function') {
    throw new Error('3D stage is not ready for deterministic video export.')
  }

  const plan = resolveVideoExportPlan({ resolution, fps, durationSec, preset })
  const savedCamera = stageApi.getCameraState?.()

  if (typeof stageApi.prepareForPreset === 'function') {
    await stageApi.prepareForPreset(plan.preset)
  }

  const exportCanvas = document.createElement('canvas')
  exportCanvas.width = plan.width
  exportCanvas.height = plan.height
  const ctx = exportCanvas.getContext('2d')

  const target = new BufferTarget()
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
    target,
  })
  const canvasSource = new CanvasSource(exportCanvas, {
    codec: 'avc',
    bitrate: plan.bitrate,
    keyFrameInterval: 2,
  })

  output.addVideoTrack(canvasSource, { frameRate: plan.fps })
  await output.start()

  const frameDurationSec = 1 / plan.fps
  const badge = `${plan.resolutionId} · ${plan.fps}fps`

  try {
    for (let frameIndex = 0; frameIndex < plan.totalFrames; frameIndex += 1) {
      if (signal?.aborted) {
        await output.cancel()
        const abortError = new Error('Video export canceled.')
        abortError.name = 'AbortError'
        throw abortError
      }

      const t = plan.totalFrames <= 1 ? 0 : frameIndex / (plan.totalFrames - 1)
      const frameState = evaluateMotion(plan.preset, t)
      stageApi.renderDeterministicFrame(frameState)

      const sourceCanvas = stageApi.getCanvas()
      if (!sourceCanvas) {
        throw new Error('WebGL canvas became unavailable during export.')
      }

      drawStageFrameToExportCanvas(sourceCanvas, ctx, plan.width, plan.height, { background, title, badge })

      const timestampSec = frameIndex * frameDurationSec
      const isKeyFrame = frameIndex % (plan.fps * 2) === 0
      await canvasSource.add(timestampSec, frameDurationSec, { keyFrame: isKeyFrame })

      if (frameIndex % 2 === 0 || frameIndex === plan.totalFrames - 1) {
        onProgress?.({
          frameIndex: frameIndex + 1,
          totalFrames: plan.totalFrames,
          percent: Math.round(((frameIndex + 1) / plan.totalFrames) * 100),
        })
        await new Promise((resolve) => {
          globalThis.setTimeout(resolve, 0)
        })
      }
    }

    canvasSource.close()
    await output.finalize()

    const buffer = target.buffer
    if (!buffer || buffer.byteLength < 512) {
      throw new Error('Encoded MP4 buffer was empty.')
    }

    const blob = new Blob([buffer], { type: 'video/mp4' })
    return {
      blob,
      bytes: buffer.byteLength,
      ...plan,
    }
  } catch (error) {
    if (output.state === 'started') {
      await output.cancel().catch(() => {})
    }
    throw error
  } finally {
    stageApi.restoreCameraState?.(savedCamera)
  }
}
