"""GeWu adapter for the existing Manimble JSON-lines engine."""

import base64
import fcntl
import hashlib
import importlib.util
import itertools
import json
import os
from pathlib import Path
import queue
import re
import secrets
import shutil
import subprocess
import tempfile
import threading
import time
from urllib.parse import quote, unquote
import zipfile

from gewu_plugin import ProtocolError, serve


MIME = {"manimble.source": "text/x-python", "manimble.preview": "image/png",
        "manimble.image": "image/png",
        "manimble.thumb": "image/jpeg",
        "manimble.pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation"}

_LIVE = []


def live_module():
    """`live.py` ships beside this file, which is not always on sys.path (tests)."""
    if not _LIVE:
        spec = importlib.util.spec_from_file_location("manimble_live", Path(__file__).with_name("live.py"))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _LIVE.append(module)
    return _LIVE[0]


def revision(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def inside(root, value):
    path = (root / value).resolve()
    if not path.is_relative_to(root):
        raise ProtocolError("INVALID_PATH", "Path is outside the bound workspace directory")
    return path


def from_uri(root, uri):
    if not uri.startswith("workspace:///"):
        raise ProtocolError("INVALID_RESOURCE", "Expected a workspace URI")
    value = unquote(uri.removeprefix("workspace:///"))
    if not value or value.startswith("/") or "\x00" in value or any(p == ".." for p in value.split("/")):
        raise ProtocolError("INVALID_RESOURCE", "Invalid workspace URI")
    return inside(root, value)


OBJECT_PREFIX = "manimble:///"
ANCHORS = "object-anchors.json"
ANCHOR_LOCK = threading.Lock()


def object_uri(scene, oid=None, ref=None):
    base = OBJECT_PREFIX + "slide/" + quote(str(scene), safe="")
    uri = base if oid is None else base + "/object/" + quote(str(oid), safe="")
    return uri if ref is None else uri + "?ref=" + quote(ref, safe="")


def split_object_uri(uri):
    if not isinstance(uri, str) or not uri.startswith(OBJECT_PREFIX):
        raise ProtocolError("invalid_target", "Expected a manimble:/// slide or element reference")
    path, _, query = uri.partition("?")
    parts = path[len(OBJECT_PREFIX):].split("/")
    if len(parts) not in (2, 4) or parts[0] != "slide" or not parts[1]:
        raise ProtocolError("invalid_target", "Expected manimble:///slide/<scene>[/object/<oid>]")
    scene = unquote(parts[1])
    ref = next((unquote(pair[4:]) for pair in query.split("&") if pair.startswith("ref=")), None)
    if len(parts) == 2:
        return scene, None, ref
    if parts[2] != "object" or not parts[3]:
        raise ProtocolError("invalid_target", "Expected an element reference under the slide")
    return scene, unquote(parts[3]), ref


def success(data, resources=(), **extra):
    return {"ok": True, "data": data, "resources": list(resources), **extra}


def failure(error, resources=(), **extra):
    return {"ok": False, "error": error.payload, "resources": list(resources), **extra}


def engine_environment(root, python):
    """The packed runtime keeps its shared libraries and helpers under root."""
    env = {**os.environ, "PYTHONPATH": str(root), "MANIMBLE_PYTHON": str(python), "PYTHONDONTWRITEBYTECODE": "1"}
    env["PATH"] = str(python.parent) + os.pathsep + env.get("PATH", "")
    library_path = str(python.parent.parent / "lib")
    if env.get("LD_LIBRARY_PATH"):
        library_path += os.pathsep + env["LD_LIBRARY_PATH"]
    env["LD_LIBRARY_PATH"] = library_path
    return env


class Engine:
    def __init__(self, python, root, deck, cache):
        env = engine_environment(root, python)
        self.process = subprocess.Popen([str(python), "-m", "manimble.rpc"], cwd=deck, env=env,
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.serial = itertools.count(1)
        self.lock = threading.Lock()
        self.pending = {}
        self.export_events = None
        self.export_progress = None
        self.closed = threading.Event()
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()
        try:
            if not self.request("open", deck=str(deck), cache=str(cache), timeout=30).get("ok"):
                raise ProtocolError("DECK_OPEN_FAILED", "Manimble refused the deck")
            if not isinstance(self.request("state", timeout=30).get("scenes"), list):
                raise ProtocolError("DECK_OPEN_FAILED", "Manimble did not describe the deck")
        except BaseException:
            self.close()
            raise

    def read(self):
        try:
            while line := self.process.stdout.readline(16 * 1024 * 1024 + 1):
                if not line.endswith(b"\n") or len(line) > 16 * 1024 * 1024:
                    break
                message = json.loads(line)
                progress = None
                with self.lock:
                    response = self.pending.get(message.get("id"))
                    if response is not None:
                        response.put_nowait(message)
                    elif message.get("event") == "export" and self.export_events is not None:
                        if message.get("phase") in ("done", "error", "cancelled"):
                            self.export_events.put_nowait(message)
                        elif message.get("phase") == "building":
                            progress = self.export_progress
                if progress is not None:
                    progress(f"Building slide {message.get('done', 0)}/{message.get('total', 0)}")
        except (OSError, ValueError, TypeError, AttributeError, queue.Full):
            pass
        finally:
            self.closed.set()

    def wait(self, response, timeout, control=None):
        deadline = time.monotonic() + timeout
        cancel_at = None
        while True:
            try:
                return response.get(timeout=0.05)
            except queue.Empty:
                pass
            now = time.monotonic()
            if self.closed.is_set() or now > deadline or cancel_at is not None and now > cancel_at:
                self.close()
                raise ProtocolError("OUTCOME_UNKNOWN", "Manimble disconnected or did not confirm completion")
            if control and control.cancelled.is_set() and cancel_at is None:
                self.request("cancel", timeout=3)
                cancel_at = now + 4

    def request(self, command, *, timeout=180, control=None, **params):
        ticket = queue.Queue(maxsize=1)
        with self.lock:
            if self.closed.is_set():
                raise ProtocolError("ENGINE_CLOSED", "Manimble engine is no longer bound")
            request_id = next(self.serial)
            payload = json.dumps({"id": request_id, "cmd": command, **params}).encode() + b"\n"
            self.pending[request_id] = ticket
            try:
                self.process.stdin.write(payload)
                self.process.stdin.flush()
            except OSError as error:
                self.pending.pop(request_id, None)
                raise ProtocolError("OUTCOME_UNKNOWN", "Manimble pipe closed while sending a request") from error
        try:
            answer = self.wait(ticket, timeout, control)
        finally:
            with self.lock:
                self.pending.pop(request_id, None)
        if "error" in answer or not isinstance(answer.get("result"), dict):
            raise ProtocolError("ENGINE_ERROR", str(answer.get("error") or "Invalid Manimble reply")[:2000])
        return answer["result"]

    def export(self, path, control, args):
        events = queue.Queue(maxsize=1)
        with self.lock:
            self.export_events = events
            self.export_progress = control.progress
        try:
            accepted = self.request("export", kind="pptx", path=str(path), builds=args.get("builds", True),
                                    editable=args.get("editableText", True))
            if not accepted.get("ok"):
                raise ProtocolError("EXPORT_FAILED", str(accepted.get("error") or "Export refused"))
            event = self.wait(events, 29 * 60, control)
            if event["phase"] == "cancelled":
                raise ProtocolError("CANCELLED", "Manimble confirmed that export stopped")
            if event["phase"] != "done" or event.get("path") != str(path):
                raise ProtocolError("EXPORT_FAILED", str(event.get("error") or "Export did not confirm the expected file"))
            return event
        finally:
            with self.lock:
                self.export_events = None
                self.export_progress = None

    def close(self):
        self.closed.set()
        self.process.stdin.close()
        try:
            self.process.wait(timeout=4)
        except subprocess.TimeoutExpired as error:
            raise ProtocolError("CLEANUP_INCOMPLETE", "Manimble did not stop after its command pipe closed") from error
        self.reader.join(timeout=1)
        self.process.stdout.close()


class Adapter:
    def __init__(self):
        self.engine = None
        self.deck_lock = None
        self.foreground = threading.Lock()
        self.upload = None
        self.live = None

    def activate(self, params):
        self.workspace = Path(params["workspaceRoot"]).resolve(strict=True)
        binding = params.get("bindingResource", {})
        if binding.get("type") != "manimble.deck":
            raise ProtocolError("DECK_REQUIRED", "Select a workspace directory as a Manimble deck")
        self.deck = from_uri(self.workspace, binding["uri"])
        self.document = {"uri": binding["uri"], "type": "manimble.deck"}
        if not self.deck.is_dir():
            raise ProtocolError("DECK_NOT_FOUND", "Manimble deck directory does not exist")
        config = params["settings"]
        runtime = os.environ.get("GEWU_RUNTIME_ROOT")
        if runtime:
            runtime_root = Path(runtime).resolve()
            python = runtime_root / "env/bin/python"
            if not python.is_file():
                python = runtime_root / "bin" / "python"
            if not python.is_file():
                python = runtime_root / "bin" / "python3"
            # The engine is plugin code and ships in the package. A packed
            # runtime may also carry a copy for backward compatibility.
            bundled = runtime_root if (runtime_root / "manimble/rpc.py").is_file() else None
            packaged = Path(os.environ.get("GEWU_PLUGIN_ROOT", "")) / "engine"
            root = bundled or packaged
        else:
            # Development-only compatibility for existing local verification.
            python_value = config.get("python")
            engine_value = config.get("engineRoot")
            if not python_value or not engine_value:
                raise ProtocolError("RUNTIME_UNAVAILABLE", "The host did not provide a Manimble runtime")
            python = Path(python_value).absolute()
            root = Path(engine_value).resolve()
        if not python.is_file() or not os.access(python, os.X_OK):
            raise ProtocolError("PYTHON_UNAVAILABLE", "Configure an executable Manimble Python interpreter")
        if not (root / "manimble/rpc.py").is_file():
            raise ProtocolError("ENGINE_UNAVAILABLE", "engineRoot must contain manimble/rpc.py")
        try:
            probe = subprocess.run([str(python), "-c", "import manim, manim_slides, PIL, pptx"],
                                   env=engine_environment(root, python),
                                   stdout=subprocess.DEVNULL, timeout=20, check=False)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise ProtocolError("PYTHON_UNAVAILABLE", "Manimble Python probe did not complete") from error
        if probe.returncode:
            raise ProtocolError("MANIM_UNAVAILABLE", "Manimble Python must import manim, manim_slides, PIL and pptx")
        self.python = python
        key = hashlib.sha256(os.fsencode(self.deck)).hexdigest()
        self.cache = inside(self.workspace, f".gewu/manimble/{key}")
        self.cache.mkdir(parents=True, exist_ok=True)
        self.deck_lock = inside(self.cache, "engine.lock").open("a")
        try:
            fcntl.flock(self.deck_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            self.deck_lock.close()
            self.deck_lock = None
            raise ProtocolError("DECK_IN_USE", "Deck is already bound to a Manimble engine") from error
        try:
            self.engine = Engine(python, root, self.deck, self.cache)
        except BaseException:
            self.deactivate({})
            raise
        self.live = live_module().Live(self.deck)
        self.live.start()
        return {"tools": json.loads(Path(__file__).with_name("tools.schema.json").read_text()),
                "serviceEndpoints": [self.live.endpoint()]}

    def deactivate(self, _params):
        self.clear_upload()
        if self.live:
            self.live.close()
            self.live = None
        if self.engine:
            self.engine.close()
            self.engine = None
        if self.deck_lock:
            self.deck_lock.close()
            self.deck_lock = None

    def reference(self, path, kind):
        if not path.is_file() or not path.is_relative_to(self.workspace):
            raise ProtocolError("FILE_UNAVAILABLE", "Manimble did not produce an accessible file")
        mime = "image/jpeg" if kind == "manimble.image" and path.suffix == ".jpg" else MIME[kind]
        return {"uri": "workspace:///" + quote(path.relative_to(self.workspace).as_posix()),
                "type": kind, "mimeType": mime, "revision": revision(path)}

    def resolve(self, ref):
        kind = ref["type"]
        if kind == "manimble.events":
            if not self.live:
                raise ProtocolError("STREAM_UNAVAILABLE", "The editor stream is not running")
            return {"kind": "service", "serviceId": "live", "path": "/events",
                    "mimeType": "text/event-stream", "revision": "1"}
        path = from_uri(self.workspace, ref["uri"])
        if not ((kind == "manimble.source" and path.is_relative_to(self.deck))
                or (kind == "manimble.image" and path.is_relative_to(self.deck / '.manimble-assets'))
                or (kind in ("manimble.preview", "manimble.thumb") and path.is_relative_to(self.cache))
                or (kind == "manimble.pptx" and path.is_relative_to(inside(self.workspace, ".gewu/outputs")))):
            raise ProtocolError("INVALID_RESOURCE", "This file is not a resource of the deck")
        current = self.reference(path, kind)
        if ref.get("revision", current["revision"]) != current["revision"]:
            raise ProtocolError("STALE_REVISION", "Manimble resource changed; refresh it first")
        return {"kind": "file", "path": str(path), "mimeType": current["mimeType"], "revision": current["revision"]}

    def deck_revision(self):
        """Hash the deck's own Python sources and order.txt, not its caches."""
        parts = []
        for path in sorted(self.deck.glob("*.py")):
            parts.append(f"{path.name}:{revision(path)}")
        order = self.deck / "order.txt"
        if order.is_file():
            parts.append(f"order.txt:{revision(order)}")
        return hashlib.sha256("\n".join(parts).encode()).hexdigest()

    def source_revisions(self):
        paths = list(sorted(self.deck.glob("*.py")))
        order = self.deck / "order.txt"
        if order.is_file():
            paths.append(order)
        return {path: revision(path) for path in paths}

    def deck_changes(self, before):
        after = self.source_revisions()
        changes, resources = [], []
        for path, now in after.items():
            was = before.get(path)
            if was == now:
                continue
            ref = self.reference(path, "manimble.source")
            changes.append({"uri": ref["uri"], "beforeRevision": was, "afterRevision": now})
            resources.append(ref)
        return changes, resources

    def write(self, tool, args, control):
        expected = args.pop("expected", None)
        if expected is not None and expected != self.deck_revision():
            raise ProtocolError("STALE_REVISION", "The deck changed since it was read; reload before writing")
        if tool == 'insert' and args.get('kind') == 'image':
            asset = self.image_asset(args.pop('assetId', ''))
            scene = self.engine.request('source', scene=args['scene'], timeout=30)
            source = inside(self.deck, scene['file'])
            args['file'] = os.path.relpath(asset, source.parent)
        before = self.source_revisions()
        answer = self.engine.request(tool, control=control, **args)
        changes, resources = self.deck_changes(before)
        if not answer.get("ok"):
            return failure(ProtocolError("EDIT_FAILED", str(answer.get("error") or "Manimble refused the edit")[:2000]),
                           resources, changes=changes)
        data = {key: value for key, value in answer.items() if key not in ("ok", "changed")}
        data["revision"] = self.deck_revision()
        return success(data, resources, changes=changes)

    def source(self, name):
        return success(self.engine.request("source", scene=name, timeout=30))

    def call(self, tool, args, context, control):
        try:
            if tool == 'image_upload' and control.cancelled.is_set():
                self.clear_upload()
                return failure(ProtocolError('CANCELLED', 'Image upload cancelled; paste again to retry'))
            if tool == "describe":
                state = self.engine.request("state", timeout=30)
                scenes = [{"name": scene["name"], "status": scene["status"],
                           "source": self.reference(inside(self.deck, scene["file"]), "manimble.source")}
                          for scene in state["scenes"]]
                return success({"scenes": scenes}, list({s["source"]["uri"]: s["source"] for s in scenes}.values()))
            if tool == "source":
                return self.source(args["scene"])
            while not self.foreground.acquire(timeout=0.1):
                if control.cancelled.is_set():
                    break
            else:
                try:
                    if not control.cancelled.is_set():
                        return self.foreground_call(tool, args, context, control)
                finally:
                    self.foreground.release()
            return failure(ProtocolError("CANCELLED", "Manimble call was removed before execution"))
        except ProtocolError as error:
            return failure(error)
        except (ValueError, KeyError, OSError, TypeError) as error:
            return failure(ProtocolError("INVALID_CALL", str(error)[:1000] or "Invalid Manimble call"))

    def state(self):
        deck = self.engine.request("state", timeout=30)
        scenes, resources = [], []
        for scene in deck["scenes"]:
            item = {"name": scene["name"], "status": scene["status"], "hidden": bool(scene.get("hidden"))}
            path = scene.get("thumb")
            if path:
                with_path = Path(path)
                if with_path.is_file():
                    item["thumb"] = self.reference(with_path, "manimble.thumb")
                    resources.append(item["thumb"])
            scenes.append(item)
        return success({"deck": deck["deck"], "scenes": scenes, "canUndo": bool(deck["canUndo"]),
                        "canRedo": bool(deck["canRedo"]), "undoLabel": deck.get("undoLabel", ""),
                        "revision": self.deck_revision()}, resources)

    def scene(self, name, control):
        scene = self.engine.request("scene", name=name, control=control)
        if scene.get("status") != "ready":
            code = "CANCELLED" if scene.get("status") == "cancelled" else "RENDER_FAILED"
            raise ProtocolError(code, str(scene.get("error") or "The slide did not render")[:2000])
        source = self.reference(inside(self.deck, scene["source"]["file"]), "manimble.source")
        frames = [self.reference(inside(self.cache, stop["png"]), "manimble.preview")
                  for stop in scene["stops"]]
        # The engine renders every stop as a background plus one image per
        # object. Shipping both lets the editor move a layer without waiting
        # for a server render; `png` stays as the exact composite for clients
        # that only show a picture.
        stops = []
        for index, stop in enumerate(scene["stops"]):
            layers = {"bg": self.reference(inside(self.cache, stop["bg"]), "manimble.preview")
                      if stop.get("bg") else frames[index],
                      "sprites": [{"oid": str(sprite["oid"]), "x": sprite["x"], "y": sprite["y"],
                                   "w": sprite["w"], "h": sprite["h"],
                                   "image": self.reference(inside(self.cache, sprite["file"]), "manimble.preview")}
                                  for sprite in stop.get("sprites") or []]}
            stops.append({"visible": stop["visible"], **layers})
        objects = {oid: {key: info[key] for key in
                          ("kind", "value", "fontSize", "font", "weight", "slant", "color", "rotation", "dims", "group",
                          "format", "loc", "textOk", "shape", "follows") if key in info}
                   for oid, info in scene["objects"].items()}
        return success({"scene": name, "size": scene["size"], "frame": scene["frame"],
                        "builds": len(scene["stops"]),
                        "stops": stops,
                        "objects": objects, "source": source, "text": scene["source"]["text"],
                        "notes": scene.get("notes") or "", "buildNotes": scene.get("buildNotes") or [],
                        "altText": scene.get("altText") or "",
                        "frames": frames, "revision": self.deck_revision()}, [source, *frames])

    def object_target(self, document, target):
        """Validate a delegated reference against the bound deck."""
        if not isinstance(document, dict) or document.get("type") != "manimble.deck" \
                or document.get("uri") != self.document["uri"]:
            raise ProtocolError("invalid_target", "This reference is not the bound Manimble deck")
        if not isinstance(target, dict):
            raise ProtocolError("invalid_target", "Missing object reference")
        scene, oid, ref = split_object_uri(target.get("uri"))
        expected = "manimble.element" if oid is not None else "manimble.slide"
        if target.get("type") != expected:
            raise ProtocolError("invalid_target", "Object type does not match its reference")
        return scene, oid, ref, {"uri": object_uri(scene, oid, ref), "type": expected,
                                 "revision": self.deck_revision()}

    def object_scene(self, scene):
        data = self.engine.request("scene", name=scene, timeout=120)
        if data.get("status") != "ready":
            raise ProtocolError("target_missing", str(data.get("error") or "The slide is unavailable")[:500])
        return data

    # -- object identity -----------------------------------------------------
    # An engine oid is an object's place in its slide's creation order, so an
    # object inserted above it renames it. Bindings therefore remember the
    # source line that makes the object, and follow it on every read.

    def anchors(self, data):
        """{anchor: oid} where the anchor names one creation line in the slide."""
        source = data.get("source") or {}
        rows = str(source.get("text") or "").splitlines()
        start = int(source.get("start") or 0)
        found, seen = {}, {}
        for oid, info in (data.get("objects") or {}).items():
            file, _, line = str(info.get("loc") or "").rpartition(":")
            index = int(line) - start if line.isdigit() else -1
            if not 0 <= index < len(rows):
                continue
            code = rows[index].strip()
            if not code:
                continue
            base = hashlib.sha256(f"{info.get('kind')}|{file}|{code}".encode()).hexdigest()[:12]
            seen[base] = seen.get(base, -1) + 1
            found[f"{base}-{seen[base]}"] = str(oid)
        return found

    def anchor_of(self, data, oid):
        return next((token for token, item in self.anchors(data).items() if item == str(oid)), None)

    def binding_file(self):
        return self.cache / ANCHORS

    def bindings(self):
        try:
            return json.loads(self.binding_file().read_text())
        except (OSError, ValueError):
            return {}

    def remember(self, ref, token):
        with ANCHOR_LOCK:
            rows = self.bindings()
            if token is None:
                if rows.pop(ref, None) is None:
                    return
            else:
                if rows.get(ref) == token:
                    return
                rows[ref] = token
            path = self.binding_file()
            temporary = path.with_suffix(".tmp")
            temporary.write_text(json.dumps(rows))
            os.replace(temporary, path)

    def bind(self, scene, data, oid):
        token = self.anchor_of(data, oid)
        if token is None:
            raise ProtocolError("target_missing", "That element has no source line to identify it")
        ref = secrets.token_hex(8)
        self.remember(ref, token)
        return ref, object_uri(scene, oid, ref)

    def follow(self, scene, data, oid, ref):
        """The bound object's current oid; fails closed instead of guessing."""
        token = self.bindings().get(ref)
        if token is None:
            raise ProtocolError("target_missing", "This object binding expired; select the object again")
        found = self.anchors(data).get(token)
        if found is None:
            raise ProtocolError("target_missing", "The bound object was rewritten or removed; select it again")
        return found

    @staticmethod
    def brief_object(scene, oid, info):
        return {"uri": object_uri(scene, oid), "type": "manimble.element", "oid": str(oid),
                "kind": info.get("kind"), "value": str(info.get("value") or "")[:100]}

    def object_resolve(self, args):
        scene, oid, _, target = self.object_target(args["document"], args["target"])
        if oid is None:
            # The deck's scene list is enough; no render is needed to prove it exists.
            names = {item["name"] for item in self.engine.request("state", timeout=30)["scenes"]}
            if scene not in names:
                raise ProtocolError("target_missing", "That slide is not in this deck")
            label = scene
        else:
            data = self.object_scene(scene)
            info = (data.get("objects") or {}).get(oid)
            if info is None:
                raise ProtocolError("target_missing", "That element is not on this slide")
            ref, uri = self.bind(scene, data, oid)
            target = {**target, "uri": uri}
            label = str(info.get("value") or info.get("kind") or oid)[:120]
        return success({"document": {**self.document, "revision": target["revision"]},
                        "object": target, "label": label})

    def object_context(self, args):
        scene, oid, ref, target = self.object_target(args["document"], args["target"])
        data = self.object_scene(scene)
        objects = data.get("objects") or {}
        if oid is not None:
            if not ref:
                raise ProtocolError("invalid_target", "This element has no binding; resolve it again")
            oid = self.follow(scene, data, oid, ref)
            target = {**target, "uri": object_uri(scene, oid, ref)}
        # Bound the outline: the host caps the whole context at 8 KiB.
        outline = [self.brief_object(scene, item, info) for item, info in list(objects.items())[:24]]
        summary = {"slide": scene, "builds": len(data.get("stops") or []), "objects": outline,
                   "notes": str(data.get("notes") or "")[:300]}
        if oid is not None:
            summary["selected"] = self.brief_object(scene, oid, objects[oid])
        source = self.reference(inside(self.deck, data["source"]["file"]), "manimble.source")
        return success({"contextRef": target, "summary": summary}, [source])

    def object_edit(self, args, context, control):
        scene, bound_oid, ref, _ = self.object_target(args.pop("document"), args.pop("target"))
        pinned = (context.get("contextRef") or {}).get("revision")
        if not isinstance(pinned, str) or not pinned:
            raise ProtocolError("CONTEXT_UNAVAILABLE", "Read the object before editing it")
        if bound_oid is not None:
            if not ref:
                raise ProtocolError("invalid_target", "This element has no binding; resolve it again")
            # A bound element cannot be redirected by a model-supplied oid.
            oid = self.follow(scene, self.object_scene(scene), bound_oid, ref)
            args.pop("oid", None)
        else:
            oid = args.pop("oid", None)
            if oid is None:
                raise ProtocolError("invalid_target", "Name the element to edit with oid")
            oid = str(oid)
        op = args.pop("op", None)
        if not op:
            raise ProtocolError("invalid_target", "Missing edit operation")
        payload = {"scene": scene, "oid": oid, "op": op,
                   **{key: value for key, value in args.items() if value is not None},
                   "expected": pinned}
        result = self.write("edit", payload, control)
        if bound_oid is not None and result.get("ok"):
            # The edit rewrote this object's line; remember its new anchor.
            self.remember(ref, self.anchor_of(self.object_scene(scene), oid))
        return result


    def foreground_call(self, tool, args, context, control):
        if tool == 'image_upload':
            return self.image_upload(args, control)
        if tool == "state":
            return self.state()
        if tool == "object_resolve":
            return self.object_resolve(args)
        if tool == "object_context":
            return self.object_context(args)
        if tool == "object_edit":
            return self.object_edit(args, context, control)
        if tool == "scene":
            return self.scene(args["scene"], control)
        if tool in ("slide", "insert", "edit", "undo", "redo"):
            return self.write(tool, args, control)
        if tool == "notes":
            return self.write("notes", {**args, "op": "set"}, control)
        if tool == "copy":
            scene = self.engine.request("copy", scene=args["scene"], stop=int(args.get("stop") or 0),
                                        oids=[str(oid) for oid in args.get("oids") or []])
            if not scene.get("ok"):
                raise ProtocolError("COPY_FAILED", str(scene.get("error") or "Copy refused")[:2000])
            # pictures stay in the engine: only code travels, so a paste costs no upload
            items = [{key: value for key, value in item.items() if key != "pictures"}
                     for item in scene.get("items") or []]
            return success({"items": items, "file": scene.get("file")})
        if tool == "render":
            control.progress(f"Rendering {args['scene']}")
            scene = self.engine.request("scene", name=args["scene"], control=control)
            if scene.get("status") != "ready" or not scene.get("stops"):
                code = "CANCELLED" if scene.get("status") == "cancelled" else "RENDER_FAILED"
                raise ProtocolError(code, str(scene.get("error") or "No Manimble frames were produced")[:2000])
            source = self.reference(inside(self.deck, scene["source"]["file"]), "manimble.source")
            frames = [self.reference(inside(self.cache, stop["png"]), "manimble.preview") for stop in scene["stops"]]
            data = {"scene": args["scene"], "source": source, "text": scene["source"]["text"], "frames": frames}
            # `include` lets an agent ask for the source alone instead of
            # paying for frames it will not use.
            if args.get("include"):
                keep = set(args["include"]) | {"scene", "source"}
                data = {key: value for key, value in data.items() if key in keep}
            return success(data, [source, *frames])
        if tool == "edit_source":
            source = args["source"]
            path = inside(self.deck, from_uri(self.workspace, source["uri"]))
            before = revision(path)
            if before != source["revision"]:
                raise ProtocolError("STALE_REVISION", "Slide source changed; reload before editing")
            payload = {key: args[key] for key in ("expectedText", "text", "edits") if key in args}
            if "expectedText" not in payload and "expected" in args:
                payload["expectedText"] = args["expected"]
            try:
                result = self.engine.request("edit_source", scene=args["scene"], file=path.relative_to(self.deck).as_posix(),
                                             control=control, **payload)
                error = None
                if result.get("error") or not result.get("ok"):
                    error = ProtocolError("EDIT_FAILED", str(result.get("error") or "Edit refused")[:2000])
            except ProtocolError as caught:
                error = caught
            ref = self.reference(path, "manimble.source")
            changes = [{"uri": ref["uri"], "beforeRevision": before, "afterRevision": ref["revision"]}] if ref["revision"] != before else []
            return failure(error, [ref], changes=changes) if error else success({"source": ref}, [ref], changes=changes)
        if tool == "export" and args.get("format") == "pptx":
            call_dir = hashlib.sha256(context["callId"].encode()).hexdigest()
            output = inside(self.workspace, f".gewu/outputs/{call_dir}")
            output.mkdir(parents=True, exist_ok=False)
            path = output / "deck.pptx"
            control.progress("Exporting deck to PowerPoint")
            exported = self.engine.export(path, control, args)
            with zipfile.ZipFile(path) as pptx:
                if "ppt/presentation.xml" not in pptx.namelist():
                    raise ProtocolError("EXPORT_FAILED", "Manimble did not write a readable presentation")
            return success({"format": "pptx", "fonts": (exported or {}).get("fonts") or []},
                           [self.reference(path.resolve(), "manimble.pptx")])
        raise ProtocolError("INVALID_CALL", "Unsupported Manimble tool")

    def clear_upload(self):
        if self.upload:
            self.upload['path'].unlink(missing_ok=True)
            self.upload = None

    def image_asset(self, asset_id):
        if not isinstance(asset_id, str) or not re.fullmatch(r'[0-9a-f]{64}\.(png|jpg)', asset_id):
            raise ProtocolError('INVALID_IMAGE', 'Unknown image asset; upload the image again')
        folder = self.deck / '.manimble-assets'
        path = folder / asset_id
        if folder.is_symlink() or path.is_symlink() or not path.is_file() or not path.resolve().is_relative_to(self.deck):
            raise ProtocolError('INVALID_IMAGE', 'Image asset is unavailable; upload the image again')
        if revision(path) != asset_id.split('.')[0]:
            raise ProtocolError('INVALID_IMAGE', 'Image asset changed; upload the image again')
        return path

    def image_upload(self, args, control):
        total, offset = args.get('totalBytes'), args.get('offset')
        mime, encoded = args.get('mimeType'), args.get('contentBase64')
        if type(total) is not int or not 0 < total <= 20 * 1024 * 1024:
            raise ProtocolError('IMAGE_TOO_LARGE', 'Images must be at most 20 MiB; choose a smaller image')
        if mime not in ('image/png', 'image/jpeg') or not isinstance(encoded, str):
            raise ProtocolError('INVALID_IMAGE', 'Choose a PNG or JPEG image')
        if len(encoded) > 349528:
            raise ProtocolError('IMAGE_TOO_LARGE', 'Upload chunks must be at most 256 KiB; paste again')
        try:
            blob = base64.b64decode(encoded, validate=True)
        except ValueError as error:
            raise ProtocolError('INVALID_IMAGE', 'Invalid image bytes; paste again') from error
        if not blob or len(blob) > 256 * 1024:
            raise ProtocolError('IMAGE_TOO_LARGE', 'Upload chunks must contain 1–256 KiB; paste again')
        if type(offset) is not int or offset < 0 or offset + len(blob) > total:
            raise ProtocolError('UPLOAD_OFFSET', 'Invalid upload window; paste again')
        now = time.monotonic()
        if self.upload and now - self.upload['updated'] > 600:
            self.clear_upload()
        if not args.get('uploadId'):
            if offset != 0:
                raise ProtocolError('UPLOAD_OFFSET', 'New image uploads must start at offset 0')
            self.clear_upload()
            handle, path = tempfile.mkstemp(prefix='image-upload-', dir=self.cache)
            os.close(handle)
            self.upload = dict(id=secrets.token_hex(16), path=Path(path), offset=0, total=total, mime=mime, updated=now)
        upload = self.upload
        if not upload or args.get('uploadId', upload['id']) != upload['id']:
            raise ProtocolError('UPLOAD_EXPIRED', 'Image upload expired; paste the image again')
        if offset != upload['offset'] or total != upload['total'] or mime != upload['mime']:
            raise ProtocolError('UPLOAD_OFFSET', f"Expected offset {upload['offset']}; paste again to restart")
        with upload['path'].open('ab') as stream:
            stream.write(blob)
        upload['offset'] += len(blob)
        upload['updated'] = now
        data = dict(uploadId=upload['id'], nextOffset=upload['offset'], complete=upload['offset'] == total)
        if not data['complete']:
            return success(data)
        try:
            check = subprocess.run([str(self.python), '-c',
                'import json,sys,warnings; from PIL import Image; '
                'warnings.simplefilter("error", Image.DecompressionBombWarning); '
                'im=Image.open(sys.argv[1]); w,h=im.size; '
                'assert w*h<=40000000, "Image exceeds 40 megapixels"; '
                'assert im.format in ("PNG","JPEG"), "Expected PNG/JPEG"; '
                'fmt=im.format; im.verify(); im=Image.open(sys.argv[1]); im.load(); '
                'print(json.dumps(dict(width=w,height=h,mime="image/png" if fmt=="PNG" else "image/jpeg")))',
                str(upload['path'])], capture_output=True, text=True, timeout=30, check=False)
            if check.returncode:
                raise ProtocolError('INVALID_IMAGE', 'Image is damaged or exceeds 40 megapixels; choose a valid PNG/JPEG')
            info = json.loads(check.stdout)
            if info['mime'] != mime:
                raise ProtocolError('INVALID_IMAGE', 'Image format does not match its MIME type; choose a PNG/JPEG')
            if control.cancelled.is_set():
                raise ProtocolError('CANCELLED', 'Image upload cancelled; paste again to retry')
            folder = self.deck / '.manimble-assets'
            if folder.is_symlink() or not folder.resolve().is_relative_to(self.deck):
                raise ProtocolError('INVALID_PATH', 'Image assets must remain inside the deck')
            folder.mkdir(exist_ok=True)
            asset_id = revision(upload['path']) + ('.png' if mime == 'image/png' else '.jpg')
            asset = folder / asset_id
            created = False
            handle, stage = tempfile.mkstemp(prefix='.image-', dir=folder)
            try:
                with os.fdopen(handle, 'wb') as dest, upload['path'].open('rb') as src:
                    shutil.copyfileobj(src, dest)
                try:
                    os.link(stage, asset)
                    created = True
                except FileExistsError:
                    self.image_asset(asset_id)
            finally:
                Path(stage).unlink(missing_ok=True)
            # shortcut: retain unreferenced assets for redo, add GC only with history-aware reachability.
            ref = self.reference(asset, 'manimble.image')
            changes = [{'uri':ref['uri'], 'beforeRevision':None, 'afterRevision':ref['revision']}] if created else []
            return success({**data, 'assetId':asset_id, 'width':info['width'], 'height':info['height']}, [ref], changes=changes)
        except subprocess.TimeoutExpired as error:
            raise ProtocolError('INVALID_IMAGE', 'Image validation timed out; choose a smaller image') from error
        finally:
            self.clear_upload()


if __name__ == "__main__":
    adapter = Adapter()
    try:
        serve(activate=adapter.activate, call=adapter.call, resolve=adapter.resolve, deactivate=adapter.deactivate)
    finally:
        adapter.deactivate({})
