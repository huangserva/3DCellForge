"""
3DCellForge Blender Live-Sync Add-on (Blender 4.0+ / 5.0+)
Install via Blender Preferences -> Add-ons -> Install from Disk -> select addon.py.
Polls the localhost-only 3DCellForge Blender Bridge (127.0.0.1:8795) and safely imports
staged .glb / .gltf / .ply assets directly into the active Blender scene.
"""

bl_info = {
    "name": "3DCellForge Live Sync Bridge",
    "author": "3DCellForge",
    "version": (1, 0, 0),
    "blender": (4, 0, 0),
    "location": "View3D > Sidebar > 3DCellForge",
    "description": "Receive one-click GLB/GLTF/PLY assets from 3DCellForge over a loopback-only authenticated bridge.",
    "category": "Import-Export",
}

import json
import urllib.request
from pathlib import Path

try:
    import bpy  # type: ignore
except ImportError:
    bpy = None

_TIMER_REGISTERED = False


def _poll_and_import_once(host: str, port: int, token: str) -> int:
    if bpy is None:
        return 0
    if host not in {"127.0.0.1", "localhost"}:
        return 0

    req = urllib.request.Request(
        f"http://{host}:{int(port)}/v1/pending",
        headers={"Authorization": f"Bearer {token}"},
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=1.5) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except Exception:
        return 0

    imported = 0
    for item in payload.get("items", []):
        file_path = str(item.get("file_path") or "")
        ext = Path(file_path).suffix.lower()
        if not Path(file_path).is_file():
            continue
        if ext in {".glb", ".gltf"}:
            bpy.ops.import_scene.gltf(filepath=file_path)
            imported += 1
        elif ext == ".ply":
            if hasattr(bpy.ops.wm, "ply_import"):
                bpy.ops.wm.ply_import(filepath=file_path)
            else:
                bpy.ops.import_mesh.ply(filepath=file_path)
            imported += 1
    return imported


if bpy is not None:
    class CELLFORGE_PG_Settings(bpy.types.PropertyGroup):
        bridge_port: bpy.props.IntProperty(name="Port", default=8795, min=1024, max=65535)
        bridge_token: bpy.props.StringProperty(
            name="Bridge Token",
            default="3dcellforge-local-dev-token",
            subtype="PASSWORD",
        )
        auto_poll: bpy.props.BoolProperty(name="Live Sync", default=False)

    def _timer_callback():
        scene = getattr(bpy.context, "scene", None)
        if not scene or not hasattr(scene, "cellforge_bridge") or not scene.cellforge_bridge.auto_poll:
            return 2.0
        settings = scene.cellforge_bridge
        _poll_and_import_once("127.0.0.1", settings.bridge_port, settings.bridge_token)
        return 1.5

    class CELLFORGE_OT_PollNow(bpy.types.Operator):
        bl_idname = "cellforge.poll_now"
        bl_label = "Pull Pending Assets"

        def execute(self, context):
            s = context.scene.cellforge_bridge
            count = _poll_and_import_once("127.0.0.1", s.bridge_port, s.bridge_token)
            self.report({"INFO"}, f"Imported {count} asset(s) from 3DCellForge.")
            return {"FINISHED"}

    class CELLFORGE_PT_Panel(bpy.types.Panel):
        bl_label = "3DCellForge Sync"
        bl_idname = "CELLFORGE_PT_panel"
        bl_space_type = "VIEW_3D"
        bl_region_type = "UI"
        bl_category = "3DCellForge"

        def draw(self, context):
            layout = self.layout
            s = context.scene.cellforge_bridge
            layout.label(text="Loopback Bridge (127.0.0.1 only)")
            layout.prop(s, "bridge_port")
            layout.prop(s, "bridge_token")
            layout.prop(s, "auto_poll")
            layout.operator("cellforge.poll_now", icon="IMPORT")

    CLASSES = (CELLFORGE_PG_Settings, CELLFORGE_OT_PollNow, CELLFORGE_PT_Panel)

    def register():
        global _TIMER_REGISTERED
        for cls in CLASSES:
            bpy.utils.register_class(cls)
        bpy.types.Scene.cellforge_bridge = bpy.props.PointerProperty(type=CELLFORGE_PG_Settings)
        if not _TIMER_REGISTERED:
            bpy.app.timers.register(_timer_callback, first_interval=2.0, persistent=True)
            _TIMER_REGISTERED = True

    def unregister():
        global _TIMER_REGISTERED
        if _TIMER_REGISTERED and bpy.app.timers.is_registered(_timer_callback):
            bpy.app.timers.unregister(_timer_callback)
            _TIMER_REGISTERED = False
        if hasattr(bpy.types.Scene, "cellforge_bridge"):
            del bpy.types.Scene.cellforge_bridge
        for cls in reversed(CLASSES):
            bpy.utils.unregister_class(cls)
