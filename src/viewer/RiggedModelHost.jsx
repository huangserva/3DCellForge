import { useEffect, useRef } from 'react'
import { useFrame } from '@react-three/fiber'
import * as THREE from 'three'
import { AUTO_RIG_CLIP_PRESETS, buildAutoRiggedAsset, exportRiggedObjectAsGlb } from '../lib/autoRigEngine.js'
import { orientationToRadians } from '../lib/orientationQa.js'
import { advanceScanShaderTime, createProceduralClayMatcapTexture, createShaderModeMaterial, createWireOverlayMaterial } from './shaderModes.js'

function disposeSkeletonHelper(helper) {
  if (!helper) return
  if (typeof helper.dispose === 'function') {
    helper.dispose()
    return
  }
  helper.geometry?.dispose?.()
  if (Array.isArray(helper.material)) {
    helper.material.forEach((m) => m?.dispose?.())
  } else {
    helper.material?.dispose?.()
  }
}

/**
 * Hosts a rigged + animated Three.js asset (either native GLB skeletal animations or
 * procedurally auto-rigged 9-bone SkinnedMesh) with AnimationMixer playback, SkeletonHelper,
 * shader mode support, and strict paired GPU resource disposal.
 */
export function RiggedModelHost({
  sourceScene,
  nativeAnimations = [],
  shaderMode = 'pbr',
  orientation = null,
  proofMode = false,
  activeClipId = 'idle',
  playing = true,
  loop = true,
  speed = 1,
  seekSignal = null,
  showSkeleton = true,
  language = 'en',
  onRigReady = null,
  onTimeUpdate = null,
}) {
  const hostGroupRef = useRef(null)
  const rigBundleRef = useRef(null)
  const mixerRef = useRef(null)
  const activeActionRef = useRef(null)
  const lastUiReportRef = useRef(0)
  const callbacksRef = useRef({ onRigReady, onTimeUpdate, language })

  useEffect(() => {
    callbacksRef.current = { onRigReady, onTimeUpdate, language }
  }, [language, onRigReady, onTimeUpdate])

  // Paired build + dispose of rigged SkinnedMesh, Skeleton, and AnimationMixer
  useEffect(() => {
    const host = hostGroupRef.current
    if (!host || !sourceScene) return undefined

    const hasNative = Array.isArray(nativeAnimations) && nativeAnimations.length > 0
    let rootObject = null
    let clips = []
    let boneCount = 0
    let cleanupRig = null

    // Clone & normalize source scene into centered unit-scale frame matching AssetStage (3.25)
    const normalized = sourceScene.clone(true)
    const box = new THREE.Box3().setFromObject(normalized)
    const center = box.getCenter(new THREE.Vector3())
    const size = box.getSize(new THREE.Vector3())
    const longest = Math.max(size.x, size.y, size.z) || 1
    const scale = 3.25 / longest
    normalized.position.copy(center).multiplyScalar(-scale)
    normalized.scale.setScalar(scale)
    normalized.updateMatrixWorld(true)

    if (hasNative) {
      rootObject = normalized
      clips = nativeAnimations
      rootObject.traverse((node) => {
        if (node.isBone) boneCount += 1
      })
      cleanupRig = () => {
        rootObject.traverse((node) => {
          if (!node.isMesh) return
          if (Array.isArray(node.material)) node.material.forEach((m) => m?.dispose?.())
          else node.material?.dispose?.()
        })
      }
    } else {
      const built = buildAutoRiggedAsset(normalized)
      rootObject = built.rigRoot
      clips = built.clips
      boneCount = built.boneCount
      cleanupRig = built.dispose
    }

    // Store original materials so shader modes can swap and restore cleanly without leaking
    rootObject.traverse((node) => {
      if (node.isMesh && node.material) {
        node.userData.__origRigMaterial = node.material
      }
    })

    const mixer = new THREE.AnimationMixer(rootObject)
    host.add(rootObject)

    const bundle = {
      rootObject,
      clips,
      boneCount,
      hasNative,
      exportGlb: (fileName) => exportRiggedObjectAsGlb(rootObject, clips, fileName),
    }
    rigBundleRef.current = bundle
    mixerRef.current = mixer

    const presetMap = new Map(AUTO_RIG_CLIP_PRESETS.map((p) => [p.id, p]))
    const clipMeta = clips.map((clip, index) => {
      const preset = presetMap.get(clip.name)
      const label = preset
        ? (callbacksRef.current.language === 'zh' ? preset.zhLabel : preset.label)
        : (clip.name || `Clip ${index + 1}`)
      return {
        id: clip.name || `clip-${index}`,
        name: label,
        duration: Number(clip.duration) || 2.0,
      }
    })

    callbacksRef.current.onRigReady?.({
      boneCount,
      hasNativeAnimations: hasNative,
      clips: clipMeta,
      exportGlb: bundle.exportGlb,
    })

    return () => {
      activeActionRef.current = null
      mixer.stopAllAction()
      mixer.uncacheRoot(rootObject)
      mixerRef.current = null
      rigBundleRef.current = null
      host.remove(rootObject)
      cleanupRig?.()
      callbacksRef.current.onRigReady?.(null)
    }
  }, [nativeAnimations, sourceScene])

  // Paired SkeletonHelper + bone joint spheres mount + dispose
  useEffect(() => {
    const host = hostGroupRef.current
    const bundle = rigBundleRef.current
    if (!host || !bundle?.rootObject || !showSkeleton) return undefined

    const helper = new THREE.SkeletonHelper(bundle.rootObject)
    helper.renderOrder = 25
    if (helper.material) {
      helper.material.depthTest = false
      helper.material.transparent = true
      helper.material.opacity = 0.96
      helper.material.linewidth = 2
    }
    host.add(helper)

    const jointGeo = new THREE.SphereGeometry(0.065, 14, 14)
    const jointMat = new THREE.MeshBasicMaterial({
      color: '#00f0ff',
      depthTest: false,
      transparent: true,
      opacity: 0.94,
    })
    const jointMarkers = []
    bundle.rootObject.traverse((node) => {
      if (!node.isBone) return
      const marker = new THREE.Mesh(jointGeo, jointMat)
      marker.renderOrder = 26
      marker.userData.__isJointMarker = true
      node.add(marker)
      jointMarkers.push({ bone: node, marker })
    })

    return () => {
      jointMarkers.forEach(({ bone, marker }) => bone.remove(marker))
      jointGeo.dispose()
      jointMat.dispose()
      host.remove(helper)
      disposeSkeletonHelper(helper)
    }
  }, [showSkeleton, sourceScene, nativeAnimations])

  // Apply shader enhancement mode cleanly on top of rigged meshes & dispose on change
  useEffect(() => {
    const bundle = rigBundleRef.current
    if (!bundle?.rootObject) return undefined
    if (!shaderMode || shaderMode === 'pbr') return undefined

    const clayTex = shaderMode === 'clay' ? createProceduralClayMatcapTexture(256) : null
    const overrideMat = createShaderModeMaterial(shaderMode, { clayMatcapTexture: clayTex })
    const wireMat = shaderMode === 'wireOverlay' ? createWireOverlayMaterial() : null
    const wireOverlays = []

    if (overrideMat) {
      bundle.rootObject.traverse((node) => {
        if (!node.isMesh || node.userData.__isWireOverlay) return
        node.material = overrideMat
        if (wireMat && node.geometry) {
          const overlay = node.isSkinnedMesh
            ? new THREE.SkinnedMesh(node.geometry, wireMat)
            : new THREE.Mesh(node.geometry, wireMat)
          overlay.userData.__isWireOverlay = true
          overlay.renderOrder = 12
          if (node.isSkinnedMesh && node.skeleton) {
            overlay.bind(node.skeleton, node.bindMatrix)
          }
          node.parent?.add(overlay)
          wireOverlays.push(overlay)
        }
      })
    }

    return () => {
      wireOverlays.forEach((ov) => ov.parent?.remove(ov))
      bundle.rootObject.traverse((node) => {
        if (node.isMesh && node.userData.__origRigMaterial) {
          node.material = node.userData.__origRigMaterial
        }
      })
      overrideMat?.dispose?.()
      wireMat?.dispose?.()
      clayTex?.dispose?.()
    }
  }, [shaderMode, sourceScene, nativeAnimations])

  // Switch active AnimationClip & loop/speed settings cleanly
  useEffect(() => {
    const mixer = mixerRef.current
    const bundle = rigBundleRef.current
    if (!mixer || !bundle?.clips?.length) return undefined

    const clip = bundle.clips.find((c) => c.name === activeClipId) || bundle.clips[0]
    const action = mixer.clipAction(clip)
    action.reset()
    action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1)
    action.clampWhenFinished = !loop
    action.timeScale = speed
    action.play()
    action.paused = !playing
    activeActionRef.current = action
    mixer.update(0)

    return () => {
      action.stop()
    }
  }, [activeClipId, loop, playing, speed, sourceScene, nativeAnimations])

  // Seek timeline on scrubber drag
  useEffect(() => {
    if (!seekSignal || !Number.isFinite(seekSignal.time)) return
    const action = activeActionRef.current
    const mixer = mixerRef.current
    if (!action || !mixer) return
    action.time = Math.max(0, Math.min(action.getClip()?.duration || 2, seekSignal.time))
    mixer.update(0)
  }, [seekSignal])

  useFrame((state, delta) => {
    const mixer = mixerRef.current
    const action = activeActionRef.current
    if (mixer && action) {
      if (playing) {
        mixer.update(Math.min(0.05, delta))
      }
      const now = state.clock.elapsedTime
      if (now - lastUiReportRef.current > 0.08) {
        lastUiReportRef.current = now
        const dur = action.getClip()?.duration || 1
        callbacksRef.current.onTimeUpdate?.(action.time % Math.max(0.001, dur), dur)
      }
    }
    if (shaderMode === 'scan' && rigBundleRef.current?.rootObject) {
      advanceScanShaderTime(rigBundleRef.current.rootObject, state.clock.elapsedTime)
    }
  })

  const [pitchRad, yawRad, rollRad] = orientationToRadians(orientation)

  return (
    <group
      ref={hostGroupRef}
      scale={proofMode ? 0.92 : 1}
      rotation={[-0.12 + pitchRad, -0.2 + yawRad, rollRad]}
      name="rigged-model-host"
    />
  )
}
