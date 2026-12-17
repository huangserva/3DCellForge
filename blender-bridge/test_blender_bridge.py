import base64
import json
import struct
import tempfile
import unittest
from pathlib import Path

from bridge_security import (
    BlenderBridgeConfig,
    BlenderBridgeError,
    BlenderStagingService,
    assert_loopback_host,
    compute_hmac_signature,
)


def make_valid_glb() -> bytes:
    body = json.dumps({"asset": {"version": "2.0"}}).encode("utf-8")
    pad = (4 - (len(body) % 4)) % 4
    chunk = body + (b" " * pad)
    return struct.pack("<4sII", b"glTF", 2, 20 + len(chunk)) + struct.pack("<II", len(chunk), 0x4E4F534A) + chunk


class TestBlenderBridgeSecurity(unittest.TestCase):
    def test_enforces_loopback_host_only(self):
        self.assertEqual(assert_loopback_host("127.0.0.1"), "127.0.0.1")
        self.assertEqual(assert_loopback_host("localhost"), "127.0.0.1")
        with self.assertRaises(BlenderBridgeError) as err:
            assert_loopback_host("0.0.0.0")
        self.assertEqual(err.exception.status_code, 403)

    def test_auth_bearer_and_hmac_and_path_traversal_and_eviction(self):
        token = "test-shared-secret"
        with tempfile.TemporaryDirectory(prefix="3dcf_bld_test_") as tmp:
            svc = BlenderStagingService(
                BlenderBridgeConfig(host="127.0.0.1", port=8795, token=token, staging_dir=tmp, max_staged_files=2)
            )
            try:
                glb_b64 = base64.b64encode(make_valid_glb()).decode("ascii")
                raw = json.dumps({"asset_name": "Plant", "file_name": "plant.glb", "data_base64": glb_b64}).encode("utf-8")

                # Reject missing / bad auth
                with self.assertRaises(BlenderBridgeError) as unauth:
                    svc.stage_import(raw, authorization_header="Bearer wrong")
                self.assertEqual(unauth.exception.status_code, 401)

                # Accept valid HMAC-SHA256 signature without Bearer
                sig = compute_hmac_signature(token, raw)
                r1 = svc.stage_import(raw, signature_header=sig)
                self.assertTrue(r1["ok"])
                self.assertEqual(r1["file_name"], "plant.glb")
                first_path = Path(svc._items[r1["job_id"]]["file_path"])
                self.assertTrue(first_path.exists())

                # Reject path traversal and forbidden .py/.blend extensions
                for bad_name in ["../evil.glb", "subdir/a.glb", "script.py", "scene.blend", "a\x00.glb"]:
                    bad_raw = json.dumps({"file_name": bad_name, "data_base64": glb_b64}).encode("utf-8")
                    with self.assertRaises(BlenderBridgeError) as bad_err:
                        svc.stage_import(bad_raw, authorization_header=f"Bearer {token}")
                    self.assertEqual(bad_err.exception.status_code, 400)

                # Bounded staging cache evicts oldest file cleanly when max_staged_files=2 exceeded
                r2 = svc.stage_import(raw, authorization_header=f"Bearer {token}")
                r3 = svc.stage_import(raw, authorization_header=f"Bearer {token}")
                self.assertEqual(len(svc._items), 2)
                self.assertFalse(first_path.exists(), "Oldest staged file must be unlinked on eviction")
                self.assertIn(r2["job_id"], svc._items)
                self.assertIn(r3["job_id"], svc._items)

                # Poll pending returns unconsumed items once
                pending = svc.poll_pending(authorization_header=f"Bearer {token}")
                self.assertEqual(len(pending), 2)
                self.assertEqual(len(svc.poll_pending(authorization_header=f"Bearer {token}")), 0)

                # L1: Reject non-object JSON payload (array) cleanly with 400 BlenderBridgeError
                arr_raw = b"[]"
                with self.assertRaises(BlenderBridgeError) as arr_err:
                    svc.stage_import(arr_raw, authorization_header=f"Bearer {token}")
                self.assertEqual(arr_err.exception.status_code, 400)
            finally:
                svc.cleanup()

    def test_l1_malformed_content_length_returns_json_400(self):
        import socket
        import threading
        from bridge_server import create_server

        with tempfile.TemporaryDirectory(prefix="3dcf_bld_http_") as tmp:
            httpd, svc = create_server(
                BlenderBridgeConfig(host="127.0.0.1", port=0, token="tok", staging_dir=tmp)
            )
            port = httpd.server_address[1]
            t = threading.Thread(target=httpd.serve_forever, daemon=True)
            t.start()
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=3) as sock:
                    sock.sendall(b"POST /v1/import HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: abc\r\nConnection: close\r\n\r\n")
                    chunks = []
                    while True:
                        part = sock.recv(4096)
                        if not part:
                            break
                        chunks.append(part)
                    resp = b"".join(chunks).decode("utf-8", errors="replace")
                self.assertIn("400", resp.splitlines()[0])
                self.assertIn("invalid_content_length", resp)
            finally:
                httpd.shutdown()
                httpd.server_close()
                svc.cleanup()


if __name__ == "__main__":
    unittest.main()
