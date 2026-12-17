import { useCallback, useEffect, useMemo, useState } from 'react'
import { Box, Camera, CircleDot, Eye, Film, Gauge, Grid2x2, Layers3, Move3D, RotateCcw, Scissors, Upload } from 'lucide-react'
import { getCell, getGeneratedModelUrl, getOrganelleDetail } from '../domain/cellCatalog.js'
import { t } from '../i18n/messages.js'
import { getSceneProfile } from '../lib/assetIntelligence.js'
import { downloadCanvasImage } from '../lib/downloads.js'
import { downloadLayeredPngSnapshot } from '../lib/imagePipeline.js'
import {
  cacheModelSceneMetrics,
  formatBytes,
  formatDuration,
  formatNumber,
  getCachedModelSceneMetrics,
  getKnownModelFileBytes,
  getModelQuality,
} from '../lib/modelQuality.js'
import { inferMotionProfile } from '../lib/motionProfiles.js'
import { DEFAULT_ORIENTATION } from '../lib/orientationQa.js'
import { formatSplatCount, isSplatUrl } from '../lib/splatUtils.js'
import { canUseWebGL } from '../lib/webgl.js'
import { create3dSegmentTask, getProviderLabel, waitFor3dModel, apiUrl } from '../services/modelApi.js'
import { CellFallback, CellScene, CinematicLayerVisual, ViewerErrorBoundary } from '../viewer/CellViewer.jsx'
import { FourViewQaPanel } from './FourViewQaPanel.jsx'
import { PartsSectionPanel } from './PartsSectionPanel.jsx'

function ViewerControls({ crossSection, setCrossSection, viewMode, setViewMode, supportsPartControls, language, onModeChange }) {
  const modes = [
    { id: 'solid', icon: Box, label: 'Solid view', status: 'Solid' },
    { id: 'layers', icon: Layers3, label: 'X-Ray layer view', status: 'X-Ray' },
    { id: 'focus', icon: CircleDot, label: 'Inspect focus view', status: 'Inspect' },
  ]

  return (
    <div className="viewer-controls">
      <span>{t(language, 'viewMode')}</span>
      <div className="mode-buttons">
        {modes.map((mode) => {
          const Icon = mode.icon
          return (
            <button
              key={mode.id}
              type="button"
              className={viewMode === mode.id ? 'active' : ''}
              onClick={() => {
                setViewMode(mode.id)
                onModeChange?.(mode.status)
              }}
              title={mode.label}
              aria-label={mode.label}
            >
              <Icon size={17} />
            </button>
          )
        })}
      </div>
      {supportsPartControls && (
        <label className="toggle-row" title="Cut into starter structural models">
          <span>{t(language, 'crossSection')}</span>
          <input
            type="checkbox"
            checked={crossSection}
            onChange={(event) => setCrossSection(event.target.checked)}
          />
          <i />
        </label>
      )}
    </div>
  )
}

