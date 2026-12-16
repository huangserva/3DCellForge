import {
  DEFAULT_SETTINGS,
  ENVIRONMENT_PRESET_IDS,
  FAL_MODEL_IDS,
  GENERATION_MODE_IDS,
  GENERATION_PROVIDER_IDS,
  LANGUAGE_IDS,
  LEGACY_FAL_MODEL_MAP,
  RENDERER_BACKEND_IDS,
  SCREENSHOT_SCALE_OPTIONS,
  SETTINGS_STORAGE_VERSION,
  TRIPO_MODEL_IDS,
} from '../config/appConfig.js'

export function normalizeSettings(value) {
  const stored = value && typeof value === 'object' ? value : {}
  const next = { ...DEFAULT_SETTINGS, ...stored }
  const storedMode = stored.generationMode || stored.generationProvider
  const mappedFalModel = LEGACY_FAL_MODEL_MAP[stored.falModelId] || stored.falModelId

  if (stored.settingsVersion !== SETTINGS_STORAGE_VERSION) {
    next.generationProvider = GENERATION_PROVIDER_IDS.has(stored.generationProvider) ? stored.generationProvider : DEFAULT_SETTINGS.generationProvider
    next.generationMode = GENERATION_MODE_IDS.has(storedMode) ? storedMode : DEFAULT_SETTINGS.generationMode
    next.falModelId = FAL_MODEL_IDS.has(mappedFalModel) ? mappedFalModel : DEFAULT_SETTINGS.falModelId
    next.tripoModelVersion = TRIPO_MODEL_IDS.has(stored.tripoModelVersion) ? stored.tripoModelVersion : DEFAULT_SETTINGS.tripoModelVersion
    next.environmentPreset = ENVIRONMENT_PRESET_IDS.has(stored.environmentPreset) ? stored.environmentPreset : DEFAULT_SETTINGS.environmentPreset
    next.postFxEnabled = typeof stored.postFxEnabled === 'boolean' ? stored.postFxEnabled : DEFAULT_SETTINGS.postFxEnabled
    next.rendererBackend = RENDERER_BACKEND_IDS.has(stored.rendererBackend) ? stored.rendererBackend : DEFAULT_SETTINGS.rendererBackend
    next.screenshotScale = normalizeScreenshotScale(stored.screenshotScale)
    next.language = LANGUAGE_IDS.has(stored.language) ? stored.language : DEFAULT_SETTINGS.language
  }

  if (!GENERATION_PROVIDER_IDS.has(next.generationProvider)) {
    next.generationProvider = DEFAULT_SETTINGS.generationProvider
  }

  if (!GENERATION_MODE_IDS.has(next.generationMode)) {
    next.generationMode = DEFAULT_SETTINGS.generationMode
  }

  const normalizedFal = LEGACY_FAL_MODEL_MAP[next.falModelId] || next.falModelId
  next.falModelId = FAL_MODEL_IDS.has(normalizedFal) ? normalizedFal : DEFAULT_SETTINGS.falModelId

  if (!TRIPO_MODEL_IDS.has(next.tripoModelVersion)) {
    next.tripoModelVersion = DEFAULT_SETTINGS.tripoModelVersion
  }

  if (!ENVIRONMENT_PRESET_IDS.has(next.environmentPreset)) {
    next.environmentPreset = DEFAULT_SETTINGS.environmentPreset
  }

  if (typeof next.postFxEnabled !== 'boolean') {
    next.postFxEnabled = DEFAULT_SETTINGS.postFxEnabled
  }

  if (!RENDERER_BACKEND_IDS.has(next.rendererBackend)) {
    next.rendererBackend = DEFAULT_SETTINGS.rendererBackend
  }

  next.screenshotScale = normalizeScreenshotScale(next.screenshotScale)
  if (!LANGUAGE_IDS.has(next.language)) {
    next.language = DEFAULT_SETTINGS.language
  }

  next.settingsVersion = SETTINGS_STORAGE_VERSION
  return next
}

function normalizeScreenshotScale(value) {
  const scale = Number(value)
  return SCREENSHOT_SCALE_OPTIONS.some((option) => option.id === scale) ? scale : DEFAULT_SETTINGS.screenshotScale
}
