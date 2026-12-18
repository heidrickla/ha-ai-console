const DISMISSED = 'oracle.dismissed';
function savedDismissed() {
  try {
    const saved = JSON.parse(store(DISMISSED) || '[]');
    return new Set(Array.isArray(saved) ? saved : []);
  } catch (e) {
    return new Set();
  }
}

// The page draws the inbox as the console serves it. `record` is the console's state of each item
// as last read (null before the first reading): pending, or decided with its outcome. `recordError`
// says why the latest reading had none. `failed` is what the console recorded as rejected,
// undeliverable, delivered by hand or stopped holding. Old answer notices move to history.
// `dismissed` holds the keys the owner dismissed.
// `refusals` holds, per key (a project's controls, a question's answer), the reason the console
// gave for refusing a send, until the next send or a dismissal.
const oracleState = {
  pending: [], failed: [], drafts: new Map(), disclosures: new Set(), cancelling: new Map(), exact: true,
  boardFilter: 'all', boardSearch: { text: '' },
  nextResolutionExpiry: Infinity, record: null, recordError: null, dismissed: savedDismissed(), refusals: new Map(),
};

// The outbox: the one state the console cannot give back, a send it has not acknowledged. Each
// click makes one op, written here with its payload before the POST, per key. It leaves when the
// console acknowledges it (the POST replies with the recorded item, or a reading lists its op) or
// refuses it with a reason. Until then the same op is sent again: after a failed POST at the first
// reading 15 s on, then at each reading, and at the first reading after a reload whatever its wait.
// The console records a repeated op once. An op it has not acknowledged in 24 hours stops and shows
// as an error until dismissed. Once a write to storage fails, the outbox lives in memory, so a
// stale stored copy never hides a click.
const OUTBOX = 'oracle.outbox';
const RETRY_MS = 15000;
const OUTBOX_LIFE_MS = 24 * 3600 * 1000;
const OP_SHAPE = /^[0-9a-f]{32}$/;
const PAGE_CONTROLS = new Set(['up', 'down', 'pause', 'resume', 'note', 'cancel']);
let outboxMemory = {};
let outboxInMemory = false;
let reloaded = true;
const posting = new Set();
function outbox() {
  let saved = null;
  try {
    if (!outboxInMemory) saved = JSON.parse(store(OUTBOX) ?? 'null');
  } catch (e) { /* a damaged outbox is read as the copy in memory */ }
  const entries = saved && typeof saved === 'object' ? saved : outboxMemory;
  // Only retry controls this page offers. An older page could leave a Halt in storage.
  return Object.fromEntries(Object.entries(entries).filter(([, entry]) => OP_SHAPE.test(entry?.op ?? '') &&
    (entry.endpoint === 'answer' || (entry.endpoint === 'control' && PAGE_CONTROLS.has(entry.body?.action))) &&
    entry.body?.op === entry.op && Number.isFinite(entry.created)));
}
function saveOutbox(entries) {
  outboxMemory = entries;
  if (outboxInMemory) return;
  try {
    localStorage.setItem('ai-console.' + OUTBOX, JSON.stringify(entries));
  } catch (e) {
    outboxInMemory = true;
  }
}
function changeOutbox(key, op, change) {
  const entries = outbox();
  if (entries[key]?.op !== op) return null;
  const entry = change(entries[key]);
  if (entry) entries[key] = entry;
  else delete entries[key];
  saveOutbox(entries);
  return entry;
}
// A key with an unacknowledged send takes no new one.
const submitting = (key) => { const entry = outbox()[key]; return !!entry && !entry.expired; };
// [label, segment fill, dot]. Amber is kept for what waits on the owner, red for what is blocked, and
// running work is blue. Completed steps are green.
const stepStyle = {
  done: ['Done', 'ok', 'ok'], running: ['Running', 'working', 'working'], get waiting() { return [waitingLabel(), 'warn', 'warn']; },
  pending: ['Pending', 'pending', 'unk'],
  blocked: ['Blocked', 'bad', 'bad'], cancelled: ['Cancelled', 'skipped', 'unk'],
};
// A cancel's reason is one line of at most this many characters.
const CANCEL_REASON_MAX = 200;
const projectStyle = { active: ['Active', 'working'], blocked: ['Blocked', 'bad'], get waiting() { return [waitingLabel(), 'warn']; } };
// A status or state from a newer CLI that this page does not know is shown as waiting on the owner,
// so it is counted and looked at rather than dropped.
const stepKind = (status) => Object.hasOwn(stepStyle, status) ? status : 'waiting';
const projectKind = (state) => Object.hasOwn(projectStyle, state) ? state : 'waiting';
const questionStyle = {
  open: ['Open', 'warn'], deferred: ['Deferred', 'warn'], oracle: ['Oracle answered', 'violet'],
  answered: ['Answered', 'ok'], closed: ['Closed', 'unk'],
};
const controlStyle = { running: ['Resuming', 'working'], paused: ['Paused', 'warn'], halted: ['Halted', 'bad'] };
const requestedControl = { pause: 'paused', resume: 'running', halt: 'halted' };
const planNames = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
const estimatedPlans = ['claude', 'codex'];
const pill = (text, tone, attrs) => h('span', { class: 'pill ' + tone, ...attrs }, text);
const oracleButton = (text, attrs) => h('button', { type: 'button', ...attrs }, text);
const questionLink = (id) => '?' + new URLSearchParams(id ? { project: id } : {}) + '#questions';
const editorBinding = Symbol('editor binding');

// The editor is the control that holds typed text: it stays mounted while its draft lives, and
// everything around it is drawn from the draft and reconciled.
function oracleEditor(node, draft) {
  node[editorBinding] = draft;
  return node;
}

// A changed feed is drawn afresh and merged into the mounted view: a node whose key and tag match
// keeps its identity (focus, caret, open state) and takes the new render's attributes, handlers and
// children. A node without a key is replaced, so every control, link and live region is keyed, as is
// every element above it.
function reconcileOracle(parent, next) {
  const mounted = new Map(Array.from(parent.children, (node) => [node.dataset.oracleKey, node]));
  const children = Array.from(next.childNodes, (node) => {
    const key = node.dataset?.oracleKey;
    const current = key != null && mounted.get(key);
    if (!current || current.nodeName !== node.nodeName) return node;
    const editor = node[editorBinding];
    if (editor && editor !== current[editorBinding]) return node;
    for (const { name } of [...current.attributes]) {
      if (!node.hasAttribute(name) && !(name === 'open' && current.tagName === 'DETAILS')) current.removeAttribute(name);
    }
    for (const { name, value } of node.attributes) {
      if (current.getAttribute(name) !== value && !(name === 'open' && current.tagName === 'DETAILS')) current.setAttribute(name, value);
    }
    for (const type of Object.keys(current[HANDLERS] ?? {})) current[HANDLERS][type] = null;
    for (const [type, handler] of Object.entries(node[HANDLERS] ?? {})) listen(current, type, handler);
    if (!editor) reconcileOracle(current, node);
    return current;
  });
  const keep = new Set(children);
  for (const child of [...parent.childNodes]) {
    if (!keep.has(child)) child.remove();
  }
  const focused = document.activeElement;
  let anchor = null;
  for (const child of children.reverse()) {
    // Move siblings around the focused subtree to keep it attached during a reorder.
    if (!child.contains(focused) && (child.parentNode !== parent || child.nextSibling !== anchor)) {
      parent.insertBefore(child, anchor);
    }
    anchor = child;
  }
}

function oracleLink(text, project, attrs) {
  return h('a', {
    href: questionLink(project), ...attrs,
    onclick: (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
      event.preventDefault();
      navigate('questions', project);
    },
  }, text);
}

function oracleSnapshot() {
  return JSON.stringify([feedData('projects'), feedOf('projects')?.error, oracleState.pending, oracleState.failed, oracleState.recordError, outbox(), [...oracleState.refusals]]);
}

const receiptKey = (item) => item.id + ':' + (item.op ?? '');
// The card an inbox item belongs to: a question's for an answer, a project's for a control.
const itemCard = (item) => (item.kind === 'answer' ? 'question:' : 'project:') + item.target;
const actionNames = { up: 'Up', down: 'Down', pause: 'Pause', resume: 'Resume', halt: 'Halt', note: 'Note', cancel: 'Cancel' };
// A note delivered by hand reached its session after the oracle found it undeliverable; its reason
// names the session and when.
const outcomeText = { rejected: ' was rejected: ', undeliverable: ' was undeliverable: ', delivered_by_hand: ' was delivered by hand ', stopped_holding: ' stopped holding: ' };
const failedText = (item) => (item.kind === 'answer' ? 'Answer' : actionNames[item.action] ?? 'Request ' + item.id) +
  (outcomeText[item.outcome] ?? ' was not applied: ') + (item.reason || 'no reason given');
const liveFailures = () => oracleState.failed.filter((item) => !oracleState.dismissed.has(receiptKey(item)));

function receiptStatus({ id, op, kind, qid, project, action, step, step_index }) {
  if (kind === 'answer') return { id, op, kind, target: qid, action: 'answer', state: 'answered' };
  if (action === 'cancel') return { id, op, kind, target: project, action, state: 'cancelled', step: step ?? null, step_index: step_index ?? null };
  return { id, op, kind, target: project, action, state: requestedControl[action] ?? 'queued' };
}

// Takes a reading of the console's inbox state: `{items}`, or `{error}` when the console cannot read
// its inbox, which keeps the last reading and the dismissals as they were. A reading that lists an
// outbox op acknowledges it, and the rest of the outbox is sent again when due.
function readOracleRecord(record) {
  if (Array.isArray(record?.items)) {
    oracleState.record = record.items;
    oracleState.recordError = null;
    const listed = new Set(record.items.map((item) => item.op));
    for (const [key, entry] of Object.entries(outbox())) if (listed.has(entry.op)) acknowledge(key, entry);
  } else {
    oracleState.recordError = record?.error || 'The console sent no inbox record.';
  }
  updateOraclePending();
  flushOutbox();
}

