/**
 * Zero-cost, 100% browser-local image preprocessing engine:
 *  1) Automatic background removal (edge-aware border flood-fill + perceptual distance + alpha feathering)
 *  2) Monocular depth map estimation (2-pass chamfer volume relief + luminance & gradient salience)
 * Supports optional WebGPU runtime detection with deterministic Canvas2D execution (0 external network, $0).
 */

export function detectLocalPreprocessRuntime() {
  const hasWebGpu = typeof navigator !== 'undefined' && Boolean(navigator.gpu)
  return {
    backend: hasWebGpu ? 'webgpu-ready-canvas2d' : 'canvas2d-local',
    label: hasWebGpu ? 'WebGPU + Local CPU ($0)' : 'Local Browser Engine ($0)',
    zhLabel: hasWebGpu ? 'WebGPU + 本地引擎 ($0)' : '纯本地浏览器引擎 ($0)',
    zeroCost: true,
    localOnly: true,
  }
}

/**
 * Pure RGBA pixel-buffer background segmentation (unit-testable in Node without DOM).
 */
export function computeBackgroundMask(rgba, width, height, { sensitivity = 0.34, feather = 2 } = {}) {
  const total = width * height
  if (!rgba || total <= 0 || rgba.length < total * 4) {
    return {
      alphaMask: new Uint8Array(Math.max(0, total)),
      foregroundPixels: 0,
      foregroundRatio: 0,
      bgColor: [255, 255, 255],
    }
  }

  // 1. Estimate background color from perimeter border ring
  let sumR = 0
  let sumG = 0
  let sumB = 0
  let borderCount = 0
  let transparentBorderCount = 0

  const sampleBorderPixel = (x, y) => {
    const idx = (y * width + x) * 4
    if (rgba[idx + 3] < 40) {
      transparentBorderCount += 1
      return
    }
    sumR += rgba[idx]
    sumG += rgba[idx + 1]
    sumB += rgba[idx + 2]
    borderCount += 1
  }

  for (let x = 0; x < width; x += 1) {
    sampleBorderPixel(x, 0)
    if (height > 1) sampleBorderPixel(x, height - 1)
  }
  for (let y = 1; y < height - 1; y += 1) {
    sampleBorderPixel(0, y)
    if (width > 1) sampleBorderPixel(width - 1, y)
  }

  // If image already has transparent background border, preserve existing alpha cleanly
  const perimeterTotal = Math.max(1, borderCount + transparentBorderCount)
  if (transparentBorderCount / perimeterTotal > 0.65) {
    const alphaMask = new Uint8Array(total)
    let fg = 0
    for (let i = 0; i < total; i += 1) {
      const a = rgba[i * 4 + 3]
      alphaMask[i] = a
      if (a >= 128) fg += 1
    }
    return {
      alphaMask,
      foregroundPixels: fg,
      foregroundRatio: Number((fg / total).toFixed(4)),
      bgColor: [0, 0, 0],
    }
  }

  const bgR = borderCount > 0 ? sumR / borderCount : 245
  const bgG = borderCount > 0 ? sumG / borderCount : 245
  const bgB = borderCount > 0 ? sumB / borderCount : 245

  // Perceptual threshold scaled by sensitivity (0.12 .. 0.72)
  const clampedSens = Math.max(0.12, Math.min(0.75, Number(sensitivity) || 0.34))
  const colorThreshold = 26 + clampedSens * 135
  const softBand = 22

  // Compute simple gradient magnitude to protect strong foreground edges during flood-fill
  const luma = new Float32Array(total)
  for (let i = 0; i < total; i += 1) {
    const p = i * 4
    luma[i] = rgba[p] * 0.299 + rgba[p + 1] * 0.587 + rgba[p + 2] * 0.114
  }

  const colorDist = (i) => {
    const p = i * 4
    if (rgba[p + 3] < 40) return 0
    const dr = rgba[p] - bgR
    const dg = rgba[p + 1] - bgG
    const db = rgba[p + 2] - bgB
    return Math.sqrt(dr * dr * 0.3 + dg * dg * 0.59 + db * db * 0.11) * 1.72
  }

  // 2. Flood-fill background starting from perimeter pixels close to background color
  const isBg = new Uint8Array(total)
  const queue = new Int32Array(total)
  let qHead = 0
  let qTail = 0

  const trySeed = (x, y) => {
    const idx = y * width + x
    if (isBg[idx]) return
    if (colorDist(idx) <= colorThreshold * 1.12) {
      isBg[idx] = 1
      queue[qTail] = idx
      qTail += 1
    }
  }

  for (let x = 0; x < width; x += 1) {
    trySeed(x, 0)
    trySeed(x, height - 1)
  }
  for (let y = 1; y < height - 1; y += 1) {
    trySeed(0, y)
    trySeed(width - 1, y)
  }

  const dirs = [-1, 1, -width, width]
  while (qHead < qTail) {
    const cur = queue[qHead]
    qHead += 1
    const cx = cur % width
    const cy = (cur - cx) / width

    for (let d = 0; d < 4; d += 1) {
      const next = cur + dirs[d]
      if (next < 0 || next >= total || isBg[next]) continue
      const nx = next % width
      const ny = (next - nx) / width
      if (Math.abs(nx - cx) + Math.abs(ny - cy) !== 1) continue

      const dist = colorDist(next)
      const edgeStep = Math.abs(luma[next] - luma[cur])
      if (dist <= colorThreshold && edgeStep < 42) {
        isBg[next] = 1
        queue[qTail] = next
        qTail += 1
      }
    }
  }

  // 3. Build crisp soft-feathered alpha mask
  const rawAlpha = new Uint8Array(total)
  for (let i = 0; i < total; i += 1) {
    if (isBg[i]) {
      rawAlpha[i] = 0
    } else {
      const dist = colorDist(i)
      const srcAlpha = rgba[i * 4 + 3]
      if (dist < colorThreshold + softBand) {
        const t = Math.max(0, Math.min(1, (dist - colorThreshold * 0.72) / (softBand + colorThreshold * 0.28)))
        rawAlpha[i] = Math.round(Math.min(srcAlpha, t * 255))
      } else {
        rawAlpha[i] = srcAlpha
      }
    }
  }

  // Optional 1-pass box feather on boundary pixels only (keeps interior 100% opaque)
  const featherRadius = Math.max(0, Math.min(4, Math.round(Number(feather) || 0)))
  const alphaMask = featherRadius > 0 ? new Uint8Array(rawAlpha) : rawAlpha

  if (featherRadius > 0) {
    for (let y = 1; y < height - 1; y += 1) {
      for (let x = 1; x < width - 1; x += 1) {
        const idx = y * width + x
        const up = isBg[idx - width]
        const dn = isBg[idx + width]
        const lt = isBg[idx - 1]
        const rt = isBg[idx + 1]
        if (up || dn || lt || rt) {
          let sum = 0
          let cnt = 0
          const r = Math.min(2, featherRadius)
          for (let dy = -r; dy <= r; dy += 1) {
            const py = y + dy
            if (py < 0 || py >= height) continue
            for (let dx = -r; dx <= r; dx += 1) {
              const px = x + dx
              if (px < 0 || px >= width) continue
              sum += rawAlpha[py * width + px]
              cnt += 1
            }
          }
          alphaMask[idx] = Math.round(sum / Math.max(1, cnt))
        }
      }
    }
  }

  let fg = 0
  for (let i = 0; i < total; i += 1) {
    if (alphaMask[i] >= 128) fg += 1
  }

  return {
    alphaMask,
    foregroundPixels: fg,
    foregroundRatio: Number((fg / total).toFixed(4)),
    bgColor: [Math.round(bgR), Math.round(bgG), Math.round(bgB)],
  }
}

