import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
import { dedup, meshopt, prune, quantize, simplify, textureCompress, weld } from '@gltf-transform/functions'
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer'
import sharp from 'sharp'

let cachedIoPromise = null

async function getNodeIo() {
  if (!cachedIoPromise) {
    cachedIoPromise = (async () => {
      await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready, MeshoptSimplifier.ready])
      return new NodeIO()
        .registerExtensions(ALL_EXTENSIONS)
        .registerDependencies({
          'meshopt.decoder': MeshoptDecoder,
          'meshopt.encoder': MeshoptEncoder,
        })
    })().catch((error) => {
      cachedIoPromise = null
      throw error
    })
  }
  return cachedIoPromise
}

function countDocumentTriangles(document) {
  let triangles = 0
  for (const mesh of document.getRoot().listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      const indices = primitive.getIndices()
      if (indices) {
        triangles += Math.floor(indices.getCount() / 3)
      } else {
        const position = primitive.getAttribute('POSITION')
        if (position) triangles += Math.floor(position.getCount() / 3)
      }
    }
  }
  return triangles
}

export async function optimizeGlbBuffer(inputBuffer, options = {}) {
  const originalBytes = Buffer.isBuffer(inputBuffer) ? inputBuffer.length : 0
  if (!Buffer.isBuffer(inputBuffer) || originalBytes < 32) {
    return {
      buffer: inputBuffer,
      optimized: false,
      fallback: true,
      reason: 'Input is not a valid GLB buffer.',
      originalBytes,
      optimizedBytes: originalBytes,
      savedBytes: 0,
      reductionRatio: 0,
    }
  }

  if (options.enabled === false) {
    return {
      buffer: inputBuffer,
      optimized: false,
      fallback: false,
      reason: 'Optimization disabled.',
      originalBytes,
      optimizedBytes: originalBytes,
      savedBytes: 0,
      reductionRatio: 0,
    }
  }

  const maxTextureSize = Number(options.maxTextureSize || 2048)
  const simplifyThresholdTriangles = Number(options.simplifyThresholdTriangles ?? 400_000)
  const targetTriangles = Number(options.targetTriangles ?? 250_000)
  const meshoptLevel = options.meshoptLevel || 'medium'

  try {
    const io = await getNodeIo()
    const document = await io.readBinary(new Uint8Array(inputBuffer))
    const trianglesBefore = countDocumentTriangles(document)

    const transforms = [
      dedup(),
      prune(),
      textureCompress({
        encoder: sharp,
        targetFormat: 'webp',
        resize: [maxTextureSize, maxTextureSize],
        quality: Number(options.textureQuality || 86),
      }),
    ]

    if (simplifyThresholdTriangles > 0 && trianglesBefore > simplifyThresholdTriangles) {
      const ratio = Math.max(0.12, Math.min(0.85, targetTriangles / trianglesBefore))
      transforms.push(
        weld(),
        simplify({
          simplifier: MeshoptSimplifier,
          ratio,
          error: Number(options.simplifyError ?? 0.0005),
          lockBorder: true,
        }),
      )
    }

    transforms.push(
      quantize(),
      meshopt({ encoder: MeshoptEncoder, level: meshoptLevel }),
    )

    await document.transform(...transforms)
    const outputUint8 = await io.writeBinary(document)
    const outputBuffer = Buffer.from(outputUint8)

    if (outputBuffer.length < 32 || outputBuffer.subarray(0, 4).toString('ascii') !== 'glTF') {
      throw new Error('Optimized output failed glTF binary header validation.')
    }

    if (outputBuffer.length >= originalBytes) {
      return {
        buffer: inputBuffer,
        optimized: false,
        fallback: true,
        reason: 'Optimized buffer was not smaller than original; kept original.',
        originalBytes,
        optimizedBytes: originalBytes,
        savedBytes: 0,
        reductionRatio: 0,
      }
    }

    const savedBytes = originalBytes - outputBuffer.length
    return {
      buffer: outputBuffer,
      optimized: true,
      fallback: false,
      reason: '',
      originalBytes,
      optimizedBytes: outputBuffer.length,
      savedBytes,
      reductionRatio: Number((savedBytes / originalBytes).toFixed(4)),
      trianglesBefore,
      trianglesAfter: countDocumentTriangles(document),
    }
  } catch (error) {
    return {
      buffer: inputBuffer,
      optimized: false,
      fallback: true,
      reason: error instanceof Error ? error.message : 'GLB optimization failed.',
      originalBytes,
      optimizedBytes: originalBytes,
      savedBytes: 0,
      reductionRatio: 0,
    }
  }
}
