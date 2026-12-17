import base64
import threading
import unittest

from bridge_core import (
    BridgeConfig,
    BridgeHttpError,
    LocalGpuBridgeService,
    parse_nvidia_smi_csv,
)

# Valid 1x1 PNG bytes for offline contract tests
VALID_PNG_BYTES = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf\xc0"
    b"\x00\x00\x03\x01\x01\x00\x18\xdd\x8d\xb0\x00\x00\x00\x00IEND\xaeB`\x82"
)
VALID_PNG_B64 = base64.b64encode(VALID_PNG_BYTES).decode("ascii")


class TestLocalGpuBridgeCore(unittest.TestCase):
    def test_parse_nvidia_smi_csv(self):
        parsed = parse_nvidia_smi_csv("NVIDIA GeForce RTX 4090, 24564, 4120, 20444\n")
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["gpu_name"], "NVIDIA GeForce RTX 4090")
        self.assertEqual(parsed["vram_total_mb"], 24564)
        self.assertEqual(parsed["vram_free_mb"], 20444)

    def test_health_and_mock_trellis2_and_sharp_contracts(self):
        cfg = BridgeConfig(engine_mode="mock", auth_token="secret-test-token")
        svc = LocalGpuBridgeService(
            config=cfg,
            gpu_probe=lambda: {
                "gpu_name": "NVIDIA GeForce RTX 4090",
                "vram_total_mb": 24564,
                "vram_used_mb": 3000,
                "vram_free_mb": 21564,
            },
        )

        health = svc.get_health()
        self.assertTrue(health["online"])
        self.assertEqual(health["vram_free_mb"], 21564)
        self.assertTrue(health["engines"]["trellis2"]["available"])
        self.assertTrue(health["engines"]["sharp"]["available"])

        # Reject missing/wrong bearer token
        with self.assertRaises(BridgeHttpError) as auth_err:
            svc.run_trellis2({"image_base64": VALID_PNG_B64}, auth_header="Bearer wrong")
        self.assertEqual(auth_err.exception.status_code, 401)

        # TRELLIS.2 returns valid glTF binary header
        t_res = svc.run_trellis2({"image_base64": VALID_PNG_B64}, auth_header="Bearer secret-test-token")
        self.assertEqual(t_res["status"], "success")
        self.assertEqual(t_res["output_format"], "glb")
        glb_bytes = base64.b64decode(t_res["glb_base64"])
        self.assertEqual(glb_bytes[:4], b"glTF")
        fetched = svc.get_task(t_res["task_id"], auth_header="Bearer secret-test-token")
        self.assertEqual(fetched["task_id"], t_res["task_id"])

        # Apple SHARP returns valid 32-byte-aligned .splat and valid .ply
        s_res = svc.run_sharp(
            {"image_base64": VALID_PNG_B64, "output_format": "splat"},
            auth_header="Bearer secret-test-token",
        )
        self.assertEqual(s_res["status"], "success")
        self.assertEqual(s_res["output_format"], "splat")
        splat_bytes = base64.b64decode(s_res["splat_base64"])
        self.assertEqual(len(splat_bytes) % 32, 0)
        self.assertEqual(s_res["splat_count"], 64)

        ply_res = svc.run_sharp(
            {"image_base64": VALID_PNG_B64, "output_format": "ply"},
            auth_header="Bearer secret-test-token",
        )
        self.assertEqual(ply_res["output_format"], "ply")
        self.assertTrue(base64.b64decode(ply_res["splat_base64"]).startswith(b"ply\n"))

    def test_vram_preflight_gate_and_serial_gpu_lock(self):
        low_vram_svc = LocalGpuBridgeService(
            config=BridgeConfig(engine_mode="auto", trellis2_min_vram_mb=16384, sharp_min_vram_mb=4096),
            gpu_probe=lambda: {
                "gpu_name": "NVIDIA GeForce RTX 4090",
                "vram_total_mb": 24564,
                "vram_used_mb": 21500,
                "vram_free_mb": 3064,
            },
        )
        with self.assertRaises(BridgeHttpError) as low_err:
            low_vram_svc.run_trellis2({"image_base64": VALID_PNG_B64})
        self.assertEqual(low_err.exception.status_code, 503)
        self.assertEqual(low_err.exception.code, "insufficient_vram")

        # Serial lock rejects concurrent second job cleanly with HTTP 503 gpu_busy
        busy_svc = LocalGpuBridgeService(config=BridgeConfig(engine_mode="mock"))
        busy_svc._gpu_lock.acquire()
        busy_svc._active_engine = "trellis2"
        try:
            self.assertTrue(busy_svc.get_health()["busy"])
            with self.assertRaises(BridgeHttpError) as busy_err:
                busy_svc.run_sharp({"image_base64": VALID_PNG_B64})
            self.assertEqual(busy_err.exception.status_code, 503)
            self.assertEqual(busy_err.exception.code, "gpu_busy")
        finally:
            busy_svc._gpu_lock.release()

    def test_rejects_invalid_image_payloads(self):
        svc = LocalGpuBridgeService(config=BridgeConfig(engine_mode="mock"))
        with self.assertRaises(BridgeHttpError) as bad_b64:
            svc.run_sharp({"image_base64": "not-valid-base64!!!"})
        self.assertEqual(bad_b64.exception.status_code, 400)

        with self.assertRaises(BridgeHttpError) as bad_fmt:
            svc.run_trellis2({"image_base64": base64.b64encode(b"plain text file not an image at all").decode("ascii")})
        self.assertEqual(bad_fmt.exception.status_code, 400)
        self.assertEqual(bad_fmt.exception.code, "unsupported_image_format")


if __name__ == "__main__":
    unittest.main()
