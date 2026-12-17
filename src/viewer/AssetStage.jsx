import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import { ContactShadows, useGLTF } from '@react-three/drei'
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js'
import * as THREE from 'three'
import { extractSceneMetrics, getKnownModelFileBytes } from '../lib/modelQuality.js'
import { captureFourViewComposite, computeGeometricAutoOrientation, orientationToRadians, sampleObjectVertices } from '../lib/orientationQa.js'
import {
  applyExplodeOffset,
  applyLiveMaterialStyling,
  countObjectMeshes,
  createClippingPlane,
  EXPLODE_MAX_DISTANCE,
  prepareSceneParts,
} from '../lib/partSegmentation.js'
import { RiggedModelHost } from './RiggedModelHost.jsx'
import {
  advanceScanShaderTime,
  createProceduralClayMatcapTexture,
  createShaderModeMaterial,
  createWireOverlayMaterial,
} from './shaderModes.js'

const LazySplatStageBundle = lazy(() => import('./SplatAsset.jsx'))

function configureGltfLoader(loader) {
  if (typeof loader?.setMeshoptDecoder === 'function') {
    loader.setMeshoptDecoder(MeshoptDecoder)
  }
}

function setRendererLocalClipping(renderer, enabled) {
  if (renderer) {
    renderer.localClippingEnabled = Boolean(enabled)
  }
}

function ClippingGuidePlane({ clippingConfig }) {
  const edgesGeometry = useMemo(() => {
    const basePlane = new THREE.PlaneGeometry(3.9, 3.9)
    const edges = new THREE.EdgesGeometry(basePlane)
    basePlane.dispose()
    return edges
  }, [])

  useEffect(() => () => {
    edgesGeometry.dispose()
  }, [edgesGeometry])

  if (!clippingConfig?.enabled) return null
  const axis = ['x', 'y', 'z'].includes(clippingConfig.axis) ? clippingConfig.axis : 'y'
  const worldOffset = Math.max(-1.2, Math.min(1.2, Number(clippingConfig.position) || 0)) * 1.75

  const position = axis === 'x'
    ? [worldOffset, 0, 0]
    : axis === 'y'
    ? [0, worldOffset, 0]
    : [0, 0, worldOffset]

  const rotation = axis === 'x'
    ? [0, Math.PI / 2, 0]
    : axis === 'y'
    ? [-Math.PI / 2, 0, 0]
    : [0, 0, 0]

  return (
    <group position={position} rotation={rotation}>
      <mesh renderOrder={20}>
        <planeGeometry args={[3.9, 3.9]} />
        <meshBasicMaterial color="#38bdf8" transparent opacity={0.11} side={THREE.DoubleSide} depthWrite={false} />
      </mesh>
      <lineSegments geometry={edgesGeometry} renderOrder={21}>
        <lineBasicMaterial color="#0284c7" transparent opacity={0.62} />
      </lineSegments>
    </group>
  )
}

