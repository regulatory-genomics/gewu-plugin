// Manimble editor inside GeWu. The engine owns the deck, the source and the
// history; this page is the canvas over its `edit` commands, following the
// desktop app's rules: corner handles scale, text sides re-wrap, edges and
// centres snap at 6px, shift locks an axis and option turns snapping off.
const el = (id) => document.getElementById(id);
const SNAP_PX = 6;
const num = (value) => (typeof value === 'number' ? Math.round(value * 100) / 100 : value);

let rpc;
let deck;
let scenes = [];
let current = null;
let build = 0;
let data = null;
let saved = {};
let zoom = 1;
let zoomMode = 'fit';
let slidesWidth = 160, slidesCollapsed = false, inspectorWidth = 240, inspectorOpen = false;
const bounded = (value, fallback, min, max) => Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
let queue = Promise.resolve();
let scale = 1;               // canvas pixels per frame pixel
let sel = [];                // primary object first
let drag = null;
const NEW_TEXT = 'Text';     // what an inserted text says until it is written over
const untouched = new Set(); // object ids still holding that word: opening one selects it
let placing = null;          // text waiting for a click on the slide
let copied = null;           // the code Copy took, for Paste
let pasted = 0;              // each paste steps a little further down-right
let firstLoad = true;
let hostBinding = null;      // the deck this view is bound to, for delegated agents
let agentItems = [];         // latest object-agent summaries for this deck
const urls = new Map();

function setStatus(text, error = false) {
  el('status').textContent = text;
  el('status').classList.toggle('error', error);
}

window.addEventListener('message', ({source, data: message, ports}) => {
  if (source !== parent || message?.type !== 'gewu.view.bound' || !ports[0]) return;
  const port = ports[0];
  const epoch = message.context.viewEpoch;
  hostBinding = message.context.bindingResource ?? null;
  saved = message.context.state ?? {};
  build = Number.isInteger(saved.build) ? saved.build : 0;
  zoom = bounded(saved.zoom, 1, .3, 2);
  zoomMode = ['fit','actual','relative'].includes(saved.zoomMode) ? saved.zoomMode : zoom === 1 ? 'fit' : 'relative';
  slidesWidth = bounded(saved.slidesWidth, 160, 120, 260);
  inspectorWidth = bounded(saved.inspectorWidth, 240, 200, 320);
  slidesCollapsed = saved.slidesCollapsed === true;
  inspectorOpen = saved.inspectorOpen === true;
  applyLayout();
  el('zoom').value = String(zoom);
  const pending = new Map();
  let id = 0;
  port.onmessage = ({data: reply}) => {
    if (reply?.type === 'gewu.host.event' && reply.viewEpoch === epoch) {
      hostEvent(reply.event, reply.payload);
      return;
    }
    const entry = pending.get(reply.id);
    if (!entry) return;
    pending.delete(reply.id);
    if (reply.error) entry.reject(Error(reply.error)); else entry.resolve(reply.result);
  };
  rpc = (method, params) => new Promise((resolve, reject) => {
    pending.set(++id, {resolve, reject});
    port.postMessage({id, method, params, viewEpoch: epoch});
  });
  boot().then(() => watchDeck()).catch((error) => setStatus(error.message, true));
}, {once: true});

async function invoke(tool, args = {}) {
  const {callId} = await rpc('callTool', {tool, args});
  // The host answers when the call settles, so a completed call costs one
  // round trip instead of a 250 ms polling tick.
  const deadline = Date.now() + 30 * 60 * 1000;
  while (Date.now() < deadline) {
    const call = await rpc('waitCall', {callId, timeoutMs: 20000});
    if (call.status === 'running') continue;
    if (call.status !== 'succeeded' || !call.result?.ok) {
      throw Error(call.result?.error?.message ?? `The ${tool} call ${call.status}`);
    }
    return call.result;
  }
  throw Error(`The ${tool} call did not settle`);
}

async function resourceUrl(resource) {
  const key = `${resource.uri}@${resource.revision ?? ''}`;
  if (!urls.has(key)) urls.set(key, (await rpc('resolveResource', {resource})).url);
  return urls.get(key);
}

// -- layers ----------------------------------------------------------------

// Resources are served `no-store`, so the browser forgets a slide the moment
// it leaves the canvas. Keep decoded images here instead: resizing, switching
// builds and returning to a slide then cost no request at all.
const images = new Map();
const IMAGE_CACHE_BYTES = 128 * 1024 * 1024;
let drawToken = 0;

const imageKey = (ref) => `${ref.uri}@${ref.revision ?? ''}`;

async function preload(refs) {
  const wanted = new Map();
  for (const ref of refs) if (ref?.uri) wanted.set(imageKey(ref), ref);
  const missing = [...wanted].filter(([key]) => !images.has(key)).map(([, ref]) => ref);
  for (let start = 0; start < missing.length; start += 64) {
    const chunk = missing.slice(start, start + 64);
    let replies;
    try {
      replies = await rpc('resolveResources', {resources: chunk});
    } catch (error) {
      // A host without bulk resolution still serves one resource at a time.
      replies = await Promise.all(chunk.map((ref) => rpc('resolveResource', {resource: ref}).catch(() => null)));
    }
    await Promise.all(chunk.map(async (ref, index) => {
      const url = replies?.[index]?.url;
      if (!url) return;
      const image = new Image();
      image.decoding = 'async';
      image.src = url;
      await image.decode().catch(() => {});
      if (!image.naturalWidth || !image.naturalHeight) return;
      images.set(imageKey(ref), {image, bytes: image.naturalWidth * image.naturalHeight * 4});
    }));
  }
  let total = 0;
  for (const entry of images.values()) total += entry.bytes;
  for (const [key, entry] of images) {
    if (total <= IMAGE_CACHE_BYTES) break;
    images.delete(key);
    total -= entry.bytes;
  }
}

function imageNode(ref) {
  const entry = ref?.uri ? images.get(imageKey(ref)) : null;
  if (!entry) return null;
  // A cached element can only sit in one place; identical content is rare.
  return entry.image.isConnected ? entry.image.cloneNode() : entry.image;
}

function report() {
  const where = [deck?.deck, current, `build ${build + 1}`].filter(Boolean).join(' · ');
  const what = !sel.length ? '' : sel.length === 1
    ? ` · selected ${objectInfo(sel[0]).kind ?? 'object'} ${objectInfo(sel[0]).value ?? ''}`.trimEnd()
    : ` · ${sel.length} objects selected`;
  rpc('publishContext', {summary: `${where}${what}`}).catch(() => {});
}

// -- delegated agents ------------------------------------------------------

