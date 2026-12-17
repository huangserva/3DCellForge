export const MOTION_PRESET_OPTIONS = [
  {
    id: 'turntable360',
    label: '360° Showcase Orbit',
    zhLabel: '360° 展示环绕',
    description: 'Smooth full-circle turntable reveal with subtle elevation breathing.',
  },
  {
    id: 'explodeDemo',
    label: 'Exploded Parts Demo',
    zhLabel: '语义拆件爆炸演示',
    description: 'Orbits while smoothly expanding and closing sub-parts.',
  },
  {
    id: 'clippingDemo',
    label: 'Section Cut Sweep',
    zhLabel: '实时剖切扫描演示',
    description: 'Sweeps a real-time section plane through the model interior.',
  },
  {
    id: 'arenaCompare',
    label: 'Arena Compare Wipe',
    zhLabel: '3D 竞技场对比运镜',
    description: 'Synchronized 360° orbit with split-curtain sweep across both models.',
  },
]

export const MOTION_PRESET_IDS = new Set(MOTION_PRESET_OPTIONS.map((item) => item.id))

function clamp01(value) {
  const num = Number(value)
  if (!Number.isFinite(num)) return 0
  return Math.max(0, Math.min(1, num))
}

function round5(value) {
  const rounded = Number(Number(value).toFixed(5))
  return Object.is(rounded, -0) ? 0 : rounded
}

function smoothstep(edge0, edge1, x) {
  const u = clamp01((x - edge0) / Math.max(1e-6, edge1 - edge0))
  return u * u * (3 - 2 * u)
}

/**
 * Deterministic motion evaluator decoupled from display refresh rate.
 * Given normalized progress t in [0, 1], returns exact camera, model, explode, clipping, and curtain states.
 */
export function evaluateMotion(preset = 'turntable360', rawT = 0, options = {}) {
  const t = clamp01(rawT)
  const radius = Number.isFinite(Number(options.radius)) ? Number(options.radius) : 5.65
  const baseElevation = Number.isFinite(Number(options.elevation)) ? Number(options.elevation) : 0.42
  const clipAxis = ['x', 'y', 'z'].includes(options.clipAxis) ? options.clipAxis : 'y'
  const tau = Math.PI * 2

  if (preset === 'explodeDemo') {
    const angle = t * tau
    const expandIn = smoothstep(0.14, 0.46, t)
    const expandOut = 1 - smoothstep(0.68, 0.94, t)
    const explodeFactor = round5(expandIn * expandOut)
    const dynamicRadius = radius + explodeFactor * 0.72
    const camY = baseElevation + 0.35 + Math.sin(t * tau) * 0.28

    return {
      preset: 'explodeDemo',
      t,
      cameraPosition: [
        round5(Math.sin(angle) * dynamicRadius),
        round5(camY),
        round5(Math.cos(angle) * dynamicRadius),
      ],
      cameraTarget: [0, 0.02, 0],
      rootPosition: [0, 0, 0],
      rootRotation: [0, 0, 0],
      rootScale: 1,
      explodeFactor,
      clipping: { enabled: false, axis: clipAxis, position: 1, invert: false },
      curtainRatio: 0.5,
    }
  }

  if (preset === 'clippingDemo') {
    const angle = -0.35 + t * tau * 0.75
    const sweepDown = smoothstep(0.08, 0.55, t)
    const sweepUp = smoothstep(0.62, 0.96, t)
    const clipPos = 1.05 - sweepDown * 1.45 + sweepUp * 1.45
    const dynamicRadius = radius - 0.35

    return {
      preset: 'clippingDemo',
      t,
      cameraPosition: [
        round5(Math.sin(angle) * dynamicRadius),
        round5(baseElevation + 0.65),
        round5(Math.cos(angle) * dynamicRadius),
      ],
      cameraTarget: [0, 0, 0],
      rootPosition: [0, 0, 0],
      rootRotation: [0, 0, 0],
      rootScale: 1,
      explodeFactor: 0,
      clipping: {
        enabled: true,
        axis: clipAxis,
        position: round5(Math.max(-1, Math.min(1, clipPos))),
        invert: Boolean(options.clipInvert),
      },
      curtainRatio: 0.5,
    }
  }

  if (preset === 'arenaCompare') {
    const angle = t * tau
    const curtainRatio = round5(0.5 + Math.sin(t * tau * 1.5) * 0.34)
    const camY = baseElevation + 0.18 + Math.sin(t * tau) * 0.16

    return {
      preset: 'arenaCompare',
      t,
      cameraPosition: [
        round5(Math.sin(angle) * radius),
        round5(camY),
        round5(Math.cos(angle) * radius),
      ],
      cameraTarget: [0, 0.04, 0],
      rootPosition: [0, 0, 0],
      rootRotation: [0, 0, 0],
      rootScale: 1,
      explodeFactor: 0,
      clipping: { enabled: false, axis: clipAxis, position: 1, invert: false },
      curtainRatio,
    }
  }

  // Default: turntable360
  const angle = t * tau
  const zoomPulse = Math.sin(t * tau) * 0.24
  const dynamicRadius = radius - zoomPulse
  const camY = baseElevation + Math.sin(t * tau * 2) * 0.14

  return {
    preset: 'turntable360',
    t,
    cameraPosition: [
      round5(Math.sin(angle) * dynamicRadius),
      round5(camY),
      round5(Math.cos(angle) * dynamicRadius),
    ],
    cameraTarget: [0, 0.04, 0],
    rootPosition: [0, 0, 0],
    rootRotation: [0, 0, 0],
    rootScale: 1,
    explodeFactor: 0,
    clipping: { enabled: false, axis: clipAxis, position: 1, invert: false },
    curtainRatio: 0.5,
  }
}
