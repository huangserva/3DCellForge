const FORBIDDEN_AUTORIG_OVERRIDE_KEYS = ['apiBase', 'baseUrl', 'autorigUrl', 'endpoint', 'apiKey', 'token']

export function assertNoClientAutoRigOverride(payload = {}) {
  if (!payload || typeof payload !== 'object') return
  for (const key of FORBIDDEN_AUTORIG_OVERRIDE_KEYS) {
    if (payload[key] !== undefined && payload[key] !== null && String(payload[key]).trim() !== '') {
      throw Object.assign(
        new Error(`Client-supplied "${key}" override is forbidden. Configure AUTORIG_API_BASE on the server only.`),
        { status: 400 },
      )
    }
  }
}

export function getAutoRigProviderHealth() {
  const apiBase = String(process.env.AUTORIG_API_BASE || '').trim()
  const apiKey = String(process.env.AUTORIG_API_KEY || '').trim()
  return {
    configured: Boolean(apiBase && apiKey),
    mode: apiBase && apiKey ? 'cloud-api' : 'procedural-local',
    fallbackAvailable: true,
  }
}

export async function requestCloudAutoRig(payload = {}) {
  assertNoClientAutoRigOverride(payload)
  const health = getAutoRigProviderHealth()
  if (!health.configured) {
    return {
      configured: false,
      mode: 'procedural-local',
      status: 'fallback',
      message: 'External AUTORIG_API_BASE/AUTORIG_API_KEY not configured; using built-in browser 9-bone procedural Auto-Rig.',
    }
  }

  return {
    configured: true,
    mode: 'cloud-api',
    status: 'ready',
    message: 'External cloud Auto-Rig provider is configured.',
  }
}