const slideUri = (scene) => `manimble:///slide/${encodeURIComponent(scene)}`;
const elementUri = (scene, oid) => `${slideUri(scene)}/object/${encodeURIComponent(String(oid))}`;

function delegatedTarget() {
  if (!hostBinding || !current) return null;
  return {
    document: structuredClone(hostBinding),
    object: sel.length
      ? {uri: elementUri(current, sel[0]), type: 'manimble.element'}
      : {uri: slideUri(current), type: 'manimble.slide'},
  };
}

function renderDelegate() {
  const button = el('delegate');
  if (!button) return;
  button.disabled = !data || !hostBinding;
  button.textContent = sel.length ? 'Delegate selection…' : 'Delegate slide…';
  button.title = sel.length
    ? 'Send the selected element to an independent agent'
    : 'Send this slide to an independent agent';
}

function targetScene(uri) {
  const match = /^manimble:\/\/\/slide\/([^/?#]+)(?:\/object\/([^/?#]+))?(?:[?#].*)?$/.exec(uri ?? '');
  return match ? {scene: decodeURIComponent(match[1]), oid: match[2] ? decodeURIComponent(match[2]) : null} : null;
}

// Host status covers the whole workspace; badges belong to this deck only.
function myItems() {
  const uri = hostBinding?.uri;
  return agentItems.filter((item) => item.binding?.target?.document?.uri === uri
    && item.binding?.target?.document?.type === 'manimble.deck');
}

function badgeFor(items, label) {
  const active = items.find((item) => ['starting','running','waiting_input'].includes(item.turn?.status)) ?? items.at(-1);
  const status = active?.turn?.status ?? 'starting';
  const badge = document.createElement('button');
  badge.type = 'button';
  badge.className = 'agent-badge';
  badge.dataset.status = status;
  badge.textContent = items.length > 1 ? `✦ ${items.length}` : '✦';
  badge.title = `${items.length} agent${items.length === 1 ? '' : 's'} · ${status}`;
  badge.setAttribute('aria-label', `${label}: ${items.length} agent${items.length === 1 ? '' : 's'}, ${status}`);
  badge.addEventListener('pointerdown', (event) => event.stopPropagation());
  badge.addEventListener('click', (event) => {
    event.stopPropagation();
    if (active?.binding?.id) rpc('openObjectAgent', {bindingId: active.binding.id, target: active.binding.target.object, document: active.binding.target.document}).catch((error) => setStatus(error.message, true));
  });
  return badge;
}

function renderAgentBadges() {
  const layer = el('canvas')?.querySelector('#objects');
  if (!layer) return;
  for (const old of layer.querySelectorAll('.agent-badge')) old.remove();
  const byOid = new Map(), slide = [];
  for (const item of myItems()) {
    const found = targetScene(item.binding?.target?.object?.uri);
    if (!found || found.scene !== current) continue;
    if (found.oid) {
      const list = byOid.get(found.oid) ?? [];
      list.push(item);
      byOid.set(found.oid, list);
    } else {
      slide.push(item);
    }
  }
  for (const [oid, items] of byOid) {
    const hit = layer.querySelector(`.hit[data-oid="${CSS.escape(oid)}"]`);
    if (!hit) continue;
    const badge = badgeFor(items, `Agent on ${objectInfo(oid).kind ?? 'object'}`);
    badge.style.left = `${hit.offsetLeft + hit.offsetWidth - 10}px`;
    badge.style.top = `${hit.offsetTop - 10}px`;
    layer.append(badge);
  }
  if (slide.length) {
    const badge = badgeFor(slide, 'Agent on this slide');
    badge.style.left = '12px';
    badge.style.top = '12px';
    layer.append(badge);
  }
}

function hostEvent(event, payload) {
  if (event === 'objectAgent.locate') {
    const found = targetScene(payload?.target?.object?.uri);
    if (!found) return;
    const task = async () => {
      if (found.scene !== current) { await loadScene(found.scene); await renderSlides(); }
      select(found.oid ? [found.oid] : []);
      await draw();
      el('canvas').focus();
    };
    queue = queue.then(task, task).catch((error) => setStatus(error.message, true));
    return;
  }
  if (event === 'objectAgent.status' && Array.isArray(payload?.items)) {
    agentItems = payload.items;
    const states = new Map();
    for (const item of myItems()) {
      const found = targetScene(item.binding?.target?.object?.uri);
      if (found) states.set(found.scene, item.turn?.status ?? 'starting');
    }
    for (const item of el('slides').children) {
      const status = states.get(item.dataset.scene);
      if (status) item.dataset.agentStatus = status;
      else delete item.dataset.agentStatus;
    }
    const mine = states.get(current);
    if (mine) el('delegate').dataset.agentStatus = mine;
    else delete el('delegate').dataset.agentStatus;
    renderAgentBadges();
  }
}

function saveState() {
  if (!rpc) return;
  renderDelegate();
  const state = {zoom, zoomMode, slidesWidth, slidesCollapsed, inspectorWidth, inspectorOpen, selection: sel.map(String)};
  if (current) state.scene = current;
  if (build) state.build = build;
  rpc('saveState', {state}).catch(() => {});
}

// -- deck ------------------------------------------------------------------

async function boot() {
  setStatus('Loading deck…');
  await refreshDeck();
  const wanted = saved.scene && scenes.some((scene) => scene.name === saved.scene) ? saved.scene : scenes[0]?.name;
  if (!wanted) throw Error('This deck has no slides yet');
  await loadScene(wanted);
  el('canvas').focus();
}

async function refreshDeck() {
  deck = (await invoke('state')).data;
  deckRevision = deck.revision ?? null;
  scenes = deck.scenes;
  el('undo').disabled = !deck.canUndo;
  el('redo').disabled = !deck.canRedo;
  el('undo').title = deck.undoLabel ? `Undo ${deck.undoLabel}` : 'Undo';
  await renderSlides();
}

// A slide changed by an agent or another editor must show itself: the deck's
// files are watched by the plugin, so this is a push, not a poll.
let deckRevision = null;
let following = false;

async function refreshFromDisk() {
  if (!rpc || following || !data) return;
  following = true;
  try {
    const before = deckRevision;
    await refreshDeck();
    if (deckRevision === before) return;
    if (!scenes.some((scene) => scene.name === current)) current = scenes[0]?.name ?? null;
    if (current) await loadScene(current);
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    following = false;
  }
}

async function watchDeck() {
  const resource = {uri: 'plugin://manimble/events', type: 'manimble.events', mimeType: 'text/event-stream'};
  for (let attempt = 0; rpc; attempt++) {
    try {
      const {url} = await rpc('resolveResource', {resource});
      const response = await fetch(url);
      if (!response.ok || !response.body) throw Error(`The editor stream answered ${response.status}`);
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const {value, done} = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, {stream:true});
        let cut;
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          for (const line of block.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            const event = JSON.parse(line.slice(6));
            // Waiting on the local queue keeps an outside change from landing
            // in the middle of the user's own edit.
            if (event.type === 'source' || event.type === 'resync') queue = queue.then(refreshFromDisk, refreshFromDisk);
          }
        }
      }
    } catch (error) {
      if (!rpc) return;
      setStatus(`Editor stream reconnecting: ${error.message}`, true);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * (attempt + 1), 8000)));
  }
}

