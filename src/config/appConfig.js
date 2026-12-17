export const SETTINGS_STORAGE_KEY = 'studio-3d-settings'
export const LEGACY_SETTINGS_STORAGE_KEY = 'bio-demo-settings'
export const GALLERY_STORAGE_KEY = 'bio-demo-gallery'
export const GENERATION_HISTORY_STORAGE_KEY = 'bio-demo-generation-history'
export const NOTES_STORAGE_KEY = 'bio-demo-notes'
export const PROJECT_FALLBACK_STORAGE_KEY = 'bio-demo-projects'
const VITE_ENV = import.meta.env || {}
export const SETTINGS_STORAGE_VERSION = 6
export const UI_STATE_STORAGE_KEY = 'bio-demo-ui-state'
export const UI_STATE_STORAGE_VERSION = 1
export const MAX_CUSTOM_MODELS = 200

export const FAL_MODEL_OPTIONS = [
  { id: 'fal-ai/trellis-2', label: 'TRELLIS.2 (O-Voxel PBR · ~$0.30)', description: 'Microsoft 4B O-Voxel model for sharp geometry, thin walls, glass, and full PBR.' },
  { id: 'fal-ai/hunyuan-3d/v3.1/pro/image-to-3d', label: 'Hunyuan3D v3.1 Pro (~$0.25–0.45)', description: 'Tencent flagship DiT geometry and multi-view PBR texture pipeline.' },
  { id: 'fal-ai/hyper3d/rodin/v2.5', label: 'Hyper3D Rodin v2.5 (~$0.40)', description: 'Production-ready Rodin Gen-2.5 via Fal with multi-view support.' },
  { id: 'tripo3d/h3.5/image-to-3d', label: 'Tripo H3.5 Flagship (~$0.35)', description: 'Tripo flagship high-detail PBR generation through Fal.' },
  { id: 'tripo3d/p2/image-to-3d', label: 'Tripo P2 Native Quad (~$1.00+)', description: 'Tripo P2 native quad-topology output for studio/game pipelines.' },
  { id: 'fal-ai/sam-3/3d-objects', label: 'SAM 3D Objects (~$0.25)', description: 'In-the-wild object isolation and 3D reconstruction from cluttered photos.' },
]

export const LEGACY_FAL_MODEL_MAP = {
  'fal-ai/trellis': 'fal-ai/trellis-2',
  'fal-ai/hunyuan3d/v2': 'fal-ai/hunyuan-3d/v3.1/pro/image-to-3d',
  'fal-ai/hyper3d/rodin': 'fal-ai/hyper3d/rodin/v2.5',
  'tripo3d/tripo/v2.5/image-to-3d': 'tripo3d/h3.5/image-to-3d',
  'fal-ai/triposr': 'fal-ai/trellis-2',
}

export const FAL_MODEL_IDS = new Set(FAL_MODEL_OPTIONS.map((option) => option.id))
export const DEFAULT_FAL_MODEL = FAL_MODEL_OPTIONS[0].id

export const TRIPO_MODEL_OPTIONS = [
  { id: 'v3.5-20261108', label: 'Tripo H3.5 (Flagship)' },
  { id: 'P2-20260801', label: 'Tripo P2 (Native Quad)' },
  { id: 'v3.1-20260211', label: 'Tripo H3.1 (High Detail)' },
]
export const TRIPO_MODEL_IDS = new Set(TRIPO_MODEL_OPTIONS.map((option) => option.id))

export const ENVIRONMENT_PRESET_OPTIONS = [
  { id: 'studio', label: 'Studio Softbox', zhLabel: '影棚柔光' },
  { id: 'gallery', label: 'Museum Gallery', zhLabel: '博物馆展厅' },
  { id: 'outdoor', label: 'Outdoor Daylight', zhLabel: '户外天光' },
]
export const ENVIRONMENT_PRESET_IDS = new Set(ENVIRONMENT_PRESET_OPTIONS.map((option) => option.id))

export const RENDERER_BACKEND_OPTIONS = [
  { id: 'webgl2', label: 'WebGL2' },
  { id: 'webgpu', label: 'WebGPU (Beta)' },
]
export const RENDERER_BACKEND_IDS = new Set(RENDERER_BACKEND_OPTIONS.map((option) => option.id))

