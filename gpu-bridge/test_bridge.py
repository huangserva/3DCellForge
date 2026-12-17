import base64
import tempfile
import unittest
from pathlib import Path

from bridge_core import (
    BridgeConfig,
    BridgeHttpError,
    LocalGpuBridgeService,
    build_subprocess_argv,
    decode_and_validate_image,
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
        try:
            health = svc.get_health()
            self.assertTrue(health["online"])
            self.assertEqual(health["vram_free_mb"], 21564)
            self.assertTrue(health["engines"]["trellis2"]["available"])
            self.assertTrue(health["engines"]["sharp"]["available"])

            # Reject missing/wrong bearer token
            with self.assertRaises(BridgeHttpError) as auth_err:
                svc.run_trellis2({"image_base64": VALID_PNG_B64}, auth_header="Bearer wrong")
            self.assertEqual(auth_err.exception.status_code, 401)

            # TRELLIS.2 returns valid glTF binary header & stores only lightweight metadata in self._tasks
            t_res = svc.run_trellis2({"image_base64": VALID_PNG_B64}, auth_header="Bearer secret-test-token")
            self.assertEqual(t_res["status"], "success")
            self.assertEqual(t_res["output_format"], "glb")
            glb_bytes = base64.b64decode(t_res["glb_base64"])
            self.assertEqual(glb_bytes[:4], b"glTF")
            self.assertNotIn("glb_base64", svc._tasks[t_res["task_id"]])
            fetched = svc.get_task(t_res["task_id"], auth_header="Bearer secret-test-token")
            self.assertEqual(fetched["task_id"], t_res["task_id"])
            self.assertEqual(base64.b64decode(fetched["glb_base64"])[:4], b"glTF")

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
            self.assertNotIn("splat_base64", svc._tasks[s_res["task_id"]])

            ply_res = svc.run_sharp(
                {"image_base64": VALID_PNG_B64, "output_format": "ply"},
                auth_header="Bearer secret-test-token",
            )
            self.assertEqual(ply_res["output_format"], "ply")
            self.assertTrue(base64.b64decode(ply_res["splat_base64"]).startswith(b"ply\n"))
        finally:
            svc.cleanup()

    def test_m2_bounded_disk_lru_and_ttl_eviction(self):
        now = [1000.0]
        with tempfile.TemporaryDirectory(prefix="3dcf_lru_test_") as cache_dir:
            svc = LocalGpuBridgeService(
                config=BridgeConfig(
                    engine_mode="mock",
                    task_cache_dir=cache_dir,
                    max_cached_tasks=2,
                    task_ttl_sec=60,
                ),
                clock=lambda: now[0],
            )
            try:
                r1 = svc.run_trellis2({"image_base64": VALID_PNG_B64})
                path1 = Path(svc._tasks[r1["task_id"]]["artifact_path"])
                self.assertTrue(path1.exists())

                now[0] += 5
                r2 = svc.run_sharp({"image_base64": VALID_PNG_B64, "output_format": "splat"})
                path2 = Path(svc._tasks[r2["task_id"]]["artifact_path"])
                self.assertEqual(len(svc._tasks), 2)

                # Adding a 3rd task MUST evict oldest (r1) from both dict and disk
                now[0] += 5
                r3 = svc.run_sharp({"image_base64": VALID_PNG_B64, "output_format": "ply"})
                self.assertEqual(len(svc._tasks), 2)
                self.assertNotIn(r1["task_id"], svc._tasks)
                self.assertFalse(path1.exists(), "Evicted LRU disk artifact must be unlinked")
                with self.assertRaises(BridgeHttpError) as evicted_err:
                    svc.get_task(r1["task_id"])
                self.assertEqual(evicted_err.exception.status_code, 404)

                # Advancing clock past TTL (60s) must expire r2 and r3 and remove their disk files
                now[0] += 120
                with self.assertRaises(BridgeHttpError) as expired_err:
                    svc.get_task(r2["task_id"])
                self.assertEqual(expired_err.exception.status_code, 404)
                self.assertFalse(path2.exists(), "TTL-expired disk artifact must be unlinked")
                self.assertEqual(len(svc._tasks), 0)
                self.assertNotIn(r3["task_id"], svc._tasks)
            finally:
                svc.cleanup()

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
        busy_svc = LocalGpuBridgeService(config=BridgeConfig(engine_mode="mock"))
        try:
            with self.assertRaises(BridgeHttpError) as low_err:
                low_vram_svc.run_trellis2({"image_base64": VALID_PNG_B64})
            self.assertEqual(low_err.exception.status_code, 503)
            self.assertEqual(low_err.exception.code, "insufficient_vram")

            # Serial lock rejects concurrent second job cleanly with HTTP 503 gpu_busy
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
        finally:
            low_vram_svc.cleanup()
            busy_svc.cleanup()

    def test_l2_rejects_invalid_and_oversized_base64_and_safe_argv(self):
        svc = LocalGpuBridgeService(config=BridgeConfig(engine_mode="mock"))
        try:
            with self.assertRaises(BridgeHttpError) as bad_b64:
                svc.run_sharp({"image_base64": "not-valid-base64!!!"})
            self.assertEqual(bad_b64.exception.status_code, 400)

            with self.assertRaises(BridgeHttpError) as bad_fmt:
                svc.run_trellis2({"image_base64": base64.b64encode(b"plain text file not an image at all").decode("ascii")})
            self.assertEqual(bad_fmt.exception.status_code, 400)
            self.assertEqual(bad_fmt.exception.code, "unsupported_image_format")

            # Pre-decode Base64 size guard (L2)
            with self.assertRaises(BridgeHttpError) as huge_err:
                decode_and_validate_image("A" * 1000, max_bytes=256)
            self.assertEqual(huge_err.exception.status_code, 413)

            # Safe shlex argv builder without shell=True (L2)
            argv = build_subprocess_argv("python3 infer.py --in {input} --out {output}", "/tmp/a.png", "/tmp/b.glb")
            self.assertEqual(argv, ["python3", "infer.py", "--in", "/tmp/a.png", "--out", "/tmp/b.glb"])
        finally:
            svc.cleanup()


if __name__ == "__main__":
    unittest.main()