async function renderSlides() {
  const list = el('slides');
  list.replaceChildren();
  for (const scene of scenes) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'slide';
    item.dataset.scene = scene.name;
    item.setAttribute('aria-current', String(scene.name === current));
    const image = document.createElement('img');
    image.alt = '';
    image.loading = 'lazy';
    if (scene.thumb) image.src = await resourceUrl(scene.thumb).catch(() => '');
    const name = document.createElement('span');
    name.className = 'name';
    const title = document.createElement('span');
    title.textContent = scene.name;
    const state = document.createElement('span');
    state.className = `state ${scene.status}`;
    state.textContent = scene.hidden ? 'hidden' : scene.status;
    name.append(title, state);
    item.append(image, name);
    item.addEventListener('click', () => openScene(scene.name).catch((error) => setStatus(error.message, true)));
    list.append(item);
  }
}

function openScene(name) {
  if (name === current && data) return queue;
  const task = async () => { await loadScene(name); await renderSlides(); };
  queue = queue.then(task, task).catch((error) => setStatus(error.message, true));
  return queue;
}

async function loadScene(name) {
  current = name;
  setStatus(`Rendering ${name}…`);
  data = (await invoke('scene', {scene: name})).data;
  build = Math.min(build, data.builds - 1);
  if (firstLoad && saved.scene === name && Array.isArray(saved.selection)) sel = saved.selection.map(String);
  firstLoad = false;
  sel = sel.filter((oid) => data.objects[oid]);
  saved = {...saved, selection: sel};
  await draw();
  renderBuilds();
  renderNotes();
  setStatus(`${name} · ${data.builds} build${data.builds === 1 ? '' : 's'}`);
  saveState();
  report();
}

// -- speaker notes ---------------------------------------------------------

// Build 1 shows the slide's own notes (the ones a presenter always sees); later
// builds have notes of their own, kept on the next_slide() that starts them.
function notesOfCurrent() {
  if (!data) return '';
  return build > 0 ? (data.buildNotes?.[build] ?? '') : (data.notes ?? '');
}

function renderNotes() {
  const field = el('notes');
  field.disabled = !data;
  el('notes-label').textContent = data && data.builds > 1
    ? `Notes · build ${build + 1}` : 'Notes';
  // Never overwrite what the user is typing: a render may land mid-sentence.
  if (document.activeElement !== field) field.value = notesOfCurrent();
}

async function saveNotes() {
  if (!data || !current) return;
  const field = el('notes');
  const text = field.value;
  if (text === notesOfCurrent()) return;
  const args = {scene: current, text, ...(build > 0 ? {stop: build} : {})};
  await run('notes', args);
}

el('notes').addEventListener('change', () => { saveNotes().catch((error) => setStatus(error.message, true)); });
el('notes').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    el('notes').blur();
  }
  // the canvas shortcuts must not run while a note is being written
  event.stopPropagation();
});

function renderBuilds() {
  const group = el('builds');
  group.replaceChildren();
  for (let index = 0; index < (data?.builds ?? 0); index++) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = String(index + 1);
    button.setAttribute('aria-pressed', String(index === build));
    button.setAttribute('aria-label', `Build ${index + 1}`);
    button.addEventListener('click', () => {
      build = index;
      draw().catch((error) => setStatus(error.message, true));
      renderNotes();
      saveState();
      renderBuilds();
    });
    group.append(button);
  }
}

// -- canvas ----------------------------------------------------------------

function objectInfo(oid) {
  return data?.objects?.[String(oid)] ?? {};
}

function kindOf(oid) {
  return objectInfo(oid).kind ?? '';
}

function isText(oid) {
  return ['text', 'tex'].includes(kindOf(oid));
}

function isLine(oid) {
  return ['line', 'arrow', 'darrow'].includes(kindOf(oid));
}

function boxes() {
  const map = new Map();
  for (const entry of data?.stops?.[build]?.visible ?? []) {
    const [oid, x0, y0, x1, y1] = entry;
    if (x1 - x0 < 0.5 && y1 - y0 < 0.5) continue;   // an invisible anchor is not a box
    map.set(String(oid), [x0, y0, x1, y1]);
  }
  return map;
}

