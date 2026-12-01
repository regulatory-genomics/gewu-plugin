"""Export the deck to PowerPoint (.pptx) and Keynote (.key).

PowerPoint: one slide per build (or per slide). In *editable* mode the text stays real, editable text boxes in the
original font, size and colour; everything else (backdrop, formulas, images, shapes, lines) is placed as pictures at
their exact positions. In *pictures* mode each page is the exact rendered frame.

Keynote: the .pptx is opened in Keynote through AppleScript and saved as a .key document."""

from __future__ import annotations

import math
import os
import subprocess
import tempfile
from pathlib import Path


class ExportError(RuntimeError):
    """A text cannot be exported as it looks; say which, never approximate it silently."""


def ensure_keynote_running() -> None:
    """Start Keynote through LaunchServices (Apple Events alone cannot launch it from a background process)."""
    import time
    if subprocess.run(["pgrep", "-x", "Keynote"], capture_output=True).returncode == 0:
        return
    subprocess.run(["open", "-g", "-a", "Keynote"], capture_output=True)
    for _ in range(60):
        if subprocess.run(["pgrep", "-x", "Keynote"], capture_output=True).returncode == 0:
            break
        time.sleep(0.5)
    time.sleep(2.5)


def _hex(c: str | None):
    from pptx.dml.color import RGBColor
    c = (c or "#FFFFFF").lstrip("#")
    if len(c) != 6:
        c = "FFFFFF"
    return RGBColor(int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16))


def _exact_line_spacing(paragraph, points: float) -> None:
    """Line height in points.

    python-pptx writes the Length object into `a:spcPts/@val`, which wants hundredths of a
    point, so `paragraph.line_spacing = Pt(x)` raises as soon as x is not tiny."""
    from pptx.oxml.ns import qn
    pPr = paragraph._p.get_or_add_pPr()
    for old in pPr.findall(qn("a:lnSpc")):
        pPr.remove(old)
    lnSpc = pPr.makeelement(qn("a:lnSpc"), {})
    lnSpc.append(lnSpc.makeelement(qn("a:spcPts"), {"val": str(max(1, int(round(points * 100))))}))
    pPr.insert(0, lnSpc)


def _align(value, PP_ALIGN):
    return {"center": PP_ALIGN.CENTER, "right": PP_ALIGN.RIGHT}.get(
        str(value or "left").lower(), PP_ALIGN.LEFT)


def _runs(value: str, styles: dict) -> list[list[tuple]]:
    """The text split into paragraphs and style runs.

    Manim keeps colours and bold/italic as character ranges; PowerPoint needs one run per
    style and a paragraph per line, so the alignment of the slide survives."""
    length = len(value)
    colour = [styles.get("color")] * length
    bold = [False] * length
    italic = [False] * length
    for start, end, value_colour in styles.get("colors") or []:
        for i in range(max(0, start), min(length, end)):
            colour[i] = value_colour
    for start, end in styles.get("bold") or []:
        for i in range(max(0, start), min(length, end)):
            bold[i] = True
    for start, end in styles.get("italic") or []:
        for i in range(max(0, start), min(length, end)):
            italic[i] = True

    paragraphs: list[list[tuple]] = [[]]
    for i, char in enumerate(value):
        if char == "\n":
            paragraphs.append([])
            continue
        run = (colour[i], bold[i], italic[i])
        last = paragraphs[-1]
        if last and last[-1][0] == run:
            last[-1] = (run, last[-1][1] + char)
        else:
            last.append((run, char))
    return [[(text, *run) for run, text in paragraph] for paragraph in paragraphs]


