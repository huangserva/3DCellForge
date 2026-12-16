import { useEffect, useRef, useState } from 'react'
import { Film, Loader2, Square, X } from 'lucide-react'
import { t } from '../i18n/messages.js'
import { downloadBlob } from '../lib/downloads.js'
import { formatBytes } from '../lib/modelQuality.js'
import {
  exportDeterministicMp4,
  isWebCodecsMp4Supported,
  VIDEO_DURATION_OPTIONS,
  VIDEO_FPS_OPTIONS,
  VIDEO_RESOLUTION_OPTIONS,
} from '../lib/videoExporter.js'
import { MOTION_PRESET_OPTIONS } from '../viewer/evaluateMotion.js'

export function VideoExportModal({
  open,
  assetName = '3D Asset',
  defaultPreset = 'turntable360',
  background = '#f5efdf',
  stageApi,
  language = 'en',
  onClose,
  onNotify,
  onFallbackScreenshot,
}) {
  const [resolution, setResolution] = useState('720p')
  const [fps, setFps] = useState(60)
  const [durationSec, setDurationSec] = useState(2)
  const [selectedPreset, setSelectedPreset] = useState('')
  const [exporting, setExporting] = useState(false)
  const [progress, setProgress] = useState({ frameIndex: 0, totalFrames: 0, percent: 0 })
  const [statusMessage, setStatusMessage] = useState('')
  const [lastResult, setLastResult] = useState(null)
  const abortRef = useRef(null)
  const supported = isWebCodecsMp4Supported()
  const preset = selectedPreset || defaultPreset

  useEffect(() => () => {
    abortRef.current?.abort()
  }, [])

  if (!open) return null

  async function handleStartExport() {
    if (exporting) return
    const controller = new AbortController()
    abortRef.current = controller
    setExporting(true)
    setStatusMessage('')
    setLastResult(null)
    setProgress({ frameIndex: 0, totalFrames: fps * durationSec, percent: 0 })

    try {
      const result = await exportDeterministicMp4({
        stageApi,
        resolution,
        fps,
        durationSec,
        preset,
        background,
        title: assetName,
        signal: controller.signal,
        onProgress: setProgress,
      })

      const safeSlug = String(assetName || 'model').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'model'
      const fileName = `${safeSlug}-${preset}-${fps}fps.mp4`
      downloadBlob(fileName, result.blob)
      setLastResult({ fileName, bytes: result.bytes, fps: result.fps, resolutionId: result.resolutionId, durationSec: result.durationSec })
      setStatusMessage(`${fileName} (${formatBytes(result.bytes)})`)
      onNotify?.(`${t(language, 'exportMp4Ready')}: ${fileName}`)
    } catch (error) {
      if (error?.name === 'AbortError') {
        setStatusMessage(t(language, 'exportCanceled'))
        onNotify?.(t(language, 'exportCanceled'))
      } else {
        const message = error instanceof Error ? error.message : 'MP4 export failed.'
        setStatusMessage(message)
        onNotify?.(message)
      }
    } finally {
      abortRef.current = null
      setExporting(false)
    }
  }

  function handleCancel() {
    if (exporting && abortRef.current) {
      abortRef.current.abort()
    } else {
      onClose?.()
    }
  }

  return (
    <div className="studio-modal-backdrop" role="dialog" aria-modal="true" aria-label={t(language, 'videoExportTitle')}>
      <section className="studio-modal-card video-export-modal">
        <header className="studio-modal-head">
          <span>
            <Film size={16} />
            <strong>{t(language, 'videoExportTitle')}</strong>
          </span>
          <button type="button" onClick={handleCancel} aria-label={t(language, 'close')}>
            <X size={15} />
          </button>
        </header>

        {!supported && (
          <div className="modal-warning">
            <p>{t(language, 'webCodecsUnsupported')}</p>
            {typeof onFallbackScreenshot === 'function' && (
              <button type="button" className="drawer-secondary" onClick={onFallbackScreenshot}>
                {t(language, 'screenshot')}
              </button>
            )}
          </div>
        )}

        <div className="modal-field-grid">
          <label>
            <span>{t(language, 'videoPreset')}</span>
            <select value={preset} disabled={exporting} onChange={(e) => setSelectedPreset(e.target.value)} aria-label="Motion preset">
              {MOTION_PRESET_OPTIONS.map((item) => (
                <option key={item.id} value={item.id}>{language === 'zh' ? item.zhLabel : item.label}</option>
              ))}
            </select>
          </label>

          <label>
            <span>{t(language, 'videoResolution')}</span>
            <select value={resolution} disabled={exporting} onChange={(e) => setResolution(e.target.value)} aria-label="Video resolution">
              {VIDEO_RESOLUTION_OPTIONS.map((item) => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))}
            </select>
          </label>

          <div className="modal-segmented-field">
            <span>{t(language, 'videoFps')}</span>
            <div className="segmented">
              {VIDEO_FPS_OPTIONS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={exporting}
                  className={fps === item.id ? 'active' : ''}
                  onClick={() => setFps(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          <div className="modal-segmented-field">
            <span>{t(language, 'videoDuration')}</span>
            <div className="segmented segmented-four">
              {VIDEO_DURATION_OPTIONS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={exporting}
                  className={durationSec === item.id ? 'active' : ''}
                  onClick={() => setDurationSec(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {(exporting || progress.totalFrames > 0) && (
          <div className="export-progress-box">
            <div className="export-progress-meta">
              <span>{exporting ? t(language, 'videoEncoding') : t(language, 'exportMp4Ready')}</span>
              <strong>{progress.frameIndex} / {progress.totalFrames} ({progress.percent}%)</strong>
            </div>
            <div className="export-progress-track">
              <div style={{ width: `${progress.percent}%` }} />
            </div>
          </div>
        )}

        {statusMessage && <p className="export-status-copy">{statusMessage}</p>}

        {lastResult && (
          <div className="export-result-pill">
            <span>H.264 MP4</span>
            <span>{lastResult.resolutionId}</span>
            <span>{lastResult.fps} fps</span>
            <span>{lastResult.durationSec}s</span>
            <span>{formatBytes(lastResult.bytes)}</span>
          </div>
        )}

        <footer className="studio-modal-actions">
          {exporting ? (
            <button type="button" className="drawer-secondary danger" onClick={handleCancel}>
              <Square size={13} />
              {t(language, 'cancelExport')}
            </button>
          ) : (
            <button type="button" className="drawer-secondary" onClick={onClose}>
              {t(language, 'close')}
            </button>
          )}
          <button
            type="button"
            className="drawer-primary"
            disabled={exporting || !supported || !stageApi}
            onClick={handleStartExport}
          >
            {exporting ? <Loader2 size={14} className="spin" /> : <Film size={14} />}
            {exporting ? t(language, 'videoEncoding') : t(language, 'startExportMp4')}
          </button>
        </footer>
      </section>
    </div>
  )
}