export function CenterStage({
  selectedCell,
  selectedOrganelle,
  setSelectedOrganelle,
  crossSection,
  setCrossSection,
  renderQuality,
  environmentPreset = 'studio',
  postFxEnabled = true,
  rendererBackend = 'webgl2',
  language = 'en',
  screenshotScale = 1,
  customCells,
  generationHistory = [],
  demoMode = false,
  orientation = DEFAULT_ORIENTATION,
  onUpdateOrientation,
  onOpenVideoExport,
  onStageApiReady,
  onSegmentedModelReady,
  onNotify,
  onExport,
  exportAvailable,
  exportReason,
  onExporterReady,
  onRetryGeneration,
  onOpenInspector,
}) {
  const [viewMode, setViewMode] = useState('solid')
  const [autoRotate, setAutoRotate] = useState(false)
  const [isIsolated, setIsIsolated] = useState(false)
  const [hideOthers, setHideOthers] = useState(false)
  const [proofMode, setProofMode] = useState(false)
  const [resetNonce, setResetNonce] = useState(0)
  const [capturePulse, setCapturePulse] = useState(false)
  const [viewerError, setViewerError] = useState(null)
  const [modelMetrics, setModelMetrics] = useState(null)
  const [partsPanelOpen, setPartsPanelOpen] = useState(false)
  const [qaPanelOpen, setQaPanelOpen] = useState(false)
  const [modelToolState, setModelToolState] = useState({
    cellId: '',
    spatialSplitEnabled: false,
    explodeFactor: 0,
    selectedPartId: '',
    hiddenPartIds: [],
    isolatedPartId: '',
    clippingConfig: { enabled: false, axis: 'y', position: 0.25, invert: false },
  })
  const [detectedPartsState, setDetectedPartsState] = useState({ cellId: '', parts: [], syntheticSplit: false })
  const [cloudSegmentBusy, setCloudSegmentBusy] = useState(false)
  const [hybridSplatState, setHybridSplatState] = useState({ cellId: '', enabled: false })
  const [stageApi, setStageApi] = useState(null)
  const hybridSplatEnabled = hybridSplatState.cellId === selectedCell && hybridSplatState.enabled

  const activeToolState = modelToolState.cellId === selectedCell
    ? modelToolState
    : {
        cellId: selectedCell,
        spatialSplitEnabled: false,
        explodeFactor: 0,
        selectedPartId: '',
        hiddenPartIds: [],
        isolatedPartId: '',
        clippingConfig: { enabled: false, axis: 'y', position: 0.25, invert: false },
      }
  const { spatialSplitEnabled, explodeFactor, selectedPartId, hiddenPartIds, isolatedPartId, clippingConfig } = activeToolState

  const patchToolState = useCallback((updater) => {
    setModelToolState((prev) => {
      const base = prev.cellId === selectedCell
        ? prev
        : {
            cellId: selectedCell,
            spatialSplitEnabled: false,
            explodeFactor: 0,
            selectedPartId: '',
            hiddenPartIds: [],
            isolatedPartId: '',
            clippingConfig: { enabled: false, axis: 'y', position: 0.25, invert: false },
          }
      const nextPatch = typeof updater === 'function' ? updater(base) : updater
      return { ...base, ...nextPatch, cellId: selectedCell }
    })
  }, [selectedCell])
  const cell = getCell(selectedCell, customCells)
  const modelCellId = cell.custom ? cell.template : selectedCell
  const referenceImageUrl = cell.custom ? cell.imageUrl || cell.thumbnailUrl || '' : ''
  const generatedModelUrl = getGeneratedModelUrl(cell)
  const is3dgsAsset = isSplatUrl(generatedModelUrl) || cell.generation?.assetFormat === '3dgs'
  const generation = cell.custom ? cell.generation : null
  const generationProviderLabel = getProviderLabel(generation?.provider)
  const generationFailureTitle = generation?.requestedProvider === 'auto' ? '3D generation failed' : `${generationProviderLabel} generation failed`
  const isCinematicCell = cell.custom && generation?.provider === 'cinematic'
  const supportsPartControls = !cell.custom && !generatedModelUrl && !isCinematicCell
  const effectiveAutoRotate = autoRotate || demoMode
  const effectiveHideOthers = demoMode || !supportsPartControls ? false : hideOthers || viewMode === 'focus'
  const effectiveIsolated = demoMode ? false : isIsolated || viewMode === 'focus'
  const effectiveProofMode = demoMode ? false : proofMode
  const effectiveViewMode = demoMode ? 'solid' : viewMode
  const effectiveCrossSection = supportsPartControls && (crossSection || effectiveViewMode === 'layers')
  const effectiveStatusMode = effectiveViewMode === 'layers' ? 'X-Ray' : effectiveViewMode === 'focus' ? 'Inspect' : 'Solid'
  const detail = getOrganelleDetail(selectedCell, selectedOrganelle, customCells)
  const webglAvailable = canUseWebGL()
  const generationPending = cell.custom && !generatedModelUrl && generation?.status && !['failed', 'local'].includes(generation.status)
  const generationFailed = cell.custom && !generatedModelUrl && generation?.status === 'failed'
  const stageStatusText = isCinematicCell
    ? `JS image relief · ${effectiveAutoRotate ? 'Auto orbit' : 'Manual orbit'} · ${effectiveStatusMode}`
    : is3dgsAsset
    ? `Spark.js 3DGS live splat · ${effectiveAutoRotate || effectiveProofMode ? 'Auto rotate' : 'Manual orbit'}`
    : `${generatedModelUrl ? `${generationProviderLabel} GLB loaded` : generationFailed ? `${generationProviderLabel} failed; source image shown` : referenceImageUrl ? `${generationProviderLabel} ${generation?.status || 'pending'}` : webglAvailable ? 'WebGL live 3D' : 'Fallback image'} · ${effectiveAutoRotate || effectiveProofMode ? 'Auto rotate' : 'Manual orbit'} · ${effectiveStatusMode}`
  const referenceLabel = language === 'zh'
    ? (isCinematicCell ? t(language, 'sourceImageForRelief') : `${generationProviderLabel} ${t(language, 'sourceImageFor3d')}`)
    : isCinematicCell
    ? 'Source image used for browser-side JS depth relief'
    : generatedModelUrl
    ? `Source image used for ${generationProviderLabel} 3D generation`
    : `Source image for ${generationProviderLabel} generation`
  const viewerResetKey = `${selectedCell}-${generatedModelUrl}-${generation?.provider || 'built-in'}-${resetNonce}`
  const activeViewerError = viewerError?.key === viewerResetKey ? viewerError.message : ''

  const activeModelMetrics = useMemo(() => {
    if (!generatedModelUrl) return null
    if (modelMetrics?.url === generatedModelUrl) return modelMetrics.data
    return getCachedModelSceneMetrics(generatedModelUrl)
  }, [generatedModelUrl, modelMetrics])

  const quality = useMemo(() => getModelQuality(cell, activeModelMetrics, generationHistory), [activeModelMetrics, cell, generationHistory])
  const motionProfile = useMemo(() => inferMotionProfile(cell), [cell])
  const sceneProfile = useMemo(() => getSceneProfile(cell), [cell])

  const handleSceneMetrics = useCallback((url, rawMetrics) => {
    if (!url || !rawMetrics) return
    const fileBytes = rawMetrics.fileBytes || generation?.fileBytes || getKnownModelFileBytes(url) || 0
    const enriched = cacheModelSceneMetrics(url, { ...rawMetrics, fileBytes })
    setModelMetrics((current) => {
      if (
        current?.url === url &&
        current?.data?.triangleCount === enriched.triangleCount &&
        current?.data?.textureCount === enriched.textureCount &&
        current?.data?.fileBytes === enriched.fileBytes
      ) {
        return current
      }
      return { url, data: enriched }
    })
  }, [generation?.fileBytes])

  const handlePartsDetected = useCallback((parts, syntheticSplit) => {
    setDetectedPartsState({ cellId: selectedCell, parts: parts || [], syntheticSplit: Boolean(syntheticSplit) })
  }, [selectedCell])

  const handleStageApiBridge = useCallback((api) => {
    setStageApi(api)
    onStageApiReady?.(api)
  }, [onStageApiReady])

  const handleEnsureSpatialSplit = useCallback(() => {
    patchToolState({ spatialSplitEnabled: true })
  }, [patchToolState])

  const detectedParts = detectedPartsState.cellId === selectedCell ? detectedPartsState.parts : []
  const syntheticSplit = detectedPartsState.cellId === selectedCell ? detectedPartsState.syntheticSplit : false

  const canRunCloudSegment = Boolean(
    cell.custom &&
    generation?.provider === 'tripo' &&
    generation?.taskId &&
    !cell.reference,
  )

  async function handleRunCloudSegment() {
    if (!canRunCloudSegment || cloudSegmentBusy) return
    const targetCellId = cell.id
    const targetCellName = cell.name
    setCloudSegmentBusy(true)
    try {
      const task = await create3dSegmentTask({
        originalTaskId: generation.taskId,
        cellId: targetCellId,
        cellName: targetCellName,
      })
      onNotify(`Tripo v2.0 segmentation queued: ${String(task.taskId).slice(0, 10)}`)
      const completed = await waitFor3dModel(task.taskId, 'tripo', (status) => {
        if (status?.message) onNotify(status.message)
      })
      if (completed?.modelUrl) {
        onSegmentedModelReady?.(targetCellId, {
          taskId: task.taskId,
          modelUrl: completed.modelUrl,
          fileBytes: completed.fileBytes,
        })
        patchToolState({ spatialSplitEnabled: false, explodeFactor: 0, hiddenPartIds: [], isolatedPartId: '', selectedPartId: '' })
        onNotify(`Tripo v2.0 segmented GLB ready for ${targetCellName}`)
      }
    } catch (error) {
      onNotify(error instanceof Error ? error.message : 'Tripo segmentation unavailable (configure TRIPO_API_KEY).')
    } finally {
      setCloudSegmentBusy(false)
    }
  }

  function handleToggleHidePart(partId) {
    patchToolState((prev) => ({
      hiddenPartIds: prev.hiddenPartIds.includes(partId)
        ? prev.hiddenPartIds.filter((id) => id !== partId)
        : [...prev.hiddenPartIds, partId],
    }))
  }

  function handleShowAllParts() {
    patchToolState({ hiddenPartIds: [], isolatedPartId: '', selectedPartId: '' })
  }

  const viewerFallback = (
    <CellFallback
      selectedCell={selectedCell}
      modelCellId={modelCellId}
      referenceImageUrl={referenceImageUrl}
      selectedOrganelle={selectedOrganelle}
      onSelectOrganelle={setSelectedOrganelle}
    />
  )

  function handleRotate() {
    const next = !autoRotate
    setAutoRotate(next)
    onNotify(next ? 'Auto rotate enabled' : 'Auto rotate paused')
  }

  function handleIsolate() {
    if (!supportsPartControls) return
    const next = !isIsolated
    setIsIsolated(next)
    if (next) setViewMode('focus')
    onNotify(next ? `${detail.title} focus mode` : 'Focus mode off')
  }

  function handleHideOthers() {
    if (!supportsPartControls) return
    const next = !hideOthers
    setHideOthers(next)
    onNotify(next ? `Showing ${detail.title} with model shell` : 'All structures visible')
  }

  function handleResetView() {
    setAutoRotate(false)
    setIsIsolated(false)
    setHideOthers(false)
    setProofMode(false)
    setViewMode('solid')
    patchToolState((prev) => ({
      explodeFactor: 0,
      clippingConfig: { ...prev.clippingConfig, enabled: false },
      hiddenPartIds: [],
      isolatedPartId: '',
      selectedPartId: '',
    }))
    setResetNonce((value) => value + 1)
    onNotify('View reset')
  }

  function handleProofMode() {
    const next = !proofMode
    setProofMode(next)
    if (next) {
      setViewMode('focus')
      setHideOthers(false)
      setAutoRotate(true)
      onOpenInspector?.()
    }
    onNotify(next ? 'Inspection mode enabled' : 'Inspection mode off')
  }

  function handleViewModeChange(modeLabel) {
    onNotify(`${modeLabel} view enabled`)
  }

  async function handleScreenshot() {
    const ok = isCinematicCell && referenceImageUrl
      ? (webglAvailable ? downloadCanvasImage(`${selectedCell}-${selectedOrganelle}.png`, screenshotScale) : await downloadLayeredPngSnapshot(referenceImageUrl, `${selectedCell}-${selectedOrganelle}.png`))
      : downloadCanvasImage(`${selectedCell}-${selectedOrganelle}.png`, screenshotScale)
    setCapturePulse(true)
    window.setTimeout(() => setCapturePulse(false), 280)
    onNotify(ok ? 'Screenshot downloaded' : 'Screenshot unavailable in this browser')
  }

  function handleViewerError(error) {
    console.error(error)
    const message = error instanceof Error ? error.message : 'The saved 3D preview could not be loaded.'
    setViewerError({ key: viewerResetKey, message })
    onExporterReady?.(null)
    onNotify('3D preview unavailable; fallback view shown')
  }

  useEffect(() => {
    if (isCinematicCell) onExporterReady?.(null)
  }, [isCinematicCell, onExporterReady])

  return (
    <section className={`stage-panel motion-${motionProfile.id} scene-${sceneProfile.id} env-${environmentPreset}`}>
      <div className="stage-title">
        <div>
          <h1>{cell.name}</h1>
          <p>{cell.type}</p>
        </div>
      </div>
      <ViewerControls
        crossSection={crossSection}
        setCrossSection={setCrossSection}
        viewMode={viewMode}
        setViewMode={setViewMode}
        supportsPartControls={supportsPartControls}
        language={language}
        onModeChange={handleViewModeChange}
      />
      {demoMode && <PresentationMotionField profile={sceneProfile.id} />}
      {demoMode && <DemoShowcaseOverlay cell={cell} quality={quality} referenceImageUrl={referenceImageUrl} motionProfile={motionProfile} sceneProfile={sceneProfile} />}
      {!demoMode && <ModelQualityCard quality={quality} language={language} />}
      <div className={`cell-viewer ${effectiveViewMode} ${effectiveIsolated ? 'is-isolated' : ''} ${generatedModelUrl ? 'has-glb' : ''} ${webglAvailable ? 'webgl-ready' : ''} ${isCinematicCell ? 'cinematic-viewer' : ''}`}>
        <ViewerErrorBoundary resetKey={viewerResetKey} onError={handleViewerError} fallback={viewerFallback}>
          {isCinematicCell ? (
            <CinematicLayerVisual
              key={rendererBackend}
              imageUrl={referenceImageUrl}
              selectedOrganelle={selectedOrganelle}
              onSelectOrganelle={setSelectedOrganelle}
              autoRotate={effectiveAutoRotate || effectiveProofMode}
              presentationMode={demoMode}
              motionProfile={sceneProfile.id}
              viewMode={effectiveViewMode}
              environmentPreset={environmentPreset}
              postFxEnabled={postFxEnabled}
              rendererBackend={rendererBackend}
            />
          ) : (
            <>
              {(!webglAvailable || generationFailed || demoMode) && (
                <CellFallback selectedCell={selectedCell} modelCellId={modelCellId} referenceImageUrl={referenceImageUrl} selectedOrganelle={selectedOrganelle} onSelectOrganelle={setSelectedOrganelle} />
              )}
              {webglAvailable && !generationFailed && (
                <CellScene
                  key={`${resetNonce}-${rendererBackend}`}
                  selectedCell={selectedCell}
                  modelCellId={modelCellId}
                  referenceImageUrl={referenceImageUrl}
                  generatedModelUrl={generatedModelUrl}
                  hybridSplatUrl={!demoMode && hybridSplatEnabled && generatedModelUrl && !is3dgsAsset ? '/generated-models/sharp-crystal-sculpture-gs.splat' : ''}
                  selectedOrganelle={selectedOrganelle}
                  crossSection={effectiveCrossSection}
                  autoRotate={effectiveAutoRotate}
                  hideOthers={effectiveHideOthers}
                  proofMode={effectiveProofMode}
                  viewMode={effectiveViewMode}
                  renderQuality={renderQuality}
                  environmentPreset={environmentPreset}
                  postFxEnabled={postFxEnabled}
                  rendererBackend={rendererBackend}
                  presentationMode={demoMode}
                  motionProfile={sceneProfile.id}
                  clippingConfig={demoMode ? null : clippingConfig}
                  explodeFactor={demoMode ? 0 : explodeFactor}
                  spatialSplitEnabled={!demoMode && spatialSplitEnabled}
                  selectedPartId={demoMode ? '' : selectedPartId}
                  hiddenPartIds={demoMode ? [] : hiddenPartIds}
                  isolatedPartId={demoMode ? '' : isolatedPartId}
                  orientation={orientation}
                  language={language}
                  onSelectOrganelle={setSelectedOrganelle}
                  onSelectPart={(partId) => patchToolState({ selectedPartId: partId })}
                  onExporterReady={onExporterReady}
                  onSceneMetrics={handleSceneMetrics}
                  onPartsDetected={handlePartsDetected}
                  onEnsureSpatialSplit={handleEnsureSpatialSplit}
                  onStageApiReady={handleStageApiBridge}
                />
              )}
            </>
          )}
        </ViewerErrorBoundary>
      </div>
      {referenceImageUrl && (
        <div className="custom-reference-layer">
          <img src={referenceImageUrl} alt={`${cell.name} uploaded reference`} />
          <span>{referenceLabel}</span>
        </div>
      )}
      {generationPending && (
        <div className="generation-overlay">
          <strong>{generation.status === 'uploading' ? `Uploading to ${generationProviderLabel}` : `Generating with ${generationProviderLabel}`}</strong>
          <span>{generation.message || 'Waiting for AI-generated GLB...'}</span>
          <div className="generation-meter">
            <i />
          </div>
        </div>
      )}
      {generationFailed && (
        <div className="generation-overlay failed">
          <strong>{generationFailureTitle}</strong>
          <span>{generation.message || 'The saved upload failed before a GLB was returned.'}</span>
          <button type="button" onClick={() => onRetryGeneration?.(cell.id)}>{t(language, 'retryGeneration')}</button>
        </div>
      )}
      {activeViewerError && !generationFailed && (
        <div className="generation-overlay failed">
          <strong>3D preview unavailable</strong>
          <span>{generatedModelUrl ? 'The saved GLB could not be loaded. Showing the saved source image or fallback model instead.' : activeViewerError}</span>
          {cell.custom && !cell.reference && cell.imageUrl && <button type="button" onClick={() => onRetryGeneration?.(cell.id)}>{t(language, 'retryGeneration')}</button>}
        </div>
      )}
      {!demoMode && !is3dgsAsset && (
        <PartsSectionPanel
          open={partsPanelOpen}
          hasGlb={Boolean(generatedModelUrl) && !is3dgsAsset}
          parts={detectedParts}
          syntheticSplit={syntheticSplit}
          spatialSplitEnabled={spatialSplitEnabled}
          explodeFactor={explodeFactor}
          selectedPartId={selectedPartId}
          hiddenPartIds={hiddenPartIds}
          isolatedPartId={isolatedPartId}
          clippingConfig={clippingConfig}
          canRunCloudSegment={canRunCloudSegment}
          cloudSegmentBusy={cloudSegmentBusy}
          language={language}
          onToggleSpatialSplit={(enabled) => {
            patchToolState(enabled
              ? { spatialSplitEnabled: true }
              : { spatialSplitEnabled: false, explodeFactor: 0, hiddenPartIds: [], isolatedPartId: '', selectedPartId: '' })
          }}
          onChangeExplode={(value) => {
            patchToolState((prev) => ({
              explodeFactor: value,
              spatialSplitEnabled: value > 0 ? true : prev.spatialSplitEnabled,
            }))
          }}
          onSelectPart={(partId) => patchToolState({ selectedPartId: partId })}
          onToggleHidePart={handleToggleHidePart}
          onToggleIsolatePart={(partId) => patchToolState({ isolatedPartId: partId })}
          onShowAllParts={handleShowAllParts}
          onChangeClipping={(nextClip) => patchToolState({ clippingConfig: nextClip })}
          onRunCloudSegment={handleRunCloudSegment}
          onClose={() => setPartsPanelOpen(false)}
        />
      )}
      {!demoMode && (
        <FourViewQaPanel
          key={selectedCell}
          open={qaPanelOpen}
          assetKey={selectedCell}
          assetName={cell.name}
          orientation={orientation}
          stageApi={stageApi}
          language={language}
          onUpdateOrientation={onUpdateOrientation}
          onClose={() => setQaPanelOpen(false)}
          onNotify={onNotify}
        />
      )}
      <div className="stage-status">
        {stageStatusText}
      </div>
      {capturePulse && <div className="capture-pulse" />}
      <div className={`stage-toolbar ${supportsPartControls ? 'with-structure' : 'compact-tools'}`}>
        <button type="button" className={autoRotate ? 'active' : ''} onClick={handleRotate} aria-pressed={autoRotate}>
          <Move3D size={14} />
          {t(language, 'rotate')}
        </button>
        {supportsPartControls && (
          <button
            type="button"
            className={isIsolated ? 'active' : ''}
            onClick={handleIsolate}
            aria-pressed={isIsolated}
            title="Focus the selected starter model part"
          >
            <Eye size={14} />
            {t(language, 'focusPart')}
          </button>
        )}
        {supportsPartControls && (
          <button
            type="button"
            className={hideOthers ? 'active' : ''}
            onClick={handleHideOthers}
            aria-pressed={hideOthers}
            title="Hide non-selected starter model parts"
          >
            <Layers3 size={14} />
            {t(language, 'hideParts')}
          </button>
        )}
        <button type="button" onClick={handleResetView}>
          <RotateCcw size={14} />
          {t(language, 'resetView')}
        </button>
        <button type="button" className={proofMode ? 'active proof-active' : ''} onClick={handleProofMode} aria-pressed={proofMode}>
          <Box size={14} />
          {t(language, 'inspect')}
        </button>
        {!is3dgsAsset && (
          <button
            type="button"
            className={partsPanelOpen ? 'active' : ''}
            onClick={() => {
              setPartsPanelOpen((v) => !v)
              setQaPanelOpen(false)
            }}
          >
            <Scissors size={14} />
            {t(language, 'partsAndCut')}
          </button>
        )}
        <button
          type="button"
          className={qaPanelOpen ? 'active' : ''}
          onClick={() => {
            setQaPanelOpen((v) => !v)
            setPartsPanelOpen(false)
          }}
        >
          <Grid2x2 size={14} />
          {t(language, 'qaButton')}
        </button>
        {generatedModelUrl && !is3dgsAsset && (
          <button
            type="button"
            className={hybridSplatEnabled ? 'active' : ''}
            onClick={() => {
              const next = !hybridSplatEnabled
              setHybridSplatState({ cellId: selectedCell, enabled: next })
              onNotify(t(language, next ? 'mix3dgsToastOn' : 'mix3dgsToastOff'))
            }}
          >
            <Layers3 size={14} />
            {t(language, hybridSplatEnabled ? 'mix3dgsOn' : 'mix3dgsOff')}
          </button>
        )}
        <span />
        <button type="button" onClick={() => onOpenVideoExport?.()}>
          <Film size={14} />
          {t(language, 'exportMp4')}
        </button>
        <button type="button" onClick={handleScreenshot}>
          <Camera size={14} />
          {t(language, 'screenshot')}
        </button>
        {is3dgsAsset ? (
          <a
            className="stage-export-link"
            href={apiUrl(generatedModelUrl)}
            download={`${cell.id}.${generatedModelUrl.split('.').pop()?.split('?')[0] || 'splat'}`}
            title="Download raw 3DGS splat asset"
          >
            <Upload size={14} />
            {t(language, 'export3d')}
          </a>
        ) : (
          <button type="button" onClick={onExport} disabled={!exportAvailable} title={exportReason}>
            <Upload size={14} />
            {t(language, 'export3d')}
          </button>
        )}
      </div>
    </section>
  )
}

