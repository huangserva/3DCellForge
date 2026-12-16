import { Crosshair, Eye, EyeOff, Layers, RotateCcw, Scissors, Sparkles, X } from 'lucide-react'
import { t } from '../i18n/messages.js'
import { formatNumber } from '../lib/modelQuality.js'

export function PartsSectionPanel({
  open,
  hasGlb = false,
  parts = [],
  syntheticSplit = false,
  spatialSplitEnabled = false,
  explodeFactor = 0,
  selectedPartId = '',
  hiddenPartIds = [],
  isolatedPartId = '',
  clippingConfig = { enabled: false, axis: 'y', position: 0.25, invert: false },
  canRunCloudSegment = false,
  cloudSegmentBusy = false,
  language = 'en',
  onToggleSpatialSplit,
  onChangeExplode,
  onSelectPart,
  onToggleHidePart,
  onToggleIsolatePart,
  onShowAllParts,
  onChangeClipping,
  onRunCloudSegment,
  onClose,
}) {
  if (!open) return null

  const hiddenSet = new Set(hiddenPartIds || [])

  return (
    <aside className="floating-tool-panel parts-section-panel" aria-label={t(language, 'partsAndCutTitle')}>
      <header className="floating-panel-head">
        <span>
          <Layers size={15} />
          <strong>{t(language, 'partsAndCutTitle')}</strong>
        </span>
        <button type="button" onClick={onClose} aria-label={t(language, 'close')}>
          <X size={14} />
        </button>
      </header>

      <div className="floating-panel-body">
        <section className="tool-section">
          <div className="tool-section-head">
            <strong>{t(language, 'explodeSectionTitle')}</strong>
            <span>{Math.round((explodeFactor || 0) * 100)}%</span>
          </div>

          <input
            type="range"
            min={0}
            max={100}
            value={Math.round((explodeFactor || 0) * 100)}
            onChange={(e) => onChangeExplode?.(Number(e.target.value) / 100)}
            aria-label={t(language, 'explodeSlider')}
          />

          <div className="tool-inline-actions">
            {hasGlb && (
              <label className="tool-check">
                <input
                  type="checkbox"
                  checked={Boolean(spatialSplitEnabled || explodeFactor > 0.001)}
                  onChange={(e) => onToggleSpatialSplit?.(e.target.checked)}
                />
                <span>{t(language, 'spatialSplitToggle')}</span>
              </label>
            )}
            <button type="button" className="mini-btn" onClick={() => onChangeExplode?.(0)} disabled={!explodeFactor}>
              <RotateCcw size={12} />
              {t(language, 'resetShort')}
            </button>
          </div>

          {canRunCloudSegment && (
            <button
              type="button"
              className="cloud-segment-btn"
              disabled={cloudSegmentBusy}
              onClick={onRunCloudSegment}
            >
              <Sparkles size={13} />
              {cloudSegmentBusy ? t(language, 'cloudSegmentRunning') : t(language, 'cloudSegmentBtn')}
            </button>
          )}
        </section>

        <section className="tool-section">
          <div className="tool-section-head">
            <strong>{t(language, 'clippingSectionTitle')}</strong>
            <label className="tool-switch">
              <input
                type="checkbox"
                checked={Boolean(clippingConfig.enabled)}
                onChange={(e) => onChangeClipping?.({ ...clippingConfig, enabled: e.target.checked })}
              />
              <span>{clippingConfig.enabled ? t(language, 'on') : t(language, 'off')}</span>
            </label>
          </div>

          <div className="axis-row">
            {['x', 'y', 'z'].map((axis) => (
              <button
                key={axis}
                type="button"
                className={clippingConfig.axis === axis ? 'active' : ''}
                onClick={() => onChangeClipping?.({ ...clippingConfig, enabled: true, axis })}
              >
                <Scissors size={11} />
                {axis.toUpperCase()}
              </button>
            ))}
            <button
              type="button"
              className={clippingConfig.invert ? 'active' : ''}
              onClick={() => onChangeClipping?.({ ...clippingConfig, enabled: true, invert: !clippingConfig.invert })}
            >
              {t(language, 'clipInvert')}
            </button>
          </div>

          <div className="slider-with-value">
            <input
              type="range"
              min={-100}
              max={100}
              value={Math.round((clippingConfig.position ?? 0.25) * 100)}
              onChange={(e) => onChangeClipping?.({ ...clippingConfig, enabled: true, position: Number(e.target.value) / 100 })}
              aria-label={t(language, 'clipPosition')}
            />
            <small>{Math.round((clippingConfig.position ?? 0.25) * 100)}%</small>
          </div>
        </section>

        <section className="tool-section">
          <div className="tool-section-head">
            <strong>
              {t(language, 'partsListTitle')} ({parts.length})
              {syntheticSplit ? ` · ${t(language, 'partsLocalTag')}` : ''}
            </strong>
            {(hiddenSet.size > 0 || isolatedPartId || selectedPartId) && (
              <button type="button" className="mini-btn" onClick={onShowAllParts}>
                {t(language, 'showAllParts')}
              </button>
            )}
          </div>

          {parts.length === 0 ? (
            <p className="tool-empty-hint">{t(language, 'partsEmptyHint')}</p>
          ) : (
            <div className="parts-list-scroll">
              {parts.map((part) => {
                const isHidden = hiddenSet.has(part.id)
                const isIsolated = isolatedPartId === part.id
                const isSelected = selectedPartId === part.id
                const displayName = language === 'zh' ? (part.zhName || part.name) : part.name

                return (
                  <div key={part.id} className={`part-row ${isSelected ? 'selected' : ''} ${isHidden ? 'hidden-part' : ''}`}>
                    <button
                      type="button"
                      className="part-main-btn"
                      onClick={() => onSelectPart?.(isSelected ? '' : part.id)}
                    >
                      <i className="part-dot" style={{ background: part.color || '#38bdf8' }} />
                      <span>
                        <strong>{displayName}</strong>
                        <small>{formatNumber(part.triangleCount)} {t(language, 'statTris')}</small>
                      </span>
                    </button>
                    <button
                      type="button"
                      className={isIsolated ? 'part-icon-btn active' : 'part-icon-btn'}
                      title={t(language, 'focusPart')}
                      aria-label={`Isolate ${displayName}`}
                      onClick={() => onToggleIsolatePart?.(isIsolated ? '' : part.id)}
                    >
                      <Crosshair size={13} />
                    </button>
                    <button
                      type="button"
                      className={isHidden ? 'part-icon-btn active' : 'part-icon-btn'}
                      title={isHidden ? t(language, 'showPart') : t(language, 'hidePart')}
                      aria-label={`Toggle ${displayName}`}
                      onClick={() => onToggleHidePart?.(part.id)}
                    >
                      {isHidden ? <EyeOff size={13} /> : <Eye size={13} />}
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </section>
      </div>
    </aside>
  )
}
