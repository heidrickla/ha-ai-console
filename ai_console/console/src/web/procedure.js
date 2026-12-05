/* ---------- procedures: the canvas of one procedure's step graph ---------- */
/* The design is ha-management docs/procedure-canvas.md. Blocks, edges, locks, pins and proposals
   come from the `procedures` feed and test runs from `procedure-runs`; a click is an act in the
   console's inbox that the watcher on the workstation applies, so the page holds no procedure state
   of its own. It keeps the acts the console has not acknowledged (the outbox, until the feed's
   `results` names their seq), the view (zoom, canvas height and the hidden panel, per browser) and
   the positions, saved in the console per procedure and direction. */
const PC_W = 200;
const PC_H = 104;
const PC_GRID = 20;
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
  name: store(PC_NAME), sel: null, mode: 'auto', vert: false, layoutAt: null, layoutName: null,
  saved: { h: {}, v: {} }, pos: {}, graph: null, run: null, runPick: null, drag: null, save: null,
  layoutError: null, refused: new Map(), dom: null, resize: null, poll: 0, polling: false, frame: 0, ask: null,
  view: (() => {
    try { return { zoom: 1, height: 560, wide: false, ...JSON.parse(store(PC_VIEW) || '{}') }; } catch (e) { return { zoom: 1, height: 560, wide: false }; }
  })(),
};
const pcSaveView = () => store(PC_VIEW, JSON.stringify(PC.view));
const pcDir = () => (PC.vert ? 'v' : 'h');
const pcSnap = (x) => Math.max(0, Math.round(x / PC_GRID) * PC_GRID);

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
  return body.procedure + '/' + (body.step ?? '*');
}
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
  return { edges, back, depth, stages: Math.max(0, ...Object.values(depth)) + 1 };
}

/* Auto-arrange: stages left to right (or top to bottom), each stage's blocks centred on the widest. */
function pcArrange(p, g, vert) {
  const [along, across] = PC_GAP[vert ? 'v' : 'h'];
  const levels = [];
  for (const n of p.nodes) (levels[g.depth[n.id]] ??= []).push(n.id);
  const widest = Math.max(1, ...levels.filter(Boolean).map((l) => l.length));
  const at = {};
  levels.forEach((list, d) => list?.forEach((id, i) => {
    const offset = (widest - list.length) * across / 2 + i * across;
    at[id] = vert ? [pcSnap(40 + offset), pcSnap(40 + d * along)] : [pcSnap(40 + d * along), pcSnap(40 + offset)];
  }));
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
  const saved = PC.saved[pcDir()];
  PC.pos = Object.fromEntries(p.nodes.map((n) => {
    const at = own(saved, n.id);
    return [n.id, Array.isArray(at) && at.length === 2 && at.every(isNum) ? at : auto[n.id]];
  }));
}

function pcPort(id, side) {
  const [x, y] = PC.pos[id];
  return PC.vert ? [x + PC_W / 2, side === 'out' ? y + PC_H : y] : [side === 'out' ? x + PC_W : x, y + PC_H / 2];
}
/* An edge's cubic: an edge to the next stage bows along the direction; a back edge, or one that skips
   a stage, goes around the blocks so it never runs behind one. */
