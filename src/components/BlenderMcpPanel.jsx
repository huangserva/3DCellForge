import { useState } from 'react'
import { Check, Copy, Plug, RefreshCw, Send, Terminal, X } from 'lucide-react'
import { t } from '../i18n/messages.js'
import { sendAssetToBlender } from '../services/modelApi.js'

const MCP_SNIPPETS = {
  claude: `{
  "mcpServers": {
    "3dcellforge": {
      "command": "node",
      "args": ["<PATH_TO_3DCELLFORGE>/mcp-server/index.mjs"],
      "env": { "STUDIO_API_BASE": "http://127.0.0.1:8787" }
    }
  }
}`,
  cursor: `{
  "mcpServers": {
    "3dcellforge": {
      "command": "node",
      "args": ["<PATH_TO_3DCELLFORGE>/mcp-server/index.mjs"],
      "env": { "STUDIO_API_BASE": "http://127.0.0.1:8787" }
    }
  }
}`,
  codex: `[mcp_servers.3dcellforge]
command = "node"
args = ["<PATH_TO_3DCELLFORGE>/mcp-server/index.mjs"]
env = { STUDIO_API_BASE = "http://127.0.0.1:8787" }`,
}

const BRIDGE_START_CMD = 'BLENDER_BRIDGE_TOKEN=3dcellforge-local-dev-token python3 blender-bridge/bridge_server.py'

export function BlenderMcpPanel({
  open = false,
  activeModelUrl = '',
  activeAssetName = '',
  blenderHealth = null,
  language = 'en',
  onRefreshBlenderHealth,
  onClose,
  onNotify,
}) {
  const [sending, setSending] = useState(false)
  const [sendResult, setSendResult] = useState(null)
  const [sendError, setSendError] = useState('')
  const [mcpClientTab, setMcpClientTab] = useState('claude')
  const [copiedKey, setCopiedKey] = useState('')

  if (!open) return null

  const canSendToBlender = Boolean(
    activeModelUrl
    && (activeModelUrl.startsWith('/generated-models/') || activeModelUrl.startsWith('/api/3d/local-model/')),
  )

  const handleCopy = async (key, text) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      onNotify?.(t(language, 'copied'))
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? '' : prev)), 1800)
    } catch {
      setCopiedKey('')
    }
  }

  const handleSend = async () => {
    if (!canSendToBlender || sending) return
    setSending(true)
    setSendError('')
    setSendResult(null)
    try {
      const res = await sendAssetToBlender({
        modelUrl: activeModelUrl,
        assetName: activeAssetName || '3DCellForge Asset',
      })
      setSendResult(res)
      onNotify?.(`${t(language, 'blenderSentToast')}: ${res.fileName}`)
      onRefreshBlenderHealth?.()
    } catch (err) {
      setSendError(err?.message || t(language, 'blenderSendFailed'))
    } finally {
      setSending(false)
    }
  }

  const isOnline = Boolean(blenderHealth?.online)

  return (
    <aside className="floating-tool-panel blender-mcp-panel" aria-label={t(language, 'blenderMcpTitle')}>
      <header className="floating-panel-head">
        <span>
          <Plug size={15} />
          <strong>{t(language, 'blenderMcpTitle')}</strong>
        </span>
        <button type="button" onClick={onClose} aria-label={t(language, 'close')}>
          <X size={14} />
        </button>
      </header>

      <div className="floating-panel-body">
        <section className="tool-section">
          <div className="tool-section-head">
            <strong>{t(language, 'blenderBridgeSection')}</strong>
            <span className={`local-gpu-pill ${isOnline ? 'online' : 'offline'}`}>
              {isOnline ? t(language, 'blenderOnline') : t(language, 'blenderOffline')}
            </span>
          </div>

          <div className="blender-status-bar">
            <code className="blender-host-code">{blenderHealth?.bridgeHost || '127.0.0.1:8795'}</code>
            <span className="blender-sec-chip">HMAC · Loopback</span>
            <button
              type="button"
              className="mini-btn"
              onClick={() => onRefreshBlenderHealth?.()}
              title={t(language, 'refresh')}
            >
              <RefreshCw size={11} />
              {t(language, 'refresh')}
            </button>
          </div>

          <p className="tool-empty-hint">{t(language, 'blenderBridgeHint')}</p>

          <button
            type="button"
            className="drawer-primary blender-send-btn"
            disabled={!canSendToBlender || sending}
            onClick={handleSend}
          >
            <Send size={13} />
            {sending ? t(language, 'blenderSending') : t(language, 'sendToBlender')}
          </button>

          {!canSendToBlender && (
            <p className="tool-empty-hint">{t(language, 'blenderLocalOnlyHint')}</p>
          )}

          {sendResult && (
            <div className="blender-feedback success">
              {t(language, 'blenderSentToast')}: {sendResult.fileName} ({Math.max(1, Math.round((sendResult.bytes || 0) / 1024))} KB)
            </div>
          )}

          {sendError && (
            <div className="blender-feedback error">
              {sendError}
            </div>
          )}

          <div className="code-snippet-box">
            <div className="code-snippet-head">
              <span><Terminal size={11} /> {t(language, 'blenderStartCmdLabel')}</span>
              <button
                type="button"
                className="mini-btn"
                onClick={() => handleCopy('bridge', BRIDGE_START_CMD)}
              >
                {copiedKey === 'bridge' ? <Check size={11} /> : <Copy size={11} />}
                {copiedKey === 'bridge' ? t(language, 'copied') : t(language, 'copy')}
              </button>
            </div>
            <pre className="code-snippet-pre">{BRIDGE_START_CMD}</pre>
            <p className="code-snippet-note">{t(language, 'blenderAddonNote')}</p>
          </div>
        </section>

        <section className="tool-section">
          <div className="tool-section-head">
            <strong>{t(language, 'mcpServerTitle')}</strong>
            <span className="rig-status-badge active">6 Tools · stdio</span>
          </div>
          <p className="tool-empty-hint">{t(language, 'mcpServerHint')}</p>

          <div className="mcp-tab-row" role="tablist">
            {[
              { id: 'claude', label: 'Claude Code' },
              { id: 'cursor', label: 'Cursor' },
              { id: 'codex', label: 'Codex' },
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={mcpClientTab === tab.id}
                className={mcpClientTab === tab.id ? 'active' : ''}
                onClick={() => setMcpClientTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="code-snippet-box">
            <div className="code-snippet-head">
              <span>mcp-server/index.mjs</span>
              <button
                type="button"
                className="mini-btn"
                onClick={() => handleCopy(`mcp-${mcpClientTab}`, MCP_SNIPPETS[mcpClientTab])}
              >
                {copiedKey === `mcp-${mcpClientTab}` ? <Check size={11} /> : <Copy size={11} />}
                {copiedKey === `mcp-${mcpClientTab}` ? t(language, 'copied') : t(language, 'copy')}
              </button>
            </div>
            <pre className="code-snippet-pre">{MCP_SNIPPETS[mcpClientTab]}</pre>
          </div>
        </section>
      </div>
    </aside>
  )
}