async function draw() {
  const canvas = el('canvas');
  // A layout notification must never discard the user's unfinished text.
  if (canvas.querySelector('#inline')) return;
  if (!data) return;
  const [width, height] = data.size;
  const stage = el('stage');
  // The dock can be hidden or mid-layout when a view boots: a zero size would
  // leave an unusable canvas, so fall back to the frame's own pixels.
  const padding = getComputedStyle(stage);
  const room = {width: stage.clientWidth - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight) - 2,
    height: stage.clientHeight - parseFloat(padding.paddingTop) - parseFloat(padding.paddingBottom) - 2};
  if (room.width < 40 || room.height < 30) { requestDraw(); return; }
  scale = zoomMode === 'actual' ? 1 : Math.min(room.width / width, room.height / height) * (zoomMode === 'fit' ? 1 : zoom);
  canvas.style.width = `${Math.floor(width * scale) + 2}px`;
  canvas.style.height = `${Math.floor(height * scale) + 2}px`;
  stage.classList.toggle('canvas-overflow', width * scale > room.width || height * scale > room.height);

  // The engine renders each stop as a background plus one image per object, so
  // a move can be shown without waiting for a server render. Older records
  // only carry the composite frame, which is still honoured.
  const stop = data.stops?.[build] ?? {};
  const sprites = stop.sprites ?? [];
  const backdrop = stop.bg ?? data.frames[build];
  const token = ++drawToken;
  await preload([backdrop, ...sprites.map((sprite) => sprite.image)]);
  if (token !== drawToken || !data || canvas.querySelector('#inline')) return;
  canvas.replaceChildren();

  const frame = imageNode(backdrop);
  if (frame) {
    frame.className = 'frame';
    Object.assign(frame.style, {position: 'absolute', left: '0', top: '0',
      width: `${width * scale}px`, height: `${height * scale}px`, pointerEvents: 'none'});
    frame.alt = `${current} build ${build + 1}`;
    canvas.append(frame);
  }
  const layer = document.createElement('div');
  layer.id = 'layers';
  layer.style.cssText = 'position:absolute;inset:0';
  canvas.append(layer);
  for (const sprite of sprites) {
    const node = imageNode(sprite.image);
    if (!node) continue;
    node.className = 'sprite';
    node.dataset.oid = sprite.oid;
    node.alt = '';
    Object.assign(node.style, {position: 'absolute', pointerEvents: 'none',
      left: `${sprite.x * scale}px`, top: `${sprite.y * scale}px`,
      width: `${sprite.w * scale}px`, height: `${sprite.h * scale}px`,
      // A cached element can come back from an earlier drag: drop its preview
      // offset so the freshly rendered geometry wins.
      transform: 'none', transformOrigin: 'center'});
    layer.append(node);
  }

  const objects = document.createElement('div');
  objects.id = 'objects';
  objects.style.cssText = 'position:absolute;inset:0';
  canvas.append(objects);

  const primary = sel[0];
  for (const [oid, [x0, y0, x1, y1]] of boxes()) {
    const hit = document.createElement('div');
    hit.className = 'hit';
    hit.dataset.oid = oid;
    if (sel.includes(oid)) hit.classList.add('sel');
    if (oid === primary) hit.classList.add('primary');
    const w = (x1 - x0) * scale;
    const h = (y1 - y0) * scale;
    // A 2px rule is a real object but an unhittable target: give every box a
    // grabbable minimum without moving the object itself.
    const gw = Math.max(w, 10);
    const gh = Math.max(h, 10);
    hit.style.left = `${x0 * scale - (gw - w) / 2}px`;
    hit.style.top = `${y0 * scale - (gh - h) / 2}px`;
    hit.style.width = `${gw}px`;
    hit.style.height = `${gh}px`;
    const info = objectInfo(oid);
    hit.setAttribute('role', 'option');
    hit.setAttribute('aria-selected', String(sel.includes(oid)));
    hit.setAttribute('aria-label', `${info.kind ?? 'object'} ${info.value ?? ''}`.trim());
    if (oid === primary) addHandles(hit, oid);
    objects.append(hit);
  }
  renderInspector();
  renderActions();
  renderAgentBadges();
}

function addHandles(hit, oid) {
  for (const corner of ['nw', 'ne', 'sw', 'se']) {
    const handle = document.createElement('div');
    handle.className = 'handle';
    handle.dataset.handle = corner;
    handle.style.left = corner[1] === 'w' ? '0' : '100%';
    handle.style.top = corner[0] === 'n' ? '0' : '100%';
    hit.append(handle);
  }
  if (isText(oid)) {
    for (const side of ['w', 'e']) {
      const handle = document.createElement('div');
      handle.className = 'handle';
      handle.dataset.handle = side;
      handle.style.left = side === 'w' ? '0' : '100%';
      handle.style.top = '50%';
      hit.append(handle);
    }
  }
}

function framePoint(event) {
  const rect = el('canvas').getBoundingClientRect();
  return {x: (event.clientX - rect.left) / scale, y: (event.clientY - rect.top) / scale};
}

function select(next) {
  sel = [...new Set(next.map(String))];
  paintSelection();
  saveState();
  report();
}

// Repaint outlines and handles only: a full draw() would rebuild the boxes
// under the pointer and race an in-flight drag.
function paintSelection() {
  const layer = el('canvas').querySelector('#objects');
  if (!layer) return;
  const primary = sel[0];
  for (const hit of layer.querySelectorAll('.hit')) {
    const oid = hit.dataset.oid;
    hit.classList.toggle('sel', sel.includes(oid));
    hit.classList.toggle('primary', oid === primary);
    hit.setAttribute('aria-selected', String(sel.includes(oid)));
    for (const handle of hit.querySelectorAll('.handle')) handle.remove();
    if (oid === primary) addHandles(hit, oid);
  }
  renderInspector();
  renderActions();
}

function toggleSelect(oid) {
  oid = String(oid);
  select(sel.includes(oid) ? sel.filter((item) => item !== oid) : [oid, ...sel]);
}

// -- dragging --------------------------------------------------------------

function targets(box, skip) {
  const [width, height] = data.size;
  const xs = [0, width / 2, width];
  const ys = [0, height / 2, height];
  for (const [oid, other] of boxes()) {
    if (skip.includes(oid)) continue;
    xs.push(other[0], (other[0] + other[2]) / 2, other[2]);
    ys.push(other[1], (other[1] + other[3]) / 2, other[3]);
  }
  return {xs, ys};
}

function snap(box, dx, dy) {
  const {xs, ys} = targets(box, sel);
  const tolerance = SNAP_PX / scale;
  const moved = [box[0] + dx, box[1] + dy, box[2] + dx, box[3] + dy];
  const best = (cands, options) => {
    let hit = null;
    for (const cand of cands) for (const target of options) {
      const delta = target - cand;
      if (Math.abs(delta) <= tolerance && (!hit || Math.abs(delta) < Math.abs(hit.delta))) hit = {delta, target};
    }
    return hit;
  };
  const guides = [];
  const onX = best([moved[0], (moved[0] + moved[2]) / 2, moved[2]], xs);
  if (onX) { dx += onX.delta; guides.push({vertical: true, pos: onX.target}); }
  const onY = best([moved[1], (moved[1] + moved[3]) / 2, moved[3]], ys);
  if (onY) { dy += onY.delta; guides.push({vertical: false, pos: onY.target}); }
  return {dx, dy, guides};
}

function showGuides(guides) {
  for (const old of el('canvas').querySelectorAll('.guide')) old.remove();
  for (const guide of guides) {
    const line = document.createElement('div');
    line.className = `guide ${guide.vertical ? 'v' : 'h'}`;
    if (guide.vertical) line.style.left = `${guide.pos * scale}px`;
    else line.style.top = `${guide.pos * scale}px`;
    el('canvas').append(line);
  }
}

function startMove(event, oid) {
  // Snap the object under the pointer, even when it is not the primary one.
  const box = boxes().get(String(oid));
  if (!box) return;
  drag = {kind: 'move', start: framePoint(event), box, dx: 0, dy: 0, moved: false};
}

function startResize(event, handle) {
  const oid = sel[0];
  const box = boxes().get(oid);
  if (!box) return;
  drag = {kind: handle.length === 1 ? 'wrap' : 'resize', handle, oid, box, start: framePoint(event), moved: false};
}