function PresentationMotionField({ profile }) {
  if (!['road', 'aircraft', 'vessel', 'artifact', 'product', 'specimen'].includes(profile)) return null

  return (
    <div className={`presentation-motion-field ${profile}`} aria-hidden="true">
      <span />
      <span />
      <span />
      <span />
      <span />
      <span />
    </div>
  )
}

function localizeVerdict(verdict, language) {
  if (language !== 'zh') return verdict
  const map = {
    'Demo-ready': t('zh', 'verdictDemoReady'),
    Solid: t('zh', 'verdictSolid'),
    Usable: t('zh', 'verdictUsable'),
    'Needs better source': t('zh', 'verdictNeedsSource'),
    Failed: t('zh', 'verdictFailed'),
    'Preview only': t('zh', 'verdictPreviewOnly'),
    'Waiting for GLB': t('zh', 'verdictWaiting'),
  }
  return map[verdict] || verdict
}

function ModelQualityCard({ quality, language = 'en' }) {
  return (
    <aside className="model-quality-card" aria-label="Model quality score">
      <div className="quality-score">
        <Gauge size={16} />
        <strong>{quality.score}</strong>
        <span>{localizeVerdict(quality.verdict, language)}</span>
      </div>
      <div className="quality-stats">
        {quality.is3dgs ? (
          <>
            <span><strong>3DGS</strong><small>SPARK</small></span>
            <span><strong>{quality.loadingMetrics ? '...' : formatBytes(quality.fileBytes)}</strong><small>{t(language, 'statFile')}</small></span>
            <span><strong>{quality.loadingMetrics ? '...' : formatSplatCount(quality.splatCount)}</strong><small>{t(language, 'statSplats')}</small></span>
            <span><strong>WebGL2</strong><small>{t(language, 'statRender')}</small></span>
          </>
        ) : (
          <>
            <span><strong>{quality.hasGlb ? t(language, 'yes') : t(language, 'no')}</strong><small>GLB</small></span>
            <span><strong>{quality.loadingMetrics ? '...' : formatBytes(quality.fileBytes)}</strong><small>{t(language, 'statFile')}</small></span>
            <span><strong>{quality.loadingMetrics ? '...' : formatNumber(quality.triangleCount)}</strong><small>{t(language, 'statTris')}</small></span>
            <span><strong>{quality.loadingMetrics ? '...' : quality.textureCount}</strong><small>{t(language, 'statTextures')}</small></span>
          </>
        )}
      </div>
    </aside>
  )
}

