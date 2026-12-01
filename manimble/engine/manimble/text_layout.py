"""Measure a text object the way the exporter needs it: real rotation, uniform scale and
an unrotated box.

The exporter used to read Manim's ``Text.font_size`` property, which divides the object's
axis-aligned height by its height at construction: rotating a line changed its apparent
size, so a 28-size text exported as 144.6 pt. These helpers compare the glyph points kept
from construction with the points at a build and fit the affine transform between them,
which gives rotation and scale independently of the bounding box.

Everything here is read-only and reports ``{"error": ...}`` instead of guessing when the
geometry cannot be expressed as translate + rotate + uniform scale.
"""

from __future__ import annotations

import math

import numpy as np

# A text can carry thousands of curve points; a few hundred spread over the string pin the
# transform just as well and keep the reference snapshot small.
MAX_POINTS = 240


def reference_points(mobject):
    """The points a text had right after its constructor ran (before any layout call)."""
    try:
        points = np.asarray(mobject.get_all_points(), dtype=float)
    except Exception:                                   # noqa: BLE001 - a mobject without points
        return None
    if len(points) < 3:
        return None
    return _spread(points)


def _spread(points):
    return points if len(points) <= MAX_POINTS else points[:: max(1, len(points) // MAX_POINTS)]


def _fit(p, q):
    """Least-squares p -> q as ``q = A @ p + t`` (2-D)."""
    design = np.column_stack([p, np.ones(len(p))])
    solution, *_ = np.linalg.lstsq(design, q, rcond=None)
    return solution[:2].T, solution[2], design @ solution


def resolve(mobject, reference, frame, size):
    """Rotation (manim radians, counter-clockwise), uniform scale and the unrotated box.

    ``frame`` is the frame size in manim units and ``size`` its size in pixels, so the box
    comes back in frame pixels with y down (what PowerPoint wants)."""
    if reference is None:
        return None
    try:
        points = np.asarray(mobject.get_all_points(), dtype=float)
    except Exception:                                   # noqa: BLE001
        return None
    if len(points) != getattr(mobject, "_sl_ref_len", len(points)):
        return {"error": "the text's glyph count changed after it was created"}
    points = _spread(points)
    if points.shape != reference.shape:
        return {"error": "the text's glyph count changed after it was created"}
    p, q = reference[:, :2], points[:, :2]
    try:
        linear, offset, predicted = _fit(p, q)
    except np.linalg.LinAlgError:
        return {"error": "the text's geometry is degenerate"}
    if not np.isfinite(linear).all() or not np.isfinite(offset).all():
        return {"error": "the text's geometry is not finite"}

    span = float(np.ptp(q, axis=0).max()) if len(q) > 1 else 0.0
    if span > 0 and float(np.abs(predicted - q).max()) > 1e-3 * span + 1e-6:
        return {"error": "the text is deformed in a way a text box cannot carry"}

    sx, sy = np.linalg.norm(linear[:, 0]), np.linalg.norm(linear[:, 1])
    if sx < 1e-9 or sy < 1e-9:
        return {"error": "the text was scaled to nothing"}
    if abs(sx - sy) > 1e-4 * max(sx, sy):
        return {"error": "the text is stretched unevenly (stretch_to_fit)"}
    lean = abs(float(linear[:, 0] @ linear[:, 1])) / (sx * sy)
    if lean > 1e-4:
        return {"error": "the text is sheared"}
    if float(np.linalg.det(linear)) <= 0:
        return {"error": "the text is mirrored"}

    scale = (sx + sy) / 2
    angle = math.atan2(float(linear[1, 0]), float(linear[0, 0]))

    x0, y0 = p.min(axis=0)
    x1, y1 = p.max(axis=0)
    centre = linear @ np.array([(x0 + x1) / 2, (y0 + y1) / 2]) + offset
    fw, fh = frame
    pw, ph = size
    width, height = (x1 - x0) * scale, (y1 - y0) * scale
    cx, cy = (centre[0] + fw / 2) / fw * pw, (fh / 2 - centre[1]) / fh * ph
    return {
        "rotation": angle,                       # manim: counter-clockwise, radians
        "scale": scale,
        "fontSize": _nominal(mobject) * scale,
        "box": [cx - width / fw * pw / 2, cy - height / fh * ph / 2,
                cx + width / fw * pw / 2, cy + height / fh * ph / 2],   # frame px, y down
    }


def _stride(reference, points):
    return 1


def _nominal(mobject):
    """The font size the constructor was given, before any later scale."""
    value = getattr(mobject, "_sl_font0", None)
    return float(value) if value else 30.0


def at_stop(tracked, visible, frame, size, style_of):
    """How each text on screen at this build is placed, keyed by object id.

    A build can move, scale or rotate a text after the one before it, and the object
    metadata kept at the end of the scene only describes the last build: measure here."""
    out = {}
    for mobject in tracked:
        if mobject._sl_kind != "text" or id(mobject) not in visible:
            continue
        try:
            measured = resolve(mobject, getattr(mobject, "_sl_ref", None), frame, size)
            if measured:
                measured.update(style_of(mobject))
        except Exception as exc:                        # noqa: BLE001 - one text must not stop a render
            measured = {"error": f"{type(exc).__name__}: {exc}"}
        if measured:
            out[str(mobject._sl_id)] = measured
    return out
