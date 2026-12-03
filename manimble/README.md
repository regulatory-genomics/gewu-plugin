# Manimble for GeWu

The adapter runs the existing Manimble engine against a selected deck directory.
Opening the deck shows the plugin's own slide editor in GeWu's Preview panel: a
slide list with thumbnails, a canvas where objects are dragged, scaled from the
corners, re-wrapped from a text side and snapped to edges and centres, marquee
and shift-click multi-select, group/stacking order, an inspector for text,
colour, alignment, spacing and rotation, build switching, undo/redo and PPTX
export.

## Canvas controls

**Slides** collapses the thumbnail list to page numbers; **Properties** opens an
in-layout inspector that never covers the slide. Drag either panel edge, or
focus the divider and use the arrow keys. Narrow views collapse panels before
squeezing the canvas. **Fit page** follows the available space; **100%** uses
the rendered frame's native pixels and allows scrolling. Panel and zoom
preferences are restored with the view.

Focus the canvas and press **Ctrl/Cmd+V** to insert clipboard PNG/JPEG images,
or use **Insert → Image…**. Images are limited to 20 MiB and 40 megapixels,
uploaded in bounded chunks and stored under the deck's `.manimble-assets/`.
Keep this directory with the deck. Each image insertion is one undo step;
undo retains its resource so redo, reopening and PPTX export keep working.
Unused image resources are not automatically deleted. Text editors keep normal
paste behavior; the GeWu conversation keeps its attachment paste behavior.

The desktop front end is ~6k lines of macOS AppKit, so its UI cannot be reused in
a browser; what is reused is everything below it. The engine already owns the
deck, the source rewriting and the history, and `apps/windows/README.md` states
the intended architecture: a front end is "only UI" over the same JSON protocol.
The web editor is that second client, and every canvas gesture is one engine
`edit` operation.

Edits go through the engine's own commands, so the canvas, the source file and
the PowerPoint export all describe the same deck. Tool surface: `state`, `scene`,
`slide`, `copy`, `insert`, `edit`, `notes`, `undo`, `redo`, plus `describe`, `render`,
`edit_source` and `export`.

On the canvas: Ctrl/Cmd+C copies the selected objects, Ctrl/Cmd+V pastes them as a
new copy, and Ctrl/Cmd+D duplicates them (or the slide when nothing is selected).
Insert > Text arms placement, so the next click on the slide decides where the text
goes. A new text still says "Text"; double-clicking it selects that word, so typing
replaces the placeholder instead of leaving four letters to delete. A copy pastes at
the position its code puts it, so a text whose source has no `move_to` lands where it
was, exactly on top of the original.

Speaker notes live under the slide list: the box shows the slide's notes (a
presenter always sees them) and, on a later build, that build's own notes. Writing
them is a normal deck edit — it goes into the source as `next_slide(notes=...)` (or
the build's notes) and can be undone. Build 1's notes and a build's own notes are
kept apart, the way Manim Slides shows them.

From this directory, build a local package with the host's matching Python SDK
(use a fresh output directory):

```sh
python3 "$GEWU_MARKETPLACE_ROOT/publisher/plugin_release.py" --descriptor release.json --source-root . \
  --sdk-root "$GEWU_ROOT/sdk/python" --add-dir "engine=$PWD/engine" --out /path/to/build
unzip /path/to/build/manimble-0.2.4.package.zip -d /path/to/staging/manimble
gewu plugin install /path/to/staging/manimble
gewu plugin check manimble --probe --workspace /path/to/workspace --settings /path/to/settings.json \
  --resource workspace:///deck --resource-type manimble.deck
```

Settings: `python` is the executable of a Python environment installed with
`engine/requirements.txt`; `engineRoot` is the directory containing `manimble/rpc.py`.
Select the workspace-relative deck directory with resource type `manimble.deck`.
Raw source editing uses revision checks. Render returns real PNG references;
export returns a new `.pptx` only after Manimble completes and the file is valid.
Ordinary text can be editable in PowerPoint; many shapes and effects are rendered
as images. TeX slides need the engine's TeX dependencies.

Editable text keeps the slide's character colours, bold/italic, paragraph alignment,
line spacing, position, rotation and font size, and reports the font families the file
needs; the receiver must have them (nothing is embedded). Text whose geometry a text
box cannot carry (uneven stretching, shear, mirrored, or a glyph count that changed
after it was created) fails the export with a message naming the slide and build
instead of being approximated; `editableText: false` exports exact pictures instead.
Editable text keeps its existing line breaks, and a text sized by the constructor's
`width=`/`height=` exports at its nominal font size. Text written without `font=`
keeps the file's theme font, so set the font on a slide whose typeface matters.

For a real engine test set `MANIMBLE_ENGINE_PYTHON`, `MANIMBLE_REQUIRE_REAL=1` and
`PYTHONPATH="$GEWU/sdk/python"`, then run `python3 -m unittest discover -s tests`
with the engine's own interpreter (it has `python-pptx`).
Browser tests use the GeWu Playwright harness: set `GEWU_APP_PLUGIN` to the
unpacked package (including its SDK), `GEWU_APP_SPEC` to `tests/gui.spec.mjs`,
and `MANIMBLE_ENGINE_ROOT` to this directory's `engine`, then run
`application-plugin.spec.mjs` from the host browser test directory.

### Marketplace installation and repair

See [INSTALL.md](INSTALL.md) for the managed install, external-runtime recovery,
probe, registration and minimal render checks. In short: use the
`runtime-plan.json` from the release revision, resolve `pycairo` and
`manimpango` from conda-forge in the isolated prefix before installing the pip
requirements, then run the versioned commands from **Copy repair info for
Agent**. This avoids compiling a native extension against the host's Cairo
headers. For the adapter check, select the deck with
`--resource workspace:///deck --resource-type manimble.deck`.
