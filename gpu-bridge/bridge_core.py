"""
Core runtime & contract engine for the 3DCellForge Local GPU Bridge.
Implemented with Python standard library only so all unit/contract tests can run offline
without GPU drivers or third-party packages, while FastAPI (`app.py`) wraps this core in production.
"""

from __future__ import annotations

import base64
import hmac
import json
import os
import shlex
import shutil
import struct
import subprocess
import tempfile
import threading
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, Optional


class BridgeHttpError(Exception):
    """Structured error mapped to HTTP status codes by FastAPI."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message

    def to_dict(self) -> Dict[str, Any]:
        return {"code": self.code, "message": self.message}


@dataclass(frozen=True)
class BridgeConfig:
    host: str = "127.0.0.1"
    port: int = 8090
    model_cache_dir: str = "/mnt/large-storage/3dcellforge-models"
    task_cache_dir: str = ""
    auth_token: str = ""
    engine_mode: str = "auto"  # "auto" | "mock" | "subprocess"
    trellis2_min_vram_mb: int = 16384
    sharp_min_vram_mb: int = 4096
    max_image_bytes: int = 20 * 1024 * 1024
    max_cached_tasks: int = 8
    task_ttl_sec: int = 600
    trellis2_cmd: str = ""
    sharp_cmd: str = ""

    @classmethod
    def from_env(cls) -> "BridgeConfig":
        return cls(
            host=os.getenv("BRIDGE_HOST", "127.0.0.1"),
            port=int(os.getenv("BRIDGE_PORT", "8090")),
            model_cache_dir=os.getenv("MODEL_CACHE_DIR", "/mnt/large-storage/3dcellforge-models"),
            task_cache_dir=os.getenv("BRIDGE_TASK_CACHE_DIR", "").strip(),
            auth_token=os.getenv("BRIDGE_AUTH_TOKEN", ""),
            engine_mode=os.getenv("BRIDGE_ENGINE_MODE", "auto").strip().lower() or "auto",
            trellis2_min_vram_mb=int(os.getenv("TRELLIS2_MIN_VRAM_MB", "16384")),
            sharp_min_vram_mb=int(os.getenv("SHARP_MIN_VRAM_MB", "4096")),
            max_cached_tasks=max(1, int(os.getenv("BRIDGE_MAX_CACHED_TASKS", "8"))),
            task_ttl_sec=max(10, int(os.getenv("BRIDGE_TASK_TTL_SEC", "600"))),
            trellis2_cmd=os.getenv("TRELLIS2_CMD", "").strip(),
            sharp_cmd=os.getenv("SHARP_CMD", "").strip(),
        )


def parse_nvidia_smi_csv(stdout: str) -> Optional[Dict[str, Any]]:
    """Parses `nvidia-smi --query-gpu=name,memory.total,memory.used,memory.free --format=csv,noheader,nounits`."""
    for line in (stdout or "").splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) >= 4:
            try:
                return {
                    "gpu_name": parts[0],
                    "vram_total_mb": int(float(parts[1])),
                    "vram_used_mb": int(float(parts[2])),
                    "vram_free_mb": int(float(parts[3])),
                }
            except ValueError:
                continue
    return None


def probe_gpu_stats(command_runner: Optional[Callable[..., Any]] = None) -> Dict[str, Any]:
    runner = command_runner or subprocess.run
    try:
        proc = runner(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.total,memory.used,memory.free",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
        if proc.returncode == 0:
            parsed = parse_nvidia_smi_csv(proc.stdout)
            if parsed:
                return parsed
    except Exception:
        pass

    return {
        "gpu_name": "Unavailable (Mock / CPU Mode)",
        "vram_total_mb": 0,
        "vram_used_mb": 0,
        "vram_free_mb": 0,
    }


def decode_and_validate_image(image_base64: str, max_bytes: int = 20 * 1024 * 1024) -> bytes:
    if not image_base64 or not isinstance(image_base64, str):
        raise BridgeHttpError(400, "invalid_image", "image_base64 is required.")

    raw = image_base64.split(",", 1)[1] if image_base64.startswith("data:") and "," in image_base64 else image_base64
    stripped = raw.strip()
    # Pre-check encoded Base64 string length BEFORE decoding to avoid memory spikes (L2)
    max_b64_chars = int(max_bytes * 1.4) + 64
    if len(stripped) > max_b64_chars:
        raise BridgeHttpError(413, "image_too_large", f"Encoded image exceeds {max_bytes} byte limit.")

    try:
        decoded = base64.b64decode(stripped, validate=True)
    except Exception as exc:
        raise BridgeHttpError(400, "invalid_base64", f"image_base64 could not be decoded: {exc}") from exc

    if len(decoded) < 16:
        raise BridgeHttpError(400, "image_too_small", "Decoded image payload is too small.")
    if len(decoded) > max_bytes:
        raise BridgeHttpError(413, "image_too_large", f"Decoded image exceeds {max_bytes} byte limit.")

    # Validate PNG, JPEG, or WebP magic signature
    is_png = decoded.startswith(b"\x89PNG\r\n\x1a\n")
    is_jpg = decoded.startswith(b"\xff\xd8\xff")
    is_webp = decoded[:4] == b"RIFF" and decoded[8:12] == b"WEBP"
    if not (is_png or is_jpg or is_webp):
        raise BridgeHttpError(400, "unsupported_image_format", "Only PNG, JPEG, or WebP images are supported.")

    return decoded


def build_minimal_valid_glb() -> bytes:
    """Builds a minimal valid glTF 2.0 binary (.glb) buffer for offline mock verification."""
    json_bytes = json.dumps({"asset": {"version": "2.0", "generator": "3DCellForge-gpu-bridge-mock"}}).encode("utf-8")
    pad = (4 - (len(json_bytes) % 4)) % 4
    json_chunk = json_bytes + (b" " * pad)
    total_len = 12 + 8 + len(json_chunk)
    header = struct.pack("<4sII", b"glTF", 2, total_len)
    chunk_header = struct.pack("<II", len(json_chunk), 0x4E4F534A)  # JSON
    return header + chunk_header + json_chunk


def build_minimal_valid_splat(num_splats: int = 64) -> bytes:
    """Builds a minimal valid 32-byte-per-record .splat binary buffer for offline mock verification."""
    out = bytearray(num_splats * 32)
    for i in range(num_splats):
        off = i * 32
        angle = (i / max(1, num_splats)) * 6.2831853
        x = 0.5 * (1.0 if i % 2 == 0 else -1.0) * (0.3 + (i % 7) * 0.1)
        y = ((i / max(1, num_splats)) - 0.5) * 1.2
        z = 0.4 * ((i % 5) - 2) * 0.25 + (0.05 * angle)
        struct.pack_into("<fff", out, off, x, y, z)
        struct.pack_into("<fff", out, off + 12, 0.05, 0.05, 0.05)
        out[off + 24 : off + 28] = bytes([80, 190, 235, 240])
        out[off + 28 : off + 32] = bytes([255, 128, 128, 128])
    return bytes(out)


def build_minimal_valid_ply() -> bytes:
    header = (
        "ply\n"
        "format ascii 1.0\n"
        "element vertex 4\n"
        "property float x\n"
        "property float y\n"
        "property float z\n"
        "end_header\n"
        "0 0 0\n"
        "1 0 0\n"
        "0 1 0\n"
        "0 0 1\n"
    )
    return header.encode("ascii")


def build_subprocess_argv(cmd_template: str, input_path: str, output_path: str) -> list[str]:
    """Splits a command template safely with shlex.split and substitutes {input}/{output} without shell=True (L2)."""
    tokens = shlex.split(cmd_template)
    if not tokens:
        raise BridgeHttpError(500, "invalid_engine_cmd", "Inference command template is empty.")
    return [tok.replace("{input}", input_path).replace("{output}", output_path) for tok in tokens]


class LocalGpuBridgeService:
    """Thread-safe serial GPU job coordinator with pre-flight VRAM protection and bounded disk-backed task cache."""

    def __init__(
        self,
        config: Optional[BridgeConfig] = None,
        gpu_probe: Optional[Callable[[], Dict[str, Any]]] = None,
        clock: Optional[Callable[[], float]] = None,
    ) -> None:
        self.config = config or BridgeConfig.from_env()
        self._gpu_probe = gpu_probe or probe_gpu_stats
        self._clock = clock or time.monotonic
        self._gpu_lock = threading.Lock()
        self._tasks_lock = threading.Lock()
        self._active_engine: str = ""
        # Bounded OrderedDict holding ONLY lightweight metadata + disk artifact path (zero large Base64 payloads in RAM)
        self._tasks: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()
        self._owns_task_dir = False
        self._task_cache_dir = self._resolve_task_cache_dir()

    def _resolve_task_cache_dir(self) -> Path:
        if self.config.task_cache_dir:
            target = Path(self.config.task_cache_dir)
            target.mkdir(parents=True, exist_ok=True)
            return target
        # Prefer model_cache_dir/.task-cache if its parent exists and is writable; otherwise isolated temp dir
        candidate_parent = Path(self.config.model_cache_dir)
        if candidate_parent.exists() and os.access(candidate_parent, os.W_OK):
            target = candidate_parent / ".task-cache"
            target.mkdir(parents=True, exist_ok=True)
            return target
        self._owns_task_dir = True
        return Path(tempfile.mkdtemp(prefix="3dcellforge_tasks_"))

    def cleanup(self) -> None:
        """Removes all cached task artifacts from disk and releases the temporary task directory if owned."""
        with self._tasks_lock:
            for meta in self._tasks.values():
                self._unlink_artifact(meta.get("artifact_path"))
            self._tasks.clear()
        if self._owns_task_dir and self._task_cache_dir.exists():
            shutil.rmtree(self._task_cache_dir, ignore_errors=True)

    @staticmethod
    def _unlink_artifact(artifact_path: Optional[str]) -> None:
        if not artifact_path:
            return
        try:
            Path(artifact_path).unlink(missing_ok=True)
        except OSError:
            pass

    def _prune_expired_locked(self, now: float) -> None:
        ttl = max(1, int(self.config.task_ttl_sec))
        expired_ids = [
            tid for tid, meta in self._tasks.items()
            if (now - float(meta.get("created_at", 0.0))) > ttl
        ]
        for tid in expired_ids:
            meta = self._tasks.pop(tid, None)
            if meta:
                self._unlink_artifact(meta.get("artifact_path"))

    def _store_task_artifact(
        self,
        *,
        task_id: str,
        engine: str,
        output_format: str,
        artifact_bytes: bytes,
        payload_field: str,
        elapsed_ms: int,
        splat_count: Optional[int] = None,
    ) -> Dict[str, Any]:
        now = self._clock()
        self._task_cache_dir.mkdir(parents=True, exist_ok=True)
        artifact_path = self._task_cache_dir / f"{task_id}.{output_format}"
        artifact_path.write_bytes(artifact_bytes)

        meta: Dict[str, Any] = {
            "task_id": task_id,
            "engine": engine,
            "status": "success",
            "progress": 100,
            "output_format": output_format,
            "file_bytes": len(artifact_bytes),
            "elapsed_ms": elapsed_ms,
            "payload_field": payload_field,
            "artifact_path": str(artifact_path),
            "created_at": now,
        }
        if splat_count is not None:
            meta["splat_count"] = splat_count

        max_items = max(1, int(self.config.max_cached_tasks))
        with self._tasks_lock:
            self._prune_expired_locked(now)
            while len(self._tasks) >= max_items:
                _, evicted = self._tasks.popitem(last=False)
                self._unlink_artifact(evicted.get("artifact_path"))
            self._tasks[task_id] = meta

        response: Dict[str, Any] = {
            "task_id": task_id,
            "engine": engine,
            "status": "success",
            "progress": 100,
            "output_format": output_format,
            "file_bytes": len(artifact_bytes),
            "elapsed_ms": elapsed_ms,
            payload_field: base64.b64encode(artifact_bytes).decode("ascii"),
        }
        if splat_count is not None:
            response["splat_count"] = splat_count
        return response

    def verify_auth(self, authorization_header: Optional[str]) -> None:
        if not self.config.auth_token:
            return
        expected = f"Bearer {self.config.auth_token}"
        provided = (authorization_header or "").strip()
        if not hmac.compare_digest(provided, expected):
            raise BridgeHttpError(401, "unauthorized", "Invalid or missing bridge bearer token.")

    def get_health(self) -> Dict[str, Any]:
        stats = self._gpu_probe()
        busy = self._gpu_lock.locked()
        is_mock = self.config.engine_mode == "mock"
        trellis_ready = is_mock or bool(self.config.trellis2_cmd) or stats["vram_total_mb"] >= self.config.trellis2_min_vram_mb
        sharp_ready = is_mock or bool(self.config.sharp_cmd) or stats["vram_total_mb"] >= self.config.sharp_min_vram_mb
        with self._tasks_lock:
            self._prune_expired_locked(self._clock())
            cached_task_count = len(self._tasks)
        return {
            "online": True,
            "gpu_name": stats["gpu_name"],
            "vram_total_mb": stats["vram_total_mb"],
            "vram_used_mb": stats["vram_used_mb"],
            "vram_free_mb": stats["vram_free_mb"],
            "busy": busy,
            "active_engine": self._active_engine if busy else "",
            "model_cache_dir": self.config.model_cache_dir,
            "cached_tasks": cached_task_count,
            "max_cached_tasks": self.config.max_cached_tasks,
            "engines": {
                "trellis2": {
                    "available": trellis_ready,
                    "mode": "mock" if is_mock else ("subprocess" if self.config.trellis2_cmd else "ready"),
                    "min_vram_mb": self.config.trellis2_min_vram_mb,
                },
                "sharp": {
                    "available": sharp_ready,
                    "mode": "mock" if is_mock else ("subprocess" if self.config.sharp_cmd else "ready"),
                    "min_vram_mb": self.config.sharp_min_vram_mb,
                },
            },
        }

    def _assert_vram_budget(self, min_vram_mb: int, engine_name: str) -> Dict[str, Any]:
        stats = self._gpu_probe()
        if self.config.engine_mode == "mock":
            return stats
        free_mb = int(stats.get("vram_free_mb", 0) or 0)
        if free_mb < min_vram_mb:
            raise BridgeHttpError(
                503,
                "insufficient_vram",
                f"{engine_name} requires at least {min_vram_mb} MiB free VRAM, but only {free_mb} MiB is currently available.",
            )
        return stats

    def _acquire_gpu_or_fail(self, engine_name: str) -> None:
        acquired = self._gpu_lock.acquire(blocking=False)
        if not acquired:
            raise BridgeHttpError(
                503,
                "gpu_busy",
                f"Local GPU is currently busy running '{self._active_engine or 'another task'}'. Retry shortly.",
            )
        self._active_engine = engine_name

    def _release_gpu(self) -> None:
        self._active_engine = ""
        if self._gpu_lock.locked():
            self._gpu_lock.release()

    def _run_subprocess_engine(self, cmd_template: str, image_bytes: bytes, output_ext: str) -> bytes:
        with tempfile.TemporaryDirectory(prefix="3dcellforge_job_") as tmpdir:
            in_path = Path(tmpdir) / "input.img"
            out_path = Path(tmpdir) / f"output.{output_ext}"
            in_path.write_bytes(image_bytes)
            env = {
                **os.environ,
                "MODEL_CACHE_DIR": self.config.model_cache_dir,
                "HF_HOME": str(Path(self.config.model_cache_dir) / "hf"),
                "TORCH_HOME": str(Path(self.config.model_cache_dir) / "torch"),
                "INPUT_IMAGE_PATH": str(in_path),
                "OUTPUT_MODEL_PATH": str(out_path),
            }
            argv = build_subprocess_argv(cmd_template, str(in_path), str(out_path))
            proc = subprocess.run(argv, shell=False, env=env, capture_output=True, text=True, timeout=240, check=False)
            if proc.returncode != 0 or not out_path.exists():
                raise BridgeHttpError(
                    502,
                    "engine_subprocess_failed",
                    f"Inference subprocess exited with {proc.returncode}: {(proc.stderr or proc.stdout or '')[:240]}",
                )
            return out_path.read_bytes()

    def run_trellis2(self, payload: Dict[str, Any], auth_header: Optional[str] = None) -> Dict[str, Any]:
        self.verify_auth(auth_header)
        image_bytes = decode_and_validate_image(payload.get("image_base64", ""), self.config.max_image_bytes)
        self._assert_vram_budget(self.config.trellis2_min_vram_mb, "TRELLIS.2")
        self._acquire_gpu_or_fail("trellis2")

        task_id = f"trellis2-{uuid.uuid4().hex[:12]}"
        started = time.monotonic()
        try:
            if self.config.engine_mode == "mock":
                glb_bytes = build_minimal_valid_glb()
            elif self.config.trellis2_cmd:
                glb_bytes = self._run_subprocess_engine(self.config.trellis2_cmd, image_bytes, "glb")
            else:
                raise BridgeHttpError(
                    501,
                    "trellis2_not_configured",
                    "Set TRELLIS2_CMD (or BRIDGE_ENGINE_MODE=mock for dry runs) to connect your local TRELLIS.2 weights.",
                )

            elapsed_ms = int((time.monotonic() - started) * 1000)
            return self._store_task_artifact(
                task_id=task_id,
                engine="trellis2",
                output_format="glb",
                artifact_bytes=glb_bytes,
                payload_field="glb_base64",
                elapsed_ms=elapsed_ms,
            )
        finally:
            self._release_gpu()

    def run_sharp(self, payload: Dict[str, Any], auth_header: Optional[str] = None) -> Dict[str, Any]:
        self.verify_auth(auth_header)
        image_bytes = decode_and_validate_image(payload.get("image_base64", ""), self.config.max_image_bytes)
        requested_fmt = str(payload.get("output_format") or "splat").strip().lower()
        output_fmt = requested_fmt if requested_fmt in {"spz", "ply", "splat"} else "splat"

        self._assert_vram_budget(self.config.sharp_min_vram_mb, "Apple SHARP")
        self._acquire_gpu_or_fail("sharp")

        task_id = f"sharp-{uuid.uuid4().hex[:12]}"
        started = time.monotonic()
        try:
            if self.config.engine_mode == "mock":
                if output_fmt == "ply":
                    splat_bytes = build_minimal_valid_ply()
                    splat_count = 4
                else:
                    output_fmt = "splat"
                    splat_bytes = build_minimal_valid_splat(64)
                    splat_count = 64
            elif self.config.sharp_cmd:
                splat_bytes = self._run_subprocess_engine(self.config.sharp_cmd, image_bytes, output_fmt)
                splat_count = len(splat_bytes) // 32 if output_fmt == "splat" else 0
            else:
                raise BridgeHttpError(
                    501,
                    "sharp_not_configured",
                    "Set SHARP_CMD (or BRIDGE_ENGINE_MODE=mock for dry runs) to connect your local Apple SHARP weights.",
                )

            elapsed_ms = int((time.monotonic() - started) * 1000)
            return self._store_task_artifact(
                task_id=task_id,
                engine="sharp",
                output_format=output_fmt,
                artifact_bytes=splat_bytes,
                payload_field="splat_base64",
                elapsed_ms=elapsed_ms,
                splat_count=splat_count,
            )
        finally:
            self._release_gpu()

    def get_task(self, task_id: str, auth_header: Optional[str] = None) -> Dict[str, Any]:
        self.verify_auth(auth_header)
        now = self._clock()
        with self._tasks_lock:
            self._prune_expired_locked(now)
            meta = self._tasks.get(task_id)
            if not meta:
                raise BridgeHttpError(404, "task_not_found", f"Task '{task_id}' was not found or expired.")
            self._tasks.move_to_end(task_id)
            meta_copy = dict(meta)

        artifact_path = Path(meta_copy["artifact_path"])
        if not artifact_path.exists():
            raise BridgeHttpError(404, "artifact_missing", f"Artifact for task '{task_id}' was evicted.")

        artifact_bytes = artifact_path.read_bytes()
        payload_field = meta_copy["payload_field"]
        result: Dict[str, Any] = {
            "task_id": meta_copy["task_id"],
            "engine": meta_copy["engine"],
            "status": meta_copy["status"],
            "progress": meta_copy["progress"],
            "output_format": meta_copy["output_format"],
            "file_bytes": meta_copy["file_bytes"],
            "elapsed_ms": meta_copy["elapsed_ms"],
            payload_field: base64.b64encode(artifact_bytes).decode("ascii"),
        }
        if "splat_count" in meta_copy:
            result["splat_count"] = meta_copy["splat_count"]
        return result
