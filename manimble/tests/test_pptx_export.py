"""Editable PowerPoint export: what it keeps, and what it refuses.

The unit cases need no engine. The engine cases run against a fixture whose text carries
the shapes the old exporter lost: mixed character styles, a paragraph alignment, line
spacing, rotation and a later scale."""

import importlib.util
import os
from pathlib import Path
import re
import shutil
import tempfile
import threading
import unittest
from types import SimpleNamespace
import zipfile

PLUGIN = Path(__file__).resolve().parents[1]


def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, PLUGIN / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


export = load("manimble_export", "engine/manimble/export.py")


class Runs(unittest.TestCase):
    def test_splits_where_a_character_style_changes(self):
        runs = export._runs("Red BOLD italic", {
            "color": "#FFFFFF",
            "colors": [[0, 3, "#FC6255"]],
            "bold": [[4, 8]],
            "italic": [[9, 15]],
        })
        self.assertEqual(1, len(runs))
        self.assertEqual([("Red", "#FC6255", False, False), (" ", "#FFFFFF", False, False),
                          ("BOLD", "#FFFFFF", True, False), (" ", "#FFFFFF", False, False),
                          ("italic", "#FFFFFF", False, True)], runs[0])

    def test_keeps_overlapping_styles_and_blank_lines(self):
        runs = export._runs("ab\n\ncd", {"colors": [[0, 6, "#FF0000"]], "bold": [[0, 2]],
                                         "italic": [[0, 6]]})
        self.assertEqual([("ab", "#FF0000", True, True)], runs[0])
        self.assertEqual([], runs[1], "an empty line stays an empty paragraph")
        self.assertEqual([("cd", "#FF0000", False, True)], runs[2])

    def test_text_without_styles_is_one_run(self):
        self.assertEqual([[("plain", None, False, False)]], export._runs("plain", {}))


class Spacing(unittest.TestCase):
    def test_writes_hundredths_of_a_point(self):
        from pptx import Presentation
        from pptx.util import Emu
        presentation = Presentation()
        slide = presentation.slides.add_slide(presentation.slide_layouts[6])
        paragraph = slide.shapes.add_textbox(Emu(0), Emu(0), Emu(1), Emu(1)).text_frame.paragraphs[0]
        export._exact_line_spacing(paragraph, 75.9375)
        self.assertIn('spcPts val="7594"', paragraph._p.xml)