/**
 * Pure local monocular depth field estimator (2-pass chamfer volume + detail & shading cues).
 * Returns normalized Float32Array in [0, 1] where 1.0 = closest to camera.
 */
export function computeDepthField(rgba, alphaMask, width, height) {
  const total = width * height
  const depth = new Float32Array(total)
  if (total <= 0 || !rgba || !alphaMask) return depth

  // 1. Two-pass chamfer distance transform from background (alpha < 96) into foreground interior
  const dist = new Float32Array(total)
  const inf = width + height + 1
  for (let i = 0; i < total; i += 1) {
    dist[i] = alphaMask[i] >= 96 ? inf : 0
  }

  // Forward pass
  for (let y = 0; y < height; y += 1) {
    const row = y * width
    for (let x = 0; x < width; x += 1) {
      const idx = row + x
      let v = dist[idx]
      if (v === 0) continue
      if (x > 0) v = Math.min(v, dist[idx - 1] + 1)
      if (y > 0) v = Math.min(v, dist[idx - width] + 1)
      if (x > 0 && y > 0) v = Math.min(v, dist[idx - width - 1] + 1.414)
      if (x + 1 < width && y > 0) v = Math.min(v, dist[idx - width + 1] + 1.414)
      dist[idx] = v
    }
  }

  // Backward pass
  let maxDist = 1e-4
  for (let y = height - 1; y >= 0; y -= 1) {
    const row = y * width
    for (let x = width - 1; x >= 0; x -= 1) {
      const idx = row + x
      let v = dist[idx]
      if (v === 0) continue
      if (x + 1 < width) v = Math.min(v, dist[idx + 1] + 1)
      if (y + 1 < height) v = Math.min(v, dist[idx + width] + 1)
      if (x + 1 < width && y + 1 < height) v = Math.min(v, dist[idx + width + 1] + 1.414)
      if (x > 0 && y + 1 < height) v = Math.min(v, dist[idx + width - 1] + 1.414)
      dist[idx] = v
      if (v > maxDist) maxDist = v
    }
  }

  // 2. Blend volumetric distance dome with luminance & local gradient detail
  const luma = new Float32Array(total)
  for (let i = 0; i < total; i += 1) {
    const p = i * 4
    luma[i] = (rgba[p] * 0.299 + rgba[p + 1] * 0.587 + rgba[p + 2] * 0.114) / 255
  }

  for (let y = 0; y < height; y += 1) {
    const row = y * width
    const yPrior = 0.5 + 0.5 * (1 - y / Math.max(1, height - 1))
    for (let x = 0; x < width; x += 1) {
      const idx = row + x
      const alphaNorm = alphaMask[idx] / 255
      if (alphaNorm < 0.08) {
        depth[idx] = 0.04 * yPrior
        continue
      }
      // Spherical dome profile from contour distance
      const dNorm = Math.min(1, dist[idx] / maxDist)
      const dome = Math.sqrt(Math.max(0, 1 - (1 - dNorm) * (1 - dNorm)))

      // Local gradient salience
      const gx = x > 0 && x + 1 < width ? Math.abs(luma[idx + 1] - luma[idx - 1]) : 0
      const gy = y > 0 && y + 1 < height ? Math.abs(luma[idx + width] - luma[idx - width]) : 0
      const detail = Math.min(1, Math.hypot(gx, gy) * 2.2)

      const val = (0.18 + dome * 0.58 + luma[idx] * 0.14 + detail * 0.06 + yPrior * 0.04) * alphaNorm
      depth[idx] = Math.max(0, Math.min(1, val))
    }
  }

  return depth
}

