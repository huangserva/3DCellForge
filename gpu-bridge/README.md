# 3DCellForge Local GPU Bridge (`gpu-bridge/`)

Standalone, VRAM-gated FastAPI service for running **$0 local image-to-3D** inference on an RTX 4090 (or any CUDA workstation) without disturbing co-hosted production GPU services:

- **`POST /v1/trellis2/image-to-3d`** — Microsoft TRELLIS.2 O-Voxel full PBR `.glb` generation.
- **`POST /v1/sharp/image-to-3dgs`** — Apple SHARP sub-second `.spz` / `.ply` / `.splat` 3D Gaussian Splatting generation.
- **`GET /health`** — Live GPU model, free/used/total VRAM, lock status (`busy`), and engine readiness.
- **`GET /v1/tasks/{task_id}`** — Task status & output retrieval.

## Safety & Resource Isolation

1. **External Weight Storage Only**: `start_bridge.sh` forces `HF_HOME`, `TORCH_HOME`, and `HUGGINGFACE_HUB_CACHE` under `MODEL_CACHE_DIR` (e.g. an external multi-TB data disk) so large model weights never fill the OS root partition.
2. **Pre-flight VRAM Gate**: Every request probes live free VRAM via `nvidia-smi` before allocating tensors. If free VRAM is below `TRELLIS2_MIN_VRAM_MB` (default `16384` MiB) or `SHARP_MIN_VRAM_MB` (default `4096` MiB), the bridge returns HTTP `503` (`insufficient_vram`) cleanly.
3. **Serial GPU Lock (`--workers 1`)**: A single process with an exclusive lock prevents concurrent inference jobs from colliding or triggering OOM.
4. **SSRF-Safe Server-Only Wiring**: Configure `LOCAL_GPU_BRIDGE_URL` (and optional `LOCAL_GPU_BRIDGE_TOKEN` + `LOCAL_GPU_ALLOWED_HOSTS`) in 3DCellForge's backend `.env.local`. Client requests can never override the bridge URL.

## Quickstart

```bash
cd gpu-bridge
cp .env.example .env
# Edit MODEL_CACHE_DIR to your high-capacity storage mount and configure TRELLIS2_CMD / SHARP_CMD
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
chmod +x start_bridge.sh
./start_bridge.sh
```

## Offline Contract Tests (No GPU / No Paid API Required)

```bash
python3 -m unittest discover -s gpu-bridge -p "test_*.py" -v
```
