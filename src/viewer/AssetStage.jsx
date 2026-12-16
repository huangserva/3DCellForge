import { Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { ContactShadows, useGLTF } from '@react-three/drei'
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js'
import * as THREE from 'three'
import { extractSceneMetrics, getKnownModelFileBytes } from '../lib/modelQuality.js'

function configureGltfLoader(loader) {
  if (typeof loader?.setMeshoptDecoder === 'function') {
    loader.setMeshoptDecoder(MeshoptDecoder)
  }
}

export function GeneratedGlbModel({
  modelUrl,
  sourceModelUrl = '',
  proofMode,
  viewMode = 'solid',
  clippingPlanes = null,
  explodeFactor = 0,
  onSelect,
  onSceneMetrics,
  onModelReady,
}) {
  const gltf = useGLTF(modelUrl, true, true, configureGltfLoader)

  const { object, scale, metrics, createdMaterials } = useMemo(() => {
    const cloned = gltf.scene.clone(true)
    const xrayMode = viewMode === 'layers'
    const focusMode = viewMode === 'focus'
    const ownedMaterials = []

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

      if (clippingPlanes && Array.isArray(clippingPlanes) && clippingPlanes.length > 0) {
        material.clippingPlanes = clippingPlanes
        material.clipShadows = true
      }

      if (focusMode && 'emissive' in material) {
        material.emissive = new THREE.Color('#12384d')
        material.emissiveIntensity = Math.max(material.emissiveIntensity || 0, 0.12)
      }

      if (focusMode && 'roughness' in material) material.roughness = Math.min(material.roughness ?? 0.48, 0.34)
      if (focusMode && 'metalness' in material) material.metalness = Math.max(material.metalness ?? 0, 0.06)

      material.needsUpdate = true
      ownedMaterials.push(material)
      return material
    }

    const box = new THREE.Box3().setFromObject(cloned)
    const center = box.getCenter(new THREE.Vector3())
    const size = box.getSize(new THREE.Vector3())
    const longest = Math.max(size.x, size.y, size.z) || 1
    cloned.position.sub(center)

    cloned.traverse((node) => {
      if (!node.isMesh) return
      node.castShadow = true
      node.receiveShadow = true
      node.renderOrder = xrayMode ? 6 : 0
      if (node.material) {
        node.material = Array.isArray(node.material)
          ? node.material.map((material) => prepareMaterial(material))
          : prepareMaterial(node.material)
      }

      if (explodeFactor > 0) {
        const meshBox = new THREE.Box3().setFromObject(node)
        const meshCenter = meshBox.getCenter(new THREE.Vector3())
        const direction = meshCenter.normalize()
        node.position.addScaledVector(direction, explodeFactor * 0.45)
      }
    })

    const computedMetrics = extractSceneMetrics(gltf.scene, getKnownModelFileBytes(sourceModelUrl || modelUrl))

    return {
      object: cloned,
      scale: 3.25 / longest,
      metrics: computedMetrics,
      createdMaterials: ownedMaterials,
    }
  }, [clippingPlanes, explodeFactor, gltf.scene, modelUrl, sourceModelUrl, viewMode])

  // Dispose cloned/created materials on unmount or viewMode/model change without touching shared glTF geometries/textures
  useEffect(() => () => {
    createdMaterials.forEach((material) => {
      if (typeof material?.dispose === 'function') material.dispose()
    })
  }, [createdMaterials])

  useEffect(() => {
    const resolvedKey = sourceModelUrl || modelUrl
    if (typeof onSceneMetrics === 'function' && metrics) {
      onSceneMetrics(resolvedKey, metrics)
    }
    onModelReady?.(resolvedKey)
  }, [metrics, modelUrl, onModelReady, onSceneMetrics, sourceModelUrl])

  return (
    <group
      scale={scale * (proofMode ? 0.92 : 1)}
      rotation={[-0.12, -0.2, 0]}
      onClick={(event) => {
        event.stopPropagation()
        const partId = event.object?.userData?.semanticPart || 'membrane'
        onSelect?.(partId)
      }}
    >
      <primitive object={object} />
    </group>
  )
}

export function AssetStage({
  exportRootRef,
  exportName,
  generatedModelUrl,
  resolvedModelUrl,
  splatUrl = '',
  proofMode = false,
  viewMode = 'solid',
  clippingPlanes = null,
  explodeFactor = 0,
  environmentPreset = 'studio',
  onSelect,
  onSceneMetrics,
  starterFallback = null,
  splatSlot = null,
}) {
  const [bakedModelKey, setBakedModelKey] = useState('')
  const handleModelReady = useCallback((modelKey) => {
    setBakedModelKey(modelKey || '')
  }, [])

  const shadowColor = environmentPreset === 'gallery' ? '#070605' : '#5e4e3a'
  const shadowOpacity = environmentPreset === 'gallery' ? 0.56 : 0.36
  const shadowKey = `${exportName}-${generatedModelUrl || 'starter'}-${bakedModelKey}-${environmentPreset}`

  return (
    <>
      <group ref={exportRootRef} name={exportName}>
        {splatUrl && splatSlot ? (
          splatSlot
        ) : generatedModelUrl ? (
          <Suspense fallback={null}>
            <GeneratedGlbModel
              modelUrl={resolvedModelUrl}
              sourceModelUrl={generatedModelUrl}
              proofMode={proofMode}
              viewMode={viewMode}
              clippingPlanes={clippingPlanes}
              explodeFactor={explodeFactor}
              onSelect={onSelect}
              onSceneMetrics={onSceneMetrics}
              onModelReady={handleModelReady}
            />
          </Suspense>
        ) : (
          starterFallback
        )}
      </group>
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