function pcCurve(e, around) {
  const a = pcPort(e.from, 'out');
  const b = pcPort(e.to, 'in');
  if (around) {
    const r = PC_H / 2 + 60;
    return PC.vert ? [a, [a[0] + PC_W / 2 + r, a[1] + 60], [b[0] + PC_W / 2 + r, b[1] - 60], b]
      : [a, [a[0] + 60, a[1] + r * 2], [b[0] - 60, b[1] + r * 2], b];
  }
  if (PC.vert) {
    const d = Math.max(50, Math.abs(b[1] - a[1]) / 2);
    return [a, [a[0], a[1] + d], [b[0], b[1] - d], b];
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

/* ---------- test runs, drawn from their events ---------- */
function pcRunsOf(name) {
  return (feedData('procedure-runs')?.runs ?? []).filter((r) => r.procedure === name)
    .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
}
/* The run shown: the one picked, else the newest active test run, active run, or finished test run. */
function pcPickRun(name) {
  const runs = pcRunsOf(name);
  const active = (r) => !PC_FINISHED.has(r.status);
  return runs.find((r) => r.id === PC.runPick) ?? runs.find((r) => active(r) && r.mode === 'test') ?? runs.find(active)
    ?? runs.find((r) => r.mode === 'test') ?? runs[0] ?? null;
}
const pcRunActive = (r) => !!r && !PC_FINISHED.has(r.status);

function pcEndState(ev) {
  if (ev.source === 'pinned') return 'pin';
  if (ev.source === 'disabled' || ev.status === 'skip') return 'skip';
  return ev.status === 'fail' || ev.status === 'rejected' ? 'bad' : 'ok';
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
      r.walked.add(edge.from + '>' + edge.to);
      return edge;
    }
  } else if (ev.event === 'gate-wait') {
    node(ev.step).st = 'wait';
    r.gate = { step: ev.step, question: ev.question };
    r.log.push(['wait', ev.step, 'waiting for your answer']);
  } else if (ev.event === 'run-end') {
    r.ended = ev.status || 'done';
    r.stage = '';
    r.gate = null;
    r.log.push([r.ended === 'done' ? 'ok' : 'bad', '', 'Run ' + r.ended]);
  }
  return null;
}

function pcRunState(doc) {
  return { id: doc.id, mode: doc.mode, status: doc.status, current: doc.current, queued: 0, last: 0, queue: [], nodes: {}, io: {},
    gate: null, log: [], ended: null, walked: new Set(), stage: '', pumping: false, gone: false };
}
/* A run's status as drawn: its events first, so a run is not called done before they are shown. */
const pcRunStatus = (r) => r.ended ?? (r.queue.length || r.pumping ? 'running' : r.status);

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
      if (edge && r.queue.length < PC_CATCH_UP) await pcPacket(edge);
    }
  } finally {
    r.pumping = false;
    pcPaint();
  }
}

function pcPacket(edge) {
  return new Promise((done) => {
    const e = PC.graph?.edges.find((x) => x.from === edge.from && x.to === edge.to);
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
  const entry = own(S.procedure?.layouts?.procedures, p.name) ?? null;
  const at = entry?.at ?? '';
  if (PC.drag || PC.save) return;
  if (PC.layoutName === p.name && at <= (PC.layoutAt ?? '')) return;
  PC.layoutName = p.name;
  PC.layoutAt = at;
  PC.mode = ['auto', 'h', 'v'].includes(entry?.mode) ? entry.mode : 'auto';
  PC.saved = { h: { ...(entry?.h ?? {}) }, v: { ...(entry?.v ?? {}) } };
}
function pcQueueSave() {
  const p = pcProcedure();
  if (!p) return;
  clearTimeout(PC.save?.timer);
  PC.save = { name: p.name, dir: pcDir(), timer: setTimeout(pcSaveLayout, PC_SAVE_MS) };
}
async function pcSaveLayout() {
  const { name, dir } = PC.save;
  const body = { procedure: name, mode: PC.mode, direction: dir, positions: PC.saved[dir] };
  try {
    if (!ingressAccess?.writable) throw new Error(ingressAccess?.reason || READ_ONLY);
    const saved = await requestJson('api/procedure/layout', body);
    if (PC.layoutName === name && typeof saved?.at === 'string') PC.layoutAt = saved.at;
    PC.layoutError = null;
  } catch (e) {
    PC.layoutError = 'The layout was not saved: ' + e.message;
  } finally {
    PC.save = null;
    pcPaint();
  }
}

function pcSetZoom(z) {
  PC.view.zoom = clamp(Math.round(z * 10) / 10, ...PC_ZOOM);
  pcSaveView();
  pcPaint();
}
function pcFit() {
  const cv = PC.dom.canvas;
  let w = 0, ht = 0;
  for (const [x, y] of Object.values(PC.pos)) { w = Math.max(w, x + PC_W + 40); ht = Math.max(ht, y + PC_H + 60); }
  pcSetZoom(Math.min(cv.clientWidth / (w || 1), PC.vert ? 1 : cv.clientHeight / (ht || 1), 1));
}
function pcDirection(mode) {
  const from = { ...PC.pos };
  PC.mode = mode;
  pcPaint();
  pcTween(from, { ...PC.pos });
  pcQueueSave();
}
function pcArrangeNow() {
  const from = { ...PC.pos };
  PC.saved[pcDir()] = {};
  pcPaint();
  pcTween(from, { ...PC.pos });
  pcQueueSave();
}
/* Blocks glide from where they were to where the arrangement put them. */
function pcTween(from, to) {
  const t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / 400);
    const ease = 1 - (1 - k) ** 3;
    for (const id of Object.keys(to)) {
      if (!from[id]) continue;
      PC.pos[id] = [0, 1].map((i) => from[id][i] + (to[id][i] - from[id][i]) * ease);
    }
    pcDrawGeometry();
    if (k < 1 && PC.dom?.root.isConnected) requestAnimationFrame(step);
    else { PC.pos = to; pcDrawGeometry(); }
  };
  requestAnimationFrame(step);
}

