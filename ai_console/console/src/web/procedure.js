/* ---------- procedures: the canvas of one procedure's step graph ---------- */
/* The design is ha-management docs/procedure-canvas.md. Blocks, edges, locks, pins and proposals
   come from the `procedures` feed and test runs from `procedure-runs`; a click is an act in the
   console's inbox that the watcher on the workstation applies, so the page holds no procedure state
   of its own. It keeps the acts the console has not acknowledged (the outbox, until the feed's
   `results` names their seq), the view (zoom, canvas height and the hidden panel, per browser) and
   the layout, saved in the console per procedure. */
const PC_W = 200;
const PC_H = 104;
const PC_BRANCH_ROW = 22;
const PC_GRID = 20;
const PC_MAX_AT = 100000;
const PC_MAX_NOTES = 24;
const PC_NOTE_LENGTH = 320;
/* Auto-arrange's spacing per direction: [between stages, between blocks of one stage]. */
const PC_GAP = { h: [260, 130], v: [170, 240] };
/* Auto lays the stages out vertically when they do not fit the canvas at this zoom. */
const PC_AUTO_ZOOM = 0.8;
const PC_ZOOM = [0.4, 1.5];
const PC_RUN_POLL_MS = 1000;
const PC_PACKET_MS = 650;
const PC_SAVE_MS = 1000;
/* With more events than this waiting, the page catches up without the packet animation. */
const PC_CATCH_UP = 8;
const PC_ACT_LIFE_MS = 24 * 3600 * 1000;
const PC_FINISHED = new Set(['done', 'failed', 'cancelled', 'stopped']);
const PC_OUTBOX = 'procedure.outbox';
const PC_VIEW = 'procedure.view';
const PC_NAME = 'procedure.name';

const PC = {
  name: store(PC_NAME), sel: null, vert: false, layout: null, layouts: new Map(),
  chosen: new Set(), multi: false, copied: [], noteDraft: null,
  pos: {}, graph: null, run: null, runPick: null, drag: null,
  refused: new Map(), dom: null, resize: null, poll: 0, polling: false, frame: 0, ask: null,
  view: (() => {
    try { return { zoom: 1, height: 560, wide: false, ...JSON.parse(store(PC_VIEW) || '{}') }; } catch (e) { return { zoom: 1, height: 560, wide: false }; }
  })(),
};
const pcSaveView = () => store(PC_VIEW, JSON.stringify(PC.view));
const pcDir = () => (PC.vert ? 'v' : 'h');
const pcSnap = (x) => clamp(Math.round(x / PC_GRID) * PC_GRID, 0, PC_MAX_AT);

/* ---------- the outbox of acts ---------- */
/* An act is written here under its key before the POST. It is sent again with the same key until the
   console records it (201 with its seq), and stays, drawn pending on its block, until the feed's
   results name that seq. A refusal from the console or the watcher shows on the block. */
let pcOutboxMemory = {};
let pcOutboxInMemory = false;
const pcPosting = new Set();
function pcOutbox() {
  let saved = null;
  try {
    if (!pcOutboxInMemory) saved = JSON.parse(store(PC_OUTBOX) ?? 'null');
  } catch (e) { /* a damaged outbox is read as the copy in memory */ }
  const entries = saved && typeof saved === 'object' ? saved : pcOutboxMemory;
  return Object.fromEntries(Object.entries(entries).filter(([key, e]) => OP_SHAPE.test(key) && e?.body?.key === key && Number.isFinite(e.created)));
}
function pcSaveOutbox(entries) {
  pcOutboxMemory = entries;
  if (pcOutboxInMemory) return;
  try { localStorage.setItem('ai-console.' + PC_OUTBOX, JSON.stringify(entries)); } catch (e) { pcOutboxInMemory = true; }
}
function pcChange(key, change) {
  const entries = pcOutbox();
  if (!entries[key]) return;
  const next = change(entries[key]);
  if (next) entries[key] = next;
  else delete entries[key];
  pcSaveOutbox(entries);
}
/* What an act is about, for its pending mark and its refusal: a block, a proposal, the test run. */
function actTarget(body) {
  if (body.op === 'test' || body.op === 'cancel-test') return body.procedure + '#run';
  if (body.op === 'accept' || body.op === 'reject') return body.procedure + '#' + body.args.proposal;
  if (pcVersionAct(body)) return body.procedure + '#versions';
  return body.procedure + '/' + (body.step ?? '*');
}
const pcVersionAct = (body) => body.op === 'load-history' || body.op === 'propose-revert';
const pcExpired = (e) => Date.now() - e.created > PC_ACT_LIFE_MS;
const pcPending = () => Object.values(pcOutbox()).filter((e) => !pcExpired(e)).map((e) => e.body);

function sendAct(body) {
  if (!ingressAccess?.writable) return;
  const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  PC.refused.delete(actTarget(body));
  if (body.op === 'test') PC.runPick = null;
  pcSaveOutbox({ ...pcOutbox(), [key]: { body: { ...body, key }, created: Date.now(), seq: null, tries: 0, error: null } });
  pcPaint();
  postAct(key);
}

async function postAct(key) {
  const entry = pcOutbox()[key];
  if (!entry || entry.seq != null || pcPosting.has(key)) return;
  pcPosting.add(key);
  try {
    const act = await requestJson('api/procedure/act', entry.body);
    if (act?.key !== key || !Number.isSafeInteger(act.seq)) throw new Error('The console did not return the recorded act.');
    pcChange(key, (e) => ({ ...e, seq: act.seq, error: null }));
  } catch (error) {
    if (error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) {
      PC.refused.set(actTarget(entry.body), error.message);
      pcChange(key, () => null);
    } else {
      pcChange(key, (e) => ({ ...e, tries: e.tries + 1, error: error.status ? error.message : 'the console could not be reached (' + error.message + ')' }));
    }
  } finally {
    pcPosting.delete(key);
    pcPaint();
  }
}

/* Each reading: an act whose seq the watcher reported leaves the outbox, a refused one says why on
   its block, and one the console has not recorded is sent again. */
function settleActs(results) {
  for (const [key, e] of Object.entries(pcOutbox())) {
    const result = e.seq != null ? own(results, String(e.seq)) : undefined;
    if (result) {
      if (result.status === 'refused') PC.refused.set(actTarget(e.body), result.reason || 'The watcher refused it.');
      pcChange(key, () => null);
    } else if (e.seq == null && !pcExpired(e)) postAct(key);
  }
}

/* ---------- the graph ---------- */
/* The edges drawn (a step's "fail stops the run" self edge is not one), the back edges found from
   the first step, each block's stage by the longest path over the rest, and the number of stages. */
function pcGraph(p) {
  const ids = new Set(p.nodes.map((n) => n.id));
  const ports = new Map(p.nodes.filter((n) => n.branch?.paths?.length).map((n) => [n.id, n.branch.paths]));
  const edges = p.edges.filter((e) => ids.has(e.from) && ids.has(e.to) && !(e.from === e.to && e.when === 'fail-stops'));
  const seen = {};
  const back = new Set();
  const visit = (id) => {
    seen[id] = 1;
    for (const e of edges) {
      if (e.from !== id) continue;
      if (seen[e.to] === 1) back.add(e);
      else if (!seen[e.to]) visit(e.to);
    }
    seen[id] = 2;
  };
  for (const id of [p.first, ...ids]) if (ids.has(id) && !seen[id]) visit(id);
  const ahead = edges.filter((e) => !back.has(e));
  const depth = Object.fromEntries([...ids].map((id) => [id, 0]));
  const indeg = Object.fromEntries([...ids].map((id) => [id, 0]));
  ahead.forEach((e) => indeg[e.to]++);
  const queue = [...ids].filter((id) => !indeg[id]);
  while (queue.length) {
    const id = queue.shift();
    for (const e of ahead) {
      if (e.from !== id) continue;
      depth[e.to] = Math.max(depth[e.to], depth[id] + 1);
      if (--indeg[e.to] === 0) queue.push(e.to);
    }
  }
  return { edges, ports, back, depth, stages: Math.max(0, ...Object.values(depth)) + 1 };
}

const pcHeight = (g, id) => PC_H + (g.ports.get(id)?.length ?? 0) * PC_BRANCH_ROW;

/* Auto-arrange: stages left to right (or top to bottom), each stage's blocks centred on the widest. */
function pcArrange(p, g, vert) {
  const [along, across] = PC_GAP[vert ? 'v' : 'h'];
  const levels = [];
  for (const n of p.nodes) (levels[g.depth[n.id]] ??= []).push(n.id);
  const gap = across - (vert ? PC_W : PC_H);
  const size = (id) => vert ? PC_W : pcHeight(g, id);
  const spans = levels.map((list) => list.reduce((sum, id) => sum + size(id) + gap, -gap));
  const widest = Math.max(0, ...spans.filter(isNum));
  const at = {};
  let stage = 40;
  levels.forEach((list, depth) => {
    let offset = 40 + (widest - spans[depth]) / 2;
    for (const id of list) {
      at[id] = vert ? [pcSnap(offset), pcSnap(stage)] : [pcSnap(stage), pcSnap(offset)];
      offset += size(id) + gap;
    }
    stage += vert ? along - PC_H + Math.max(...list.map((id) => pcHeight(g, id))) : along;
  });
  return at;
}

function pcAutoVert(g) {
  const width = PC.dom?.canvas.clientWidth;
  if (!width) return PC.vert;
  return g.stages * PC_GAP.h[0] + 180 > width / PC_AUTO_ZOOM;
}

/* The positions drawn: the saved ones for this direction, else auto-arranged. */
function pcPlace(p, g) {
  const auto = pcArrange(p, g, PC.vert);
  const saved = PC.layout.saved[pcDir()];
  PC.pos = Object.fromEntries(p.nodes.map((n) => {
    const at = own(saved, n.id);
    return [n.id, Array.isArray(at) && at.length === 2 && at.every(isNum) ? at : auto[n.id]];
  }));
}

function pcPort(id, side, branch = -1) {
  const [x, y] = PC.pos[id];
  if (branch >= 0) return [x + PC_W, y + PC_H + PC_BRANCH_ROW * (branch + 0.5)];
  return PC.vert ? [x + PC_W / 2, side === 'out' ? y + pcHeight(PC.graph, id) : y] : [side === 'out' ? x + PC_W : x, y + PC_H / 2];
}
const pcPortIndex = (e) => PC.graph.ports.get(e.from)?.findIndex((p) => p.when === e.when && p.to === e.to) ?? -1;
/* An edge's cubic: an edge to the next stage bows along the direction; a back edge, or one that skips
   a stage, goes around the blocks so it never runs behind one. */
function pcCurve(e, around) {
  const branch = pcPortIndex(e);
  const a = pcPort(e.from, 'out', branch);
  const b = pcPort(e.to, 'in');
  if (around) {
    const r = PC_H / 2 + 60;
    return PC.vert ? [a, [a[0] + PC_W / 2 + r, a[1] + 60], [b[0] + PC_W / 2 + r, b[1] - 60], b]
      : [a, [a[0] + 60, a[1] + r * 2], [b[0] - 60, b[1] + r * 2], b];
  }
  if (PC.vert) {
    const d = Math.max(50, Math.abs(b[1] - a[1]) / 2);
    return [a, branch >= 0 ? [a[0] + 60, a[1]] : [a[0], a[1] + d], [b[0], b[1] - d], b];
  }
  const d = Math.max(60, Math.abs(b[0] - a[0]) / 2);
  return [a, [a[0] + d, a[1]], [b[0] - d, b[1]], b];
}
const pcAround = (g, e) => g.back.has(e) || g.depth[e.to] - g.depth[e.from] > 1;
const pcPath = ([a, c1, c2, b]) => `M${a[0]} ${a[1]} C${c1[0]} ${c1[1]},${c2[0]} ${c2[1]},${b[0]} ${b[1]}`;
function pcBezier([a, c1, c2, b], t) {
  const u = 1 - t;
  return [0, 1].map((k) => u * u * u * a[k] + 3 * u * u * t * c1[k] + 3 * u * t * t * c2[k] + t * t * t * b[k]);
}
const pcEdgeKind = (when) => when === 'ok' ? '' : /^fail/.test(when) ? 'fail' : 'cond';
const pcEdgeKey = (e) => JSON.stringify([e.from, e.to, e.when]);

