import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal, useFrame, useThree } from '@react-three/fiber'
import { OrbitControls, useGLTF } from '@react-three/drei'
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js'
import * as THREE from 'three'
import { Columns2, Layers3, MoveHorizontal, RotateCcw, Sparkles, X } from 'lucide-react'
import { t } from '../i18n/messages.js'
import { extractSceneMetrics, formatBytes, formatNumber, getKnownModelFileBytes } from '../lib/modelQuality.js'
import { formatSplatCount, isSplatUrl } from '../lib/splatUtils.js'
import { apiUrl, getProviderLabel } from '../services/modelApi.js'
import { RendererHost } from './RendererHost.jsx'
import { StudioEnvironments } from './StudioEnvironments.jsx'
import { getEnvironmentPreset } from './viewerPresets.js'

const LazySplatStageBundle = lazy(() => import('./SplatAsset.jsx'))

function configureGltfLoader(loader) {
  if (typeof loader?.setMeshoptDecoder === 'function') {
    loader.setMeshoptDecoder(MeshoptDecoder)
  }
}

function applyDualSceneBackground(leftScene, rightScene, hexColor) {
  const bg = new THREE.Color(hexColor)
  leftScene.background = bg
  rightScene.background = bg
}

function renderDualScenePass({ gl, camera, leftScene, rightScene, width, height, compareMode, activeCurtain }) {
  const safeW = Math.max(2, width)
  const safeH = Math.max(2, height)
  const savedAutoClear = gl.autoClear
  gl.autoClear = false
  gl.setScissorTest(true)

  try {
    if (compareMode === 'curtain') {
      const splitX = Math.max(1, Math.min(safeW - 1, Math.round(safeW * activeCurtain)))
      camera.aspect = safeW / safeH
      camera.updateProjectionMatrix()

      gl.setViewport(0, 0, safeW, safeH)
      gl.setScissor(0, 0, splitX, safeH)
      gl.clear()
      gl.render(leftScene, camera)

      gl.setViewport(0, 0, safeW, safeH)
      gl.setScissor(splitX, 0, safeW - splitX, safeH)
      gl.clear()
      gl.render(rightScene, camera)
    } else {
      const halfW = Math.floor(safeW / 2)
      const rightW = safeW - halfW
      camera.aspect = halfW / safeH
      camera.updateProjectionMatrix()

      gl.setViewport(0, 0, halfW, safeH)
      gl.setScissor(0, 0, halfW, safeH)
      gl.clear()
      gl.render(leftScene, camera)

      gl.setViewport(halfW, 0, rightW, safeH)
      gl.setScissor(halfW, 0, rightW, safeH)
      gl.clear()
      gl.render(rightScene, camera)
    }
  } finally {
    gl.setScissorTest(false)
    gl.setViewport(0, 0, safeW, safeH)
    gl.autoClear = savedAutoClear
  }
}

function ArenaGlbAsset({ modelUrl, sourceUrl, wireframe = false, onMetrics }) {
  const gltf = useGLTF(modelUrl, true, true, configureGltfLoader)

  const { object, scale, metrics, createdMaterials } = useMemo(() => {
    const cloned = gltf.scene.clone(true)
    const ownedMaterials = []

    const box = new THREE.Box3().setFromObject(cloned)
    const center = box.getCenter(new THREE.Vector3())
    const size = box.getSize(new THREE.Vector3())
    const longest = Math.max(size.x, size.y, size.z) || 1
    cloned.position.sub(center)

    cloned.traverse((node) => {
      if (!node.isMesh) return
      node.castShadow = true
      node.receiveShadow = true
      const applyMat = (src) => {
        if (wireframe) {
          const mat = new THREE.MeshBasicMaterial({
            color: '#38bdf8',
            wireframe: true,
            transparent: true,
            opacity: 0.48,
            side: THREE.DoubleSide,
          })
          ownedMaterials.push(mat)
          return mat
        }
        const mat = src?.clone
          ? src.clone()
          : new THREE.MeshStandardMaterial({ color: '#dbe7ea', roughness: 0.42, metalness: 0.05 })
        mat.side = THREE.DoubleSide
        mat.envMapIntensity = Math.max(mat.envMapIntensity || 0, 1.32)
        mat.needsUpdate = true
        ownedMaterials.push(mat)
        return mat
      }
      if (node.material) {
        node.material = Array.isArray(node.material) ? node.material.map(applyMat) : applyMat(node.material)
      }
    })

    const computedMetrics = extractSceneMetrics(gltf.scene, getKnownModelFileBytes(sourceUrl || modelUrl))

    return {
      object: cloned,
      scale: 3.15 / longest,
      metrics: computedMetrics,
      createdMaterials: ownedMaterials,
    }
  }, [gltf.scene, modelUrl, sourceUrl, wireframe])

  useEffect(() => () => {
    createdMaterials.forEach((mat) => {
      if (typeof mat?.dispose === 'function') mat.dispose()
    })
  }, [createdMaterials])

  useEffect(() => {
    onMetrics?.(metrics)
  }, [metrics, onMetrics])

  return (
    <group scale={scale} rotation={[-0.12, -0.2, 0]}>
      <primitive object={object} />
    </group>
  )
}

