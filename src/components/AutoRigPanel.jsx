import { Bone, Download, Eye, EyeOff, Pause, Play, Repeat, Sparkles, X } from 'lucide-react'
import { t } from '../i18n/messages.js'
import { AUTO_RIG_CLIP_PRESETS } from '../lib/autoRigEngine.js'

const SPEED_OPTIONS = [0.5, 1, 1.5, 2]

export function AutoRigPanel({
  open,
  hasGlb = false,
  rigEnabled = false,
  hasNativeAnimations = false,
  boneCount = 0,
  clips = [],
  activeClipId = 'idle',
  playing = true,
  loop = true,
  speed = 1,
  currentTime = 0,
  duration = 2.4,
  showSkeleton = true,
  exporting = false,
  language = 'en',
  onToggleRig,
  onSelectClip,
  onTogglePlay,
  onToggleLoop,
  onChangeSpeed,
  onSeekTime,
  onToggleSkeleton,
  onExportRiggedGlb,
  onClose,
}) {
  if (!open) return null

  const clipOptions = clips.length > 0
    ? clips
    : AUTO_RIG_CLIP_PRESETS.map((item) => ({
        id: item.id,
        name: language === 'zh' ? item.zhLabel : item.label,
        duration: item.duration,
      }))

  const safeDuration = Math.max(0.1, Number(duration) || 2.4)
  const clampedTime = Math.max(0, Math.min(safeDuration, Number(currentTime) || 0))
  const rigActive = Boolean(rigEnabled || hasNativeAnimations)

  return (
    <aside className="floating-tool-panel autorig-panel" aria-label={t(language, 'autoRigTitle')}>
      <header className="floating-panel-head">
        <span>
          <Bone size={15} />
          <strong>{t(language, 'autoRigTitle')}</strong>
        </span>
        <button type="button" onClick={onClose} aria-label={t(language, 'close')}>
          <X size={14} />
        </button>
      </header>

      <div className="floating-panel-body">
        <section className="tool-section">
          <div className="tool-section-head">
            <strong>{t(language, 'autoRigStatus')}</strong>
            <span className={`rig-status-badge ${rigActive ? 'active' : ''}`}>
              {hasNativeAnimations
                ? t(language, 'autoRigNative')
                : rigEnabled
                ? `${boneCount || 9} ${t(language, 'autoRigBones')}`
                : t(language, 'autoRigStatic')}
            </span>
          </div>

          <div className="qa-action-row">
            <button
              type="button"
              className={rigEnabled ? 'drawer-secondary' : 'drawer-primary'}
              disabled={!hasGlb}
              onClick={() => onToggleRig?.(!rigEnabled)}
            >
              <Sparkles size={13} />
              {rigEnabled ? t(language, 'autoRigDisableBtn') : t(language, 'autoRigEnableBtn')}
            </button>
            <button
              type="button"
              className={showSkeleton ? 'mini-btn apply' : 'mini-btn'}
              disabled={!rigActive}
              onClick={() => onToggleSkeleton?.(!showSkeleton)}
            >
              {showSkeleton ? <Eye size={13} /> : <EyeOff size={13} />}
              {t(language, 'autoRigSkeleton')}
            </button>
          </div>

          {!hasGlb && <p className="tool-empty-hint">{t(language, 'autoRigNeedGlb')}</p>}
        </section>

        <section className="tool-section">
          <div className="tool-section-head">
            <strong>{t(language, 'autoRigClips')}</strong>
            <small>{clipOptions.length}</small>
          </div>
          <div className="rig-clip-grid">
            {clipOptions.map((clip) => (
              <button
                key={clip.id}
                type="button"
                className={activeClipId === clip.id ? 'active' : ''}
                disabled={!rigActive}
                onClick={() => onSelectClip?.(clip.id)}
              >
                {clip.name}
              </button>
            ))}
          </div>
        </section>

        <section className="tool-section">
          <div className="tool-section-head">
            <strong>{t(language, 'autoRigTimeline')}</strong>
            <small>{clampedTime.toFixed(2)}s / {safeDuration.toFixed(2)}s</small>
          </div>

          <div className="slider-with-value">
            <input
              type="range"
              min={0}
              max={1000}
              value={Math.round((clampedTime / safeDuration) * 1000)}
              disabled={!rigActive}
              onChange={(e) => onSeekTime?.((Number(e.target.value) / 1000) * safeDuration)}
              aria-label="Animation timeline scrubber"
            />
          </div>

          <div className="rig-playback-bar">
            <button type="button" className="mini-btn apply" disabled={!rigActive} onClick={() => onTogglePlay?.()}>
              {playing ? <Pause size={12} /> : <Play size={12} />}
              {playing ? t(language, 'pause') : t(language, 'play')}
            </button>
            <button type="button" className={loop ? 'mini-btn active-soft' : 'mini-btn'} disabled={!rigActive} onClick={() => onToggleLoop?.()}>
              <Repeat size={12} />
              {t(language, 'loop')}
            </button>
            <div className="rig-speed-group">
              {SPEED_OPTIONS.map((sp) => (
                <button
                  key={sp}
                  type="button"
                  className={speed === sp ? 'active' : ''}
                  disabled={!rigActive}
                  onClick={() => onChangeSpeed?.(sp)}
                >
                  {sp}×
                </button>
              ))}
            </div>
          </div>
        </section>

        <section className="tool-section">
          <button
            type="button"
            className="cloud-segment-btn"
            disabled={!rigActive || exporting}
            onClick={() => onExportRiggedGlb?.()}
          >
            <Download size={13} />
            {exporting ? t(language, 'autoRigExporting') : t(language, 'autoRigExportGlb')}
          </button>
        </section>
      </div>
    </aside>
  )
}