/* ---------- test runs, drawn from their events ---------- */
function pcRunsOf(name) {
  const feed = feedData('procedure-runs');
  return [...(feed?.runs ?? []), ...(feed?.history ?? [])].filter((r) => r.procedure === name)
    .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
}
const pcActiveTest = (name) => pcRunsOf(name).find((r) => r.mode === 'test' && pcRunActive(r));
/* The run shown: the one picked, else the newest active test run, active run, or finished test run. */
function pcPickRun(name) {
  const runs = pcRunsOf(name);
  const active = (r) => !PC_FINISHED.has(r.status);
  return runs.find((r) => r.id === PC.runPick) ?? runs.find((r) => active(r) && r.mode === 'test') ?? runs.find(active)
    ?? runs.find((r) => r.mode === 'test') ?? runs[0] ?? null;
}
const pcRunActive = (r) => !!r && !PC_FINISHED.has(r.status);

const PC_TONES = {
  run: 'working', running: 'working', wait: 'dependency', paused: 'dependency',
  ok: 'ok', done: 'ok', bad: 'bad', failed: 'bad', stopped: 'bad',
  skip: 'unk', pin: 'violet', warn: 'warn', dependency: 'dependency',
};
const pcTone = (state) => own(PC_TONES, state) ?? 'unk';

function pcEndState(ev) {
  if (ev.source === 'pinned') return 'pin';
  if (ev.source === 'disabled' || ev.status === 'skip') return 'skip';
  if (/fail|rejected/.test(ev.status)) return 'bad';
  if (ev.status === 'await' || ev.status === 'wait' || ev.status === 'stop' || ev.status === 'report-unavailable') return 'dependency';
  if (ev.status === 'drift-found') return 'warn';
  return 'ok';
}

/* One event's change to the run as drawn; a step-end returns the edge its packet travels. */
function pcApplyEvent(r, ev, live) {
  const node = (id) => (r.nodes[id] ??= {});
  r.last = ev.seq;
  if (ev.event === 'run-start') {
    Object.assign(r, { nodes: {}, io: {}, gate: null, log: [], ended: null, walked: new Set(), stage: '' });
    r.log.push(['', '', 'Run started' + (isNum(ev.stages) ? ', ' + plural(ev.stages, 'stage', 'stages') : '')]);
  } else if (ev.event === 'step-start') {
    const n = node(ev.step);
    const behind = live ? 0 : Math.max(0, nowMs() - tms(ev.t));
    Object.assign(n, { st: 'run', expected: isNum(ev.expected_ms) && ev.expected_ms > 0 ? ev.expected_ms : null, t0: performance.now() - (behind || 0) });
    r.stage = 'Stage ' + ev.stage + ' of ' + ev.stages + ': ' + ev.step;
  } else if (ev.event === 'step-end') {
    const n = node(ev.step);
    n.st = pcEndState(ev);
    n.flash = live ? performance.now() : 0;
    r.io[ev.step] = ev;
    if (r.gate?.step === ev.step) r.gate = null;
    r.log.push([n.st, ev.step, ev.source + ', ' + ev.status + (isNum(ev.duration_ms) ? ', ' + fmtMs(ev.duration_ms) : '')]);
    if (ev.edge?.to) {
      const edge = { from: ev.step, to: ev.edge.to, when: ev.edge.when };
      r.walked.add(pcEdgeKey(edge));
      return edge;
    }
  } else if (ev.event === 'gate-wait') {
    node(ev.step).st = 'wait';
    r.gate = { step: ev.step, question: ev.question };
    r.log.push(['wait', ev.step, 'waiting for your answer', 'warn']);
  } else if (ev.event === 'run-end') {
    r.ended = ev.status || 'done';
    r.stage = '';
    r.gate = null;
    r.log.push([r.ended === 'done' ? 'ok' : 'bad', '', 'Run ' + r.ended, pcTone(r.ended)]);
  }
  return null;
}

function pcRunState(doc) {
  return { id: doc.id, mode: doc.mode, status: doc.status, current: doc.current, definition: doc.definition_sha256,
    queued: 0, last: 0, queue: [], nodes: {}, io: {},
    gate: null, log: [], ended: null, walked: new Set(), stage: '', pumping: false, gone: false };
}

function pcLoadTrail(run, trail) {
  run.nodes = {};
  run.io = {};
  run.log = [];
  run.walked.clear();
  let previous;
  for (const entry of trail) {
    const state = entry.result === 'await' ? 'wait' : pcEndState({ status: entry.result });
    run.nodes[entry.step] = { st: state };
    run.io[entry.step] = { recorded: entry };
    run.log.push([state, entry.step, entry.result + ' · ' + localStamp(tms(entry.at))]);
    if (previous && previous !== entry.step) run.walked.add(previous + '>' + entry.step);
    previous = entry.step;
  }
}
/* A run's status as drawn: its events first, so a run is not called done before they are shown. */
const pcRunStatus = (r) => r.ended ?? (r.queue.length || r.pumping ? 'running' : r.status);
const pcRunTone = (r) => r.gate ? 'warn' : pcTone(pcRunStatus(r));

/* New events join the run's queue in seq order. A run opened mid-way replays without the delays;
   later events animate, one at a time, a step-end's packet before the next event. */
function pcIngest(r, events, animate) {
  for (const ev of events) {
    if (!isNum(ev?.seq) || ev.seq <= r.queued) continue;
    r.queue.push(ev);
    r.queued = ev.seq;
  }
  if (!animate) {
    while (r.queue.length) pcApplyEvent(r, r.queue.shift(), false);
    return;
  }
  pcPump(r);
}
async function pcPump(r) {
  if (r.pumping) return;
  r.pumping = true;
  try {
    while (r.queue.length && PC.run === r) {
      const edge = pcApplyEvent(r, r.queue.shift(), true);
      pcPaint();
      if (edge && r.queue.length < PC_CATCH_UP && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) await pcPacket(edge);
    }
  } finally {
    r.pumping = false;
    pcPaint();
  }
}

function pcPacket(edge) {
  return new Promise((done) => {
    const e = PC.graph?.edges.find((x) => pcEdgeKey(x) === pcEdgeKey(edge));
    if (!PC.dom || !e || !PC.pos[e.from] || !PC.pos[e.to]) { done(); return; }
    const dot = s('circle', { r: 5, class: 'pc-pkt' });
    PC.dom.packets.append(dot);
    const t0 = performance.now();
    const step = (t) => {
      const k = Math.min(1, Math.max(0, (t - t0) / PC_PACKET_MS));
      const [x, y] = pcBezier(pcCurve(e, pcAround(PC.graph, e)), k);
      dot.setAttribute('cx', x);
      dot.setAttribute('cy', y);
      if (k < 1 && dot.isConnected) requestAnimationFrame(step);
      else { dot.remove(); done(); }
    };
    requestAnimationFrame(step);
  });
}

/* A running block's bar fills over the step's expected time; without one it pulses. */
function pcBars() {
  if (PC.frame) return;
  const frame = () => {
    PC.frame = 0;
    let any = false;
    for (const el of PC.dom?.stage.querySelectorAll('.pc-node.running') ?? []) {
      const n = PC.run?.nodes[el.dataset.step];
      if (!n?.expected) continue;
      any = true;
      el.querySelector('.pc-prog b').style.width = Math.min(100, (performance.now() - n.t0) / n.expected * 100) + '%';
    }
    if (any) PC.frame = requestAnimationFrame(frame);
  };
  PC.frame = requestAnimationFrame(frame);
}

/* While an active run is shown, its newer events are read every second. */
function pcSchedulePoll() {
  clearTimeout(PC.poll);
  PC.poll = 0;
  const r = PC.run;
  if (!r || r.gone || PC.polling || !pcRunActive(r) || S.tab !== 'procedures') return;
  PC.poll = setTimeout(pcPollRun, PC_RUN_POLL_MS);
}
async function pcPollRun() {
  PC.poll = 0;
  const r = PC.run;
  if (!r || S.tab !== 'procedures') return;
  if (document.hidden) { pcSchedulePoll(); return; }
  PC.polling = true;
  try {
    const reply = await readReply('api/procedure/run?id=' + encodeURIComponent(r.id) + '&after=' + r.queued);
    if (PC.run === r) {
      r.status = reply.status;
      r.current = reply.current;
      pcIngest(r, reply.events || [], true);
    }
  } catch (e) {
    if (e.status === 404) r.gone = true;
  } finally {
    PC.polling = false;
  }
  if (PC.run === r) { pcPaint(); pcSchedulePoll(); }
}

/* ---------- layout: saved in the console, view per browser ---------- */
function pcAdoptLayout(p) {
  const entry = own(S.procedure?.layouts?.procedures, p.name);
  const revision = entry?.revision ?? 0;
  const at = entry?.at ?? '';
  let layout = PC.layouts.get(p.name);
  if (!layout || (!layout.saving && PC.drag?.layout !== layout
      && (!layout.pending.size || layout.reload) && PC.noteDraft?.name !== p.name
      && (revision > layout.revision || (!revision && at > layout.at)))) {
    layout = {
      name: p.name, at, revision, mode: ['auto', 'h', 'v'].includes(entry?.mode) ? entry.mode : 'auto',
      saved: { h: { ...entry?.h }, v: { ...entry?.v } }, notes: { ...entry?.notes },
      history: [], pending: new Set(), timer: 0, saving: false, error: '', conflict: false,
    };
    PC.layouts.set(p.name, layout);
  }
  if (PC.layout?.name !== p.name) {
    PC.chosen.clear();
    PC.sel = null;
    PC.drag = null;
    pcCloseNote();
    PC.dom.search.value = '';
  }
  PC.layout = layout;
}

const pcCanEdit = () => ingressAccess?.writable && PC.layout && !PC.layout.conflict;
const pcSnapshot = ({ mode, saved, notes }) => ({ mode, saved, notes });
function pcEditLayout(change, directions = [pcDir()]) {
  const layout = PC.layout;
  if (!pcCanEdit()) return false;
  layout.history.push(pcSnapshot(layout));
  if (layout.history.length > 30) layout.history.shift();
  change(layout);
  pcQueueSave(layout, directions);
  pcPaint();
  return true;
}
function pcUndo() {
  const layout = PC.layout;
  if (!pcCanEdit() || !layout.history.length) return false;
  const previous = layout.history.pop();
  const directions = ['h', 'v'].filter((d) => previous.saved[d] !== layout.saved[d]);
  Object.assign(layout, previous);
  pcQueueSave(layout, directions.length ? directions : [pcDir()]);
  pcPaint();
  return true;
}
function pcQueueSave(layout, directions) {
  for (const dir of directions) layout.pending.add(dir);
  clearTimeout(layout.timer);
  layout.timer = setTimeout(() => pcSaveLayout(layout), PC_SAVE_MS);
}
async function pcSaveLayout(layout) {
  if (layout.saving || layout.conflict || !layout.pending.size) return;
  layout.saving = true;
  if (PC.layout === layout) pcEditorState();
  let direction;
  try {
    while (layout.pending.size) {
      direction = layout.pending.values().next().value;
      layout.pending.delete(direction);
      const saved = await requestJson('api/procedure/layout', {
        procedure: layout.name, mode: layout.mode, direction, positions: layout.saved[direction],
        notes: layout.notes, base_revision: layout.revision,
      });
      layout.revision = saved.revision;
      layout.at = saved.at;
      layout.error = '';
    }
  } catch (e) {
    layout.pending.add(direction);
    layout.conflict = e.status === 409;
    layout.error = 'The layout was not saved. ' + e.message;
  } finally {
    layout.saving = false;
    if (PC.layout === layout) pcEditorState();
  }
}