export function GeneratedGlbModel({
  modelUrl,
  sourceModelUrl = '',
  proofMode,
  viewMode = 'solid',
  shaderMode = 'pbr',
  clippingConfig = null,
  explodeFactor = 0,
  spatialSplitEnabled = false,
  selectedPartId = '',
  hiddenPartIds = null,
  isolatedPartId = '',
  orientation = null,
  rigConfig = null,
  language = 'en',
  onSelect,
  onSelectPart,
  onSceneMetrics,
  onPartsDetected,
  onModelReady,
  onObjectReady = null,
}) {
  const gl = useThree((state) => state.gl)
  const gltf = useGLTF(modelUrl, true, true, configureGltfLoader)
  const shouldSpatialSplit = Boolean(spatialSplitEnabled || explodeFactor > 0.001)
  const clippingEnabled = Boolean(clippingConfig?.enabled)

  useEffect(() => {
    setRendererLocalClipping(gl, clippingEnabled)
    return () => {
      setRendererLocalClipping(gl, false)
    }
  }, [clippingEnabled, gl])

  const clippingPlane = useMemo(() => createClippingPlane(clippingConfig), [clippingConfig])

  // Build normalized scene + optional spatial split + cloned materials ONCE per (model, spatialSplit, viewMode).
  // Live clipping plane drags and part selection highlights are updated in-place in a separate effect (0 geometry rebuilds).
  const { object, scale, metrics, parts, syntheticSplit, createdMaterials, createdGeometries } = useMemo(() => {
    const cloned = gltf.scene.clone(true)
    const xrayMode = viewMode === 'layers'
    const focusMode = viewMode === 'focus'
    const ownedMaterials = []

    const box = new THREE.Box3().setFromObject(cloned)
    const center = box.getCenter(new THREE.Vector3())
    const size = box.getSize(new THREE.Vector3())
    const longest = Math.max(size.x, size.y, size.z) || 1
    cloned.position.sub(center)

    const { parts: detectedParts, createdGeometries: splitGeos, syntheticSplit: didSplit } = prepareSceneParts(cloned, {
      spatialSplitSingleMesh: shouldSpatialSplit,
    })

    const prepareMaterial = (sourceMaterial) => {
      if (xrayMode) {
        const wireframeMaterial = new THREE.MeshBasicMaterial({
          color: '#60c8df',
          transparent: true,
          opacity: 0.36,
          wireframe: true,
          depthWrite: false,
          side: THREE.DoubleSide,
        })
        ownedMaterials.push(wireframeMaterial)
        return wireframeMaterial
      }

      const material = sourceMaterial?.clone
        ? sourceMaterial.clone()
        : new THREE.MeshStandardMaterial({ color: '#dbe7ea', roughness: 0.42, metalness: 0.04 })

      material.side = THREE.DoubleSide
      material.envMapIntensity = Math.max(material.envMapIntensity || 0, focusMode ? 1.6 : 1.32)

      if ('emissive' in material && material.emissive) {
        material.userData = {
          ...material.userData,
          __baseEmissiveHex: material.emissive.getHex(),
          __baseEmissiveIntensity: material.emissiveIntensity || 0,
        }
      }

      if (focusMode && 'roughness' in material) material.roughness = Math.min(material.roughness ?? 0.48, 0.34)
      if (focusMode && 'metalness' in material) material.metalness = Math.max(material.metalness ?? 0, 0.06)

      material.needsUpdate = true
      ownedMaterials.push(material)
      return material
    }

    cloned.traverse((node) => {
      if (!node.isMesh) return
      node.castShadow = true
      node.receiveShadow = true
      node.renderOrder = xrayMode ? 6 : 0
      if (node.material) {
        node.material = Array.isArray(node.material)
          ? node.material.map((material) => prepareMaterial(material))
          : prepareMaterial(node.material)
        node.userData.__baseMaterial = node.material
      }
    })

    const computedMetrics = extractSceneMetrics(gltf.scene, getKnownModelFileBytes(sourceModelUrl || modelUrl))

    return {
      object: cloned,
      scale: 3.25 / longest,
      metrics: computedMetrics,
      parts: detectedParts,
      syntheticSplit: didSplit,
      createdMaterials: ownedMaterials,
      createdGeometries: splitGeos,
    }
  }, [gltf.scene, modelUrl, shouldSpatialSplit, sourceModelUrl, viewMode])

  // Apply live clipping plane & part highlight in-place on cloned materials without rebuilding geometries (M1)
  useEffect(() => {
    if (shaderMode && shaderMode !== 'pbr' && viewMode !== 'layers') return
    applyLiveMaterialStyling(object, { viewMode, clippingPlane, selectedPartId })
  }, [clippingPlane, object, selectedPartId, shaderMode, viewMode])

  const activeShaderMatsRef = useRef([])
  const clippingPlaneRef = useRef(clippingPlane)

  useEffect(() => {
    clippingPlaneRef.current = clippingPlane
  }, [clippingPlane])

  // Apply procedural shader enhancement modes (Clay/Fresnel/Triplanar/Wire+Solid/Scan) with 0 geometry rebuild & strict disposal (L3: excludes clippingPlane)
  useEffect(() => {
    if (!shaderMode || shaderMode === 'pbr' || viewMode === 'layers' || rigConfig?.enabled) {
      activeShaderMatsRef.current = []
      return undefined
    }
    const clayTex = shaderMode === 'clay' ? createProceduralClayMatcapTexture(256) : null
    const overrideMat = createShaderModeMaterial(shaderMode, { clayMatcapTexture: clayTex })
    const wireMat = shaderMode === 'wireOverlay' ? createWireOverlayMaterial() : null
    const wireOverlays = []
    const trackedMats = []

    if (overrideMat) {
      const initialPlanes = clippingPlaneRef.current ? [clippingPlaneRef.current] : []
      overrideMat.clippingPlanes = initialPlanes
      trackedMats.push(overrideMat)
      if (wireMat) {
        wireMat.clippingPlanes = initialPlanes
        trackedMats.push(wireMat)
      }
      object.traverse((node) => {
        if (!node.isMesh || node.userData?.__isWireOverlay) return
        node.material = overrideMat
        if (wireMat && node.geometry) {
          const overlay = new THREE.Mesh(node.geometry, wireMat)
          overlay.userData.__isWireOverlay = true
          overlay.renderOrder = 12
          node.add(overlay)
          wireOverlays.push(overlay)
        }
      })
    }
    activeShaderMatsRef.current = trackedMats

    return () => {
      activeShaderMatsRef.current = []
      wireOverlays.forEach((ov) => ov.parent?.remove(ov))
      object.traverse((node) => {
        if (node.isMesh && !node.userData?.__isWireOverlay && node.userData.__baseMaterial) {
          node.material = node.userData.__baseMaterial
        }
      })
      overrideMat?.dispose?.()
      wireMat?.dispose?.()
      clayTex?.dispose?.()
    }
  }, [object, rigConfig?.enabled, shaderMode, viewMode])

  // Update active shader override clipping planes IN-PLACE when dragging section cut slider (L3: 0 texture/shader rebuild)
  useEffect(() => {
    if (!activeShaderMatsRef.current.length) return
    const planes = clippingPlane ? [clippingPlane] : []
    activeShaderMatsRef.current.forEach((mat) => {
      mat.clippingPlanes = planes
    })
  }, [clippingPlane])

  useFrame((state) => {
    if (shaderMode === 'scan' && !rigConfig?.enabled) {
      advanceScanShaderTime(object, state.clock.elapsedTime)
    }
  })

  // Track active GLB scene root for automation/export and clear ref immediately on unmount or model switch (M2)
  useEffect(() => {
    onObjectReady?.(object)
    return () => {
      onObjectReady?.(null)
    }
  }, [object, onObjectReady])

  // Apply non-destructive per-part visibility & radial explode offsets without rebuilding geometries
  useEffect(() => {
    const hiddenSet = hiddenPartIds instanceof Set ? hiddenPartIds : new Set(hiddenPartIds || [])
    object.traverse((node) => {
      if (!node.isMesh) return
      const partId = node.userData?.semanticPart || ''
      if (isolatedPartId) {
        node.visible = partId === isolatedPartId
      } else {
        node.visible = !hiddenSet.has(partId)
      }
    })
    applyExplodeOffset(object, explodeFactor, EXPLODE_MAX_DISTANCE)
  }, [explodeFactor, hiddenPartIds, isolatedPartId, object])

  // Dispose cloned materials & synthetic split geometries on unmount or dependency rebuild
  useEffect(() => () => {
    createdMaterials.forEach((material) => {
      if (typeof material?.dispose === 'function') material.dispose()
    })
    createdGeometries.forEach((geometry) => {
      if (typeof geometry?.dispose === 'function') geometry.dispose()
    })
  }, [createdGeometries, createdMaterials])

  useEffect(() => {
    const resolvedKey = sourceModelUrl || modelUrl
    if (typeof onSceneMetrics === 'function' && metrics) {
      onSceneMetrics(resolvedKey, metrics)
    }
    if (typeof onPartsDetected === 'function') {
      onPartsDetected(parts, syntheticSplit)
    }
    onModelReady?.(resolvedKey)
  }, [metrics, modelUrl, onModelReady, onPartsDetected, onSceneMetrics, parts, sourceModelUrl, syntheticSplit])

  const [pitchRad, yawRad, rollRad] = orientationToRadians(orientation)
  const useRiggedHost = Boolean(rigConfig?.enabled)

  if (useRiggedHost) {
    return (
      <RiggedModelHost
        sourceScene={gltf.scene}
        nativeAnimations={gltf.animations || []}
        shaderMode={shaderMode}
        orientation={orientation}
        proofMode={proofMode}
        activeClipId={rigConfig.activeClipId || 'idle'}
        playing={rigConfig.playing ?? true}
        loop={rigConfig.loop ?? true}
        speed={rigConfig.speed || 1}
        seekSignal={rigConfig.seekSignal || null}
        showSkeleton={rigConfig.showSkeleton ?? true}
        language={language}
        onRigReady={rigConfig.onRigReady}
        onTimeUpdate={rigConfig.onTimeUpdate}
      />
    )
  }

  return (
    <group
      scale={scale * (proofMode ? 0.92 : 1)}
      rotation={[-0.12 + pitchRad, -0.2 + yawRad, rollRad]}
      onClick={(event) => {
        event.stopPropagation()
        const partId = event.object?.userData?.semanticPart || 'membrane'
        if (typeof onSelectPart === 'function' && partId) {
          onSelectPart(partId)
        }
        onSelect?.('membrane')
      }}
    >
      <primitive object={object} />
    </group>
  )
}

