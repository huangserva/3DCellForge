import { Canvas } from '@react-three/fiber'
import * as THREE from 'three'
import { canUseWebGL } from '../lib/webgl.js'
import { isWebGpuSupported } from './viewerPresets.js'

async function createRendererWithFallback(props, backend = 'webgl2') {
  if (backend === 'webgpu' && isWebGpuSupported()) {
    try {
      const webgpuModule = await import('three/webgpu')
      if (webgpuModule?.WebGPURenderer) {
        const renderer = new webgpuModule.WebGPURenderer({
          canvas: props.canvas,
          antialias: true,
          alpha: true,
        })
        await renderer.init()
        return renderer
      }
    } catch (error) {
      console.warn('WebGPURenderer unavailable, falling back to WebGL2:', error)
    }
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
  postFxEnabled = true,
  presentationMode = false,
  backgroundColor = '#f5efdf',
  fallback = null,
  children,
}) {
  if (!canUseWebGL()) return fallback

  const dpr = renderQuality === 'high' ? [1, 2] : [1, 1.5]
  const useAsyncRenderer = rendererBackend === 'webgpu'

  return (
    <Canvas
      className={className}
      camera={camera}
      shadows="percentage"
      dpr={dpr}
      gl={useAsyncRenderer
        ? (props) => createRendererWithFallback(props, rendererBackend)
        : {
            antialias: true,
            alpha: Boolean(presentationMode),
            preserveDrawingBuffer: true,
            powerPreference: 'high-performance',
          }}
      onCreated={({ gl }) => {
        gl.toneMapping = postFxEnabled ? THREE.NoToneMapping : THREE.ACESFilmicToneMapping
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