function pcSetZoom(z) {
  PC.view.zoom = clamp(Math.round(z * 10) / 10, ...PC_ZOOM);
  pcSaveView();
  pcPaint();
}
function pcFit() {
  const cv = PC.dom.canvas;
  const [w, ht] = pcContentSize();
  pcSetZoom(Math.min(cv.clientWidth / (w + 40), PC.vert ? 1 : cv.clientHeight / (ht + 60), 1));
}
function pcDirection(mode) {
  if (PC.layout.mode !== mode) pcEditLayout((layout) => { layout.mode = mode; });
}
function pcArrangeNow() {
  const dir = pcDir();
  pcEditLayout((layout) => { layout.saved = { ...layout.saved, [dir]: {} }; });
}

/* ---------- drawing ---------- */
function pcProcedure() {
  const list = feedData('procedures')?.procedures ?? [];
  return list.find((p) => p.name === PC.name) ?? list[0] ?? null;
}
const pcNode = (p, id) => p.nodes.find((n) => n.id === id);
const pcBlocks = (p) => p.nodes.filter((n) => n.kind !== 'done');
const pcIsGate = (n) => n.step_kind === 'approve';
const pcStartsChild = (n) => n?.step_kind === 'start-procedure';
const pcProposalsOn = (p, id) => (p.proposals ?? []).filter((x) =>
  (!x.status || x.status === 'open') && (x.step === id || (x.touches_locked ?? []).includes(id)));
function pcPendingOn(p, id, pending) {
  return pending.some((b) => b.procedure === p.name && (b.op === 'lock-all' ? own(b.base, id) !== undefined
    : b.op === 'accept' || b.op === 'reject' ? pcProposalsOn(p, id).some((x) => x.id === b.args?.proposal)
      : b.op !== 'test' && b.op !== 'cancel-test' && b.step === id));
}
/* A block's state in the run shown; a run that carries no events marks its current step. */
function pcState(id) {
  const r = PC.run;
  if (!r) return '';
  const st = r.nodes[id]?.st;
  if (st) return st;
  return !r.queued && pcRunActive(r) && r.current === id ? 'run' : '';
}

function pcButton(label, attrs, onclick) {
  return h('button', { type: 'button', ...attrs, disabled: attrs?.disabled || !ingressAccess?.writable, onclick }, label);
}

function pcLockButtons(p, n, busy) {
  const lock = n.lock ?? {};
  const act = (op, extra = {}) => sendAct({ op, procedure: p.name, step: n.id, ...extra });
  if (lock.locked && lock.changed) {
    return [pcButton('Relock', { class: 'danger', disabled: busy, 'data-a': 'relock', title: 'Lock what the block is now' }, () => act('lock', { base: n.hash })),
      pcButton('Unlock', { disabled: busy, 'data-a': 'unlock' }, () => act('unlock'))];
  }
  return [lock.locked
    ? pcButton('Locked', { class: 'on', disabled: busy, 'data-a': 'unlock', title: 'Unlock this block' }, () => act('unlock'))
    : pcButton('Unlocked', { disabled: busy, 'data-a': 'lock', title: 'Lock this block as shown' }, () => act('lock', { base: n.hash }))];
}

function pcNodeEl(p, n, pending) {
  const st = pcState(n.id);
  const tone = PC.run?.gate?.step === n.id ? 'warn' : pcTone(st);
  const busy = pcPendingOn(p, n.id, pending);
  const refused = PC.refused.get(p.name + '/' + n.id);
  const terminal = n.kind === 'done';
  const ports = PC.graph.ports.get(n.id);
  const flash = PC.run?.nodes[n.id]?.flash;
  const cls = ['pc-node', PC.chosen.has('step/' + n.id) ? 'sel' : '', n.lock?.locked ? 'locked' : '', n.lock?.changed ? 'changed' : '', n.disabled ? 'disabled' : '',
    pcProposalsOn(p, n.id).length ? 'proposal' : '', pcIsGate(n) ? 'gate' : '', n.pin ? 'pinned' : '', terminal ? 'terminal' : '',
    st === 'wait' ? 'waiting' : '', st === 'run' ? 'running' : '', st === 'ok' && flash && performance.now() - flash < 600 ? 'done' : '',
    busy ? 'pending' : '', refused ? 'refused' : ''].filter(Boolean).join(' ');
  const [x, y] = PC.pos[n.id];
  const run = PC.run?.nodes[n.id];
  const width = ['ok', 'pin', 'bad', 'skip', 'warn', 'dependency'].includes(st) ? 100 : 0;
  const ordinaryOut = !terminal && (!ports || PC.graph.edges.some((e) => e.from === n.id && pcPortIndex(e) < 0));
  return h('div', { class: cls, style: `left:${x}px;top:${y}px;height:${pcHeight(PC.graph, n.id)}px;--pc-port-top:${PC_H / 2}px`,
    'data-step': n.id, 'data-item': 'step/' + n.id, 'data-state': st || null, 'data-tone': tone },
    h('div', { class: 'pc-hd in', 'aria-hidden': 'true' }),
    ordinaryOut ? h('div', { class: 'pc-hd out', 'aria-hidden': 'true' }) : null,
    h('button', { class: 'pc-nh', type: 'button', 'aria-label': 'Select step ' + n.id,
      'aria-pressed': PC.chosen.has('step/' + n.id) }, h('span', { class: 'pc-grip', 'aria-hidden': 'true' }, '::'), h('span', { class: 'pc-nm', title: n.id }, n.id),
      pcIsGate(n) ? h('span', { class: 'pc-tag gate' }, 'gate') : null,
      ports ? h('span', { class: 'pc-tag branch' }, n.branch.kind) : null,
      n.pin ? h('span', { class: 'pc-tag ' + (n.pin.stale ? 'stale' : 'pin'), title: n.pin.stale ? 'The block changed since this output was pinned; test runs ignore it' : null }, n.pin.stale ? 'stale pin' : 'pinned') : null,
      busy ? h('span', { class: 'pc-tag busy', 'data-pending': '' }, 'pending') : null,
      h('span', { class: 'pc-st ' + st, 'data-tone': tone, title: st || 'not run' })),
    h('div', { class: 'pc-nb' }, h('div', { class: 'pc-cmd', title: n.title }, n.title),
      h('div', { class: 'pc-prog' + (st === 'run' && !run?.expected ? ' ind' : '') }, h('b', { style: 'width:' + width + '%' })),
      terminal ? null : h('div', { class: 'pc-tg' }, pcLockButtons(p, n, busy),
        pcStartsChild(n) ? h('button', { type: 'button', 'data-view-child': '', 'aria-label': 'View child graph',
          title: 'View child graph', onclick: () => pcShowChild(p, n) }, 'Child') : null,
        pcButton(n.disabled ? 'Disabled' : 'Enabled', { class: n.disabled ? 'danger' : null, disabled: busy, 'data-a': n.disabled ? 'enable' : 'disable' },
          () => sendAct({ op: n.disabled ? 'enable' : 'disable', procedure: p.name, step: n.id })))),
    ports ? h('div', { class: 'pc-branch-paths', style: `top:${PC_H - 1}px;--branch-row:${PC_BRANCH_ROW}px`, 'aria-label': 'Branch outputs' },
      ports.map(({ when, to }) => h('div', { class: 'pc-branch-path', 'data-branch-when': when, title: when + ' to ' + to },
        h('span', null, when), h('span', { class: 'pc-branch-dot', 'aria-hidden': 'true' })))) : null);
}

/* The blocks' places and the edges between them, redrawn as a block moves. */
function pcDrawGeometry() {
  const d = PC.dom, g = PC.graph, p = pcProcedure();
  if (!d || !g || !p) return;
  for (const el of d.stage.querySelectorAll('.pc-node')) {
    const at = PC.pos[el.dataset.step];
    if (at) { el.style.left = at[0] + 'px'; el.style.top = at[1] + 'px'; }
  }
  const r = PC.run;
  const flowing = r && pcRunStatus(r) === 'running';
  const off = new Set(p.nodes.filter((n) => n.disabled).map((n) => n.id));
  d.lines.replaceChildren(...g.edges.map((e) => s('path', {
    class: [pcEdgeKind(e.when), off.has(e.from) || off.has(e.to) ? 'off' : '', flowing && r.walked.has(pcEdgeKey(e)) ? 'flow' : ''].filter(Boolean).join(' ') || null,
    d: pcPath(pcCurve(e, pcAround(g, e))), 'data-edge': e.from + '>' + e.to, 'data-when': e.when,
  }, s('title', null, e.from + ' to ' + e.to + (e.when === 'ok' ? '' : ', when ' + e.when)))));
  pcDrawNotes();
  let [w, ht] = pcContentSize();
  const z = PC.view.zoom;
  w = Math.max(w + 140, d.canvas.clientWidth / z);
  ht = Math.max(ht + (PC.vert ? 80 : 140), PC.vert ? 0 : (d.canvas.clientHeight - 4) / z);
  Object.assign(d.stage.style, { width: w + 'px', height: ht + 'px', transform: `scale(${z})` });
  Object.assign(d.sizer.style, { width: w * z + 'px', height: ht * z + 'px' });
  pcDrawMap(w, ht);
}

function pcIo(p, n) {
  const ev = PC.run?.io[n.id];
  if (ev?.recorded) {
    return [h('div', { class: 'pc-kv' }, h('span', { class: 'dim' }, 'Result'),
      h('b', { class: 'mono', 'data-tone': pcTone(pcEndState({ status: ev.recorded.result })) }, ev.recorded.result)),
    h('div', { class: 'pc-kv' }, h('span', { class: 'dim' }, 'Recorded'),
      h('b', { class: 'mono' }, localStamp(tms(ev.recorded.at))))];
  }
  if (ev) {
    const lines = (o) => Object.entries(o || {}).map(([k, v]) => k + ': ' + (typeof v === 'string' ? v : JSON.stringify(v))).join('\n');
    return [h('div', { class: 'pc-kv' }, h('span', { class: 'dim' }, 'Exit'), h('b', { class: 'mono ' + (ev.exit === 0 ? 't-ok' : ev.exit == null ? 'faint' : 't-bad') }, ev.exit ?? 'none')),
      h('div', { class: 'pc-kv' }, h('span', { class: 'dim' }, 'Duration'), h('b', { class: 'mono' }, fmtMs(ev.duration_ms))),
      h('div', { class: 'pc-kv' }, h('span', { class: 'dim' }, 'Source'), h('b', { class: 'mono', 'data-tone': pcTone(pcEndState(ev)) }, ev.source + ', ' + ev.status)),
      h('div', { class: 'pc-lbl' }, 'Input'), h('pre', null, lines(ev.input) || 'none'),
      h('div', { class: 'pc-lbl' }, 'Output'), h('pre', null, lines(ev.outputs) || 'none'),
      h('div', { class: 'pc-lbl' }, 'Stderr'), h('pre', { class: ev.stderr ? 't-warn' : 'faint' }, ev.stderr || 'empty')];
  }
  if (PC.runPick) return [h('p', { class: 'sub' }, 'This block has no recorded result in the selected run.')];
  const last = n.last;
  if (last) {
    return [h('div', { class: 'pc-kv' }, h('span', { class: 'dim' }, 'Status'),
      h('b', { class: 'mono', 'data-tone': pcTone(pcEndState(last)) }, last.status)),
      h('div', { class: 'pc-kv' }, h('span', { class: 'dim' }, 'Exit'), h('b', { class: 'mono' }, last.exit ?? 'none')),
      h('div', { class: 'pc-kv' }, h('span', { class: 'dim' }, 'Duration'), h('b', { class: 'mono' }, fmtMs(last.duration_ms))),
      h('p', { class: 'sub' }, 'From ' + last.run + '. Its input and output show while that run is the one shown.')];
  }
  return [h('span', { class: 'faint mono pc-small' }, 'Run the block or the sequence to see its input and output.')];
}