function startMarquee(event) {
  const rect = document.createElement('div');
  rect.className = 'marquee';
  el('canvas').append(rect);
  const start = framePoint(event);
  drag = {kind: 'marquee', start, rect, moved: false};
}

function updateDrag(event) {
  if (!drag) return;
  const p = framePoint(event);
  const hit = (oid) => el('canvas').querySelector(`.hit[data-oid="${oid}"]`);
  // The object's own pixels follow the pointer; the server only ever confirms
  // the position afterwards.
  const sprite = (oid) => el('canvas').querySelector(`#layers .sprite[data-oid="${oid}"]`);
  if (drag.kind === 'move') {
    let dx = p.x - drag.start.x;
    let dy = p.y - drag.start.y;
    if (event.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
    const snapped = event.altKey ? {dx, dy, guides: []} : snap(drag.box, dx, dy);
    dx = snapped.dx;
    dy = snapped.dy;
    drag.dx = dx;
    drag.dy = dy;
    drag.moved = drag.moved || Math.abs(dx) + Math.abs(dy) > 0.5;
    for (const oid of sel) {
      const node = hit(oid);
      if (node) node.style.transform = `translate(${dx * scale}px, ${dy * scale}px)`;
      const pixels = sprite(oid);
      if (pixels) pixels.style.transform = `translate(${dx * scale}px, ${dy * scale}px)`;
    }
    showGuides(snapped.guides);
    return;
  }
  if (drag.kind === 'resize') {
    const [x0, y0, x1, y1] = drag.box;
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const corner = {nw: [x0, y0], ne: [x1, y0], sw: [x0, y1], se: [x1, y1]}[drag.handle];
    const from = Math.hypot(corner[0] - cx, corner[1] - cy);
    drag.ratio = Math.max(0.05, Math.hypot(p.x - cx, p.y - cy) / Math.max(from, 1));
    drag.moved = drag.moved || Math.abs(drag.ratio - 1) > 0.01;
    const node = hit(drag.oid);
    if (node) node.style.transform = `scale(${drag.ratio})`;
    const pixels = sprite(drag.oid);
    if (pixels) pixels.style.transform = `scale(${drag.ratio})`;
    return;
  }
  if (drag.kind === 'wrap') {
    const [x0, , x1] = drag.box;
    drag.width = Math.max(24, drag.handle === 'e' ? p.x - x0 : x1 - p.x);
    drag.moved = drag.moved || Math.abs(drag.width - (x1 - x0)) > 2;
    const node = hit(drag.oid);
    if (node) {
      if (drag.handle === 'e') node.style.width = `${drag.width * scale}px`;
      else { node.style.left = `${(x1 - drag.width) * scale}px`; node.style.width = `${drag.width * scale}px`; }
    }
    return;
  }
  if (drag.kind === 'marquee') {
    const x0 = Math.min(drag.start.x, p.x), x1 = Math.max(drag.start.x, p.x);
    const y0 = Math.min(drag.start.y, p.y), y1 = Math.max(drag.start.y, p.y);
    Object.assign(drag.rect.style, {
      left: `${x0 * scale}px`, top: `${y0 * scale}px`,
      width: `${(x1 - x0) * scale}px`, height: `${(y1 - y0) * scale}px`,
    });
    drag.area = [x0, y0, x1, y1];
  }
}

function endDrag(event) {
  if (!drag) return;
  const finished = drag;
  drag = null;
  showGuides([]);
  if (finished.kind === 'marquee') {
    finished.rect.remove();
    const area = finished.area;
    if (!area) return;
    const picked = [...boxes()].filter(([, b]) => b[0] < area[2] && b[2] > area[0] && b[1] < area[3] && b[3] > area[1]).map(([oid]) => oid);
    if (picked.length) select([...new Set([...sel, ...picked])]);
    return;
  }
  if (!finished.moved) return;
  if (finished.kind === 'move') {
    const dx = Math.round(finished.dx);
    const dy = Math.round(finished.dy);
    if (!dx && !dy) { draw().catch(() => {}); return; }
    const stop = build < data.builds - 1 ? {build: true, stop: build} : {};
    commit(sel.map((oid) => ({scene: current, op: 'move', oid, dx, dy, ...stop})));
    return;
  }
  if (finished.kind === 'resize') {
    commit([{scene: current, op: 'resize', oid: finished.oid, ratio: Number(finished.ratio.toFixed(4))}]);
    return;
  }
  if (finished.kind === 'wrap') {
    commit([{scene: current, op: 'wrap', oid: finished.oid, width: Math.round(finished.width), side: finished.handle === 'e' ? 'right' : 'left'}]);
  }
}

// -- writing ---------------------------------------------------------------

function commit(edits) {
  if (!edits.length) return queue;
  const how = edits.length > 1 ? `${edits.length} objects` : (objectInfo(edits[0].oid).kind ?? 'edit');
  const task = async () => {
    setStatus(`Saving ${how}…`);
    for (const args of edits) await invoke('edit', args);
    await refreshDeck();
    if (!scenes.some((scene) => scene.name === current)) current = scenes[0]?.name ?? null;
    if (current) await loadScene(current);
    await renderSlides();
    if (current) setStatus(`Saved ${current}`);
  };
  queue = queue.then(task, task).catch((error) => { setStatus(error.message, true); draw().catch(() => {}); });
  return queue;
}

/// Ids follow creation order, so the highest goes first and the rest keep theirs.
function deleteEdits() {
  return [...sel].sort((a, b) => Number(b) - Number(a)).map((oid) => ({scene: current, op: 'delete', oid}));
}

function run(tool, args = {}) {
  queue = queue.then(() => writeAndRefresh(tool,args), () => writeAndRefresh(tool,args)).catch((error) => setStatus(error.message, true));
  return queue;
}

async function copySelection() {
  if (!sel.length) { setStatus('Select the objects to copy'); return; }
  const result = await invoke('copy', {scene: current, stop: build, oids: sel});
  const items = result.data.items;
  copied = items.filter((item) => item.code);
  pasted = 0;
  const left = items.length - copied.length;
  setStatus(left ? `Copied ${copied.length} · ${left} cannot travel as code` : `Copied ${copied.length}`);
}

async function insertCopied() {
  if (!copied?.length) { setStatus('Nothing to paste'); return; }
  const shift = 16 * ++pasted;
  const lines = [];
  for (const item of copied) {
    const result = await writeAndRefresh('insert', {scene: current, stop: build, kind: 'code', code: item.code,
      box: [item.box[0] + shift, item.box[1] + shift, item.box[2] + shift, item.box[3] + shift]});
    lines.push(`${result.data.file}:${result.data.line}`);
  }
  const objects = data?.objects ?? {};
  select(Object.keys(objects).filter((oid) => lines.includes(objects[oid].loc)));
}

function pasteCopied() {
  queue = queue.then(insertCopied, insertCopied).catch((error) => setStatus(error.message, true));
  return queue;
}

function duplicateObjects() {
  // Copy is a read: it must not wait on the queue, or the paste it queues would wait on itself.
  const task = async () => {
    await copySelection();
    if (copied?.length) await insertCopied();
  };
  queue = queue.then(task, task).catch((error) => setStatus(error.message, true));
  return queue;
}

async function writeAndRefresh(tool, args) {
  setStatus(`Saving ${tool}…`);
  const result = await invoke(tool, args);
  await refreshDeck();
  const next = result.data?.select;
  if (next && scenes.some((scene) => scene.name === next)) current = next;
  if (current && !scenes.some((scene) => scene.name === current)) current = scenes[0]?.name ?? null;
  if (current) await loadScene(current);
  if (tool === 'insert' && args.kind === 'image') {
    select(Object.keys(data?.objects ?? {}).filter(oid => objectInfo(oid).loc === `${result.data.file}:${result.data.line}` && kindOf(oid) === 'image'));
  }
  if (tool === 'insert' && args.kind === 'text') {
    const made = Object.keys(data?.objects ?? {}).filter(
      (oid) => objectInfo(oid).loc === `${result.data.file}:${result.data.line}` && isText(oid));
    select(made);
    if (args.value === NEW_TEXT) for (const oid of made) untouched.add(oid);
  }
  await renderSlides();
  if (current) setStatus(`Saved ${current}`);
  return result;
}

function importImage(file) {
  if (!data || !current) return;
  if (!['image/png','image/jpeg'].includes(file.type) || !file.size || file.size > 20 * 1024 * 1024) {
    setStatus('Choose a PNG/JPEG image up to 20 MiB', true);
    return;
  }
  const scene = current, stop = build;
  const c = el('canvas').getBoundingClientRect(), s = el('stage').getBoundingClientRect(), p = getComputedStyle(el('stage'));
  const left = Math.max(c.left,s.left + parseFloat(p.paddingLeft)), right = Math.min(c.right,s.right - parseFloat(p.paddingRight));
  const top = Math.max(c.top,s.top + parseFloat(p.paddingTop)), bottom = Math.min(c.bottom,s.bottom - parseFloat(p.paddingBottom));
  const center = {x:(left+right-2*c.left)/2/scale, y:(top+bottom-2*c.top)/2/scale};
  const room = {width:Math.max(1,right-left)/scale*.6,height:Math.max(1,bottom-top)/scale*.6};
  const task = async () => {
    const expected = deck.revision;
    let uploaded;
    for (let offset = 0; offset < file.size; offset += 256 * 1024) {
      setStatus(`Uploading image… ${Math.round(offset / file.size * 100)}%`);
      const contentBase64 = await new Promise((resolve,reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(',')[1]);
        reader.onerror = () => reject(Error('Could not read image; choose the file again'));
        reader.readAsDataURL(file.slice(offset,offset+256*1024));
      });
      uploaded = (await invoke('image_upload',{...(uploaded ? {uploadId:uploaded.uploadId} : {}),offset,totalBytes:file.size,mimeType:file.type,contentBase64})).data;
    }
    if (!uploaded?.complete || !uploaded.assetId) throw Error('Image upload did not finish; paste again');
    const width = Math.min(room.width,room.height * uploaded.width / uploaded.height), height = width * uploaded.height / uploaded.width;
    current = scene;
    await writeAndRefresh('insert',{scene,stop,kind:'image',assetId:uploaded.assetId,expected,
      sx:center.x-width/2,sy:center.y-height/2,ex:center.x+width/2,ey:center.y+height/2});
    el('canvas').focus();
  };
  queue = queue.then(task,task).catch(error => setStatus(error.message,true));
  return queue;
}