export const DEFAULT_SETTINGS = {
  quality: 'balanced',
  compactUi: false,
  generationProvider: 'rodin',
  generationMode: 'rodin',
  falModelId: DEFAULT_FAL_MODEL,
  tripoModelVersion: 'v3.5-20261108',
  environmentPreset: 'studio',
  postFxEnabled: true,
  rendererBackend: 'webgl2',
  screenshotScale: 2,
  language: 'en',
  settingsVersion: SETTINGS_STORAGE_VERSION,
}

export const SCREENSHOT_SCALE_OPTIONS = [
  { id: 1, label: '1x' },
  { id: 2, label: '2x' },
  { id: 3, label: '3x' },
]

export const LANGUAGE_OPTIONS = [
  { id: 'en', label: 'English' },
  { id: 'zh', label: '中文' },
]
export const LANGUAGE_IDS = new Set(LANGUAGE_OPTIONS.map((option) => option.id))

export const CUSTOM_CELL_STORAGE_KEY = 'bio-demo-custom-cells'
export const MAX_PERSISTED_IMAGE_EDGE = 1280
export const COMPACT_PERSISTED_IMAGE_EDGE = 900
export const MAX_PERSISTED_IMAGE_CHARS = 3_200_000
export const MODEL_API_BASE = VITE_ENV.VITE_MODEL_API_BASE || VITE_ENV.VITE_TRIPO_API_BASE || 'http://127.0.0.1:8787'
export const GENERATION_POLL_INTERVAL_MS = 3500
export const GENERATION_TIMEOUT_MS = 8 * 60 * 1000
export const GENERATION_PROVIDER_OPTIONS = [
  { id: 'rodin', label: 'Hyper3D', description: 'Hyper3D Rodin Gen-2.5 cloud generation.' },
  { id: 'auto', label: 'Auto', description: 'Hyper3D first, then Tripo, Fal, Hunyuan, and JS Depth backup.' },
  { id: 'tripo', label: 'Tripo', description: 'Tripo H3.5 / P2 cloud generation.' },
  { id: 'fal', label: 'Fal', description: 'Fal.ai serverless queue with 2026 flagship 3D models.' },
  { id: 'meshy', label: 'Meshy', description: 'Meshy cloud image-to-3D generation.' },
  { id: 'local-trellis2', label: '4090 · TRELLIS.2 ($0)', description: 'Local 4090 free O-Voxel PBR GLB generation via gpu-bridge.' },
  { id: 'local-sharp', label: '4090 · SHARP (3DGS)', description: 'Local 4090 sub-second Apple SHARP true 3DGS (.spz/.ply/.splat) via gpu-bridge.' },
  { id: 'hunyuan', label: 'Hunyuan', description: 'Local Hunyuan3D / GPU bridge server.' },
]
export const GENERATION_PROVIDER_IDS = new Set(GENERATION_PROVIDER_OPTIONS.map((provider) => provider.id))
export const GENERATION_MODE_OPTIONS = [
  { id: 'local-trellis2', label: '4090 · TRELLIS.2 ($0)', zhLabel: '本地 4090 · TRELLIS.2 ($0)', description: 'Local 4090 free TRELLIS.2 O-Voxel full PBR GLB generation.' },
  { id: 'local-sharp', label: '4090 · SHARP (3DGS)', zhLabel: '本地 4090 · SHARP (3DGS)', description: 'Local 4090 sub-second Apple SHARP 3D Gaussian Splatting generation.' },
  { id: 'rodin', label: 'Hyper3D', description: 'Hyper3D Rodin Gen-2.5 GLB generation.' },
  { id: 'tripo', label: 'Tripo', description: 'Tripo H3.5 / P2 cloud GLB generation.' },
  { id: 'fal', label: 'Fal', description: 'Fal.ai queue with TRELLIS.2, Hunyuan3D v3.1, Rodin v2.5, Tripo H3.5/P2, SAM 3D.' },
  { id: 'meshy', label: 'Meshy', description: 'Meshy cloud GLB generation with PBR textures.' },
  { id: 'hunyuan', label: 'Hunyuan', description: 'Local Hunyuan3D / GPU bridge GLB generation.' },
  { id: 'cinematic', label: 'JS Depth', description: 'Browser-side image relief with layered PNG fallback.' },
  { id: 'auto', label: 'Auto', description: 'Hyper3D, Tripo, Fal, Hunyuan, then JS Depth fallback.' },
  { id: 'local', label: 'Local GLB / 3DGS', zhLabel: '本地 GLB / 3DGS', description: 'Import an existing GLB, GLTF, or 3DGS (.splat/.spz/.ply) file.' },
]
export const GENERATION_MODE_IDS = new Set(GENERATION_MODE_OPTIONS.map((mode) => mode.id))