function ArenaStarterFallback({ accent = '#72a4bf', wireframe = false, onMetrics }) {
  const geoMetrics = useMemo(() => ({
    fileBytes: 0,
    nodeCount: 4,
    meshCount: 3,
    materialCount: 2,
    textureCount: 0,
    triangleCount: 4864,
    inspectedAt: new Date().toISOString(),
  }), [])

  useEffect(() => {
    onMetrics?.(geoMetrics)
  }, [geoMetrics, onMetrics])

  return (
    <group rotation={[-0.14, -0.24, 0]}>
      <mesh castShadow receiveShadow>
        <icosahedronGeometry args={[1.25, 3]} />
        <meshPhysicalMaterial
          color={accent}
          roughness={0.32}
          metalness={0.08}
          clearcoat={0.55}
          wireframe={wireframe}
        />
      </mesh>
      <mesh position={[0.42, 0.28, 0.55]}>
        <sphereGeometry args={[0.38, 32, 32]} />
        <meshStandardMaterial color="#f59e0b" roughness={0.35} wireframe={wireframe} />
      </mesh>
    </group>
  )
}

function ArenaDualRenderer({
  leftAsset,
  rightAsset,
  compareMode,
  curtainRatio,
  wireframe,
  autoRotate,
  environmentPreset,
  resetNonce,
  onLeftMetrics,
  onRightMetrics,
  onArenaApiReady,
}) {
  const { gl, camera, size } = useThree()
  const controlsRef = useRef(null)
  const curtainOverrideRef = useRef(null)
  const modeOverrideRef = useRef(null)

  const leftScene = useMemo(() => new THREE.Scene(), [])
  const rightScene = useMemo(() => new THREE.Scene(), [])
  const envConfig = getEnvironmentPreset(environmentPreset)

  useEffect(() => {
    applyDualSceneBackground(leftScene, rightScene, envConfig.background)
  }, [envConfig.background, leftScene, rightScene])

  useEffect(() => {
    camera.position.set(0, 0.2, 5.95)
    camera.lookAt(0, 0, 0)
    if (controlsRef.current) {
      controlsRef.current.target.set(0, 0, 0)
      controlsRef.current.update()
    }
  }, [camera, resetNonce])

  const renderDualPass = useCallback((activeCurtain, modeOverride = null) => {
    renderDualScenePass({
      gl,
      camera,
      leftScene,
      rightScene,
      width: size.width,
      height: size.height,
      compareMode: modeOverride || compareMode,
      activeCurtain,
    })
  }, [camera, compareMode, gl, leftScene, rightScene, size.height, size.width])

  useFrame(() => {
    const activeCurtain = curtainOverrideRef.current !== null ? curtainOverrideRef.current : curtainRatio
    renderDualPass(activeCurtain, modeOverrideRef.current)
  }, 1)

  useEffect(() => {
    if (typeof onArenaApiReady !== 'function') return undefined
    const api = {
      getCanvas: () => gl?.domElement || null,
      getCameraState: () => ({
        position: camera.position.toArray(),
        quaternion: camera.quaternion.toArray(),
        fov: camera.fov,
      }),
      restoreCameraState: (saved) => {
        curtainOverrideRef.current = null
        modeOverrideRef.current = null
        if (!saved) {
          renderDualPass(curtainRatio, null)
          return
        }
        camera.position.fromArray(saved.position)
        camera.quaternion.fromArray(saved.quaternion)
        camera.fov = saved.fov
        camera.updateProjectionMatrix()
        camera.updateMatrixWorld(true)
        renderDualPass(curtainRatio, null)
      },
      renderDeterministicFrame: (frameState) => {
        if (Array.isArray(frameState?.cameraPosition)) {
          camera.position.set(frameState.cameraPosition[0], frameState.cameraPosition[1], frameState.cameraPosition[2])
        }
        const target = Array.isArray(frameState?.cameraTarget) ? frameState.cameraTarget : [0, 0, 0]
        camera.lookAt(target[0], target[1], target[2])
        camera.updateMatrixWorld(true)
        const hasCurtainTrack = frameState?.preset === 'arenaCompare' && Number.isFinite(frameState?.curtainRatio)
        const ratio = hasCurtainTrack ? frameState.curtainRatio : curtainRatio
        const modeOverride = hasCurtainTrack ? 'curtain' : null
        curtainOverrideRef.current = ratio
        modeOverrideRef.current = modeOverride
        renderDualPass(ratio, modeOverride)
      },
    }
    onArenaApiReady(api)
    return () => {
      curtainOverrideRef.current = null
      modeOverrideRef.current = null
      onArenaApiReady(null)
    }
  }, [camera, curtainRatio, gl, onArenaApiReady, renderDualPass])

  const leftUrl = leftAsset?.generation?.modelUrl || ''
  const rightUrl = rightAsset?.generation?.modelUrl || ''
  const leftIsSplat = isSplatUrl(leftUrl)
  const rightIsSplat = isSplatUrl(rightUrl)
  const handleLeftSplatMetrics = useCallback((_key, metrics) => onLeftMetrics?.(metrics), [onLeftMetrics])
  const handleRightSplatMetrics = useCallback((_key, metrics) => onRightMetrics?.(metrics), [onRightMetrics])

  return (
    <>
      <OrbitControls
        ref={controlsRef}
        enableDamping
        dampingFactor={0.08}
        minDistance={2.8}
        maxDistance={9.5}
        autoRotate={autoRotate}
        autoRotateSpeed={0.85}
      />

      {createPortal(
        <>
          <StudioEnvironments preset={environmentPreset} resolution={128} />
          {leftIsSplat ? (
            <Suspense fallback={null}>
              <LazySplatStageBundle
                includeRenderer
                url={apiUrl(leftUrl)}
                sourceUrl={leftUrl}
                targetSpan={2.85}
                onMetrics={handleLeftSplatMetrics}
              />
            </Suspense>
          ) : (
            <Suspense fallback={null}>
              {leftUrl ? (
                <ArenaGlbAsset modelUrl={apiUrl(leftUrl)} sourceUrl={leftUrl} wireframe={wireframe} onMetrics={onLeftMetrics} />
              ) : (
                <ArenaStarterFallback accent={leftAsset?.accent} wireframe={wireframe} onMetrics={onLeftMetrics} />
              )}
            </Suspense>
          )}
        </>,
        leftScene,
      )}

      {createPortal(
        <>
          <StudioEnvironments preset={environmentPreset} resolution={128} />
          {rightIsSplat ? (
            <Suspense fallback={null}>
              <LazySplatStageBundle
                includeRenderer
                url={apiUrl(rightUrl)}
                sourceUrl={rightUrl}
                targetSpan={2.85}
                onMetrics={handleRightSplatMetrics}
              />
            </Suspense>
          ) : (
            <Suspense fallback={null}>
              {rightUrl ? (
                <ArenaGlbAsset modelUrl={apiUrl(rightUrl)} sourceUrl={rightUrl} wireframe={wireframe} onMetrics={onRightMetrics} />
              ) : (
                <ArenaStarterFallback accent={rightAsset?.accent} wireframe={wireframe} onMetrics={onRightMetrics} />
              )}
            </Suspense>
          )}
        </>,
        rightScene,
      )}
    </>
  )
}