function StageAutomationBridge({
  exportRootRef,
  glbObjectRef,
  explodeFactor = 0,
  onEnsureSpatialSplit = null,
  onStageApiReady,
  language = 'en',
}) {
  const { gl, scene, camera } = useThree()
  const explodeFactorRef = useRef(explodeFactor)

  useEffect(() => {
    explodeFactorRef.current = explodeFactor
  }, [explodeFactor])

  useEffect(() => {
    if (typeof onStageApiReady !== 'function') return undefined

    const api = {
      getCanvas: () => gl?.domElement || null,
      getCameraState: () => ({
        position: camera.position.toArray(),
        quaternion: camera.quaternion.toArray(),
        fov: camera.fov,
        explodeFactor: explodeFactorRef.current,
      }),
      prepareForPreset: async (presetName) => {
        if (presetName !== 'explodeDemo') return
        if (!glbObjectRef?.current) return
        if (countObjectMeshes(glbObjectRef.current) > 1) return
        if (typeof onEnsureSpatialSplit !== 'function') return
        onEnsureSpatialSplit()
        const deadline = Date.now() + 1500
        while (Date.now() < deadline) {
          await new Promise((resolve) => {
            if (typeof globalThis.requestAnimationFrame === 'function') {
              globalThis.requestAnimationFrame(() => resolve())
            } else {
              globalThis.setTimeout(resolve, 16)
            }
          })
          if (glbObjectRef?.current && countObjectMeshes(glbObjectRef.current) > 1) {
            break
          }
        }
      },
      restoreCameraState: (saved) => {
        if (glbObjectRef?.current) {
          const restoredExplode = Number.isFinite(saved?.explodeFactor) ? saved.explodeFactor : explodeFactorRef.current
          applyExplodeOffset(glbObjectRef.current, restoredExplode, EXPLODE_MAX_DISTANCE)
        }
        if (!saved) {
          gl.render(scene, camera)
          return
        }
        camera.position.fromArray(saved.position)
        camera.quaternion.fromArray(saved.quaternion)
        if (Number.isFinite(saved.fov)) {
          camera.fov = saved.fov
          camera.updateProjectionMatrix()
        }
        camera.updateMatrixWorld(true)
        gl.render(scene, camera)
      },
      renderDeterministicFrame: (frameState) => {
        if (!frameState) return
        if (Array.isArray(frameState.cameraPosition)) {
          camera.position.set(frameState.cameraPosition[0], frameState.cameraPosition[1], frameState.cameraPosition[2])
        }
        const target = Array.isArray(frameState.cameraTarget) ? frameState.cameraTarget : [0, 0, 0]
        camera.lookAt(target[0], target[1], target[2])
        camera.updateMatrixWorld(true)

        if (glbObjectRef?.current && Number.isFinite(frameState.explodeFactor)) {
          applyExplodeOffset(glbObjectRef.current, frameState.explodeFactor, EXPLODE_MAX_DISTANCE)
        }

        const prevLocalClip = gl.localClippingEnabled
        const clipEnabled = Boolean(frameState.clipping?.enabled)
        const tempPlane = clipEnabled ? createClippingPlane(frameState.clipping) : null
        const patchedMaterials = []
        if (clipEnabled && tempPlane && exportRootRef?.current) {
          gl.localClippingEnabled = true
          exportRootRef.current.traverse((node) => {
            if (!node.isMesh || !node.material) return
            const mats = Array.isArray(node.material) ? node.material : [node.material]
            mats.forEach((mat) => {
              patchedMaterials.push({ mat, prevPlanes: mat.clippingPlanes })
              mat.clippingPlanes = [tempPlane]
            })
          })
        }

        const savedToneMapping = gl.toneMapping
        const savedExposure = gl.toneMappingExposure
        try {
          gl.toneMapping = THREE.ACESFilmicToneMapping
          gl.toneMappingExposure = 1.06
          gl.render(scene, camera)
        } finally {
          gl.toneMapping = savedToneMapping
          gl.toneMappingExposure = savedExposure
          gl.localClippingEnabled = prevLocalClip
          patchedMaterials.forEach(({ mat, prevPlanes }) => {
            mat.clippingPlanes = prevPlanes
          })
        }
      },
      captureFourViewGrid: () => captureFourViewComposite({ gl, scene, camera, language }),
      analyzeGeometryOrientation: () => {
        const points = sampleObjectVertices(exportRootRef?.current, 4500)
        return computeGeometricAutoOrientation(points)
      },
    }

    onStageApiReady(api)
    return () => onStageApiReady(null)
  }, [camera, exportRootRef, gl, glbObjectRef, language, onEnsureSpatialSplit, onStageApiReady, scene])

  return null
}