function updateOraclePending() {
  const data = feedData('projects');
  // A cursor feed cannot say which pending effects its snapshot holds.
  oracleState.exact = data?.inbox_results != null;
  const record = oracleState.record;
  if (!record) return;
  oracleState.pending = record.filter((item) => !item.decided).sort((a, b) => a.id - b.id);
  oracleState.failed = record.filter((item) => item.outcome in outcomeText);
  // A dismissal is kept while the console holds the failure.
  const held = new Set(oracleState.failed.map(receiptKey));
  const before = oracleState.dismissed.size;
  for (const id of oracleState.dismissed) if (!held.has(id)) oracleState.dismissed.delete(id);
  if (oracleState.dismissed.size !== before) store(DISMISSED, JSON.stringify([...oracleState.dismissed]));
}

function acknowledge(key, entry) {
  changeOutbox(key, entry.op, () => null);
  if (entry.clearDraft) oracleState.drafts.delete(key);
}

function sendOracle(key, endpoint, body, clearDraft = false) {
  if (!ingressAccess?.writable || submitting(key)) return;
  const op = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  oracleState.refusals.delete(key);
  saveOutbox({ ...outbox(), [key]: { op, endpoint, body: { ...body, op }, clearDraft, created: Date.now(), next: 0, tries: 0 } });
  render();
  post(key);
}

// Sends the outbox entries that are due, and stops one past its life.
function flushOutbox() {
  if (ingressAccess && !ingressAccess.writable) return;
  const now = Date.now();
  // The first reading after a load sends every entry, whatever its wait.
  const all = reloaded;
  reloaded = false;
  for (const [key, entry] of Object.entries(outbox())) {
    if (entry.expired || posting.has(entry.op)) continue;
    if (now - entry.created > OUTBOX_LIFE_MS) changeOutbox(key, entry.op, (e) => ({ ...e, expired: true }));
    else if (all || (entry.next ?? 0) <= now) post(key);
  }
}

async function post(key) {
  const entry = outbox()[key];
  if (!entry || entry.expired || posting.has(entry.op)) return;
  posting.add(entry.op);
  try {
    const item = await requestJson('api/oracle/' + entry.endpoint, entry.body);
    if (item.op !== entry.op || !Number.isSafeInteger(item.id) || item.id < 1) throw new Error('The console did not return the recorded item.');
    acknowledge(key, entry);
    // The reply is the item as the console recorded it, pending; the console's next reading of
    // its state replaces it, and one is read now.
    const recorded = { ...receiptStatus(item), decided: false, outcome: null, reason: null };
    oracleState.record = [...(oracleState.record ?? []).filter((row) => receiptKey(row) !== receiptKey(recorded)), recorded];
    updateOraclePending();
    load();
  } catch (error) {
    if (error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) {
      // Refused with a reason: the console will not record it, so it leaves the outbox.
      if (outbox()[key]?.op === entry.op) oracleState.refusals.set(key, error.message);
      changeOutbox(key, entry.op, () => null);
    } else {
      changeOutbox(key, entry.op, (e) => ({ ...e, tries: e.tries + 1, next: Date.now() + RETRY_MS,
        error: error.status ? error.message : 'the console could not be reached (' + error.message + ')' }));
    }
  } finally {
    posting.delete(entry.op);
    // The procedure canvas answers its approval gates here too.
    if (ORACLE_TABS.includes(S.tab) || S.tab === 'procedures') render();
  }
}

function oracleAccess(view) {
  if (!ingressAccess) {
    readIngressAccess();
    return;
  }
  if (!ingressAccess.writable) {
    put(view, h('p', { class: 'banner', 'data-oracle-read-only': '' }, ingressAccess.reason || READ_ONLY));
  }
}

// `cards(data)` gives the keys of the cards this view draws: a failure shows on its card when the
// view draws it, and in the banner otherwise.
function oracleFeed(view, hint, cards) {
  const data = feedData('projects');
  if (!data) put(view, noData('projects', hint));
  if (oracleState.recordError) {
    put(view, h('p', { class: 'banner error', 'data-oracle-key': 'record-error', 'data-oracle-record-error': '' }, 'Oracle inbox: ' + oracleState.recordError));
  }
  const questions = questionWindow(data?.questions ?? []);
  const drawn = data ? cards(data) : new Set();
  const failures = liveFailures().filter((item) => !drawn.has(itemCard(item)) &&
    !(item.kind === 'answer' && questions.expired.has(item.target)));
  if (failures.length) put(view, h('div', { class: 'banner error row', 'data-oracle-key': 'results', 'data-oracle-results': '' },
    h('ul', { class: 'oracle-list', role: 'status', 'data-oracle-key': 'list' }, failures.map((item) =>
      h('li', { 'data-oracle-key': receiptKey(item) }, failedText(item) + (item.target ? ' (' + item.target + ')' : '')))),
    oracleButton('Dismiss', { class: 'ghost', 'data-oracle-key': 'dismiss', onclick: () => dismissResults(failures.map(receiptKey)) })));
  return { data, questions };
}

// A dismissed failure leaves its card and the banner, and stays dismissed while the console holds it.
function dismissResults(ids) {
  for (const id of ids) oracleState.dismissed.add(id);
  store(DISMISSED, JSON.stringify([...oracleState.dismissed]));
  render();
}

// This card's items that the console recorded as rejected, undeliverable, delivered by hand or
// stopped holding, each until dismissed; only one delivered by hand is not a failure.
function receiptOutcomes(key) {
  const failed = liveFailures().filter((item) => itemCard(item) === key);
  return outcomeList(failed);
}

function outcomeList(failed, context) {
  if (!failed.length) return null;
  return h('ul', { class: 'oracle-list', role: 'status', 'data-oracle-key': 'outcomes' }, failed.map((item) =>
    h('li', { class: item.outcome === 'delivered_by_hand' ? 'row' : 'row t-bad', 'data-oracle-key': receiptKey(item), 'data-oracle-outcome': item.outcome },
      h('span', null, context?.(item), failedText(item)),
      oracleButton('Dismiss', { class: 'ghost', 'data-oracle-key': 'dismiss', onclick: () => dismissResults([receiptKey(item)]) }))));
}

function oracleDetails(key, title, ...content) {
  return h('details', {
    'data-oracle-key': key,
    open: oracleState.disclosures.has(key),
    ontoggle: (event) => {
      if (!event.currentTarget.isConnected) return;
      if (event.currentTarget.open) oracleState.disclosures.add(key);
      else oracleState.disclosures.delete(key);
    },
  }, h('summary', { 'data-oracle-key': 'summary' }, title), content);
}

const sendName = (body) => body.qid ? 'The answer' : actionNames[body.action] ?? 'The request';
function oracleFeedback(key) {
  const entry = outbox()[key];
  const refusal = oracleState.refusals.get(key);
  const error = (text, dismiss) => h('div', { class: 'row', 'data-oracle-key': 'feedback' },
    h('p', { class: 't-bad', role: 'alert', 'data-oracle-key': 'message' }, text),
    oracleButton('Dismiss', { class: 'ghost', 'data-oracle-key': 'dismiss-send', onclick: () => { dismiss(); render(); } }));
  if (entry?.expired) {
    return error(sendName(entry.body) + ' was not confirmed in 24 hours and is no longer sent. The console may not have it: check the board before sending it again.',
      () => changeOutbox(key, entry.op, () => null));
  }
  if (entry) {
    return h('p', { class: 'sub', role: 'status', 'data-oracle-key': 'feedback' },
      entry.tries ? 'Not confirmed, retrying: ' + entry.error : 'Sending…');
  }
  if (refusal) return error(refusal, () => oracleState.refusals.delete(key));
  return null;
}

function oracleDraft(key) {
  if (!oracleState.drafts.has(key)) oracleState.drafts.set(key, { text: '', labels: new Set() });
  return oracleState.drafts.get(key);
}

function oracleText(label, draft, submit, max) {
  const overLimit = () => max != null && [...draft.text].length > max;
  const empty = () => !draft.text.trim() || overLimit();
  const counterText = () => fmtN([...draft.text].length) + ' / ' + fmtN(max) + ' characters';
  const input = oracleEditor(h('textarea', {
    rows: 2, 'data-oracle-key': 'input', oninput: (event) => {
      draft.text = event.currentTarget.value;
      submit.begin?.(draft);
      // The mounted editor outlives the button and counter drawn beside it, so it finds the current ones.
      const form = event.currentTarget.form;
      const send = form?.querySelector('[data-oracle-send]');
      if (send) send.disabled = empty();
      const counter = form?.querySelector('[data-oracle-counter]');
      if (counter) {
        counter.classList.toggle('t-bad', overLimit());
        counter.textContent = counterText();
      }
    },
  }, draft.text), draft);
  // The value property preserves a leading newline when a draft is restored.
  input.value = draft.text;
  return h('form', { class: 'stack oracle-form', 'data-oracle-key': 'text', onsubmit: (event) => event.preventDefault() },
    h('label', { class: 'field', 'data-oracle-key': 'field' }, label, input),
    h('div', { class: 'row', 'data-oracle-key': 'send' },
      h('button', {
        type: 'submit', class: 'primary', 'data-oracle-key': 'button', 'data-oracle-send': '', disabled: empty(),
        onclick: () => { if (!empty()) submit.send(draft.text.trim()); },
      }, submit.label),
      max == null ? null : h('span', { class: 'sub' + (overLimit() ? ' t-bad' : ''), 'aria-live': 'polite', 'data-oracle-key': 'counter', 'data-oracle-counter': '' }, counterText())));
}

