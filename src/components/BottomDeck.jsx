import { useRef } from 'react'
import { Box, Copy, Cpu, Image, RefreshCw, Scissors, Upload } from 'lucide-react'

import { GENERATION_MODE_OPTIONS } from '../config/appConfig.js'
import { MICROSCOPE_IMAGES } from '../domain/cellData.js'
import { getCell } from '../domain/cellCatalog.js'
import { t } from '../i18n/messages.js'
import { CellThumb } from './CellThumb.jsx'

export function BottomDeck({
  selectedCell,
  selectedMicroscope,
  setSelectedMicroscope,
  uploadedImage,
  generationMode,
  localGpuHealth = null,
  onRefreshLocalGpu,
  language = 'en',
  onGenerationModeChange,
  compareCell,
  customCells,
  latestUploadCell,
  onUploadImage,
  onOpenPreprocess,
  onCompare,
  onOpenGenerationCell,
  onNotify,
}) {
  const fileInputRef = useRef(null)
  const selected = getCell(selectedCell, customCells)
  const compareTarget = getCell(compareCell, customCells)
  const uploadAccept = generationMode === 'local'
    ? '.glb,.gltf,.splat,.spz,.ply,.ksplat,model/gltf-binary,model/gltf+json'
    : 'image/*,.glb,.gltf,.splat,.spz,.ply,.ksplat,model/gltf-binary,model/gltf+json'

  function handleMicroscopeSelect(item) {
    setSelectedMicroscope(item.label)
    onNotify(item.note)
  }

  function handleCopyStartCmd() {
    const cmd = localGpuHealth?.startupHint || 'cd gpu-bridge && ./start_bridge.sh'
    navigator.clipboard?.writeText?.(cmd).catch(() => {})
    onNotify?.(t(language, 'localGpuCopied'))
  }

  const gpuOnline = Boolean(localGpuHealth?.online)
  const freeGb = localGpuHealth?.vramFreeMb ? (localGpuHealth.vramFreeMb / 1024).toFixed(1) : '0.0'
  const totalGb = localGpuHealth?.vramTotalMb ? (localGpuHealth.vramTotalMb / 1024).toFixed(1) : '0.0'

  return (
    <section className="bottom-deck">
      <div className="panel media-panel">
        <header className="panel-title">
          <span>{t(language, 'assetSource')}</span>
          <div className="panel-title-actions">
            <button
              type="button"
              className="preprocess-trigger-btn"
              onClick={() => onOpenPreprocess?.()}
              title={t(language, 'preprocessTitle')}
            >
              <Scissors size={12} />
              {t(language, 'preprocessOpenBtn')}
            </button>
            <small>{latestUploadCell ? 5 : 4}</small>
          </div>
        </header>
        <div className="generation-mode-row">
          <span>{t(language, 'provider')}</span>
          <div className="generation-mode-pills">
            {GENERATION_MODE_OPTIONS.map((mode) => {
              const displayLabel = language === 'zh' && mode.zhLabel ? mode.zhLabel : mode.label
              const isLocalFree = mode.id === 'local-trellis2' || mode.id === 'local-sharp'
              return (
                <button
                  key={mode.id}
                  type="button"
                  className={`${generationMode === mode.id ? 'active' : ''} ${isLocalFree ? 'local-free-pill' : ''}`.trim()}
                  onClick={() => {
                    onGenerationModeChange(mode.id)
                    onNotify(`${displayLabel} mode selected`)
                  }}
                  title={mode.description}
                >
                  {displayLabel}
                </button>
              )
            })}
          </div>
        </div>

        <div className={`local-gpu-banner ${gpuOnline ? 'online' : 'offline'}`} aria-label="Local 4090 GPU engine status">
          <div className="local-gpu-head">
            <span className="local-gpu-title">
              <Cpu size={13} />
              <strong>{t(language, 'localGpuTitle')}</strong>
            </span>
            <span className={`local-gpu-pill ${gpuOnline ? 'online' : 'offline'}`}>
              {gpuOnline
                ? (localGpuHealth.busy ? t(language, 'localGpuBusy') : t(language, 'localGpuOnline'))
                : t(language, 'localGpuOffline')}
            </span>
            <button
              type="button"
              className="local-gpu-icon-btn"
              onClick={() => onRefreshLocalGpu?.()}
              title={t(language, 'refresh')}
              aria-label={t(language, 'refresh')}
            >
              <RefreshCw size={11} />
            </button>
          </div>
          {gpuOnline ? (
            <div className="local-gpu-meta">
              <span>{localGpuHealth.gpuName}</span>
              <span>{t(language, 'localGpuVramFree')}: {freeGb}/{totalGb} GB</span>
              <em>TRELLIS.2 · SHARP</em>
            </div>
          ) : (
            <div className="local-gpu-offline-row">
              <code>{localGpuHealth?.startupHint || 'cd gpu-bridge && ./start_bridge.sh'}</code>
              <button type="button" className="local-gpu-copy-btn" onClick={handleCopyStartCmd}>
                <Copy size={11} />
                {t(language, 'localGpuCopyCmd')}
              </button>
            </div>
          )}
        </div>

        <div className="micro-grid">
          {MICROSCOPE_IMAGES.map((item) => (
            <button
              key={item.label}
              type="button"
              className={selectedMicroscope === item.label ? `micro-card ${item.tone} active` : `micro-card ${item.tone}`}
              onClick={() => handleMicroscopeSelect(item)}
            >
              <span />
              <small>{item.label}</small>
            </button>
          ))}
          {latestUploadCell ? (
            <>
              <button
                type="button"
                className={uploadedImage ? `add-image active ${uploadedImage.url ? 'with-preview' : 'with-model'}` : 'add-image active with-model'}
                style={uploadedImage?.url ? { '--upload-preview': `url(${uploadedImage.url})` } : undefined}
                onClick={() => onOpenGenerationCell(latestUploadCell.id)}
                title="Open latest uploaded model"
              >
                {uploadedImage?.url ? <Image size={16} /> : <Box size={16} />}
                {latestUploadCell.name || uploadedImage?.name || 'Latest Asset'}
              </button>
              <button type="button" className="add-image upload-new" onClick={() => fileInputRef.current?.click()} title="Upload image, GLB, or 3DGS (.splat/.spz/.ply)">
                <Upload size={16} />
                {t(language, 'newUpload')}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="add-image"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={16} />
              {t(language, 'addImageGlbSplat')}
            </button>
          )}
          <input
            ref={fileInputRef}
            className="hidden-file-input"
            type="file"
            accept={uploadAccept}
            onChange={(event) => {
              const file = event.target.files?.[0]
              if (!file) return
              onUploadImage(file)
              event.target.value = ''
            }}
          />
        </div>
      </div>

      <div className="panel compare-panel">
        <header className="panel-title">
          <span>{t(language, 'compareModels')}</span>
          <small>2</small>
        </header>
        <button type="button" className="compare-box" onClick={() => onCompare(compareTarget.id)}>
          <CellThumb cell={selected} selected />
          <div>
            <strong>{selected.name.replace(' Cell', '')}</strong>
            <small>{selected.type}</small>
          </div>
          <span className="versus">VS</span>
          <CellThumb cell={compareTarget} />
          <div>
            <strong>{compareTarget.name}</strong>
            <small>{compareTarget.type.replace('Human ', '')}</small>
          </div>
        </button>
      </div>
    </section>
  )
}
