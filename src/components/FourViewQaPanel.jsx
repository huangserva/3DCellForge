import { useState } from 'react'
import { CheckCircle2, Compass, Download, Grid2x2, Loader2, RotateCcw, Sparkles, X } from 'lucide-react'
import { t } from '../i18n/messages.js'
import { DEFAULT_ORIENTATION, normalizeOrientation } from '../lib/orientationQa.js'
import { inspectFourViewQa } from '../services/modelApi.js'

export function FourViewQaPanel({
  open,
  assetName = '3D Asset',
  orientation = DEFAULT_ORIENTATION,
  stageApi,
  language = 'en',
  onUpdateOrientation,
  onClose,
  onNotify,
}) {
  const [fourView, setFourView] = useState(null)
  const [geoReport, setGeoReport] = useState(null)
  const [visionReport, setVisionReport] = useState(null)
  const [visionLoading, setVisionLoading] = useState(false)

  if (!open) return null

  const currentOrientation = normalizeOrientation(orientation)

  function handleCaptureFourViews() {
    if (!stageApi?.captureFourViewGrid) {
      onNotify?.('3D stage is not ready.')
      return
    }
    try {
      const captured = stageApi.captureFourViewGrid()
      setFourView(captured)
      onNotify?.(t(language, 'qaCapturedToast'))
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : '4-view capture failed.')
    }
  }

  function handleGeometricAutoAlign() {
    if (!stageApi?.analyzeGeometryOrientation) {
      onNotify?.('3D stage is not ready.')
      return
    }
    const result = stageApi.analyzeGeometryOrientation()
    setGeoReport(result)
    if (result?.recommended) {
      onUpdateOrientation?.(normalizeOrientation({
        yawDeg: currentOrientation.yawDeg + result.recommended.yawDeg,
        pitchDeg: currentOrientation.pitchDeg + result.recommended.pitchDeg,
        rollDeg: currentOrientation.rollDeg + result.recommended.rollDeg,
      }))
    }
    onNotify?.(t(language, 'qaGeoDoneToast'))
  }

  async function handleRunVisionQa() {
    let grid = fourView
    if (!grid) {
      if (!stageApi?.captureFourViewGrid) return
      grid = stageApi.captureFourViewGrid()
      setFourView(grid)
    }

    setVisionLoading(true)
    try {
      const result = await inspectFourViewQa({ fourViewDataUrl: grid.dataUrl, assetName })
      setVisionReport(result)
      onNotify?.(result.configured ? t(language, 'qaVisionDoneToast') : t(language, 'qaVisionUnavailable'))
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Vision QA failed.'
      setVisionReport({ configured: false, status: 'error', summary: message, textureIssues: [] })
      onNotify?.(message)
    } finally {
      setVisionLoading(false)
    }
  }

  function nudge(axisKey, deltaDeg) {
    onUpdateOrientation?.(normalizeOrientation({
      ...currentOrientation,
      [axisKey]: currentOrientation[axisKey] + deltaDeg,
    }))
  }

  function handleDownloadGrid() {
    if (!fourView?.dataUrl) return
    const link = document.createElement('a')
    link.href = fourView.dataUrl
    link.download = `${String(assetName || 'asset').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-4view-qa.png`
    link.click()
  }

  return (
    <aside className="floating-tool-panel four-view-qa-panel" aria-label={t(language, 'qaPanelTitle')}>
      <header className="floating-panel-head">
        <span>
          <Grid2x2 size={15} />
          <strong>{t(language, 'qaPanelTitle')}</strong>
        </span>
        <button type="button" onClick={onClose} aria-label={t(language, 'close')}>
          <X size={14} />
        </button>
      </header>

      <div className="floating-panel-body">
        <section className="tool-section">
          <div className="tool-section-head">
            <strong>{t(language, 'qaFourViewGrid')}</strong>
            {fourView && (
              <button type="button" className="mini-btn" onClick={handleDownloadGrid}>
                <Download size={12} />
                PNG
              </button>
            )}
          </div>

          <div className="qa-action-row">
            <button type="button" className="drawer-primary" onClick={handleCaptureFourViews} disabled={!stageApi}>
              <Grid2x2 size={13} />
              {t(language, 'qaCaptureBtn')}
            </button>
            <button type="button" className="drawer-secondary" onClick={handleRunVisionQa} disabled={visionLoading || !stageApi}>
              {visionLoading ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
              {t(language, 'qaVisionBtn')}
            </button>
          </div>

          {fourView?.dataUrl ? (
            <div className="four-view-preview">
              <img src={fourView.dataUrl} alt={`${assetName} 4-view QA composite`} />
            </div>
          ) : (
            <p className="tool-empty-hint">{t(language, 'qaEmptyHint')}</p>
          )}
        </section>

        <section className="tool-section">
          <div className="tool-section-head">
            <strong>{t(language, 'qaOrientationTitle')}</strong>
            <small>Y:{currentOrientation.yawDeg}° P:{currentOrientation.pitchDeg}° R:{currentOrientation.rollDeg}°</small>
          </div>

          <div className="qa-action-row">
            <button type="button" className="drawer-primary" onClick={handleGeometricAutoAlign} disabled={!stageApi}>
              <Compass size={13} />
              {t(language, 'qaGeoAutoBtn')}
            </button>
            <button
              type="button"
              className="drawer-secondary"
              onClick={() => {
                onUpdateOrientation?.(DEFAULT_ORIENTATION)
                onNotify?.(t(language, 'qaOrientationReset'))
              }}
            >
              <RotateCcw size={13} />
              {t(language, 'resetShort')}
            </button>
          </div>

          <div className="nudge-grid">
            <button type="button" onClick={() => nudge('yawDeg', -90)}>{t(language, 'yaw')} -90°</button>
            <button type="button" onClick={() => nudge('yawDeg', 90)}>{t(language, 'yaw')} +90°</button>
            <button type="button" onClick={() => nudge('pitchDeg', -90)}>{t(language, 'pitch')} -90°</button>
            <button type="button" onClick={() => nudge('pitchDeg', 90)}>{t(language, 'pitch')} +90°</button>
          </div>

          {geoReport && (
            <div className="qa-result-card">
              <div className="qa-score-strip">
                <span><strong>{geoReport.metrics.stabilityScore}</strong><small>{t(language, 'qaStability')}</small></span>
                <span><strong>{geoReport.metrics.symmetryScore}</strong><small>{t(language, 'qaSymmetry')}</small></span>
                <span><strong>{geoReport.metrics.extents.join('×')}</strong><small>{t(language, 'qaExtents')}</small></span>
              </div>
              <p>{geoReport.summary}</p>
            </div>
          )}

          {visionReport && (
            <div className="qa-result-card vision">
              <div className="qa-vision-head">
                <CheckCircle2 size={14} />
                <strong>{visionReport.configured ? `AI QA · ${visionReport.completenessScore}/100` : t(language, 'qaVisionOffline')}</strong>
              </div>
              <p>{visionReport.summary}</p>
              {visionReport.textureIssues?.length > 0 && (
                <ul>
                  {visionReport.textureIssues.map((issue) => (
                    <li key={issue}>{issue}</li>
                  ))}
                </ul>
              )}
              {visionReport.configured && (visionReport.recommendedYawDeg !== 0 || visionReport.recommendedPitchDeg !== 0) && (
                <button
                  type="button"
                  className="mini-btn apply"
                  onClick={() => {
                    onUpdateOrientation?.(normalizeOrientation({
                      yawDeg: currentOrientation.yawDeg + visionReport.recommendedYawDeg,
                      pitchDeg: currentOrientation.pitchDeg + visionReport.recommendedPitchDeg,
                      rollDeg: currentOrientation.rollDeg,
                    }))
                    onNotify?.(t(language, 'qaAppliedToast'))
                  }}
                >
                  {t(language, 'qaApplyRecommended')} (Y:{visionReport.recommendedYawDeg}° / P:{visionReport.recommendedPitchDeg}°)
                </button>
              )}
            </div>
          )}
        </section>
      </div>
    </aside>
  )
}