export function AssetStage({
  exportRootRef,
  exportName,
  generatedModelUrl,
  resolvedModelUrl,
  splatUrl = '',
  resolvedSplatUrl = '',
  hybridSplatUrl = '',
  resolvedHybridSplatUrl = '',
  proofMode = false,
  viewMode = 'solid',
  shaderMode = 'pbr',
  clippingConfig = null,
  explodeFactor = 0,
  spatialSplitEnabled = false,
  selectedPartId = '',
  hiddenPartIds = null,
  isolatedPartId = '',
  orientation = null,
  rigConfig = null,
  environmentPreset = 'studio',
  language = 'en',
  onSelect,
  onSelectPart,
  onSceneMetrics,
  onPartsDetected,
  onEnsureSpatialSplit = null,
  onStageApiReady,
  starterFallback = null,
  splatSlot = null,
}) {
  const [bakedModelKey, setBakedModelKey] = useState('')
  const glbObjectRef = useRef(null)
  const handleModelReady = useCallback((modelKey) => {
    setBakedModelKey(modelKey || '')
  }, [])
  const handleObjectReady = useCallback((obj) => {
    glbObjectRef.current = obj
  }, [])

  const hasAnySplat = Boolean(splatUrl || hybridSplatUrl)
  const shadowColor = environmentPreset === 'gallery' ? '#070605' : '#5e4e3a'
  const shadowOpacity = environmentPreset === 'gallery' ? 0.56 : 0.36
  const shadowKey = `${exportName}-${generatedModelUrl || splatUrl || 'starter'}-${bakedModelKey}-${environmentPreset}-${Math.round((orientation?.yawDeg || 0) / 90)}`

  return (
    <>
      {hasAnySplat && Boolean(splatSlot) && (
        <Suspense fallback={null}>
          <LazySplatStageBundle includeRenderer url="" />
        </Suspense>
      )}
      <group ref={exportRootRef} name={exportName}>
        {splatUrl ? (
          splatSlot || (
            <Suspense fallback={null}>
              <LazySplatStageBundle
                includeRenderer
                url={resolvedSplatUrl || splatUrl}
                sourceUrl={splatUrl}
                orientation={orientation}
                proofMode={proofMode}
                onMetrics={onSceneMetrics}
                onModelReady={handleModelReady}
              />
            </Suspense>
          )
        ) : generatedModelUrl ? (
          <>
            <Suspense fallback={null}>
              <GeneratedGlbModel
                modelUrl={resolvedModelUrl}
                sourceModelUrl={generatedModelUrl}
                proofMode={proofMode}
                viewMode={viewMode}
                shaderMode={shaderMode}
                clippingConfig={clippingConfig}
                explodeFactor={explodeFactor}
                spatialSplitEnabled={spatialSplitEnabled}
                selectedPartId={selectedPartId}
                hiddenPartIds={hiddenPartIds}
                isolatedPartId={isolatedPartId}
                orientation={orientation}
                rigConfig={rigConfig}
                language={language}
                onSelect={onSelect}
                onSelectPart={onSelectPart}
                onSceneMetrics={onSceneMetrics}
                onPartsDetected={onPartsDetected}
                onModelReady={handleModelReady}
                onObjectReady={handleObjectReady}
              />
            </Suspense>
            {hybridSplatUrl && (
              <Suspense fallback={null}>
                <LazySplatStageBundle
                  includeRenderer
                  url={resolvedHybridSplatUrl || hybridSplatUrl}
                  sourceUrl={hybridSplatUrl}
                  orientation={orientation}
                  proofMode={proofMode}
                  targetSpan={2.45}
                  positionOffset={[2.1, 0, -0.35]}
                />
              </Suspense>
            )}
          </>
        ) : (
          starterFallback
        )}
      </group>
      <ClippingGuidePlane clippingConfig={clippingConfig} />
      <StageAutomationBridge
        exportRootRef={exportRootRef}
        glbObjectRef={glbObjectRef}
        explodeFactor={explodeFactor}
        onEnsureSpatialSplit={onEnsureSpatialSplit}
        onStageApiReady={onStageApiReady}
        language={language}
      />
      <ContactShadows
        key={shadowKey}
        frames={1}
        position={[0, -1.36, 0]}
        opacity={shadowOpacity}
        scale={5.8}
        blur={1.85}
        far={3.2}
        resolution={512}
        color={shadowColor}
      />
    </>
  )
}