// The daily burn line. The oracle CLI computes the rate and says what it rests on (`burn_basis`)
// and how many hours it covers (`burn_span_h`); this only words them. A feed from a CLI
// before `burn_basis` carries a measurement over `burn_window_h`, or null.
function burnText(plan) {
  if (plan?.burn_pct_per_day == null) {
    if (plan?.burn_basis === 'collecting') return 'Collecting samples for daily burn';
    if (plan?.burn_basis === 'stale') return 'Daily burn unavailable: the latest reading is old';
    return 'Daily burn unavailable';
  }
  const rate = fmtPct(plan.burn_pct_per_day) + ' per day';
  const hours = plan.burn_span_h ?? plan.burn_window_h;
  if (plan.burn_basis === 'estimate') return 'Estimate: ' + rate + ' from ' + hours + ' h of history';
  if (plan.burn_basis === 'cycle_average') return 'Estimate: ' + rate + ', averaged over the ' + hours + ' h since the weekly reset';
  return rate + ' over ' + plan.burn_window_h + ' h';
}

function weeklyMeter(id, pct, flag) {
  const [name, scope] = id.split('/');
  return h('span', { class: 'oracle-mini-plan', 'data-quota-plan': id },
    h('span', null, planNames[name] + (scope ? ' · ' + scope : '')),
    h('span', { class: flag ? 't-warn' : null }, isNum(pct) ? fmtPct(pct) + ' used' : 'Unknown', flag ? ' · ' + flag : ''),
    h('span', { class: 'bar', 'aria-hidden': 'true' }, barFill(pct, 'burn-' + name)));
}

function antigravityWeeklyCards(meters) {
  const q = antigravityQuota();
  if (!q) return [noData('antigravity', 'Native Antigravity weekly usage has not been read yet.')];
  if (q.errors.length) return planCards(q);
  const weeks = q.windows.filter((w) => w.window === 'week');
  if (!weeks.length) return [noData('antigravity', 'Native Antigravity weekly usage has not been reported.')];
  return weeks.map((w) => {
    const stale = (nowMs() - tms(q.at)) / 1000 > SOURCES.antigravity.reading;
    meters?.push(weeklyMeter('antigravity/' + w.scope, w.used_pct, stale ? 'stale' : null));
    return h('section', { class: 'card oracle-week stack', 'data-week': 'antigravity/' + w.scope },
      head('Antigravity · ' + w.scope + ' weekly', w.resets_at ? resetCountdown(w.resets_at) : h('span', { class: 'sub' }, 'No reset reported')),
      h('div', { class: 'oracle-reading' }, fmtPct(w.used_pct) + ' used · ' + fmtPct(100 - w.used_pct) + ' left'),
      meterBar(w.used_pct, 'burn-antigravity', 'Antigravity ' + w.scope + ' weekly usage'),
      h('div', { class: 'sub' }, 'Daily burn and project demand are not estimated for this native quota group.'),
      stale ? pill('Reading is old', 'warn') : null);
  });
}

function weeklyTiles(data) {
  const meters = [];
  const cards = estimatedPlans.map((id) => {
    const plan = data.plans.find((reading) => reading.plan === id);
    const label = planNames[id];
    const need = data.need[id + '_pct'];
    const left = plan ? Math.max(0, 100 - plan.used_pct) : null;
    const over = left !== null && need > left;
    meters.push(weeklyMeter(id, plan?.used_pct, over ? 'over plan' : null));
    return h('section', { class: 'card oracle-week stack', 'data-week': id, 'data-over': String(over) },
      head(label + ' weekly plan', plan ? resetCountdown(plan.resets_at) : null),
      h('div', { class: 'row oracle-week-totals' },
        h('span', { class: 'oracle-reading' }, plan ? fmtPct(plan.used_pct) + ' used' : 'Usage unavailable'),
        h('span', { class: 'sub', 'data-burn-reading': plan?.burn_basis || (plan?.burn_pct_per_day == null ? 'none' : 'measured') }, burnText(plan))),
      meterBar(plan?.used_pct, 'burn-' + id, label + ' weekly usage'),
      h('div', { class: 'row oracle-week-totals' },
        h('span', { class: over ? 't-warn' : 'dim' }, fmtPct(need) + ' needed · ' + (left === null ? 'remaining unknown' : fmtPct(left) + ' left')),
        over ? pill('Over remaining quota', 'warn') : null));
  }).concat(antigravityWeeklyCards(meters));
  return span('oracle-plans', oracleDetails('weekly-quota', [
    h('span', { class: 'oracle-plan-title' }, 'Weekly usage'), h('span', { class: 'oracle-mini-plans' }, meters),
  ], h('div', { class: 'tiles oracle-tiles', 'data-oracle-key': 'weeks' }, cards)));
}

// Why a cancel's stop notice was not sent, as the card holds it, on the cancelled step or Done row.
const noticeLine = (cancel, attr) => cancel?.notice ? h('p', { class: 'sub t-warn', [attr]: '', 'data-oracle-key': 'notice' }, cancel.notice) : null;

// A cancelled step says who cancelled it and why; `cancel(step, index)` draws a step's Cancel control.
const cancelLine = (cancel) => 'Cancelled by ' + (cancel?.by || 'someone') + (cancel?.reason ? ': ' + cancel.reason : ', no reason given');
const workerNames = new Map([
  ['claude-session', 'Claude session'], ['claude-agent', 'Claude agent'], ['background-task', 'Background task'],
  ['codex-task', 'Codex task'], ['lewis', 'Lewis'],
]);
// A kind this page has no name for reads as the feed spells it, so a new worker kind still shows.
const workerLabel = (worker) => worker?.kind && (workerNames.get(worker.kind) ||
  worker.kind.charAt(0).toUpperCase() + worker.kind.slice(1).replaceAll('-', ' '));
// What the oracle derived a step's worker can do; a feed without it shows nothing here.
const workerStateLabels = new Map([['blocked', 'Blocked'], ['ready', 'Ready'], ['running', 'Running'], ['stalled', 'Stalled'], ['done', 'Done'], ['cancelled', 'Cancelled']]);
function workerStateMark(step) {
  const state = workerStateLabels.get(step.worker_state);
  if (!state) return null;
  if (step.worker_state === 'stalled' && step.stalled?.since) {
    return pill('Stalled since ' + localStamp(tms(step.stalled.since)), 'warn', { 'data-step-stalled': '', 'data-oracle-key': 'worker-state' });
  }
  return h('span', { class: 'sub', 'data-step-worker-state': step.worker_state, 'data-oracle-key': 'worker-state' }, 'Worker ' + state.toLowerCase());
}
const runningStep = (step) => step.status === 'running';
// A post confirms the broker accepted the notice. Only a read receipt can confirm it was read.
function stallNotice(step) {
  const alarm = step.stalled?.alarm;
  if (step.worker_state !== 'stalled' || !alarm?.at) return null;
  const when = localStamp(tms(alarm.at));
  return h('span', { class: 'sub', 'data-step-stall-notice': '', 'data-oracle-key': 'stall-notice' },
    alarm.notice == null ? 'Notice posted ' + when : when + ' · ' + alarm.notice);
}

// Why a running step is not stalled: when its worker's log was last written and which log it was.
function activityLine(step) {
  const at = runningStep(step) ? tms(step.activity?.at) : NaN;
  if (!isNum(at)) return null;
  const mins = Math.max(0, Math.round((nowMs() - at) / 60000));
  return h('span', { class: 'sub', 'data-step-activity': step.activity.source, 'data-oracle-key': 'activity' },
    'Last activity ' + mins + ' min ago (' + step.activity.source + ')');
}
const stepLabel = (step) => step.label || step.title;
// A step is stuck when its own status is blocked, or a step it waits for is blocked or cancelled and so may not finish.
// Waiting for a pending or running step is ordinary order and is not drawn as blocked.
const stuckDeps = (step) => (step.blocked_by || []).filter((d) => d.status === 'blocked' || d.status === 'cancelled');
const waitsForDependency = (step) => ['pending', 'running'].includes(step.status) &&
  (step.blocked_by?.length > 0 || step.worker_state === 'blocked');
const isStuck = (step) => step.status === 'blocked' || (waitsForDependency(step) && stuckDeps(step).length > 0);
// Keep raw states for actions and use one presentation for the bar, row and badge.
function stepPresentation(step) {
  if (waitsForDependency(step)) return ['Dependency', 'dependency', 'dependency'];
  return stepStyle[stepKind(step.status)];
}
const ownNote = (step) => stepKind(step.status) === 'blocked';
const stuckNote = (step) => ownNote(step) ? step.note
  : 'Waiting for ' + stuckDeps(step).map((d) => (d.label || d.title) + ' (' + d.status + ')').join(', ');
// A step's prerequisites: what it waits for while any is not done, else what it runs after.
function dependencyLine(step) {
  const name = (d) => d.label || d.title;
  const waiting = step.blocked_by || [];
  if (waiting.length) {
    return h('p', { class: 'sub', 'data-step-waiting-for': '', 'data-oracle-key': 'after' },
      'Waiting for ' + waiting.map((d) => name(d) + ' (' + d.status + ')').join(', '));
  }
  const after = step.depends_on || [];
  return after.length ? h('p', { class: 'sub', 'data-step-after': '', 'data-oracle-key': 'after' }, 'After: ' + after.map(name).join(', ')) : null;
}

function stepCounts(steps) {
  const counts = new Map();
  for (const step of steps) {
    const [label, fill] = stepPresentation(step);
    const entry = counts.get(fill) || { label, count: 0 };
    entry.count++;
    counts.set(fill, entry);
  }
  return h('div', { class: 'oracle-step-key' }, [...counts].map(([fill, { label, count }]) =>
    h('span', { 'data-step-count': fill }, h('i', { class: 'f-' + fill }), count + ' ' + label)));
}