// -- inspector -------------------------------------------------------------

function field(label, id, value, commitValue, attrs = {}) {
  const wrap = document.createElement('div');
  const name = document.createElement('label');
  name.textContent = label;
  name.htmlFor = id;
  const input = document.createElement('input');
  input.id = id;
  input.type = attrs.type ?? 'text';
  input.value = String(value ?? '');
  for (const [key, extra] of Object.entries(attrs)) input.setAttribute(key, String(extra));
  input.addEventListener('change', () => commitValue(input.value));
  wrap.append(name, input);
  return wrap;
}

function renderInspector() {
  const panel = el('inspector');
  panel.replaceChildren();
  const heading = document.createElement('h2');
  heading.textContent = sel.length > 1 ? `${sel.length} selected` : 'Selection';
  panel.append(heading);
  const primary = sel[0];
  const info = primary ? objectInfo(primary) : null;
  if (!info) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = 'Click an object, shift-click to add, drag an empty area to marquee.';
    panel.append(empty);
    return;
  }
  const meta = document.createElement('p');
  meta.className = 'meta';
  meta.textContent = `${info.kind}${info.loc ? ` · ${info.loc}` : ''}`;
  panel.append(meta);

  if (isText(primary)) {
    panel.append(field('Font size', 'f-size', num(info.fontSize) ?? '', (value) => commit([{scene: current, op: 'font', oid: primary, value: Number(value)}]), {type: 'number', min: 4, step: 1}));
    panel.append(field('Colour', 'f-color', info.color ?? '#ffffff', (value) => commit([{scene: current, op: 'color', oid: primary, value}]), {type: 'color'}));
    const align = document.createElement('div');
    const name = document.createElement('label');
    name.textContent = 'Align';
    const row = document.createElement('div');
    row.className = 'row';
    for (const value of ['left', 'center', 'right']) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = value[0].toUpperCase();
      button.title = `Align ${value}`;
      button.setAttribute('aria-pressed', String((info.format?.align ?? 'left') === value));
      button.addEventListener('click', () => commit([{scene: current, op: 'align', oid: primary, value}]));
      row.append(button);
    }
    align.append(name, row);
    panel.append(align);
    panel.append(field('Line spacing', 'f-spacing', num(1 + (info.format?.lineSpacing ?? 0.3)), (value) => commit([{scene: current, op: 'spacing', oid: primary, value: Number(value) - 1}]), {type: 'number', min: 1, step: 0.1}));
  }

  panel.append(field('Rotate °', 'f-rotate', num(info.rotation) ?? 0, (value) => commit([{scene: current, op: 'rotate', oid: primary, degrees: Number(value)}]), {type: 'number', step: 15}));

  if (isText(primary)) {
    const style = document.createElement('div');
    const styleName = document.createElement('label');
    styleName.textContent = 'Weight';
    const styleRow = document.createElement('div');
    styleRow.className = 'row';
    for (const [label, op, values] of [['B', 'style', {weight: 'BOLD'}], ['I', 'style', {slant: 'ITALIC'}], ['Clear', 'clear_format', {}]]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', () => commit([{scene: current, op, oid: primary, ...values}]));
      styleRow.append(button);
    }
    style.append(styleName, styleRow);
    panel.append(style);
  }

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = 'Delete object';
  remove.style.marginTop = '10px';
  remove.addEventListener('click', () => commit(deleteEdits()));
  panel.append(remove);
}