export function ArenaCompareStage({
  allCells = [],
  leftId,
  rightId,
  onChangeLeft,
  onChangeRight,
  environmentPreset = 'studio',
  renderQuality = 'balanced',
  rendererBackend = 'webgl2',
  language = 'en',
  onClose,
  onOpenExportVideo,
  onArenaApiReady,
}) {
  const [compareMode, setCompareMode] = useState('side-by-side')
  const [curtainRatio, setCurtainRatio] = useState(0.5)
  const [wireframe, setWireframe] = useState(false)
  const [autoRotate, setAutoRotate] = useState(false)
  const [resetNonce, setResetNonce] = useState(0)
  const [leftMetrics, setLeftMetrics] = useState(null)
  const [rightMetrics, setRightMetrics] = useState(null)
  const viewportRef = useRef(null)
  const draggingRef = useRef(false)

  const selectableCells = useMemo(() => allCells.filter((item) => !item.reference), [allCells])
  const leftAsset = useMemo(
    () => selectableCells.find((item) => item.id === leftId) || selectableCells[0],
    [leftId, selectableCells],
  )
  const rightAsset = useMemo(
    () => selectableCells.find((item) => item.id === rightId) || selectableCells[1] || selectableCells[0],
    [rightId, selectableCells],
  )

  const envConfig = getEnvironmentPreset(environmentPreset)

  function updateCurtainFromClientX(clientX) {
    const rect = viewportRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return
    const next = Math.max(0.08, Math.min(0.92, (clientX - rect.left) / rect.width))
    setCurtainRatio(next)
  }

  function handleHandlePointerDown(event) {
    event.stopPropagation()
    draggingRef.current = true
    event.currentTarget.setPointerCapture?.(event.pointerId)
    updateCurtainFromClientX(event.clientX)
  }

  function handleHandlePointerMove(event) {
    if (!draggingRef.current) return
    event.stopPropagation()
    updateCurtainFromClientX(event.clientX)
  }

  function handleHandlePointerUp(event) {
    draggingRef.current = false
    event.currentTarget.releasePointerCapture?.(event.pointerId)
  }

  const leftIsSplat = isSplatUrl(leftAsset?.generation?.modelUrl || '')
  const rightIsSplat = isSplatUrl(rightAsset?.generation?.modelUrl || '')
  const leftBytes = leftMetrics?.fileBytes || leftAsset?.generation?.fileBytes || 0
  const rightBytes = rightMetrics?.fileBytes || rightAsset?.generation?.fileBytes || 0
  const leftProvider = leftAsset?.custom ? getProviderLabel(leftAsset.generation?.provider) : 'Starter'
  const rightProvider = rightAsset?.custom ? getProviderLabel(rightAsset.generation?.provider) : 'Starter'

  return (
    <section className={`arena-stage env-${environmentPreset}`} aria-label="3D Arena Synchronized Comparison">
      <header className="arena-toolbar">
        <div className="arena-title-group">
          <Sparkles size={16} />
          <strong>{t(language, 'arenaTitle')}</strong>
          <span className="arena-sync-badge">{t(language, 'arenaSyncedCamera')}</span>
        </div>

        <div className="arena-selectors">
          <label>
            <span>A</span>
            <select value={leftAsset?.id || ''} onChange={(e) => onChangeLeft?.(e.target.value)} aria-label="Model A">
              {selectableCells.map((item) => (
                <option key={item.id} value={item.id}>{item.name}</option>
              ))}
            </select>
          </label>
          <em>VS</em>
          <label>
            <span>B</span>
            <select value={rightAsset?.id || ''} onChange={(e) => onChangeRight?.(e.target.value)} aria-label="Model B">
              {selectableCells.map((item) => (
                <option key={item.id} value={item.id}>{item.name}</option>
              ))}
            </select>
          </label>
        </div>

        <div className="arena-controls">
          <div className="arena-mode-switch" role="group" aria-label="Arena mode">
            <button
              type="button"
              className={compareMode === 'side-by-side' ? 'active' : ''}
              onClick={() => setCompareMode('side-by-side')}
            >
              <Columns2 size={14} />
              {t(language, 'arenaSideBySide')}
            </button>
            <button
              type="button"
              className={compareMode === 'curtain' ? 'active' : ''}
              onClick={() => setCompareMode('curtain')}
            >
              <MoveHorizontal size={14} />
              {t(language, 'arenaCurtain')}
            </button>
          </div>

          <button type="button" className={wireframe ? 'active' : ''} onClick={() => setWireframe((v) => !v)}>
            <Layers3 size={14} />
            {t(language, 'arenaWireframe')}
          </button>
          <button type="button" className={autoRotate ? 'active' : ''} onClick={() => setAutoRotate((v) => !v)}>
            {t(language, 'rotate')}
          </button>
          <button type="button" onClick={() => setResetNonce((n) => n + 1)} title={t(language, 'resetView')}>
            <RotateCcw size={14} />
          </button>
          {typeof onOpenExportVideo === 'function' && (
            <button type="button" className="arena-export-btn" onClick={onOpenExportVideo}>
              {t(language, 'exportMp4')}
            </button>
          )}
          <button type="button" className="arena-close-btn" onClick={onClose}>
            <X size={14} />
            {t(language, 'exitArena')}
          </button>
        </div>
      </header>

      <div className="arena-viewport-shell" ref={viewportRef}>
        <RendererHost
          key={rendererBackend}
          className="arena-canvas"
          camera={{ position: [0, 0.2, 5.95], fov: 35 }}
          renderQuality={renderQuality}
          rendererBackend={rendererBackend}
          postFxEnabled={false}
          presentationMode={false}
          backgroundColor={envConfig.background}
        >
          <ArenaDualRenderer
            leftAsset={leftAsset}
            rightAsset={rightAsset}
            compareMode={compareMode}
            curtainRatio={curtainRatio}
            wireframe={wireframe}
            autoRotate={autoRotate}
            environmentPreset={environmentPreset}
            resetNonce={resetNonce}
            onLeftMetrics={setLeftMetrics}
            onRightMetrics={setRightMetrics}
            onArenaApiReady={onArenaApiReady}
          />
        </RendererHost>

        {compareMode === 'side-by-side' ? (
          <div className="arena-center-divider" aria-hidden="true" />
        ) : (
          <div
            className="arena-curtain-handle"
            style={{ left: `${(curtainRatio * 100).toFixed(2)}%` }}
            onPointerDown={handleHandlePointerDown}
            onPointerMove={handleHandlePointerMove}
            onPointerUp={handleHandlePointerUp}
            role="slider"
            aria-label="Split curtain position"
            aria-valuemin={8}
            aria-valuemax={92}
            aria-valuenow={Math.round(curtainRatio * 100)}
            tabIndex={0}
          >
            <span className="curtain-knob">
              <MoveHorizontal size={14} />
            </span>
          </div>
        )}

        <div className="arena-corner-badge left">
          <strong>A · {leftAsset?.name}</strong>
          <small>{leftProvider}</small>
        </div>
        <div className="arena-corner-badge right">
          <strong>B · {rightAsset?.name}</strong>
          <small>{rightProvider}</small>
        </div>
      </div>

      {compareMode === 'curtain' && (
        <div className="arena-curtain-bar">
          <span>A ({Math.round(curtainRatio * 100)}%)</span>
          <input
            type="range"
            min={8}
            max={92}
            value={Math.round(curtainRatio * 100)}
            onChange={(e) => setCurtainRatio(Number(e.target.value) / 100)}
            aria-label="Curtain wipe slider"
          />
          <span>B ({100 - Math.round(curtainRatio * 100)}%)</span>
        </div>
      )}

      <footer className="arena-spec-grid">
        <article className="arena-spec-card">
          <div className="spec-head">
            <span className="spec-pill">A</span>
            <strong>{leftAsset?.name}</strong>
            <small>{leftProvider}</small>
          </div>
          <div className="spec-metrics">
            {leftIsSplat ? (
              <span><strong>{formatSplatCount(leftMetrics?.splatCount || leftAsset?.generation?.splatCount || 0)}</strong><small>{t(language, 'statSplats')}</small></span>
            ) : (
              <span><strong>{formatNumber(leftMetrics?.triangleCount || 0)}</strong><small>{t(language, 'statTris')}</small></span>
            )}
            <span><strong>{leftMetrics?.materialCount || 0}</strong><small>{t(language, 'statMaterials')}</small></span>
            <span><strong>{leftMetrics?.textureCount || 0}</strong><small>{t(language, 'statTextures')}</small></span>
            <span><strong>{formatBytes(leftBytes)}</strong><small>{t(language, 'statFile')}</small></span>
            <span><strong>{leftIsSplat ? '3DGS' : wireframe ? 'X-Ray' : 'PBR'}</strong><small>{t(language, 'statRender')}</small></span>
          </div>
        </article>

        <article className="arena-spec-card">
          <div className="spec-head">
            <span className="spec-pill alt">B</span>
            <strong>{rightAsset?.name}</strong>
            <small>{rightProvider}</small>
          </div>
          <div className="spec-metrics">
            {rightIsSplat ? (
              <span><strong>{formatSplatCount(rightMetrics?.splatCount || rightAsset?.generation?.splatCount || 0)}</strong><small>{t(language, 'statSplats')}</small></span>
            ) : (
              <span><strong>{formatNumber(rightMetrics?.triangleCount || 0)}</strong><small>{t(language, 'statTris')}</small></span>
            )}
            <span><strong>{rightMetrics?.materialCount || 0}</strong><small>{t(language, 'statMaterials')}</small></span>
            <span><strong>{rightMetrics?.textureCount || 0}</strong><small>{t(language, 'statTextures')}</small></span>
            <span><strong>{formatBytes(rightBytes)}</strong><small>{t(language, 'statFile')}</small></span>
            <span><strong>{rightIsSplat ? '3DGS' : wireframe ? 'X-Ray' : 'PBR'}</strong><small>{t(language, 'statRender')}</small></span>
          </div>
        </article>
      </footer>
    </section>
  )
}
