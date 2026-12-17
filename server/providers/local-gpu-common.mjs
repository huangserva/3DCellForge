import { fetch as undiciFetch } from 'undici'
import { LOCAL_GPU_ALLOWED_HOSTS, LOCAL_GPU_BRIDGE_TOKEN, LOCAL_GPU_BRIDGE_URL, LOCAL_GPU_TIMEOUT_MS } from '../config.mjs'

const FORBIDDEN_CLIENT_BRIDGE_KEYS = [
  'bridgeUrl',
  'localGpuUrl',
  'localGpuBridgeUrl',
  'baseUrl',
  'apiBase',
  'endpoint',
  'targetUrl',
  'bridgeToken',
  'token',
  'apiKey',
]

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const METADATA_HOSTS = new Set(['169.254.169.254', 'metadata.google.internal', '100.100.100.200'])

/**
 * Strictly rejects any client-supplied override for local GPU bridge URL or token (SSRF & credential guard).
 */
export function assertNoClientLocalGpuOverride(payload = {}) {
  if (!payload || typeof payload !== 'object') return
  for (const key of FORBIDDEN_CLIENT_BRIDGE_KEYS) {
    if (payload[key] !== undefined && payload[key] !== null && String(payload[key]).trim() !== '') {
      throw Object.assign(
        new Error(`Client-supplied "${key}" override is forbidden. Configure LOCAL_GPU_BRIDGE_URL on the server environment only.`),
        { status: 400 },
      )
    }
  }
}

/**
 * Validates that the server-configured LOCAL_GPU_BRIDGE_URL points only to loopback or
 * explicitly server-allowlisted LAN hosts (LOCAL_GPU_ALLOWED_HOSTS), blocking cloud metadata and arbitrary external URLs.
 */
export function validateLocalGpuBridgeUrl(rawUrl = LOCAL_GPU_BRIDGE_URL, allowedHostsRaw = LOCAL_GPU_ALLOWED_HOSTS) {
  let parsed
  try {
    parsed = new URL(String(rawUrl || '').trim())
  } catch {
    throw Object.assign(new Error('Invalid server LOCAL_GPU_BRIDGE_URL configuration.'), { status: 500 })
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw Object.assign(new Error('LOCAL_GPU_BRIDGE_URL must use http or https protocol.'), { status: 500 })
  }

  const host = parsed.hostname.toLowerCase()
  if (METADATA_HOSTS.has(host)) {
    throw Object.assign(new Error('Cloud metadata addresses are blocked for LOCAL_GPU_BRIDGE_URL.'), { status: 403 })
  }

  const allowlist = new Set(
    String(allowedHostsRaw || '')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  )

  if (!LOOPBACK_HOSTS.has(host) && !allowlist.has(host)) {
    throw Object.assign(
      new Error(`Host "${host}" is not in LOCAL_GPU_ALLOWED_HOSTS (only loopback is permitted by default).`),
      { status: 403 },
    )
  }

  return parsed.origin + parsed.pathname.replace(/\/$/, '')
}

export function sanitizeBridgeDisplayHost(rawUrl = LOCAL_GPU_BRIDGE_URL) {
  try {
    const parsed = new URL(String(rawUrl || '').trim())
    const port = parsed.port ? `:${parsed.port}` : ''
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
      ? `${parsed.hostname}${port}`
      : `lan-gpu-bridge${port}`
  } catch {
    return 'unconfigured'
  }
}

