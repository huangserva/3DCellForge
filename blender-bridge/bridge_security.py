"""
Security & staging primitives for the 3DCellForge Blender Live-Sync Bridge.
Enforces:
  - Strict loopback-only bind host (127.0.0.1 / ::1)
  - Constant-time Bearer token OR HMAC-SHA256 request signature verification
  - Strict 3D asset extension allowlist (.glb, .gltf, .ply, .splat, .spz)
  - Path traversal & null-byte blocking
  - Bounded staging queue/disk cache (auto-evicts oldest artifacts)
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import shutil
import tempfile
import threading
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional

ALLOWED_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
ALLOWED_EXTENSIONS = {".glb", ".gltf", ".ply", ".splat", ".spz"}
MAX_IMPORT_BYTES = 180 * 1024 * 1024  # 180 MiB hard cap
SAFE_BASENAME_RE = re.compile(r"[^a-zA-Z0-9._-]+")


class BlenderBridgeError(Exception):
    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message

    def to_dict(self) -> Dict[str, Any]:
        return {"code": self.code, "message": self.message}


def assert_loopback_host(host: str) -> str:
    normalized = str(host or "").strip().lower()
    if normalized not in ALLOWED_LOOPBACK_HOSTS:
        raise BlenderBridgeError(
            403,
            "non_loopback_forbidden",
            f"Blender bridge host '{host}' is forbidden; only loopback (127.0.0.1 / localhost / ::1) is permitted.",
        )
    return "127.0.0.1" if normalized == "localhost" else normalized


def compute_hmac_signature(secret_token: str, raw_body: bytes) -> str:
    digest = hmac.new(secret_token.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return f"sha256={digest}"


def verify_bridge_auth(
    *,
    expected_token: str,
    authorization_header: Optional[str] = None,
    signature_header: Optional[str] = None,
    raw_body: bytes = b"",
) -> None:
    if not expected_token:
        raise BlenderBridgeError(
            500,
            "bridge_token_missing",
            "BLENDER_BRIDGE_TOKEN must be configured before accepting imports.",
        )

    bearer_ok = False
    if authorization_header:
        expected_bearer = f"Bearer {expected_token}"
        bearer_ok = hmac.compare_digest(authorization_header.strip(), expected_bearer)

    sig_ok = False
    if signature_header:
        expected_sig = compute_hmac_signature(expected_token, raw_body)
        sig_ok = hmac.compare_digest(signature_header.strip().lower(), expected_sig.lower())

    if not (bearer_ok or sig_ok):
        raise BlenderBridgeError(401, "unauthorized", "Valid Bearer token or X-Bridge-Signature HMAC is required.")


def validate_and_sanitize_filename(raw_name: str) -> str:
    if not raw_name or not isinstance(raw_name, str):
        raise BlenderBridgeError(400, "invalid_filename", "file_name is required.")
    if "\x00" in raw_name or ".." in raw_name or "/" in raw_name or "\\" in raw_name:
        raise BlenderBridgeError(400, "path_traversal_blocked", "Path separators, '..' and null bytes are forbidden in file_name.")

    ext = Path(raw_name).suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise BlenderBridgeError(
            400,
            "forbidden_extension",
            f"Extension '{ext or '(none)'}' is not allowed. Permitted: {', '.join(sorted(ALLOWED_EXTENSIONS))}.",
        )

    stem = SAFE_BASENAME_RE.sub("-", Path(raw_name).stem).strip("-._") or "asset"
    return f"{stem[:64]}{ext}"


def validate_asset_binary(ext: str, data: bytes) -> None:
    if len(data) < 32:
        raise BlenderBridgeError(400, "asset_too_small", "3D asset payload is too small.")
    if len(data) > MAX_IMPORT_BYTES:
        raise BlenderBridgeError(413, "asset_too_large", "3D asset payload exceeds 180 MiB limit.")

    if ext == ".glb" and data[:4] != b"glTF":
        raise BlenderBridgeError(400, "invalid_glb", "GLB payload must start with 'glTF' magic header.")
    elif ext == ".spz" and data[:2] != b"\x1f\x8b":
        raise BlenderBridgeError(400, "invalid_spz", "SPZ payload must start with gzip header.")
    elif ext == ".splat" and (len(data) % 32 != 0):
        raise BlenderBridgeError(400, "invalid_splat", "SPLAT payload must be 32-byte aligned.")
    elif ext == ".ply" and not (data.startswith(b"ply\n") or data.startswith(b"ply\r\n")):
        raise BlenderBridgeError(400, "invalid_ply", "PLY payload must start with 'ply' header.")
    elif ext == ".gltf":
        try:
            json.loads(data.decode("utf-8"))
        except Exception as exc:
            raise BlenderBridgeError(400, "invalid_gltf", f"GLTF payload must be valid JSON: {exc}") from exc


@dataclass(frozen=True)
class BlenderBridgeConfig:
    host: str = "127.0.0.1"
    port: int = 8795
    token: str = "3dcellforge-local-dev-token"
    staging_dir: str = ""
    max_staged_files: int = 12

    @classmethod
    def from_env(cls) -> "BlenderBridgeConfig":
        host = assert_loopback_host(os.getenv("BLENDER_BRIDGE_HOST", "127.0.0.1"))
        return cls(
            host=host,
            port=int(os.getenv("BLENDER_BRIDGE_PORT", "8795")),
            token=os.getenv("BLENDER_BRIDGE_TOKEN", "3dcellforge-local-dev-token").strip(),
            staging_dir=os.getenv("BLENDER_STAGING_DIR", "").strip(),
            max_staged_files=max(1, int(os.getenv("BLENDER_MAX_STAGED_FILES", "12"))),
        )


class BlenderStagingService:
    """Bounded, thread-safe localhost staging queue consumed by the Blender add-on."""

    def __init__(self, config: Optional[BlenderBridgeConfig] = None) -> None:
        self.config = config or BlenderBridgeConfig.from_env()
        assert_loopback_host(self.config.host)
        self._lock = threading.Lock()
        self._items: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()
        self._owns_dir = False
        if self.config.staging_dir:
            self._dir = Path(self.config.staging_dir).resolve()
            self._dir.mkdir(parents=True, exist_ok=True)
        else:
            self._owns_dir = True
            self._dir = Path(tempfile.mkdtemp(prefix="3dcellforge_blender_")).resolve()

    def cleanup(self) -> None:
        with self._lock:
            for item in self._items.values():
                self._unlink(item.get("file_path"))
            self._items.clear()
        if self._owns_dir and self._dir.exists():
            shutil.rmtree(self._dir, ignore_errors=True)

    @staticmethod
    def _unlink(path_str: Optional[str]) -> None:
        if not path_str:
            return
        try:
            Path(path_str).unlink(missing_ok=True)
        except OSError:
            pass

    def get_health(self) -> Dict[str, Any]:
        with self._lock:
            pending = sum(1 for item in self._items.values() if not item.get("consumed"))
            staged = len(self._items)
        return {
            "online": True,
            "service": "3DCellForge Blender Bridge",
            "host": self.config.host,
            "port": self.config.port,
            "loopback_only": True,
            "allowed_extensions": sorted(ALLOWED_EXTENSIONS),
            "staged_count": staged,
            "pending_imports": pending,
            "max_staged_files": self.config.max_staged_files,
        }

    def stage_import(
        self,
        raw_body: bytes,
        *,
        authorization_header: Optional[str] = None,
        signature_header: Optional[str] = None,
    ) -> Dict[str, Any]:
        verify_bridge_auth(
            expected_token=self.config.token,
            authorization_header=authorization_header,
            signature_header=signature_header,
            raw_body=raw_body,
        )
        try:
            payload = json.loads(raw_body.decode("utf-8"))
        except Exception as exc:
            raise BlenderBridgeError(400, "invalid_json", f"Invalid JSON body: {exc}") from exc
        if not isinstance(payload, dict):
            raise BlenderBridgeError(400, "invalid_json", "JSON body must be an object.")

        safe_name = validate_and_sanitize_filename(payload.get("file_name", ""))
        ext = Path(safe_name).suffix.lower()
        b64 = str(payload.get("data_base64") or "").strip()
        if not b64 or len(b64) > int(MAX_IMPORT_BYTES * 1.4) + 64:
            raise BlenderBridgeError(400, "invalid_payload", "data_base64 is missing or exceeds limit.")
        try:
            binary = base64.b64decode(b64, validate=True)
        except Exception as exc:
            raise BlenderBridgeError(400, "invalid_base64", f"Could not decode data_base64: {exc}") from exc

        validate_asset_binary(ext, binary)

        job_id = f"bld-{uuid.uuid4().hex[:10]}"
        target_path = (self._dir / f"{job_id}-{safe_name}").resolve()
        if target_path.parent != self._dir:
            raise BlenderBridgeError(403, "path_escape_blocked", "Resolved target path escapes staging directory.")

        target_path.write_bytes(binary)
        record = {
            "job_id": job_id,
            "asset_name": str(payload.get("asset_name") or Path(safe_name).stem)[:80],
            "file_name": safe_name,
            "extension": ext,
            "file_bytes": len(binary),
            "file_path": str(target_path),
            "created_at": time.time(),
            "consumed": False,
        }

        with self._lock:
            while len(self._items) >= self.config.max_staged_files:
                _, evicted = self._items.popitem(last=False)
                self._unlink(evicted.get("file_path"))
            self._items[job_id] = record

        return {
            "ok": True,
            "job_id": job_id,
            "asset_name": record["asset_name"],
            "file_name": safe_name,
            "file_bytes": len(binary),
            "status": "staged_for_blender",
        }

    def poll_pending(self, *, authorization_header: Optional[str] = None) -> List[Dict[str, Any]]:
        verify_bridge_auth(expected_token=self.config.token, authorization_header=authorization_header)
        out: List[Dict[str, Any]] = []
        with self._lock:
            for item in self._items.values():
                if not item["consumed"]:
                    item["consumed"] = True
                    out.append({
                        "job_id": item["job_id"],
                        "asset_name": item["asset_name"],
                        "file_name": item["file_name"],
                        "extension": item["extension"],
                        "file_path": item["file_path"],
                        "file_bytes": item["file_bytes"],
                    })
        return out
