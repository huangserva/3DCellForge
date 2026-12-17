#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if [ -f ".env" ]; then
  set -a
  # shellcheck disable=SC1091
  source ".env"
  set +a
fi

export MODEL_CACHE_DIR="${MODEL_CACHE_DIR:-/mnt/large-storage/3dcellforge-models}"
export HF_HOME="${HF_HOME:-${MODEL_CACHE_DIR}/hf}"
export TORCH_HOME="${TORCH_HOME:-${MODEL_CACHE_DIR}/torch}"
export HUGGINGFACE_HUB_CACHE="${HUGGINGFACE_HUB_CACHE:-${HF_HOME}/hub}"

BRIDGE_HOST="${BRIDGE_HOST:-127.0.0.1}"
BRIDGE_PORT="${BRIDGE_PORT:-8090}"

echo "[3DCellForge gpu-bridge] Starting on http://${BRIDGE_HOST}:${BRIDGE_PORT}"
echo "[3DCellForge gpu-bridge] Model cache root: ${MODEL_CACHE_DIR} (HF_HOME=${HF_HOME})"
echo "[3DCellForge gpu-bridge] VRAM gates: TRELLIS.2 >= ${TRELLIS2_MIN_VRAM_MB:-16384} MiB, SHARP >= ${SHARP_MIN_VRAM_MB:-4096} MiB"

exec uvicorn app:app --host "$BRIDGE_HOST" --port "$BRIDGE_PORT" --workers 1