export async function localGpuBridgeRequest(requestPath, { method = 'GET', body, timeoutMs = LOCAL_GPU_TIMEOUT_MS, fetchImpl = undiciFetch } = {}) {
  const baseUrl = validateLocalGpuBridgeUrl(
    process.env.LOCAL_GPU_BRIDGE_URL || LOCAL_GPU_BRIDGE_URL,
    process.env.LOCAL_GPU_ALLOWED_HOSTS ?? LOCAL_GPU_ALLOWED_HOSTS,
  )
  const targetUrl = `${baseUrl}${requestPath.startsWith('/') ? requestPath : `/${requestPath}`}`
  const token = process.env.LOCAL_GPU_BRIDGE_TOKEN ?? LOCAL_GPU_BRIDGE_TOKEN

  const headers = { Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (token) headers.Authorization = `Bearer ${token}`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs))

  let response
  try {
    response = await fetchImpl(targetUrl, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    })
  } catch (error) {
    const isTimeout = error?.name === 'AbortError'
    const err = new Error(
      isTimeout
        ? `Local GPU bridge timed out after ${Math.round(timeoutMs / 1000)}s.`
        : 'Local 4090 GPU bridge is offline. Start gpu-bridge/start_bridge.sh or switch to a cloud provider.',
    )
    err.status = isTimeout ? 504 : 503
    err.code = isTimeout ? 'local_gpu_timeout' : 'local_gpu_offline'
    throw err
  } finally {
    clearTimeout(timer)
  }

  const text = await response.text()
  let data
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    data = { error: text || 'Non-JSON response from local GPU bridge.' }
  }

  if (!response.ok || data.error) {
    const err = new Error(data.detail?.message || data.error || data.message || `Local GPU bridge returned HTTP ${response.status}.`)
    err.status = response.status || 502
    err.code = data.code || data.detail?.code || 'local_gpu_error'
    err.detail = sanitizeBridgeRaw(data)
    throw err
  }

  return data
}

export async function probeLocalGpuHealth({ fetchImpl = undiciFetch, timeoutMs = 2500 } = {}) {
  const rawUrl = process.env.LOCAL_GPU_BRIDGE_URL || LOCAL_GPU_BRIDGE_URL
  const displayHost = sanitizeBridgeDisplayHost(rawUrl)
  const startupHint = 'cd gpu-bridge && ./start_bridge.sh'

  try {
    const data = await localGpuBridgeRequest('/health', { method: 'GET', timeoutMs, fetchImpl })
    return {
      online: true,
      configured: true,
      endpoint: displayHost,
      gpuName: String(data.gpu_name || data.gpuName || 'Local NVIDIA GPU'),
      vramTotalMb: Number(data.vram_total_mb ?? data.vramTotalMb ?? 0) || 0,
      vramFreeMb: Number(data.vram_free_mb ?? data.vramFreeMb ?? 0) || 0,
      vramUsedMb: Number(data.vram_used_mb ?? data.vramUsedMb ?? 0) || 0,
      busy: Boolean(data.busy),
      activeEngine: String(data.active_engine || data.activeEngine || ''),
      engines: {
        trellis2: {
          available: Boolean(data.engines?.trellis2?.available ?? true),
          mode: String(data.engines?.trellis2?.mode || 'ready'),
          minVramMb: Number(data.engines?.trellis2?.min_vram_mb ?? 16384),
        },
        sharp: {
          available: Boolean(data.engines?.sharp?.available ?? true),
          mode: String(data.engines?.sharp?.mode || 'ready'),
          minVramMb: Number(data.engines?.sharp?.min_vram_mb ?? 4096),
        },
      },
      startupHint,
      checkedAt: new Date().toISOString(),
    }
  } catch (error) {
    return {
      online: false,
      configured: Boolean(rawUrl),
      endpoint: displayHost,
      gpuName: '',
      vramTotalMb: 0,
      vramFreeMb: 0,
      vramUsedMb: 0,
      busy: false,
      activeEngine: '',
      engines: {
        trellis2: { available: false, mode: 'offline', minVramMb: 16384 },
        sharp: { available: false, mode: 'offline', minVramMb: 4096 },
      },
      error: error instanceof Error ? error.message : 'Local GPU bridge offline.',
      code: error?.code || 'local_gpu_offline',
      startupHint,
      checkedAt: new Date().toISOString(),
    }
  }
}

export function normalizeBridgeStatus(status) {
  const value = String(status || '').toLowerCase()
  if (['success', 'succeeded', 'completed', 'complete', 'done'].includes(value)) return 'success'
  if (['failed', 'error', 'cancelled', 'canceled'].includes(value)) return 'failed'
  if (['queued', 'pending', 'waiting'].includes(value)) return 'queued'
  return 'running'
}

export function sanitizeBridgeRaw(raw) {
  if (!raw || typeof raw !== 'object') return raw
  return JSON.parse(JSON.stringify(raw, (key, value) => {
    if (/base64|token|secret|key/i.test(key) && typeof value === 'string' && value.length > 32) {
      return '[omitted]'
    }
    return value
  }))
}