function pcProposalBox(p, x) {
  const busy = pcPending().some((b) => (b.op === 'accept' || b.op === 'reject') && b.procedure === p.name && b.args?.proposal === x.id);
  const refused = PC.refused.get(p.name + '#' + x.id);
  const act = (op) => sendAct({ op, procedure: p.name, args: { proposal: x.id }, base: x.base_sha256 });
  const locked = x.touches_locked ?? [];
  const disabled = busy || !!x.revert_of && !ingressAccess?.procedure_owner;
  return h('div', { class: 'pc-proposal', 'data-proposal': x.id },
    h('div', { class: 'mono t-warn pc-small' }, 'Proposal ' + x.id + (x.by ? ' by ' + x.by : '')),
    x.revert_of ? h('div', { class: 'mono pc-small pc-version-id' }, 'Restore version ' + x.revert_of) : null,
    h('div', { class: 'dim pc-small' }, x.reason || 'No reason given'),
    h('div', { class: 'dim pc-small' }, locked.length
      ? 'Touches the locked ' + plural(locked.length, 'block', 'blocks') + ' ' + locked.join(', ') + '.'
      : 'Touches no locked blocks.'),
    x.diff ? h('pre', { class: 'pc-diff' }, x.diff) : null,
    h('div', { class: 'btns' }, pcButton(locked.length ? 'Accept and relock' : 'Accept', { class: 'ok', disabled }, () => act('accept')),
      pcButton('Reject', { class: 'danger', disabled }, () => act('reject'))),
    busy ? h('p', { class: 'sub', role: 'status' }, 'Sent; waiting for the watcher.') : null,
    refused ? h('p', { class: 't-bad', role: 'alert' }, refused) : null);
}

function pcFailureFields(p, n) {
  const f = n.failure;
  const original = f.on_fail === 'stop' ? 'stop' : f.on_fail === f.on_ok ? 'continue' : 'branch';
  const recovery = p.nodes.filter((b) => b.id !== n.id || f.on_fail === n.id);
  const retry = h('input', { type: 'checkbox', checked: f.retry, 'data-failure-retry': '', onchange: () => update() });
  const mode = h('select', { 'data-failure-mode': '', onchange: () => update() },
    [['stop', 'Stop'], ['continue', 'Continue'], ['branch', 'Recovery block']].map(([value, label]) =>
      h('option', { value, selected: original === value }, label)));
  const target = h('select', { 'data-failure-target': '', onchange: () => update() },
    h('option', { value: '' }, 'Pick a block'),
    recovery.map((b) => h('option', { value: b.id, selected: original === 'branch' && f.on_fail === b.id }, b.title + ' (' + b.id + ')')));
  const route = h('label', { class: 'field' }, 'Recovery block', target);
  const propose = pcButton('Propose changes', { class: 'primary', 'data-propose-failure': '' }, () => {
    const current = pcProcedure();
    const args = { retry: retry.checked, mode: mode.value, ...(mode.value === 'branch' ? { target: target.value } : {}), test_args: {} };
    pcAskArgs(current, { op: 'propose-failure', procedure: p.name, step: n.id, base: p.sha256, args });
  });
  const fields = h('fieldset', { class: 'pc-failure-fields' },
    h('label', { class: 'pc-retry' }, retry, 'Retry eligible failures'),
    h('label', { class: 'field' }, 'On failure', mode),
    route, h('div', { class: 'btns' }, propose));
  function update(unavailable = fields.disabled) {
    fields.disabled = unavailable;
    route.hidden = mode.value !== 'branch';
    const destination = mode.value === 'branch' ? target.value : mode.value === 'continue' ? f.on_ok : 'stop';
    const changed = retry.checked !== f.retry || destination !== f.on_fail;
    propose.disabled = unavailable || !changed || mode.value === 'branch' && !target.value;
  }
  const remedies = f.remedies.length
    ? h('ul', { class: 'pc-remedies sub' },
      f.remedies.map((r) => h('li', {}, r.class + ' (' + (r.action === 'fix' ? 'Fix' : 'Route') + ')')))
    : null;
  return { update, card: h('section', { class: 'card', 'data-failure-settings': '' },
    head('Failure settings', n.id), fields,
    remedies ? h('div', { 'data-failure-remedies': '' }, h('div', { class: 'pc-lbl' }, 'Existing remedies'), remedies) : null) };
}

/* Keep the failure fields mounted across feed reads, while the block's definition is unchanged. */
function pcFailurePaint(p, pending) {
  const d = PC.dom;
  const n = pcNode(p, PC.sel);
  const key = n?.failure && n.kind !== 'done' ? JSON.stringify([p.name, p.sha256, n.id, n.failure]) : null;
  if (d.failureKey !== key) {
    d.failureKey = key;
    d.failureFields = key ? pcFailureFields(p, n) : null;
    d.failure.hidden = !key;
    d.failure.replaceChildren(...(d.failureFields ? [d.failureFields.card] : []));
  }
  const asking = PC.ask?.body.op === 'propose-failure' && PC.ask.body.procedure === p.name;
  d.failureFields?.update(!ingressAccess?.writable || !/^[0-9a-f]{64}$/.test(p.sha256) || pcPendingOn(p, n.id, pending) || asking);
}

const pcCurrentVersion = (p, body) => p?.name === body.procedure && p.sha256 === body.base
  && p.history?.base === body.base && p.history?.head === body.args.head
  && p.history.versions.find((v) => v.commit === body.args.commit);

function pcVersionsPaint(p, feed) {
  const d = PC.dom;
  const history = p.history;
  const owner = !!ingressAccess?.procedure_owner;
  const supported = !!history || feed.watcher?.version_history === true;
  const pending = Object.values(pcOutbox()).find((e) => e.body.procedure === p.name && pcVersionAct(e.body) && !pcExpired(e));
  const asking = PC.ask?.body.op === 'propose-revert' && PC.ask.body.procedure === p.name;
  const target = p.name + '#versions';
  const refusal = PC.refused.get(target);
  const proposals = p.proposals.filter((x) => x.revert_of && (!x.status || x.status === 'open'));
  const key = JSON.stringify([p.name, p.sha256, history, owner, supported, pending, asking, refusal]);
  d.versionProposals.replaceChildren(...(proposals.length ? [h('section', { class: 'card', 'data-revert-proposals': '' },
    head('Revert proposals'), proposals.map((x) => pcProposalBox(p, x)))] : []));
  if (d.versionKey === key) return;
  d.versionKey = key;
  if ((!supported || !owner && !history) && !pending && !refusal) return d.versions.replaceChildren();

  const same = d.versionName === p.name;
  d.versionName = p.name;
  const current = !!history && history.base === p.sha256;
  const load = pcButton(current ? 'Refresh history' : 'Load history', {
    'data-load-history': '', disabled: !owner || !!pending || asking || !/^[0-9a-f]{64}$/.test(p.sha256),
  }, () => sendAct({ op: 'load-history', procedure: p.name, base: p.sha256 }));
  const select = h('select', { 'data-version-pick': '', 'aria-label': 'Saved version' });
  const detail = h('div', { class: 'pc-version-detail' });
  if (current && history.versions.length) {
    const selected = same ? d.versions.querySelector('[data-version-pick]')?.value : null;
    const versions = history.versions;
    const initial = versions.some((v) => v.commit === selected) ? selected : versions[0].commit;
    select.replaceChildren(...versions.map((v) => h('option', { value: v.commit, selected: v.commit === initial },
      v.commit.slice(0, 8) + ' ' + (v.subject || 'No commit subject'))));
    function paint() {
      const v = versions.find((revision) => revision.commit === select.value);
      if (!v) return;
      const installed = v.sha256 === p.sha256;
      const runnable = !!v.args;
      const body = { op: 'propose-revert', procedure: p.name, base: p.sha256, args: { head: history.head, commit: v.commit, test_args: {} } };
      detail.replaceChildren(...[
        h('div', { class: 'pc-version-id mono pc-small' }, v.commit, ' · ', h('time', { datetime: v.at }, localStamp(tms(v.at)))),
        installed ? h('p', { class: 'sub' }, 'This version is installed.') : null,
        v.diff ? h('pre', { class: 'pc-diff', tabindex: 0, 'aria-label': 'Changes this revert would make', 'data-version-diff': '', 'data-no-swipe': '' }, v.diff) : null,
        v.truncated ? h('p', { class: 'sub' }, 'Preview shortened. Review the full diff in the proposal.') : null,
        !installed && !runnable ? h('p', { class: 'sub' }, 'This version cannot be rehearsed by the current watcher.') : null,
        owner && !installed && runnable ? pcButton('Propose revert', { class: 'primary', 'data-propose-revert': '', disabled: !!pending || asking },
          () => {
            const revision = pcCurrentVersion(pcProcedure(), body);
            if (revision?.args && ingressAccess?.procedure_owner) pcAskArgs(revision, body);
          }) : null,
      ].filter(Boolean));
    }
    select.onchange = paint;
    paint();
  }
  const status = pending && (pending.error ? 'Sending again: ' + pending.error : pending.seq == null ? 'Sending…'
    : pending.body.op === 'load-history' ? 'Waiting for the watcher to load history.' : 'Waiting for the offline rehearsal.');
  d.versions.replaceChildren(h('section', { class: 'card pc-versions', 'data-version-history': '' },
    head('Version history'), owner ? h('div', { class: 'btns' }, load) : null,
    status ? h('p', { class: 'sub', role: 'status', 'data-version-pending': '' }, status) : null,
    refusal ? h('div', { class: 'row' }, h('p', { class: 't-bad', role: 'alert', 'data-version-refused': '' }, refusal),
      h('button', { type: 'button', class: 'ghost', onclick: () => { PC.refused.delete(target); pcPaint(); } }, 'Dismiss')) : null,
    history && !current ? h('p', { class: 'sub', 'data-version-stale': '' }, 'The procedure changed. Load its current history to compare versions.')
      : current && !history.versions.length ? h('p', { class: 'sub' }, 'The watcher found no saved versions.')
        : current ? h('label', { class: 'field' }, 'Saved version', select) : null,
    current ? detail : null));
}

/* A test of a procedure that takes args asks for them first, prefilled from its newest run that
   has them all (an arg with choices only when that value is listed); one that takes none starts at
   once. The args go beside the mode. */
function pcStartTest(p, mode, step) {
  const names = Object.keys(p.args ?? {});
  const body = { op: 'test', procedure: p.name, ...(step ? { step } : {}), args: { mode } };
  const run = (p.runs ?? []).filter((r) => names.every((k) => typeof r.args?.[k] === 'string'))
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
  pcAskArgs(p, body, run?.args);
}

function pcAskArgs(p, body, remembered) {
  const names = Object.keys(p.args ?? {});
  if (!names.length) return sendAct(body);
  const values = Object.fromEntries(names.map((k) => {
    const v = remembered?.[k] ?? '';
    const choices = p.args[k]?.choices;
    return [k, !choices || choices.includes(v) ? v : ''];
  }));
  PC.ask = { body, values, defs: p.args };
  pcPaint();
}

