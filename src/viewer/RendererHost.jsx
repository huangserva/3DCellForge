import { useEffect, useRef, useState } from 'react'
import { Canvas } from '@react-three/fiber'
import * as THREE from 'three'
import { canUseWebGL } from '../lib/webgl.js'
import { isWebGpuSupported, resolveRendererPlan } from './viewerPresets.js'

let cachedAdapterProbePromise = null

async function probeWebGpuHardwareAdapter() {
  if (!isWebGpuSupported()) {
    return { supported: false, reason: 'navigator.gpu unavailable' }
  }
  if (!cachedAdapterProbePromise) {
    cachedAdapterProbePromise = navigator.gpu
      .requestAdapter()
      .then((adapter) => (
        adapter
          ? { supported: true, reason: '' }
          : { supported: false, reason: 'No WebGPU hardware adapter available' }
      ))
      .catch((error) => ({
        supported: false,
        reason: error instanceof Error ? error.message : 'WebGPU adapter probe failed',
      }))
  }
  return cachedAdapterProbePromise
}

async function createWebGpuRendererOrFallback(props, onStatus = null) {
  try {
    const webgpuModule = await import('three/webgpu')
    if (webgpuModule?.WebGPURenderer) {
      const renderer = new webgpuModule.WebGPURenderer({
        canvas: props.canvas,
        antialias: true,
        alpha: true,
      })
      await renderer.init()
      onStatus?.({
        requestedBackend: 'webgpu',
        actualBackend: 'webgpu',
        fallback: false,
        reason: '',
      })
      return renderer
    }
  } catch (error) {
    console.warn('WebGPURenderer init failed, falling back to WebGL2:', error)
    onStatus?.({
      requestedBackend: 'webgpu',
      actualBackend: 'webgl2',
      fallback: true,
      reason: error instanceof Error ? error.message : 'WebGPU init failed',
    })
  }

  return new THREE.WebGLRenderer({
    canvas: props.canvas,
    antialias: true,
    alpha: true,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance',
  })
}

export function RendererHost({
  className = '',
  camera = { position: [0, 0.1, 6.05], fov: 35 },
  renderQuality = 'balanced',
  rendererBackend = 'webgl2',
  requiresWebGl2 = false,
  requiresWebGl2Reason = '',
  postFxEnabled = true,
  presentationMode = false,
  backgroundColor = '#f5efdf',
  onRendererStatus = null,
  fallback = null,
  children,
}) {
  const statusCallbackRef = useRef(onRendererStatus)
  const [adapterProbe, setAdapterProbe] = useState({ checked: false, supported: false, reason: '' })

  useEffect(() => {
    statusCallbackRef.current = onRendererStatus
  }, [onRendererStatus])

  // Probe hardware WebGPU adapter asynchronously BEFORE ever attempting to mount WebGPURenderer,
  // guaranteeing zero blank frames or WebGL context loss on headless/SwiftShader/non-WebGPU devices.
  useEffect(() => {
    if (rendererBackend !== 'webgpu' || requiresWebGl2) return undefined
    let cancelled = false
    probeWebGpuHardwareAdapter().then((result) => {
      if (!cancelled) {
        setAdapterProbe({ checked: true, supported: result.supported, reason: result.reason })
      }
    })
    return () => {
      cancelled = true
    }
  }, [rendererBackend, requiresWebGl2])

  const webGpuReady = rendererBackend === 'webgpu' && !requiresWebGl2 && adapterProbe.checked && adapterProbe.supported
  const plan = resolveRendererPlan({
    requestedBackend: rendererBackend,
    requiresWebGl2,
    requiresWebGl2Reason,
    webGpuAvailable: webGpuReady,
  })
  const effectiveReason = plan.fallback
    ? (requiresWebGl2 ? plan.reason : (adapterProbe.checked ? (adapterProbe.reason || plan.reason) : 'Probing WebGPU adapter'))
    : ''

  useEffect(() => {
    if (plan.effectiveBackend === 'webgl2') {
      statusCallbackRef.current?.({
        requestedBackend: plan.requestedBackend,
        actualBackend: 'webgl2',
        fallback: plan.fallback,
        reason: effectiveReason,
      })
    }
  }, [effectiveReason, plan.effectiveBackend, plan.fallback, plan.requestedBackend])

  if (!canUseWebGL()) return fallback

  const dpr = renderQuality === 'high' ? [1, 2] : [1, 1.5]
  const useWebGpuCanvas = plan.effectiveBackend === 'webgpu'

  return (
    <Canvas
      key={useWebGpuCanvas ? 'canvas-webgpu' : 'canvas-webgl2'}
      className={className}
      camera={camera}
      shadows="percentage"
      dpr={dpr}
      gl={useWebGpuCanvas
        ? (props) => createWebGpuRendererOrFallback(props, (status) => statusCallbackRef.current?.(status))
        : {
            antialias: true,
            alpha: Boolean(presentationMode),
            preserveDrawingBuffer: true,
            powerPreference: 'high-performance',
          }}
      onCreated={({ gl }) => {
        gl.toneMapping = postFxEnabled && !useWebGpuCanvas ? THREE.NoToneMapping : THREE.ACESFilmicToneMapping
        gl.toneMappingExposure = 1.04
        if ('outputColorSpace' in gl) {
          gl.outputColorSpace = THREE.SRGBColorSpace
        }
      }}
      fallback={fallback}
    >
      {!presentationMode && backgroundColor ? <color attach="background" args={[backgroundColor]} /> : null}
      {children}
    </Canvas>
  )
}