def _link_run(run, url: str) -> None:
    """Make a run open `url` when clicked in the show, drawn as in Manimble: in the run's own colour rather than
    the theme's hyperlink colour (PowerPoint 2019+ honours the hlinkClr extension; older versions ignore it), and
    without the automatic underline."""
    from pptx.oxml.ns import qn
    from lxml import etree
    run.hyperlink.address = url
    rPr = run._r.find(qn("a:rPr"))
    rPr.set("u", "none")                # an underline in Manimble is a line of its own, exported with the rest
    hl = rPr.find(qn("a:hlinkClick"))
    ext_lst = etree.SubElement(hl, qn("a:extLst"))
    ext = etree.SubElement(ext_lst, qn("a:ext"), uri="{A12FA001-AC4F-418D-AE19-62706E023703}")
    clr = etree.SubElement(ext, "{http://schemas.microsoft.com/office/drawing/2018/hyperlinkcolor}hlinkClr",
                           nsmap={"ahyp": "http://schemas.microsoft.com/office/drawing/2018/hyperlinkcolor"})
    clr.set("val", "tx")


def build_pptx(app, path: str, builds: bool = False, editable: bool = True, progress=None) -> dict:
    try:
        from pptx import Presentation
        from pptx.enum.text import MSO_ANCHOR, MSO_AUTO_SIZE, PP_ALIGN
        from pptx.enum.shapes import MSO_SHAPE
        from pptx.util import Emu, Pt
    except ImportError:
        return {"ok": False, "error": "python-pptx is not installed in the Python environment Manimble uses "
                                      "(pip install python-pptx)."}
    prs = Presentation()
    blank = prs.slide_layouts[6]
    fonts: set[str] = set()
    scenes = app.visible_scenes()
    total = len(scenes)
    first = True
    for si, s in enumerate(scenes):
        if progress:
            progress(si, total, s["name"])
        sc = app.api_scene(s["name"], check_cancel=app.check_cancel)
        if sc.get("status") != "ready":
            return {"ok": False, "error": f"{s['name']} does not render: {str(sc.get('error', ''))[-300:]}"}
        if sc.get("optimistic"):
            # an edit's local preview is not a render: exporting it would ship a guess
            return {"ok": False, "error": f"{s['name']} is still being verified; export again once it is saved"}
        pw, ph = sc["size"]
        if first:
            prs.slide_width, prs.slide_height = Emu(12192000), Emu(int(12192000 * ph / pw))
            first = False
        k = 12192000 / pw                                   # EMU per frame pixel
        # Manim draws a font_size em as font_size/72 frame units (Pango points scaled into the
        # frame), so the point size follows from the slide's own width, not from a font constant.
        pt_per_unit = prs.slide_width / 12700 / sc["frame"][0] / 72
        stops = sc["stops"] if builds else sc["stops"][-1:]
        alt = sc.get("altText") or ""
        for build, st in enumerate(stops, 1):
            slide = prs.slides.add_slide(blank)
            if not editable:
                pic = slide.shapes.add_picture(st["png"], 0, 0, prs.slide_width, prs.slide_height)
                if alt:                                     # the whole slide is this picture: read its alt text aloud
                    pic._element.nvPicPr.cNvPr.set("descr", alt)
                # linked text is part of the picture: an invisible box over each one opens its link
                for x0, x1, y0, y1, url in app._stop_links(sc, st):
                    W, H = prs.slide_width, prs.slide_height
                    hot = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Emu(int(x0 * W)), Emu(int(y0 * H)),
                                                 Emu(max(1, int((x1 - x0) * W))), Emu(max(1, int((y1 - y0) * H))))
                    hot.fill.background()
                    hot.line.fill.background()
                    hot.shadow.inherit = False
                    hot.click_action.hyperlink.address = url
                continue
            bg = slide.shapes.add_picture(st["bg"], 0, 0, prs.slide_width, prs.slide_height)
            if alt:
                bg._element.nvPicPr.cNvPr.set("descr", alt)
            vis = {int(v[0]): v for v in st["visible"]}
            texts = st.get("texts") or {}
            for sp in st["sprites"]:
                oid = sp["oid"]
                obj = sc["objects"].get(str(oid), {})
                v = vis.get(oid)
                url = (obj.get("format") or {}).get("link")
                if obj.get("kind") == "text" and v is not None and obj.get("value"):
                    decor = obj.get("decorations") or {}
                    marked = [name for name in ("underline", "strike", "highlight")
                              if decor.get(name) or (obj.get("format") or {}).get(name)]
                    if marked:
                        # drawn on the slide, not a text setting we carry over: say so instead of losing it
                        raise ExportError(
                            f"{s['name']} build {build}: text {obj.get('value', '')!r} has "
                            f"{', '.join(sorted(set(marked)))} drawn on the slide and cannot keep it as editable "
                            f"text. Export pictures instead (editableText: false).")
                    laid = texts.get(str(oid))
                    if not laid:
                        raise ExportError(f"{s['name']} build {build}: text {obj.get('value', '')!r} has no "
                                          f"layout; render the slide again")
                    if laid.get("error"):
                        raise ExportError(f"{s['name']} build {build}: text "
                                          f"{obj.get('value', '')!r} cannot be exported as editable text: "
                                          f"{laid['error']}. Export pictures instead (editableText: false).")
                    box = slide.shapes.add_textbox(
                        Emu(int(laid["box"][0] * k)), Emu(int(laid["box"][1] * k)),
                        Emu(max(1, int((laid["box"][2] - laid["box"][0]) * k))),
                        Emu(max(1, int((laid["box"][3] - laid["box"][1]) * k))))
                    tf = box.text_frame
                    tf.margin_left = tf.margin_right = tf.margin_top = tf.margin_bottom = 0
                    tf.word_wrap = False
                    tf.auto_size = MSO_AUTO_SIZE.NONE
                    tf.vertical_anchor = MSO_ANCHOR.MIDDLE
                    size_pt = Pt(max(1.0, round(laid["fontSize"] * pt_per_unit, 2)))
                    spacing = (obj.get("format") or {}).get("lineSpacing")
                    # manim spaces lines by (1 + line_spacing) ems: an exact point height keeps the
                    # line positions instead of PowerPoint's own single spacing.
                    line_pt = laid["fontSize"] * pt_per_unit * (1 + (0.3 if spacing is None else spacing))
                    align = _align((obj.get("format") or {}).get("align"), PP_ALIGN)
                    for li, runs in enumerate(_runs(str(laid.get("value") or ""), laid)):
                        para = tf.paragraphs[0] if li == 0 else tf.add_paragraph()
                        para.alignment = align
                        _exact_line_spacing(para, line_pt)
                        for text, colour, bold, italic in runs:
                            run = para.add_run()
                            run.text = text
                            f = run.font
                            if laid.get("font"):
                                f.name = laid["font"]
                                fonts.add(laid["font"])
                            f.size = size_pt
                            f.bold = bold
                            f.italic = italic
                            f.color.rgb = _hex(colour)
                            if url:
                                _link_run(run, url)
                    if abs(laid["rotation"]) > 1e-6:
                        # manim turns counter-clockwise, PowerPoint clockwise
                        box.rotation = round(-math.degrees(laid["rotation"]), 2) % 360
                else:
                    pic = slide.shapes.add_picture(sp["file"], Emu(int(sp["x"] * k)), Emu(int(sp["y"] * k)),
                                                   Emu(int(sp["w"] * k)), Emu(int(sp["h"] * k)))
                    if url:                                 # a linked formula: the picture opens the link
                        pic.click_action.hyperlink.address = url
    prs.save(path)
    return {"ok": True, "path": path, "slides": len(prs.slides), "fonts": sorted(fonts)}


def pptx_to_keynote(pptx_path: str, key_path: str) -> dict:
    """Open the .pptx in Keynote and save it as a Keynote document."""
    if not Path("/Applications/Keynote.app").exists():
        return {"ok": False, "error": "Keynote is not installed; open the exported .pptx in Keynote instead."}
    ensure_keynote_running()
    script = f'''
    set src to POSIX file "{pptx_path}"
    set dst to POSIX file "{key_path}"
    tell application "Keynote"
        activate
        set d to open src
        delay 2
        save d in dst
        close d saving no
    end tell
    '''
    try:
        r = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=240)
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "Keynote did not respond (a dialog may be waiting in Keynote)."}
    if r.returncode != 0 or not Path(key_path).exists():
        return {"ok": False, "error": "Keynote could not save the file: " + (r.stderr or r.stdout).strip()[-300:]}
    return {"ok": True, "path": key_path}