function DemoShowcaseOverlay({ cell, quality, referenceImageUrl, motionProfile, sceneProfile }) {
  return (
    <div className="demo-showcase-overlay">
      <div className="demo-showcase-title">
        <span>3D Model Studio</span>
        <strong>{cell.name}</strong>
        <small>{quality.providerLabel} · {quality.hasGlb ? 'GLB asset' : quality.status} · {quality.verdict} · {motionProfile.label}</small>
        <p>{sceneProfile.summary}</p>
        <div className="demo-scene-badges">
          {sceneProfile.badges.map((badge) => (
            <em key={badge}>{badge}</em>
          ))}
        </div>
      </div>
      <div className="demo-metric-strip">
        <span><strong>{quality.score}</strong><small>score</small></span>
        <span><strong>{formatBytes(quality.fileBytes)}</strong><small>file</small></span>
        <span><strong>{formatNumber(quality.triangleCount)}</strong><small>triangles</small></span>
        <span><strong>{quality.textureCount}</strong><small>textures</small></span>
        <span><strong>{formatDuration(quality.durationMs)}</strong><small>time</small></span>
      </div>
      {referenceImageUrl && (
        <div className="demo-source-thumb">
          <img src={referenceImageUrl} alt={`${cell.name} source reference`} />
          <span>source</span>
        </div>
      )}
    </div>
  )
}
