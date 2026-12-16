import { Environment, Lightformer } from '@react-three/drei'
import { getEnvironmentPreset } from './viewerPresets.js'

export function StudioEnvironments({ preset = 'studio', resolution = 256 }) {
  const config = getEnvironmentPreset(preset)

  return (
    <>
      <ambientLight intensity={config.ambientIntensity} />
      <directionalLight
        castShadow
        position={config.keyLight.position}
        intensity={config.keyLight.intensity}
        color={config.keyLight.color}
        shadow-mapSize={[1024, 1024]}
        shadow-bias={-0.0004}
        shadow-normalBias={0.03}
        shadow-camera-near={1}
        shadow-camera-far={20}
        shadow-camera-left={-3.5}
        shadow-camera-right={3.5}
        shadow-camera-top={3.5}
        shadow-camera-bottom={-3.5}
      />
      <directionalLight
        position={config.fillLight.position}
        intensity={config.fillLight.intensity}
        color={config.fillLight.color}
      />
      <directionalLight
        position={config.rimLight.position}
        intensity={config.rimLight.intensity}
        color={config.rimLight.color}
      />

      <Environment key={config.id} resolution={resolution} frames={1} environmentIntensity={config.envIntensity}>
        {config.id === 'studio' && (
          <group>
            {/* Overhead warm studio softbox */}
            <Lightformer form="rect" intensity={3.2} color="#fff7eb" scale={[8, 5, 1]} position={[0, 5.2, 1.2]} rotation={[Math.PI / 2, 0, 0]} />
            {/* Left cool key strip for crisp specular edge */}
            <Lightformer form="rect" intensity={2.6} color="#cfe7ff" scale={[3.2, 6.5, 1]} position={[-6.2, 1.4, 2.6]} rotation={[0, Math.PI / 2.4, 0]} />
            {/* Right warm fill strip */}
            <Lightformer form="rect" intensity={2.1} color="#ffe4c4" scale={[3.6, 5.5, 1]} position={[6.0, 1.0, 2.2]} rotation={[0, -Math.PI / 2.3, 0]} />
            {/* Back rim highlight ring */}
            <Lightformer form="ring" intensity={2.2} color="#ffffff" scale={6} position={[0, 2.6, -6.5]} target={[0, 0, 0]} />
            {/* Subtle warm ground bounce */}
            <Lightformer form="rect" intensity={0.65} color="#dfd2be" scale={[12, 12, 1]} position={[0, -4.5, 0]} rotation={[-Math.PI / 2, 0, 0]} />
          </group>
        )}

        {config.id === 'gallery' && (
          <group>
            {/* Focused museum warm overhead spotlight */}
            <Lightformer form="circle" intensity={5.0} color="#ffd89c" scale={4.2} position={[0.6, 5.6, 1.6]} rotation={[Math.PI / 2, 0, 0]} />
            {/* Cool slate edge rim */}
            <Lightformer form="rect" intensity={2.4} color="#7dc4e8" scale={[2.2, 6.0, 1]} position={[-6.4, 1.2, -1.8]} rotation={[0, Math.PI / 2.2, 0]} />
            {/* Subtle brass accent reflection */}
            <Lightformer form="rect" intensity={1.8} color="#f5c07a" scale={[2.4, 4.5, 1]} position={[6.2, 1.8, 1.0]} rotation={[0, -Math.PI / 2.2, 0]} />
            {/* Low ambient floor bounce */}
            <Lightformer form="circle" intensity={0.35} color="#4e4438" scale={10} position={[0, -4.5, 0]} rotation={[-Math.PI / 2, 0, 0]} />
          </group>
        )}

        {config.id === 'outdoor' && (
          <group>
            {/* Sky dome overhead */}
            <Lightformer form="ring" intensity={2.2} color="#8bc4ff" scale={14} position={[0, 7, 0]} rotation={[Math.PI / 2, 0, 0]} />
            {/* Sun disc */}
            <Lightformer form="circle" intensity={6.0} color="#fff7e2" scale={2.4} position={[5.2, 6.2, 3.8]} target={[0, 0, 0]} />
            {/* Horizon daylight wrap */}
            <Lightformer form="rect" intensity={1.6} color="#e2f1ff" scale={[14, 3.2, 1]} position={[0, 1.2, -7.5]} />
            <Lightformer form="rect" intensity={1.4} color="#f8f2e6" scale={[14, 2.8, 1]} position={[0, 1.0, 7.5]} rotation={[0, Math.PI, 0]} />
            {/* Ground reflection */}
            <Lightformer form="rect" intensity={0.75} color="#9aa6a8" scale={[16, 16, 1]} position={[0, -4.8, 0]} rotation={[-Math.PI / 2, 0, 0]} />
          </group>
        )}
      </Environment>
    </>
  )
}
