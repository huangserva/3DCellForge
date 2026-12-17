/**
 * Generates compact, visually rich procedural 3D Gaussian Splatting (.splat) demo assets
 * in standard 32-byte-per-splat binary format (compatible with @sparkjsdev/spark).
 *
 * Binary layout per splat (32 bytes, little-endian):
 *   bytes  0..11: Float32[3] position (x, y, z)
 *   bytes 12..23: Float32[3] scale (sx, sy, sz)
 *   bytes 24..27: Uint8[4]   RGBA color (0..255)
 *   bytes 28..31: Uint8[4]   quaternion (w, x, y, z) encoded as clamp(round(q * 128 + 128), 0, 255)
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function clampByte(v) {
  return Math.max(0, Math.min(255, Math.round(v)))
}

function encodeSplatBuffer(splats) {
  const buf = Buffer.alloc(splats.length * 32)
  for (let i = 0; i < splats.length; i += 1) {
    const s = splats[i]
    const off = i * 32
    buf.writeFloatLE(s.pos[0], off + 0)
    buf.writeFloatLE(s.pos[1], off + 4)
    buf.writeFloatLE(s.pos[2], off + 8)
    buf.writeFloatLE(s.scale[0], off + 12)
    buf.writeFloatLE(s.scale[1], off + 16)
    buf.writeFloatLE(s.scale[2], off + 20)
    buf[off + 24] = clampByte(s.rgba[0])
    buf[off + 25] = clampByte(s.rgba[1])
    buf[off + 26] = clampByte(s.rgba[2])
    buf[off + 27] = clampByte(s.rgba[3])
    const q = s.quat || [1, 0, 0, 0]
    const qLen = Math.hypot(q[0], q[1], q[2], q[3]) || 1
    buf[off + 28] = clampByte((q[0] / qLen) * 128 + 128)
    buf[off + 29] = clampByte((q[1] / qLen) * 128 + 128)
    buf[off + 30] = clampByte((q[2] / qLen) * 128 + 128)
    buf[off + 31] = clampByte((q[3] / qLen) * 128 + 128)
  }
  return buf
}

function addEllipsoidShell(splats, rand, {
  count,
  center = [0, 0, 0],
  radii = [1, 1, 1],
  splatScale = [0.055, 0.055, 0.055],
  colorFn,
  alpha = 225,
  cutFrontZ = null,
  thickness = 0.05,
}) {
  let added = 0
  let guard = 0
  while (added < count && guard < count * 8) {
    guard += 1
    const u = rand() * 2 - 1
    const theta = rand() * Math.PI * 2
    const rHoriz = Math.sqrt(Math.max(0, 1 - u * u))
    const nx = rHoriz * Math.cos(theta)
    const ny = u
    const nz = rHoriz * Math.sin(theta)
    const rJitter = 1 - rand() * thickness
    const x = center[0] + nx * radii[0] * rJitter
    const y = center[1] + ny * radii[1] * rJitter
    const z = center[2] + nz * radii[2] * rJitter
    if (cutFrontZ !== null && z > cutFrontZ) continue
    const [r, g, b] = colorFn(x, y, z, nx, ny, nz, rand)
    splats.push({
      pos: [x, y, z],
      scale: [
        splatScale[0] * (0.85 + rand() * 0.35),
        splatScale[1] * (0.85 + rand() * 0.35),
        splatScale[2] * (0.85 + rand() * 0.35),
      ],
      rgba: [r, g, b, alpha],
    })
    added += 1
  }
}

function addCapsule(splats, rand, { count, center, axis, halfLen, radius, color, alpha = 235, scale = 0.036 }) {
  const axLen = Math.hypot(axis[0], axis[1], axis[2]) || 1
  const u = [axis[0] / axLen, axis[1] / axLen, axis[2] / axLen]
  const ref = Math.abs(u[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]
  const v = [
    u[1] * ref[2] - u[2] * ref[1],
    u[2] * ref[0] - u[0] * ref[2],
    u[0] * ref[1] - u[1] * ref[0],
  ]
  const vLen = Math.hypot(v[0], v[1], v[2]) || 1
  v[0] /= vLen; v[1] /= vLen; v[2] /= vLen
  const w = [
    u[1] * v[2] - u[2] * v[1],
    u[2] * v[0] - u[0] * v[2],
    u[0] * v[1] - u[1] * v[0],
  ]

  for (let i = 0; i < count; i += 1) {
    const t = (rand() * 2 - 1) * halfLen
    const ang = rand() * Math.PI * 2
    const capFactor = Math.sqrt(Math.max(0.12, 1 - (t / (halfLen * 1.15)) ** 2))
    const rad = radius * capFactor * (0.85 + rand() * 0.2)
    const x = center[0] + u[0] * t + (v[0] * Math.cos(ang) + w[0] * Math.sin(ang)) * rad
    const y = center[1] + u[1] * t + (v[1] * Math.cos(ang) + w[1] * Math.sin(ang)) * rad
    const z = center[2] + u[2] * t + (v[2] * Math.cos(ang) + w[2] * Math.sin(ang)) * rad
    const shade = 0.82 + 0.24 * Math.sin(ang) + 0.1 * Math.cos(t * 14)
    splats.push({
      pos: [x, y, z],
      scale: [scale, scale, scale],
      rgba: [color[0] * shade, color[1] * shade, color[2] * shade, alpha],
    })
  }
}

function buildBioCellSplats() {
  const rand = mulberry32(20261217)
  const splats = []

  // 1. Crisp hexagonal emerald-jade outer cell wall cutaway (open toward +Z/+X so both front & 3/4 views show rich interior)
  addEllipsoidShell(splats, rand, {
    count: 4200,
    center: [0, 0, 0],
    radii: [1.34, 1.14, 0.82],
    splatScale: [0.024, 0.024, 0.024],
    cutFrontZ: 0.24,
    thickness: 0.055,
    alpha: 245,
    colorFn: (x, y, z, nx, ny) => {
      const angle = Math.atan2(y, x)
      const hexRidge = Math.pow(Math.abs(Math.cos(angle * 3)), 3) * 34
      const light = 0.68 + 0.34 * (ny * 0.55 + nx * 0.45 + 0.5)
      return [
        (96 + hexRidge) * light,
        (178 + hexRidge * 0.9) * light,
        (88 + (z + 1) * 18) * light,
      ]
    },
  })

  // 2. Sharp cutaway rim bevel ring (bright lime-gold cell wall cross-section)
  for (let i = 0; i < 1100; i += 1) {
    const a = (i / 1100) * Math.PI * 2
    const hex = 1 + 0.055 * Math.cos(a * 6)
    const rx = 1.25 * hex * (0.95 + rand() * 0.08)
    const ry = 1.07 * hex * (0.95 + rand() * 0.08)
    splats.push({
      pos: [Math.cos(a) * rx, Math.sin(a) * ry, 0.24 + (rand() - 0.5) * 0.03],
      scale: [0.024, 0.024, 0.022],
      rgba: [192 + rand() * 32, 228 + rand() * 20, 126 + rand() * 24, 252],
    })
  }

  // 3. Crisp translucent sapphire central vacuole (left side)
  addEllipsoidShell(splats, rand, {
    count: 1650,
    center: [-0.36, -0.04, 0.06],
    radii: [0.52, 0.68, 0.38],
    splatScale: [0.022, 0.022, 0.022],
    thickness: 0.09,
    alpha: 220,
    colorFn: (_x, _y, _z, nx, ny, nz) => {
      const spec = Math.max(0, nx * 0.3 + ny * 0.6 + nz * 0.7)
      const sheen = 0.7 + 0.42 * spec
      return [56 * sheen + spec * 55, 186 * sheen + spec * 35, 238 * sheen]
    },
  })

  // 4. Deep amethyst nucleus + luminous magenta nucleolus core (right-upper)
  addEllipsoidShell(splats, rand, {
    count: 1550,
    center: [0.44, 0.22, 0.12],
    radii: [0.39, 0.39, 0.34],
    splatScale: [0.02, 0.02, 0.02],
    cutFrontZ: 0.32,
    thickness: 0.09,
    alpha: 248,
    colorFn: (_x, _y, _z, nx, ny) => {
      const shade = 0.68 + 0.38 * (ny * 0.5 + nx * 0.5 + 0.5)
      return [138 * shade, 72 * shade, 214 * shade]
    },
  })
  addEllipsoidShell(splats, rand, {
    count: 450,
    center: [0.46, 0.22, 0.16],
    radii: [0.15, 0.15, 0.15],
    splatScale: [0.018, 0.018, 0.018],
    thickness: 0.35,
    alpha: 255,
    colorFn: (_x, _y, _z, nx, ny) => [232 + ny * 20, 126 + nx * 20, 250],
  })

  // 5. Coral-orange mitochondria & emerald chloroplast capsules
  const organelles = [
    { center: [0.4, -0.46, 0.16], axis: [1, 0.35, 0.1], halfLen: 0.26, radius: 0.1, color: [242, 118, 56] },
    { center: [-0.68, 0.5, 0.15], axis: [0.7, -0.6, 0.2], halfLen: 0.23, radius: 0.095, color: [246, 134, 66] },
    { center: [0.02, 0.64, 0.14], axis: [0.9, 0.1, -0.2], halfLen: 0.22, radius: 0.1, color: [84, 196, 76] },
    { center: [-0.08, -0.68, 0.15], axis: [0.85, -0.2, 0.2], halfLen: 0.24, radius: 0.1, color: [78, 186, 70] },
    { center: [0.84, -0.18, 0.12], axis: [-0.25, 0.9, 0.1], halfLen: 0.22, radius: 0.095, color: [86, 192, 78] },
  ]
  for (const org of organelles) {
    addCapsule(splats, rand, { ...org, count: 320, scale: 0.018 })
  }

  // 6. Golden ER ribbons & floating ribosomes
  for (let i = 0; i < 550; i += 1) {
    const t = (i / 550) * Math.PI * 2.4
    const r = 0.5 + 0.07 * Math.sin(t * 5)
    const x = 0.42 + Math.cos(t) * r * 0.82
    const y = 0.12 + Math.sin(t) * r * 0.7 - 0.16
    const z = 0.14 + Math.sin(t * 2) * 0.06
    splats.push({
      pos: [x, y, z],
      scale: [0.017, 0.017, 0.017],
      rgba: [246, 188, 64, 246],
    })
  }

  return splats
}

function buildCrystalSculptureSplats() {
  const rand = mulberry32(20261218)
  const splats = []

  // 1. Crisp twin iridescent DNA / crystal-helix ribbons
  for (let strand = 0; strand < 2; strand += 1) {
    const phase = strand * Math.PI
    for (let i = 0; i < 2600; i += 1) {
      const u = i / 2600
      const angle = u * Math.PI * 4.5 + phase
      const y = (u - 0.5) * 2.25
      const rad = 0.58 + 0.15 * Math.sin(u * Math.PI)
      const jitterR = (rand() - 0.5) * 0.09
      const jitterY = (rand() - 0.5) * 0.05
      const x = Math.cos(angle) * (rad + jitterR)
      const z = Math.sin(angle) * (rad + jitterR)
      const shade = 0.8 + 0.22 * Math.cos(angle)
      const color = strand === 0
        ? [(44 + u * 115) * shade, (176 + Math.sin(u * Math.PI) * 52) * shade, 246]
        : [238, (96 + u * 88) * shade, (182 - u * 42) * shade]
      splats.push({
        pos: [x, y + jitterY, z],
        scale: [0.022, 0.022, 0.022],
        rgba: [color[0], color[1], color[2], 246],
      })
    }
  }

  // 2. Crisp golden-amber cross-bridges between strands
  for (let rung = 0; rung < 14; rung += 1) {
    const u = (rung + 0.5) / 14
    const angle = u * Math.PI * 4.5
    const y = (u - 0.5) * 2.25
    const rad = 0.58 + 0.15 * Math.sin(u * Math.PI)
    const x1 = Math.cos(angle) * rad
    const z1 = Math.sin(angle) * rad
    const x2 = Math.cos(angle + Math.PI) * rad
    const z2 = Math.sin(angle + Math.PI) * rad
    for (let k = 0; k < 110; k += 1) {
      const s = k / 109
      splats.push({
        pos: [
          x1 + (x2 - x1) * s + (rand() - 0.5) * 0.025,
          y + (rand() - 0.5) * 0.025,
          z1 + (z2 - z1) * s + (rand() - 0.5) * 0.025,
        ],
        scale: [0.017, 0.017, 0.017],
        rgba: [248, 196 + Math.sin(s * Math.PI) * 44, 78, 244],
      })
    }
  }

  // 3. Central luminous crystal core halo
  addEllipsoidShell(splats, rand, {
    count: 1300,
    center: [0, 0, 0],
    radii: [0.3, 0.54, 0.3],
    splatScale: [0.019, 0.019, 0.019],
    thickness: 0.2,
    alpha: 228,
    colorFn: (_x, y) => [156 + y * 58, 232, 248],
  })

  // 4. Warm alabaster studio pedestal disc
  for (let i = 0; i < 1100; i += 1) {
    const r = Math.sqrt(rand()) * 0.88
    const a = rand() * Math.PI * 2
    const y = -1.2 + (rand() - 0.5) * 0.05
    const edgeShade = 0.8 + 0.2 * (1 - r / 0.88)
    splats.push({
      pos: [Math.cos(a) * r, y, Math.sin(a) * r],
      scale: [0.025, 0.016, 0.025],
      rgba: [212 * edgeShade, 200 * edgeShade, 180 * edgeShade, 246],
    })
  }

  return splats
}

const outDir = path.resolve('public/generated-models')
mkdirSync(outDir, { recursive: true })

const bioSplats = buildBioCellSplats()
const bioBuf = encodeSplatBuffer(bioSplats)
writeFileSync(path.join(outDir, 'sharp-biocell-gs.splat'), bioBuf)

const crystalSplats = buildCrystalSculptureSplats()
const crystalBuf = encodeSplatBuffer(crystalSplats)
writeFileSync(path.join(outDir, 'sharp-crystal-sculpture-gs.splat'), crystalBuf)

console.log(JSON.stringify({
  'sharp-biocell-gs.splat': { splatCount: bioSplats.length, bytes: bioBuf.length },
  'sharp-crystal-sculpture-gs.splat': { splatCount: crystalSplats.length, bytes: crystalBuf.length },
}, null, 2))
