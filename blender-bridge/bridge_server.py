#!/usr/bin/env python3
"""
3DCellForge Blender Live-Sync Bridge HTTP Server (strictly 127.0.0.1 loopback-only).
Run locally alongside Blender (with addon.py enabled) to receive one-click GLB/3DGS pushes.
"""

from __future__ import annotations

import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Optional

from bridge_security import (
    MAX_IMPORT_BYTES,
    BlenderBridgeConfig,
    BlenderBridgeError,
    BlenderStagingService,
)


def create_server(config: Optional[BlenderBridgeConfig] = None) -> tuple[ThreadingHTTPServer, BlenderStagingService]:
    cfg = config or BlenderBridgeConfig.from_env()
    service = BlenderStagingService(cfg)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args) -> None:  # noqa: A002
            sys.stderr.write(f"[blender-bridge] {format % args}\n")

        def _send_json(self, status: int, payload: dict) -> None:
            encoded = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

        def do_GET(self) -> None:  # noqa: N802
            try:
                if self.path == "/health":
                    self._send_json(200, service.get_health())
                    return
                if self.path == "/v1/pending":
                    items = service.poll_pending(authorization_header=self.headers.get("Authorization"))
                    self._send_json(200, {"items": items})
                    return
                self._send_json(404, {"error": "Not found"})
            except BlenderBridgeError as exc:
                self._send_json(exc.status_code, exc.to_dict())

        def do_POST(self) -> None:  # noqa: N802
            try:
                if self.path != "/v1/import":
                    self._send_json(404, {"error": "Not found"})
                    return
                raw_len = self.headers.get("Content-Length") or "0"
                try:
                    content_len = int(raw_len)
                except ValueError:
                    self._send_json(400, {"code": "invalid_content_length", "message": "Content-Length must be an integer."})
                    return
                if content_len <= 0 or content_len > int(MAX_IMPORT_BYTES * 1.45):
                    self._send_json(413, {"code": "body_too_large", "message": "Invalid Content-Length."})
                    return
                raw = self.rfile.read(content_len)
                result = service.stage_import(
                    raw,
                    authorization_header=self.headers.get("Authorization"),
                    signature_header=self.headers.get("X-Bridge-Signature"),
                )
                self._send_json(200, result)
            except BlenderBridgeError as exc:
                self._send_json(exc.status_code, exc.to_dict())

    server = ThreadingHTTPServer((cfg.host, cfg.port), Handler)
    return server, service


if __name__ == "__main__":
    cfg = BlenderBridgeConfig.from_env()
    httpd, svc = create_server(cfg)
    print(f"[3DCellForge blender-bridge] Listening on http://{cfg.host}:{cfg.port} (loopback-only, HMAC/Bearer auth)")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
        svc.cleanup()