function renderActions() {
  document.querySelector('.arrange-actions').hidden = !sel.length;
  el('group').disabled = sel.length < 2;
  el('ungroup').disabled = !sel.some((oid) => objectInfo(oid).group != null);
  for (const id of ['front', 'forward', 'backward', 'back']) el(id).disabled = !sel.length;
  el('undo').disabled = !deck?.canUndo;
  el('redo').disabled = !deck?.canRedo;
  el('hint').textContent = sel.length
    ? `arrows move ${sel.length > 1 ? 'all ' : ''}(shift 10px) · ⌥ no snap · ⌘Z undo`
    : 'drag to move · corners scale · text sides re-wrap';
}

// -- inline text -----------------------------------------------------------

async function editText(oid) {
  const box = boxes().get(oid);
  if (!box) return;
  const stash = el('canvas').querySelector('#inline');
  stash?.remove();
  const area = document.createElement('textarea');
  area.id = 'inline';
  area.setAttribute('aria-label', 'Edit text');
  area.wrap = 'off';
  area.value = objectInfo(oid).value ?? '';
  const info = objectInfo(oid);
  const family = info.font ? `${JSON.stringify(info.font)}, sans-serif` : 'sans-serif';
  const weight = info.weight === 'BOLD' ? 'bold' : 'normal';
  const slant = info.slant === 'ITALIC' ? 'italic' : 'normal';
  // Like the desktop editor, fit the browser font to the rendered ink width.
  const measure = document.createElement('canvas').getContext('2d');
  measure.font = `${slant} ${weight} 100px ${family}`;
  const lines = area.value.split('\n');
  const widest = Math.max(...lines.map(line => measure.measureText(line).width));
  const byHeight = (box[3] - box[1]) / (lines.length * 1.3 * 0.8);
  const fontPx = widest > 1 ? Math.min(Math.max(100 * (box[2] - box[0]) / widest, byHeight * 0.5), byHeight * 2) : byHeight;
  const size = Math.max(1, fontPx * scale);
  Object.assign(area.style, {
    left: `${box[0] * scale}px`, top: `${box[1] * scale}px`,
    width: `${(box[2] - box[0]) * scale + 8}px`, height: `${Math.max(box[3] - box[1], fontPx * lines.length * 1.3) * scale + 8}px`,
    fontSize: `${size}px`, fontFamily: family, fontWeight: weight, fontStyle: slant,
    color: info.color ?? '#ffffff', textAlign: info.format?.align ?? 'left',
    lineHeight: String(1 + (info.format?.lineSpacing ?? 0.3)),
  });
  el('canvas').append(area);
  area.focus();
  // A text just inserted still says "Text": select it so typing replaces it instead of
  // making the user delete four letters by hand.
  if (untouched.has(String(oid))) area.select();
  else area.setSelectionRange(area.value.length, area.value.length);
  let finished = false;
  const done = (save) => {
    if (finished) return;
    finished = true;
    area.remove();
    // once it says something else it is the user's text, not a placeholder
    if (area.value !== NEW_TEXT) untouched.delete(String(oid));
    if (save && area.value !== (info.value ?? '')) {
      commit([{scene: current, op: 'text', oid, value: area.value}]);
    }
    requestDraw();
  };
  area.addEventListener('blur', () => done(true));
  area.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); area.value = info.value ?? ''; done(false); }
    else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); done(true); }
    event.stopPropagation();
  });
}

// -- events ----------------------------------------------------------------

const canvas = el('canvas');
canvas.addEventListener('paste', event => {
  if (event.target.closest('input,textarea,[contenteditable]')) return;
  const files = Array.from(event.clipboardData?.items ?? []).filter(item => item.kind === 'file' && item.type.startsWith('image/')).map(item => item.getAsFile()).filter(Boolean);
  if (!files.length) return;
  event.preventDefault();
  event.stopPropagation();
  for (const file of files) importImage(file);
});
canvas.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  if (event.target.closest('#inline')) return;
  canvas.focus();
  // While placing, any click places the text — including on top of another object.
  if (placing) {
    const point = framePoint(event);
    const value = placing;
    placing = null;
    el('canvas').style.cursor = '';
    run('insert', {scene: current, stop: build, kind: 'text', value,
      sx: point.x, sy: point.y, ex: point.x, ey: point.y});
    return;
  }
  const handle = event.target.closest('.handle');
  if (handle) { startResize(event, handle.dataset.handle); return; }
  const hit = event.target.closest('.hit');
  if (hit) {
    const oid = hit.dataset.oid;
    if (event.shiftKey || event.metaKey || event.ctrlKey) toggleSelect(oid);
    else if (!sel.includes(oid)) select([oid]);
    startMove(event, oid);
    return;
  }
  if (!event.shiftKey) select([]);
  startMarquee(event);
});
canvas.addEventListener('dblclick', (event) => {
  const hit = event.target.closest('.hit');
  if (hit && isText(hit.dataset.oid)) editText(hit.dataset.oid);
});
window.addEventListener('pointermove', (event) => { if (drag) updateDrag(event); });
window.addEventListener('pointerup', (event) => { if (drag) endDrag(event); });

canvas.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (placing) { placing = null; el('canvas').style.cursor = ''; setStatus(''); return; }
    select([]);
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
    event.preventDefault();
    run(event.shiftKey ? 'redo' : 'undo');
    return;
  }
  // Only swallow these when there is something of our own to act on: an image paste
  // must still reach the canvas `paste` event.
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c' && sel.length) {
    event.preventDefault();
    copySelection();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v' && copied?.length) {
    event.preventDefault();
    pasteCopied();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'd') {
    // Keynote's rule: objects when something is selected, otherwise the slide
    event.preventDefault();
    if (sel.length) duplicateObjects(); else run('slide', {op: 'duplicate', scene: current});
    return;
  }
  if (!sel.length) return;
  if (event.key === 'Enter' && isText(sel[0])) { event.preventDefault(); editText(sel[0]); return; }
  if (event.key === 'Delete' || event.key === 'Backspace') {
    event.preventDefault();
    commit(deleteEdits());
    return;
  }
  const step = event.shiftKey ? 10 : 1;
  const delta = {ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step]}[event.key];
  if (!delta) return;
  event.preventDefault();
  commit(sel.map((oid) => ({scene: current, op: 'move', oid, dx: delta[0], dy: delta[1]})));
});