/* ---------- drawing ---------- */
function pcProcedure() {
  const list = feedData('procedures')?.procedures ?? [];
  return list.find((p) => p.name === PC.name) ?? list[0] ?? null;
}
const pcNode = (p, id) => p.nodes.find((n) => n.id === id);
const pcBlocks = (p) => p.nodes.filter((n) => n.kind !== 'done');
const pcIsGate = (n) => n.step_kind === 'approve';
const pcProposalsOn = (p, id) => (p.proposals ?? []).filter((x) => (x.touches_locked ?? []).includes(id) && (!x.status || x.status === 'open'));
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
  const busy = pcPendingOn(p, n.id, pending);
  const refused = PC.refused.get(p.name + '/' + n.id);
  const terminal = n.kind === 'done';
  const flash = PC.run?.nodes[n.id]?.flash;
  const cls = ['pc-node', n.id === PC.sel ? 'sel' : '', n.lock?.locked ? 'locked' : '', n.lock?.changed ? 'changed' : '', n.disabled ? 'disabled' : '',
    pcProposalsOn(p, n.id).length ? 'proposal' : '', pcIsGate(n) ? 'gate' : '', n.pin ? 'pinned' : '', terminal ? 'terminal' : '',
    st === 'wait' ? 'waiting' : '', st === 'run' ? 'running' : '', flash && performance.now() - flash < 600 ? 'done' : '',
    busy ? 'pending' : '', refused ? 'refused' : ''].filter(Boolean).join(' ');
  const [x, y] = PC.pos[n.id];
  const run = PC.run?.nodes[n.id];
  const width = st === 'ok' || st === 'pin' || st === 'bad' || st === 'skip' ? 100 : 0;
  return h('div', { class: cls, style: `left:${x}px;top:${y}px`, 'data-step': n.id, 'data-state': st || null },
    h('div', { class: 'pc-hd in', 'aria-hidden': 'true' }), terminal ? null : h('div', { class: 'pc-hd out', 'aria-hidden': 'true' }),
    h('div', { class: 'pc-nh' }, h('span', { class: 'pc-grip', 'aria-hidden': 'true' }, '::'), h('span', { class: 'pc-nm', title: n.id }, n.id),
      pcIsGate(n) ? h('span', { class: 'pc-tag gate' }, 'gate') : null,
      n.pin ? h('span', { class: 'pc-tag ' + (n.pin.stale ? 'stale' : 'pin'), title: n.pin.stale ? 'The block changed since this output was pinned; test runs ignore it' : null }, n.pin.stale ? 'stale pin' : 'pinned') : null,
      busy ? h('span', { class: 'pc-tag busy', 'data-pending': '' }, 'pending') : null,
      h('span', { class: 'pc-st ' + st, title: st || 'not run' })),
    h('div', { class: 'pc-nb' }, h('div', { class: 'pc-cmd', title: n.title }, n.title),
      h('div', { class: 'pc-prog' + (st === 'run' && !run?.expected ? ' ind' : '') }, h('b', { style: 'width:' + width + '%' })),
      terminal ? null : h('div', { class: 'pc-tg' }, pcLockButtons(p, n, busy),
        pcButton(n.disabled ? 'Disabled' : 'Enabled', { class: n.disabled ? 'danger' : null, disabled: busy, 'data-a': n.disabled ? 'enable' : 'disable' },
          () => sendAct({ op: n.disabled ? 'enable' : 'disable', procedure: p.name, step: n.id })))));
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
    class: [pcEdgeKind(e.when), off.has(e.from) || off.has(e.to) ? 'off' : '', flowing && r.walked.has(e.from + '>' + e.to) ? 'flow' : ''].filter(Boolean).join(' ') || null,
    d: pcPath(pcCurve(e, pcAround(g, e))), 'data-edge': e.from + '>' + e.to,
  }, s('title', null, e.from + ' to ' + e.to + (e.when === 'ok' ? '' : ', when ' + e.when)))));
  let w = 0, ht = 0;
  for (const [x, y] of Object.values(PC.pos)) { w = Math.max(w, x + PC_W); ht = Math.max(ht, y + PC_H); }
  const z = PC.view.zoom;
  w = Math.max(w + 140, d.canvas.clientWidth / z);
  ht = Math.max(ht + (PC.vert ? 80 : 140), PC.vert ? 0 : (d.canvas.clientHeight - 4) / z);
  Object.assign(d.stage.style, { width: w + 'px', height: ht + 'px', transform: `scale(${z})` });
  Object.assign(d.sizer.style, { width: w * z + 'px', height: ht * z + 'px' });
}