function stepList(project, cancel) {
  const { id, steps } = project;
  const disclosure = 'project-steps:' + id;
  const panel = 'project-steps-' + id;
  const expanded = oracleState.disclosures.has(disclosure);
  const done = steps.filter((step) => step.status === 'done').length;
  const cancelled = steps.filter((step) => step.status === 'cancelled').length;
  return h('div', { 'data-oracle-key': 'steps' },
    h('h3', { class: 'oracle-label', 'data-oracle-key': 'label' }, 'Steps', h('span', { class: 'sub', 'data-oracle-key': 'count' },
      done + ' of ' + (steps.length - cancelled) + ' done' + (cancelled ? ' · ' + cancelled + ' cancelled' : ''))),
    steps.length ? h('div', { class: 'seg', role: 'img', 'aria-label': steps.map((step, i) =>
      (i + 1) + '. ' + stepLabel(step) + ' — ' + stepPresentation(step)[0]).join(', ') }, steps.map((step) => {
      const [label, fill] = stepPresentation(step);
      return segment(100, fill, { 'data-step-segment': stepKind(step.status), title: label + ' · ' + stepLabel(step) });
    })) : null,
    steps.length ? h('div', { class: 'oracle-step-toggle', 'data-oracle-key': 'toggle' },
      stepCounts(steps),
      oracleButton(expanded ? 'Collapse' : 'Expand', {
        class: 'ghost', 'data-oracle-key': 'button', 'data-step-toggle': '', 'aria-expanded': expanded, 'aria-controls': panel,
        'aria-label': (expanded ? 'Collapse' : 'Expand') + ' steps for ' + project.title,
        onclick: () => {
          if (expanded) oracleState.disclosures.delete(disclosure);
          else oracleState.disclosures.add(disclosure);
          render();
        },
      })) : null,
    steps.length ? h('div', { id: panel, hidden: !expanded, 'data-oracle-key': 'panel' },
      h('ul', { class: 'oracle-list oracle-steps', 'data-oracle-key': 'list' }, steps.map((step, index) => {
        const kind = stepKind(step.status);
        const [label, , dot] = stepPresentation(step);
        const worker = workerLabel(step.worker);
        const key = 'step:' + index + ':' + step.title;
        const displayTitle = stepLabel(step);
        const note = kind === 'blocked' ? h('p', { class: 'sub', 'data-step-note': '', 'data-oracle-key': 'note' }, step.note) : null;
        const details = displayTitle !== step.title || (step.label && note);
        const line = [h('i', { class: 'dot ' + dot, 'data-oracle-key': 'dot' }),
          h('div', { class: 'oracle-step-label', 'data-oracle-key': 'label' },
            h('span', { 'data-oracle-key': 'title', 'data-step-kind': step.kind || null, title: stepBurnTitle(step) }, displayTitle),
            details ? oracleDetails('step-detail:' + id + ':' + key, 'Details',
              h('p', { 'data-oracle-key': 'title', 'data-step-original-title': '' }, step.title), step.label ? note : null) : null),
          h('span', { class: 'sub t-' + dot, 'data-step-badge': '', 'data-oracle-key': 'badge' }, label),
          workerStateMark(step),
          stallNotice(step),
          activityLine(step),
          worker ? h('span', { class: 'sub', 'data-step-worker': '', 'data-oracle-key': 'worker' }, worker + ' · ' + step.worker.id) : null,
          cancel(step, index)];
        if (kind === 'cancelled') {
          return h('li', { class: 'stack oracle-step-cancelled', 'data-step': kind, 'data-oracle-key': key }, h('div', { class: 'row', 'data-oracle-key': 'line' }, line),
            h('p', { class: 'sub', 'data-step-cancel': '', 'data-oracle-key': 'cancel' }, cancelLine(step.cancel)), noticeLine(step.cancel, 'data-step-notice'));
        }
        const after = dependencyLine(step);
        const tone = waitsForDependency(step) ? ' oracle-step-dependency'
          : kind === 'blocked' ? ' oracle-step-blocked' : kind === 'waiting' ? ' oracle-step-waiting' : '';
        if (kind !== 'blocked' && !after) return h('li', { class: 'row' + tone, 'data-step': kind, 'data-oracle-key': key }, line);
        return h('li', { class: 'stack' + tone, 'data-step': kind, 'data-oracle-key': key }, h('div', { class: 'row', 'data-oracle-key': 'line' }, line),
          kind === 'blocked' && !step.label ? note : null, after);
      })), stepCancelConfirm(project)) : h('p', { class: 'sub', 'data-oracle-key': 'none' }, 'No steps listed.'));
}

// The oracle's STALL_AFTER: a running step with neither a touch nor worker activity this long is
// stalled even if the feed that says otherwise was pushed before the spell ran out.
const STALL_MS = 2 * 3600 * 1000;
// When a running step last showed life, as the oracle reads it: the later of its owner's touch and
// its worker's log. Null when the feed gives neither.
function lastActiveMs(step) {
  const times = [step.active_at, step.activity?.at].map(tms).filter(isNum);
  return times.length ? Math.max(...times) : null;
}
// A step an agent is working now: running, its worker not stalled, and active within the stall
// span when the feed says when. A feed from before worker states has only the status.
function workedNow(step) {
  const last = lastActiveMs(step);
  return runningStep(step) && !waitsForDependency(step) && (step.worker_state ?? 'running') === 'running' && !(last != null && nowMs() - last > STALL_MS);
}

// The pill of a step being worked now: who works it (Running when no worker is recorded) and the step.
// One line at any width: the step truncates, and its full title is the tooltip.
const stepChip = (step) => pill([h('span', { class: 'chip-kind' }, workerLabel(step.worker) || 'Running'), h('span', { class: 'dim chip-text' }, stepLabel(step)), h('span', { class: 'dim chip-state' }, 'working')],
  'working', { 'data-step-chip': step.worker?.kind || '', title: stepLabel(step) });

// One line like a worker chip: the role truncates, and the full model, role and state are the tooltip.
// A model's state is set by hand and nothing clears "working", so on a card with no step being
// worked now it reads idle.
function modelChips(models, worked) {
  if (!models.length) return null;
  const status = { working: 'working', idle: 'unk', done: 'ok' };
  return h('div', { class: 'oracle-models-box' }, h('h3', { class: 'oracle-label' }, 'Models'),
    h('div', { class: 'row oracle-models' }, models.map((m) => {
      const state = m.state === 'working' && !worked ? 'idle' : m.state;
      return pill([h('span', { class: 'chip-kind' }, m.model), h('span', { class: 'dim chip-text' }, m.role), h('span', { class: 'dim chip-state' }, state)],
        status[state], { 'data-model-state': state, title: m.model + ' · ' + m.role + ' · ' + state });
    })));
}

/* Burn to finish per plan. A plan whose every open step takes the CLI's no-history default reads
   "no history", and one with some steps on it says how many, so a figure never passes for a
   measured one; a CLI from before step kinds that sends 0 reads "no estimate". */
const BASIS_LABEL = { measured: 'Measured', estimate: 'Estimate', default: 'Partly on the no-history default' };
function projectBurn(burn) {
  const open = burn.open_steps, defaults = burn.default_steps || {};
  const labels = Object.keys(planNames).filter((id) => Array.isArray(burn[id + '_pct'])).map((id) => {
    const [low, high] = burn[id + '_pct'];
    const onDefault = defaults[id] || 0;
    const none = open > 0 && onDefault === open;
    const unknown = open == null && high === 0;
    const range = low === high ? fmtPct(high) : fmtPct(low) + '–' + fmtPct(high);
    const text = none ? 'no history' : unknown ? 'no estimate' : open === 0 ? 'nothing left' : range +
      (onDefault ? ' (' + onDefault + ' of ' + open + ' steps on the ' + fmtPct(1) + ' default)' : '');
    return { id, high, none: none || unknown, label: planNames[id] + ' ' + text };
  });
  const sub = open === 0 ? 'Nothing left' : labels.every((l) => l.none) ? 'No history yet' : BASIS_LABEL[burn.basis] || 'Estimate';
  return h('div', { 'data-basis': burn.basis },
    h('h3', { class: 'oracle-label' }, 'Burn to finish', h('span', { class: 'sub', 'data-burn-basis': '' }, sub)),
    h('div', { class: 'seg', 'aria-hidden': 'true' }, labels.map(({ id, high, none }) => weightedSegment(high, none ? 'unk' : 'burn-' + id))),
    h('div', { class: 'legend inline' }, labels.map(({ id, label, none }) => h('span', { 'data-burn-plan': id, 'data-burn-none': none ? '' : null },
      legendItem(seriesColor(none ? 'dim' : 'burn-' + id), label)))));
}

// An open step's kind and figure, for its tooltip: what its share of the card's burn rests on.
function stepBurnTitle(step) {
  if (!step.burn) return step.kind ? step.kind : null;
  const plan = (id) => {
    const f = step.burn[id];
    const [low, high] = f.left_pct;
    return planNames[id] + ' ' + (low === high ? fmtPct(high) : fmtPct(low) + '–' + fmtPct(high)) + ' ' +
      (f.basis === 'measured' ? 'from ' + f.history + ' finished ' + step.kind + ' steps' : f.basis === 'default' ? 'on the no-history default' : 'estimated');
  };
  const sofar = step.burn.so_far;
  const used = sofar && Object.keys(planNames).filter((id) => sofar[id + '_pct'] != null).map((id) => planNames[id] + ' ' + fmtPct(sofar[id + '_pct']));
  return step.kind + ': ' + Object.keys(planNames).filter((id) => step.burn[id]?.left_pct).map(plan).join(', ') + (used && used.length ? '; used so far ' + used.join(', ') : '');
}

// Pause, Resume and Note need a route the CLI checks; the server applies the same rule. The page
// offers no Halt: no hook enforces one.
function sessionRoute(p) {
  if (!p.control_route) return 'The oracle CLI does not check session bindings yet';
  if (p.control_route.deliverable !== true) return p.control_route.reason || 'No session is bound';
  return p.orchestrator?.session?.trim() ? null : 'No session is bound';
}