function bind(id, action) {
  el(id).addEventListener('click', () => action()?.catch?.((error) => setStatus(error.message, true)));
}

bind('add', () => run('slide', {op: 'new', scene: current, layout: 'title_content'}));
bind('duplicate', () => run('slide', {op: 'duplicate', scene: current}));
bind('delete-slide', () => run('slide', {op: 'delete', scene: current}));
bind('up', () => run('slide', {op: 'up', scene: current}));
bind('down', () => run('slide', {op: 'down', scene: current}));
bind('undo', () => run('undo'));
bind('redo', () => run('redo'));
// Text lands where the slide is clicked, not in the middle of the page.
bind('insert-text', () => {
  placing = el('text').value.trim() || NEW_TEXT;
  el('canvas').style.cursor = 'crosshair';
  setStatus('Click on the slide where the text goes');
  el('canvas').focus();
});
bind('insert-rect', () => run('insert', {scene: current, kind: 'rectangle'}));
bind('insert-circle', () => run('insert', {scene: current, kind: 'circle'}));
bind('insert-arrow', () => run('insert', {scene: current, kind: 'arrow'}));
bind('insert-image', () => el('image-upload').click());
el('image-upload').addEventListener('change', event => {
  for (const file of event.target.files) importImage(file);
  event.target.value = '';
  document.querySelector('.insert-menu').open = false;
});
document.querySelector('.insert-actions').addEventListener('click', event => {
  if (event.target.closest('button')) document.querySelector('.insert-menu').open = false;
});
bind('group', () => commit([{scene: current, op: 'group', oid: sel[0], oids: sel}]));
bind('ungroup', () => commit([{scene: current, op: 'ungroup', oid: sel[0], oids: sel}]));
for (const [id, how] of [['front', 'front'], ['forward', 'forward'], ['backward', 'backward'], ['back', 'back']]) {
  bind(id, () => commit([{scene: current, op: 'order', oid: sel[0], oids: sel, value: how}]));
}

el('zoom').addEventListener('input', () => {
  zoomMode = 'relative';
  zoom = Number(el('zoom').value);
  if (data) draw().catch((error) => setStatus(error.message, true));
  saveState();
});

el('delegate').addEventListener('click', () => {
  const target = delegatedTarget();
  if (target) rpc('annotateObject', target).catch((error) => setStatus(error.message, true));
});

el('export').addEventListener('click', async () => {
  try {
    setStatus('Exporting PowerPoint…');
    const result = await invoke('export', {format: 'pptx', builds: true, editableText: true});
    const resource = result.resources.find((item) => item.type === 'manimble.pptx');
    if (!resource) throw Error('The export produced no PowerPoint file');
    const {url} = await rpc('resolveResource', {resource});
    const link = el('download');
    link.href = `${url}${url.includes('?') ? '&' : '?'}download=1`;
    link.hidden = false;
    link.textContent = 'Download PowerPoint';
    // Not a check that the receiver has them: say which fonts the file asks for.
    const fonts = result.data?.fonts ?? [];
    setStatus(fonts.length ? `PowerPoint ready · needs ${fonts.join(', ')}` : 'PowerPoint ready');
  } catch (error) { setStatus(error.message, true); }
});

function applyLayout() {
  const collapsed = slidesCollapsed || innerWidth < slidesWidth + 346;
  const properties = inspectorOpen && innerWidth >= (collapsed ? 36 : slidesWidth) + inspectorWidth + 346;
  document.body.style.setProperty('--slides-width', `${collapsed ? 36 : slidesWidth}px`);
  document.body.style.setProperty('--inspector-width', `${properties ? inspectorWidth : 0}px`);
  el('slide-sidebar').classList.toggle('collapsed', collapsed);
  el('inspector').hidden = !properties;
  el('slides-resizer').hidden = collapsed;
  el('inspector-resizer').hidden = !properties;
  el('toggle-slides').setAttribute('aria-expanded', String(!collapsed));
  el('toggle-inspector').setAttribute('aria-expanded', String(properties));
  for (const [id, value, min, max] of [['slides-resizer',slidesWidth,120,260],['inspector-resizer',inspectorWidth,200,320]]) {
    for (const [key, number] of Object.entries({valuenow:value,valuemin:min,valuemax:max})) el(id).setAttribute(`aria-${key}`, String(number));
  }
  requestDraw();
}

for (const [id, side] of [['slides-resizer','slides'],['inspector-resizer','inspector']]) {
  const handle = el(id);
  let startX, startWidth, pointer;
  const resize = (width) => {
    if (side === 'slides') slidesWidth = bounded(width,160,120,260);
    else inspectorWidth = bounded(width,240,200,320);
    applyLayout();
  };
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.preventDefault();
    pointer = event.pointerId;
    startX = event.clientX;
    startWidth = side === 'slides' ? slidesWidth : inspectorWidth;
    handle.setPointerCapture(pointer);
  });
  handle.addEventListener('pointermove', event => {
    if (pointer === event.pointerId) resize(startWidth + (event.clientX - startX) * (side === 'slides' ? 1 : -1));
  });
  handle.addEventListener('lostpointercapture', () => { pointer = null; saveState(); });
  handle.addEventListener('keydown', event => {
    if (!['ArrowLeft','ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    resize((side === 'slides' ? slidesWidth : inspectorWidth) + (event.key === 'ArrowRight' ? 20 : -20) * (side === 'slides' ? 1 : -1));
    saveState();
  });
}
bind('toggle-slides', () => { slidesCollapsed = !slidesCollapsed; applyLayout(); saveState(); });
bind('toggle-inspector', () => { inspectorOpen = !inspectorOpen; applyLayout(); saveState(); });
bind('fit', () => { zoomMode = 'fit'; zoom = 1; el('zoom').value = '1'; requestDraw(); saveState(); });
bind('actual', () => { zoomMode = 'actual'; requestDraw(); saveState(); });
window.addEventListener('resize', applyLayout);

// The dock resizes by drag or by tab switches, which never fires a window
// resize, so watch the stage itself.
let drawFrame = 0;
function requestDraw() {
  if (drawFrame) return;
  drawFrame = requestAnimationFrame(() => {
    drawFrame = 0;
    draw().catch(() => {});
  });
}
new ResizeObserver(() => { if (data) requestDraw(); }).observe(el('stage'));

parent.postMessage({type: 'gewu.view.ready'}, '*');