/* The args form, drawn once per ask so a feed reading keeps what was typed and the focus. */
function pcAskPaint(p) {
  const d = PC.dom;
  const ask = PC.ask?.body.procedure === p.name ? PC.ask : null;
  const revert = ask?.body.op === 'propose-revert';
  const stale = revert && !pcCurrentVersion(p, ask.body)?.args;
  if (d.askFor === ask && d.askStale === stale) return;
  d.askFor = ask;
  d.askStale = stale;
  if (!ask) return d.ask.replaceChildren();
  const failure = ask.body.op === 'propose-failure';
  const proposal = failure || revert;
  const kind = revert ? 'revert' : failure ? 'failure' : 'test';
  const filled = () => Object.values(ask.values).every((v) => v.trim() !== '');
  const allowed = () => revert ? ingressAccess?.procedure_owner && pcCurrentVersion(pcProcedure(), ask.body)?.args : ingressAccess?.writable;
  const start = pcButton(proposal ? 'Rehearse proposal' : 'Start test',
    { class: 'primary', ['data-' + kind + '-start']: '', disabled: !filled() || !allowed() }, () => {
    if (!allowed()) return;
    PC.ask = null;
    const values = Object.fromEntries(Object.entries(ask.values).map(([k, v]) => [k, v.trim()]));
    const args = { ...ask.body.args, ...(proposal ? { test_args: values } : values) };
    sendAct({ ...ask.body, args });
  });
  const what = revert ? 'Rehearse revert to ' + ask.body.args.commit.slice(0, 8) : failure ? 'Rehearse failure settings for ' + ask.body.step
    : (ask.body.step ? { only: 'Test ', to: 'Run to ', from: 'Run from ' }[ask.body.args.mode] + ask.body.step : 'Test sequence') + ': ' + p.name + ' takes args';
  d.ask.replaceChildren(h('div', { class: 'pc-ask', ['data-' + kind + '-args']: '' },
    h('div', { class: 'mono pc-small' }, what),
    stale ? h('p', { class: 't-bad', role: 'alert' }, 'This history changed. Cancel and choose a revision from the current history.') : null,
    Object.entries(ask.defs).map(([k, def]) => {
      const set = (e) => { ask.values[k] = e.target.value; start.disabled = !filled() || !allowed(); };
      /* An arg with choices takes only a listed value: a select, empty until one is picked. */
      const field = Array.isArray(def?.choices)
        ? h('select', { 'data-arg': k, onchange: set },
          ask.values[k] === '' ? h('option', { value: '', selected: true, disabled: true }, 'Pick one') : null,
          def.choices.map((c) => h('option', { value: c, selected: c === ask.values[k] }, c)))
        : h('input', { type: 'text', 'data-arg': k, value: ask.values[k], spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off',
          placeholder: def?.type === 'github-repo' ? 'owner/repo' : null, oninput: set });
      return h('label', { class: 'field' }, k, field, def?.help ? h('span', { class: 'sub pc-small' }, def.help) : null);
    }),
    h('div', { class: 'btns' }, start,
      h('button', { type: 'button', ['data-' + kind + '-cancel']: '', onclick: () => { PC.ask = null; pcPaint(); } }, 'Cancel'))));
  /* The form sits above the canvas, off screen on a phone or after a block's test button: bring it
     into view and put the cursor in its first empty field. */
  d.ask.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  [...d.ask.querySelectorAll('[data-arg]')].find((i) => i.value === '')?.focus({ preventScroll: true });
}

function pcGateCard(p) {
  const g = PC.run?.gate;
  if (!g) return null;
  const key = 'question:' + g.question;
  const sent = submitting(key) || oracleState.pending.some((i) => i.kind === 'answer' && i.target === g.question);
  const refusal = oracleState.refusals.get(key);
  const answer = (label) => sendOracle(key, 'answer', { qid: g.question, labels: [label], own: null });
  return h('div', { class: 'card', 'data-gate': g.step },
    head('Approval needed', PC.run.mode === 'test' ? 'Test run' : null),
    h('div', { class: 'pc-approve' }, h('div', { class: 'mono t-warn pc-small' }, g.step),
      h('div', { class: 'dim pc-small' }, (pcNode(p, g.step)?.title || g.step) + '. The run is paused until you answer; the question is on the Questions page too.'),
      h('div', { class: 'btns' }, pcButton('Approve', { class: 'ok', disabled: sent, 'data-gate-answer': 'Approve' }, () => answer('Approve')),
        pcButton('Reject', { class: 'danger', disabled: sent, 'data-gate-answer': 'Reject' }, () => answer('Reject'))),
      sent ? h('p', { class: 'sub', role: 'status' }, 'Answer sent; the run goes on at the watcher\'s next pass.') : null,
      refusal ? h('p', { class: 't-bad', role: 'alert' }, refusal) : null));
}

function pcTestResultCounts(r) {
  if (r?.mode !== 'test') return null;
  const results = Object.values(r.io).filter((ev) => ev.event === 'step-end');
  if (!results.length) return null;
  const sources = [['live', 'live read'], ['faked', 'simulated action'], ['pinned', 'pinned result']];
  return h('p', { class: 'sub pc-test-results', 'data-test-result-counts': '' },
    sources.flatMap(([source, label], i) => [
      i ? ', ' : '',
      h('span', { 'data-result-source': source }, plural(results.filter((ev) => ev.source === source).length, label, label + 's')),
    ]));
}

function pcRunCard(p) {
  const r = PC.run;
  const runs = pcRunsOf(p.name);
  const counts = pcTestResultCounts(r);
  const tally = { ok: 0, pin: 0, skip: 0, bad: 0 };
  for (const n of Object.values(r?.nodes ?? {})) if (n.st in tally) tally[n.st]++;
  const pick = runs.length ? h('select', { 'aria-label': 'Run shown', 'data-run-pick': '', onchange: (e) => { PC.runPick = e.target.value || null; pcUpdate(); } },
    h('option', { value: '', selected: !PC.runPick }, 'Follow latest run'),
    runs.map((x) => h('option', { value: x.id, selected: x.id === PC.runPick },
      (x.mode === 'test' ? 'Test' : 'Live') + ' · ' + localStamp(tms(x.started_at || x.updated_at)) + ' · ' + x.status))) : null;
  return h('div', { class: 'card', 'data-run': r?.id ?? '' },
    head('Run history', r ? h('span', { class: 'pill ' + pcRunTone(r), 'data-run-status': pcRunStatus(r), 'data-tone': pcRunTone(r) }, pcRunStatus(r)) : 'not run'),
    pick,
    r?.definition && r.definition !== p.sha256
      ? h('p', { class: 'sub' }, 'This run used an earlier definition. The canvas shows the current workflow.') : null,
    counts,
    r ? h('p', { class: 'sub' }, (r.mode === 'real' ? 'A real run. ' : '') + tally.ok + ' passed, '
      + (counts ? '' : tally.pin + ' pinned, ') + tally.skip + ' skipped' + (tally.bad ? ', ' + tally.bad + ' failed' : '')) : null,
    h('pre', { class: 'pc-log' }, r ? r.log.map(([cls, step, text, tone]) => cls
      ? [h('span', { class: cls, 'data-tone': tone ?? pcTone(cls) }, cls.padEnd(5) + ' ' + step), '  ' + text + '\n'] : text + '\n')
      : 'Run test sequence runs the procedure as a rehearsal: read steps live, every change faked, disabled blocks skipped, pinned blocks standing in with their output, and approval gates waiting for your answer.'));
}

function pcSide(p, pending) {
  const n = pcNode(p, PC.sel) ?? pcBlocks(p)[0] ?? p.nodes[0];
  if (!n) return [];
  PC.sel = n.id;
  const terminal = n.kind === 'done';
  const busy = pcPendingOn(p, n.id, pending);
  const testing = pending.some((b) => b.procedure === p.name && (b.op === 'test' || b.op === 'cancel-test')) || pcActiveTest(p.name);
  const refused = PC.refused.get(p.name + '/' + n.id);
  const test = (mode) => pcStartTest(p, mode, n.id);
  const lock = n.lock ?? {};
  return [
    h('div', { class: 'card', 'data-selected': n.id },
      head(n.id, terminal ? 'end of the run' : (lock.locked ? (lock.changed ? 'locked, changed since' : 'locked') : 'unlocked') + (n.disabled ? ', disabled' : '')),
      h('p', { class: 'sub' }, n.title),
      n.branch ? h('p', { class: 'sub pc-small', 'data-branch-output': '' }, 'Output ', h('code', null, 'case'), ' (string)') : null,
      terminal ? null : h('label', { class: 'field' }, 'Step', h('textarea', { class: 'pc-code', readonly: true, spellcheck: false, rows: 6 }, n.toml || '')),
      terminal ? null : h('div', { class: 'btns' }, pcLockButtons(p, n, busy),
        pcButton(n.disabled ? 'Enable' : 'Disable', { disabled: busy }, () => sendAct({ op: n.disabled ? 'enable' : 'disable', procedure: p.name, step: n.id })),
        pcIsGate(n) ? null : n.pin
          ? pcButton('Unpin output', { disabled: busy, 'data-a': 'unpin' }, () => sendAct({ op: 'unpin', procedure: p.name, step: n.id }))
          : pcButton('Pin output', { disabled: busy || !n.last, 'data-a': 'pin', title: n.last ? 'Pin the output of ' + n.last.run : 'Run the block once to have an output to pin' },
            () => sendAct({ op: 'pin', procedure: p.name, step: n.id, args: { from_run: n.last.run } }))),
      terminal ? null : h('div', { class: 'btns' }, pcButton('Test this block', { disabled: testing, 'data-test': 'only' }, () => test('only')),
        pcButton('Run to here', { disabled: testing, 'data-test': 'to' }, () => test('to')),
        pcButton('Run from here', { disabled: testing, 'data-test': 'from' }, () => test('from'))),
      lock.changed ? h('p', { class: 't-bad pc-small' }, 'The block changed after it was locked, so runs of this procedure are refused. Relock accepts what is there now.') : null,
      busy ? h('p', { class: 'sub', role: 'status', 'data-pending-note': '' }, pcPendingNote(p, n.id)) : null,
      refused ? h('div', { class: 'row', 'data-refused': n.id }, h('p', { class: 't-bad', role: 'alert' }, refused),
        h('button', { type: 'button', class: 'ghost', onclick: () => { PC.refused.delete(p.name + '/' + n.id); pcPaint(); } }, 'Dismiss')) : null,
      pcProposalsOn(p, n.id).filter((x) => !x.revert_of).map((x) => pcProposalBox(p, x))),
    pcGateCard(p),
    h('div', { class: 'card' }, head(PC.runPick ? 'Selected run of this block' : 'Last run of this block',
      PC.run?.io[n.id] ? PC.run.id : !PC.runPick && n.last ? 'from the feed' : 'no data'), h('div', { class: 'pc-io' }, pcIo(p, n))),
    pcRunCard(p),
  ];
}

function pcPendingNote(p, id) {
  const e = Object.values(pcOutbox()).find((x) => pcPendingOn(p, id, [x.body]));
  if (!e) return '';
  if (e.error) return 'Not recorded yet, sending again: ' + e.error;
  return e.seq == null ? 'Sending…' : 'Recorded as act ' + e.seq + '; waiting for the watcher to apply it.';
}

/* Child previews use the same graph and stage layout. Their positions, controls and ancestry
   belong to the inspection panel instead of the editable canvas. */
function pcChildGraph(p, depth, open, show) {
  const graph = pcGraph(p);
  const positions = pcArrange(p, graph, true);
  const margin = graph.edges.some((e) => pcAround(graph, e)) ? 140 : 40;
  const width = Math.max(0, ...Object.values(positions).map(([x]) => x + PC_W)) + margin;
  const height = Math.max(0, ...Object.values(positions).map(([, y]) => y + PC_H)) + 40;
  const edges = graph.edges.map((e) => {
    const [x, y] = positions[e.from], [u, v] = positions[e.to];
    const a = [x + PC_W / 2, y + PC_H], b = [u + PC_W / 2, v];
    const bend = Math.max(45, Math.abs(b[1] - a[1]) / 2);
    const around = pcAround(graph, e) ? PC_W / 2 + 40 : 0;
    return s('path', { class: pcEdgeKind(e.when), d: pcPath([a, [a[0] + around, a[1] + bend], [b[0] + around, b[1] - bend], b]) },
      s('title', null, e.from + ' to ' + e.to + ', when ' + e.when));
  });
  return h('div', { class: 'pc-child-graph', role: 'region', tabindex: 0,
    'aria-label': 'Graph of ' + (p.title || p.name), 'data-child-graph': p.name, 'data-no-swipe': '' },
  h('div', { class: 'pc-child-stage', style: `width:${width}px;height:${height}px` },
    s('svg', { class: 'pc-edges', 'aria-hidden': 'true' }, edges),
    p.nodes.map((n) => {
      const [x, y] = positions[n.id];
      const attrs = { class: 'pc-child-step', style: `left:${x}px;top:${y}px;width:${PC_W}px;height:${PC_H}px`, 'data-child-step': n.id };
      const label = [h('strong', null, n.id), h('span', null, n.title)];
      return pcStartsChild(n)
        ? h('button', { ...attrs, type: 'button', 'data-child-depth': depth, 'aria-expanded': n.id === open, onclick: () => show(n.id) }, label)
        : h('div', attrs, label);
    })));
}