class RealEngine(unittest.TestCase):
    """The exporter, against the fixture that the old code flattened."""

    def setUp(self):
        python = os.environ.get("MANIMBLE_ENGINE_PYTHON")
        if not python:
            if os.environ.get("MANIMBLE_REQUIRE_REAL"):
                self.fail("MANIMBLE_ENGINE_PYTHON must be set")
            self.skipTest("Manimble engine Python not configured")
        self.adapter = load("manimble_adapter", "adapter.py")
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.workspace = Path(temp.name)
        shutil.copytree(PLUGIN / "fixtures/pptx-fidelity", self.workspace / "deck")
        self.instance = self.adapter.Adapter()
        self.addCleanup(self.instance.deactivate, {})
        self.instance.activate({
            "workspaceRoot": str(self.workspace),
            "bindingResource": {"uri": "workspace:///deck", "type": "manimble.deck"},
            "settings": {"python": python,
                         "engineRoot": os.environ.get("MANIMBLE_ENGINE_ROOT", str(PLUGIN / "engine"))},
        })

    def call(self, tool, **args):
        control = SimpleNamespace(cancelled=threading.Event(), progress=lambda *_: None)
        result = self.instance.call(tool, args, {"callId": "fidelity-" + tool}, control)
        self.assertTrue(result["ok"], result)
        return result

    def export(self, editable=True):
        result = self.call("export", format="pptx", builds=True, editableText=editable)
        path = self.instance.resolve(result["resources"][0])["path"]
        return Path(path), result

    def texts(self):
        """The exported text shapes by their value."""
        from pptx import Presentation
        path, _ = self.export()
        self.addCleanup(lambda: path.unlink(missing_ok=True))
        return {shape.text: shape for shape in Presentation(path).slides[0].shapes
                if shape.has_text_frame and shape.text}

    def test_styles_alignment_spacing_rotation_and_size(self):
        self.call("scene", scene="Fidelity")
        shapes = self.texts()
        from pptx.enum.text import PP_ALIGN

        paragraph = shapes["Left aligned longer line\nShort"]
        self.assertEqual([PP_ALIGN.LEFT] * 2, [p.alignment for p in paragraph.text_frame.paragraphs])
        self.assertIn('spcPts val="7594"', paragraph.text_frame.paragraphs[0]._p.xml,
                      "line_spacing 1.7 stays an exact height")

        rich = shapes["Red BOLD italic"].text_frame.paragraphs[0].runs
        self.assertEqual(["Red", " ", "BOLD", " ", "italic"], [r.text for r in rich])
        self.assertEqual("FC6255", str(rich[0].font.color.rgb))
        self.assertEqual([False, False, True, False, False], [bool(r.font.bold) for r in rich])
        self.assertEqual([False, False, False, False, True], [bool(r.font.italic) for r in rich])
        self.assertTrue(all(r.font.name == "DejaVu Sans" for r in rich))

        turned = shapes["Rotated 30 degrees"]
        self.assertAlmostEqual(330.0, turned.rotation % 360, delta=0.01)
        # 28y font size -> 26.25 pt: rotating must not inflate it
        self.assertAlmostEqual(26.25, turned.text_frame.paragraphs[0].runs[0].font.size.pt, delta=0.05)
        self.assertAlmostEqual(37.5, shapes["Scaled twice"].text_frame.paragraphs[0].runs[0].font.size.pt, delta=0.05)

    def test_no_autofit_wrap_or_padding(self):
        from pptx.enum.text import MSO_AUTO_SIZE
        self.call("scene", scene="Fidelity")
        for shape in self.texts().values():
            frame = shape.text_frame
            self.assertFalse(frame.word_wrap)
            self.assertEqual(MSO_AUTO_SIZE.NONE, frame.auto_size,
                             "PowerPoint may not shrink or grow the text")
            self.assertEqual([0, 0, 0, 0], [frame.margin_left, frame.margin_right,
                                            frame.margin_top, frame.margin_bottom])

    def test_reports_the_fonts_the_file_needs(self):
        self.call("scene", scene="Fidelity")
        _, result = self.export()
        self.assertIn("DejaVu Sans", result["data"]["fonts"])

    def test_pictures_mode_is_the_exact_render(self):
        self.call("scene", scene="Fidelity")
        scene = self.instance.engine.request("scene", name="Fidelity")
        path, _ = self.export(editable=False)
        self.addCleanup(lambda: path.unlink(missing_ok=True))
        from pptx import Presentation
        shapes = Presentation(path).slides[0].shapes
        self.assertEqual(1, len(shapes))
        self.assertEqual(Path(scene["stops"][0]["png"]).read_bytes(), shapes[0].image.blob)

    def test_notes_round_trip(self):
        deck = self.workspace / "deck/slides.py"
        deck.write_text(deck.read_text().replace(
            "def construct(self):",
            'def construct(self):\n        self.next_slide(notes="Existing note")  # manimble notes'))
        self.assertEqual("Existing note", self.call("scene", scene="Fidelity")["data"]["notes"])

        self.call("notes", scene="Fidelity", text="Written from the panel")
        self.assertIn("Written from the panel", deck.read_text())
        self.assertEqual("Written from the panel", self.call("scene", scene="Fidelity")["data"]["notes"])
        self.call("undo")
        self.assertEqual("Existing note", self.call("scene", scene="Fidelity")["data"]["notes"])

    def test_drawn_text_decoration_is_refused_not_lost(self):
        self.call("scene", scene="Fidelity")
        scene = self.instance.engine.request("scene", name="Fidelity")
        marked = {key: dict(value) for key, value in scene["objects"].items()}
        for value in marked.values():
            if value["kind"] == "text":
                value["decorations"] = {"highlight": [[0, 2]]}
                break

        class App:
            def visible_scenes(self):
                return [{"name": "Fidelity"}]

            def api_scene(self, name, check_cancel=None):
                return dict(scene, status="ready", objects=marked)

            def check_cancel(self):
                pass

            def _stop_links(self, scene, stop):
                return []

        with self.assertRaisesRegex(export.ExportError, "highlight"):
            export.build_pptx(App(), str(self.workspace / "marked.pptx"), builds=True, editable=True)
        self.assertFalse((self.workspace / "marked.pptx").exists())

    def test_unsupported_text_is_refused_not_rasterized(self):
        self.call("scene", scene="Fidelity")
        scene = self.instance.engine.request("scene", name="Fidelity")
        broken = dict(scene["stops"][0], texts={})

        class App:
            def visible_scenes(self):
                return [{"name": "Fidelity"}]

            def api_scene(self, name, check_cancel=None):
                return dict(scene, status="ready", stops=[broken])

            def check_cancel(self):
                pass

            def _stop_links(self, scene, stop):
                return []

        with self.assertRaisesRegex(export.ExportError, "has no layout"):
            export.build_pptx(App(), str(self.workspace / "refused.pptx"), builds=True, editable=True)
        self.assertFalse((self.workspace / "refused.pptx").exists())


if __name__ == "__main__":
    unittest.main()
