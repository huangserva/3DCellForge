import { useEffect, useMemo, useState } from 'react'
import { useThree } from '@react-three/fiber'
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark'
import * as THREE from 'three'
import { getKnownModelFileBytes } from '../lib/modelQuality.js'
import { orientationToRadians } from '../lib/orientationQa.js'
import { inferSplatFileType } from '../lib/splatUtils.js'

/**
 * Mounts a Spark.js SparkRenderer inside the current Three.js Scene and cleanly disposes
 * all GPU sorting buffers and shader resources on unmount.
 */
export function SparkRendererHost() {
  const gl = useThree((state) => state.gl)

  const spark = useMemo(() => new SparkRenderer({ renderer: gl }), [gl])

  useEffect(() => () => {
    if (typeof spark?.dispose === 'function') {
      spark.dispose()
    }
  }, [spark])

  return <primitive object={spark} />
}

/**
 * Renders any 3D Gaussian Splatting asset (.splat, .spz, .ply, .ksplat) via Spark.js SplatMesh
 * with automatic bounding-box normalization, orientation support, metrics reporting, and strict GPU disposal.
 */
export function GaussianSplatModel({
  url,
  sourceUrl = '',
  orientation = null,
  proofMode = false,
  targetSpan = 2.65,
  positionOffset = [0, 0, 0],
  onMetrics = null,
  onModelReady = null,
  onError = null,
}) {
  const [transform, setTransform] = useState({ scale: 1, offset: [0, 0, 0] })
  const fileType = useMemo(() => inferSplatFileType(sourceUrl || url), [sourceUrl, url])

  const splatMesh = useMemo(
    () => new SplatMesh({ url, fileType }),
    [fileType, url],
  )

  useEffect(() => {
    let cancelled = false
    const resolvedKey = sourceUrl || url

    Promise.resolve(splatMesh.initialized)
      .then(() => {
        if (cancelled) return
        const box = typeof splatMesh.getBoundingBox === 'function' ? splatMesh.getBoundingBox(true) : null
        let scale = 1
        let offset = [0, 0, 0]
        if (box && !box.isEmpty()) {
          const center = box.getCenter(new THREE.Vector3())
          const size = box.getSize(new THREE.Vector3())
          const longest = Math.max(size.x, size.y, size.z)
          if (Number.isFinite(longest) && longest > 1e-4) {
            scale = targetSpan / longest
            offset = [-center.x, -center.y, -center.z]
          }
        }
        setTransform({ scale, offset })

        const splatCount = splatMesh.packedSplats?.numSplats
          || (typeof splatMesh.splats?.getNumSplats === 'function' ? splatMesh.splats.getNumSplats() : 0)
          || 0

        const metrics = {
          assetFormat: '3dgs',
          splatCount,
          fileBytes: getKnownModelFileBytes(resolvedKey),
          nodeCount: 1,
          meshCount: 1,
          materialCount: 1,
          textureCount: 0,
          triangleCount: 0,
          inspectedAt: new Date().toISOString(),
        }
        onMetrics?.(resolvedKey, metrics)
        onModelReady?.(resolvedKey)
      })
      .catch((error) => {
        if (cancelled) return
        onError?.(error)
      })

    return () => {
      cancelled = true
      if (typeof splatMesh?.dispose === 'function') {
        splatMesh.dispose()
      }
    }
  }, [onError, onMetrics, onModelReady, sourceUrl, splatMesh, targetSpan, url])

  const [pitchRad, yawRad, rollRad] = orientationToRadians(orientation)

  return (
    <group
      position={positionOffset}
      scale={transform.scale * (proofMode ? 0.92 : 1)}
      rotation={[pitchRad, yawRad, rollRad]}
    >
      <group position={transform.offset}>
        <primitive object={splatMesh} />
      </group>
    </group>
  )
}
