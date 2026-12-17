import { BookOpen, Box, ChevronDown, Columns2, Cpu, Grid3X3, Library, MonitorPlay, ScrollText, Settings } from 'lucide-react'
import { t } from '../i18n/messages.js'

export function StudioHeader({
  activePanel,
  setActivePanel,
  arenaMode = false,
  demoMode,
  language = 'en',
  rendererBackend = 'webgl2',
  rendererStatus = null,
  onToggleRendererBackend,
  onToggleArenaMode,
  onToggleDemoMode,
  onNotify,
}) {
  function openPanel(panel) {
    const next = activePanel === panel ? null : panel
    setActivePanel(next)
    onNotify(next ? `${panel} opened` : `${panel} closed`)
  }

  const actualBackend = rendererStatus?.actualBackend || (rendererBackend === 'webgpu' ? 'webgl2' : 'webgl2')
  const isFallback = Boolean(rendererStatus?.fallback)
  const backendLabel = actualBackend === 'webgpu'
    ? t(language, 'rendererWebGpu')
    : isFallback
    ? t(language, 'rendererFallback')
    : t(language, 'rendererWebGl2')
  const backendBadgeClass = actualBackend === 'webgpu'
    ? 'renderer-backend-badge webgpu'
    : isFallback
    ? 'renderer-backend-badge fallback'
    : 'renderer-backend-badge webgl2'

  return (
    <header className="studio-header">
      <div className="studio-brand">
        <div className="brand-mark">
          <Box size={30} />
        </div>
        <div>
          <strong>{t(language, 'brandTitle')}</strong>
          <span>{t(language, 'brandSubtitle')}</span>
        </div>
      </div>
      <nav className="studio-nav">
        <button type="button" className={activePanel === 'Gallery' ? 'active' : ''} onClick={() => openPanel('Gallery')}>
          <Grid3X3 size={15} />
          {t(language, 'navGallery')}
        </button>
        <button type="button" className={activePanel === 'Library' ? 'active' : ''} onClick={() => openPanel('Library')}>
          <Library size={15} />
          {t(language, 'navLibrary')}
        </button>
        <button type="button" className={activePanel === 'Notebooks' ? 'active' : ''} onClick={() => openPanel('Notebooks')}>
          <BookOpen size={15} />
          {t(language, 'navNotebooks')}
        </button>
        <button type="button" className={activePanel === 'Logs' ? 'active' : ''} onClick={() => openPanel('Logs')}>
          <ScrollText size={15} />
          {t(language, 'navLogs')}
        </button>
        <button type="button" className={activePanel === 'Settings' ? 'active' : ''} onClick={() => openPanel('Settings')}>
          <Settings size={15} />
          {t(language, 'navSettings')}
        </button>
        <button type="button" className={arenaMode ? 'active' : ''} onClick={onToggleArenaMode}>
          <Columns2 size={15} />
          {t(language, 'navArena')}
        </button>
        <button type="button" className={demoMode ? 'active' : ''} onClick={onToggleDemoMode}>
          <MonitorPlay size={15} />
          {t(language, 'navDemo')}
        </button>
      </nav>
      <div className="header-right-cluster">
        <button
          type="button"
          className={backendBadgeClass}
          onClick={() => onToggleRendererBackend?.()}
          title={rendererStatus?.reason ? `${t(language, 'rendererSwitchTip')} (${rendererStatus.reason})` : t(language, 'rendererSwitchTip')}
          aria-label={backendLabel}
        >
          <Cpu size={13} />
          <span>{backendLabel}</span>
        </button>
        <button type="button" className={activePanel === 'Profile' ? 'profile-button active' : 'profile-button'} onClick={() => openPanel('Profile')}>
          <Box size={18} />
          <ChevronDown size={13} />
        </button>
      </div>
    </header>
  )
}
