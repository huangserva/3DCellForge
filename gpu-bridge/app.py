"""
3DCellForge Local GPU Bridge (FastAPI)
Provides a safe, VRAM-gated, serially locked local inference bridge for:
  - TRELLIS.2 ($0 full PBR GLB generation)
  - Apple SHARP (<1s image-to-3DGS .spz/.ply/.splat generation)
"""

from __future__ import annotations

from typing import Optional

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

from bridge_core import BridgeConfig, BridgeHttpError, LocalGpuBridgeService

config = BridgeConfig.from_env()
service = LocalGpuBridgeService(config=config)

app = FastAPI(
    title="3DCellForge Local GPU Bridge",
    version="1.0.0",
    description="VRAM-gated, serially locked local inference bridge for TRELLIS.2 (GLB) and Apple SHARP (3DGS).",
)


class Trellis2Request(BaseModel):
    image_base64: str = Field(..., description="Base64-encoded PNG, JPEG, or WebP input image.")
    mime_type: Optional[str] = "image/png"
    prompt: str = ""
    resolution: str = "1024"
    texture_size: int = 2048
    decimate_target: int = 120000
    pbr: bool = True
    seed: int = 42


class SharpRequest(BaseModel):
    image_base64: str = Field(..., description="Base64-encoded PNG, JPEG, or WebP input image.")
    mime_type: Optional[str] = "image/png"
    output_format: str = "spz"
    focal_length_px: Optional[float] = None


@app.get("/health")
def health():
    return service.get_health()


@app.post("/v1/trellis2/image-to-3d")
def trellis2_image_to_3d(req: Trellis2Request, authorization: Optional[str] = Header(default=None)):
    try:
        return service.run_trellis2(req.model_dump(), auth_header=authorization)
    except BridgeHttpError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.to_dict()) from exc


@app.post("/v1/sharp/image-to-3dgs")
def sharp_image_to_3dgs(req: SharpRequest, authorization: Optional[str] = Header(default=None)):
    try:
        return service.run_sharp(req.model_dump(), auth_header=authorization)
    except BridgeHttpError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.to_dict()) from exc


@app.get("/v1/tasks/{task_id}")
def get_task(task_id: str, authorization: Optional[str] = Header(default=None)):
    try:
        return service.get_task(task_id, auth_header=authorization)
    except BridgeHttpError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.to_dict()) from exc