function projectControls(p, pending, canCancel) {
  const key = 'project:' + p.id;
  const draft = oracleDraft(key);
  const latest = pending.findLast((item) => item.state in controlStyle);
  const status = latest?.state ?? p.control;
  const order = pending.findLast((item) => item.action === 'up' || item.action === 'down');
  const note = pending.some((item) => item.action === 'note');
  const busy = !ingressAccess?.writable || submitting(key);
  const session = p.orchestrator?.session;
  const routeReason = sessionRoute(p);
  // A session control goes to the session shown when the owner began it: Pause and Resume when clicked,
  // a note when typing started. A rebind in between makes the server refuse it rather than
  // redirect it.
  const action = (type, extra = {}) => sendOracle(key, 'control', { project: p.id, action: type, ...extra }, type === 'note');
  const begun = draft.session != null && draft.session !== session;
  const toggle = status === 'running' ? 'pause' : 'resume';
  const cancelled = pending.find((item) => item.action === 'cancel' && !item.step);
  return h('div', { class: 'stack oracle-controls', 'data-oracle-key': 'controls' },
    h('div', { class: 'row oracle-control-state', role: 'status', 'data-oracle-key': 'state' },
      // A running control grants permission to work. Only step activity means work is in progress.
      pill(controlStyle[status][0] + (latest && status !== 'running' ? ', syncing' : ''), controlStyle[status][1],
        { 'data-control-state': status, hidden: status === 'running' && !latest }),
      h('span', { class: 'sub' }, 'Priority ' + p.priority),
      order ? h('span', { class: 'sub' }, 'Move ' + order.action + ', syncing') : null,
      note ? h('span', { class: 'sub' }, 'Note queued') : null),
    h('fieldset', { class: 'stack', 'data-oracle-key': 'actions', disabled: busy },
      h('div', { class: 'row', 'data-oracle-key': 'buttons' },
        oracleButton('Up', { 'data-oracle-key': 'action:up', 'data-action': 'up', class: 'ghost', disabled: p.priority <= 1, 'aria-label': 'Raise priority for ' + p.title, onclick: () => action('up') }),
        oracleButton('Down', { 'data-oracle-key': 'action:down', 'data-action': 'down', class: 'ghost', 'aria-label': 'Lower priority for ' + p.title, onclick: () => action('down') }),
        oracleButton(toggle === 'pause' ? 'Pause' : 'Resume', { 'data-oracle-key': 'action:' + toggle, 'data-action': toggle, disabled: !!routeReason, title: routeReason, onclick: () => action(toggle, { session }) }),
        cancelled ? h('span', { class: 'sub', 'data-oracle-key': 'cancel-syncing', 'data-cancel-syncing': '' }, 'Cancelled, syncing') :
          !canCancel ? null : oracleButton('Cancel project', { 'data-oracle-key': 'action:cancel', 'data-action': 'cancel', class: 'danger', 'aria-label': 'Cancel ' + p.title,
            onclick: () => openCancel(key, null) })),
      cancelConfirm(key, p, null, (extra) => action('cancel', extra)),
      routeReason ? h('div', { class: 'row', 'data-oracle-key': 'route' },
        oracleButton('Note', { 'data-oracle-key': 'action:note', 'data-action': 'note', disabled: true, title: routeReason }),
        h('span', { class: 'sub', 'data-control-route': '' }, routeReason)) :
        oracleDetails(key + ':note', 'Note',
          begun ? h('p', { class: 'row t-warn', role: 'status', 'data-oracle-key': 'session-changed', 'data-session-changed': '' },
            h('span', null, 'Session changed: this note was begun for ' + draft.session + ' and the project is now bound to ' + session + '. Sent as it is, the console refuses it.'),
            oracleButton('Address ' + session, { class: 'ghost', 'data-oracle-key': 'rebind', onclick: () => { draft.session = session; render(); } })) : null,
          oracleText('Note to the orchestrator', draft, {
            label: 'Send note', send: (text) => action('note', { text, session: draft.session ?? session }),
            // Typing binds the draft to the session shown; emptying it releases the binding.
            begin: (d) => { d.session = d.text.trim() ? d.session ?? session : undefined; },
          }, 4000))),
    oracleFeedback(key), receiptOutcomes(key));
}

// The open cancel confirm of a card: the step it is for, by position and title (null for the
// project), and the reason as typed. One confirm is open per card.
function openCancel(key, step) {
  oracleState.cancelling.set(key, { step: step?.title ?? null, index: step?.index ?? null, text: '' });
  render();
}

// The view of the card (id, kind, owner and plan revision) in the feed the page holds now, which a
// cancel carries from the moment Confirm is pressed.
const currentView = (id) => feedData('projects')?.projects?.find((p) => p.id === id)?.seen ?? null;

function cancelConfirm(key, p, index, send) {
  const draft = oracleState.cancelling.get(key);
  if (!draft || draft.index !== index) return null;
  const step = draft.step;
  const currentStep = p.steps[index];
  const displayTitle = currentStep?.title === step ? stepLabel(currentStep) : step;
  const close = () => { oracleState.cancelling.delete(key); render(); };
  const overLimit = () => [...draft.text.trim()].length > CANCEL_REASON_MAX;
  const input = oracleEditor(h('input', {
    type: 'text', maxlength: String(CANCEL_REASON_MAX), placeholder: 'Optional', 'data-oracle-key': 'reason', 'data-cancel-reason': '',
    oninput: (event) => {
      // A text input holds one line: the browser drops line breaks from its value.
      draft.text = event.currentTarget.value;
      const confirm = event.currentTarget.closest('[data-cancel-confirm]')?.querySelector('[data-cancel-send]');
      if (confirm) confirm.disabled = overLimit();
    },
  }), draft);
  input.value = draft.text;
  // A cancel closes the card or step and halts nothing; the session that owns the card is told.
  const told = p.orchestrator?.session ? ' Its session is sent a stop notice; nothing is halted.' : ' No session owns it, so no one is told.';
  const what = (step == null ? 'Cancel ' + p.title + '? The card closes as cancelled.' : 'Cancel the step ' + displayTitle + '? The other steps stay as they are.') + told;
  return h('div', { class: 'banner error stack', 'data-oracle-key': 'cancel-confirm:' + (step ?? ''), 'data-cancel-confirm': step ?? '' },
    h('p', { 'data-oracle-key': 'question' }, what),
    h('label', { class: 'field', 'data-oracle-key': 'field' }, 'Reason', input),
    h('div', { class: 'row', 'data-oracle-key': 'buttons' },
      oracleButton(step == null ? 'Confirm cancel' : 'Cancel step', { class: 'danger', 'data-oracle-key': 'confirm', 'data-cancel-send': '', disabled: overLimit(), onclick: () => {
        if (overLimit()) return;
        oracleState.cancelling.delete(key);
        const reason = draft.text.trim();
        const seen = currentView(p.id);
        send({ ...(step == null ? {} : { step, step_index: index }), ...(seen ? { seen } : {}), ...(reason ? { reason } : {}) });
      } }),
      oracleButton('Keep', { class: 'ghost', 'data-oracle-key': 'keep', onclick: close })));
}

// The confirm of a step's cancel sits under the steps; the project's own sits with its controls.
function stepCancelConfirm(p) {
  const key = 'project:' + p.id;
  const index = oracleState.cancelling.get(key)?.index;
  if (index == null) return null;
  return cancelConfirm(key, p, index, (extra) => sendOracle(key, 'control', { project: p.id, action: 'cancel', ...extra }));
}

// A step that is still work to do takes a Cancel when the CLI takes cancels; one whose cancel is on
// its way says so. A step is its position and its title.
function stepCancel(p, pending, canCancel) {
  const key = 'project:' + p.id;
  const busy = !ingressAccess?.writable || submitting(key);
  return (step, index) => {
    if (['done', 'cancelled'].includes(step.status)) return null;
    if (pending.some((item) => item.action === 'cancel' && item.step === step.title && (item.step_index ?? index) === index)) {
      return h('span', { class: 'sub', 'data-oracle-key': 'cancel', 'data-step-cancel-syncing': '' }, 'Cancelled, syncing');
    }
    if (!canCancel) return null;
    return oracleButton('Cancel', { class: 'ghost', 'data-oracle-key': 'cancel', 'data-step-cancel-button': step.title, disabled: busy,
      'aria-label': 'Cancel the step ' + stepLabel(step), onclick: () => openCancel(key, { title: step.title, index }) });
  };
}

function projectOrder(projects, controls) {
  const priorities = new Map(projects.map((p) => [p.id, p.priority]));
  // A relative move is replayed only when the snapshot says it does not hold it yet.
  for (const item of oracleState.exact ? controls : []) {
    const priority = priorities.get(item.target);
    if (priority == null) continue;
    if (item.action === 'up') priorities.set(item.target, Math.max(1, priority - 1));
    if (item.action === 'down') priorities.set(item.target, priority + 1);
  }
  return projects.map((p) => ({ ...p, priority: priorities.get(p.id) }))
    .sort((a, b) => Number(b.steps.some(workedNow)) - Number(a.steps.some(workedNow)) ||
      a.priority - b.priority || (a.id < b.id ? -1 : Number(a.id > b.id)));
}

// Open or deferred questions count once until the oracle CLI records an answer. Waiting steps
// use their question reference, or a title token from an older feed. Blocked steps are listed apart.
const OPEN_QUESTION = ['open', 'deferred'];
const openQuestions = (data) => data.questions.filter((q) => OPEN_QUESTION.includes(q.state));
const namesQuestion = (step, qid) => stepKind(step.status) === 'waiting' &&
  (typeof step.question === 'string' && step.question.trim() ? step.question === qid : step.title.split(/[^\w-]+/).includes(qid));

// The open questions grouped by project in board order, then those whose project is off the board,
// then those with no project; each with the waiting steps that name it.
function waitingGroups(board, data) {
  const titles = new Map(data.done.map((p) => [p.id, p.title]));
  const groups = new Map(board.map((p) => [p.id, { id: p.id, title: p.title, link: p.id, state: projectKind(p.state), questions: [] }]));
  const offBoard = { id: 'off-board', title: 'Off the board', link: '', questions: [] };
  const unassigned = { id: 'unassigned', title: 'Unassigned', link: '', questions: [] };
  for (const q of openQuestions(data)) {
    const steps = board.flatMap((p) => p.steps.filter((step) => namesQuestion(step, q.qid)));
    (q.project ? groups.get(q.project) ?? offBoard : unassigned).questions.push({ q, steps });
  }
  return [...groups.values(), offBoard, unassigned].map((group) => ({
    ...group, owner: (q) => group === offBoard ? projectTitle(titles, q.project) + ' · ' : '',
  })).filter((group) => group.questions.length);
}