function pcChildPreview(n, ancestors, defs, trail, depth, toggle) {
  const name = n.child?.procedure;
  if (name === undefined) return h('p', { class: 'sub' }, 'The watcher did not provide this child target.');
  if (name === null) return h('p', { class: 'sub' }, 'The child target is chosen during the run.');
  if (ancestors.includes(name)) return h('p', { class: 'sub' }, 'This path already shows ', h('code', null, name), '.');
  const child = defs.find((p) => p.name === name);
  if (!child) return h('p', { class: 'sub' }, name
    ? ['The graph for ', h('code', null, name), ' is unavailable.']
    : 'The child target is empty.');
  const selected = trail[depth + 1];
  const nested = pcNode(child, selected);
  return h('section', { class: 'pc-child-preview', 'data-child-preview': name },
    h('h3', null, child.title || child.name),
    pcChildGraph(child, depth + 1, selected, (id) => toggle(depth + 1, id)),
    pcStartsChild(nested) ? pcChildPreview(nested, [...ancestors, name], defs, trail, depth + 1, toggle) : null);
}

function pcChildPaint(p) {
  const d = PC.dom;
  const n = pcNode(p, PC.sel);
  const root = pcStartsChild(n) ? JSON.stringify([p.name, n.id]) : null;
  const sameRoot = root === d.childRoot;
  if (!sameRoot) {
    d.childRoot = root;
    d.childTrail = [];
  }
  const data = feedData('procedures');
  const drawn = JSON.stringify([root, d.childTrail]);
  if (drawn === d.childDrawn && data === d.childFeed) return;
  d.childDrawn = drawn;
  d.childFeed = data;
  d.child.hidden = !root;
  if (!root) return d.child.replaceChildren();
  const scroll = new Map(sameRoot ? [...d.child.querySelectorAll('[data-child-graph]')]
    .map((e) => [e.dataset.childGraph, [e.scrollLeft, e.scrollTop]]) : []);
  const toggle = (depth, id) => {
    const closing = d.childTrail[depth] === id;
    d.childTrail = d.childTrail.slice(0, depth);
    if (!closing) d.childTrail.push(id);
    pcChildPaint(p);
    const buttons = [...d.child.querySelectorAll(depth === 0 ? '[data-child-toggle]' : '[data-child-depth="' + depth + '"]')];
    buttons.find((button) => depth === 0 || button.dataset.childStep === id)?.focus({ preventScroll: true });
  };
  const expanded = d.childTrail[0] === n.id;
  d.child.replaceChildren(h('div', { class: 'card' },
    head('Child procedure', n.id),
    h('button', { type: 'button', 'data-child-toggle': '', 'aria-expanded': expanded,
      onclick: () => toggle(0, n.id) }, expanded ? 'Collapse child graph' : 'Expand child graph'),
    expanded ? pcChildPreview(n, [p.name], data?.procedures ?? [], d.childTrail, 0, toggle) : null));
  for (const surface of d.child.querySelectorAll('[data-child-graph]')) {
    const at = scroll.get(surface.dataset.childGraph);
    if (at) [surface.scrollLeft, surface.scrollTop] = at;
  }
}

function pcShowChild(p, n) {
  if (PC.view.wide) {
    PC.view.wide = false;
    pcSaveView();
    pcPaint();
  }
  pcSelect('step/' + n.id);
  if (!PC.dom.childTrail.length) PC.dom.childTrail = [n.id];
  pcChildPaint(p);
  PC.dom.child.scrollIntoView?.({ block: 'nearest' });
  PC.dom.child.querySelector('[data-child-toggle]')?.focus({ preventScroll: true });
}

function pcPaintSide(p, pending) {
  const [selected, ...details] = pcSide(p, pending);
  PC.dom.selected.replaceChildren(...(selected ? [selected] : []));
  PC.dom.details.replaceChildren(...details.filter(Boolean));
  pcChildPaint(p);
  pcFailurePaint(p, pending);
}

/* Draws the procedure: toolbar, blocks, edges and the side panel, with Auto's direction re-checked. */
function pcPaint() {
  const d = PC.dom;
  if (!d || !d.root.isConnected || S.tab !== 'procedures') return;
  const data = feedData('procedures');
  const p = pcProcedure();
  d.empty.replaceChildren(...[data ? null : noData('procedures', 'The procedure watcher on the workstation sends it.'),
    data && !p ? h('div', { class: 'empty block' }, 'The watcher reports no procedures.') : null].filter(Boolean));
  d.layout.hidden = !p;
  if (!p) return;
  pcAdoptLayout(p);
  PC.graph = pcGraph(p);
  const mode = PC.layout.mode;
  const vert = mode === 'auto' ? pcAutoVert(PC.graph) : mode === 'v';
  if (!PC.drag) PC.vert = vert;
  if (!PC.drag) pcPlace(p, PC.graph);
  const pending = pcPending();
  const blocks = pcBlocks(p);
  const locked = blocks.filter((n) => n.lock?.locked).length;
  const open = (p.proposals ?? []).filter((x) => !x.status || x.status === 'open').length;
  const r = PC.run;
  const testing = pcActiveTest(p.name);
  const starting = pending.some((b) => b.procedure === p.name && (b.op === 'test' || b.op === 'cancel-test'));

  const names = JSON.stringify([p.name, data.procedures.map((x) => [x.name, x.title])]);
  if (d.pick.dataset.names !== names) {
    d.pick.dataset.names = names;
    d.pick.replaceChildren(...data.procedures.map((x) => h('option', { value: x.name, selected: x.name === p.name }, x.title || x.name)));
  }
  d.lockPill.textContent = locked + ' of ' + blocks.length + ' locked';
  d.propPill.hidden = !open;
  d.propPill.textContent = plural(open, 'proposal', 'proposals');
  d.watcher.textContent = data.watcher?.seen_at ? 'Watcher ' + (data.watcher.version || '') + ', seen ' + localStamp(tms(data.watcher.seen_at)) : '';
  d.runBtn.textContent = starting ? 'Starting…' : testing ? 'Cancel test run' : 'Run test sequence';
  d.runBtn.className = testing ? 'danger' : 'primary';
  d.runBtn.disabled = starting || !ingressAccess?.writable;
  d.lockAll.disabled = !ingressAccess?.writable || blocks.every((n) => n.lock?.locked && !n.lock.changed)
    || pending.some((b) => b.procedure === p.name && b.op === 'lock-all');
  for (const [mode, b] of Object.entries(d.dirs)) b.classList.toggle('on', PC.layout.mode === mode);
  d.dirWhy.textContent = mode === 'auto' ? 'Auto: ' + (PC.vert ? 'vertical, ' + PC.graph.stages + ' stages too wide' : 'horizontal') : '';
  d.zoomLbl.textContent = Math.round(PC.view.zoom * 100) + '%';
  d.wideBtn.textContent = PC.view.wide ? 'Show panel' : 'Hide panel';
  d.layout.classList.toggle('wide', PC.view.wide);
  d.canvas.classList.toggle('vert', PC.vert);
  d.canvas.style.height = PC.vert ? '' : PC.view.height + 'px';
  d.grow.hidden = PC.vert;
  d.runState.textContent = r ? (r.stage && pcRunStatus(r) === 'running' ? r.stage : pcRunStatus(r)) : 'Idle';
  d.runState.dataset.runState = r ? pcRunStatus(r) : 'idle';
  d.runState.dataset.tone = r ? pcRunTone(r) : 'unk';
  d.stage.classList.toggle('v', PC.vert);
  if (!PC.drag) {
    const active = document.activeElement;
    const focused = d.stage.contains(active) ? active.closest('[data-item]')?.dataset.item : null;
    d.stage.querySelectorAll('.pc-node, .pc-sticky').forEach((el) => el.remove());
    d.stage.append(...p.nodes.map((n) => pcNodeEl(p, n, pending)));
    d.stage.append(...Object.entries(PC.layout.notes).map(([id, note]) => pcSticky(id, note)));
    PC.chosen = new Set([...PC.chosen].filter(pcItemElement));
    if (focused) pcItemElement(focused)?.querySelector(active.matches('.pc-sticky-text') ? '.pc-sticky-text' : '.pc-nh')?.focus({ preventScroll: true });
  }
  pcDrawGeometry();
  pcSelectionState();
  pcSearch(p);
  pcPaintSide(p, pending);
  pcVersionsPaint(p, data);
  pcAskPaint(p);
  pcBars();
}

function pcItemElement(key) {
  return [...PC.dom.stage.querySelectorAll('[data-item]')].find((item) => item.dataset.item === key);
}
function pcSelectionState() {
  for (const el of PC.dom.stage.querySelectorAll('[data-item]')) {
    const selected = PC.chosen.has(el.dataset.item);
    el.classList.toggle('sel', selected);
    el.querySelector('.pc-nh').setAttribute('aria-pressed', selected);
  }
  pcEditorState();
  if (!PC.dom.map.hidden) pcDrawMap(parseFloat(PC.dom.stage.style.width), parseFloat(PC.dom.stage.style.height));
}
function pcSelect(key, toggle = false) {
  if (!toggle) PC.chosen = new Set([key]);
  else if (PC.chosen.has(key)) PC.chosen.delete(key);
  else PC.chosen.add(key);
  if (key.startsWith('step/')) {
    PC.sel = key.slice(5);
    pcPaintSide(pcProcedure(), pcPending());
  }
  pcSelectionState();
}
function pcFocusItem(key) {
  const el = pcItemElement(key);
  if (!el) return;
  el.scrollIntoView?.({ block: 'center', inline: 'center' });
  el.querySelector('.pc-nh')?.focus({ preventScroll: true });
}

/* A feed reading: settle the outbox, take the saved layout and the run shown, then draw. */
function pcUpdate() {
  if (!PC.dom) return;
  const data = feedData('procedures');
  if (data) settleActs(data.results ?? {});
  const p = pcProcedure();
  if (p) {
    if (PC.runPick && !pcRunsOf(p.name).some((run) => run.id === PC.runPick)) PC.runPick = null;
    const doc = pcPickRun(p.name);
    if (!doc) PC.run = null;
    else if (PC.run?.id !== doc.id) {
      PC.run = pcRunState(doc);
      pcIngest(PC.run, doc.events || [], false);
    } else {
      PC.run.status = doc.status;
      PC.run.current = doc.current;
      pcIngest(PC.run, doc.events || [], true);
    }
    if (doc?.trail) pcLoadTrail(PC.run, doc.trail);
  }
  pcPaint();
  pcSchedulePoll();
}

/* The editor changes only placement and notes. Step definitions are supplied by the watcher. */
const pcNoteIds = () => [...PC.chosen].filter((key) => key.startsWith('note/')).map((key) => key.slice(5))
  .filter((id) => own(PC.layout.notes, id));