function pcIo(p, n) {
  const ev = PC.run?.io[n.id];
  if (ev) {
    const lines = (o) => Object.entries(o || {}).map(([k, v]) => k + ': ' + (typeof v === 'string' ? v : JSON.stringify(v))).join('\n');
    return [h('div', { class: 'pc-kv' }, h('span', { class: 'dim' }, 'Exit'), h('b', { class: 'mono ' + (ev.exit === 0 ? 't-ok' : ev.exit == null ? 'faint' : 't-bad') }, ev.exit ?? 'none')),
      h('div', { class: 'pc-kv' }, h('span', { class: 'dim' }, 'Duration'), h('b', { class: 'mono' }, fmtMs(ev.duration_ms))),
      h('div', { class: 'pc-kv' }, h('span', { class: 'dim' }, 'Source'), h('b', { class: 'mono' }, ev.source + ', ' + ev.status)),
      h('div', { class: 'pc-lbl' }, 'Input'), h('pre', null, lines(ev.input) || 'none'),
      h('div', { class: 'pc-lbl' }, 'Output'), h('pre', null, lines(ev.outputs) || 'none'),
      h('div', { class: 'pc-lbl' }, 'Stderr'), h('pre', { class: ev.stderr ? 't-warn' : 'faint' }, ev.stderr || 'empty')];
  }
  const last = n.last;
  if (last) {
    return [h('div', { class: 'pc-kv' }, h('span', { class: 'dim' }, 'Status'), h('b', { class: 'mono ' + (last.status === 'ok' ? 't-ok' : 't-bad') }, last.status)),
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
  return h('div', { class: 'pc-proposal', 'data-proposal': x.id },
    h('div', { class: 'mono t-warn pc-small' }, 'Proposal ' + x.id + (x.by ? ' by ' + x.by : '')),
    h('div', { class: 'dim pc-small' }, x.reason || 'No reason given', '. Touches the locked ' + plural(x.touches_locked.length, 'block', 'blocks') + ' ' + x.touches_locked.join(', ') + '.'),
    x.diff ? h('pre', { class: 'pc-diff' }, x.diff) : null,
    h('div', { class: 'btns' }, pcButton('Accept and relock', { class: 'ok', disabled: busy }, () => act('accept')),
      pcButton('Reject', { class: 'danger', disabled: busy }, () => act('reject'))),
    busy ? h('p', { class: 'sub', role: 'status' }, 'Sent; waiting for the watcher.') : null,
    refused ? h('p', { class: 't-bad', role: 'alert' }, refused) : null);
}

/* A test of a procedure that takes args asks for them first, prefilled from its newest run that
   has them all (an arg with choices only when that value is listed); one that takes none starts at
   once. The args go beside the mode. */
function pcStartTest(p, mode, step) {
  const names = Object.keys(p.args ?? {});
  const body = { op: 'test', procedure: p.name, ...(step ? { step } : {}), args: { mode } };
  if (!names.length) return sendAct(body);
  const run = (p.runs ?? []).filter((r) => names.every((k) => typeof r.args?.[k] === 'string'))
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
  const prefill = (k) => {
    const v = run?.args[k] ?? '';
    const choices = p.args[k]?.choices;
    return !choices || choices.includes(v) ? v : '';
  };
  PC.ask = { body, values: Object.fromEntries(names.map((k) => [k, prefill(k)])) };
  pcPaint();
}

/* The args form, drawn once per ask so a feed reading keeps what was typed and the focus. */
function pcAskPaint(p) {
  const d = PC.dom;
  const ask = PC.ask?.body.procedure === p.name ? PC.ask : null;
  if (d.askFor === ask) return;
  d.askFor = ask;
  if (!ask) return d.ask.replaceChildren();
  const filled = () => Object.values(ask.values).every((v) => v.trim() !== '');
  const start = pcButton('Start test', { class: 'primary', 'data-test-start': '', disabled: !filled() }, () => {
    PC.ask = null;
    sendAct({ ...ask.body, args: { ...ask.body.args, ...Object.fromEntries(Object.entries(ask.values).map(([k, v]) => [k, v.trim()])) } });
  });
  const what = ask.body.step ? { only: 'Test ', to: 'Run to ', from: 'Run from ' }[ask.body.args.mode] + ask.body.step : 'Test sequence';
  d.ask.replaceChildren(h('div', { class: 'pc-ask', 'data-test-args': '' },
    h('div', { class: 'mono pc-small' }, what + ': ' + p.name + ' takes args'),
    Object.entries(p.args).map(([k, def]) => {
      const set = (e) => { ask.values[k] = e.target.value; start.disabled = !filled() || !ingressAccess?.writable; };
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
      h('button', { type: 'button', 'data-test-cancel': '', onclick: () => { PC.ask = null; pcPaint(); } }, 'Cancel'))));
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

function pcRunCard(p) {
  const r = PC.run;
  const runs = pcRunsOf(p.name);
  const tally = { ok: 0, pin: 0, skip: 0, bad: 0 };
  for (const n of Object.values(r?.nodes ?? {})) if (n.st in tally) tally[n.st]++;
  const pick = runs.length > 1 ? h('select', { 'aria-label': 'Run shown', 'data-run-pick': '', onchange: (e) => { PC.runPick = e.target.value; pcUpdate(); } },
    runs.map((x) => h('option', { value: x.id, selected: x.id === r?.id }, x.id + ' (' + x.status + ')'))) : null;
  return h('div', { class: 'card', 'data-run': r?.id ?? '' },
    head('Test run', r ? h('span', { 'data-run-status': pcRunStatus(r) }, pcRunStatus(r)) : 'not run'),
    pick,
    r ? h('p', { class: 'sub' }, (r.mode === 'real' ? 'A real run. ' : '') + tally.ok + ' passed, ' + tally.pin + ' pinned, ' + tally.skip + ' skipped' + (tally.bad ? ', ' + tally.bad + ' failed' : '')) : null,
    h('pre', { class: 'pc-log' }, r ? r.log.map(([cls, step, text]) => cls ? [h('span', { class: cls }, cls.padEnd(5) + ' ' + step), '  ' + text + '\n'] : text + '\n')
      : 'Run test sequence runs the procedure as a rehearsal: read steps live, every change faked, disabled blocks skipped, pinned blocks standing in with their output, and approval gates waiting for your answer.'));
}

function pcSide(p, pending) {
  const n = pcNode(p, PC.sel) ?? pcBlocks(p)[0] ?? p.nodes[0];
  if (!n) return [];
  PC.sel = n.id;
  const terminal = n.kind === 'done';
  const busy = pcPendingOn(p, n.id, pending);
  const testing = pending.some((b) => b.procedure === p.name && (b.op === 'test' || b.op === 'cancel-test')) || pcRunActive(PC.run) && PC.run.mode === 'test';
  const refused = PC.refused.get(p.name + '/' + n.id);
  const test = (mode) => pcStartTest(p, mode, n.id);
  const lock = n.lock ?? {};
  return [
    h('div', { class: 'card', 'data-selected': n.id },
      head(n.id, terminal ? 'end of the run' : (lock.locked ? (lock.changed ? 'locked, changed since' : 'locked') : 'unlocked') + (n.disabled ? ', disabled' : '')),
      h('p', { class: 'sub' }, n.title),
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
      pcProposalsOn(p, n.id).map((x) => pcProposalBox(p, x))),
    pcGateCard(p),
    h('div', { class: 'card' }, head('Last run of this block', PC.run?.io[n.id] ? PC.run.id : n.last ? 'from the feed' : 'no data'), h('div', { class: 'pc-io' }, pcIo(p, n))),
    pcRunCard(p),
  ];
}

function pcPendingNote(p, id) {
  const e = Object.values(pcOutbox()).find((x) => pcPendingOn(p, id, [x.body]));
  if (!e) return '';
  if (e.error) return 'Not recorded yet, sending again: ' + e.error;
  return e.seq == null ? 'Sending…' : 'Recorded as act ' + e.seq + '; waiting for the watcher to apply it.';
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
  PC.graph = pcGraph(p);
  PC.vert = PC.mode === 'auto' ? pcAutoVert(PC.graph) : PC.mode === 'v';
  if (!PC.drag) pcPlace(p, PC.graph);
  const pending = pcPending();
  const blocks = pcBlocks(p);
  const locked = blocks.filter((n) => n.lock?.locked).length;
  const open = (p.proposals ?? []).filter((x) => !x.status || x.status === 'open').length;
  const r = PC.run;
  const testing = pcRunActive(r) && r.mode === 'test';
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
  for (const [mode, b] of Object.entries(d.dirs)) b.classList.toggle('on', PC.mode === mode);
  d.dirWhy.textContent = PC.mode === 'auto' ? 'Auto: ' + (PC.vert ? 'vertical, ' + PC.graph.stages + ' stages too wide' : 'horizontal') : '';
  d.zoomLbl.textContent = Math.round(PC.view.zoom * 100) + '%';
  d.wideBtn.textContent = PC.view.wide ? 'Show panel' : 'Hide panel';
  d.layout.classList.toggle('wide', PC.view.wide);
  d.canvas.classList.toggle('vert', PC.vert);
  d.canvas.style.height = PC.vert ? '' : PC.view.height + 'px';
  d.grow.hidden = PC.vert;
  d.runState.textContent = r ? (r.stage && pcRunStatus(r) === 'running' ? r.stage : pcRunStatus(r)) : 'Idle';
  d.runState.dataset.runState = r ? pcRunStatus(r) : 'idle';
  d.note.hidden = !PC.layoutError;
  d.note.textContent = PC.layoutError || '';
  d.stage.classList.toggle('v', PC.vert);
  d.stage.querySelectorAll('.pc-node').forEach((el) => el.remove());
  d.stage.append(...p.nodes.map((n) => pcNodeEl(p, n, pending)));
  pcDrawGeometry();
  d.side.replaceChildren(...pcSide(p, pending).filter(Boolean));
  pcAskPaint(p);
  pcBars();
}

function pcSelect(id) {
  PC.sel = id;
  PC.dom.stage.querySelectorAll('.pc-node').forEach((el) => el.classList.toggle('sel', el.dataset.step === id));
  const p = pcProcedure();
  if (p) PC.dom.side.replaceChildren(...pcSide(p, pcPending()).filter(Boolean));
}

/* A feed reading: settle the outbox, take the saved layout and the run shown, then draw. */
function pcUpdate() {
  if (!PC.dom) return;
  const data = feedData('procedures');
  if (data) settleActs(data.results ?? {});
  const p = pcProcedure();
  if (p) {
    pcAdoptLayout(p);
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
  }
  pcPaint();
  pcSchedulePoll();
}

function pcPoint(e) {
  const r = PC.dom.stage.getBoundingClientRect();
  return { x: (e.clientX - r.left) / PC.view.zoom, y: (e.clientY - r.top) / PC.view.zoom };
}

let pcWindowBound = false;
function pcBindWindow() {
  if (pcWindowBound) return;
  pcWindowBound = true;
  addEventListener('pointermove', (e) => {
    const g = PC.drag;
    if (!g || !PC.dom) return;
    const p = pcPoint(e);
    const at = [pcSnap(p.x - g.ox), pcSnap(p.y - g.oy)];
    if (at[0] === PC.pos[g.id][0] && at[1] === PC.pos[g.id][1]) return;
    PC.pos[g.id] = at;
    g.moved = true;
    pcDrawGeometry();
  });
  addEventListener('pointerup', () => {
    const g = PC.drag;
    if (!g) return;
    PC.drag = null;
    if (!g.moved) return;
    PC.saved[pcDir()] = Object.fromEntries(Object.entries(PC.pos).map(([id, at]) => [id, [...at]]));
    pcQueueSave();
  });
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
    if (pcRunActive(PC.run) && PC.run.mode === 'test') sendAct({ op: 'cancel-test', procedure: p.name, args: { run: PC.run.id } });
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
  d.note = h('p', { class: 'pc-note t-warn', role: 'status', hidden: true });
  d.side = h('div', { class: 'stack pc-side' });
  d.ask = h('div');
  d.layout = h('div', { class: 'pc-layout' },
    h('div', { class: 'card pc-canvas-card' },
      h('div', { class: 'pc-toolbar' }, d.pick, d.lockPill, d.propPill, h('div', { class: 'spacer' }), d.watcher),
      h('div', { class: 'pc-toolbar' }, d.runBtn, d.arrange, d.lockAll,
        h('span', { class: 'pc-seg', role: 'group', 'aria-label': 'Layout direction' }, d.dirs.auto, d.dirs.h, d.dirs.v),
        btn('-', { 'aria-label': 'Zoom out', 'data-zoom-out': '' }, () => pcSetZoom(PC.view.zoom - 0.1)), d.zoomLbl,
        btn('+', { 'aria-label': 'Zoom in', 'data-zoom-in': '' }, () => pcSetZoom(PC.view.zoom + 0.1)),
        btn('Fit', { 'data-fit': '' }, pcFit), d.wideBtn, h('div', { class: 'spacer' }), d.dirWhy, d.runState),
      d.ask, d.canvas, d.grow, d.note,
      h('div', { class: 'pc-hint' }, 'Drag a block by its header to move it; the layout is saved for every device. Edges and step text are read only here.')),
    d.side);
  d.empty = h('div');
  d.root = h('div', { class: 'pc', 'data-procedure-page': '' }, d.empty, d.layout);
  view.replaceChildren(d.root);
  PC.dom = d;

  d.stage.addEventListener('pointerdown', (e) => {
    const el = e.target.closest('.pc-node');
    if (!el) return;
    if (PC.sel !== el.dataset.step) pcSelect(el.dataset.step);
    if (e.target.closest('button') || !e.target.closest('.pc-nh')) return;
    const at = pcPoint(e);
    const [x, y] = PC.pos[el.dataset.step];
    PC.drag = { id: el.dataset.step, ox: at.x - x, oy: at.y - y, moved: false };
    el.setPointerCapture?.(e.pointerId);
    e.preventDefault();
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