function waitingCard(groups, board, answers) {
  const count = groups.reduce((sum, group) => sum + group.questions.length, 0);
  const blocked = board.flatMap((p) => p.steps.filter(isStuck).map((step) => ({ p, step })));
  return h('section', { class: 'card s12 stack oracle-waiting' + (count ? ' on' : ''), 'data-oracle-key': 'waiting', 'data-waiting': count, 'data-blocked-steps': blocked.length },
    oracleDetails('needs-attention', head(waitingLabel(),
      pill(count + ' waiting', count ? 'warn' : 'unk'), blocked.length ? pill(blocked.length + ' blocked', 'bad') : null),
    count ? h('ul', { class: 'oracle-list', 'data-oracle-key': 'list' }, groups.map((group) => h('li', { class: 'stack', 'data-oracle-key': 'group:' + group.id, 'data-waiting-project': group.id },
      h('div', { class: 'row', 'data-oracle-key': 'row' }, h('i', { class: 'dot ' + (group.state === 'blocked' ? 'bad' : 'warn') }), h('b', null, group.title),
        group.state === 'waiting' ? pill('Waiting', 'warn') : group.state === 'blocked' ? pill('Blocked', 'bad') : null,
        oracleLink(group.questions.length + ' open ' + (group.questions.length === 1 ? 'question' : 'questions'), group.link,
          { 'data-oracle-key': 'questions', 'data-waiting-questions': group.id })),
      group.questions.map(({ q, steps }) => h('div', { class: 'stack', 'data-waiting-question': q.qid },
        h('div', { class: 'sub' }, group.owner(q) + (q.header ? q.header + ': ' : '') + q.question,
          answers.has(q.qid) ? [' ', pill('Answered, syncing', 'warn', { 'data-answer-syncing': '' })] : null),
        steps.map((step) => h('div', { class: 'sub', 'data-waiting-step': '' }, 'Step: ' + stepLabel(step)))))))) :
      h('p', { class: 'sub' }, 'Nothing waits on ' + ownerName() + '.'),
    blocked.length ? oracleDetails('waiting-blocked', 'Blocked (' + blocked.length + ')',
      h('ul', { class: 'oracle-list', 'data-oracle-key': 'blocked', 'data-blocked-list': '' }, blocked.map(({ p, step }, i) =>
        h('li', { class: 'sub', 'data-oracle-key': 'blocked:' + i, 'data-blocked': p.id }, p.title + ' · ' + stepLabel(step) + (step.label && ownNote(step) ? '' : ' (' + stuckNote(step) + ')'))))) : null));
}

// A project can be running one step and blocked on another. The scopes overlap.
function boardMatches(p, questions, scope) {
  switch (scope) {
    case 'running': return p.steps.some(workedNow);
    case 'waiting': return questions.has(p.id) || projectKind(p.state) === 'waiting' || p.steps.some((s) => stepKind(s.status) === 'waiting');
    case 'dependency': return p.steps.some(waitsForDependency);
    case 'blocked': return p.state === 'blocked' || p.steps.some(ownNote);
    default: return true;
  }
}

function boardSelection(feed) {
  const questions = new Set(openQuestions(feed).map((q) => q.project));
  const query = oracleState.boardSearch.text.trim().toLowerCase();
  const filtered = query ? feed.projects.filter((p) => [
    p.title, p.id, p.state_reason, ...p.steps.flatMap((s) => [s.title, s.label, s.note, workerLabel(s.worker), s.worker?.id]),
  ].some((field) => field && String(field).toLowerCase().includes(query))) : feed.projects;
  const scopes = [['all', 'All'], ['running', 'In progress'], ['waiting', 'Waiting'], ['dependency', 'Dependency'], ['blocked', 'Blocked']];
  const options = scopes.map(([id, label]) => ({
    id, label, projects: filtered.filter((p) => boardMatches(p, questions, id)),
  }));
  const selected = new Set(options.find((it) => it.id === oracleState.boardFilter).projects.map((p) => p.id));
  return { options, selected };
}

function boardControls(selection) {
  const draft = oracleState.boardSearch;
  const clear = () => {
    draft.text = '';
    oracleState.boardFilter = 'all';
    const input = $('card-search');
    input.value = '';
    input.focus();
    render();
  };
  return h('div', { class: 'oracle-filters', 'data-oracle-key': 'filters', role: 'search', 'aria-label': 'Open projects' },
    oracleEditor(h('input', { id: 'card-search', type: 'search', value: draft.text, 'data-oracle-key': 'search',
      placeholder: 'Find a card, step or worker', 'aria-label': 'Find a card, step or worker',
      oninput: (e) => { draft.text = e.currentTarget.value; render(); },
      onkeydown: (e) => { if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); clear(); } },
    }), draft),
    h('div', { class: 'chips', 'data-oracle-key': 'scopes', role: 'group', 'aria-label': 'Filter open cards' },
      selection.options.map(({ id, label, projects }) => oracleButton([label, h('span', { class: 'n' }, projects.length)], {
        'data-oracle-key': id, 'data-card-scope': id, 'aria-pressed': id === oracleState.boardFilter,
        onclick: () => { oracleState.boardFilter = id; render(); },
      }))),
    oracleButton('Clear', { class: 'ghost', 'data-oracle-key': 'clear', 'data-clear-filter': '',
      hidden: !draft.text && oracleState.boardFilter === 'all', onclick: clear }),
    h('span', { class: 'oracle-sr', role: 'status', 'data-oracle-key': 'count' }, plural(selection.selected.size, 'matching project', 'matching projects')));
}

function projectsView(view) {
  let selection;
  const { data } = oracleFeed(view, 'The board appears when the oracle sends its projects.', (feed) => {
    selection = boardSelection(feed);
    return new Set([...selection.selected].map((id) => 'project:' + id));
  });
  if (!data) { put(view, h('div', { class: 'tiles oracle-tiles' }, antigravityWeeklyCards())); return; }
  const controls = oracleState.pending.filter((item) => item.kind === 'control');
  const answers = new Set(oracleState.pending.filter((item) => item.kind === 'answer').map((item) => item.target));
  const ordered = projectOrder(data.projects, controls);
  // The page offers a cancel only when the CLI that sent this feed takes one.
  const canCancel = Array.isArray(data.capabilities) && data.capabilities.includes('cancel');
  put(view, weeklyTiles(data));
  const groups = waitingGroups(ordered, data);
  if (!ordered.length) put(view, h('p', { class: 'empty block' }, 'No active, blocked or waiting projects.'));
  else oracleAccess(view);
  if (ordered.length || groups.length) put(view, waitingCard(groups, ordered, answers));
  const open = openQuestions(data);
  const matches = ordered.filter((p) => selection.selected.has(p.id));
  if (ordered.length) put(view, boardControls(selection));
  if (ordered.length && !matches.length) put(view, h('p', { class: 'empty block' }, 'No open projects match these filters.'));
  // Keep the board in priority order even when the filter hides some cards.
  if (matches.length) put(view, h('div', { class: 'oracle-board', 'data-oracle-key': 'board', 'data-board': '' }, matches.map((p) => {
    const count = open.filter((q) => q.project === p.id).length;
    const state = projectKind(p.state);
    const reason = typeof p.state_reason === 'string' && p.state_reason.trim();
    const worked = p.steps.filter(workedNow);
    const blocked = p.steps.filter(isStuck);
    const workers = [...new Set(p.steps.filter((step) => step.status !== 'done' && step.status !== 'cancelled')
      .map((step) => workerLabel(step.worker)).filter(Boolean))];
    return h('article', { class: 'card stack oracle-card', 'data-oracle-key': 'project:' + p.id, 'data-project-card': p.id, 'data-project-state': state, 'data-project-running': worked.length > 0 },
      head(p.title, p.source === 'derived' ? pill('Derived', 'unk', { 'data-derived': '' }) : null,
        worked.length ? pill('In progress', 'in-progress', { 'data-project-progress': '', 'data-project-badge': state === 'active' ? state : null }) : null,
        !worked.length || state !== 'active' ? pill(projectStyle[state][0], projectStyle[state][1], { 'data-project-badge': state }) : null,
        p.stalled > 0 ? pill(p.stalled + ' stalled', 'warn', { 'data-project-stalled': '' }) : null),
      reason ? h('p', { class: 'sub', 'data-oracle-key': 'state-reason', 'data-project-state-reason': '' }, reason) : null,
      workers.length ? h('p', { class: 'sub', 'data-oracle-key': 'workers', 'data-project-workers': '' }, 'Workers: ' + workers.join(', ')) : null,
      worked.length ? h('div', { class: 'row oracle-models', 'data-oracle-key': 'running' }, worked.map(stepChip)) : null,
      blocked.length ? h('div', { class: 'oracle-blocked', 'data-oracle-key': 'blocked' }, blocked.map((step) => h('p', { class: ownNote(step) ? 't-bad' : 't-dependency', 'data-project-note': '' }, stepLabel(step) + (step.label && ownNote(step) ? '' : ': ' + stuckNote(step))))) : null,
      stepList(p, stepCancel(p, controls.filter((item) => item.target === p.id), canCancel)),
      releasedNotes(p.released, p.steps), unrecognizedNote(p.unrecognized),
      modelChips(p.models, worked.length > 0), projectBurn(p.burn_to_finish),
      h('div', { 'data-oracle-key': 'questions' }, oracleLink(count + ' open ' + (count === 1 ? 'question' : 'questions'), p.id, { 'data-oracle-key': 'link', 'data-questions-link': p.id })),
      projectControls(p, controls.filter((item) => item.target === p.id), canCancel));
  })));
  if (data.done.length) {
    // Finished work and cancelled work are listed apart; a row from a CLI before outcomes is finished.
    const cancelled = data.done.filter((p) => p.outcome === 'cancelled');
    const finished = data.done.filter((p) => p.outcome !== 'cancelled');
    const list = (title, rows, attrs) => rows.length ? h('div', { class: 'stack', 'data-oracle-key': 'outcome:' + title, ...attrs },
      h('h3', { class: 'oracle-label', 'data-oracle-key': 'label' }, title + ' (' + rows.length + ')'),
      h('ul', { class: 'oracle-list', 'data-oracle-key': 'list' }, rows.map(doneProject))) : null;
    put(view, h('section', { class: 'card oracle-archive', 'data-oracle-key': 'done', 'data-done-projects': '' },
      oracleDetails('done-projects', 'Done (' + data.done.length + ')',
        list('Finished', finished, { 'data-done-finished': '' }), list('Cancelled', cancelled, { 'data-done-cancelled': '' }))));
  }
}

