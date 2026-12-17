import { useEffect, useRef, useState } from 'react'
import { Download, Layers, Loader2, Scissors, Send, Sparkles, Upload, X } from 'lucide-react'
import plantCellRender from '../assets/cell-plant-render.png'
import { t } from '../i18n/messages.js'
import { dataUrlToPngFile, detectLocalPreprocessRuntime, runBrowserLocalPreprocess } from '../lib/localPreprocess.js'

const DEMO_SAMPLES = [
  { id: 'plant', label: 'Plant Cell Ref', zhLabel: '植物细胞参考图', src: plantCellRender },
  { id: 'tissue', label: 'Tissue Cell Ref', zhLabel: '上皮组织参考图', src: '/epithelial_cell_3d_tripo_input.png' },
]

export function PreprocessWorkshopModal({
  open,
  initialImageUrl = '',
  language = 'en',
  onSendCutoutTo3d,
  onClose,
  onNotify,
}) {
  const [selectedSource, setSelectedSource] = useState(initialImageUrl || DEMO_SAMPLES[0].src)
  const [sourceName, setSourceName] = useState('plant-cell-ref.png')
  const [sensitivity, setSensitivity] = useState(0.34)
  const [feather, setFeather] = useState(2)
  const [depthPalette, setDepthPalette] = useState('heatmap')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState(null)
  const [errorText, setErrorText] = useState('')
  const fileInputRef = useRef(null)
  const mountedRef = useRef(true)
  const runIdRef = useRef(0)
  const runtime = detectLocalPreprocessRuntime()

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      runIdRef.current += 1
    }
  }, [])

  if (!open) return null

  async function executePreprocess(source = selectedSource, sens = sensitivity, feath = feather) {
    const runId = runIdRef.current + 1
    runIdRef.current = runId
    setBusy(true)
    setErrorText('')

    try {
      const output = await runBrowserLocalPreprocess(source, { sensitivity: sens, feather: feath })
      if (!mountedRef.current || runIdRef.current !== runId) return
      setResult(output)
      onNotify?.(t(language, 'preprocessDoneToast'))
    } catch (error) {
      if (!mountedRef.current || runIdRef.current !== runId) return
      const msg = error instanceof Error ? error.message : 'Local preprocessing failed.'
      setErrorText(msg)
      onNotify?.(msg)
    } finally {
      if (mountedRef.current && runIdRef.current === runId) {
        setBusy(false)
      }
    }
  }

  function handleSelectSample(sample) {
    setSelectedSource(sample.src)
    setSourceName(`${sample.id}-cutout.png`)
    executePreprocess(sample.src, sensitivity, feather)
  }

  function handleFileChange(event) {
    const file = event.target.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      if (!mountedRef.current) return
      const dataUrl = String(reader.result || '')
      setSelectedSource(dataUrl)
      setSourceName(file.name.replace(/\.[^.]+$/, '') + '-cutout.png')
      executePreprocess(dataUrl, sensitivity, feather)
    }
    reader.readAsDataURL(file)
    event.target.value = ''
  }

  function downloadDataUrl(dataUrl, fileName) {
    if (!dataUrl) return
    const link = document.createElement('a')
    link.href = dataUrl
    link.download = fileName
    link.click()
  }

  async function handleSendTo3d() {
    if (!result?.cutoutDataUrl) return
    try {
      const file = await dataUrlToPngFile(result.cutoutDataUrl, sourceName)
      onSendCutoutTo3d?.(file)
      onClose?.()
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : 'Failed to forward cutout to 3D generation.')
    }
  }

  const activeDepthUrl = depthPalette === 'grayscale' ? result?.depthGrayDataUrl : result?.depthHeatmapDataUrl

  return (
    <div className="studio-modal-backdrop" role="dialog" aria-modal="true" aria-label={t(language, 'preprocessTitle')}>
      <section className="studio-modal-card preprocess-modal-card">
        <header className="studio-modal-head">
          <span>
            <Scissors size={16} />
            <strong>{t(language, 'preprocessTitle')}</strong>
            <em className="preprocess-zero-badge">{language === 'zh' ? runtime.zhLabel : runtime.label}</em>
          </span>
          <button type="button" onClick={onClose} aria-label={t(language, 'close')}>
            <X size={15} />
          </button>
        </header>

        <div className="preprocess-toolbar">
          <div className="preprocess-samples">
            {DEMO_SAMPLES.map((sample) => (
              <button
                key={sample.id}
                type="button"
                className={selectedSource === sample.src ? 'mini-btn apply' : 'mini-btn'}
                onClick={() => handleSelectSample(sample)}
              >
                {language === 'zh' ? sample.zhLabel : sample.label}
              </button>
            ))}
            <button type="button" className="mini-btn" onClick={() => fileInputRef.current?.click()}>
              <Upload size={12} />
              {t(language, 'preprocessUploadImg')}
            </button>
            <input
              ref={fileInputRef}
              className="hidden-file-input"
              type="file"
              accept="image/*"
              onChange={handleFileChange}
            />
          </div>

          <button
            type="button"
            className="drawer-primary"
            disabled={busy}
            onClick={() => executePreprocess(selectedSource, sensitivity, feather)}
          >
            {busy ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
            {busy ? t(language, 'preprocessRunning') : t(language, 'preprocessRunBtn')}
          </button>
        </div>

        <div className="preprocess-controls-row">
          <label>
            <span>{t(language, 'preprocessSensitivity')} ({Math.round(sensitivity * 100)}%)</span>
            <input
              type="range"
              min={15}
              max={68}
              value={Math.round(sensitivity * 100)}
              onChange={(e) => setSensitivity(Number(e.target.value) / 100)}
            />
          </label>
          <label>
            <span>{t(language, 'preprocessFeather')} ({feather}px)</span>
            <input
              type="range"
              min={0}
              max={4}
              value={feather}
              onChange={(e) => setFeather(Number(e.target.value))}
            />
          </label>
          <div className="preprocess-depth-toggle">
            <button
              type="button"
              className={depthPalette === 'heatmap' ? 'active' : ''}
              onClick={() => setDepthPalette('heatmap')}
            >
              {t(language, 'preprocessHeatmap')}
            </button>
            <button
              type="button"
              className={depthPalette === 'grayscale' ? 'active' : ''}
              onClick={() => setDepthPalette('grayscale')}
            >
              {t(language, 'preprocessGrayscale')}
            </button>
          </div>
        </div>

        {errorText && <p className="modal-warning">{errorText}</p>}

        <div className="preprocess-tri-grid">
          <figure className="preprocess-card">
            <figcaption>
              <strong>1. {t(language, 'preprocessOriginal')}</strong>
              {result && <small>{result.width}×{result.height}</small>}
            </figcaption>
            <div className="preprocess-img-frame">
              <img src={result?.originalDataUrl || selectedSource} alt="Original source" />
            </div>
          </figure>

          <figure className="preprocess-card">
            <figcaption>
              <strong>2. {t(language, 'preprocessCutout')}</strong>
              {result && <small>FG {Math.round(result.foregroundRatio * 100)}%</small>}
            </figcaption>
            <div className="preprocess-img-frame checkerboard">
              {result?.cutoutDataUrl ? (
                <img src={result.cutoutDataUrl} alt="Alpha cutout preview" />
              ) : (
                <span className="preprocess-placeholder">
                  <Scissors size={18} />
                  {t(language, 'preprocessClickRun')}
                </span>
              )}
            </div>
          </figure>

          <figure className="preprocess-card">
            <figcaption>
              <strong>3. {t(language, 'preprocessDepthMap')}</strong>
              {result && <small>{result.elapsedMs} ms</small>}
            </figcaption>
            <div className="preprocess-img-frame dark">
              {activeDepthUrl ? (
                <img src={activeDepthUrl} alt="Monocular depth map preview" />
              ) : (
                <span className="preprocess-placeholder">
                  <Layers size={18} />
                  {t(language, 'preprocessClickRun')}
                </span>
              )}
            </div>
          </figure>
        </div>

        <footer className="studio-modal-actions preprocess-footer">
          <div className="preprocess-download-group">
            <button
              type="button"
              className="mini-btn"
              disabled={!result?.cutoutDataUrl}
              onClick={() => downloadDataUrl(result?.cutoutDataUrl, sourceName)}
            >
              <Download size={12} />
              Alpha PNG
            </button>
            <button
              type="button"
              className="mini-btn"
              disabled={!activeDepthUrl}
              onClick={() => downloadDataUrl(activeDepthUrl, sourceName.replace(/-cutout\.png$/, '-depth.png'))}
            >
              <Download size={12} />
              Depth PNG
            </button>
          </div>
          <div className="preprocess-right-actions">
            <button type="button" className="drawer-secondary" onClick={onClose}>
              {t(language, 'close')}
            </button>
            <button
              type="button"
              className="drawer-primary"
              disabled={!result?.cutoutDataUrl}
              onClick={handleSendTo3d}
            >
              <Send size={13} />
              {t(language, 'preprocessSendTo3d')}
            </button>
          </div>
        </footer>
      </section>
    </div>
  )
}