/**
 * Perceptual Turbo-like thermal colormap for vivid depth heatmap previews.
 */
export function depthToHeatmapRgb(t) {
  const x = Math.max(0, Math.min(1, Number(t) || 0))
  const r = Math.max(0, Math.min(255, Math.round(255 * Math.min(1, Math.max(0, 1.5 - Math.abs(4 * x - 3.1))))))
  const g = Math.max(0, Math.min(255, Math.round(255 * Math.min(1, Math.max(0, 1.45 - Math.abs(4 * x - 2.0))))))
  const b = Math.max(0, Math.min(255, Math.round(255 * Math.min(1, Math.max(0, 1.4 - Math.abs(4 * x - 0.85))))))
  return [r, g, b]
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('Could not decode source image for local preprocessing.'))
    img.src = src
  })
}

export async function runBrowserLocalPreprocess(imageSource, { sensitivity = 0.34, feather = 2, maxEdge = 640 } = {}) {
  const started = performance.now()
  const runtime = detectLocalPreprocessRuntime()

  let srcUrl
  let revokeObjectUrl = false
  if (typeof imageSource === 'string') {
    srcUrl = imageSource
  } else if (imageSource instanceof Blob) {
    srcUrl = URL.createObjectURL(imageSource)
    revokeObjectUrl = true
  } else {
    throw new Error('Provide an image URL, data URL, or File for local preprocessing.')
  }

  try {
    const img = await loadImageElement(srcUrl)
    const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth || 1, img.naturalHeight || 1))
    const width = Math.max(32, Math.round((img.naturalWidth || 256) * scale))
    const height = Math.max(32, Math.round((img.naturalHeight || 256) * scale))

    const workCanvas = document.createElement('canvas')
    workCanvas.width = width
    workCanvas.height = height
    const ctx = workCanvas.getContext('2d', { willReadFrequently: true })
    ctx.drawImage(img, 0, 0, width, height)
    const originalDataUrl = workCanvas.toDataURL('image/png')

    const srcData = ctx.getImageData(0, 0, width, height)
    const { alphaMask, foregroundRatio, foregroundPixels, bgColor } = computeBackgroundMask(
      srcData.data,
      width,
      height,
      { sensitivity, feather },
    )

    // 1. Cutout RGBA PNG
    const cutoutCanvas = document.createElement('canvas')
    cutoutCanvas.width = width
    cutoutCanvas.height = height
    const cutCtx = cutoutCanvas.getContext('2d')
    const cutImg = cutCtx.createImageData(width, height)
    cutImg.data.set(srcData.data)
    for (let i = 0; i < width * height; i += 1) {
      cutImg.data[i * 4 + 3] = alphaMask[i]
    }
    cutCtx.putImageData(cutImg, 0, 0)
    const cutoutDataUrl = cutoutCanvas.toDataURL('image/png')

    // 2. Depth map (Grayscale + Thermal Heatmap)
    const depth = computeDepthField(srcData.data, alphaMask, width, height)

    const grayCanvas = document.createElement('canvas')
    grayCanvas.width = width
    grayCanvas.height = height
    const grayCtx = grayCanvas.getContext('2d')
    const grayImg = grayCtx.createImageData(width, height)

    const heatCanvas = document.createElement('canvas')
    heatCanvas.width = width
    heatCanvas.height = height
    const heatCtx = heatCanvas.getContext('2d')
    const heatImg = heatCtx.createImageData(width, height)

    for (let i = 0; i < width * height; i += 1) {
      const p = i * 4
      const gVal = Math.round(depth[i] * 255)
      grayImg.data[p] = gVal
      grayImg.data[p + 1] = gVal
      grayImg.data[p + 2] = gVal
      grayImg.data[p + 3] = 255

      const [hr, hg, hb] = depthToHeatmapRgb(depth[i])
      heatImg.data[p] = hr
      heatImg.data[p + 1] = hg
      heatImg.data[p + 2] = hb
      heatImg.data[p + 3] = 255
    }
    grayCtx.putImageData(grayImg, 0, 0)
    heatCtx.putImageData(heatImg, 0, 0)

    return {
      originalDataUrl,
      cutoutDataUrl,
      depthGrayDataUrl: grayCanvas.toDataURL('image/png'),
      depthHeatmapDataUrl: heatCanvas.toDataURL('image/png'),
      width,
      height,
      foregroundPixels,
      foregroundRatio,
      bgColor,
      runtime,
      elapsedMs: Math.round(performance.now() - started),
    }
  } finally {
    if (revokeObjectUrl) {
      URL.revokeObjectURL(srcUrl)
    }
  }
}

export async function dataUrlToPngFile(dataUrl, fileName = 'preprocessed-cutout.png') {
  const res = await fetch(dataUrl)
  const blob = await res.blob()
  return new File([blob], fileName, { type: 'image/png' })
}
