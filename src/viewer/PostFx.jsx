import { Component, useEffect } from 'react'
import { useThree } from '@react-three/fiber'
import { Bloom, EffectComposer, N8AO, ToneMapping } from '@react-three/postprocessing'
import { ToneMappingMode } from 'postprocessing'
import * as THREE from 'three'

class PostFxErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { failed: false }
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error) {
    console.warn('PostFx failed, falling back to native tone mapping:', error)
    this.props.onFallback?.()
  }

  componentDidUpdate(previousProps) {
    if (previousProps.resetKey !== this.props.resetKey && this.state.failed) {
      this.setState({ failed: false })
    }
  }

  render() {
    if (this.state.failed) return null
    return this.props.children
  }
}

function applyToneMapping(renderer, active) {
  if (!renderer) return
  renderer.toneMapping = active ? THREE.NoToneMapping : THREE.ACESFilmicToneMapping
  renderer.toneMappingExposure = 1.04
}

function ToneMappingSync({ active }) {
  const gl = useThree((state) => state.gl)

  useEffect(() => {
    applyToneMapping(gl, active)
  }, [active, gl])

  return null
}

export function PostFx({ enabled = true, renderQuality = 'balanced', rendererBackend = 'webgl2', resetKey = '' }) {
  const gl = useThree((state) => state.gl)
  const hasValidContext = Boolean(gl?.getContext?.()?.getContextAttributes?.())
  // Postprocessing EffectComposer targets WebGL2; bypass cleanly when experimental WebGPU or lost context is active
  const active = Boolean(enabled) && rendererBackend !== 'webgpu' && hasValidContext

  if (!active) {
    return <ToneMappingSync active={false} />
  }

  const highQuality = renderQuality === 'high'

  return (
    <>
      <ToneMappingSync active />
      <PostFxErrorBoundary resetKey={`${resetKey}-${renderQuality}`}>
        <EffectComposer multisampling={highQuality ? 4 : 0}>
          <N8AO
            aoRadius={0.38}
            intensity={1.65}
            distanceFalloff={0.85}
            quality={highQuality ? 'medium' : 'performance'}
            halfRes={!highQuality}
            color="#261e16"
          />
          <Bloom
            mipmapBlur
            luminanceThreshold={1.12}
            luminanceSmoothing={0.22}
            intensity={0.2}
            radius={0.45}
          />
          <ToneMapping mode={ToneMappingMode.ACES_FILMIC} />
        </EffectComposer>
      </PostFxErrorBoundary>
    </>
  )
}
