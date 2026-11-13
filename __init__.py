"ComfyUI Workflow Background - per-workflow canvas background images (frontend extension, no nodes)."
NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}

WEB_DIRECTORY = "./web"

# Server routes: delete a background image from input/backgrounds, and
# open that folder in the server's file manager. Strictly scoped to that
# folder (no path traversal possible) and only registered when the
# ComfyUI server is importable.
try:
    import os
    import subprocess
    import sys

    from aiohttp import web
    from server import PromptServer
    import folder_paths

    _WB_BG_SUBFOLDER = "backgrounds"

    @PromptServer.instance.routes.post("/workflow_background/open_folder")
    async def _wb_open_backgrounds_folder(_request):
        input_dir = os.path.realpath(folder_paths.get_input_directory())
        scope_dir = os.path.join(input_dir, _WB_BG_SUBFOLDER)
        try:
            os.makedirs(scope_dir, exist_ok=True)
            if os.name == "nt":
                os.startfile(scope_dir)
            else:
                opener = "open" if sys.platform == "darwin" else "xdg-open"
                subprocess.Popen(
                    [opener, scope_dir],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            return web.json_response({"opened": True})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

    @PromptServer.instance.routes.post("/workflow_background/delete")
    async def _wb_delete_background(request):
        try:
            data = await request.json()
        except Exception:
            return web.json_response({"error": "invalid JSON"}, status=400)
        filename = data.get("filename", "")
        subfolder = data.get("subfolder", "")
        ftype = data.get("type", "")
        if ftype != "input" or subfolder != _WB_BG_SUBFOLDER:
            return web.json_response({"error": "refusing: out of scope"}, status=403)
        if not filename or filename != os.path.basename(filename) or ".." in filename:
            return web.json_response({"error": "invalid filename"}, status=400)
        input_dir = os.path.realpath(folder_paths.get_input_directory())
        scope_dir = os.path.join(input_dir, _WB_BG_SUBFOLDER)
        target = os.path.realpath(os.path.join(scope_dir, filename))
        if os.path.dirname(target) != scope_dir:
            return web.json_response({"error": "refusing: out of scope"}, status=403)
        try:
            if os.path.isfile(target):
                os.remove(target)
                return web.json_response({"deleted": True})
            return web.json_response({"deleted": False, "reason": "not found"})
        except OSError as e:
            return web.json_response({"deleted": False, "reason": str(e)}, status=500)
except Exception:
    pass

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]