// A board's cards flow down their own columns: each card goes under the shortest column, the
// leftmost on a tie, so a short card never waits on a tall neighbor's row. The DOM (and so the tab
// order) stays in priority order, and no card's top sits above the card before it.
// A resize packs in the next frame: packing there can change the scrollbar and so the cards'
// widths, which inside the observer's own callback would end its loop with an error.
const boardCards = new Set();
let boardFrame = 0;
const boardObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
  boardFrame ||= requestAnimationFrame(() => { boardFrame = 0; packBoards(); });
}) : null;

function packBoards() {
  for (const card of boardCards) {
    if (card.isConnected) continue;
    boardObserver?.unobserve(card);
    boardCards.delete(card);
  }
  for (const board of document.querySelectorAll('[data-board]')) packBoard(board);
}

// The board's CSS grid gives the column count and gap; the cards are then placed absolutely, with
// widths in percent so a width change resizes them and the observer packs again.
function packBoard(board) {
  const cards = [...board.children];
  const style = getComputedStyle(board);
  const columns = style.gridTemplateColumns.split(' ').filter(Boolean).length;
  const gap = parseFloat(style.columnGap) || 0;
  const heights = cards.map((card) => card.getBoundingClientRect().height);
  for (const card of cards) {
    if (boardCards.has(card)) continue;
    boardCards.add(card);
    boardObserver?.observe(card);
  }
  // Not laid out (a hidden page): the plain grid stands until the observer sees the cards' sizes.
  if (!columns || !heights.length || heights.some((height) => !height)) return;
  const bottoms = Array(columns).fill(-gap);
  const width = '(100% - ' + gap * (columns - 1) + 'px) / ' + columns;
  cards.forEach((card, i) => {
    const column = bottoms.indexOf(Math.min(...bottoms));
    const top = bottoms[column] + gap;
    card.style.top = top + 'px';
    card.style.left = 'calc((' + width + ') * ' + column + ' + ' + gap * column + 'px)';
    card.style.width = 'calc(' + width + ')';
    bottoms[column] = top + heights[i];
  });
  board.style.height = Math.max(...bottoms) + 'px';
  board.classList.add('packed');
}

// The cancels a card held that a later plan call undid: never silent, each says what it was and why.
function releasedNotes(released, steps = []) {
  if (!Array.isArray(released) || !released.length) return null;
  return h('ul', { class: 'oracle-list', 'data-oracle-key': 'released', 'data-released': '' }, released.map((r, i) => {
    const atPosition = steps[r.step_index];
    const name = atPosition && atPosition.title === r.step ? stepLabel(atPosition) : r.step;
    const target = r.step == null ? 'this card' : Number.isSafeInteger(r.step_index) && r.step_index >= 0
      ? 'step ' + (r.step_index + 1) + ' (' + name + ')' : 'the step ' + name;
    return h('li', { class: 'sub t-warn', 'data-oracle-key': 'released:' + i, 'data-released-cancel': r.step ?? '' },
      'The cancel of ' + target + ' (' + cancelLine(r.cancel) + ') stopped holding: ' + r.reason);
  }));
}

// Plan calls whose results the CLI did not recognize: they changed nothing, and the card says so.
function unrecognizedNote(u) {
  if (!u) return null;
  return h('p', { class: 'sub t-warn', 'data-oracle-key': 'unrecognized', 'data-unrecognized': u.agent },
    'Unrecognized result: ' + u.count + (u.count === 1 ? ' plan call' : ' plan calls') + ' from ' + u.agent + (u.version ? ' ' + u.version : '') +
    ' changed nothing; the newest at ' + localStamp(tms(u.at)) + '.');
}

// A finished project with its completion summary; one finished before summaries shows its title and
// time. A cancelled one says who cancelled it and why, and why its stop notice was not sent when it
// was not; any row says which of its cancels stopped holding and any unrecognized plan results.
function doneProject(p) {
  const line = [h('span', { 'data-oracle-key': 'title' }, p.title), h('time', { class: 'sub', datetime: p.finished_at, 'data-oracle-key': 'time' }, localStamp(tms(p.finished_at)))];
  const attrs = { 'data-done-project': p.id, 'data-done-outcome': p.outcome === 'cancelled' ? 'cancelled' : 'done', 'data-oracle-key': 'done:' + p.id };
  const notes = [releasedNotes(p.released, p.steps), unrecognizedNote(p.unrecognized)];
  if (p.outcome === 'cancelled') {
    return h('li', { class: 'stack', ...attrs }, h('div', { class: 'row', 'data-oracle-key': 'line' }, line),
      h('p', { class: 'sub', 'data-done-cancel': '', 'data-oracle-key': 'cancel' }, cancelLine(p.cancel)),
      noticeLine(p.cancel, 'data-done-notice'), ...notes);
  }
  const summary = typeof p.summary === 'string' && p.summary.trim();
  if (!summary && !notes.some(Boolean)) return h('li', { class: 'row', ...attrs }, line);
  return h('li', { class: 'stack', ...attrs }, h('div', { class: 'row', 'data-oracle-key': 'line' }, line),
    summary ? h('p', { class: 'oracle-summary', 'data-done-summary': '', 'data-oracle-key': 'summary' }, p.summary) : null, ...notes);
}

function selectionText(selection) {
  return [...(selection?.labels || []), selection?.own].filter(Boolean).join(', ');
}

// A question that asks for a run sends the plain answer; the CLI runs only the command it stored.
const RUN_LABEL = 'Run the command';
const RUN_OVER = ['running', 'done', 'failed', 'rejected', 'refused'];
// How a finished run ended: its pill's word and tone, and the line under it.
const RUN_ENDS = {
  done: { word: 'Succeeded', tone: 'ok' },
  failed: { word: 'Failed', tone: 'bad' },
  rejected: { word: 'Rejected', tone: 'unk', note: 'Passkey declined; nothing ran' },
  refused: { word: 'Not run', tone: 'warn' },
};

function runBlock(run) {
  const end = own(RUN_ENDS, run.state);
  const stamp = (s) => localStamp(s * 1000).slice(-8);
  const copy = () => navigator.clipboard?.writeText(run.command).catch(() => {});
  const facts = !end ? [] : [
    isNum(run.exit) ? 'exit ' + run.exit : null,
    isNum(run.duration_s) ? fmtDur(run.duration_s) : null,
    isNum(run.finished_at) ? 'at ' + stamp(run.finished_at) : null,
  ].filter(Boolean);
  const result = !end ? null : h('div', { class: 'stack oracle-run-end oracle-run-' + end.tone, 'data-run-result': run.state, 'data-oracle-key': 'result' },
    h('div', { class: 'row', role: 'status', 'data-oracle-key': 'status' },
      h('span', { class: 'pill oracle-run-pill' }, h('span', { class: 'dot ' + (end.tone === 'unk' ? '' : end.tone) }), end.word),
      facts.length ? h('span', { class: 'sub' }, facts.join(' \u00b7 ')) : null),
    run.reason || end.note ? h('p', { class: 'sub oracle-answer' }, run.reason || end.note) : null,
    run.tail ? h('pre', { 'data-run-tail': '' }, run.tail) : null);
  return h('div', { class: 'stack', 'data-oracle-key': 'run', 'data-run': run.state },
    h('pre', { 'data-run-command': '' }, run.command),
    h('div', { class: 'row', 'data-oracle-key': 'tools' },
      h('span', { class: 'sub' }, run.root ? 'runs on the workstation as root, passkey required' : 'runs on the workstation as the configured user'),
      oracleButton('Copy', { class: 'ghost', 'data-oracle-key': 'copy', 'data-run-copy': '', onclick: copy })),
    run.state === 'running' ? h('p', { class: 'sub t-working', role: 'status', 'data-run-running': '', 'data-oracle-key': 'running' },
      'Running on the workstation' + (isNum(run.started_at) ? ', started ' + stamp(run.started_at) : '')) : null,
    result);
}

