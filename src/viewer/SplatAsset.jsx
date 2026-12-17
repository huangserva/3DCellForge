import { useEffect, useRef } from 'react'
import { useThree } from '@react-three/fiber'
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark'
import * as THREE from 'three'
import { getKnownModelFileBytes } from '../lib/modelQuality.js'
import { orientationToRadians } from '../lib/orientationQa.js'
import { inferSplatFileType } from '../lib/splatUtils.js'

function applyNormalizedSplatTransform(container, splatMesh, targetSpan) {
  if (!container || !splatMesh) return
  const box = typeof splatMesh.getBoundingBox === 'function' ? splatMesh.getBoundingBox(true) : null
  if (box && !box.isEmpty()) {
    const center = box.getCenter(new THREE.Vector3())
    const size = box.getSize(new THREE.Vector3())
    const longest = Math.max(size.x, size.y, size.z)
    if (Number.isFinite(longest) && longest > 1e-4) {
      const scale = targetSpan / longest
      container.scale.setScalar(scale)
      splatMesh.position.set(-center.x, -center.y, -center.z)
      return
    }
  }
  container.scale.setScalar(1)
  splatMesh.position.set(0, 0, 0)
}

/**
 * Mounts a Spark.js SparkRenderer imperatively inside a Three.js Group.
 * Paired create + dispose inside a single useEffect([gl]) ensures React 19 <StrictMode>
 * remounts always allocate a fresh GPU instance and never use a disposed renderer.
 */
export function SparkRendererHost() {
  const gl = useThree((state) => state.gl)
  const hostRef = useRef(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host || !gl) return undefined

    const spark = new SparkRenderer({ renderer: gl })
    host.add(spark)

    return () => {
      host.remove(spark)
      if (typeof spark.dispose === 'function') {
        spark.dispose()
      }
    }
  }, [gl])

  return <group ref={hostRef} name="spark-renderer-host" />
}

/**
 * Renders any 3D Gaussian Splatting asset (.splat, .spz, .ply, .ksplat) via Spark.js SplatMesh.
 * Paired create + dispose lives strictly inside useEffect([url, fileType]); parent callbacks
 * and targetSpan are synced via refs so callback identity changes never dispose a live SplatMesh.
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
  const containerRef = useRef(null)
  const activeMeshRef = useRef(null)
  const optionsRef = useRef({ sourceUrl, targetSpan, onMetrics, onModelReady, onError })
  const fileType = inferSplatFileType(sourceUrl || url)

  useEffect(() => {
    optionsRef.current = { sourceUrl, targetSpan, onMetrics, onModelReady, onError }
  }, [onError, onMetrics, onModelReady, sourceUrl, targetSpan])

  // Re-normalize scale without recreating or disposing SplatMesh when targetSpan changes
  useEffect(() => {
    if (containerRef.current && activeMeshRef.current?.isInitialized) {
      applyNormalizedSplatTransform(containerRef.current, activeMeshRef.current, targetSpan)
    }
  }, [targetSpan])

  // Strict 1:1 create/dispose lifecycle scoped ONLY to [url, fileType]
  useEffect(() => {
    const container = containerRef.current
    if (!container || !url) return undefined

    let cancelled = false
    const splatMesh = new SplatMesh({ url, fileType })
    activeMeshRef.current = splatMesh
    container.scale.setScalar(1)
    container.add(splatMesh)

    Promise.resolve(splatMesh.initialized)
      .then(() => {
        if (cancelled) return
        const {
          sourceUrl: latestSourceUrl,
          targetSpan: latestSpan,
          onMetrics: latestOnMetrics,
          onModelReady: latestOnModelReady,
        } = optionsRef.current
        const resolvedKey = latestSourceUrl || url

        applyNormalizedSplatTransform(container, splatMesh, latestSpan)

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
        latestOnMetrics?.(resolvedKey, metrics)
        latestOnModelReady?.(resolvedKey)
      })
      .catch((error) => {
        if (cancelled) return
        optionsRef.current.onError?.(error)
      })

    return () => {
      cancelled = true
      if (activeMeshRef.current === splatMesh) {
        activeMeshRef.current = null
      }
      container.remove(splatMesh)
      if (typeof splatMesh.dispose === 'function') {
        splatMesh.dispose()
      }
    }
  }, [fileType, url])

  const [pitchRad, yawRad, rollRad] = orientationToRadians(orientation)

  return (
    <group
      position={positionOffset}
      scale={proofMode ? 0.92 : 1}
      rotation={[pitchRad, yawRad, rollRad]}
    >
      <group ref={containerRef} name="spark-splat-container" />
    </group>
  )
}

/**
 * Default async-split bundle component (L4) for lazy-loading Spark.js only when a 3DGS asset is rendered.
 */
export default function SplatStageBundle({
  includeRenderer = true,
  url = '',
  sourceUrl = '',
  orientation = null,
  proofMode = false,
  targetSpan = 2.65,
  positionOffset = [0, 0, 0],
  onMetrics = null,
  onModelReady = null,
  onError = null,
}) {
  return (
    <>
      {includeRenderer && <SparkRendererHost />}
      {url && (
        <GaussianSplatModel
          url={url}
          sourceUrl={sourceUrl}
          orientation={orientation}
          proofMode={proofMode}
          targetSpan={targetSpan}
          positionOffset={positionOffset}
          onMetrics={onMetrics}
          onModelReady={onModelReady}
          onError={onError}
        />
      )}
    </>
  )
}
