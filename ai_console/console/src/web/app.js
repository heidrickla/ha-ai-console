(function () {
'use strict';
const NS = 'http://www.w3.org/2000/svg';
const FEED_LABEL = { projects: 'projects', antigravity: 'Antigravity', quota: 'quota', meter: 'meter', routes: 'routes', router: 'router', cloud: 'cloud', health: 'hosts', harness: 'harness', drift: 'drift', proxy: 'proxy', proxy_usage: 'proxy usage', reviews: 'reviews', procedures: 'procedures', 'procedure-runs': 'procedure runs' };
const CALLERS = ['voice', 'background', 'delegate'];
const WINDOWS = { '5m': 300, '1h': 3600, '24h': 86400 };
const POLL_MS = 15000;
const FETCH_MS = 10000;
/* Past this, the page's own reading is behind: it was hidden, or the add-on did not answer. */
const BEHIND_S = (2 * POLL_MS + FETCH_MS) / 1000;
/* Home Assistant renews the ingress session just after the app comes back, so a 401 then is retried
   at these delays before the page calls the add-on unreachable. */
const AUTH_RETRY_MS = [1000, 2000, 4000];
const DAY = 86400000;
const S = {
  feeds: {}, raw: '', skew: 0, fetchedAt: 0, tab: 'projects', win: '1h', trend: 'day',
  filters: { model: '', label: '', status: '' }, offline: null, loaded: false, rendered: false,
  cliproxy: { configured: false }, reviews: { configured: false }, procedure: {}, showEmails: false, proxyTab: 'all', proxyWin: 'hour', closed: new Set(), openModels: new Set(), notes: new Map(),
};
const MANAGE_TABS = ['accounts', 'client-keys', 'config', 'api-keys', 'logs', 'request-tester'];
const ORACLE_TABS = ['projects', 'questions'];
const REVIEW_TABS = ['review-learnings', 'review-rules', 'review-security', 'review-scanners'];

/* Each feed's cadence, one line per feed, checked against the Cadence table of docs/feeds.md:
   its names, where it comes from, how often its producer sends or the add-on pulls it (every, in
   seconds), when it reads late (late), when a reading carried inside it reads stale (reading: a plan
   window's read_at, a proxy login's pace observed from its own traffic, the nightly drift check's
   checked_at; null when the feed carries none), and what
   an error on it means (source: the source failed; save: the add-on could not save a push, the
   reading itself is fine). Every staleness judgement on the page reads it: the strip, the notice,
   cards and tones. Which tabs show a feed is not here: it comes from the pages that read it. */
const SOURCES = {
  projects: { name: 'Project cards and questions', short: 'Cards', from: 'the oracle CLI', every: 600, late: 1200, reading: null, error: 'source' },
  antigravity: { name: 'Native Antigravity plan usage', short: 'Antigravity', from: 'the native CLI', every: 600, late: 1200, reading: 1200, error: 'save' },
  quota: { name: 'Plan usage (Claude and Codex)', short: 'Plan usage', from: 'the workstation', every: 600, late: 1200, reading: 1200, error: 'save' },
  meter: { name: 'API spend', short: 'Spend', from: 'the cost meter', every: 600, late: 1200, reading: null, error: 'save' },
  routes: { name: 'Subagent and Codex calls', short: 'Agent calls', from: 'the workstation', every: 600, late: 1200, reading: null, error: 'save' },
  router: { name: 'Router calls', short: 'Router', from: 'the router', every: 60, late: 120, reading: null, error: 'source' },
  cloud: { name: 'Cloud limits and backoff', short: 'Limits', from: 'the router', every: 60, late: 120, reading: null, error: 'source' },
  health: { name: 'Model hosts', short: 'Hosts', from: 'the router', every: 60, late: 120, reading: null, error: 'source' },
  proxy: { name: 'Proxy logins and quotas', short: 'Logins', from: 'the model proxy', every: 60, late: 120, reading: 1800, error: 'source' },
  proxy_usage: { name: 'Proxy requests', short: 'Proxy', from: 'the model proxy', every: 15, late: 30, reading: null, error: 'source' },
  reviews: { name: 'Code review and security watch', short: 'Reviews', from: 'forge-review', every: 60, late: 120, reading: null, error: 'source' },
  harness: { name: 'Agent harness pass rates', short: 'Harness', from: 'Home Assistant', every: 300, late: 600, reading: null, error: 'source' },
  drift: { name: 'Training-data drift check', short: 'Drift', from: 'tracegen', every: 600, late: 3600, reading: 93600, error: 'source' },
  procedures: { name: 'Procedure graphs and locks', short: 'Procedures', from: 'the procedure watcher', every: 60, late: 180, reading: null, error: 'save' },
  'procedure-runs': { name: 'Procedure test runs', short: 'Runs', from: 'the procedure watcher', every: 60, late: 180, reading: null, error: 'save' },
};

/* The six tabs and their pages, read from the page's own navigation: one main tab, then its
   pages, the first of which the tab opens on. A page's view is its data-tab, the URL hash is
   main/slug, and data-feeds lists the feeds the page reads. A tab's strip is the feeds its pages
   read, in the order of SOURCES. */
const NAV = new Map([...document.querySelectorAll('[data-subnav]')].map((nav) => [nav.dataset.subnav, {
  id: nav.dataset.subnav,
  label: document.querySelector('[data-main="' + nav.dataset.subnav + '"]').textContent,
  blurb: nav.dataset.blurb,
  sources: Object.keys(SOURCES).filter((n) => [...nav.querySelectorAll('[data-feeds]')].some((b) => b.dataset.feeds.split(' ').includes(n))),
  nav,
  pages: [...nav.querySelectorAll('[data-tab]')].map((b) => ({ tab: b.dataset.tab, slug: b.dataset.slug, label: b.textContent,
    feeds: (b.dataset.feeds || '').split(' ').filter(Boolean) })),
}]));
const MAIN_OF = new Map([...NAV.values()].flatMap((m) => m.pages.map((p) => [p.tab, m])));
const TABS = [...MAIN_OF.keys()];
const firstOf = (main) => NAV.get(main).pages[0].tab;


/* ---------- small helpers ---------- */
// Enumerated attributes take tokens, so a boolean there renders as its word: "true"/"false" for
// ARIA states, spellcheck, draggable and contenteditable, "yes"/"no" for translate. Anywhere else a
// boolean is an HTML boolean attribute, present when true and absent when false.
const TRUE_FALSE = new Set(['spellcheck', 'draggable', 'contenteditable']);
function token(k, v) {
  if (typeof v !== 'boolean') return v;
  if (k === 'translate') return v ? 'yes' : 'no';
  return k.startsWith('aria-') || TRUE_FALSE.has(k) ? String(v) : v;
}
function fill(e, attrs, kids) {
  for (const k in attrs || {}) {
    const v = token(k, attrs[k]);
    if (v == null || v === false) continue;
    if (k === 'class') e.setAttribute('class', v);
    else if (k.startsWith('on')) listen(e, k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    e.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return e;
}
// An element's handlers sit behind one listener per event type, so a reconciled node can take the
// handlers of the render that replaced it.
const HANDLERS = Symbol('handlers');
function listen(e, type, handler) {
  const handlers = e[HANDLERS] ??= {};
  if (!(type in handlers)) e.addEventListener(type, (event) => e[HANDLERS][type]?.(event));
  handlers[type] = handler;
}
const h = (tag, attrs, ...kids) => fill(document.createElement(tag), attrs, kids);
const s = (tag, attrs, ...kids) => fill(document.createElementNS(NS, tag), attrs, kids);
const $ = (id) => document.getElementById(id);
const put = (parent, ...kids) => fill(parent, null, kids);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const isNum = (x) => typeof x === 'number' && isFinite(x);
const nowMs = () => Date.now() + S.skew;
const p2 = (n) => String(n).padStart(2, '0');

/* One reader for the console's replies: the body as JSON, or as text for a text route. A failure
   throws an Error with the HTTP status and, when the body is the console's JSON, its reason and
   whether forge-review does not offer the route yet; an ingress or proxy error page says its status. */
async function readReply(path, { body, method = 'POST', text = false } = {}) {
  const signal = AbortSignal.timeout(32000);
  const init = body === undefined ? { signal } : {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
  };
  const reply = await fetch(path, { ...init, cache: 'no-store' });
  const raw = await reply.text();
  if (!reply.ok) {
    let said = {};
    try { said = JSON.parse(raw) || {}; } catch { said = {}; }
    throw Object.assign(new Error(typeof said.error === 'string' ? said.error : 'HTTP ' + reply.status),
      { status: reply.status, unavailable: said.unavailable === true });
  }
  return text ? raw : JSON.parse(raw);
}

function requestJson(path, body, method = 'POST') {
  return readReply(path, { body, method });
}

function trim1(x) { return (x < 100 ? x.toFixed(1) : String(Math.round(x))).replace(/\.0$/, ''); }
function fmtN(n) {
  if (!isNum(n)) return '–';
  const a = Math.abs(n);
  if (a >= 1e9) return trim1(n / 1e9) + 'B';
  if (a >= 1e6) return trim1(n / 1e6) + 'M';
  if (a >= 1e4) return trim1(n / 1e3) + 'K';
  return Math.round(n).toLocaleString('en-US');
}
function fmtUsd(n) {
  if (!isNum(n)) return '–';
  const amount = Math.abs(n), prefix = n < 0 ? '-$' : '$';
  if (amount >= 100) return prefix + Math.round(amount).toLocaleString('en-US');
  return prefix + amount.toFixed(amount >= 1 || amount === 0 ? 2 : amount < 0.01 ? 4 : 3);
}
function fmtDur(sec) {
  sec = Math.max(0, Math.round(sec));
  const d = Math.floor(sec / 86400), hr = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
  if (d) return d + 'd ' + hr + 'h';
  if (hr) return hr + 'h ' + p2(m) + 'm';
  if (m) return m + 'm ' + p2(sec % 60) + 's';
  return sec + 's';
}
const fmtMs = (ms) => !isNum(ms) ? '–' : ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(1) + ' s';
const fmtPct = (x) => isNum(x) ? (Math.round(x * 10) / 10) + '%' : '–';
function localStamp(ms) {
  const d = new Date(ms);
  return p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
}
const tms = (iso) => Date.parse(iso);

function store(key, val) {
  try {
    if (val === undefined) return localStorage.getItem('ai-console.' + key);
    localStorage.setItem('ai-console.' + key, val);
  } catch (e) { /* storage can be blocked; the page works without it */ }
  return null;
}

/* A list collapsed to its newest rows; the choice is kept per list. */
const SHORT = 10;
const expander = (key, redraw) => {
  const btn = h('button', { type: 'button', class: 'ghost', 'data-expand': key, onclick: () => { store('open.' + key, store('open.' + key) === '1' ? '0' : '1'); redraw(); } });
  return {
    btn,
    rows: (all) => {
      const open = store('open.' + key) === '1';
      btn.hidden = all.length <= SHORT;
      btn.setAttribute('aria-expanded', String(open));
      btn.textContent = open ? 'Show newest ' + SHORT : 'Show all ' + all.length;
      return open ? all : all.slice(0, SHORT);
    },
  };
};

/* Each name keeps its color slot across views and reloads; null marks a slot given up. */
const ROUTE_TONES = ['cyan', 'amber', 'teal', 'violet', 'pink', 'lime', 'blue'];
const MODEL_TONES = ['violet', 'pink', 'teal', 'lime', 'cyan', 'amber', 'blue'];
const slotLists = new Map();
function slots(ns) {
  if (!slotLists.has(ns)) {
    let list = [];
    try {
      const saved = JSON.parse(store('slots.' + ns) || '[]');
      if (Array.isArray(saved)) list = saved.map((n, i) => typeof n === 'string' && saved.indexOf(n) === i ? n : null);
    } catch (e) { /* a damaged stored list starts a new one */ }
    slotLists.set(ns, list);
  }
  return slotLists.get(ns);
}
function slotIndex(ns, name) {
  const list = slots(ns);
  if (!list.includes(name)) {
    list[list.includes(null) ? list.indexOf(null) : list.length] = name;
    store('slots.' + ns, JSON.stringify(list));
  }
  return list.indexOf(name);
}
const seriesColor = (tone) => 'var(--' + tone + ')';
const routeColor = (name) => seriesColor(ROUTE_TONES[slotIndex('route', name)] || 'dim');
/* Models retire, so one the meter no longer reports gives its color to a newer one. Past the palette a
   model is dim, never another model's color. */
function assignModelTones(names) {
  const list = slots('model');
  list.forEach((n, i) => { if (i >= MODEL_TONES.length || !names.includes(n)) list[i] = null; });
  names.forEach((n) => slotIndex('model', n));
}
const modelTone = (name) => MODEL_TONES[slotIndex('model', name)] || 'dim';
const own = (o, k) => (o && typeof o === 'object' && Object.hasOwn(o, k) ? o[k] : undefined);
const dict = () => Object.create(null);

/* One card or section that throws shows its own error and leaves the rest of the view drawn. */
function errorCard(label, e) {
  return h('div', { class: 'banner error', 'data-error': label }, '✕ ' + label + ' could not be drawn: ' + String((e && e.message) || e));
}
function guard(label, fn) {
  try { return fn(); } catch (e) { return errorCard(label, e); }
}

/* A card's title row in the theme's form: a dot, the title, and the extras pushed right. */
const head = (title, ...extras) => h('h2', null, h('i'), title, extras.some(Boolean) ? h('span', { class: 'r' }, extras) : null);

/* The horizontal padding and border of a card, which a chart's width leaves out. */
const CARD_PAD = 38;
const span = (cls, el) => { el.classList.add(cls); return el; };

/* Every feed a page reads goes through feedOf. A page's feeds are declared on its button
   (data-feeds), and the tab's freshness strip and the notice's tabs are made from that; the page
   check holds every read made through here to the declaration of the page open. */
function feedOf(name) { return S.feeds[name]; }
/* How old the page's last answer from the add-on is, or null before the first. */
const readingAge = () => S.fetchedAt ? (nowMs() - S.fetchedAt) / 1000 : null;
const pageBehind = () => (readingAge() ?? 0) > BEHIND_S;
/* A feed's age as the page knows it: its age when the add-on last answered, plus the page's own wait
   up to one poll. A longer wait is the page's (hidden, or the add-on not answering), never the
   source's; the notice says once how old the reading is. Every age and judgement on the page reads
   this. */
const ageOf = (f) => f && f.present ? f.age_s + Math.min(readingAge() ?? 0, POLL_MS / 1000) : null;
function feedData(name) { const f = feedOf(name); return f && f.present ? f.data : null; }
function feedAge(name) { return ageOf(feedOf(name)); }

/* ---------- tooltip: one element; hover and keyboard focus show the same rows ---------- */
function tipShow(evt, title, rows) {
  const t = $('tip');
  t.replaceChildren(
    title ? h('div', { class: 't' }, title) : null,
    ...rows.map((r) => r.text != null ? h('div', { class: 's' }, r.text)
      : h('div', { class: 'r' }, h('span', null, r.color ? h('i', { class: 'k', style: 'background:' + r.color }) : null, r.label), h('b', null, r.value))));
  t.hidden = false;
  let x, y;
  if (evt.clientX != null && evt.type !== 'focus') { x = evt.clientX; y = evt.clientY; }
  else { const b = evt.target.getBoundingClientRect(); x = b.left + b.width / 2; y = b.top; }
  const w = t.offsetWidth || 200, hh = t.offsetHeight || 60;
  t.style.left = clamp(x + 12, 4, Math.max(4, innerWidth - w - 4)) + 'px';
  t.style.top = clamp(y - hh - 10 < 4 ? y + 16 : y - hh - 10, 4, Math.max(4, innerHeight - hh - 4)) + 'px';
}
function tipHide() { $('tip').hidden = true; }
function bindTip(el, fn) {
  const show = (e) => tipShow(e, ...fn());
  el.addEventListener('pointerenter', show);
  el.addEventListener('pointermove', show);
  el.addEventListener('focus', show);
  el.addEventListener('pointerleave', tipHide);
  el.addEventListener('blur', tipHide);
  return el;
}

/* ---------- shared pieces ---------- */
function noData(feed, what) {
  const f = feedOf(feed);
  const age = feedAge(feed);
  return h('div', { class: 'empty block', 'data-nodata': feed },
    h('b', null, 'No data yet. '), what || '',
    ' The ', FEED_LABEL[feed] || feed, ' feed ', age == null ? 'has not been received.' : 'was last read ' + fmtDur(age) + ' ago.',
    f && f.error ? h('div', { class: 'sub' }, 'Last error: ' + f.error) : null);
}
function feedNote(feed, text) {
  const f = feedOf(feed);
  const age = feedAge(feed);
  return h('p', { class: 'note', 'data-nodata': feed }, 'No data yet: ', text, ' (', FEED_LABEL[feed] || feed, ' feed ', age == null ? 'never received' : fmtDur(age) + ' old', f && f.error ? '; last error: ' + f.error : '', ').');
}
function winSelect() {
  return h('div', { class: 'chips', role: 'group', 'aria-label': 'Window' },
    Object.keys(WINDOWS).map((k) => h('button', { type: 'button', 'data-win': k, 'aria-pressed': S.win === k, onclick: () => { S.win = k; render(); } },
      k === '5m' ? '5 min' : k === '1h' ? '1 h' : '24 h')));
}
function legendItem(color, text) { return h('span', null, h('i', { class: 'dot', style: 'background:' + color }), text); }

function barFill(pct, tone) {
  const width = isNum(pct) ? clamp(pct, 0, 100) : 100;
  return h('b', { class: 'f-' + (isNum(pct) ? tone : 'unk'), style: 'width:' + width + '%', hidden: width === 0 });
}
const paceTick = (pct) => pct == null ? null : h('i', { class: 'tick', style: 'left:' + clamp(pct, 0, 100) + '%', title: 'Pace point: where usage should be by now' });
const segment = (pct, tone, attrs, tick) => h('span', { ...attrs, class: tick != null ? 'bar' : null }, barFill(pct, tone), paceTick(tick));
const weightedSegment = (weight, tone, pct = 100) => weight > 0 ? segment(pct, tone, { style: 'flex:' + weight }) : null;
const limitTone = (pct, attention = false) => attention || pct >= 75 ? 'warn' : 'ok';

function meterBar(pct, tone, label, tick) {
  const value = isNum(pct) ? Math.round(clamp(pct, 0, 100)) : null;
  const reading = value == null ? { role: 'img', 'aria-label': label + ': unknown' }
    : { role: 'meter', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': value };
  return h('div', { class: 'bar', ...reading }, barFill(pct, tone), paceTick(tick));
}

/* ---------- freshness and the header notice ---------- */
const everyText = (s) => s < 60 ? s + ' s' : s < 3600 ? Math.round(s / 60) + ' min' : Math.round(s / 3600) + ' h';
const sourceShown = (n) => n === 'proxy' || n === 'proxy_usage' ? !!S.cliproxy.configured : n === 'reviews' ? !!S.reviews.configured : true;
/* One feed's freshness: ok while it arrives on time, warn once older than its late threshold, bad
   when the source failed (an error, calls stopped, or a clock dated ahead), none before anything
   arrived, and unset when the add-on serves it unconfigured: an option left empty keeps its source
   from being called, which is a setting not made, not a failure. The bar is the age over the late
   threshold, full when late or failed. */
function freshness(n) {
  const { name, short, from, every, late: lateAfter, error } = SOURCES[n];
  const saveOnly = error === 'save';
  const f = S.feeds[n];
  const age = ageOf(f);
  const skew = f && f.skew_s ? f.skew_s : 0;
  const unset = f && f.unconfigured ? f.unconfigured : null;
  const stopped = n === 'proxy' || n === 'proxy_usage' ? S.cliproxy.stopped : n === 'reviews' ? S.reviews.stopped : null;
  const failed = unset ? null : stopped || (f && f.error && !saveOnly ? f.error : null) || (skew ? 'clock skew, dated ' + fmtDur(skew) + ' ahead' : null);
  const late = !failed && age != null && age > lateAfter;
  const state = unset ? 'unset' : failed ? 'bad' : age == null ? 'none' : late ? 'warn' : 'ok';
  const pct = state === 'none' || state === 'unset' ? 0 : failed || late ? 100 : clamp(Math.round(100 * age / lateAfter), 4, 100);
  const unsaved = f && f.error && saveOnly ? f.error : null;
  return { n, name, short, from, every, lateAfter, age, state, pct, failed, late, unsaved, unset };
}
function freshRows(x) {
  return [{ label: 'From', value: x.from }, { label: 'Last arrived', value: x.age == null ? 'never' : fmtDur(x.age) + ' ago' },
    { label: 'Due every', value: everyText(x.every) },
    x.unset ? { text: 'Not called: ' + x.unset + ' is not set in the add-on options.' } : x.failed ? { text: 'Failed: ' + x.failed } : x.late ? { text: 'Late: more than ' + everyText(x.lateAfter) + ' since it last arrived.' } : null,
    x.unsaved ? { text: 'The add-on could not save it: ' + x.unsaved } : null,
    pageBehind() ? { text: 'As of the last reading, ' + fmtDur(readingAge()) + ' ago.' } : null].filter(Boolean);
}
const freshText = (x) => x.name + ', from ' + x.from + ': ' + (x.age == null ? 'nothing received yet' : 'last arrived ' + fmtDur(x.age) + ' ago') +
  ', due every ' + everyText(x.every) + (x.unset ? '; not called, ' + x.unset + ' is not set' : x.failed ? '; failed: ' + x.failed : x.late ? '; late' : '');

let freshKey = '';
function renderFresh(main) {
  const list = main.sources.filter(sourceShown);
  const box = $('fresh');
  const key = main.id + ':' + list.join(',');
  if (key !== freshKey) {
    freshKey = key;
    box.replaceChildren(...list.map((n) => bindTip(h('div', { class: 'src', role: 'listitem', tabindex: 0, 'data-fresh': n },
      h('span', { class: 'dot' }), h('span', { class: 'nm' }, SOURCES[n].short), h('span', { class: 'age' }, h('b'))),
    () => { const x = freshness(n); return [x.name, freshRows(x)]; })));
  }
  box.hidden = !list.length;
  for (const el of box.children) {
    const x = freshness(el.dataset.fresh);
    el.dataset.state = x.state;
    el.setAttribute('aria-label', freshText(x));
    const neutral = x.state === 'none' || x.state === 'unset';
    el.querySelector('.dot').setAttribute('class', 'dot' + (neutral ? '' : ' ' + x.state));
    const bar = el.querySelector('.age b');
    bar.setAttribute('class', 'f-' + (neutral ? 'unk' : x.state));
    bar.style.width = x.pct + '%';
  }
}

/* The one place the page says a source is late or failing: it names the tab, since late data can
   make any tab wrong while another is open. */
function renderNotice() {
  const all = Object.keys(SOURCES).filter(sourceShown).map(freshness);
  const wrong = all.filter((x) => x.state === 'bad' || x.state === 'warn');
  const tabsOf = (...ns) => [...NAV.values()].filter((m) => ns.some((n) => m.sources.includes(n))).map((m) => m.label).join(' and ');
  const lines = wrong.map((x) => h('span', { class: 'line t-' + x.state, 'data-notice': x.n }, x.name + (x.failed
    ? ' failed: ' + x.failed + (x.age == null ? '; nothing read yet' : '; showing the last reading, ' + fmtDur(x.age) + ' old')
    : ' last arrived ' + fmtDur(x.age) + ' ago, due every ' + everyText(x.every)) + '. On ' + tabsOf(x.n) + '.'));
  const behind = S.fetchedAt ? ' Showing the last reading, from ' + fmtDur(readingAge()) + ' ago.' : ' Nothing read yet.';
  const offline = S.offline ? h('span', { class: 'line t-bad', 'data-offline': '' }, 'The add-on did not answer (' + S.offline + ').' + behind)
    : pageBehind() ? h('span', { class: 'line', 'data-behind': '' }, 'Reading the add-on again.' + behind) : null;
  // One line per option left empty, for all the feeds it keeps from being called.
  const unsetFeeds = new Map();
  for (const x of all.filter((y) => y.unset)) unsetFeeds.set(x.unset, [...(unsetFeeds.get(x.unset) || []), x]);
  const unset = [...unsetFeeds].map(([opt, xs]) => h('span', { class: 'line', 'data-setting': opt },
    opt + ' is not set in the add-on options, so ' + xs[0].from + ' is not called. On ' + tabsOf(...xs.map((x) => x.n)) + '.'));
  const box = $('notice');
  box.hidden = !lines.length && !offline && !unset.length;
  box.replaceChildren(...[lines.length ? h('span', { class: 'badge ' + (wrong.some((x) => x.state === 'bad') ? 'bad' : 'warn'), 'data-notice-count': wrong.length },
    wrong.length + ' of ' + all.length + ' sources ' + (wrong.every((x) => x.state === 'warn') ? 'late' : 'late or failing')) : null, offline, ...unset, ...lines].filter(Boolean));
}

function renderHeader() {
  renderNotice();
  const main = MAIN_OF.get(S.tab);
  if (main) renderFresh(main);
}

const CHARGE_COMPONENTS = [
  ['usage_priced_usd', 'Usage-priced'],
  ['reserve_booked_usd', 'Booked at reserve'],
  ['unclassified_usd', 'Unclassified'],
];
function cycleChargeBreakdown(basis) {
  if (!basis) return null;
  return h('div', { class: 'legend inline', role: 'group', 'aria-label': 'Booked charge breakdown' },
    [...CHARGE_COMPONENTS, ['adjustments_usd', 'Adjustments']].map(([key, label]) =>
      h('span', null, label + ' ' + fmtUsd(basis[key]))));
}

function budgetCard() {
  const m = feedData('meter');
  const card = (...kids) => h('section', { class: 'card', 'data-card': 'budget' },
    head('API budget this billing cycle'), h('div', { id: 'budget', class: 'budget' }, kids));
  if (!m) return card(h('div', { class: 'line' }, 'Cycle budget: no data yet'));
  const c = m.cycle, total = c.budget_usd || 0;
  const booked = clamp(c.spent_usd, 0, total || c.spent_usd), reserved = clamp(c.reserved_usd, 0, Math.max(0, total - booked));
  const balance = total - booked, bookedTone = limitTone(total ? (c.spent_usd + c.reserved_usd) / total * 100 : null);
  const d = (iso) => new Date(tms(iso)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return card(
    h('div', { class: 'line' },
      h('span', null, 'Cycle ' + d(c.start) + ' to ' + d(c.end)),
      legendItem(seriesColor(bookedTone), 'booked ' + fmtUsd(c.spent_usd)),
      legendItem(seriesColor('violet'), 'reserved ' + fmtUsd(c.reserved_usd) + ' for running jobs'),
      total ? h('span', null, 'left ' + fmtUsd(total - c.spent_usd - c.reserved_usd)) : null,
      h('span', null, 'budget ' + fmtUsd(c.budget_usd))),
    total ? h('div', { class: 'seg', role: 'img', 'aria-label': 'Budget: ' + fmtUsd(c.spent_usd) + ' booked, ' + fmtUsd(c.reserved_usd) + ' reserved of ' + fmtUsd(total) },
      weightedSegment(booked, bookedTone), weightedSegment(balance, 'violet', balance ? reserved / balance * 100 : 0)) : null,
    cycleChargeBreakdown(c.charge_basis) ??
      h('div', { class: 'sub' }, 'Booked charges include reported usage, conservative charges for uncertain usage, and any balance adjustments.'));
}

/* ---------- chart text ---------- */
/* The width of a chart label, in the font style.css gives `svg text`. */
let textPen;
function textWidth(text) {
  if (textPen === undefined) {
    textPen = document.createElement('canvas').getContext('2d');
    if (textPen) textPen.font = '11px ' + (getComputedStyle(document.documentElement).getPropertyValue('--sans').trim() || 'sans-serif');
  }
  return textPen ? textPen.measureText(text).width : text.length * 7;
}
/* Places a row of axis labels between lo and hi so that none touches the next. Each tick has an x and its
   label's forms, longest first: the longest form that fits is used for all, else the shortest one on every
   second, third or later tick, counted back from the newest. */
function axisLabels(ticks, lo, hi, centered) {
  const place = (form, step) => {
    const row = [];
    for (let i = ticks.length - 1; i >= 0; i -= step) {
      const text = ticks[i].forms[form], width = textWidth(text);
      row.unshift({ text, width, x: clamp(ticks[i].x - (centered ? width / 2 : 0), lo, Math.max(lo, hi - width)) });
    }
    return row.every((l, i) => !i || row[i - 1].x + row[i - 1].width + 6 <= l.x) ? row : null;
  };
  if (!ticks.length) return [];
  const forms = ticks[0].forms.length;
  for (let form = 0; form < forms; form++) { const row = place(form, 1); if (row) return row; }
  for (let step = 2; ; step++) { const row = place(forms - 1, step); if (row) return row; }
}
/* The text in lines no wider than max, broken at spaces and, in a longer word, between letters. */
function wrapText(text, max) {
  const lines = [''];
  for (const word of text.split(' ')) {
    const last = lines[lines.length - 1];
    if (last && textWidth(last + ' ' + word) <= max) { lines[lines.length - 1] += ' ' + word; continue; }
    if (last) lines.push('');
    for (const ch of word) {
      if (lines[lines.length - 1] && textWidth(lines[lines.length - 1] + ch) > max) lines.push('');
      lines[lines.length - 1] += ch;
    }
  }
  return lines;
}

/* ---------- usage ---------- */
function sparkline(values) {
  const W = 110, H = 34, pad = 5;
  const max = Math.max(...values, 0), n = values.length;
  const x = (i) => pad + (n < 2 ? 0 : i * (W - 2 * pad) / (n - 1));
  const y = (v) => H - pad - (max ? v / max * (H - 2 * pad) : 0);
  const pts = values.map((v, i) => x(i).toFixed(1) + ',' + y(v).toFixed(1)).join(' ');
  return s('svg', { class: 'spark', width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': 'Last ' + n + ' hours, peak ' + fmtN(max) },
    s('polyline', { points: pts, fill: 'none', stroke: 'var(--dim)', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }),
    n ? s('circle', { cx: x(n - 1), cy: y(values[n - 1]), r: 4, fill: 'var(--accent)', stroke: 'var(--bg)', 'stroke-width': 2 }) : null);
}
function delta(now, prev, goodWhen) {
  if (!isNum(now) || !isNum(prev)) return h('span', { class: 'delta' }, 'no previous window');
  if (prev === 0) return h('span', { class: 'delta' }, now === 0 ? 'same as previous window' : 'previous window was empty');
  const pct = (now - prev) / prev * 100;
  const cls = Math.abs(pct) < 0.5 || !goodWhen ? '' : (pct > 0) === (goodWhen === 'up') ? 'good' : 'bad';
  return h('span', { class: 'delta ' + cls, 'data-delta': '' }, (pct >= 0 ? '▲ ' : '▼ ') + Math.abs(Math.round(pct)) + '% vs previous window');
}
function tile(label, value, deltaEl, extra, spark) {
  return h('div', { class: 'card stat', 'data-tile': label },
    h('h2', null, h('i'), label),
    h('div', { class: 'row' }, h('div', null, h('div', { class: 'v' }, value), deltaEl), spark || null),
    extra || null);
}
const TOK = [['input_tokens', 'input', 'blue'], ['output_tokens', 'output', 'pink'], ['cache_read', 'cache read', 'teal'], ['cache_write', 'cache write', 'violet']];
const tokens = (o) => TOK.reduce((a, t) => a + (o[t[0]] || 0), 0);

function tilesRow(m) {
  const { now, prev, spark, window_h } = m.tiles;
  const win = window_h + ' h';
  const rate = now.requests ? now.ok / now.requests * 100 : null;
  const tot = tokens(now);
  const sk = (key) => sparkline(spark.map((p) => p[key] || 0));
  return h('div', { class: 'tiles' },
    tile('Requests, last ' + win, fmtN(now.requests), delta(now.requests, prev.requests),
      h('div', { class: 'legend inline' }, h('span', null, 'success ' + fmtPct(rate)), h('span', null, now.failed + ' failed'), now.refused ? h('span', null, now.refused + ' refused') : null),
      sk('requests')),
    tile('Tokens, last ' + win, fmtN(tot), delta(tot, tokens(prev)),
      h('div', null,
        tot ? h('div', { class: 'seg', role: 'img', 'aria-label': 'Token split' }, TOK.map(([key, , tone]) => weightedSegment(now[key], tone))) : null,
        h('div', { class: 'legend inline' }, TOK.map(([key, label, tone]) => legendItem(seriesColor(tone), label + ' ' + fmtN(now[key]))))),
      sk('tokens')),
    tile('Booked charges, last ' + win, fmtUsd(now.cost_usd), delta(now.cost_usd, prev.cost_usd), null, sk('cost_usd')),
    tile('Median latency, last ' + win, fmtMs(now.p50_latency_ms), delta(now.p50_latency_ms, prev.p50_latency_ms, 'down'),
      h('div', { class: 'sub' }, 'The meter feed has no hourly latency, so no trend line.')));
}

function niceMax(v) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v))), f = v / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}
const rowTokens = (r) => (r.input_tokens || 0) + (r.output_tokens || 0) + (r.cache_read || 0) + (r.cache_write || 0);

const weekday = (d) => d.toLocaleDateString('en-US', { weekday: 'short' });
function trendBuckets(m, mode) {
  const end = tms(m.at);
  const hourEnd = Math.floor(end / 3600000) * 3600000;
  const buckets = [];
  if (mode === 'hour') {
    for (let i = 167; i >= 0; i--) buckets.push({ start: hourEnd - i * 3600000, label: '', by: dict() });
    const byStart = new Map(buckets.map((b) => [b.start, b]));
    for (const r of m.hourly) { const b = byStart.get(Math.floor(tms(r.t) / 3600000) * 3600000); if (b) b.by[r.model] = (b.by[r.model] || 0) + rowTokens(r); }
    buckets.forEach((b) => { const d = new Date(b.start), day = weekday(d) + ' ' + d.getDate(); b.label = day + ' ' + p2(d.getHours()) + ':00'; if (d.getHours() === 0) b.axis = [day, weekday(d)]; });
  } else {
    const today = new Date(end); today.setHours(0, 0, 0, 0);
    for (let i = 6; i >= 0; i--) {
      const d = new Date(today); d.setDate(d.getDate() - i);
      const label = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
      buckets.push({ start: d.getTime(), end: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(), label, by: dict(), axis: [label, weekday(d) + ' ' + d.getDate(), weekday(d)] });
    }
    for (const r of m.hourly) { const t = tms(r.t); const b = buckets.find((x) => t >= x.start && t < x.end); if (b) b.by[r.model] = (b.by[r.model] || 0) + rowTokens(r); }
  }
  return buckets;
}

function modelOrder(m) {
  const names = m.by_model.map((x) => x.model);
  for (const r of m.hourly) if (!names.includes(r.model)) names.push(r.model);
  return names;
}

function trendChart(m, width) {
  const buckets = trendBuckets(m, S.trend), models = modelOrder(m);
  const L = 44, B = 24, T = 8, R = 6, H = 220, W = Math.max(300, width);
  const total = (b) => Object.values(b.by).reduce((a, v) => a + v, 0);
  const max = niceMax(Math.max(...buckets.map(total), 0));
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const slotW = (W - L - R) / buckets.length;
  const dense = S.trend === 'hour';
  const bw = dense ? Math.max(1, slotW - 1) : Math.min(24, slotW * 0.6);
  const svg = s('svg', { class: 'chart', viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': 'Tokens by model, ' + (dense ? 'hourly' : 'daily') + ', last 7 days' });
  for (let i = 0; i <= 4; i++) {
    const v = max * i / 4, yy = y(v);
    svg.append(s('line', { x1: L, x2: W - R, y1: yy, y2: yy, stroke: i ? 'var(--line)' : 'var(--line2)', 'stroke-width': 1 }), s('text', { x: L - 6, y: yy + 4, 'text-anchor': 'end' }, fmtN(v)));
  }
  buckets.forEach((b, i) => {
    const x0 = L + i * slotW, bx = x0 + (slotW - bw) / 2;
    const parts = models.filter((n) => b.by[n]);
    if (parts.length) {
      const top = y(total(b)), height = y(0) - top;
      const gap = Math.min(dense ? 0.5 : 3, height / parts.length / 3);
      svg.append(s('foreignObject', { x: bx, y: top, width: bw, height, 'aria-hidden': 'true' },
        h('div', { class: 'seg trend-column', style: 'gap:' + gap + 'px' }, parts.map((n) => weightedSegment(b.by[n], modelTone(n))))));
    }
    const hit = s('rect', { class: 'hit', x: x0, y: T, width: slotW, height: H - T - B, tabindex: dense ? null : 0, 'data-bucket': b.label, 'aria-label': b.label + ', ' + fmtN(total(b)) + ' tokens' });
    bindTip(hit, () => [b.label, parts.sort((a, c) => b.by[c] - b.by[a]).map((n) => ({ color: seriesColor(modelTone(n)), label: n, value: fmtN(b.by[n]) })).concat([{ label: 'Total', value: fmtN(total(b)) }])]);
    svg.append(hit);
  });
  const ticks = buckets.flatMap((b, i) => b.axis ? [{ x: L + (dense ? i : i + 0.5) * slotW, forms: b.axis }] : []);
  axisLabels(ticks, L, W, !dense).forEach((l) => svg.append(s('text', { x: l.x, y: H - 6 }, l.text)));
  return svg;
}

function trendTable(m) {
  const buckets = trendBuckets(m, 'day');
  const models = modelOrder(m).filter((n) => buckets.some((b) => b.by[n]));
  return h('details', null, h('summary', null, 'Table view'),
    h('div', { class: 'tw' }, h('table', { 'data-table': 'trend' },
      h('thead', null, h('tr', null, h('th', null, 'Day'), models.map((n) => h('th', { class: 'n' }, n)))),
      h('tbody', null, buckets.map((b) => h('tr', null, h('td', null, b.label), models.map((n) => h('td', { class: 'n' }, fmtN(b.by[n] || 0)))))))));
}

function trendCard(m, width) {
  return h('div', { class: 'card', 'data-card': 'trend' },
    head('Tokens by model, last 7 days',
      h('div', { class: 'chips', role: 'group', 'aria-label': 'Resolution' },
        ['day', 'hour'].map((k) => h('button', { type: 'button', 'data-trend': k, 'aria-pressed': S.trend === k, onclick: () => { S.trend = k; render(); } }, k === 'day' ? 'Day' : 'Hour')))),
    trendChart(m, width),
    h('div', { class: 'legend inline' }, modelOrder(m).map((n) => legendItem(seriesColor(modelTone(n)), n))),
    trendTable(m));
}

function costCard(m) {
  const rows = m.by_model.slice().sort((a, b) => b.cost_usd - a.cost_usd);
  return h('div', { class: 'card', 'data-card': 'cost' },
    head('Booked charges by model', h('span', { class: 'sub' }, 'this cycle')),
    rows.length ? h('div', { class: 'mlist' }, rows.map((r) => h('div', { class: 'mrow' },
      h('div', { class: 'top2' }, h('span', { class: 'name' }, legendItem(seriesColor(modelTone(r.model)), r.model)), h('b', null, fmtUsd(r.cost_usd))),
      h('div', { class: 'sub' }, fmtN(r.tokens) + ' tokens, ' + fmtN(r.requests) + ' requests, ' + Math.round(r.share * 100) + '% of booked charges'),
      r.tokens > 0 && r.cost_usd === 0 ? h('div', { class: 'sub t-warn', 'data-uncharged': r.model }, 'No charge is booked for these tokens. The meter may lack a price for this model.') : null,
      meterBar(r.share * 100, modelTone(r.model), r.model + ' share of booked model charges this cycle')))) : h('div', { class: 'sub' }, 'No requests this cycle.'));
}

function statusInfo(st) {
  if (st === 'settled' || st === 'batch-call' || st === 'batch-settled') return { cls: 'ok', icon: '✓' };
  if (st === 'reserved' || st === 'batch-open') return { cls: 'unk', icon: '…' };
  if (st === 'refused') return { cls: 'warn', icon: '!' };
  return { cls: 'bad', icon: '✕' };
}
const AT_RESERVE = new Set(['abandoned', 'batch-expired', 'body_error', 'orphaned', 'unpriced']);
function bookedAmount(r) {
  if (r.status === 'reserved' || r.status === 'batch-open') {
    return isNum(r.reserved_usd) ? 'Reserved ' + fmtUsd(r.reserved_usd) : 'Reserved';
  }
  if (r.charge_basis) {
    return [fmtUsd(r.cost_usd), CHARGE_COMPONENTS.filter(([key]) => r.charge_basis[key] > 0)
      .map(([key, label]) => h('div', { class: 'sub' }, label + ' ' + fmtUsd(r.charge_basis[key])))];
  }
  const basis = r.status === 'settled' ? 'From reported usage'
    : r.cost_usd > 0 && AT_RESERVE.has(r.status) ? 'Booked at reserve' : null;
  return [fmtUsd(r.cost_usd), basis && h('div', { class: 'sub' }, basis)];
}

function recordsCard(m) {
  const recs = m.records.slice().sort((a, b) => tms(b.t) - tms(a.t));
  const uniq = (k) => [...new Set(recs.map((r) => r[k]).filter(Boolean))].sort();
  const f = S.filters;
  const body = h('tbody');
  const note = h('span', { class: 'sub' });
  const more = expander('records', () => draw());
  const draw = () => {
    const rows = recs.filter((r) => (!f.model || r.model === f.model) && (!f.status || r.status === f.status) && (!f.label || (r.label || '').toLowerCase().includes(f.label.toLowerCase())));
    body.replaceChildren(...more.rows(rows).map((r) => {
      const si = statusInfo(r.status);
      const dur = r.t_end ? (tms(r.t_end) - tms(r.t)) / 1000 : null;
      return h('tr', null, h('td', null, localStamp(tms(r.t))), h('td', null, r.model), h('td', { class: 'free' }, r.label || ''),
        h('td', null, h('span', { class: 'badge ' + si.cls }, si.icon + ' ' + r.status + (r.http_status ? ' ' + r.http_status : ''))),
        h('td', { class: 'n' }, fmtN(r.input_tokens)), h('td', { class: 'n' }, fmtN(r.output_tokens)),
        h('td', { class: 'n' }, fmtN((r.cache_read || 0) + (r.cache_write || 0))), h('td', { class: 'n' }, bookedAmount(r)),
        h('td', { class: 'n' }, dur == null ? '–' : dur.toFixed(1) + ' s'));
    }));
    note.textContent = body.children.length + ' of ' + recs.length + ' records';
  };
  const select = (key, label, plural) => h('select', { 'aria-label': label, 'data-filter': key, onchange: (e) => { f[key] = e.target.value; draw(); } },
    h('option', { value: '' }, 'All ' + plural), uniq(key).map((v) => h('option', { value: v, selected: f[key] === v }, v)));
  const card = h('div', { class: 'card', 'data-card': 'records' },
    head('Request records', note, more.btn),
    h('div', { class: 'filters' }, select('model', 'Model', 'models'), select('status', 'Status', 'statuses'),
      h('input', { type: 'text', placeholder: 'Label contains', 'aria-label': 'Label', 'data-filter': 'label', value: f.label, oninput: (e) => { f.label = e.target.value; draw(); } })),
    h('div', { class: 'tw', tabindex: 0, role: 'region', 'aria-label': 'Request records' }, h('table', { 'data-table': 'records', 'aria-label': 'Metered request records' },
      h('thead', null, h('tr', null, ['Time', 'Model', 'Label', 'Status'].map((c) => h('th', { scope: 'col' }, c)), ['Input', 'Output', 'Cache', 'Booked amount', 'Duration'].map((c) => h('th', { class: 'n', scope: 'col' }, c)))), body)));
  draw();
  return card;
}

function heatmapCard(m) {
  const days = new Map(m.daily.map((d) => [d.date, d]));
  const end = new Date(tms(m.at)); const endUTC = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate());
  const first = endUTC - (52 * 7 + new Date(endUTC).getUTCDay()) * DAY;
  const C = 11, G = 3, LX = 30, TY = 18;
  const W = LX + 53 * (C + G), H = TY + 7 * (C + G);
  const max = Math.max(...m.daily.map((d) => d.tokens), 0);
  const level = (v) => !v ? 0 : clamp(Math.ceil(4 * Math.sqrt(v / max)), 1, 4);
  const svg = s('svg', { width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': 'Daily tokens over the last year' });
  ['Mon', 'Wed', 'Fri'].forEach((d, i) => svg.append(s('text', { x: 0, y: TY + (1 + i * 2) * (C + G) + C - 1 }, d)));
  let lastMonth = -1;
  const months = [];
  for (let w = 0; w < 53; w++) {
    for (let d = 0; d < 7; d++) {
      const t = first + (w * 7 + d) * DAY;
      if (t > endUTC) continue;
      const dt = new Date(t), key = dt.toISOString().slice(0, 10), rec = days.get(key);
      if (d === 0 && dt.getUTCMonth() !== lastMonth) { lastMonth = dt.getUTCMonth(); months.push({ x: LX + w * (C + G), forms: [dt.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })] }); }
      const v = rec ? rec.tokens : 0;
      const cell = s('rect', { class: 'cell', x: LX + w * (C + G), y: TY + d * (C + G), width: C, height: C, rx: 2, fill: 'var(--h' + level(v) + ')', tabindex: v ? 0 : null, 'data-date': key, 'data-level': level(v) });
      bindTip(cell, () => [key, [{ label: 'Tokens', value: fmtN(v) }, { label: 'Requests', value: fmtN(rec ? rec.requests : 0) }, { label: 'Booked charges', value: fmtUsd(rec ? rec.cost_usd : 0) }]]);
      svg.append(cell);
    }
  }
  // The year can open on a month's last week, too narrow for its name beside the next month's.
  if (months.length > 1 && !axisLabels(months.slice(0, 2), 0, W)[1]) months.shift();
  axisLabels(months, 0, W).forEach((l) => svg.append(s('text', { x: l.x, y: 11 }, l.text)));
  return h('div', { class: 'card', 'data-card': 'heatmap' },
    head('Daily tokens, last year', h('span', { class: 'sub' }, m.daily.length + ' active days')),
    h('div', { class: 'heat-scroll' }, svg),
    h('div', { class: 'hm' }, 'Less', [0, 1, 2, 3, 4].map((l) => h('i', { style: 'background:var(--h' + l + ')' })), 'More'));
}

function usageView(view) {
  const codex = guard('Codex subscription', codexUsageCard);
  const m = feedData('meter');
  if (!m) { put(view, codex, noData('meter', 'Calls and cost need the meter feed.')); return; }
  assignModelTones(modelOrder(m));
  const w = view.clientWidth || 960;
  const wide = innerWidth > 1100;
  put(view, codex, guard('Usage tiles', () => tilesRow(m)),
    h('div', { class: 'grid' }, span('s7', guard('Token trend', () => trendCard(m, wide ? Math.round((w - 16) * 7 / 12 - CARD_PAD) : w - CARD_PAD))), span('s5', guard('Booked charges by model', () => costCard(m)))),
    guard('Request records', () => recordsCard(m)), guard('Heatmap', () => heatmapCard(m)));
}

/* ---------- plans ---------- */
function harnessCard() {
  const hd = feedData('harness'), f = feedOf('harness');
  const body = !hd
    ? h('div', { 'data-harness': 'unavailable' }, h('span', { class: 'badge warn' }, '! Unavailable'), ' ', h('span', { class: 'sub' }, f && f.error ? f.error : 'the harness feed has not been read yet'))
    : hd.agents.length ? h('div', { class: 'strip' }, hd.agents.map((a) => {
      const name = a.agent.replace(/_on_.*$/, '').split('_').map((x) => x.charAt(0).toUpperCase() + x.slice(1)).join(' ');
      const reg = a.regressed === 'on' ? ['bad', '▲ Regressed'] : a.regressed === 'off' ? ['ok', '✓ Not regressed'] : ['warn', '! Unavailable'];
      return h('div', { class: 'agent', 'data-agent': a.agent }, h('b', null, name),
        h('span', { class: 'badge ' + reg[0] }, reg[1]),
        h('span', null, 'pass rate ' + (isNum(a.window_success_rate) ? fmtPct(a.window_success_rate) + ' (recent window)' : 'unavailable')),
        h('span', { class: 'sub' }, 'overall ' + (isNum(a.success_rate) ? fmtPct(a.success_rate) : 'unavailable')));
    })) : h('div', { class: 'sub' }, 'The tracker reports no agents.');
  return h('div', { class: 'card', 'data-card': 'harness' }, head('Agent harness', h('span', { class: 'sub' }, 'from the performance tracker')), body);
}

/* The training-data drift check (tracegen drift, nightly at 03:30 Central) as one state and its
   reason: current, drift, failed, or the report missing; a check older than a day and a feed the
   producer stopped sending are stale on top of that. */
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
function driftState(d) {
  const r = d.report;
  if (!r) return { state: 'missing', tone: 'bad', badge: '✕ Report missing', reason: (d.path ? d.path + ': ' : '') + d.error };
  if (r.status === 2) return { state: 'failed', tone: 'bad', badge: '✕ Check failed', reason: r.error || 'the check could not capture the interfaces' };
  if (r.status === 1) {
    const counts = [[r.changes.length, 'interface change', 'interface changes'], [r.invalid_handwritten.length, 'invalid hand-written record', 'invalid hand-written records'],
      [r.stale_recorded.length, 'stale recorded trace', 'stale recorded traces']].filter(([n]) => n).map(([n, one, many]) => plural(n, one, many));
    return { state: 'drift', tone: 'warn', badge: '▲ Drift', reason: (counts.join(', ') || 'drift reported with nothing listed') + (r.applied ? '; applied' : '; review, then apply') };
  }
  return { state: 'current', tone: 'ok', badge: '✓ Current', reason: 'training data matches the live interfaces' + (r.duplex_version ? ' (Duplex ' + r.duplex_version + ')' : '') };
}
function driftCard() {
  const d = feedData('drift');
  const card = (...kids) => h('div', { class: 'card', 'data-card': 'drift' }, head('Training data drift', h('span', { class: 'sub' }, 'tracegen drift, nightly')), ...kids);
  if (!d) return card(h('div', { 'data-drift': 'none' }, noData('drift', 'The drift check result arrives with the drift feed.')));
  const st = driftState(d);
  const checked = d.report ? (nowMs() / 1000 - d.report.checked_at_unix) : null;
  const feedOld = feedAge('drift');
  const stale = [checked != null && checked > SOURCES.drift.reading ? 'last check ' + fmtDur(checked) + ' ago, the nightly check has not run since' : null,
    feedOld > SOURCES.drift.late ? 'the drift feed is ' + fmtDur(feedOld) + ' old, its producer has stopped sending' : null].filter(Boolean);
  const items = d.report ? d.report.changes.concat(d.report.invalid_handwritten, d.report.stale_recorded) : [];
  return card(
    h('div', { 'data-drift': st.state },
      h('span', { class: 'badge ' + st.tone }, st.badge), stale.length ? [' ', h('span', { class: 'badge warn', 'data-drift-stale': '' }, '! Stale')] : null,
      ' ', h('span', { 'data-drift-reason': '' }, st.reason)),
    stale.length ? h('div', { class: 'sub', 'data-drift-stale-why': '' }, stale.join('; ')) : null,
    checked != null && !stale.length ? h('div', { class: 'sub' }, 'checked ' + fmtDur(checked) + ' ago') : null,
    items.length ? h('ul', { class: 'sub', 'data-drift-items': '' }, items.slice(0, 5).map((x) => h('li', null, x)),
      items.length > 5 ? h('li', null, plural(items.length - 5, 'more', 'more')) : null) : null);
}

function antigravityQuota() {
  const d = feedData('antigravity');
  if (!d) return null;
  return { at: d.at, sourceFeed: 'antigravity', windows: d.windows.map((w) => ({
    plan: 'antigravity', window: w.window, scope: w.model_group, used_pct: w.used_pct,
    resets_at: w.resets_at, length_s: w.window === 'week' ? 604800 : 18000, read_at: d.at,
  })), errors: d.error ? [{ plan: 'antigravity', error: d.error }] : [] };
}
function nativePlanCards() {
  const q = antigravityQuota();
  return q ? planCards(q) : noData('antigravity', 'Native Antigravity quota has not been read yet.');
}

const planWindowLabel = (window) => window === '5h' ? '5-hour' : window === 'week' ? 'Weekly' : window;

function planCard(q, plan, title, expected = []) {
  const rows = q.windows.filter((w) => w.plan === plan);
  const err = (q.errors || []).find((e) => e.plan === plan);
  const missing = expected.filter((window) => !rows.some((w) => w.window === window));
  const nowT = nowMs();
  return h('div', { class: 'card', 'data-plan': plan },
    head(title),
    plan === 'antigravity' ? h('p', { class: 'sub' }, 'Native quota groups, kept separate. Claude routing is disabled; no API credit fallback.') : null,
    err ? h('div', { class: 'banner error' }, '✕ Could not be read: ' + err.error) : null,
    rows.map((w) => {
      const reset = w.resets_at ? tms(w.resets_at) : null, len = w.length_s * 1000;
      const left = reset == null ? null : reset - nowT;
      const elapsed = left != null && len ? clamp(1 - left / len, 0, 1) : null;
      const weekly = w.window === 'week';
      const pace = weekly && elapsed != null && elapsed > 0.01 ? w.used_pct / 100 / elapsed : null;
      const readAt = tms(w.read_at || q.at);
      const stale = (nowT - readAt) / 1000 > SOURCES[q.sourceFeed || 'quota'].reading || (left != null && left < 0);
      const tone = limitTone(w.used_pct, stale || pace > 1);
      const label = planWindowLabel(w.window);
      return h('div', { class: 'win', 'data-window': plan + '/' + w.window + '/' + w.scope },
        h('div', { class: 'what' }, label, h('small', null, w.scope)),
        h('div', { class: 'meter-cell' }, meterBar(w.used_pct, Object.hasOwn(planNames, plan) ? 'burn-' + plan : tone, label + ' ' + w.scope + ' used', weekly && elapsed != null ? elapsed * 100 : null)),
        h('div', { class: 'when' }, h('div', null, h('b', { class: tone === 'warn' ? 't-warn' : null }, fmtPct(w.used_pct) + ' used')),
          h('div', { 'data-until': left == null || left < 0 ? '' : reset }, left == null ? 'No reset reported' : left < 0 ? 'reset passed' : 'resets in ' + fmtDur(left / 1000)),
          weekly ? (pace == null ? h('div', null, 'pace –') : h('div', { class: pace > 1 ? 'badge bad' : '', 'data-pace': pace.toFixed(2) }, (pace > 1 ? '▲ over pace ' : 'pace ') + pace.toFixed(2))) : null,
          stale ? h('div', { class: 'badge warn', 'data-stale': '' }, 'Stale reading ' + fmtDur((nowT - readAt) / 1000) + ' old') : null));
    }),
    missing.map((window) => h('div', { class: 'sub', 'data-missing-window': plan + '/' + window }, planWindowLabel(window) + ' reading unavailable.')),
    !rows.length && !err && !expected.length ? h('div', { class: 'sub' }, 'No windows reported.') : null);
}

function planCards(q) {
  const plans = [...new Set(q.windows.map((w) => w.plan).concat((q.errors || []).map((e) => e.plan)))];
  return plans.map((plan) => planCard(q, plan, plan === 'antigravity' ? 'Antigravity native subscription' : plan.charAt(0).toUpperCase() + plan.slice(1)));
}

function codexUsageCard() {
  const q = feedData('quota');
  const title = 'Codex subscription';
  return q ? planCard(q, 'codex', title, ['5h', 'week']) : h('div', { class: 'card', 'data-plan': 'codex' },
    head(title), feedNote('quota', 'Codex subscription usage is unavailable'));
}

function plansView(view) {
  const q = feedData('quota');
  put(view, h('div', { class: 'grid-auto cards-2' }, q ? guard('Plan cards', () => planCards(q)) : noData('quota', 'Plans need the quota feed.'), guard('Antigravity plan', nativePlanCards)));
}

/* ---------- routes ---------- */
function allEvents() {
  const map = new Map();
  for (const name of ['routes', 'router']) {
    const d = feedData(name);
    for (const e of d ? d.events : []) map.set(e.id, e);
  }
  const cutoff = nowMs() - WINDOWS[S.win] * 1000;
  return [...map.values()].filter((e) => tms(e.t) >= cutoff).sort((a, b) => tms(b.t) - tms(a.t));
}
function routeNames(events) {
  const hd = feedData('health'), cl = feedData('cloud');
  const names = [];
  const add = (n) => { if (n && !names.includes(n)) names.push(n); };
  if (hd) hd.hosts.forEach((x) => add(x.name));
  if (cl) (cl.enabled || Object.keys(cl.providers)).forEach(add);
  add('claude'); add('codex');
  events.forEach((e) => add(e.route));
  return names;
}
const median = (a) => { if (!a.length) return null; const b = a.slice().sort((x, y) => x - y); const i = Math.floor(b.length / 2); return b.length % 2 ? b[i] : (b[i - 1] + b[i]) / 2; };
function stats(evs) {
  const ok = evs.filter((e) => e.ok === true).length, failed = evs.filter((e) => e.ok === false).length;
  return { n: evs.length, ok, failed, rate: ok + failed ? ok / (ok + failed) * 100 : null, p50: median(evs.map((e) => e.latency_ms).filter(isNum)) };
}

/* A flow's tooltip in plain words: who sent calls where, how they went, and each failure with what
   was asked for, the route and model that failed, why, and whether a later call recovered. The
   router does not link a retry to its failure, so recovery is the same caller's next successful
   call for the same request within two minutes. */
const RECOVER_MS = 120000;
function failText(e, all) {
  const at = tms(e.t);
  const next = all.filter((x) => x !== e && x.ok === true && x.caller === e.caller && (x.requested || '') === (e.requested || '') && tms(x.t) >= at && tms(x.t) - at <= RECOVER_MS)
    .sort((a, b) => tms(a.t) - tms(b.t))[0];
  const why = failReason(e) + (isNum(e.status) ? ' (HTTP ' + e.status + ')' : '');
  return localStamp(at) + ': a ' + e.caller + ' call asking for ' + (e.requested || 'no named model') + ' went to the ' + e.route + ' route' +
    (e.model ? ', model ' + e.model : '') + ', and failed: ' + why + '. ' +
    (next ? 'Recovered: the next ' + e.caller + ' call for it succeeded on the ' + next.route + ' route ' + fmtDur((tms(next.t) - at) / 1000) + ' later.'
      : 'Not recovered: no ' + e.caller + ' call for it succeeded in the next 2 minutes.');
}
const STATUS_REASON = { 401: 'the provider refused the key', 403: 'the provider refused the key', 404: 'model not found', 408: 'timed out', 429: 'rate limited', 504: 'timed out' };
/* Why a call failed, in words: the router's own error, else the usual meaning of its status. */
function failReason(e) {
  if (e.error) return e.error;
  if (STATUS_REASON[e.status]) return STATUS_REASON[e.status];
  if (isNum(e.status) && e.status >= 500) return 'the provider had a server error';
  return isNum(e.status) ? 'refused' : 'no answer';
}
function flowTip(c, n, list, all) {
  const st = stats(list);
  const failed = list.filter((e) => e.ok === false).sort((a, b) => tms(b.t) - tms(a.t));
  const rows = [{ label: 'Calls', value: String(st.n) }, { label: 'Succeeded', value: String(st.ok) }, { label: 'Failed', value: String(st.failed) }, { label: 'Median time', value: fmtMs(st.p50) }];
  const untold = st.n - st.ok - st.failed;
  if (untold) rows.splice(3, 0, { label: 'Result not reported', value: String(untold) });
  if (untold === st.n) rows.push({ text: 'The feed does not say whether these calls succeeded or failed.' });
  failed.slice(0, 3).forEach((e) => rows.push({ text: failText(e, all) }));
  if (failed.length > 3) rows.push({ text: (failed.length - 3) + ' more failures are in Newest calls below.' });
  return [c[0].toUpperCase() + c.slice(1) + ' calls sent to the ' + n + ' route', rows];
}

function flowChart(events, width) {
  const names = routeNames(events);
  const callers = CALLERS.concat([...new Set(events.map((e) => e.caller))].filter((c) => !CALLERS.includes(c)));
  const cell = new Map();
  for (const e of events) { const k = e.caller + '\u0000' + e.route; if (!cell.has(k)) cell.set(k, []); cell.get(k).push(e); }
  const lTot = callers.map((c) => events.filter((e) => e.caller === c).length);
  const rTot = names.map((n) => events.filter((e) => e.route === n).length);
  const k = Math.min(6, 150 / Math.max(1, events.length)), LINE = 13, GAP = 14, PAD = 8, NODE = 10, TEXT = 6;
  const W = Math.max(300, width);
  const calls = (n) => fmtN(n) + (n === 1 ? ' call' : ' calls');
  const fails = names.map((n) => events.filter((e) => e.route === n && e.ok === false).length);
  // Each side is as wide as its widest label, up to a share of the chart; a label past that wraps.
  const column = (labels, share) => {
    const width = Math.min(W * share, Math.ceil(Math.max(...labels.flat().map(textWidth))) + 1);
    return { width, labels: labels.map(([name, sub]) => [...wrapText(name, width).map((text) => ({ text, ink: true })), ...wrapText(sub, width).map((text) => ({ text }))]) };
  };
  const left = column(callers.map((c, i) => [c, calls(lTot[i])]), 0.28);
  const right = column(names.map((n, j) => [n, calls(rTot[j]) + (fails[j] ? ', ' + fails[j] + ' failed' : '')]), 0.36);
  const layout = (tot, { labels }) => { let y = PAD; return tot.map((t, i) => { const hh = Math.max(labels[i].length * LINE, t * k); const r = { y, h: hh }; y += hh + GAP; return r; }); };
  const L = layout(lTot, left), R = layout(rTot, right);
  const H = Math.max(L[L.length - 1].y + L[L.length - 1].h, R[R.length - 1].y + R[R.length - 1].h) + PAD;
  const xl = left.width + TEXT + NODE, xr = W - right.width - TEXT - 2 * NODE;
  const svg = s('svg', { class: 'chart', viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': 'Calls from callers to routes, ' + events.length + ' in the window' });
  const label = (lines, node, x, anchor) => lines.map((l, i) => s('text', { class: l.ink ? 'ink' : null, x, y: node.y + node.h / 2 + (i - lines.length / 2) * LINE + 11, 'text-anchor': anchor }, l.text));
  callers.forEach((c, i) => svg.append(s('rect', { x: xl - NODE, y: L[i].y, width: NODE, height: L[i].h, rx: 2, fill: 'var(--dim)' }), ...label(left.labels[i], L[i], xl - NODE - TEXT, 'end')));
  names.forEach((n, j) => svg.append(s('rect', { x: xr + NODE, y: R[j].y, width: NODE, height: R[j].h, rx: 2, fill: routeColor(n) }), ...label(right.labels[j], R[j], xr + 2 * NODE + TEXT, 'start')));
  const lUsed = callers.map(() => 0), rUsed = names.map(() => 0);
  const flows = s('g', null), pills = s('g', null);
  callers.forEach((c, i) => names.forEach((n, j) => {
    const list = cell.get(c + '\u0000' + n);
    if (!list) return;
    const w = Math.max(2, list.length * k);
    const y1 = L[i].y + lUsed[i] + w / 2, y2 = R[j].y + rUsed[j] + w / 2;
    lUsed[i] += w; rUsed[j] += w;
    const xe = xr + NODE, xm = (xl + xe) / 2, st = stats(list);
    const path = s('path', { d: 'M' + xl + ',' + y1 + 'C' + xm + ',' + y1 + ' ' + xm + ',' + y2 + ' ' + xe + ',' + y2, fill: 'none', stroke: routeColor(n), 'stroke-width': w, opacity: 0.5, 'data-flow': c + '>' + n, tabindex: 0 });
    bindTip(path, () => flowTip(c, n, list, events));
    flows.append(path);
    if (st.failed) {
      const py = (y1 + y2) / 2;
      pills.append(bindTip(s('g', { 'data-fail': c + '>' + n, tabindex: 0, 'aria-label': st.failed + ' failed ' + c + ' calls to ' + n }, s('rect', { x: xm - 20, y: py - 9, width: 40, height: 18, rx: 9, fill: 'var(--bad)' }), s('text', { x: xm, y: py + 4, 'text-anchor': 'middle', style: 'fill:var(--on-accent);font-weight:600' }, '✕ ' + st.failed)), () => flowTip(c, n, list, events)));
    }
  }));
  svg.insertBefore(flows, svg.firstChild);
  svg.append(pills);
  return svg;
}

function eventsTable(events) {
  const more = expander('events', () => card.replaceWith(eventsTable(events)));
  const rows = more.rows(events);
  const card = h('div', { class: 'card', 'data-card': 'events' },
    head('Newest calls', h('span', { class: 'sub' }, rows.length + ' of ' + events.length + ' in the window'), more.btn),
    rows.length ? h('div', { class: 'tw' }, h('table', { 'data-table': 'events' },
      h('thead', null, h('tr', null, ['Time', 'Caller', 'Requested', 'Route', 'Model', 'Result'].map((c) => h('th', null, c)), h('th', { class: 'n' }, 'Latency'), h('th', null, 'Detail'))),
      h('tbody', null, rows.map((e) => {
        const si = e.ok === true ? { cls: 'ok', icon: '✓', t: 'ok' } : e.ok === false ? { cls: 'bad', icon: '✕', t: 'failed' } : { cls: 'unk', icon: '?', t: 'unknown' };
        return h('tr', null, h('td', null, localStamp(tms(e.t))), h('td', null, e.caller), h('td', { class: 'free' }, e.requested || ''), h('td', null, e.route), h('td', { class: 'free' }, e.model || ''),
          h('td', null, h('span', { class: 'badge ' + si.cls }, si.icon + ' ' + si.t + (e.status ? ' ' + e.status : ''))),
          h('td', { class: 'n' }, fmtMs(e.latency_ms)), h('td', { class: 'free' }, e.error || (isNum(e.tool_calls) ? e.tool_calls + ' tool calls' : '')));
      })))) : h('div', { class: 'sub' }, 'No calls in this window.'));
  return card;
}

function routesView(view) {
  const noRoutes = !feedData('routes'), noRouter = !feedData('router');
  put(view, winSelect());
  if (noRoutes && noRouter) {
    put(view, noData('routes', 'Routes need the pushed routes feed or the router.'), noData('router', ''));
    return;
  }
  const events = allEvents();
  const w = (view.clientWidth || 960) - CARD_PAD;
  put(view, noRoutes ? feedNote('routes', 'the delegate and Codex calls are missing') : null, noRouter ? feedNote('router', 'the voice and background calls are missing') : null,
    guard('Callers to routes', () => h('div', { class: 'card', 'data-card': 'flows' }, head('Callers to routes', h('span', { class: 'sub' }, 'width is calls; red is failed calls')),
      events.length ? flowChart(events, w) : h('div', { class: 'sub' }, 'No calls in this window.'),
      events.length ? h('div', { class: 'legend inline' }, routeNames(events).filter((n) => events.some((e) => e.route === n)).map((n) => legendItem(routeColor(n), n))) : null)),
    guard('Newest calls', () => eventsTable(events)));
}

/* ---------- providers ---------- */
function strip30(evs) {
  const last = evs.slice(0, 30).reverse();
  const ok = last.filter((e) => e.ok === true).length, failed = last.filter((e) => e.ok === false).length;
  return h('div', { class: 'seg call-strip', role: 'img', 'aria-label': 'Last ' + last.length + ' calls: ' + ok + ' ok, ' + failed + ' failed' },
    Array.from({ length: 30 - last.length }, () => segment(0, 'ok', { 'data-call': 'none' })),
    last.map((e) => e.ok === true ? segment(100, 'ok', { 'data-call': 'ok' }) : e.ok === false ? segment(100, 'bad', { 'data-call': 'failed' })
      : segment(null, 'unk', { 'data-call': 'unknown' })));
}
function usageToday(p, host) {
  if (host) {
    const fl = (isNum(host.voice) ? host.voice : 0) + (isNum(host.background) ? host.background : 0);
    const ctx = isNum(host.slots_committed) && isNum(host.capacity) ? fmtN(host.slots_committed) + ' of ' + fmtN(host.capacity) + ' context tokens committed' : null;
    return h('span', null, fl + ' in flight' + (fl ? ' (' + (host.voice || 0) + ' voice, ' + (host.background || 0) + ' background)' : '') + (ctx ? ', ' + ctx : ''));
  }
  if (!p) return h('span', { class: 'sub' }, 'no limits read');
  const req = p.requests_today, lim = p.request_limit;
  const tpd = (p.quotas || []).map((q) => q.limits && q.limits.tpd).find(isNum);
  const cap = isNum(lim) ? lim : tpd || null;
  const used = isNum(lim) ? req : p.tokens_today;
  const pct = cap && isNum(used) ? used / cap * 100 : null;
  const backingOff = isNum(p.backoff_until) && p.backoff_until > nowMs() / 1000;
  return h('div', { class: 'daily-usage' },
    h('div', null, fmtN(req) + (isNum(lim) ? ' of ' + fmtN(lim) + ' requests' : lim === 'per model' ? ' requests (limit per model)' : ' requests') + (isNum(p.tokens_today) ? ', ' + fmtN(p.tokens_today) + (tpd ? ' of ' + fmtN(tpd) : '') + ' tokens' : '')),
    cap ? meterBar(pct, p.credential_refused ? 'bad' : limitTone(pct, backingOff), 'Daily ' + (isNum(lim) ? 'request' : 'token') + ' limit used') : null);
}

function providersView(view) {
  const hd = feedData('health'), cl = feedData('cloud'), noRouter = !feedData('router');
  put(view, winSelect());
  if (!hd && !cl && noRouter) { put(view, noData('router', 'Providers need the router feed, its cloud state and its health.'), noData('cloud', ''), noData('health', '')); return; }
  put(view, noRouter ? feedNote('router', 'request counts and the call strips are missing') : null, !cl ? feedNote('cloud', 'daily limits and backoff are missing') : null, !hd ? feedNote('health', 'host state is missing') : null);
  put(view, guard('Providers table', () => {
  const rows = new Map((hd ? hd.hosts : []).map((host) => [host.name, { name: host.name, kind: 'local', host, events: [] }]));
  const legacyRoutes = new Map();
  for (const name of cl ? (cl.enabled || Object.keys(cl.providers)) : []) {
    const route = 'cloud:' + name;
    if (!rows.has(name)) legacyRoutes.set(name, route);
    rows.set(route, { name, kind: 'cloud', prov: own(cl.providers, name), events: [] });
  }
  for (const e of allEvents()) {
    if (e.caller !== 'voice' && e.caller !== 'background') continue;
    const route = legacyRoutes.get(e.route) ?? e.route;
    if (!rows.has(route)) {
      if (route === 'claude' || route === 'codex') continue;
      rows.set(route, { name: route, kind: 'other', events: [] });
    }
    rows.get(route).events.push(e);
  }
  const nowS = nowMs() / 1000;
  const stateOf = (r) => {
    if (r.host) return r.host.ceded ? ['warn', '! ceded to ' + r.host.ceded] : r.host.ready === true ? ['ok', '✓ ready'] : r.host.ready === false || r.host.gate_up === false || r.host.swap_up === false ? ['bad', '✕ down'] : ['unk', 'unknown'];
    const p = r.prov;
    if (!p) return ['unk', 'not reported'];
    if (p.credential_refused) return ['bad', 'Credential refused'];
    const modelCounts = isNum(p.model_count) && isNum(p.routable_models) && isNum(p.blocked_models);
    const blocked = modelCounts && p.blocked_models ? p.blocked_models + ' quota-blocked' : null;
    if (isNum(p.backoff_until) && p.backoff_until > nowS) {
      return ['warn', modelCounts ? 'Provider in backoff' : 'Backoff reported',
        [p.backoff_reason, blocked].filter(Boolean).join(' · ')];
    }
    if (!modelCounts) return ['ok', 'Ready'];
    if (!p.model_count) return ['unk', 'No models listed'];
    const count = p.routable_models ? p.routable_models + ' of ' + p.model_count + ' models ready' : 'No models ready';
    return [blocked ? 'warn' : p.routable_models ? 'ok' : 'unk', count, blocked];
  };
  return h('div', { class: 'card', 'data-card': 'providers' },
    head('Providers', h('span', { class: 'sub' }, hd ? 'voice host ' + (hd.voice_host || 'none') + (hd.voice_live ? ' (live)' : ' (not live)') + (isNum(hd.waiting) ? ', ' + hd.waiting + ' waiting' : '') : 'voice host unknown')),
    rows.size ? h('div', { class: 'tw', tabindex: 0, role: 'region', 'aria-label': 'Provider activity' }, h('table', { 'data-table': 'providers', 'aria-label': 'Provider and model host activity' },
      h('thead', null, h('tr', null, ['Route', 'Kind', 'State'].map((c) => h('th', { scope: 'col' }, c)), ['Requests', 'Success', 'p50'].map((c) => h('th', { class: 'n', scope: 'col' }, c)), h('th', { scope: 'col' }, 'Last 30 calls'), h('th', { scope: 'col' }, 'Today'))),
      h('tbody', null, Array.from(rows, ([route, r]) => {
        const st = stats(r.events), [tone, state, detail] = stateOf(r);
        return h('tr', { 'data-route': route }, h('td', null, legendItem(routeColor(route), r.name)), h('td', null, r.kind),
          h('td', null, h('span', { class: 'badge ' + tone }, state), detail && h('div', { class: 'sub' }, detail)),
          h('td', { class: 'n' }, fmtN(st.n)), h('td', { class: 'n' }, fmtPct(st.rate)), h('td', { class: 'n' }, fmtMs(st.p50)),
          h('td', null, strip30(r.events)), h('td', { class: 'free' }, usageToday(r.prov, r.host)));
      })))) : h('div', { class: 'sub' }, 'No providers reported.'));
  }));
  if (cl) put(view, guard('Models in backoff', () => {
    const nowS = nowMs() / 1000;
    const back = [];
    for (const [name, m] of Object.entries(cl.models || {})) if (isNum(m.backoff_until) && m.backoff_until > nowS) back.push({ name, until: m.backoff_until, why: m.backoff_why || m.reason || '' });
    for (const [name, p] of Object.entries(cl.providers || {})) if (isNum(p.backoff_until) && p.backoff_until > nowS) back.push({
      name: name + (isNum(p.model_count) ? ' (whole provider)' : ' (scope unknown)'), until: p.backoff_until, why: p.backoff_reason || '',
    });
    return h('div', { class: 'card', 'data-card': 'backoff' }, head('Models in backoff'),
      back.length ? h('div', { class: 'tw' }, h('table', { 'data-table': 'backoff' }, h('thead', null, h('tr', null, h('th', null, 'Model'), h('th', null, 'Reason'), h('th', { class: 'n' }, 'Time left'))),
        h('tbody', null, back.sort((a, b) => a.until - b.until).map((b) => h('tr', null, h('td', { class: 'free' }, b.name), h('td', { class: 'free' }, b.why), h('td', { class: 'n', 'data-until': b.until * 1000 }, fmtDur(b.until - nowS))))))) :
        h('div', { class: 'sub' }, 'No model is in backoff.'));
  }));
}

/* ---------- model proxy: quota and usage ---------- */
const STATE_BADGE = { ok: ['ok', '✓ ready'], warn: ['warn', '! over pace'], bad: ['bad', '✕ at limit'], unk: ['unk', '? unknown'], off: ['unk', 'disabled'] };
const proxyCreds = () => { const d = feedData('proxy'); return d ? d.credentials : []; };
/* Emails are masked until the toggle shows them: m•••@e•••.com. */
function mask(v) {
  if (typeof v !== 'string' || S.showEmails) return v;
  const at = v.lastIndexOf('@');
  if (at < 0) return v;
  const user = v.slice(0, at), dom = v.slice(at + 1), dot = dom.indexOf('.');
  return user.charAt(0) + '•••@' + dom.charAt(0) + '•••' + (dot >= 0 ? dom.slice(dot) : '');
}
const credName = (c) => mask(c.email || c.label || c.id);
const paceWins = (c) => (c.pace && Array.isArray(c.pace.windows) ? c.pace.windows : []);
const knownWins = (c) => paceWins(c).filter((w) => isNum(w.used_percent));
const paced = (c) => c.kind !== 'api_key' && !(c.pace && c.pace.state === 'not_paced');
const coolingDown = (c) => c.cooldowns?.length || c.next_retry_after || c.retry_at;
const credentialFailure = (c) => c.status === 'error' || c.unavailable;
const windowLimited = (w) => isNum(w.used_percent) && (w.used_percent >= 100 || w.verdict === 'limited');
function winTone(w, c) {
  if (c.disabled) return 'unk';
  if (coolingDown(c) || c.requires_sign_in) return 'warn';
  if (credentialFailure(c)) return 'bad';
  const age = c.pace?.age_seconds;
  const attention = c.pace?.demoted || (isNum(age) && age + (feedAge('proxy') || 0) > SOURCES.proxy.reading)
    || windowLimited(w) || w.verdict === 'over_pace' || w.verdict === 'hold';
  return limitTone(w.used_percent, attention);
}
/* A credential's state; an unread one is unknown, never counted as headroom. */
function credState(c) {
  const st = c.pace && c.pace.state;
  if (c.disabled) return 'off';
  if (st === 'limited' || paceWins(c).some(windowLimited)) return 'bad';
  if (st === 'over_pace' || st === 'hold') return 'warn';
  if (!paced(c)) return 'ok';
  return !c.pace || st === 'unknown' || !knownWins(c).length ? 'unk' : 'ok';
}
/* The binding window: the one nearest its limit. */
const binding = (c) => knownWins(c).slice().sort((a, b) => b.used_percent - a.used_percent)[0] || null;
const pacePoint = (w) => isNum(w?.elapsed_fraction) ? w.elapsed_fraction * 100 : null;
function resetText(iso) {
  const t = iso ? tms(iso) : NaN;
  if (!isNum(t)) return 'No reset pending';
  const left = (t - nowMs()) / 1000;
  return (left > 0 ? 'resets in ' + fmtDur(left) : 'reset passed') + ' · ' + localStamp(t);
}
/* Where new traffic of a provider goes now: a subscription not demoted, else an available API key. */
function routeSource(creds) {
  if (creds.some((c) => c.kind === 'subscription' && !c.disabled && !(c.pace && c.pace.demoted))) return ['ok', 'source: subscription'];
  if (creds.some((c) => c.kind === 'api_key' && !c.disabled && !c.unavailable)) return ['violet', 'source: API credits'];
  return ['ok', 'source: subscription'];
}
const providers = (creds) => [...new Set(creds.map((c) => c.provider || 'unknown'))];
const ofProvider = (creds, p) => creds.filter((c) => (c.provider || 'unknown') === p);
function proxyTotals(win) { const f = feedOf('proxy_usage'); return f && f.totals ? f.totals[win] : null; }
const byKey = (rows, key) => (rows || []).find((r) => r.key === key) || null;
const fmtRate = (x) => isNum(x) ? Math.round(x * 100) + '%' : '–';

/* Off or no key: what the proxy pages say before anything else. A stopped or failing proxy is said
   once, in the header notice, and the pages show the last reading. Returns [stop, block]. */
function proxyGate() {
  const cp = S.cliproxy || {};
  if (!cp.configured) return [true, h('div', { class: 'empty block', 'data-proxy': 'off' }, h('b', null, 'The model proxy pages are off. '), 'Set cliproxy_url and cliproxy_management_key in the add-on options to read the proxy.')];
  if (!cp.key_set) return [true, h('div', { class: 'empty block', 'data-proxy': 'nokey' }, h('b', null, 'The model proxy is not called. '), 'The notice above says why.')];
  return [false, null];
}

function providerCard(p, creds) {
  const pool = creds.filter(paced);
  if (!pool.length) {
    const src = routeSource(creds);
    return h('div', { class: 'card stat', 'data-summary': p }, head(p, h('span', { class: 'r' }, creds.length + (creds.length === 1 ? ' credential' : ' credentials'))),
      h('div', { class: 'l' }, 'API key, not paced'), h('div', { class: 'row' }, h('span', { class: 'pill ' + src[0] }, src[1])));
  }
  const binds = pool.map(binding), known = binds.filter(Boolean);
  const used = known.reduce((a, w) => a + clamp(w.used_percent, 0, 100), 0);
  const timed = known.filter((w) => isNum(w.elapsed_fraction) && w.elapsed_fraction > 0);
  const pace = timed.length ? (timed.reduce((a, w) => a + w.used_percent, 0) / timed.length / 100) / (timed.reduce((a, w) => a + w.elapsed_fraction, 0) / timed.length) : null;
  const next = known.map((w) => tms(w.resets_at)).filter((t) => isNum(t) && t > nowMs()).sort((a, b) => a - b)[0];
  const usable = creds.filter((c) => !c.disabled && !c.unavailable && credState(c) !== 'bad').length;
  const src = routeSource(creds);
  return h('div', { class: 'card stat', 'data-summary': p },
    head(p, h('span', { class: 'r' }, creds.length + (creds.length === 1 ? ' credential' : ' credentials'))),
    h('div', { class: 'l' }, 'Binding limit, pooled'),
    h('div', { class: 'v-row' },
      h('div', { class: 'v', 'data-pooled': known.length ? Math.round(used) : '' }, known.length ? Math.round(used) + '%' : 'unknown', h('small', null, 'of ' + pool.length * 100 + '%')),
      pace == null ? h('span', { class: 'sub' }, 'pace –') : h('span', { class: pace > 1 ? 'badge warn' : 'badge ok', 'data-pace': pace.toFixed(2) }, 'pace ' + pace.toFixed(2))),
    h('div', { class: 'seg', role: 'img', 'aria-label': 'One segment per credential' }, pool.map((c, i) => {
      const w = binds[i];
      return segment(w?.used_percent, w && winTone(w, c), { title: credName(c) }, pacePoint(w));
    })),
    h('div', { class: 'row' }, h('span', { class: 'pill ' + src[0], 'data-source': src[1].slice(8) }, src[1])),
    h('div', { class: 'meta' }, next ? h('span', null, 'next reset ', h('b', null, resetText(new Date(next).toISOString()).replace(/^resets /, ''))) : 'No reset pending', h('br'), usable + ' of ' + creds.length + ' usable'));
}

/* The API budget from the meter feed, beside the subscriptions; nothing when the meter is absent. */
function apiCreditsCard() {
  const m = feedData('meter');
  if (!m || !m.cycle || !isNum(m.cycle.budget_usd) || m.cycle.budget_usd <= 0) return null;
  const c = m.cycle, pct = clamp((c.spent_usd + c.reserved_usd) / c.budget_usd * 100, 0, 100);
  return h('div', { class: 'card stat', 'data-summary': 'api-credits' }, head('API credits', h('span', { class: 'r' }, 'from the meter feed')),
    h('div', { class: 'l' }, 'Cycle budget'),
    h('div', { class: 'v' }, fmtUsd(c.budget_usd - c.spent_usd - c.reserved_usd), h('small', null, 'left of ' + fmtUsd(c.budget_usd))),
    meterBar(pct, limitTone(pct), 'Cycle budget booked or reserved'),
    h('div', { class: 'meta' }, 'booked ' + fmtUsd(c.spent_usd) + ', reserved ' + fmtUsd(c.reserved_usd), h('br'), resetText(c.end).replace(/^resets/, 'cycle ends')),
    cycleChargeBreakdown(c.charge_basis));
}

function winCell(w, c) {
  const known = isNum(w.used_percent);
  return h('div', { class: 'pwin', 'data-pwin': w.id || w.label || '' },
    h('div', { class: 'bar-head' }, h('span', null, w.label || w.id || 'window'), h('b', null, known ? fmtPct(w.used_percent) : 'unknown')),
    meterBar(w.used_percent, winTone(w, c), (w.label || w.id || 'Window') + ' usage', pacePoint(w)),
    h('div', { class: 'bar-foot' }, resetText(w.resets_at), isNum(w.pace) ? h('span', { class: w.pace > 1 ? 't-warn' : '' }, ' · pace ' + w.pace.toFixed(2)) : null));
}

/* The proxy's model routing for a credential (Copilot only): each model it routes, and each one it
   leaves out with the reason, behind toggles that survive the next refresh. Until the proxy sends
   its catalog state, routing nothing and excluding nothing means it has not read the catalog. */
function modelsCell(c) {
  const m = c.models;
  if (!m) return null;
  const routed = Array.isArray(m.routed) ? m.routed : [];
  const out = m.excluded || [];
  const unread = m.catalog == null && !routed.length && !out.length;
  const list = (key, summary, items) => {
    const id = c.id + ' ' + key;
    return h('details', { 'data-list': key, open: S.openModels.has(id), ontoggle: (e) => { if (e.target.open) S.openModels.add(id); else S.openModels.delete(id); } },
      h('summary', null, summary), items);
  };
  return h('div', { class: 'models', 'data-models': c.id },
    unread ? h('div', { class: 'dim', 'data-catalog': 'unread' }, 'models: catalog not read') :
      h('div', null, 'models routed ', h('b', { 'data-routed': '' }, String(routed.length)), ', excluded ', h('b', { class: out.length ? 't-warn' : '', 'data-excluded': '' }, String(out.length)),
        m.catalog == null ? null : h('span', { class: 'sub', 'data-catalog': m.catalog }, ' · catalog ' + m.catalog)),
    routed.length ? list('routed', 'Routed models',
      h('ul', { 'data-routed-list': '' }, routed.map((id) => h('li', { 'data-model': id }, h('code', null, id))))) : null,
    out.length ? list('excluded', 'Excluded models and why',
      h('ul', { 'data-excluded-list': '' }, out.map((x) => h('li', { 'data-model': x.id },
        h('code', null, x.id), ' ', x.reason || 'no reason given',
        h('span', { class: 'sub' }, x.since ? ' · since ' + localStamp(tms(x.since)) : ''))))) : null);
}

/* GitHub's Copilot quota, read by the proxy: one cell per snapshot. A snapshot or number the answer
   lacks is unreadable, a zero entitlement is none on this plan, and a failed read shows its reason. */
const COPILOT_SNAPSHOTS = [['chat', 'Chat'], ['completions', 'Completions'], ['premium_interactions', 'Premium requests']];
function copilotCells(q) {
  const reset = q.reset_at ? resetText(q.reset_at) : 'reset date unreadable';
  if (q.error) return [h('div', { class: 'pwin', 'data-copilot': 'error' }, h('div', { class: 'bar-head' }, h('span', null, 'Copilot quota'), h('b', { class: 't-bad' }, 'read failed')),
    h('div', { class: 'bar-foot' }, q.error))];
  return COPILOT_SNAPSHOTS.map(([key, label]) => {
    const snap = q.snapshots && q.snapshots[key];
    let reading, pct = null, foot = reset;
    if (!snap || (snap.unlimited !== true && !(isNum(snap.entitlement) && isNum(snap.remaining)))) { reading = 'unreadable'; foot = 'GitHub did not say'; }
    else if (snap.unlimited) { reading = 'unlimited'; foot = null; }
    else if (snap.entitlement === 0) { reading = 'none on this plan'; foot = null; }
    else {
      const used = snap.entitlement - snap.remaining;
      pct = used / snap.entitlement * 100;
      reading = fmtN(used) + ' of ' + fmtN(snap.entitlement);
    }
    return h('div', { class: 'pwin', 'data-copilot': key, 'data-reading': pct == null ? reading : 'used' },
      h('div', { class: 'bar-head' }, h('span', null, label), h('b', { class: reading === 'unreadable' ? 't-unk' : '' }, reading)),
      pct == null && reading !== 'unreadable' ? null : meterBar(pct, pct == null ? 'unk' : limitTone(pct), label + ' used'),
      foot ? h('div', { class: 'bar-foot' }, foot) : null);
  });
}

function credRow(c, day) {
  const st = credState(c), badge = STATE_BADGE[st], p = c.pace;
  // The proxy's age of the reading when the console read it, plus the time since.
  const age = p && isNum(p.age_seconds) ? p.age_seconds + (feedAge('proxy') || 0) : null;
  const use = byKey(day && day.by_credential, c.auth_index);
  const aff = c.affinity;
  const note = S.notes.get(c.id);
  const btn = h('button', { type: 'button', class: 'ghost', 'data-refresh': c.id, disabled: note === READING || !ingressAccess?.writable }, 'Refresh');
  btn.addEventListener('click', () => refreshCred(c.id));
  const wins = paceWins(c);
  return h('div', { class: 'cred ' + st, 'data-cred': c.id, 'data-state': st },
    h('div', { class: 'who' }, h('b', { 'data-name': '' }, credName(c)),
      h('div', { class: 'plan' }, c.plan ? h('span', { class: 'badge' }, c.plan) : null, c.kind === 'api_key' ? h('span', { class: 'badge violet' }, 'API key') : null,
        h('span', { class: 'badge ' + badge[0] }, badge[1]), c.requires_sign_in ? h('span', { class: 'badge bad' }, 'sign-in needed') : null),
      h('div', { class: 'age', 'data-age-of': c.id }, age == null ? 'never read' : 'read ' + fmtDur(age) + ' ago' + (p.source && p.source !== 'none' ? ' from a ' + p.source : '')),
      c.status_message ? h('div', { class: 'age' }, c.status_message) : null),
    wins.length ? wins.map((w) => winCell(w, c)) : c.copilot_quota ? copilotCells(c.copilot_quota) : paced(c) ? winCell({ label: 'Usage' }, c) : h('div', { class: 'sub' }, 'Not paced: an API key has no plan windows.'),
    h('div', { class: 'aff' },
      h('span', null, 'pinned sessions ', h('b', { 'data-sessions': '' }, aff && isNum(aff.sessions) ? String(aff.sessions) : '–')),
      h('span', null, 'sockets ', h('b', null, aff && isNum(aff.sockets) ? String(aff.sockets) : '–')),
      h('span', null, 'cache read ', h('b', { 'data-cache-read': '' }, use ? fmtN(use.cache_read) : '–'), ', write ', h('b', null, use ? fmtN(use.cache_write) : '–')),
      h('span', null, 'hit rate ', h('b', null, use ? fmtRate(use.hit_rate) : '–'), h('span', { class: 'sub' }, ' (24 h)'))),
    (c.cooldowns || []).length ? h('div', { class: 'cool', 'data-cooldowns': '' }, c.cooldowns.map((k) => h('div', null,
      h('span', { class: 'badge warn' }, '! cooling down'), ' ', k.model_key || 'whole credential', k.reason ? ', ' + k.reason : '', isNum(k.http_status) ? ' (HTTP ' + k.http_status + ')' : '',
      h('div', { class: 'bar-foot' }, k.retry_at ? 'until ' + localStamp(tms(k.retry_at)) + ' (' + resetText(k.retry_at).split(' · ')[0].replace('resets ', '') + ')' : 'until unknown')))) : null,
    modelsCell(c),
    h('div', { class: 'act' }, btn, note ? h('div', { class: 'sub', 'data-note': '' }, note) : null));
}

/* The console asks the proxy to read one credential's usage now; the key stays on the add-on. */
const READING = 'reading now';
async function refreshCred(id) {
  S.notes.set(id, READING);
  render();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 25000);
  try {
    const r = await fetch('api/proxy/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }), cache: 'no-store', signal: abort.signal });
    let said = null;
    try { said = JSON.parse(await r.text()); } catch (e) { /* the reason is the status then */ }
    S.notes.set(id, r.ok ? 'read at ' + localStamp(nowMs()) : 'refresh failed: ' + (said && said.error ? said.error : 'HTTP ' + r.status));
  } catch (e) {
    S.notes.set(id, 'refresh failed: ' + String((e && e.message) || e));
  } finally {
    clearTimeout(timer);
    S.raw = '';
    render();
    load();
  }
}

function quotaView(view) {
  const [stop, banner] = proxyGate();
  const d = stop ? null : feedData('proxy');
  // Without a provider list the meter belongs beside the other independent reading.
  const credits = guard('API credits', apiCreditsCard);
  put(view, h('div', { class: 'grid-auto cards-2' }, guard('Antigravity quota', nativePlanCards), !d && credits), banner);
  if (!d) {
    if (!stop) put(view, noData('proxy', 'Waiting for the first proxy credential reading.'));
    return;
  }
  if (!ingressAccess) readIngressAccess();
  else if (!ingressAccess.writable) put(view, message(ingressAccess.reason || READ_ONLY));
  const creds = d.credentials, provs = providers(creds);
  if (S.proxyTab !== 'all' && !provs.includes(S.proxyTab)) S.proxyTab = 'all';
  const shown = S.proxyTab === 'all' ? provs : [S.proxyTab];
  const loaded = creds.filter((c) => !c.disabled && !c.unavailable).length;
  const over = creds.filter((c) => credState(c) === 'warn').length;
  const day = proxyTotals('day');
  put(view, h('div', { class: 'card', 'data-card': 'proxy-head' },
    h('div', { class: 'qhead' },
      h('span', { class: 'pill ' + (loaded === creds.length ? 'ok' : 'warn'), 'data-loaded': loaded + '/' + creds.length }, creds.length + (creds.length === 1 ? ' credential, ' : ' credentials, ') + loaded + ' loaded'),
      over ? h('span', { class: 'pill warn' }, over + ' over pace') : null,
      h('span', { class: 'sub' }, 'read ' + fmtDur(feedAge('proxy')) + ' ago'),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'ghost', 'data-emails': '', 'aria-pressed': S.showEmails, onclick: () => { S.showEmails = !S.showEmails; render(); } }, S.showEmails ? 'Hide emails' : 'Show emails'),
      h('button', { type: 'button', class: 'ghost', 'data-reload': '', onclick: () => { S.raw = ''; load(); } }, 'Reload')),
    h('div', { class: 'chips', role: 'tablist', 'aria-label': 'Providers' },
      [['all', 'All', creds.length]].concat(provs.map((p) => [p, p, ofProvider(creds, p).length])).map(([k, label, n]) =>
        h('button', { type: 'button', role: 'tab', 'data-ptab': k, 'aria-selected': S.proxyTab === k, onclick: () => { S.proxyTab = k; render(); } }, label, h('span', { class: 'n' }, String(n)))))));
  put(view, guard('Provider summaries', () => h('div', { class: 'grid-auto' }, shown.map((p) => providerCard(p, ofProvider(creds, p))), S.proxyTab === 'all' ? credits : null)));
  put(view, h('div', { class: 'legend inline' },
    h('span', null, h('i', { class: 'key f-ok' }), 'used, on pace'), h('span', null, h('i', { class: 'key f-warn' }), 'needs attention'),
    h('span', null, h('i', { class: 'key f-bad' }), 'credential failure'), h('span', null, h('i', { class: 'key f-unk' }), 'reading unknown'),
    h('span', null, h('i', { class: 'tk' }), 'pace point: where usage should be by now')));
  shown.forEach((p) => put(view, guard('Credentials of ' + p, () => {
    const list = ofProvider(creds, p), closed = S.closed.has(p);
    return h('section', { class: 'group', 'data-group': p },
      h('button', { type: 'button', class: 'ghead', 'aria-expanded': !closed, onclick: () => { if (closed) S.closed.delete(p); else S.closed.add(p); render(); } },
        h('span', { class: 'chev' }, closed ? '▸' : '▾'), p, h('span', { class: 'sub' }, String(list.length))),
      closed ? null : h('div', { class: 'rows' }, list.map((c) => guard('Credential', () => credRow(c, day)))));
  })));
}

function usageTable(title, key, rows, name) {
  return h('div', { class: 'card', 'data-card': 'pu-' + key }, head(title),
    rows.length ? h('div', { class: 'tw' }, h('table', { 'data-table': 'pu-' + key },
      h('thead', null, h('tr', null, h('th', null, title.replace(/^By /, '')), ['Requests', 'Failed', 'Input', 'Output', 'Cache read', 'Cache write', 'Hit rate', 'p50'].map((c) => h('th', { class: 'n' }, c)))),
      h('tbody', null, rows.map((r) => h('tr', { 'data-key': r.key }, h('td', { class: 'free' }, name(r.key)),
        h('td', { class: 'n' }, fmtN(r.requests)), h('td', { class: 'n' }, fmtN(r.failures)), h('td', { class: 'n' }, fmtN(r.input)), h('td', { class: 'n' }, fmtN(r.output)),
        h('td', { class: 'n' }, fmtN(r.cache_read)), h('td', { class: 'n' }, fmtN(r.cache_write)), h('td', { class: 'n' }, fmtRate(r.hit_rate)), h('td', { class: 'n' }, fmtMs(r.p50_latency_ms))))))) :
      h('div', { class: 'sub' }, 'No requests in this window.'));
}

function proxyRecords(events, credLabel) {
  const more = expander('proxy-records', () => card.replaceWith(proxyRecords(events, credLabel)));
  const rows = more.rows(events);
  const card = h('div', { class: 'card', 'data-card': 'proxy-records' },
    head('Requests', h('span', { class: 'sub' }, rows.length + ' of ' + events.length + ' in the window'), more.btn),
    rows.length ? h('div', { class: 'tw' }, h('table', { 'data-table': 'proxy-records' },
      h('thead', null, h('tr', null, ['Time', 'Credential', 'Model', 'Harness', 'Client', 'Result'].map((c) => h('th', null, c)), ['Input', 'Output', 'Cache read', 'Cache write', 'Latency', 'TTFT'].map((c) => h('th', { class: 'n' }, c)))),
      h('tbody', null, rows.map((e) => h('tr', null, h('td', null, localStamp(tms(e.t))), h('td', { class: 'free' }, credLabel(e.auth_index)), h('td', { class: 'free' }, e.model || ''), h('td', null, e.harness || ''), h('td', { class: 'mono' }, e.client || '–'),
        h('td', { class: 'free' }, e.failed ? h('span', { class: 'badge bad' }, '✕ ' + (isNum(e.status) ? e.status : 'failed')) : h('span', { class: 'badge ok' }, '✓ ok'), e.failed && e.error ? ' ' + e.error : ''),
        h('td', { class: 'n' }, fmtN(e.input)), h('td', { class: 'n' }, fmtN(e.output)), h('td', { class: 'n' }, fmtN(e.cache_read)), h('td', { class: 'n' }, fmtN(e.cache_write)),
        h('td', { class: 'n' }, fmtMs(e.latency_ms)), h('td', { class: 'n' }, fmtMs(e.ttft_ms))))))) : h('div', { class: 'sub' }, 'No requests in this window.'));
  return card;
}

function proxyUsageView(view) {
  const [stop, banner] = proxyGate();
  put(view, banner);
  if (stop) return;
  const d = feedData('proxy_usage');
  if (!d) { put(view, noData('proxy_usage', 'Proxy usage needs the drained usage queue.')); return; }
  put(view, h('div', { class: 'chips', role: 'group', 'aria-label': 'Window' },
    [['hour', 'Last hour'], ['day', 'Last 24 h']].map(([k, label]) => h('button', { type: 'button', 'data-pwindow': k, 'aria-pressed': S.proxyWin === k, onclick: () => { S.proxyWin = k; render(); } }, label))));
  const t = proxyTotals(S.proxyWin);
  const creds = new Map(proxyCreds().map((c) => [c.auth_index, c]));
  const credLabel = (k) => { const c = creds.get(k); return c ? credName(c) + ' (' + (c.provider || 'unknown') + ')' : k || 'unknown'; };
  if (t) {
    const a = t.all;
    put(view, h('div', { class: 'tiles' },
      tile('Requests', fmtN(a.requests), h('span', { class: 'delta' }, fmtN(a.failures) + ' failed'),
        a.requests ? h('div', { class: 'seg', role: 'img', 'aria-label': fmtN(a.requests - a.failures) + ' successful, ' + fmtN(a.failures) + ' failed' },
          weightedSegment(a.requests - a.failures, 'ok'), weightedSegment(a.failures, 'bad')) : null),
      tile('Tokens', fmtN(a.input + a.output), null,
        h('div', null,
          a.input || a.output ? h('div', { class: 'seg', role: 'img', 'aria-label': 'Input and output token split' }, weightedSegment(a.input, 'blue'), weightedSegment(a.output, 'pink')) : null,
          h('div', { class: 'legend inline' }, legendItem(seriesColor('blue'), 'input ' + fmtN(a.input)), legendItem(seriesColor('pink'), 'output ' + fmtN(a.output))))),
      tile('Cache', fmtRate(a.hit_rate), h('span', { class: 'delta' }, 'read ' + fmtN(a.cache_read) + ', write ' + fmtN(a.cache_write)), h('div', { class: 'sub' }, 'Hit rate: cache read over all prompt tokens.')),
      tile('Median latency', fmtMs(a.p50_latency_ms), null, null)));
    put(view, guard('By credential', () => usageTable('By credential', 'credential', t.by_credential, credLabel)),
      guard('By model', () => usageTable('By model', 'model', t.by_model, (k) => k)),
      guard('By client harness', () => usageTable('By client harness', 'harness', t.by_harness, (k) => k)));
  }
  const cutoff = nowMs() - (S.proxyWin === 'hour' ? 3600e3 : 86400e3);
  const events = d.events.filter((e) => tms(e.t) >= cutoff).sort((x, y) => tms(y.t) - tms(x.t));
  put(view, guard('Requests', () => proxyRecords(events, credLabel)));
}

/*MANAGEMENT*/
/*REVIEWS*/
/*ORACLE*/
/*PROCEDURE*/
/*SETUP*/

/* ---------- page top: the summary line and the cards above a page ---------- */
/* One line of live figures per page, at the top of the page; null when its feed has not arrived. */
const WIN_LABEL = { '5m': '5 min', '1h': '1 h', '24h': '24 h' };
const SUMMARY = {
  projects: () => { const d = feedData('projects'); return d && plural(d.projects.length, 'open card', 'open cards') + ', ' + d.done.length + ' done'; },
  questions: () => { const d = feedData('projects'); return d && plural(openQuestions(d).length, 'question', 'questions') + ' open or deferred'; },
  usage: () => { const m = feedData('meter'); return m && fmtN(m.tiles.now.requests) + ' requests, ' + fmtUsd(m.tiles.now.cost_usd) + ' booked in the last ' + m.tiles.window_h + ' h'; },
  plans: () => {
    const q = feedData('quota');
    if (!q) return null;
    const top = q.windows.slice().sort((a, b) => b.used_pct - a.used_pct)[0];
    return top ? 'Nearest its limit: ' + top.plan + ' ' + (top.window === 'week' ? 'weekly' : top.window) + ' ' + top.scope + ', ' + fmtPct(top.used_pct) + ' used' : 'No windows reported';
  },
  routes: () => {
    if (!feedData('routes') && !feedData('router')) return null;
    const st = stats(allEvents());
    return plural(st.n, 'call', 'calls') + ' in the last ' + WIN_LABEL[S.win] + ', ' + st.failed + ' failed';
  },
  'proxy-usage': () => { const t = proxyTotals('hour'); return t && plural(t.all.requests, 'request', 'requests') + ' in the last hour, ' + t.all.failures + ' failed'; },
  providers: () => {
    const hd = feedData('health'), cl = feedData('cloud');
    const nowS = nowMs() / 1000;
    const parts = [hd ? hd.hosts.filter((x) => x.ready === true && !x.ceded).length + ' of ' + plural(hd.hosts.length, 'host', 'hosts') + ' ready' : null,
      cl ? plural(Object.values(cl.providers || {}).filter((p) => p.credential_refused || (isNum(p.backoff_until) && p.backoff_until > nowS)).length, 'cloud provider', 'cloud providers') + ' in backoff or refused' : null];
    return parts.some(Boolean) ? parts.filter(Boolean).join(', ') : null;
  },
  quota: () => {
    const d = feedData('proxy');
    if (!d) return null;
    const c = d.credentials;
    return plural(c.length, 'login', 'logins') + ', ' + c.filter((x) => !x.disabled && !x.unavailable).length + ' loaded, ' + c.filter((x) => credState(x) === 'warn').length + ' over pace';
  },
  'review-security': () => { const w = feedData('reviews')?.advisories; return w ? plural(w.open || 0, 'advisory', 'advisories') + ' open, ' + (w.major || 0) + ' major' : null; },
  procedures: () => {
    const d = feedData('procedures');
    if (!d) return null;
    const blocks = d.procedures.flatMap((p) => p.nodes.filter((n) => n.kind !== 'done'));
    const open = d.procedures.flatMap((p) => p.proposals ?? []).filter((x) => !x.status || x.status === 'open').length;
    return plural(d.procedures.length, 'procedure', 'procedures') + ', ' + blocks.filter((n) => n.lock?.locked).length + ' of ' + plural(blocks.length, 'block', 'blocks') + ' locked, ' + plural(open, 'proposal', 'proposals') + ' waiting';
  },
  'review-learnings': () => { const l = feedData('reviews')?.learnings; return l ? plural(l.candidates || 0, 'candidate', 'candidates') + ' to approve' : null; },
  harness: () => { const hd = feedData('harness'); return hd && plural(hd.agents.filter((a) => a.regressed === 'on').length, 'agent', 'agents') + ' regressed of ' + hd.agents.length; },
  drift: () => { const d = feedData('drift'); if (!d) return null; const st = driftState(d); return st.badge.replace(/^\W+\s*/, '') + ': ' + st.reason; },
};

function summaryLine(tab) {
  let line;
  try { line = own(SUMMARY, tab)?.() ?? null; } catch (e) { line = 'Could not be summarized: ' + String((e && e.message) || e); }
  return line ? h('p', { class: 'sub page-summary', 'data-page-summary': tab }, line) : null;
}

/* Cards that stand above a tab's first page: the cycle budget on Calls and cost, the review tiles on
   Security watch. Off or without a token the page itself says so; a stopped forge-review keeps
   its last reading. */
const PAGE_TOP = {
  usage: () => guard('API spend this billing cycle', budgetCard),
  'review-security': () => (!S.reviews.configured || !S.reviews.key_set ? null : guard('The review summary', reviewTiles)),
};

/* Redrawn with every feeds reading, whichever way the page below draws itself, so the line follows its feed. */
function renderPageTop() {
  const box = $('pagetop');
  const kids = S.loaded ? [summaryLine(S.tab), own(PAGE_TOP, S.tab)?.() ?? null].filter(Boolean) : [];
  box.hidden = !kids.length;
  box.replaceChildren(...kids);
}

/* ---------- shell ---------- */
// Rove within each row with the arrow keys. Keep the selected tab in view on a phone
// without scrolling the whole page back to the header on each feed refresh.
function setupTabRow(row, panel) {
  const tabs = [...row.querySelectorAll('[role=tab]')];
  for (const tab of tabs) {
    tab.id = (tab.dataset.main ? 'view-' : 'page-') + (tab.dataset.main || tab.dataset.tab);
    tab.setAttribute('aria-controls', panel);
    tab.tabIndex = -1;
  }
  row.addEventListener('keydown', (event) => {
    const at = tabs.indexOf(event.target);
    if (at < 0 || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    const next = { Home: 0, End: tabs.length - 1, ArrowLeft: (at + tabs.length - 1) % tabs.length,
      ArrowRight: (at + 1) % tabs.length }[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    tabs[next].click();
    tabs[next].focus();
  });
}

function selectTab(tab, active) {
  const changed = active && tab.tabIndex !== 0;
  tab.tabIndex = active ? 0 : -1;
  tab.setAttribute('aria-selected', String(active));
  if (!active) return;
  $(tab.getAttribute('aria-controls')).setAttribute('aria-labelledby', tab.id);
  if (changed) {
    const row = tab.parentElement;
    const bounds = row.getBoundingClientRect(), rect = tab.getBoundingClientRect();
    if (rect.left < bounds.left) row.scrollLeft += rect.left - bounds.left;
    else if (rect.right > bounds.right) row.scrollLeft += rect.right - bounds.right;
  }
}

function renderNav() {
  const main = MAIN_OF.get(S.tab);
  document.querySelectorAll('[data-main]').forEach((b) => selectTab(b, b.dataset.main === main.id));
  for (const m of NAV.values()) m.nav.hidden = m !== main;
  main.nav.querySelectorAll('[data-tab]').forEach((b) => selectTab(b, b.dataset.tab === S.tab));
  $('tab-title').textContent = main.label;
  $('tab-blurb').textContent = main.blurb;
}

const VIEWS = {
  projects: projectsView, questions: questionsView, usage: usageView, plans: plansView, routes: routesView, providers: providersView,
  quota: quotaView, 'proxy-usage': proxyUsageView,
  harness: (view) => put(view, guard('Agent harness', harnessCard)), drift: (view) => put(view, guard('Training data drift', driftCard)),
};

function render() {
  const view = $('view');
  const keep = document.scrollingElement ? document.scrollingElement.scrollTop : 0;
  renderNav();
  guard('The header', renderHeader);
  guard('The page top', renderPageTop);
  if (S.loaded && MANAGE_TABS.includes(S.tab)) {
    if (view.dataset.current !== S.tab) openManagement(view, S.tab);
    return;
  }
  if (S.loaded && REVIEW_TABS.includes(S.tab)) {
    if (view.dataset.current !== S.tab || S.legacyReviews) {
      openReviews(view, S.tab, { expandRecent: S.legacyReviews });
      S.legacyReviews = false;
    }
    return;
  }
  // The canvas is built once and redrawn in place, so a reading keeps a drag and a run's animation.
  if (S.loaded && S.tab === 'procedures') {
    try {
      if (view.dataset.current !== S.tab) openProcedures(view);
      else pcUpdate();
    } catch (e) { view.replaceChildren(errorCard('The procedure canvas', e)); }
    return;
  }
  const oracle = S.loaded && ORACLE_TABS.includes(S.tab);
  const reconcile = oracle && view.dataset.current === S.tab;
  const content = reconcile ? document.createDocumentFragment() : view;
  view.dataset.current = S.loaded ? S.tab : '';
  if (!reconcile) view.replaceChildren();
  if (!S.loaded) { put(view, h('div', { class: 'empty block' }, 'Loading')); return; }
  const draw = own(VIEWS, S.tab);
  const box = h('div', { class: 'grid', 'data-oracle-key': oracle ? 'grid' : null });
  content.append(box);
  try { draw(box); } catch (e) { box.replaceChildren(errorCard('This view', e)); }
  if (reconcile) reconcileOracle(view, content);
  if (oracle) packBoards();
  if (document.scrollingElement) document.scrollingElement.scrollTop = keep;
}

function tick() {
  if (S.loaded && ORACLE_TABS.includes(S.tab) && nowMs() >= oracleState.nextResolutionExpiry) return render();
  if (S.loaded) guard('The header', renderHeader);
  document.querySelectorAll('[data-until]').forEach((el) => {
    if (!el.dataset.until) return;
    el.textContent = countdownLabel(Number(el.dataset.until), el.classList.contains('n'));
  });
}

function countdownLabel(until, bare = false) {
  const left = (until - nowMs()) / 1000;
  if (left <= 0) return bare ? 'now' : 'resets now';
  return (bare ? '' : 'resets in ') + fmtDur(left);
}

function resetCountdown(iso) {
  const until = tms(iso);
  return h('span', { 'data-until': until }, countdownLabel(until));
}

function apply(text) {
  let data;
  try { data = JSON.parse(text); } catch (e) { data = null; }
  if (!data || typeof data.feeds !== 'object' || data.feeds === null) { S.offline = 'the answer was not the feeds'; S.loaded = true; render(); return; }
  const previousOracle = oracleSnapshot();
  const wasOffline = S.offline;
  const now = tms(data.now);
  S.skew = isNum(now) ? now - Date.now() : 0;
  S.fetchedAt = nowMs();
  S.offline = null;
  S.feeds = data.feeds;
  readOracleRecord(data.oracle);
  S.cliproxy = data.cliproxy && typeof data.cliproxy === 'object' ? data.cliproxy : { configured: false };
  S.reviews = data.reviews && typeof data.reviews === 'object' ? data.reviews : { configured: false };
  S.procedure = data.procedure && typeof data.procedure === 'object' ? data.procedure : {};
  S.loaded = true;
  if (ingressAccess?.retry && (S.tab === 'quota' || ORACLE_TABS.includes(S.tab))) readIngressAccess();
  const stable = text.replace(/"now":"[^"]*"/, '');
  const changed = ORACLE_TABS.includes(S.tab) ? previousOracle !== oracleSnapshot() : stable !== S.raw;
  if (changed || !S.rendered || wasOffline) render();
  else { guard('The header', renderHeader); guard('The page top', renderPageTop); }
  S.rendered = true;
  S.raw = stable;
  readSetup();
  checkBuild(data.build);
}

/* One request at a time, each with a deadline; a load asked for while one runs follows it. */
let inflight = false;
let loadAgain = false;
let authRetries = 0;
let retryTimer = 0;
async function load() {
  // A 401 retry is scheduled: it is the next read, so a poll meanwhile does not spend a retry.
  if (retryTimer) return;
  if (inflight) {
    loadAgain = true;
    return;
  }
  if (document.hidden && S.loaded) return;
  inflight = true;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), FETCH_MS);
  let retryIn = 0;
  try {
    const r = await fetch('api/feeds', { cache: 'no-store', signal: abort.signal });
    if (r.status === 401 && authRetries < AUTH_RETRY_MS.length) {
      retryIn = AUTH_RETRY_MS[authRetries++];
      return;
    }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    authRetries = 0;
    apply(await r.text());
  } catch (e) {
    S.offline = String((e && e.message) || e);
    S.loaded = true;
    render();
  } finally {
    clearTimeout(timer);
    inflight = false;
    if (retryIn) {
      loadAgain = false;
      retryTimer = setTimeout(() => { retryTimer = 0; load(); }, retryIn);
    } else if (loadAgain) {
      loadAgain = false;
      load();
    }
  }
}

/* A deploy while the page is open: a poll that names another build than the page's own reloads it,
   once per build (the build tried is kept for the tab, so a reload still served the old page does
   not loop). Mid-input the page keeps what was typed, says so, and reloads on the next poll after. */
const BUILD = document.documentElement.dataset.build;
const RELOADED_FOR = 'ai-console.reloaded-for';
function reloadPage() { location.reload(); }
const TEXT_ENTRY = /^(?!checkbox$|radio$|button$|submit$|reset$|hidden$|range$|color$|file$|image$)/;
function midInput() {
  if (PC.ask) return true;
  if (document.activeElement?.matches('input, textarea, select')) return true;
  return [...document.querySelectorAll('input, textarea')].some((e) => TEXT_ENTRY.test(e.type) && e.value !== e.defaultValue);
}
/* True the first time this tab sees the build; false after, or when storage is blocked (no record,
   so no reload that could repeat every poll). */
function firstReloadFor(build) {
  try {
    if (sessionStorage.getItem(RELOADED_FOR) === build) return false;
    sessionStorage.setItem(RELOADED_FOR, build);
    return true;
  } catch (e) { return false; }
}
function checkBuild(live) {
  const notice = $('build-notice');
  if (typeof live !== 'string' || !live || live === BUILD) { notice.hidden = true; return; }
  if (!midInput() && firstReloadFor(live)) return reloadPage();
  if (notice.hidden) {
    notice.replaceChildren('A new version is live', h('button', { type: 'button', class: 'primary', onclick: reloadPage }, 'Reload'));
    notice.hidden = false;
  }
}

const filteredProject = () => new URLSearchParams(location.search).get('project');

/* A page's place in the URL hash: its tab and its slug, so a reload opens the same tab and page. */
function hashOf(tab) {
  const main = MAIN_OF.get(tab);
  return main.id + '/' + main.pages.find((p) => p.tab === tab).slug;
}
/* The page a hash names: tab/slug; a page's own name, as links before the tabs were grouped wrote
   it (#quota, #questions); or a tab alone, which opens its first page (a tab wins over a page of the
   same name, so #providers opens Quotas, not Model hosts). A tab's Overview is gone, so
   an old main/overview opens the tab's first page too. */
function tabOfHash(text) {
  if (legacyReviewHash(text)) return 'review-security';
  const [first, slug] = text.split('/');
  const main = NAV.get(first);
  if (slug === 'overview') return main?.pages[0].tab ?? null;
  if (slug !== undefined) return main?.pages.find((p) => p.slug === slug)?.tab ?? null;
  if (main) return main.pages[0].tab;
  return MAIN_OF.has(first) ? first : null;
}

function navigate(tab, project = '') {
  const url = new URL(location.href);
  if (project) url.searchParams.set('project', project);
  else url.searchParams.delete('project');
  url.hash = hashOf(tab);
  if (url.href !== location.href) history.pushState(null, '', url);
  readTab();
}

const legacyReviewHash = (text) => text === 'security/pushes' || text === 'reviews';
function readTab() {
  // Routing and the disclosure a legacy link opens must use the same decoded fragment.
  let link = '';
  try { link = decodeURIComponent(location.hash.slice(1)); } catch { /* Malformed fragments use the default page. */ }
  S.legacyReviews = legacyReviewHash(link);
  S.tab = tabOfHash(link) ?? (filteredProject() ? 'questions' : firstOf('projects'));
  // An old or bare hash is rewritten to tab/slug in place, so the history keeps one entry.
  const canonical = '#' + hashOf(S.tab);
  if (location.hash && location.hash !== canonical) history.replaceState(null, '', canonical);
  render();
}

/* A one-finger sideways swipe opens the open tab's next page (finger right to left) or its previous
   one, as a tap on that page's button would. Touch events only, so a mouse drag or text selection is
   unchanged; a gesture that starts where the finger already means something else (a field, a
   sideways scroller, or an element marked data-no-swipe that takes pointer moves itself) is left alone. */
const SWIPE_PX = 60;
const NO_SWIPE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [data-no-swipe]';
function swipeBlocked(el) {
  for (let n = el instanceof Element ? el : null; n; n = n.parentElement) {
    if (n.matches(NO_SWIPE)) return true;
    const x = getComputedStyle(n).overflowX;
    if ((x === 'auto' || x === 'scroll') && n.scrollWidth > n.clientWidth) return true;
  }
  return false;
}
let swipeAt = null;
function swipeStart(e) {
  // On a zoomed page a sideways drag pans it, so it is not a swipe.
  swipeAt = e.touches.length === 1 && !(window.visualViewport?.scale > 1) && !swipeBlocked(e.target)
    ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
}
function swipeEnd(e) {
  const from = swipeAt;
  swipeAt = null;
  if (!from || e.touches.length) return;
  const dx = e.changedTouches[0].clientX - from.x;
  const dy = e.changedTouches[0].clientY - from.y;
  if (Math.abs(dx) < SWIPE_PX || Math.abs(dx) < 2 * Math.abs(dy)) return;
  const main = MAIN_OF.get(S.tab);
  const next = main.pages[main.pages.findIndex((p) => p.tab === S.tab) + (dx < 0 ? 1 : -1)];
  if (!next) return;
  navigate(next.tab);
  // Focus follows as after a tap, without the keyboard focus ring a tap does not show.
  main.nav.querySelector('[data-tab="' + next.tab + '"]').focus({ preventScroll: true, focusVisible: false });
}

function boot() {
  setupTabRow(document.querySelector('.top .tabs'), 'section-pages');
  for (const m of NAV.values()) setupTabRow(m.nav, 'view');
  // A tab opens on its first page; a page row button opens its page.
  document.querySelectorAll('[data-main]').forEach((b) => b.addEventListener('click', () => navigate(firstOf(b.dataset.main))));
  document.querySelectorAll('[data-subnav] [data-tab]').forEach((b) => b.addEventListener('click', () => navigate(b.dataset.tab, b.dataset.tab === S.tab ? filteredProject() || '' : '')));
  document.addEventListener('touchstart', swipeStart, { passive: true });
  document.addEventListener('touchend', swipeEnd, { passive: true });
  document.addEventListener('touchcancel', () => { swipeAt = null; }, { passive: true });
  addEventListener('hashchange', readTab);
  addEventListener('popstate', readTab);
  let t;
  addEventListener('resize', () => {
    clearTimeout(t);
    t = setTimeout(() => { if (!ORACLE_TABS.includes(S.tab)) render(); }, 150);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    clearTimeout(retryTimer);
    retryTimer = 0;
    authRetries = 0;
    load();
  });
  readTab();
  load();
  setInterval(load, POLL_MS);
  setInterval(tick, 1000);
}

window.__aiConsole = { S, render, apply, tick, load };
boot();
})();