function questionForm(q, key) {
  const draft = oracleDraft(key);
  const answer = (labels, own) => sendOracle(key, 'answer', { qid: q.qid, labels, own }, true);
  const submitLabel = q.state === 'oracle' ? 'Send correction' : 'Send answer';
  const selected = () => q.options.map((o) => o.label).filter((label) => draft.labels.has(label));
  const description = (o) => o.description ? h('small', { class: 'sub', 'data-oracle-key': 'description' }, o.description) : null;
  let options;
  if (q.options.length && q.multi) {
    options = h('div', { class: 'stack oracle-multi', 'data-oracle-key': 'multi' },
      q.options.map((o) => h('label', { class: 'check', 'data-oracle-key': 'check:' + o.label },
        h('input', { type: 'checkbox', value: o.label, 'data-oracle-key': 'box', checked: draft.labels.has(o.label), onchange: (event) => {
          if (event.currentTarget.checked) draft.labels.add(o.label);
          else draft.labels.delete(o.label);
          const group = event.currentTarget.closest('.oracle-multi');
          const send = group?.querySelector('[data-oracle-send]');
          if (send) send.disabled = !group.querySelector('input:checked');
        } }),
        h('span', { 'data-oracle-key': 'text' }, o.label, description(o)))),
      oracleButton(submitLabel, { class: 'primary', 'data-oracle-key': 'button', 'data-oracle-send': '', disabled: !selected().length,
        onclick: (event) => answer(Array.from(event.currentTarget.closest('.oracle-multi').querySelectorAll('input:checked'), (box) => box.value), null) }));
  } else if (q.options.length) {
    options = h('div', { class: 'row oracle-options', 'data-oracle-key': 'single' }, q.options.map((o) => q.run?.root && o.label === RUN_LABEL
      // A link, not window.open: the Companion app's webview drops popups but hands a link to the browser,
      // where the approval page starts the passkey prompt.
      ? h('a', { class: 'btn', href: q.run.approve_url, target: '_blank', rel: 'noopener noreferrer',
        'data-oracle-key': 'option:' + o.label, 'data-answer-option': o.label }, o.label, description(o))
      : oracleButton([o.label, description(o)], {
        'data-oracle-key': 'option:' + o.label, 'data-answer-option': o.label, onclick: () => answer([o.label], null),
      })));
  }
  const text = oracleText(q.options.length ? 'Other answer' : 'Your answer', draft, {
    label: submitLabel, send: (own) => answer([], own),
  });
  return h('fieldset', { class: 'stack', 'data-oracle-key': 'form', disabled: !ingressAccess?.writable || submitting(key) },
    options, q.options.length ? oracleDetails(key + ':other', 'Other', text) : text);
}

function oracleDecision(q, key) {
  const oracle = q.oracle;
  if (!oracle) return null;
  const answer = selectionText(oracle);
  const tone = { answered: 'ok', suggested: 'violet', abstained: 'warn', failed: 'bad' };
  const label = oracle.decision[0].toUpperCase() + oracle.decision.slice(1);
  return h('div', { class: 'oracle-decision', 'data-oracle-key': 'decision', 'data-decision': oracle.decision },
    h('div', { class: 'row' }, h('span', { class: 'oracle-label' }, 'Oracle'), pill(label, tone[oracle.decision]),
      isNum(oracle.confidence) ? h('span', { class: 'sub' }, fmtPct(oracle.confidence * 100) + ' confidence') : null),
    answer ? h('p', null, answer) : null,
    oracle.reasons ? oracleDetails(key + ':reasons', 'Reasons', h('p', { class: 'dim' }, oracle.reasons)) : null);
}

function questionCard(q, pending) {
  const key = 'question:' + q.qid;
  const [label, tone] = questionStyle[q.state];
  const answer = pending ? null : selectionText(q.run ? { labels: q.answer?.labels } : q.answer);
  const resolved = q.state === 'closed' || q.state === 'answered' || (q.run && RUN_OVER.includes(q.run.state));
  return h('article', { class: 'card stack oracle-card', 'data-oracle-key': key, 'data-question': q.qid, 'data-question-state': q.state },
    head(q.header || 'Question', h('time', { datetime: q.asked_at }, localStamp(tms(q.asked_at))),
      pending ? pill('Answered, syncing', 'warn', { 'data-answer-syncing': '' }) : pill(label, tone)),
    h('p', { class: 'oracle-question' }, q.question), q.run ? runBlock(q.run) : null, oracleDecision(q, key),
    answer ? h('p', { class: 'oracle-answer', role: 'status', 'data-oracle-key': 'answer-text' }, 'Your answer: ', answer) : null,
    !resolved && !pending ? h('div', { class: 'stack', 'data-oracle-key': 'answer' },
      q.state === 'oracle' ? h('h3', { class: 'oracle-label' }, 'Correct the oracle answer') : null,
      questionForm(q, key)) : null,
    oracleFeedback(key), receiptOutcomes(key));
}

const projectTitle = (titles, id) => titles.get(id) || id || 'Unassigned';

function morningSummary(summary, titles, filter) {
  const items = summary.items.filter((item) => !filter || item.project === filter);
  return h('section', { class: 'card stack oracle-archive', 'data-morning-summary': '' },
    head('Morning summary'),
    h('div', { class: 'row' },
      pill(summary.answered + ' answered', 'ok'), pill(summary.deferred + ' deferred', 'warn'),
      h('span', { class: 'sub' }, localStamp(tms(summary.since)), ' · ',
        summary.until ? localStamp(tms(summary.until)) : 'Away period in progress')),
    items.length ? h('ul', { class: 'oracle-list' }, items.map((item) => h('li', { class: 'row' },
      h('b', null, projectTitle(titles, item.project)), item.answer ?? 'Deferred',
      isNum(item.confidence) ? h('span', { class: 'sub' }, fmtPct(item.confidence * 100) + ' confidence') : null))) : null);
}

const QUESTION_LIFETIME = 7 * 86400000;
// Keep legacy closures without a timestamp. Asked_at can be months before a decision.
function resolutionExpiry(q) {
  const stamps = [q.answer?.at, q.closed_at].map(tms).filter(isNum);
  if (isNum(q.run?.finished_at)) stamps.push(q.run.finished_at * 1000);
  return stamps.length ? Math.max(...stamps) + QUESTION_LIFETIME : Infinity;
}

// Both the project banner and the question list use the same cutoff. A decided
// delivery notice has its own history and cannot reopen a settled question.
function questionWindow(questions) {
  oracleState.nextResolutionExpiry = Infinity;
  const answers = new Map(oracleState.pending.filter((item) => item.kind === 'answer').map((item) => [item.target, item]));
  const expired = new Map();
  const settled = new Set();
  const now = nowMs();
  const sends = outbox();
  for (const q of questions) {
    const terminal = q.state === 'answered' || q.state === 'closed';
    const key = 'question:' + q.qid;
    // Local commands start only on a Run click. Declining or closing leaves an unused one
    // marked ready. Root requests can still have an outstanding passkey outcome.
    const unused = q.run?.state === 'ready' && !q.run.root;
    const resolved = terminal && !answers.has(q.qid) &&
      !sends[key] && !oracleState.refusals.has(key) && (!q.run || unused || Object.hasOwn(RUN_ENDS, q.run.state));
    if (!resolved) continue;
    const expiry = resolutionExpiry(q);
    if (expiry <= now) expired.set(q.qid, q);
    else {
      settled.add(q.qid);
      oracleState.nextResolutionExpiry = Math.min(oracleState.nextResolutionExpiry, expiry);
    }
  }
  return { expired, settled, answers };
}

function questionGroups(data, titles, filter, { expired, settled, answers }) {
  const failed = new Set(liveFailures().filter((item) => item.kind === 'answer').map((item) => item.target));
  const grouped = new Map();
  for (const q of data.questions) {
    if ((filter && q.project !== filter) || expired.has(q.qid)) continue;
    const resolved = settled.has(q.qid) && !failed.has(q.qid);
    const id = q.project || '';
    if (!grouped.has(id)) grouped.set(id, { current: [], resolved: [] });
    const group = grouped.get(id);
    (resolved ? group.resolved : group.current).push(q);
  }
  const order = Object.keys(questionStyle);
  const byState = (a, b) => order.indexOf(a.state) - order.indexOf(b.state);
  return [...grouped].map(([id, { current, resolved }]) => {
    current.sort(byState);
    resolved.sort(byState);
    return h('section', { class: 'stack oracle-group', 'data-oracle-key': 'group:' + id, 'data-question-group': id },
      h('h2', null, projectTitle(titles, id)), current.map((q) => questionCard(q, answers.get(q.qid))),
      resolved.length ? oracleDetails('resolved:' + id, 'Resolved (' + resolved.length + ')',
        h('div', { class: 'stack oracle-resolved', 'data-oracle-key': 'cards' }, resolved.map((q) => questionCard(q, answers.get(q.qid))))) : null);
  });
}

function questionsView(view) {
  const filter = filteredProject();
  const { data, questions } = oracleFeed(view, 'Questions appear when the oracle sends its projects.',
    (feed) => new Set(feed.questions.filter((q) => !filter || q.project === filter).map((q) => 'question:' + q.qid)));
  if (!data) return;
  const titles = new Map([...data.projects, ...data.done].map((p) => [p.id, p.title]));
  if (data.summary) put(view, morningSummary(data.summary, titles, filter));
  if (filter) put(view, h('div', { class: 'row', 'data-oracle-key': 'filter', 'data-project-filter': filter },
    h('span', { class: 'dim' }, 'Showing ' + projectTitle(titles, filter)), oracleLink('All projects', '', { 'data-oracle-key': 'all' })));
  const groups = questionGroups(data, titles, filter, questions);
  if (groups.length) {
    oracleAccess(view);
    put(view, h('p', { class: 'oracle-retention sub', 'data-oracle-key': 'retention' },
      'Resolved questions stay here for 7 days. Their history is kept.'));
  }
  put(view, groups.length ? groups : h('p', { class: 'empty block' }, 'No questions for this view.'));
  const history = liveFailures().filter((item) => {
    const q = item.kind === 'answer' && questions.expired.get(item.target);
    return q && (!filter || q.project === filter);
  });
  if (history.length) put(view, h('section', { class: 'card oracle-archive', 'data-oracle-key': 'answer-history', 'data-answer-history': '' },
    oracleDetails('answer-history', 'Earlier delivery notices (' + history.length + ')',
      outcomeList(history, (item) => {
        const q = questions.expired.get(item.target);
        return h('b', null, projectTitle(titles, q.project) + ' · ' + (q.header || q.qid) + ' · ');
      }))));
  if (data.profile) {
    const p = data.profile;
    put(view, h('footer', { class: 'row sub oracle-profile', 'data-profile': '' },
      p.version ? h('span', null, 'Profile ' + p.version) : null,
      h('span', null, p.score_pct == null ? 'Blind score unavailable' : 'Latest blind score ' + fmtPct(p.score_pct)),
      p.scored_on ? h('span', null, p.scored_on) : null));
  }
}