const pcNoteAt = (id) => PC.drag?.positions.get('note/' + id) ?? PC.layout.notes[id][pcDir()];
function pcSticky(id, note) {
  return h('article', { class: 'pc-sticky', 'data-item': 'note/' + id, 'data-sticky': id },
    h('button', { class: 'pc-nh', type: 'button', 'aria-label': 'Select note ' + note.text.slice(0, 60),
      'aria-pressed': PC.chosen.has('note/' + id) }, h('span', { 'aria-hidden': 'true' }, '::'), 'Note'),
    h('p', { class: 'pc-sticky-text', tabindex: '0' }, note.text));
}
function pcDrawNotes() {
  for (const el of PC.dom.stage.querySelectorAll('[data-sticky]')) {
    const [x, y] = pcNoteAt(el.dataset.sticky);
    Object.assign(el.style, { left: x + 'px', top: y + 'px' });
  }
}
function pcContentSize() {
  const blocks = Object.entries(PC.pos).map(([id, [x, y]]) => [x, y, pcHeight(PC.graph, id)]);
  const notes = Object.keys(PC.layout.notes).map((id) => [...pcNoteAt(id), PC_H]);
  return [...blocks, ...notes].reduce(([width, height], [x, y, h]) =>
    [Math.max(width, x + PC_W), Math.max(height, y + h)], [0, 0]);
}
function pcEditorState() {
  const d = PC.dom, layout = PC.layout;
  if (!d || !layout) return;
  const notes = pcNoteIds().length;
  const count = Object.keys(layout.notes).length;
  const writable = pcCanEdit();
  d.addNote.disabled = !writable || count >= PC_MAX_NOTES;
  d.editNote.disabled = !writable || notes !== 1;
  d.removeNotes.disabled = !writable || !notes;
  d.copy.disabled = !notes;
  d.paste.disabled = !writable || !PC.copied.length || count + PC.copied.length > PC_MAX_NOTES;
  d.undo.disabled = !writable || !layout.history.length;
  d.multi.setAttribute('aria-pressed', String(PC.multi));
  d.selection.textContent = PC.chosen.size ? plural(PC.chosen.size, 'item selected', 'items selected') : '';
  for (const button of [d.arrange, ...Object.values(d.dirs)]) button.disabled = !writable;
  d.note.hidden = !layout.error;
  d.noteText.textContent = layout.error;
  d.layoutRetry.textContent = layout.conflict ? 'Load saved layout' : 'Retry layout save';
  d.layoutRetry.disabled = layout.saving;
  d.noteSubmit.disabled = !writable || !d.noteInput.value.trim();
}
function pcCloseNote() {
  PC.noteDraft = null;
  if (PC.dom) PC.dom.noteForm.hidden = true;
}
function pcOpenNote(id) {
  if (!pcCanEdit()) return;
  const d = PC.dom;
  PC.noteDraft = { id, name: PC.layout.name };
  d.noteInput.value = id ? PC.layout.notes[id].text : '';
  d.noteForm.hidden = false;
  pcEditorState();
  d.noteForm.scrollIntoView?.({ block: 'nearest' });
  d.noteInput.focus();
}
function pcNoteOrigin() {
  const cv = PC.dom.canvas, z = PC.view.zoom, top = cv.getBoundingClientRect().top;
  const x = pcSnap(cv.scrollLeft / z + 40);
  let y = pcSnap((cv.scrollTop + Math.max(0, -top)) / z + 40);
  const occupied = [...Object.values(PC.pos), ...Object.keys(PC.layout.notes).map(pcNoteAt)];
  while (y < PC_MAX_AT && occupied.some(([a, b]) => Math.abs(x - a) < PC_W && Math.abs(y - b) < PC_H)) {
    y = pcSnap(y + PC_H + PC_GRID);
  }
  return [x, y];
}
const pcNoteId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
function pcWriteNote(e) {
  e.preventDefault();
  const draft = PC.noteDraft, text = PC.dom.noteInput.value.trim();
  if (!draft || draft.name !== PC.layout.name || !pcCanEdit() || !text || text.length > PC_NOTE_LENGTH) return;
  const old = draft.id ? own(PC.layout.notes, draft.id) : null;
  if (draft.id ? !old : Object.keys(PC.layout.notes).length >= PC_MAX_NOTES) return;
  const id = draft.id ?? pcNoteId();
  if (old?.text !== text) {
    const at = old ? null : pcNoteOrigin();
    pcEditLayout((layout) => {
      layout.notes = { ...layout.notes, [id]: { ...(old ?? { h: at, v: at }), text } };
    });
  }
  pcCloseNote();
  pcSelect('note/' + id);
  pcFocusItem('note/' + id);
}
function pcCopyNotes() {
  const ids = pcNoteIds();
  if (!ids.length) return false;
  const positions = ids.map(pcNoteAt);
  const x0 = Math.min(...positions.map(([x]) => x)), y0 = Math.min(...positions.map(([, y]) => y));
  PC.copied = ids.map((id, i) => ({ text: PC.layout.notes[id].text, offset: [positions[i][0] - x0, positions[i][1] - y0] }));
  PC.dom.editorNotice.textContent = plural(ids.length, 'note copied', 'notes copied');
  pcEditorState();
  return true;
}
function pcPasteNotes() {
  if (PC.dom.paste.disabled) return false;
  const [x0, y0] = pcNoteOrigin();
  const notes = PC.copied.map(({ text, offset: [dx, dy] }) => {
    const at = [pcSnap(x0 + dx), pcSnap(y0 + dy)];
    return [pcNoteId(), { text, h: at, v: at }];
  });
  PC.chosen = new Set(notes.map(([id]) => 'note/' + id));
  pcEditLayout((layout) => { layout.notes = { ...layout.notes, ...Object.fromEntries(notes) }; });
  pcFocusItem('note/' + notes[0][0]);
  return true;
}
function pcRemoveNotes() {
  const ids = pcNoteIds();
  if (!pcCanEdit() || !ids.length) return;
  pcCloseNote();
  for (const id of ids) PC.chosen.delete('note/' + id);
  pcEditLayout((layout) => { layout.notes = Object.fromEntries(Object.entries(layout.notes).filter(([id]) => !ids.includes(id))); });
  PC.dom.addNote.focus();
}
function pcSearch(p) {
  const d = PC.dom;
  const query = d.search.value.trim().toLowerCase();
  const matches = query ? p.nodes.filter((n) => (n.id + ' ' + n.title).toLowerCase().includes(query)) : [];
  const key = JSON.stringify([p.name, query, matches.map((n) => [n.id, n.title])]);
  if (d.matchesKey === key) return;
  d.matchesKey = key;
  d.searchBox.hidden = !query;
  d.searchStatus.textContent = matches.length ? plural(matches.length, 'step found', 'steps found') : 'No steps found';
  d.results.replaceChildren(...matches.map((n) => h('button', { type: 'button', 'data-step-result': n.id,
    onclick: () => {
      d.search.value = '';
      pcSearch(p);
      pcSelect('step/' + n.id);
      pcFocusItem('step/' + n.id);
    } }, n.id, h('span', null, n.title))));
}

const PC_MAP = [180, 80];
function pcDrawMap(w, ht) {
  const d = PC.dom;
  if (d.map.hidden) return;
  const [mw, mh] = PC_MAP;
  const scale = Math.min((mw - 4) / w, (mh - 4) / ht);
  const frame = d.mapFrame = { scale, x: (mw - w * scale) / 2, y: (mh - ht * scale) / 2 };
  const block = ([x, y], kind, selected, height = PC_H) => s('rect', {
    x: frame.x + x * scale, y: frame.y + y * scale, width: Math.max(1, PC_W * scale),
    height: Math.max(1, height * scale), class: kind + (selected ? ' sel' : ''),
  });
  d.mapBlocks.replaceChildren(
    ...Object.entries(PC.pos).map(([id, at]) => block(at, 'step', PC.chosen.has('step/' + id), pcHeight(PC.graph, id))),
    ...Object.keys(PC.layout.notes).map((id) => block(pcNoteAt(id), 'note', PC.chosen.has('note/' + id))));
  pcMapViewport();
}
function pcMapViewport() {
  const d = PC.dom, frame = d?.mapFrame;
  if (!frame || d.map.hidden) return;
  const cv = d.canvas, rect = cv.getBoundingClientRect(), z = PC.view.zoom;
  const top = Math.max(0, -rect.top), bottom = Math.min(rect.height, innerHeight - rect.top);
  const view = {
    x: frame.x + cv.scrollLeft * frame.scale / z,
    y: frame.y + (cv.scrollTop + top) * frame.scale / z,
    width: cv.clientWidth * frame.scale / z,
    height: Math.max(0, bottom - top) * frame.scale / z,
  };
  for (const [key, value] of Object.entries(view)) d.mapViewport.setAttribute(key, value);
}
function pcMapMove(e) {
  const d = PC.dom, frame = d.mapFrame, cv = d.canvas;
  if (!frame) return;
  const rect = d.map.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const [mw, mh] = PC_MAP;
  const x = ((e.clientX - rect.left) * mw / rect.width - frame.x) / frame.scale * PC.view.zoom;
  const y = ((e.clientY - rect.top) * mh / rect.height - frame.y) / frame.scale * PC.view.zoom;
  const cvRect = cv.getBoundingClientRect();
  cv.scrollLeft = x - cv.clientWidth / 2;
  if (!PC.vert && cvRect.height < innerHeight) cv.scrollTop = y - cv.clientHeight / 2;
  else window.scrollBy(0, y + cvRect.top - innerHeight / 2);
  pcMapViewport();
}
function pcMapKeys(e) {
  const direction = own(PC_ARROWS, e.key);
  if (!direction) return;
  e.preventDefault();
  const cv = PC.dom.canvas;
  cv.scrollLeft += direction[0] * cv.clientWidth / 4;
  if (PC.vert) window.scrollBy(0, direction[1] * innerHeight / 4);
  else cv.scrollTop += direction[1] * cv.clientHeight / 4;
  pcMapViewport();
}

function pcPoint(e) {
  const r = PC.dom.stage.getBoundingClientRect();
  return [(e.clientX - r.left) / PC.view.zoom, (e.clientY - r.top) / PC.view.zoom];
}

const PC_ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
function pcSelectedPositions() {
  return new Map([...PC.chosen].map((key) => [
    key, key.startsWith('step/') ? PC.pos[key.slice(5)] : pcNoteAt(key.slice(5)),
  ]));
}
function pcMove(original, offset) {
  const [dx, dy] = offset.map((n, i) => {
    const coords = [...original.values()].map((point) => point[i]);
    const lower = -Math.max(0, Math.min(...coords));
    const upper = Math.max(0, PC_MAX_AT - Math.max(...coords));
    return clamp(Math.round(n / PC_GRID) * PC_GRID, lower, upper);
  });
  return {
    changed: dx !== 0 || dy !== 0,
    positions: new Map([...original].map(([key, [x, y]]) => [key, [x + dx, y + dy]])),
  };
}
function pcSaveMove(positions, dir) {
  pcEditLayout((layout) => {
    const steps = { ...layout.saved[dir] }, notes = { ...layout.notes };
    for (const [key, at] of positions) {
      const id = key.slice(5);
      if (key.startsWith('step/')) steps[id] = at;
      else notes[id] = { ...notes[id], [dir]: at };
    }
    layout.saved = { ...layout.saved, [dir]: steps };
    layout.notes = notes;
  }, [dir]);
}

let pcWindowBound = false;
function pcBindWindow() {
  if (pcWindowBound) return;
  pcWindowBound = true;
  addEventListener('scroll', pcMapViewport, { passive: true });
  addEventListener('pointermove', (e) => {
    const drag = PC.drag;
    if (!drag || drag.pointer !== e.pointerId) return;
    const [x, y] = pcPoint(e);
    Object.assign(drag, pcMove(drag.original, [x - drag.point[0], y - drag.point[1]]));
    for (const [key, at] of drag.positions) if (key.startsWith('step/')) PC.pos[key.slice(5)] = at;
    pcDrawGeometry();
  });
  const finish = (e) => {
    const drag = PC.drag;
    if (!drag || drag.pointer !== e.pointerId) return;
    PC.drag = null;
    if (e.type === 'pointercancel' || !drag.changed) {
      if (e.type !== 'pointercancel' && drag.collapse) pcSelect(drag.key);
      pcPaint();
      return;
    }
    pcSaveMove(drag.positions, drag.dir);
  };
  addEventListener('pointerup', finish);
  addEventListener('pointercancel', finish);
}

function openProcedures(view) {
  view.dataset.current = 'procedures';
  if (!ingressAccess) readIngressAccess().then(() => pcPaint());
  const btn = (label, attrs, onclick) => h('button', { type: 'button', ...attrs, onclick }, label);
  const d = {};
  d.pick = h('select', { 'aria-label': 'Procedure', 'data-procedure-pick': '', onchange: (e) => { PC.name = e.target.value; store(PC_NAME, PC.name); PC.sel = null; PC.runPick = null; pcUpdate(); } });
  d.lockPill = h('span', { class: 'pill ok', 'data-lock-count': '' });
  d.propPill = h('span', { class: 'pill warn', 'data-proposal-count': '' });
  d.watcher = h('span', { class: 'sub pc-small' });
  d.runBtn = btn('Run test sequence', { class: 'primary', 'data-run-test': '' }, () => {
    const p = pcProcedure();
    if (!p) return;
    const active = pcActiveTest(p.name);
    if (active) sendAct({ op: 'cancel-test', procedure: p.name, args: { run: active.id } });
    else pcStartTest(p, 'full');
  });
  d.arrange = btn('Auto-arrange', { 'data-arrange': '' }, pcArrangeNow);
  d.lockAll = btn('Lock all', { 'data-lock-all': '' }, () => {
    const p = pcProcedure();
    if (p) sendAct({ op: 'lock-all', procedure: p.name, base: Object.fromEntries(pcBlocks(p).filter((n) => n.hash).map((n) => [n.id, n.hash])) });
  });
  d.dirs = { auto: btn('Auto', { 'data-dir': 'auto' }, () => pcDirection('auto')), h: btn('Horizontal', { 'data-dir': 'h' }, () => pcDirection('h')),
    v: btn('Vertical', { 'data-dir': 'v' }, () => pcDirection('v')) };
  d.zoomLbl = h('span', { class: 'pc-zoom', 'data-zoom': '' });
  d.wideBtn = btn('Hide panel', { 'data-wide': '' }, () => { PC.view.wide = !PC.view.wide; pcSaveView(); pcPaint(); });
  d.dirWhy = h('span', { class: 'mono faint pc-small', 'data-dir-why': '' });
  d.runState = h('span', { class: 'mono dim pc-small', 'data-run-state': 'idle' }, 'Idle');
  d.lines = s('g', { class: 'pc-lines' });
  d.packets = s('g', { class: 'pc-packets' });
  d.svg = s('svg', { class: 'pc-edges', 'aria-hidden': 'true' }, d.lines, d.packets);
  // The stage and the stretch bar take pointer moves themselves, so a touch there is no tab swipe.
  d.stage = h('div', { class: 'pc-stage', 'data-no-swipe': '' }, d.svg);
  d.sizer = h('div', { class: 'pc-sizer' }, d.stage);
  d.canvas = h('div', { class: 'pc-canvas', 'data-canvas': '' }, d.sizer);
  d.grow = btn('Drag to stretch', { class: 'pc-grow', title: 'Drag to stretch the workspace', 'data-no-swipe': '' }, null);
  d.noteText = h('span', { role: 'status' });
  d.layoutRetry = btn('Retry layout save', {}, () => {
    if (!PC.layout.conflict) pcSaveLayout(PC.layout);
    else { PC.layout.reload = true; load(); }
  });
  d.note = h('div', { class: 'pc-note t-warn', hidden: true }, d.noteText, d.layoutRetry);
  d.addNote = btn('Add note', { 'data-note-add': '' }, () => pcOpenNote(null));
  d.editNote = btn('Edit note', { 'data-note-edit': '' }, () => pcOpenNote(pcNoteIds()[0]));
  d.removeNotes = btn('Delete notes', { 'data-note-delete': '' }, pcRemoveNotes);
  d.copy = btn('Copy notes', { 'data-note-copy': '' }, pcCopyNotes);
  d.paste = btn('Paste notes', { 'data-note-paste': '' }, pcPasteNotes);
  d.undo = btn('Undo layout change', { 'data-layout-undo': '' }, pcUndo);
  d.multi = btn('Multi-select', { 'data-multi-select': '', 'aria-pressed': false }, () => {
    PC.multi = !PC.multi;
    pcEditorState();
  });
  d.selection = h('span', { class: 'pc-small dim', 'aria-live': 'polite', 'data-selection-count': '' });
  d.editorNotice = h('span', { class: 'pc-small dim', role: 'status' });
  d.noteInput = h('textarea', { rows: 3, maxlength: PC_NOTE_LENGTH, required: true, 'data-note-text': '', oninput: pcEditorState });
  d.noteSubmit = h('button', { type: 'submit', class: 'primary', 'data-note-save': '' }, 'Save note');
  d.noteForm = h('form', { class: 'pc-ask pc-note-form', hidden: true, onsubmit: pcWriteNote },
    h('label', { class: 'field' }, 'Sticky note', d.noteInput),
    h('div', { class: 'btns' }, d.noteSubmit, btn('Cancel', {}, () => {
      const source = PC.noteDraft?.id ? d.editNote : d.addNote;
      pcCloseNote();
      pcPaint();
      source.focus();
    })));
  d.results = h('div', { class: 'pc-search-results' });
  d.searchStatus = h('span', { role: 'status', class: 'pc-small dim' });
  d.searchBox = h('div', { id: 'pc-step-results', class: 'pc-search-box', hidden: true }, d.searchStatus, d.results);
  d.search = h('input', { type: 'search', placeholder: 'Find a step', 'aria-label': 'Find a step',
    'aria-controls': 'pc-step-results', 'data-step-search': '', oninput: () => pcSearch(pcProcedure()), onkeydown: (e) => {
      if (e.key === 'Enter' && !d.searchBox.hidden) { e.preventDefault(); d.results.firstElementChild?.click(); }
      if (e.key === 'Escape') { d.search.value = ''; pcSearch(pcProcedure()); }
    } });
  d.mapBlocks = s('g');
  d.mapViewport = s('rect', { class: 'pc-map-window' });
  d.mapSvg = s('svg', { viewBox: '0 0 ' + PC_MAP.join(' '), 'aria-hidden': 'true' }, d.mapBlocks, d.mapViewport);
  d.map = h('div', { class: 'pc-map', id: 'pc-canvas-map', role: 'group', tabindex: '0', hidden: true, 'data-no-swipe': '',
    'aria-label': 'Canvas minimap', 'aria-description': 'Click the map or use the arrow keys to move the visible area.',
    onclick: pcMapMove, onkeydown: pcMapKeys }, d.mapSvg);
  d.mapToggle = btn('Minimap', { 'aria-controls': 'pc-canvas-map', 'aria-expanded': false }, () => {
    d.map.hidden = !d.map.hidden;
    d.mapToggle.setAttribute('aria-expanded', String(!d.map.hidden));
    pcDrawGeometry();
  });
  d.canvas.addEventListener('scroll', pcMapViewport, { passive: true });
  d.selected = h('div', { class: 'pc-side-content' });
  d.child = h('div', { hidden: true });
  d.childTrail = [];
  d.failure = h('div', { hidden: true });
  d.versionProposals = h('div', { class: 'pc-side-content' });
  d.versions = h('div', { class: 'pc-side-content' });
  d.details = h('div', { class: 'pc-side-content' });
  d.side = h('div', { class: 'stack pc-side' }, d.selected, d.child, d.failure, d.versionProposals, d.versions, d.details);
  d.ask = h('div');
  d.layout = h('div', { class: 'pc-layout' },
    h('div', { class: 'card pc-canvas-card' },
      h('div', { class: 'pc-toolbar' }, d.pick, d.lockPill, d.propPill, h('div', { class: 'spacer' }), d.watcher),
      h('div', { class: 'pc-toolbar' }, d.runBtn, d.arrange, d.lockAll,
        h('span', { class: 'pc-seg', role: 'group', 'aria-label': 'Layout direction' }, d.dirs.auto, d.dirs.h, d.dirs.v),
        btn('-', { 'aria-label': 'Zoom out', 'data-zoom-out': '' }, () => pcSetZoom(PC.view.zoom - 0.1)), d.zoomLbl,
        btn('+', { 'aria-label': 'Zoom in', 'data-zoom-in': '' }, () => pcSetZoom(PC.view.zoom + 0.1)),
        btn('Fit', { 'data-fit': '' }, pcFit), d.wideBtn, h('div', { class: 'spacer' }), d.dirWhy, d.runState),
      h('div', { class: 'pc-toolbar pc-edit-tools', role: 'group', 'aria-label': 'Canvas editor' },
        d.search, d.multi, d.addNote, d.editNote, d.copy, d.paste, d.removeNotes, d.undo, d.mapToggle,
        d.selection, d.editorNotice),
      d.searchBox, d.map, d.noteForm, d.ask, d.note, d.canvas, d.grow,
      h('div', { class: 'pc-hint' }, 'Hold Shift or use Multi-select to select several items. Drag headers or press Shift with an arrow key to move them.')),
    d.side);
  d.empty = h('div');
  d.root = h('div', { class: 'pc', 'data-procedure-page': '' }, d.empty, d.layout);
  view.replaceChildren(d.root);
  PC.dom = d;

  d.stage.addEventListener('pointerdown', (e) => {
    const el = e.target.closest('[data-item]');
    if (e.button !== 0 || PC.drag) return;
    if (!el) { PC.chosen.clear(); pcSelectionState(); return; }
    const key = el.dataset.item;
    const toggle = e.shiftKey || e.ctrlKey || e.metaKey || PC.multi;
    const collapse = !toggle && PC.chosen.has(key) && PC.chosen.size > 1;
    if (!collapse) pcSelect(key, toggle);
    if (!pcCanEdit() || toggle || !e.target.closest('.pc-nh')) {
      if (collapse) pcSelect(key);
      return;
    }
    PC.drag = { key, layout: PC.layout, dir: pcDir(), pointer: e.pointerId, point: pcPoint(e),
      original: pcSelectedPositions(), positions: new Map(), changed: false, collapse };
    el.setPointerCapture?.(e.pointerId);
    e.preventDefault();
    el.querySelector('.pc-nh').focus({ preventScroll: true });
  });
  d.stage.addEventListener('click', (e) => {
    if (e.detail === 0 && e.target.closest('.pc-nh')) pcSelect(e.target.closest('[data-item]').dataset.item, PC.multi);
  });
  d.root.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const header = e.target.closest('.pc-nh');
    if (e.shiftKey && header) {
      const key = header.closest('[data-item]').dataset.item;
      if (e.key === ' ') {
        e.preventDefault();
        pcSelect(key, true);
      }
      const offset = own(PC_ARROWS, e.key);
      if (pcCanEdit() && offset && !PC.drag) {
        e.preventDefault();
        if (!PC.chosen.has(key)) pcSelect(key);
        const move = pcMove(pcSelectedPositions(), offset.map((n) => n * PC_GRID));
        if (move.changed) pcSaveMove(move.positions, pcDir());
      }
    }
    if ((!e.ctrlKey && !e.metaKey) || e.shiftKey || e.altKey || PC.drag) return;
    const key = e.key.toLowerCase();
    if ((key === 'c' && getSelection()?.isCollapsed !== false && pcCopyNotes())
        || (key === 'v' && pcPasteNotes()) || (key === 'z' && pcUndo())) e.preventDefault();
  });
  d.grow.addEventListener('pointerdown', (e) => {
    const y0 = e.clientY, h0 = d.canvas.offsetHeight || PC.view.height;
    d.grow.setPointerCapture?.(e.pointerId);
    d.grow.onpointermove = (m) => { PC.view.height = Math.max(240, h0 + m.clientY - y0); d.canvas.style.height = PC.view.height + 'px'; pcDrawGeometry(); };
  });
  d.grow.addEventListener('pointerup', () => { d.grow.onpointermove = null; pcSaveView(); });
  // A narrower canvas can turn Auto vertical: the width is re-checked when it changes.
  PC.resize?.disconnect();
  if (window.ResizeObserver) {
    let width = 0, timer = 0;
    PC.resize = new ResizeObserver(([entry]) => {
      const w = Math.round(entry.contentRect.width);
      if (w === width) return;
      width = w;
      clearTimeout(timer);
      timer = setTimeout(pcPaint, 150);
    }).observe(d.canvas);
  }
  pcBindWindow();
  pcUpdate();
}
