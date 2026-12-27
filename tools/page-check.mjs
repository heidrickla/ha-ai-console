// Loads the composed page in jsdom with the fixtures behind a stubbed fetch and checks that each view
// renders and that the no-data and failure states say so. Run from anywhere: node tools/page-check.mjs
import { fork } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const web = join(root, 'ai_console/console/src/web');
const read = (p) => readFileSync(join(root, p), 'utf8');
const fx = (n) => JSON.parse(read(`fixtures/${n}`));
const theme = join(web, 'airgap-theme');
const html = readFileSync(join(web, 'index.html'), 'utf8');
// The theme script is served beside the page in the add-on; jsdom has no server, so it is inlined here.
// The build the page is served as; the stub console serves it in api/feeds unless a test names another.
const BUILD = 'build-1';
const page = html
  .replace('/*BUILD*/', BUILD)
  .replace('/*STYLE*/', () => readFileSync(join(web, 'style.css'), 'utf8'))
  .replace('<script src="airgap-theme/theme.js"></script>', () => `<script>${readFileSync(join(theme, 'theme.js'), 'utf8')}</script>`)
  .replace('/*SCRIPT*/', () => readFileSync(join(web, 'app.js'), 'utf8')
    .replace('/*MANAGEMENT*/', () => readFileSync(join(web, 'management.js'), 'utf8'))
    .replace('/*REVIEWS*/', () => readFileSync(join(web, 'reviews.js'), 'utf8'))
    .replace('/*ORACLE*/', () => readFileSync(join(web, 'oracle.js'), 'utf8'))
    .replace('/*PROCEDURE*/', () => readFileSync(join(web, 'procedure.js'), 'utf8'))
    .replace('/*SETUP*/', () => readFileSync(join(web, 'setup.js'), 'utf8'))
    // Every feed read a page makes is noted under the tab open, for the declaration check.
    .replace('function feedOf(name) { return S.feeds[name]; }', () => 'function feedOf(name) { const r = window.__reads; if (!r.has(S.tab)) r.set(S.tab, new Set()); r.get(S.tab).add(name); return S.feeds[name]; }')
    // jsdom cannot navigate, so a reload is counted instead.
    .replace('function reloadPage() { location.reload(); }', () => 'function reloadPage() { window.__reloads = (window.__reloads ?? 0) + 1; }'));
if (!page.includes('window.__reads')) throw new Error('feedOf is not where the declaration check expects it');

const NOW = '2026-11-17T08:00:30Z';
const NOW_S = Date.parse(NOW) / 1000;
const age = (doc) => Math.max(0, NOW_S - Date.parse(doc.at) / 1000);
const present = (data) => ({ present: true, age_s: age(data), error: null, data });
const missing = (error = null) => ({ present: false, age_s: null, error, data: null });

function allFeeds() {
  const stamp = { at: '2026-11-17T08:00:20Z' };
  return {
    projects: present(fx('projects.json')),
    quota: present(fx('quota.json')),
    meter: present(fx('meter.json')),
    routes: present(fx('routes.json')),
    router: present(fx('router.json')),
    cloud: present({ ...fx('cloud.json'), ...stamp }),
    health: present({ ...fx('health.json'), ...stamp }),
    harness: present({
      v: 1, ...stamp, agents: [
        { agent: 'claude_code_on_workstation', regressed: 'off', success_rate: 88.4, window_success_rate: 90.0 },
        { agent: 'codex_on_workstation', regressed: 'on', success_rate: 80.0, window_success_rate: null },
      ],
    }),
    drift: present(fx('drift.json')),
  };
}

function weeklyCodexFeeds(readAt = NOW) {
  const feeds = allFeeds();
  const windows = [{ plan: 'codex', window: 'week', scope: 'primary', used_pct: 13,
    length_s: 604800, resets_at: '2026-11-24T05:19:27Z', read_at: readAt }];
  feeds.quota = present({ ...feeds.quota.data, windows, errors: [] });
  return feeds;
}

// The console's inbox state in /api/feeds, as it serves it: its pending items and its failed ones.
const consoleRecord = (pending = [], failed = []) => ({ generation: 1, items: [
  ...pending.map((item) => ({ ...item, decided: false, outcome: null, reason: null })),
  ...failed.map((item) => ({ ...item, decided: true })),
] });
// A posted item's status as the console serves it; a cancel names its step by position and title.
const itemStatus = ({ id, op, kind, qid, project, action, step, step_index }) => ({
  id, op, kind, target: qid ?? project, action: action ?? 'answer',
  state: ({ pause: 'paused', resume: 'running', halt: 'halted', cancel: 'cancelled' })[action] ?? (kind === 'answer' ? 'answered' : 'queued'),
  ...(action === 'cancel' ? { step: step ?? null, step_index: step_index ?? null } : {}),
});

// Each section opens its own pages and spends most of its time waiting on their timers, so the sections run in
// several processes: the parent hands each child the next section and prints what it checked. A section waits
// only behind its own process, as it did when there was one.
const sections = [];
const section = (run) => sections.push(run);
let failures = 0;
let lines = [];
const check = (name, ok, extra = '') => { if (!ok) failures++; lines.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' ' + extra}`); };

// The width of chart text at 11 px in a sans-serif of ordinary width.
const textWidth = (text) => [...text].reduce((n, c) => n + 11 * (/[mwMW]/.test(c) ? 0.93 : /[ iljtfrI.,:'|]/.test(c) ? 0.34 : /[A-Z]/.test(c) ? 0.68 : 0.59), 0);

async function open(feeds, url = 'http://localhost/', blockStorage = false, cliproxy = { configured: false, key_set: false, stopped: null }, refreshAnswer = { status: 200, body: { ok: true } }, management = null, oracle = {}, review = null, procedure = {}) {
  const errors = [], fetched = [], posted = [], dialogs = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(String(e.stack || e)));
  vc.on('error', (e) => errors.push(String(e)));
  const dom = new JSDOM(page, {
    runScripts: 'dangerously', pretendToBeVisual: true, url, virtualConsole: vc,
    beforeParse(w) {
      // The page's clock stands still: a time-left label computed a second after the feed's skew
      // was taken would otherwise read one second less on a slow runner.
      const frozen = Date.now();
      w.Date.now = () => frozen;
      w.matchMedia = (media) => ({ media, matches: false });
      w.__reads = new Map();
      // jsdom draws no text, so a canvas measures it with the page font's usual letter widths at 11 px.
      w.HTMLCanvasElement.prototype.getContext = () => ({ measureText: (text) => ({ width: textWidth(text) }) });
      // A native dialog is recorded and accepted, so a call that came back shows as a sent request.
      for (const name of ['alert', 'confirm', 'prompt']) w[name] = () => { dialogs.push(name); return true; };
      if (blockStorage) Object.defineProperty(w, 'localStorage', { get() { throw new Error('storage blocked'); } });
      else for (const [key, value] of Object.entries(oracle.storage || {})) w.localStorage.setItem(key, value);
      // Storage that reads but refuses a write of the outbox, as when it is full.
      if (oracle.outboxWritesFail) {
        const proto = Object.getPrototypeOf(w.localStorage);
        const real = proto.setItem;
        proto.setItem = function (key, value) {
          if (key === 'ai-console.oracle.outbox') throw new w.DOMException('full', 'QuotaExceededError');
          return real.call(this, key, value);
        };
      }
      w.fetch = async (u, init = {}) => {
        const url = new URL(u, w.location.href);
        const path = url.pathname;
        const answer = (status, data) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) });
        if (path.endsWith('/api/proxy/access')) {
          if ((oracle.accessFailures ?? 0) > 0) {
            oracle.accessFailures -= 1;
            return answer(503, { error: 'Access check unavailable' });
          }
          const writable = oracle.writable ?? management?.writable ?? review?.writable ?? true;
          return answer(200, { writable, display_name: oracle.display_name ?? null, procedure_owner: writable && (procedure.owner ?? true) });
        }
        // The first-run card's routes, answered from the test's own `setup(action, body)`.
        if (path.includes('/api/setup')) {
          const action = path.split('/api/setup')[1].slice(1) || 'read';
          (oracle.setupCalls ||= []).push({ action, type: init.headers?.['content-type'], body: init.body && JSON.parse(init.body) });
          const result = oracle.setup?.(action, init.body && JSON.parse(init.body)) ?? { open: false };
          return result.error ? answer(result.status, { error: result.error }) : answer(200, result);
        }
        if (path.includes('/api/oracle/')) {
          const body = JSON.parse(init.body);
          const kind = path.split('/').at(-1);
          posted.push({ path, type: init.headers['content-type'], body });
          if (oracle.writable === false || oracle.forceRefusal) return answer(403, { error: 'Open AI Console through Home Assistant to make changes.' });
          if (oracle.refusal) return answer(400, { error: oracle.refusal });
          if ((oracle.serverErrors ?? 0) > 0) {
            oracle.serverErrors -= 1;
            return answer(500, { error: 'Cannot save the oracle inbox' });
          }
          // A send the page is closed during: the reply never comes, before or after the record.
          if (oracle.hang === 'before') return new Promise(() => {});
          const saved = (oracle.receipts ||= new Map());
          if (!saved.has(body.op)) {
            saved.set(body.op, { ...body, id: 21 + saved.size, t: NOW, kind });
            // The stub console records the item pending in the state it serves.
            oracle.served?.oracle.items.push({ ...itemStatus(saved.get(body.op)), decided: false, outcome: null, reason: null });
          }
          if (oracle.hang === 'after') return new Promise(() => {});
          if (oracle.dropReceipt) {
            oracle.dropReceipt = false;
            throw new Error('Connection closed');
          }
          return answer(201, saved.get(body.op));
        }
        // The stub console's procedure routes: an act is recorded with the next seq, a layout is kept and
        // served back in api/feeds, and a run's events come from the test's own `run(id, after)`.
        if (path.includes('/api/procedure/')) {
          const route = path.split('/api/procedure/')[1];
          if (route === 'run') {
            fetched.push(path + url.search);
            const run = procedure.run?.(url.searchParams.get('id'), Number(url.searchParams.get('after')));
            return run ? answer(200, run) : answer(404, { error: 'no such run' });
          }
          const body = JSON.parse(init.body);
          posted.push({ path, type: init.headers['content-type'], body });
          if (procedure.refusal) return answer(403, { error: procedure.refusal });
          if (route === 'layout') {
            procedure.layouts ??= { schema_version: 1, procedures: {} };
            const before = procedure.layouts.procedures[body.procedure];
            const revision = before?.revision ?? 0;
            if (body.base_revision != null && body.base_revision !== revision) return answer(409, { error: 'The saved layout has changed.' });
            const entry = { ...before, mode: body.mode, [body.direction]: body.positions,
              notes: body.notes ?? before?.notes ?? {}, revision: revision + 1, at: NOW };
            procedure.layouts.procedures[body.procedure] = entry;
            return answer(200, entry);
          }
          procedure.acts ??= [];
          const known = procedure.acts.find((a) => a.key === body.key);
          if (!known) procedure.acts.push({ ...body, seq: 415 + procedure.acts.length, t: NOW, ha_user: 'owner' });
          return answer(201, known ?? procedure.acts.at(-1));
        }
        if (path.includes('/api/reviews/')) {
          const route = path.split('/api/reviews/')[1] + url.search;
          const method = init.method || 'GET';
          if (!review) throw new Error('no forge-review stub for ' + route);
          (method === 'GET' ? review.read : posted).push({ route, method, body: init.body ? JSON.parse(init.body) : undefined });
          const result = (review.answers[method + ' ' + route] ?? review.answers[route]
            ?? (method === 'GET' ? review.fixture['/api/' + path.split('/api/reviews/')[1]] : { ok: true }));
          if (typeof result === 'function') return result(answer);
          if (result === undefined) return answer(404, { error: 'forge-review does not offer this yet', unavailable: true });
          return typeof result === 'string' ? { ok: true, status: 200, text: async () => result } : answer(200, result);
        }
        if (management && path.includes('/api/proxy/')) {
          const route = path.split('/api/proxy/')[1] + url.search;
          if (init.body) posted.push({ route, method: init.method, body: JSON.parse(init.body) });
          const result = management.routes[route];
          return typeof result === 'function' ? result(answer) : answer(result ? 200 : 404, result || { error: 'Missing fixture' });
        }
        if (init.method === 'POST') { posted.push({ path, type: init.headers && init.headers['content-type'], body: init.body }); return { ok: refreshAnswer.status < 300, status: refreshAnswer.status, text: async () => JSON.stringify(refreshAnswer.body) }; }
        fetched.push(path);
        // The stub console serves the items it recorded from posts as pending, unless the test
        // gives its pending items or its whole state.
        const recorded = [...(oracle.receipts?.values() ?? [])].map(itemStatus);
        return { ok: true, text: async () => JSON.stringify(oracle.served ? { cliproxy, ...oracle.served } : { now: NOW, build: oracle.build ?? BUILD, cliproxy, reviews: review?.status, feeds,
          oracle: consoleRecord(oracle.pending ?? recorded, oracle.failed), procedure: { layouts: procedure.layouts ?? { schema_version: 1, procedures: {} } } }) };
      };
      w.addEventListener('unhandledrejection', (e) => errors.push('unhandled rejection: ' + e.reason));
    },
  });
  await new Promise((r) => setTimeout(r, 80));
  const doc = dom.window.document;
  const q = (sel) => [...doc.querySelectorAll(sel)];
  const tab = async (name) => { doc.querySelector(`[data-tab=${name}]`).click(); await new Promise((r) => setTimeout(r, 10)); };
  const text = () => (doc.querySelector('header.top').textContent + ' ' + doc.getElementById('pagetop').textContent + ' ' + doc.getElementById('view').textContent).replace(/\s+/g, ' ');
  return { dom, doc, q, tab, text, errors, fetched, posted, dialogs, stub: oracle, close: () => dom.window.close() };
}

// Drive this page's one-shot timers on demand. Let promise callbacks settle between
// timers so a retry scheduled after the preceding fetch starts from the right time.
function timeoutClock(w) {
  let time = 0;
  let id = 0;
  const timers = new Map();
  const clearRealTimeout = w.clearTimeout.bind(w);
  w.setTimeout = (callback, delay, ...args) => {
    const handle = --id;
    timers.set(handle, { at: time + Math.max(1, delay ?? 0), fire: () => callback(...args) });
    return handle;
  };
  w.clearTimeout = (handle) => {
    if (handle < 0) timers.delete(handle);
    else clearRealTimeout(handle);
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return async (ms) => {
    const end = time + ms;
    await settle();
    while (true) {
      const next = [...timers].sort(([, a], [, b]) => a.at - b.at)[0];
      if (!next || next[1].at > end) break;
      const [handle, timer] = next;
      time = timer.at;
      timers.delete(handle);
      timer.fire();
      await settle();
    }
    time = end;
  };
}

// No native dialog in the web sources: Home Assistant's ingress iframe and embedded views (the
// desktop app's browser pane) never show one, and the page then waits on it forever.
section(async () => {
  const calls = readdirSync(web, { recursive: true }).filter((f) => /\.(js|html)$/.test(f))
    .flatMap((f) => readFileSync(join(web, f), 'utf8').split('\n').map((line, i) => [f + ':' + (i + 1), line]))
    .filter(([, line]) => /(?<![\w$])(alert|confirm|prompt)\s*\(/.test(line)).map(([at]) => at);
  check('source: no native alert, confirm or prompt call in the web sources', calls.length === 0, calls.join(' '));
});

// A destructive action asks in the page: one click sends nothing and opens the question with focus
// on Confirm, Cancel sends nothing and restores the button, and Confirm sends exactly one request.
async function inPageConfirm(name, p, scope, title, verb, method, route) {
  const wait = () => new Promise((r) => setTimeout(r, 20));
  const find = (t) => [...(scope()?.querySelectorAll('button') ?? [])].find((b) => b.textContent === t);
  const before = p.posted.length;
  find(title)?.click();
  await wait();
  const yes = find('Confirm ' + verb);
  check(`${name}: one click sends nothing and asks in the page`, p.posted.length === before && yes?.classList.contains('danger')
    && !!find('Cancel') && p.doc.activeElement === yes, JSON.stringify(p.posted.slice(before)) + ' ' + scope()?.textContent);
  find('Cancel')?.click();
  await wait();
  check(`${name}: Cancel sends nothing and restores the button`, p.posted.length === before && !!find(title) && !find('Confirm ' + verb)
    && !/Working/.test(scope()?.textContent ?? '') && p.doc.activeElement === find(title), JSON.stringify(p.posted.slice(before)) + ' ' + scope()?.textContent);
  find(title)?.click();
  await wait();
  find('Confirm ' + verb)?.click();
  await wait();
  await wait();
  const sentNow = p.posted.slice(before);
  check(`${name}: Confirm sends exactly one ${method} ${route}`, sentNow.length === 1 && sentNow[0].method === method && sentNow[0].route === route, JSON.stringify(sentNow));
  check(`${name}: no native dialog opened`, p.dialogs.length === 0, p.dialogs.join());
}

// The freshness indicator of a feed on the open tab: its state, its bar's width and its words.
const freshOf = (p, n) => { const e = p.q(`[data-fresh=${n}]`)[0]; return e ? { state: e.dataset.state, width: e.querySelector('.age b').style.width, fill: e.querySelector('.age b').className, label: e.getAttribute('aria-label') } : null; };
const notice = (p) => { const e = p.doc.getElementById('notice'); return e.hidden ? '' : e.textContent; };
const badAttr = (p) => p.q('*').flatMap((e) => [...e.attributes].filter((a) => /NaN|undefined|Infinity/.test(a.value)).map((a) => `${e.tagName}@${a.name}=${a.value.slice(0, 40)}`));
// An ARIA state, spellcheck, draggable and contenteditable take "true"/"false" tokens and translate
// takes "yes"/"no"; an empty value reads as the default (spellcheck on) or as unset, so the theme's
// [aria-pressed="true"] highlight and assistive technology both miss it.
const TOKENS = {
  'aria-pressed': /^(true|false)$/, 'aria-selected': /^(true|false)$/, 'aria-expanded': /^(true|false)$/,
  'aria-checked': /^(true|false)$/, 'aria-disabled': /^(true|false)$/, spellcheck: /^(true|false)$/,
  draggable: /^(true|false)$/, contenteditable: /^(true|false)$/, translate: /^(yes|no)$/,
};
const badAriaStates = (p) => p.q(Object.keys(TOKENS).map((a) => `[${a}]`).join(',')).flatMap((e) =>
  Object.keys(TOKENS).filter((a) => e.hasAttribute(a) && !TOKENS[a].test(e.getAttribute(a))).map((a) => `${e.tagName}[${a}="${e.getAttribute(a)}"]`));
// The oracle pages reconcile a changed feed into the mounted view by data-oracle-key, and replace a
// node without one. A control, link or live region and every element above it inside #view carry a
// key, so a feed refresh keeps focus on it and does not re-announce a live region.
const KEEP = 'button, input, textarea, select, a[href], summary, [role=alert], [role=status], [aria-live]';
const keyless = (p) => [...new Set(p.q('#view :is(' + KEEP + ')').flatMap((e) => {
  const missing = [];
  for (let n = e; n && n.id !== 'view'; n = n.parentElement) {
    if (!n.hasAttribute('data-oracle-key')) missing.push(n.tagName.toLowerCase() + (n.className ? '.' + String(n.className).split(' ')[0] : '') + (n === e ? '' : ' above ' + e.tagName.toLowerCase()));
  }
  return missing;
}))];
const reconciled = (name, p) => check(`${name}: every control and live region is keyed up to the view`, keyless(p).length === 0, keyless(p).slice(0, 6).join(' | '));
const chipState = (p, sel) => p.q(sel).map((b) => `${b.textContent}:${b.matches('.chips>button[aria-pressed="true"]') ? 'on' : 'off'}`).join();
const clean = (name, p) => check(`${name}: every ARIA state and enumerated attribute is a valid token`, badAriaStates(p).length === 0, badAriaStates(p).slice(0, 3).join(' | ')) || check(`${name}: no NaN or undefined in any attribute`, badAttr(p).length === 0, badAttr(p).slice(0, 3).join(' | ')) || check(`${name}: no view or card failed to draw`, p.q('[data-error]').length === 0, p.q('[data-error]').map((e) => e.textContent).join(' | ')) || check(`${name}: no NaN, undefined or [object]`, !/NaN|undefined|null|\[object/.test(p.text()), p.text().match(/.{20}(NaN|undefined|\[object).{20}/)?.[0]);

const namedFill = /^f-(ok|warn|bad|unk|cyan|amber|red|teal|violet|blue|pink|lime|working|dependency|pending|skipped|burn-(claude|codex|antigravity))$/;
const fillNames = (p, sel) => p.q(sel).map((b) => b.className).join();
function themedBars(name, p) {
  const segments = p.q('.bar, .seg > span');
  check(`${name}: uses only shared bars with one named fill per segment`, p.q('.stackbar').length === 0 && segments.length > 0 && segments.every((segment) => {
    const fills = segment.querySelectorAll(':scope > b');
    return fills.length === 1 && namedFill.test(fills[0].className);
  }));
}

// The shared theme: linked ahead of the page's own style, vendored with its version header.
section(async () => {
  check('theme: css linked before the page style', html.indexOf('href="airgap-theme/theme.css"') > 0 && html.indexOf('href="airgap-theme/theme.css"') < html.indexOf('<style>'));
  check('theme: script linked, relative', html.includes('src="airgap-theme/theme.js"'));
  for (const f of ['theme.css', 'theme.js']) check(`theme: ${f} carries the airgap-theme 1.4.0 header`, /^\/\* airgap-theme 1\.4\.0\b/.test(readFileSync(join(theme, f), 'utf8')));
});

// A new model: shown under its own name and color beside the ones it replaces, whatever the browser remembers.
section(async () => {
  const retired = ['opus-4-6', 'opus-4-7', 'opus-4-8', 'opus-5', 'sonnet-4-6', 'sonnet-5', 'haiku-4-5', 'fable-5', 'fable-5-1'].map((n) => 'claude-' + n);
  const usageOf = (names) => {
    const feeds = allFeeds(), [hour] = feeds.meter.data.hourly;
    feeds.meter.data.hourly = names.map((model) => ({ ...hour, model }));
    feeds.meter.data.by_model = names.map((model, i) => ({ model, requests: 4, tokens: 84500, cost_usd: i ? 0.31 : 0, share: 1 / names.length }));
    return feeds;
  };
  const drawn = (p) => Object.fromEntries(p.q('[data-card=cost] .mrow').map((r) => [r.querySelector('.name').textContent, fillNames(p, `[aria-label="${r.querySelector('.name').textContent} share of booked model charges this cycle"] b`)]));
  const now = ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-opus-9[1m]'];
  const p = await open(usageOf(now), undefined, undefined, undefined, undefined, null, { storage: { 'ai-console.slots.model': JSON.stringify(retired) } });
  await p.tab('usage');
  const tones = drawn(p);
  check('models: every model has its own color though older ones filled the palette', Object.keys(tones).sort().join() === now.slice().sort().join()
    && new Set(Object.values(tones)).size === now.length && !Object.values(tones).includes('f-dim'), JSON.stringify(tones));
  check('models: the trend, its legend and its table name every model', now.every((n) => p.q('[data-card=trend] .legend')[0].textContent.includes(n) && p.q('[data-table=trend] th').some((th) => th.textContent === n))
    && p.q('[data-card=trend] .seg b').length === now.length);
  check('models: tokens without a booked charge say so, and only those', p.q('[data-uncharged]').map((e) => e.dataset.uncharged).join() === now[0], p.q('[data-card=cost]')[0].textContent);
  clean('models', p);
  const over = await open(usageOf([...now, 'model-8', 'model-9']));
  await over.tab('usage');
  const many = drawn(over);
  check('models: past the palette a model is dim, not another model\'s color', many['model-8'] === 'f-dim' && many['model-9'] === 'f-dim'
    && new Set(Object.values(many)).size === now.length + 1, JSON.stringify(many));
});

// Chart labels: at phone, tablet and desktop width none touches another or leaves its chart, and none loses text.
section(async () => {
  const local = (...at) => new Date(...at).toISOString();
  // A few minutes past midnight the newest day has just begun. The year then opens on December's last week, or
  // ends on November's first.
  const times = [null, local(2026, 11, 29, 0, 30), local(2026, 10, 3, 0, 30)];
  const faults = (p, sel) => p.q(sel).flatMap((svg) => {
    const W = Number(svg.getAttribute('viewBox').split(' ')[2]);
    const boxes = [...svg.querySelectorAll('text')].map((t) => {
      const width = textWidth(t.textContent), x = Number(t.getAttribute('x')), anchor = t.getAttribute('text-anchor');
      const left = anchor === 'end' ? x - width : anchor === 'middle' ? x - width / 2 : x;
      return { text: t.textContent, left, right: left + width, y: Number(t.getAttribute('y')) };
    });
    return [...boxes.filter((b) => b.left < 0 || b.right > W + 0.01).map((b) => 'cut: ' + b.text),
      ...boxes.flatMap((a, i) => boxes.slice(i + 1).filter((b) => Math.abs(a.y - b.y) < 11 && a.left < b.right && b.left < a.right).map((b) => a.text + ' on ' + b.text))];
  });
  const flows = '[data-card=flows] svg';
  for (const width of [390, 768, 1280]) {
    const size = (p) => {
      p.dom.window.innerWidth = width;
      Object.defineProperty(p.dom.window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => width - 47 });
      p.dom.window.__aiConsole.render();
    };
    for (const at of times) {
      const feeds = allFeeds();
      if (at) feeds.meter.data.at = at;
      const p = await open(feeds);
      await p.tab('usage');
      size(p);
      const name = `labels ${width}${at ? ' ' + at.slice(0, 10) : ''}`;
      for (const mode of ['day', 'hour']) {
        p.dom.window.__aiConsole.S.trend = mode;
        p.dom.window.__aiConsole.render();
        const bad = faults(p, '[data-card=trend] svg.chart');
        check(`${name}: the ${mode} chart's labels are whole and apart`, bad.length === 0 && p.q('[data-card=trend] svg.chart text').length > 6, bad.join(' | '));
      }
      const bad = faults(p, '[data-card=heatmap] svg');
      check(`${name}: the year's month labels are whole and apart`, bad.length === 0 && p.q('[data-card=heatmap] svg text').length > 12, bad.join(' | '));
    }
    const feeds = allFeeds(), [event] = feeds.routes.data.events;
    const caller = 'a-caller-with-a-long-name-of-its-own', route = 'a route named at length';
    feeds.routes.data.events.push(...Array.from({ length: 120 }, (_, i) => ({ ...event, id: 'long-' + i, t: feeds.routes.data.at, caller, route, ok: i > 14 })));
    const p = await open(feeds);
    await p.tab('routes');
    size(p);
    const bad = faults(p, flows), drawn = p.q(flows + ' text').map((t) => t.textContent).join('').replaceAll(' ', '');
    check(`labels ${width}: the route flow's labels are whole and apart`, bad.length === 0, bad.join(' | '));
    check(`labels ${width}: a long caller, route and count keep all their text`, [caller, route, 'background', '120 calls, 15 failed'].every((t) => drawn.includes(t.replaceAll(' ', ''))), drawn);
  }
});

// Scenario 1: every feed present.
section(async () => {
  const p = await open(allFeeds());
  check('landing: Projects on Cards, its first page', p.q('[data-main][aria-selected=true]').map((b) => b.dataset.main).join() === 'projects'
    && p.q('[data-subnav=projects] [aria-selected=true]').map((b) => b.textContent).join() === 'Cards' && p.q('[data-overview]').length === 0);
  check('landing: the Cards summary line sits above the page, in cyan', p.q('#pagetop [data-page-summary=projects]').map((e) => e.textContent).join() === '4 open cards, 3 done'
    && p.q('#pagetop [data-page-summary]')[0]?.classList.contains('page-summary') && !p.doc.getElementById('pagetop').hidden, p.q('#pagetop')[0]?.textContent);
  check('landing: the Projects freshness strip shows cards, native quota and the procedure feeds', p.q('[data-fresh]').map((e) => e.dataset.fresh).join() === 'projects,antigravity,procedures,procedure-runs');
  await p.tab('usage');
  check('budget: above Calls and cost, under its summary line', p.q('#pagetop > *').map((e) => e.dataset.pageSummary || e.dataset.card).join() === 'usage,budget', p.q('#pagetop')[0]?.textContent);
  check('budget strip shows booked charges and budget', /booked \$20\.43/.test(p.text()) && /budget \$170/.test(p.text()), p.text().slice(0, 300));
  check('budget strip splits spend and reserve', fillNames(p, '#budget .seg b') === 'f-ok,f-violet');
  check('budget: every number is labelled', /reserved \$[\d.]+ for running jobs/.test(p.q('#budget')[0]?.textContent) && /left \$/.test(p.q('#budget')[0]?.textContent), p.q('#budget')[0]?.textContent);
  check('budget: an older report shows booked and reserved without made-up component amounts', p.q('#budget [aria-label="Booked charge breakdown"]').length === 0);
  check('dark by default', p.doc.documentElement.dataset.theme === 'dark');

  await p.tab('usage');
  check('usage: 4 tiles', p.q('[data-tile]').length === 4);
  check('usage: subscription windows appear with the API tiles', p.q('[data-plan=codex] [data-window]').length === 2);
  check('usage: requests tile has success rate and failed count', /success 91\.7%/.test(p.q('[data-tile]')[0].textContent) && /1 failed/.test(p.q('[data-tile]')[0].textContent));
  check('usage: tokens tile shows the four-way split', ['input', 'output', 'cache read', 'cache write'].every((k) => p.q('[data-tile]')[1].textContent.includes(k)));
  check('usage: three tiles carry a 24-point sparkline', p.q('[data-tile] svg.spark').length === 3);
  check('usage: trend has 7 day buckets', p.q('[data-bucket]').length === 7);
  themedBars('usage', p);
  check('usage: token split and cost and trend model shares use the palette',
    fillNames(p, '[data-tile^=Tokens] .seg b') === 'f-blue,f-pink,f-teal,f-violet' && p.q('[data-card=cost] .bar b').length > 0 && p.q('[data-card=trend] .seg b').length > 0);
  p.doc.querySelector('[data-trend=hour]').click();
  check('usage: only the selected resolution chip is highlighted', chipState(p, '[data-trend]') === 'Day:off,Hour:on', chipState(p, '[data-trend]'));
  check('usage: hour toggle gives 168 buckets', p.q('[data-bucket]').length === 168, String(p.q('[data-bucket]').length));
  check('usage: cost-by-model lists the model with its share', /claude-haiku-5-5/.test(p.q('[data-card=cost]')[0].textContent) && /62%/.test(p.q('[data-card=cost]')[0].textContent));
  check('usage: one request record', p.q('[data-table=records] tbody tr').length === 1);
  p.doc.querySelector('[data-filter=label]').value = 'zzz';
  p.doc.querySelector('[data-filter=label]').dispatchEvent(new p.dom.window.Event('input'));
  check('usage: the label filter hides a non-matching record', p.q('[data-table=records] tbody tr').length === 0);
  check('usage: heatmap has a cell per day of the year', p.q('[data-card=heatmap] rect.cell').length >= 365, String(p.q('[data-card=heatmap] rect.cell').length));
  check('usage: the active day is shaded', p.q('[data-date="2026-11-17"]')[0]?.dataset.level === '4');
  clean('usage', p);

  await p.tab('plans');
  check('plans: two plan cards, five windows', p.q('[data-plan]').length === 2 && p.q('[data-window]').length === 5);
  check('plans: weekly pace over 1.0 is a warning', p.q('[data-window="claude/week/all-models"] [data-pace]')[0]?.classList.contains('bad'), p.q('[data-window="claude/week/all-models"]')[0]?.textContent);
  check('plans: weekly pace under 1.0 is plain', p.q('[data-window="codex/week/secondary"] [data-pace]')[0]?.dataset.pace === '0.84', p.q('[data-window="codex/week/secondary"] [data-pace]')[0]?.dataset.pace);
  check('plans: a 5-hour window has no pace', p.q('[data-window="claude/5h/session"] [data-pace]').length === 0);
  check('plans: reset countdown is shown', /resets in 1h 59m/.test(p.q('[data-window="claude/5h/session"]')[0].textContent), p.q('[data-window="claude/5h/session"]')[0].textContent);
  check('plans: an old Codex reading is marked with its age', /reading 3h 00m old/.test(p.q('[data-window="codex/5h/primary"] [data-stale]')[0]?.textContent ?? ''), p.q('[data-window="codex/5h/primary"]')[0].textContent);
  check('plans: preserve provider colors while flagging stale or over-pace readings in text',
    ['codex/5h/primary', 'claude/week/all-models'].every((key) => fillNames(p, `[data-window="${key}"] .bar b`) === 'f-burn-' + key.split('/')[0] &&
      p.q(`[data-window="${key}"] .when .t-warn`).length));
  themedBars('plans', p);
  check('plans: a fresh Claude reading is not marked', p.q('[data-window="claude/5h/session"] [data-stale]').length === 0);
  check('plans: the harness and drift cards moved to Health', p.q('[data-card=harness], [data-card=drift]').length === 0);
  clean('plans', p);

  await p.tab('harness');
  check('plans: harness strip shows both agents', p.q('[data-agent]').length === 2);
  check('plans: Codex regressed, Claude not', /Regressed/.test(p.q('[data-agent=codex_on_workstation]')[0].textContent) && /Not regressed/.test(p.q('[data-agent=claude_code_on_workstation]')[0].textContent));
  check('plans: an unavailable pass rate says so', /pass rate unavailable/.test(p.q('[data-agent=codex_on_workstation]')[0].textContent));
  await p.tab('drift');
  const drift = p.q('[data-card=drift]')[0];
  check('plans: the drift check shows its drift and why at a glance',
    drift?.querySelector('[data-drift=drift]') && /Drift/.test(drift.querySelector('.badge')?.textContent ?? '') &&
    drift.querySelector('[data-drift-reason]')?.textContent === '2 interface changes, 1 stale recorded trace; review, then apply' &&
    drift.querySelectorAll('[data-drift-items] li').length === 3 && !drift.querySelector('[data-drift-stale]') && /checked 30m/.test(drift.textContent), drift?.textContent);
  clean('health', p);

  await p.tab('routes');
  p.doc.querySelector('[data-win="24h"]').click();
  check('routes: only the selected window chip is highlighted', chipState(p, '[data-win]') === '5 min:off,1 h:off,24 h:on', chipState(p, '[data-win]'));
  const flows = p.q('[data-flow]').map((e) => e.dataset.flow).sort();
  check('routes: 24 h shows the four flows', flows.join() === 'background>openrouter,delegate>claude,delegate>codex,voice>workstation', flows.join());
  check('routes: the failed flow carries a failure count', p.q('[data-fail="background>openrouter"]')[0]?.textContent.includes('1'));
  check('routes: no failure count on a clean flow', p.q('[data-fail="voice>workstation"]').length === 0);
  for (const sel of ['[data-flow="background>openrouter"]', '[data-fail="background>openrouter"]']) {
    p.doc.querySelector(sel).dispatchEvent(new p.doc.defaultView.Event('pointerenter'));
    const tip = p.doc.getElementById('tip');
    check('routes: a failed flow\'s tooltip says in words what failed and whether it recovered (' + sel + ')',
      !tip.hidden && !tip.textContent.includes('[object') && /^Background calls sent to the openrouter route/.test(tip.textContent) &&
      /asking for job:coding went to the openrouter route, model nvidia\/nemotron-3-ultra-550b-a55b:free, and failed: rate limited \(HTTP 429\)\. Not recovered/.test(tip.textContent), tip.textContent);
  }
  check('routes: events table lists the four calls', p.q('[data-table=events] tbody tr').length === 4);
  p.doc.querySelector('[data-win="5m"]').click();
  check('routes: 5 min keeps only the router calls', p.q('[data-flow]').length === 2, String(p.q('[data-flow]').length));
  check('routes: the three callers always appear', ['voice', 'background', 'delegate'].every((c) => p.text().includes(c)));
  clean('routes', p);

  await p.tab('providers');
  p.doc.querySelector('[data-win="24h"]').click();
  check('providers: only the selected window chip is highlighted', chipState(p, '[data-win]') === '5 min:off,1 h:off,24 h:on', chipState(p, '[data-win]'));
  check('providers: older bridge routes join one row per host and cloud provider', p.q('[data-route]').map((e) => e.dataset.route).join() === 'workstation,gpuhost,spare,cloud:openrouter,cloud:zai', p.q('[data-route]').map((e) => e.dataset.route).join());
  check('providers: host states', /ready/.test(p.q('[data-route=workstation]')[0].textContent) && /ceded to qwen3-embed/.test(p.q('[data-route=gpuhost]')[0].textContent) && /down/.test(p.q('[data-route=spare]')[0].textContent));
  check('providers: host load is calls in flight and context tokens', /1 in flight \(1 voice, 0 background\), 2,400 of 32.8K context tokens committed/.test(p.q('[data-route=workstation]')[0].textContent));
  const strips = p.q('[data-route] .seg');
  check('providers: a 30-slot strip per row', strips.length === 5 && strips.every((s) => s.children.length === 30));
  check('providers: failed call colors the strip red', fillNames(p, '[data-route="cloud:openrouter"] [data-call=failed] b') === 'f-bad');
  themedBars('providers', p);
  const openrouter = p.q('[data-route="cloud:openrouter"]')[0]?.textContent ?? '';
  check('providers: usage against the daily limit', /38 of 50 requests/.test(openrouter), openrouter);
  check('providers: success rate shown', /0%/.test(openrouter) && /100%/.test(p.q('[data-route=workstation]')[0].textContent));
  check('providers: one model in backoff with time left', p.q('[data-table=backoff] tbody tr').length === 1 && /24m 30s/.test(p.q('[data-table=backoff]')[0].textContent), p.q('[data-table=backoff]')[0]?.textContent + ' / ' + p.q('[data-card=backoff]')[0]?.textContent);
  clean('providers', p);

  const toggle = p.doc.getElementById('theme'), cycle = [];
  for (let i = 0; i < 3; i++) { toggle.click(); cycle.push(`${p.doc.documentElement.dataset.theme}:${toggle.textContent}`); }
  check('theme toggle cycles light, Home Assistant default and back to dark, naming the next mode', cycle.join(' ') === 'light:HA default default:Dark theme dark:Light theme' && toggle.title === 'Switch to the light theme' && !toggle.hasAttribute('aria-pressed'));
  check('the theme adds its scan element', p.q('.scan').length === 1);
  check('no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

section(async () => {
  const feeds = allFeeds();
  const cloud = feeds.cloud.data;
  Object.assign(cloud.providers.openrouter, { model_count: 3, routable_models: 1, blocked_models: 1 });
  Object.assign(cloud.providers.zai, { model_count: 2, routable_models: 0, blocked_models: 2,
    backoff_until: NOW_S + 300, backoff_reason: 'upstream 429' });
  cloud.enabled.push('groq', 'nvidia');
  cloud.providers.groq = { requests_today: 50, request_limit: 50, model_count: 2, routable_models: 0,
    blocked_models: 2, backoff_until: NOW_S + 600, backoff_reason: 'account daily limit' };
  cloud.providers.nvidia = { requests_today: 1, request_limit: 50, model_count: 2, routable_models: 0,
    blocked_models: 2, credential_refused: true, backoff_until: null, backoff_reason: 'credential refused' };
  feeds.health.data.hosts.push({ ...feeds.health.data.hosts[0], name: 'zai' });
  const event = feeds.router.data.events[1];
  feeds.router.data.events.push(
    { ...event, id: 'cloud-current', route: 'cloud:openrouter', ok: true, status: 200 },
    { ...event, id: 'cloud-sibling', route: 'cloud:zai', error: 'upstream failed',
      attempts: [{ provider: 'zai', model: 'zai/test', status: 200, error: 'upstream failed', latency_ms: 300 }] },
    { ...event, id: 'local-same-name', route: 'zai', ok: true, status: 200 },
    { ...event, id: 'unknown-route', route: 'cloud:other' },
  );
  const p = await open(feeds, 'http://localhost/#providers/hosts');
  p.doc.querySelector('[data-win="24h"]').click();
  const row = (route) => p.q(`[data-route="${route}"]`)[0];
  const counts = (route) => Array.from(row(route)?.cells ?? []).slice(3, 5).map((c) => c.textContent).join('/');
  check('providers: old and current events join the same cloud row exactly once',
    counts('cloud:openrouter') === '2/50%' && !row('openrouter') && /38 of 50 requests/.test(row('cloud:openrouter').textContent));
  check('providers: quota and policy preserve the difference between partial and full backoff',
    /1 of 3 models ready.*1 quota-blocked/.test(row('cloud:openrouter')?.textContent ?? '')
    && /Provider in backoff.*2 quota-blocked/.test(row('cloud:zai')?.textContent ?? ''));
  check('providers: account backoff and quota remain visible',
    /account daily limit.*50 of 50 requests/.test(row('cloud:groq')?.textContent ?? '')
    && /groq \(whole provider\).*account daily limit/.test(p.q('[data-table=backoff]')[0]?.textContent ?? ''));
  check('providers: credential refusal remains visible without a retry deadline',
    /Credential refused.*1 of 50 requests/.test(row('cloud:nvidia')?.textContent ?? '')
    && !/nvidia \(whole provider\)/.test(p.q('[data-table=backoff]')[0]?.textContent ?? ''));
  check('providers: same-named local and cloud routes keep independent metrics and unknown cloud routes stay visible',
    counts('cloud:zai') === '1/0%' && counts('zai') === '1/100%' && counts('cloud:other') === '1/0%');
  clean('providers current bridge', p);
  p.close();
});

section(async () => {
  const feeds = allFeeds();
  const m = feeds.meter.data;
  Object.assign(m.cycle, { budget_usd: 50, spent_usd: 20, reserved_usd: 7 });
  const basis = (usage, reserve, unknown) => ({ usage_priced_usd: usage, reserve_booked_usd: reserve, unclassified_usd: unknown });
  m.cycle.charge_basis = { ...basis(12, 6, 3), adjustments_usd: -1 };
  const record = m.records[0];
  m.records = [
    { ...record, id: 1, label: 'complete', status: 'settled', cost_usd: 2 },
    { ...record, id: 2, label: 'incomplete', status: 'unpriced', cost_usd: 3 },
    { ...record, id: 3, label: 'open', status: 'batch-open', cost_usd: 0, t_end: null },
    { ...record, id: 4, label: 'ambiguous-batch', status: 'batch-settled', cost_usd: 5 },
    { ...record, id: 5, label: 'mixed-batch', status: 'batch-settled', cost_usd: 5.75, charge_basis: basis(1.25, 3.5, 1) },
    { ...record, id: 6, label: 'known-reserve', status: 'reserved', cost_usd: 0, reserved_usd: 4, t_end: null },
    { ...record, id: 7, label: 'legacy-disconnect', status: 'client_closed', cost_usd: 1 },
    { ...record, id: 8, label: 'legacy-stream-error', status: 'stream_error', cost_usd: 1 },
    { ...record, id: 9, label: 'current-disconnect', status: 'client_closed', cost_usd: 1, charge_basis: basis(0, 0, 1) },
  ];
  feeds.proxy = present({ v: 1, at: NOW, credentials: [] });
  const p = await open(feeds, 'http://localhost/#usage/calls', false,
    { configured: true, key_set: true, stopped: null });
  const booked = (label) => p.q('[data-table=records] tbody tr').find((r) => r.cells[2].textContent === label)?.cells[7].textContent;
  check('meter: booked charges, active reserves, and available budget are separate',
    /booked \$20\.00.*reserved \$7\.00.*left \$23\.00/.test(p.q('#budget')[0]?.textContent ?? ''));
  check('meter: aggregate amounts are labelled as booked charges',
    /booked/.test(p.q('[data-page-summary=usage]')[0]?.textContent ?? '')
    && /Booked charges by model/.test(p.q('[data-card=cost]')[0]?.textContent ?? ''));
  check('meter: show the basis of recorded amounts without inventing a per-request active reserve',
    /\$2\.00.*From reported usage/.test(booked('complete') ?? '')
    && /\$3\.00.*Booked at reserve/.test(booked('incomplete') ?? '')
    && booked('open') === 'Reserved'
    && booked('ambiguous-batch') === '$5.00');
  const basisSelector = '[aria-label="Booked charge breakdown"]';
  const cycleBreakdown = /Usage-priced \$12\.00.*Booked at reserve \$6\.00.*Unclassified \$3\.00.*Adjustments -\$1\.00/;
  check('meter: the billing cycle shows reported components and signed adjustments',
    cycleBreakdown.test(p.q('#budget ' + basisSelector)[0]?.textContent ?? ''));
  check('meter: a mixed batch shows amounts by basis and an open row shows its actual reserve',
    /\$5\.75.*Usage-priced \$1\.25.*Booked at reserve \$3\.50.*Unclassified \$1\.00/.test(booked('mixed-batch') ?? '')
    && booked('known-reserve') === 'Reserved $4.00');
  check('meter: ambiguous streamed costs use the producer basis when available',
    booked('legacy-disconnect') === '$1.00' && booked('legacy-stream-error') === '$1.00'
    && /\$1\.00.*Unclassified \$1\.00/.test(booked('current-disconnect') ?? ''));
  const scrollRegion = p.q('[role=region][aria-label="Request records"]')[0];
  scrollRegion?.focus();
  check('meter: the named records table can receive keyboard focus',
    p.doc.activeElement === scrollRegion && scrollRegion.querySelector('table')?.getAttribute('aria-label') === 'Metered request records');
  await p.tab('quota');
  check('meter: credits summary uses the same booked, reserved and available amounts',
    /\$23\.00.*booked \$20\.00.*reserved \$7\.00/.test(p.q('[data-summary=api-credits]')[0]?.textContent ?? ''));
  check('meter: the credits summary shows the same charge components',
    cycleBreakdown.test(p.q('[data-summary=api-credits] ' + basisSelector)[0]?.textContent ?? ''));
  clean('meter booked and reserved', p);
  p.close();
});

section(async () => {
  const p = await open(weeklyCodexFeeds(), 'http://localhost/#usage/calls');
  const card = p.q('[data-plan=codex]')[0];
  check('usage: the default page shows Codex subscription separately from spend',
    /Codex subscription/.test(card?.textContent ?? '') && !card.textContent.includes('$') && p.q('[data-card=cost]').length === 1);
  check('usage: weekly primary follows the window and does not imply a 5-hour reading',
    /Weekly.*13% used.*resets in/.test(p.q('[data-window="codex/week/primary"]')[0]?.textContent ?? '')
    && p.q('[data-window^="codex/5h/"]').length === 0
    && /5-hour reading unavailable/.test(p.q('[data-missing-window="codex/5h"]')[0]?.textContent ?? ''));
  clean('usage weekly Codex', p);
  p.close();

  const feeds = weeklyCodexFeeds('2026-11-17T05:00:30Z');
  feeds.meter = missing();
  const stale = await open(feeds, 'http://localhost/#usage/calls');
  check('usage: old subscription reading stays visible and is marked stale without the meter',
    /Stale reading 3h 00m old/.test(stale.q('[data-window="codex/week/primary"] [data-stale]')[0]?.textContent ?? '')
    && stale.q('[data-nodata=meter]').length === 1 && stale.q('[data-tile]').length === 0);
  clean('usage stale Codex', stale);
  stale.close();
});

// Touch swipes move between the open tab's pages as a tap on the page's button would: a swipe left
// (finger right to left) opens the next page, a swipe right the previous one, with no wrap.
section(async () => {
  const p = await open(allFeeds(), 'http://localhost/#proxy/routing');
  const w = p.dom.window;
  const at = () => w.location.hash + ' ' + p.q('[data-subnav=proxy] [aria-selected=true]').map((b) => b.textContent).join();
  const touch = (type, target, x, y, touches) => {
    const e = new w.Event(type, { bubbles: true });
    const point = { clientX: x, clientY: y, target };
    Object.defineProperties(e, { touches: { value: Array(touches).fill(point) }, changedTouches: { value: [point] } });
    target.dispatchEvent(e);
  };
  const swipe = async (dx, dy = 0, target = p.doc.getElementById('view')) => {
    touch('touchstart', target, 200, 300, 1);
    touch('touchend', target, 200 + dx, 300 + dy, 0);
    await new Promise((r) => setTimeout(r, 10));
  };
  await swipe(-120, 20);
  check('swipe left: the next page opens, selected, focused and drawn', at() === '#proxy/traffic Proxy traffic' && p.doc.activeElement?.dataset.tab === 'proxy-usage'
    && w.__aiConsole.S.tab === 'proxy-usage', at());
  await swipe(120, -20);
  check('swipe right: the previous page opens', at() === '#proxy/routing Routing' && p.doc.activeElement?.dataset.tab === 'routes', at());
  await swipe(120);
  check('swipe right on the first page: stays, no wrap', at() === '#proxy/routing Routing', at());
  p.doc.querySelector('[data-tab=request-tester]').click();
  await new Promise((r) => setTimeout(r, 10));
  await swipe(-120);
  check('swipe left on the last page: stays, no wrap', at() === '#proxy/tester Request tester', at());
  await p.tab('routes');
  await swipe(-90, 60);
  check('a mostly vertical gesture scrolls and changes no page', at() === '#proxy/routing Routing', at());
  await swipe(-30, 0);
  check('a short gesture changes no page', at() === '#proxy/routing Routing', at());
  const wide = p.doc.createElement('div');
  wide.style.overflowX = 'auto';
  let scrollWidth = 900;
  Object.defineProperties(wide, { scrollWidth: { get: () => scrollWidth }, clientWidth: { value: 340 } });
  const cell = wide.appendChild(p.doc.createElement('span'));
  p.doc.body.append(wide);
  await swipe(-120, 0, cell);
  check('a gesture that starts in a sideways-scrolling element changes no page', at() === '#proxy/routing Routing', at());
  scrollWidth = 340;
  await swipe(-120, 0, cell);
  check('an overflow box with nothing to scroll does not stop a swipe', at() === '#proxy/traffic Proxy traffic', at());
  await p.tab('routes');
  for (const [tag, type] of [['input', 'text'], ['textarea'], ['select'], ['input', 'range'], ['div']]) {
    const e = p.doc.createElement(tag);
    if (type) e.type = type;
    if (tag === 'div') e.setAttribute('contenteditable', 'true');
    p.doc.body.append(e);
    await swipe(-120, 0, e);
    check(`a gesture that starts in ${type ? tag + '[' + type + ']' : tag === 'div' ? 'contenteditable' : tag} changes no page`, at() === '#proxy/routing Routing', at());
  }
  touch('touchstart', p.doc.getElementById('view'), 200, 300, 2);
  touch('touchend', p.doc.getElementById('view'), 60, 300, 0);
  await new Promise((r) => setTimeout(r, 10));
  check('a two-finger gesture changes no page', at() === '#proxy/routing Routing', at());
  p.q('[data-main=health]')[0].click();
  await new Promise((r) => setTimeout(r, 10));
  await swipe(-120);
  check('swipe on another tab stays inside its pages', w.location.hash === '#health/drift', w.location.hash);
  check('swipe: the browser does not take a sideways swipe as back or forward', /html \{ overscroll-behavior-x: none; \}/.test(readFileSync(join(web, 'style.css'), 'utf8')));
  check('swipe: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// Scenario 2: nothing received yet.
section(async () => {
  const none = Object.fromEntries(Object.keys(allFeeds()).map((n) => [n, missing()]));
  const p = await open(none);
  check('no data: nothing is late or failing, so the notice stays hidden', notice(p) === '' && freshOf(p, 'projects')?.state === 'none' && freshOf(p, 'projects')?.width === '0%'
    && /nothing received yet/.test(freshOf(p, 'projects')?.label), JSON.stringify(freshOf(p, 'projects')) + notice(p));
  check('no data: no summary line while its feed has not arrived', p.q('[data-page-summary]').length === 0 && p.doc.getElementById('pagetop').hidden);
  await p.tab('usage');
  check('no data: budget strip says so', /Cycle budget: no data yet/.test(p.text()) && p.q('[data-page-summary]').length === 0);
  await p.tab('projects');
  check('no data: projects', p.q('[data-nodata=projects]').length === 1);
  await p.tab('questions');
  check('no data: questions', p.q('[data-nodata=projects]').length === 1);
  await p.tab('usage');
  check('no data: usage', p.q('[data-nodata=meter]').length === 1 && /No data yet/.test(p.q('[data-nodata=meter]')[0].textContent) && /has not been received/.test(p.q('[data-nodata=meter]')[0].textContent));
  check('no data: Codex subscription names the unavailable quota', /Codex subscription usage is unavailable/.test(p.q('[data-plan=codex] [data-nodata=quota]')[0]?.textContent ?? '') && p.q('[data-window]').length === 0);
  await p.tab('plans');
  check('no data: plans', p.q('[data-nodata=quota]').length === 1);
  await p.tab('harness');
  check('no data: harness shows unavailable', p.q('[data-harness=unavailable]').length === 1);
  await p.tab('routes');
  check('no data: routes', p.q('[data-nodata=routes]').length === 1 && p.q('[data-nodata=router]').length === 1);
  await p.tab('providers');
  check('no data: providers', p.q('[data-nodata=router]').length === 1 && p.q('[data-nodata=cloud]').length === 1 && p.q('[data-nodata=health]').length === 1);
  clean('no data', p);
  check('no data: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// Scenario 3: the router is unreachable and the harness cannot be read; one pushed feed is missing.
section(async () => {
  const feeds = allFeeds();
  feeds.router = { ...feeds.router, error: 'connection refused' };
  feeds.cloud = missing('connection refused');
  feeds.health = missing('connection refused');
  feeds.harness = missing('no SUPERVISOR_TOKEN');
  feeds.routes = missing();
  const p = await open(feeds);
  await p.tab('routes');
  check('failure: the notice names the router, its reason, its last reading and its tabs',
    /Router calls failed: connection refused; showing the last reading, 30s old\. On Proxy and Providers\./.test(notice(p)) && /Model hosts failed: connection refused; nothing read yet\. On Proxy and Providers\./.test(notice(p)), notice(p));
  check('failure: the notice counts what is wrong', /4 of 12 sources late or failing/.test(notice(p)) && p.q('#notice [data-notice]').length === 4, notice(p));
  check('failure: the router failure is said once, not again above the view', p.q('#view .banner').length === 0 && !/connection refused/.test(p.q('#view')[0].textContent), p.q('#view')[0].textContent.slice(0, 200));
  check('failure: the router indicator is failed and full', freshOf(p, 'router')?.state === 'bad' && freshOf(p, 'router')?.width === '100%' && freshOf(p, 'router')?.fill === 'f-bad');
  check('failure: the missing pushed feed is noted and the chart still draws', p.q('[data-nodata=routes]').length === 1 && p.q('[data-flow]').length >= 1);
  await p.tab('providers');
  check('failure: providers notes the missing cloud and hosts feeds', p.q('[data-nodata=cloud]').length === 1 && p.q('[data-nodata=health]').length === 1);
  check('failure: providers marks the broken feeds', freshOf(p, 'cloud')?.state === 'bad' && freshOf(p, 'health')?.state === 'bad');
  await p.tab('harness');
  check('failure: harness unavailable carries the reason', /no SUPERVISOR_TOKEN/.test(p.q('[data-harness=unavailable]')[0].textContent));
  check('failure: the harness indicator is failed', freshOf(p, 'harness')?.state === 'bad' && /failed: no SUPERVISOR_TOKEN/.test(freshOf(p, 'harness')?.label));
  clean('failure', p);
  check('failure: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// Scenario 4: hostile strings as names; a name must be text and nothing else.
section(async () => {
  const bad = ['constructor', '__proto__', 'toString', '<img src=x onerror="window.__pwned=1">'];
  const feeds = allFeeds();
  const meter = structuredClone(feeds.meter.data);
  meter.by_model = bad.map((model, i) => ({ model, requests: 5, tokens: 1000 * (i + 1), cost_usd: 1, share: 0.25 }));
  meter.hourly = bad.map((model, i) => ({ t: '2026-11-17T07:00:00Z', model, requests: 1, input_tokens: 100 * (i + 1), output_tokens: 10, cache_read: 0, cache_write: 0, cost_usd: 0.1 }));
  meter.records = bad.map((model, i) => ({ id: i, t: '2026-11-17T07:41:02Z', model, label: bad[3 - i], status: bad[i], input_tokens: 1 }));
  feeds.meter = present(meter);
  const routes = { v: 1, at: '2026-11-17T08:00:00Z', events: bad.map((route, i) => ({ id: 'h' + i, t: '2026-11-17T07:59:00Z', caller: bad[3 - i], route, model: bad[i], requested: bad[i], ok: i % 2 === 0, error: bad[i] })) };
  feeds.routes = present(routes);
  feeds.router = missing();
  const cloud = { enabled: bad, providers: Object.fromEntries(bad.map((n) => [n, { requests_today: 1, request_limit: 5 }])), models: Object.fromEntries(bad.map((n) => [n, { backoff_until: NOW_S + 600, backoff_why: n }])) };
  feeds.cloud = present({ ...cloud, at: '2026-11-17T08:00:20Z' });
  feeds.health = present({ hosts: bad.map((name) => ({ name, ready: true })), at: '2026-11-17T08:00:20Z' });
  feeds.quota = present({ v: 1, at: '2026-11-17T08:00:00Z', windows: bad.map((plan) => ({ plan, window: 'week', scope: plan, used_pct: 10, resets_at: '2026-11-23T00:00:00Z', length_s: 604800 })), errors: [] });
  const p = await open(feeds);
  for (const name of ['usage', 'plans', 'routes', 'providers']) {
    await p.tab(name);
    if (name === 'routes' || name === 'providers') p.doc.querySelector('[data-win="24h"]').click();
    check(`hostile: ${name} draws every name as text`, bad.every((n) => p.text().includes(n)) || name === 'plans' && p.text().includes('constructor'), p.text().slice(0, 200));
    check(`hostile: ${name} made no element from a name`, p.q('img').length === 0 && p.dom.window.__pwned === undefined);
    clean(`hostile ${name}`, p);
  }
  check('hostile: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// Scenario 5: wrong shapes reach the page; a view that cannot draw says so and the others still draw.
section(async () => {
  const feeds = allFeeds();
  feeds.cloud = present({ enabled: 'a', providers: { p: null }, models: { x: null }, at: '2026-11-17T08:00:20Z' });
  feeds.health = present({ hosts: [{ name: '' }, null], at: '2026-11-17T08:00:20Z' });
  feeds.quota = present({ v: 1, at: '2026-11-17T08:00:00Z', windows: [{ plan: '', window: 5, scope: null, used_pct: 'x', resets_at: 'soon', length_s: 0 }], errors: 'none' });
  const meter = structuredClone(feeds.meter.data);
  meter.records = null;
  meter.daily = [{ date: 7 }];
  feeds.meter = present(meter);
  feeds.routes = present({ v: 1, at: '2026-11-17T08:00:00Z', events: [{ id: 'x' }, null] });
  const p = await open(feeds);
  await p.tab('usage');
  check('shapes: usage keeps the cards that can draw', p.q('[data-card=cost]').length === 1 && p.q('[data-tile]').length === 4);
  check('shapes: usage names the cards that cannot', p.q('[data-error]').length >= 1, String(p.q('[data-error]').length));
  await p.tab('harness');
  check('shapes: health still shows the harness strip', p.q('[data-agent]').length === 2);
  await p.tab('routes');
  check('shapes: routes shows a view-level error or its own, not a blank page', p.text().length > 100);
  await p.tab('providers');
  check('shapes: providers does not blank', p.q('[data-error], [data-card]').length >= 1);
  await p.tab('usage');
  check('shapes: the header and tabs survive', p.q('[data-fresh]').length === 3 && p.q('.tabs[aria-label=Views] [data-main]').length === 6 && p.q('[data-subnav] [data-tab]').length === 21 && !p.q('[data-tab=reviews]').length);
  check('shapes: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// Scenario 5b: a pushed feed that cannot tell a call's result says so instead of counting it as neither.
section(async () => {
  const feeds = allFeeds();
  feeds.routes = present({ v: 1, at: '2026-11-17T08:00:20Z', events: [
    { id: 'u1', t: '2026-11-17T07:59:00Z', caller: 'delegate', route: 'claude', ok: null },
    { id: 'u2', t: '2026-11-17T07:59:30Z', caller: 'delegate', route: 'claude', ok: null }] });
  const p = await open(feeds);
  await p.tab('routes');
  p.doc.querySelector('[data-flow="delegate>claude"]').dispatchEvent(new p.doc.defaultView.Event('pointerenter'));
  const tip = p.doc.getElementById('tip').textContent;
  check('routes: calls with no reported result are counted and named in the tooltip',
    /Calls2Succeeded0Failed0Result not reported2/.test(tip) && /does not say whether these calls succeeded or failed/.test(tip), tip);
  check('routes: unknown-result tooltip has no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// Scenario 6: a feed dated ahead is shown as clock skew; events a little ahead still draw; ages are never negative.
section(async () => {
  const feeds = allFeeds();
  feeds.meter = { ...feeds.meter, skew_s: 240, age_s: 0 };
  feeds.routes = present({ v: 1, at: '2026-11-17T08:04:00Z', events: [{ id: 'f1', t: '2026-11-17T08:03:00Z', caller: 'delegate', route: 'claude', ok: true }] });
  feeds.routes.skew_s = 210; feeds.routes.age_s = 0;
  const p = await open(feeds);
  await p.tab('usage');
  check('skew: the skewed feed is failed with the clock skew', freshOf(p, 'meter')?.state === 'bad' && /clock skew, dated 4m 00s ahead/.test(freshOf(p, 'meter')?.label) && /API spend failed: clock skew/.test(notice(p)), JSON.stringify(freshOf(p, 'meter')));
  check('skew: an unskewed feed is not marked', freshOf(p, 'quota')?.state === 'ok');
  await p.tab('routes');
  check('skew: the skewed routes feed is marked on Proxy', freshOf(p, 'routes')?.state === 'bad');
  check('skew: no negative age', !/-\d/.test(p.q('[data-fresh]').map((e) => e.getAttribute('aria-label')).join(' ') + notice(p)), notice(p));
  await p.tab('routes');
  p.doc.querySelector('[data-win="5m"]').click();
  clean('skew', p);
  check('skew: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// Scenario 7: behind Home Assistant's ingress the page lives under a path prefix; every request must stay under it.
section(async () => {
  const prefix = '/api/hassio_ingress/TOKEN123/';
  const p = await open(allFeeds(), 'http://localhost' + prefix);
  check('ingress: the feed request is relative to the page path', p.fetched.length >= 1 && p.fetched.every((u) => u === prefix + 'api/feeds'), p.fetched.join(','));
  const urls = p.q('[src], [href], link, form').flatMap((e) => [e.getAttribute('src'), e.getAttribute('href'), e.getAttribute('action')]).filter(Boolean);
  check('ingress: no element points at an absolute path', urls.every((u) => !u.startsWith('/') && !/^[a-z]+:/i.test(u)), urls.join(','));
  await p.tab('plans');
  check('ingress: the page still draws', p.q('[data-plan]').length === 2);
  check('ingress: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// Scenario 8: the request records and the newest calls collapse to the newest 10; the choice is kept per list.
section(async () => {
  const mk = (i) => new Date(Date.parse('2026-11-17T07:00:00Z') + i * 60000).toISOString().replace('.000', '');
  const feeds = () => {
    const f = allFeeds();
    const rec = fx('meter.json').records[0];
    f.meter = present({ ...fx('meter.json'), records: Array.from({ length: 25 }, (_, i) => ({ ...rec, id: 1000 + i, t: mk(i), t_end: null, label: 'rec-' + String(i).padStart(2, '0') })) });
    f.routes = present({ v: 1, at: '2026-11-17T08:00:20Z', events: Array.from({ length: 25 }, (_, i) => ({ id: 'e' + i, t: mk(i), caller: 'delegate', route: 'claude', model: 'ev-' + String(i).padStart(2, '0'), ok: true })) });
    f.router = missing();
    return f;
  };
  const labels = (p, table, col) => p.q(`[data-table=${table}] tbody tr`).map((r) => r.children[col].textContent);
  const p = await open(feeds());
  const recs = () => labels(p, 'records', 2), evs = () => labels(p, 'events', 4);
  const ls = () => p.dom.window.localStorage;

  await p.tab('usage');
  check('records: collapsed by default to 10 rows', recs().length === 10, String(recs().length));
  check('records: the 10 are the newest, newest first', recs()[0] === 'rec-24' && recs()[9] === 'rec-15', recs().join());
  check('records: the toggle offers all 25', /Show all 25/.test(p.q('[data-expand=records]')[0].textContent) && p.q('[data-expand=records]')[0].getAttribute('aria-expanded') === 'false');
  check('records: the note counts the rows shown', /10 of 25 records/.test(p.q('[data-card=records] .sub')[0].textContent));
  p.q('[data-expand=records]')[0].click();
  check('records: expanded shows all 25', recs().length === 25 && recs()[24] === 'rec-00', String(recs().length));
  check('records: the toggle now collapses', /Show newest 10/.test(p.q('[data-expand=records]')[0].textContent) && p.q('[data-expand=records]')[0].getAttribute('aria-expanded') === 'true');
  check('records: the choice is kept in localStorage', ls().getItem('ai-console.open.records') === '1');
  p.doc.querySelector('[data-filter=label]').value = 'rec-0';
  p.doc.querySelector('[data-filter=label]').dispatchEvent(new p.dom.window.Event('input'));
  check('records: a filter leaving 10 rows hides the toggle', p.q('[data-table=records] tbody tr').length === 10 && p.q('[data-expand=records]')[0].hidden === true);
  p.doc.querySelector('[data-filter=label]').value = '';
  p.doc.querySelector('[data-filter=label]').dispatchEvent(new p.dom.window.Event('input'));
  p.q('[data-expand=records]')[0].click();
  check('records: collapsing returns to 10', recs().length === 10 && ls().getItem('ai-console.open.records') === '0');
  clean('records', p);

  await p.tab('routes');
  p.doc.querySelector('[data-win="24h"]').click();
  check('events: collapsed by default to 10 rows, newest first', evs().length === 10 && evs()[0] === 'ev-24' && evs()[9] === 'ev-15', evs().join());
  check('events: the toggle offers all 25 and the header counts 10 of 25', /Show all 25/.test(p.q('[data-expand=events]')[0].textContent) && /10 of 25 in the window/.test(p.q('[data-card=events] .sub')[0].textContent));
  p.q('[data-expand=events]')[0].click();
  check('events: expanded shows all 25', evs().length === 25 && evs()[24] === 'ev-00' && /25 of 25/.test(p.q('[data-card=events] .sub')[0].textContent), String(evs().length));
  check('events: the choice is kept apart from the records list', ls().getItem('ai-console.open.events') === '1' && ls().getItem('ai-console.open.records') === '0');
  p.q('[data-expand=events]')[0].click();
  check('events: collapsing returns to 10', evs().length === 10);
  p.q('[data-expand=events]')[0].click();
  clean('events', p);
  check('lists: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();

  const q = await open(feeds());
  q.dom.window.localStorage.setItem('ai-console.open.records', '1');
  q.dom.window.localStorage.setItem('ai-console.open.events', '1');
  await q.tab('usage');
  q.dom.window.dispatchEvent(new q.dom.window.Event('resize'));
  await new Promise((r) => setTimeout(r, 250));
  check('records: a kept expanded choice draws all rows', labels(q, 'records', 2).length === 25, String(labels(q, 'records', 2).length));
  await q.tab('routes');
  q.doc.querySelector('[data-win="24h"]').click();
  check('events: a kept expanded choice draws all rows', labels(q, 'events', 4).length === 25, String(labels(q, 'events', 4).length));
  q.close();

  const b = await open(feeds(), 'http://localhost/', true);
  await b.tab('usage');
  check('records: with storage blocked the list is collapsed and the page draws', labels(b, 'records', 2).length === 10 && b.errors.length === 0, b.errors.join('\n'));
  b.q('[data-expand=records]')[0]?.click();
  check('records: with storage blocked the toggle does not break the page', b.errors.length === 0 && b.q('[data-card=records]').length === 1, b.errors.join('\n'));
  b.close();
});

// The model proxy's Quota and Proxy usage pages, from the feeds the console builds (fixtures/proxy-feeds.json,
// which the Rust tests check against what the console makes of the proxy's answers).
const proxyFx = fx('proxy-feeds.json');
const ON = { configured: true, key_set: true, stopped: null };
function proxyFeeds() {
  const f = allFeeds();
  const stamp = { at: '2026-11-17T08:00:25Z' };
  f.proxy = present({ ...structuredClone(proxyFx.proxy), ...stamp });
  f.proxy_usage = { ...present({ ...structuredClone(proxyFx.proxy_usage), ...stamp }), events_total: 3, totals: structuredClone(proxyFx.proxy_usage_totals) };
  return f;
}
const row = (p, id) => p.q(`[data-cred="${id}"]`)[0];

// The Copilot quota as the proxy hands it on when a field is missing or the read failed.
section(async () => {
  const feeds = proxyFeeds();
  const quota = feeds.proxy.data.credentials.find((c) => c.id === 'copilot-main.json').copilot_quota;
  quota.snapshots.completions.remaining = null;
  quota.snapshots.premium_interactions = null;
  quota.reset_at = null;
  const p = await open(feeds, 'http://localhost/', false, ON);
  await p.tab('quota');
  const cop = (key) => row(p, 'copilot-main.json')?.querySelector(`[data-copilot="${key}"]`);
  check('copilot: a missing number is unreadable, never zero', cop('completions')?.dataset.reading === 'unreadable' && !/\b0 of/.test(cop('completions').textContent) && cop('completions').querySelector('.bar b')?.className === 'f-unk', cop('completions')?.textContent);
  check('copilot: a missing snapshot is unreadable', cop('premium_interactions')?.dataset.reading === 'unreadable' && /GitHub did not say/.test(cop('premium_interactions').textContent));
  check('copilot: a missing reset date says so', /reset date unreadable/.test(cop('chat')?.textContent ?? ''), cop('chat')?.textContent);
  clean('copilot unreadable', p);
  quota.error = 'GitHub answered HTTP 401: Bad credentials';
  const failed = await open(feeds, 'http://localhost/', false, ON);
  await failed.tab('quota');
  const cell = row(failed, 'copilot-main.json')?.querySelector('[data-copilot]');
  check('copilot: a failed read shows its reason and no numbers', cell?.dataset.copilot === 'error' && /read failed.*HTTP 401: Bad credentials/.test(cell.textContent) && !/of 200/.test(row(failed, 'copilot-main.json').textContent), cell?.textContent);
  clean('copilot error', failed);
});

// Scenario 9: the proxy is configured and read.
section(async () => {
  const p = await open(proxyFeeds(), 'http://localhost/', false, ON);
  await p.tab('providers');
  check('proxy: Providers adds the proxy logins to its strip', p.q('[data-fresh]').map((e) => e.dataset.fresh).join() === 'antigravity,meter,routes,router,cloud,health,proxy,proxy_usage' && freshOf(p, 'proxy')?.state === 'ok');
  await p.tab('routes');
  check('proxy: Proxy adds the proxy requests to its strip', p.q('[data-fresh]').map((e) => e.dataset.fresh).join() === 'routes,router,cloud,health,proxy,proxy_usage');
  await p.tab('quota');
  check('quota: a row per credential', p.q('[data-cred]').length === 7, String(p.q('[data-cred]').length));
  check('quota: count and loaded in the header', /7 credentials, 6 loaded/.test(p.q('[data-card=proxy-head]')[0].textContent), p.q('[data-card=proxy-head]')[0]?.textContent);
  check('quota: one over pace in the header', /1 over pace/.test(p.q('[data-card=proxy-head]')[0].textContent));
  check('quota: emails masked by default', !/main@example\.com|second@example\.net/.test(p.text()) && /m•••@e•••\.com/.test(p.text()));
  p.q('[data-emails]')[0].click();
  check('quota: the toggle shows the emails', /main@example\.com/.test(p.text()) && p.q('[data-emails]')[0].getAttribute('aria-pressed') === 'true');
  p.q('[data-emails]')[0].click();
  check('quota: and hides them again', !/main@example\.com/.test(p.text()));
  check('quota: provider tabs with counts', p.q('[data-ptab]').map((b) => b.dataset.ptab + ':' + b.querySelector('.n').textContent).join() === 'all:7,claude:2,codex:3,copilot:1,gemini:1', p.q('[data-ptab]').map((b) => b.textContent).join());
  check('quota: a summary per provider and the API credits from the meter', p.q('[data-summary]').map((e) => e.dataset.summary).join() === 'claude,codex,copilot,gemini,api-credits', p.q('[data-summary]').map((e) => e.dataset.summary).join());
  const codex = p.q('[data-summary=codex]')[0];
  check('quota: codex pools its binding limits (41 + 81 + 100 of 300)', codex.querySelector('[data-pooled]').dataset.pooled === '222' && /of 300%/.test(codex.textContent), codex.textContent);
  check('quota: cooldown and demotion are amber, on pace is green', fillNames(p, '[data-summary=codex] .seg b') === 'f-warn,f-ok,f-warn');
  themedBars('quota', p);
  check('quota: the segments follow the rows (lab, main, second)', [...codex.querySelectorAll('.seg span')].length === 3);
  check('quota: codex still routes to its subscription', codex.querySelector('[data-source]').dataset.source === 'subscription');
  check('quota: the pooled pace is shown', codex.querySelector('[data-pace]') !== null);
  check('quota: the next reset is relative and absolute', /next reset in 1h 54m · 11-17/.test(codex.textContent.replace(/\d\d:\d\d(?=\D|$)/g, (m) => m)), codex.textContent);
  check('quota: an unknown reading is striped and says unknown', row(p, 'gemini-main.json').querySelector('.bar b').className === 'f-unk' && /unknown/.test(row(p, 'gemini-main.json').querySelector('.pwin').textContent));
  check('quota: a window with no reset says so', /No reset pending/.test(row(p, 'gemini-main.json').textContent));
  check('quota: an unread credential says never read', /never read/.test(row(p, 'gemini-main.json').textContent));
  check('quota: the gemini summary is unknown, not empty', /unknown/.test(p.q('[data-summary=gemini]')[0].querySelector('.v').textContent) && p.q('[data-summary=gemini] .seg b')[0].className === 'f-unk');
  check('quota: a pace tick at the elapsed share', row(p, 'codex-main.json').querySelector('.bar .tick')?.style.left === '62%', row(p, 'codex-main.json').querySelector('.bar .tick')?.style.left);
  check('quota: provider summary segments mark the pace of their binding windows', codex.querySelector('.seg > span:nth-child(2) > .tick')?.style.left === '62%');
  check('quota: each window with percent, reset and pace', /5-hour/.test(row(p, 'codex-main.json').textContent) && /41%/.test(row(p, 'codex-main.json').textContent) && /pace 0\.86/.test(row(p, 'codex-main.json').textContent));
  check('quota: the age of a reading', /read 2m 35s ago from a response/.test(row(p, 'codex-main.json').textContent), row(p, 'codex-main.json').querySelector('.age')?.textContent);
  check('quota: pinned sessions from affinity', row(p, 'codex-main.json').querySelector('[data-sessions]').textContent === '4');
  check('quota: cache read from the usage history', row(p, 'codex-main.json').querySelector('[data-cache-read]').textContent === '18K', row(p, 'codex-main.json').querySelector('[data-cache-read]').textContent);
  check('quota: a limited credential shows its cooldown and reset', row(p, 'codex-lab.json').dataset.state === 'bad' && /cooling down/.test(row(p, 'codex-lab.json').textContent) && /until 11-17/.test(row(p, 'codex-lab.json').textContent) && /HTTP 429/.test(row(p, 'codex-lab.json').textContent));
  check('quota: an API key is not paced', /Not paced/.test(row(p, 'claude-apikey').textContent) && row(p, 'claude-apikey').dataset.state === 'ok');
  check('quota: plan badges', /pro/.test(row(p, 'codex-main.json').querySelector('.plan').textContent) && /plus/.test(row(p, 'codex-second.json').querySelector('.plan').textContent));
  const copilot = () => row(p, 'copilot-main.json');
  check('quota: a Copilot credential counts its routed and excluded models', copilot().querySelector('[data-routed]')?.textContent === '3' && copilot().querySelector('[data-excluded]')?.textContent === '3' && /models routed 3, excluded 3/.test(copilot().textContent), copilot()?.textContent);
  check('quota: the routed list starts closed and names each routed model',
    copilot().querySelector('details[data-list=routed]')?.open === false && [...copilot().querySelectorAll('[data-routed-list] li')].map((li) => li.textContent).join(' ') === 'claude-sonnet-4.5 gpt-5.1 gpt-5.1-codex', copilot()?.querySelector('[data-routed-list]')?.textContent);
  check('quota: the excluded list starts closed and names each model with its reason',
    copilot().querySelector('details[data-list=excluded]')?.open === false && copilot().querySelectorAll('[data-excluded-list] li').length === 3 && /gpt-4o-mini policy disabled · since 11-17/.test(copilot().querySelector('[data-model="gpt-4o-mini"]')?.textContent ?? ''), copilot()?.querySelector('[data-excluded-list]')?.textContent);
  check('quota: an excluded model with no known time has no since', !/since/.test(copilot().querySelector('[data-model="oswe-vscode"]')?.textContent ?? 'since') && /upstream refused the model \(HTTP 400\)/.test(copilot().textContent));
  check('quota: credentials without a model block show none', p.q('[data-models]').length === 1 && !row(p, 'codex-main.json').querySelector('[data-models]'));
  check('quota: a credential whose proxy sends no catalog state carries none', !copilot().querySelector('[data-catalog]'));
  const excludedList = copilot()?.querySelector('details[data-list=excluded]');
  if (excludedList) { excludedList.open = true; excludedList.dispatchEvent(new p.dom.window.Event('toggle')); }
  await p.tab('usage');
  await p.tab('quota');
  check('quota: an opened excluded list stays open across a redraw, the routed list closed', copilot().querySelector('details[data-list=excluded]')?.open === true && copilot().querySelector('details[data-list=routed]')?.open === false);
  check('quota: the proxy account field never reaches the page', !p.dom.serialize().includes('copilot-account-example'));
  const cop = (key) => copilot()?.querySelector(`[data-copilot="${key}"]`);
  check('quota: Copilot chat and completions are used of limit with the reset',
    /Chat0 of 200/.test(cop('chat')?.textContent ?? '') && /Completions6 of 2,000/.test(cop('completions')?.textContent ?? '') &&
    /resets in 13d 15h · /.test(cop('completions')?.textContent ?? '') && cop('completions')?.querySelector('.bar b')?.className === 'f-ok', cop('completions')?.textContent);
  check('quota: a zero premium entitlement is none on this plan, with no bar', /none on this plan/.test(cop('premium_interactions')?.textContent ?? '') && !cop('premium_interactions')?.querySelector('.bar'));
  check('quota: the Copilot row replaces the unknown usage placeholder', !copilot()?.querySelector('[data-pwin]'));
  p.q('[data-ptab=codex]')[0].click();
  check('quota: a provider tab keeps only its rows and summary', p.q('[data-cred]').length === 3 && p.q('[data-summary]').length === 1);
  p.q('[data-group=codex] .ghead')[0].click();
  check('quota: a group collapses', p.q('[data-cred]').length === 0 && p.q('[data-group=codex] .ghead')[0].getAttribute('aria-expanded') === 'false');
  p.q('[data-group=codex] .ghead')[0].click();
  p.q('[data-refresh="codex-main.json"]')[0].click();
  await new Promise((r) => setTimeout(r, 30));
  check('quota: Refresh posts the id as JSON to the console, relative to the page', p.posted.length === 1 && p.posted[0].path === '/api/proxy/refresh' && p.posted[0].type === 'application/json' && JSON.parse(p.posted[0].body).id === 'codex-main.json', JSON.stringify(p.posted));
  check('quota: the row says it was read', /read at/.test(row(p, 'codex-main.json').querySelector('[data-note]')?.textContent ?? ''));
  clean('quota', p);

  await p.tab('proxy-usage');
  check('proxy usage: last hour tiles', p.q('[data-tile]').length === 4 && /^2/.test(p.q('[data-tile=Requests] .v')[0].textContent));
  check('proxy usage: hit rate tile', /93%/.test(p.q('[data-tile=Cache]')[0].textContent), p.q('[data-tile=Cache]')[0].textContent);
  check('proxy usage: by credential, model and harness', p.q('[data-table=pu-credential] tbody tr').length === 2 && p.q('[data-table=pu-model] tbody tr').length === 2 && p.q('[data-table=pu-harness] tbody tr').length === 2);
  check('proxy usage: credentials by masked name', /c•••@e•••\.com|m•••@e•••\.com/.test(p.q('[data-table=pu-credential]')[0].textContent) && !/@example\.com/.test(p.q('[data-table=pu-credential]')[0].textContent.replace(/•••@e•••\.com/g, '')));
  check('proxy usage: two requests in the last hour', p.q('[data-table=proxy-records] tbody tr').length === 2);
  check('proxy usage: the client is its short tag', /k-[0-9a-f]{8}/.test(p.q('[data-table=proxy-records]')[0].textContent));
  p.q('[data-pwindow=day]')[0].click();
  check('proxy usage: the day has three, one failed with its reason', p.q('[data-table=proxy-records] tbody tr').length === 3 && /429 rate limited by the provider/.test(p.q('[data-table=proxy-records]')[0].textContent));
  check('proxy usage: request status and token-type splits use named fills',
    fillNames(p, '[data-tile=Requests] .seg b') === 'f-ok,f-bad' && fillNames(p, '[data-tile=Tokens] .seg b') === 'f-blue,f-pink');
  themedBars('proxy usage', p);
  check('proxy usage: the day has three harnesses', p.q('[data-table=pu-harness] tbody tr').length === 3);
  clean('proxy usage', p);
  check('proxy: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// Scenario 10: routing to API credits when every subscription of a provider is demoted.
section(async () => {
  const feeds = proxyFeeds();
  const creds = feeds.proxy.data.credentials;
  creds.find((c) => c.id === 'claude-main.json').pace.demoted = true;
  creds.find((c) => c.id === 'codex-main.json').pace.age_seconds = 3600;
  creds.find((c) => c.id === 'codex-second.json').status = 'error';
  const p = await open(feeds, 'http://localhost/', false, ON);
  await p.tab('quota');
  check('quota: a demoted subscription with an API key routes to API credits', p.q('[data-summary=claude] [data-source]')[0].dataset.source === 'API credits');
  check('quota: codex keeps its subscription', p.q('[data-summary=codex] [data-source]')[0].dataset.source === 'subscription');
  check('quota: stale readings are amber and a credential failure is red in both views',
    fillNames(p, '[data-summary=codex] .seg b') === 'f-warn,f-warn,f-bad'
    && row(p, 'codex-main.json').querySelector('.bar b').className === 'f-warn'
    && row(p, 'codex-second.json').querySelector('.bar b').className === 'f-bad');
  p.close();
});

// Scenario 11: a refresh the proxy refuses names the reason.
section(async () => {
  const p = await open(proxyFeeds(), 'http://localhost/', false, ON, { status: 502, body: { error: 'the provider refused the read (HTTP 403)' } });
  await p.tab('quota');
  p.q('[data-refresh="codex-main.json"]')[0].click();
  await new Promise((r) => setTimeout(r, 30));
  check('refresh failure: the row names the reason', /refresh failed: the provider refused the read/.test(row(p, 'codex-main.json').textContent));
  check('refresh failure: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// Scenario 12: proxy off, no key, refused key, not read yet.
section(async () => {
  function creditsWithoutProxy(name, p) {
    const cards = p.q('[data-summary=api-credits]');
    check(name + ': the meter balance stays visible once without proxy controls',
      cards.length === 1 && cards[0].textContent.includes('booked $20.43')
      && p.q('[data-cred],[data-ptab],[data-refresh]').length === 0);
  }
  const off = await open(allFeeds());
  for (const t of ['quota', 'proxy-usage']) {
    await off.tab(t);
    if (t === 'quota') creditsWithoutProxy('proxy off', off);
    check(`off: ${t} says the pages are off and names the option`, off.q('[data-proxy=off]').length === 1 && /cliproxy_url/.test(off.text()));
  }
  check('off: the strips leave out the proxy feeds', off.q('[data-fresh=proxy_usage]').length === 0 && off.q('[data-fresh=proxy]').length === 0 && off.q('[data-fresh]').length === 4);
  check('off: no script errors', off.errors.length === 0, off.errors.join('\n'));
  off.close();

  // The feeds as the server serves them with the key empty (fixtures/feeds-unset.json, which a server test keeps true).
  const unsetFx = fx('feeds-unset.json');
  const nokey = await open({ ...allFeeds(), proxy: unsetFx.feeds.proxy, proxy_usage: unsetFx.feeds.proxy_usage }, 'http://localhost/', false, unsetFx.cliproxy);
  await nokey.tab('quota');
  creditsWithoutProxy('no key', nokey);
  const unsetLine = /cliproxy_management_key is not set in the add-on options, so the model proxy is not called\. On Proxy and Providers\./;
  check('no key: the notice names the option once and the page says only that the proxy is not called', nokey.q('[data-proxy=nokey]').length === 1
    && unsetLine.test(notice(nokey)) && nokey.q('#notice [data-setting=cliproxy_management_key]').length === 1
    && nokey.q('#view .banner').length === 0 && !/cliproxy_management_key/.test(nokey.q('#view')[0].textContent), notice(nokey) + ' / ' + nokey.q('#view')[0].textContent);
  await nokey.tab('proxy-usage');
  check('no key: another page that needs the key does not repeat it', nokey.q('#view .banner').length === 0 && !/cliproxy_management_key/.test(nokey.q('#view')[0].textContent)
    && nokey.q('#notice [data-setting]').length === 1 && nokey.errors.length === 0, nokey.q('#view')[0].textContent);
  nokey.close();

  const why = 'the proxy refused the management key or this address (HTTP 401); proxy reads are stopped until the add-on restarts';
  const feeds = proxyFeeds();
  feeds.proxy.error = why; feeds.proxy_usage.error = why;
  const stopped = await open(feeds, 'http://localhost/', false, { configured: true, key_set: true, stopped: why });
  await stopped.tab('quota');
  check('stopped: the notice gives the reason with the last reading, and the page still draws', /Proxy logins and quotas failed: .*HTTP 401.*; showing the last reading/.test(notice(stopped))
    && stopped.q('[data-cred]').length === 7 && stopped.q('#view .banner').length === 0, notice(stopped));
  await stopped.tab('proxy-usage');
  check('stopped: usage is named in the same notice, not in a second banner', /Proxy requests failed: .*HTTP 401.*On Proxy and Providers\./.test(notice(stopped))
    && stopped.q('#view .banner').length === 0 && freshOf(stopped, 'proxy_usage')?.state === 'bad', notice(stopped));
  clean('stopped', stopped);
  stopped.close();

  const none = allFeeds();
  none.proxy = missing(); none.proxy_usage = missing();
  const unread = await open(none, 'http://localhost/', false, ON);
  await unread.tab('quota');
  creditsWithoutProxy('first reading pending', unread);
  check('not read yet: quota says no data', unread.q('[data-nodata=proxy]').length === 1);
  await unread.tab('proxy-usage');
  check('not read yet: usage says no data', unread.q('[data-nodata=proxy_usage]').length === 1);
  clean('not read yet', unread);
  check('not read yet: no script errors', unread.errors.length === 0, unread.errors.join('\n'));
  unread.close();

  none.meter = missing();
  const empty = await open(none, 'http://localhost/#providers/quotas');
  check('no meter or proxy: no invented credit card or account data',
    empty.q('[data-summary],[data-cred]').length === 0 && empty.q('[data-proxy=off]').length === 1);
  empty.close();
});

// A card whose only open step is blocked reads blocked, with the badge, on its card and under
// Blocked on the waiting card.
section(async () => {
  const feeds = allFeeds();
  const lab = feeds.projects.data.projects.find((c) => c.id === 'lab-switch');
  lab.state = 'blocked';
  const reason = 'Waiting for the <b>console cable</b>.';
  lab.state_reason = reason;
  const finished = feeds.projects.data.done.find((c) => c.id === 'gnome-snip');
  finished.state_reason = 'Do not show this old reason on a finished card.';
  lab.steps.find((step) => step.title === 'Write the switch config').status = 'done';
  const p = await open(feeds, 'http://localhost/#projects');
  const labCard = '[data-project-card="lab-switch"]';
  check('blocked card: a card with only a blocked step open has a Blocked badge and the note',
    p.q(labCard + '[data-project-state=blocked] h2 [data-project-badge=blocked]')[0]?.textContent === 'Blocked' &&
    /Flash the switch: Needs the console cable/.test(p.q(labCard + ' [data-project-note]')[0]?.textContent ?? '') &&
    /Flash the switch/.test(p.q('[data-blocked-list] [data-blocked="lab-switch"]')[0]?.textContent ?? '') && !p.q('[data-waiting-project="lab-switch"]').length, p.q(labCard)[0]?.textContent);
  const shownReason = p.q(labCard + ' [data-project-state-reason]')[0];
  check('blocked card: the manual reason appears as text on only the card that supplies it',
    shownReason?.textContent === reason && shownReason.children.length === 0 &&
    p.q('[data-project-state-reason]').length === 1 &&
    p.q('[data-done-project="gnome-snip"] [data-done-summary]')[0]?.textContent === finished.summary &&
    !p.q('[data-done-project="gnome-snip"]')[0]?.textContent.includes(finished.state_reason));
  delete lab.state_reason;
  p.dom.window.__aiConsole.apply(JSON.stringify({ now: NOW, feeds }));
  check('blocked card: a refreshed card drops its reason when the feed clears it',
    !p.q(labCard + ' [data-project-state-reason]').length);
  clean('blocked card', p);
  p.close();
});

// Resolution is measured from the last decision or completed run, never from the question's age.
section(async () => {
  const feeds = allFeeds();
  const data = feeds.projects.data;
  const old = new Date(Date.parse(NOW) - 9 * 86400000).toISOString();
  const recent = new Date(Date.parse(NOW) - 7 * 86400000 + 1000).toISOString();
  const base = { ...data.questions.find((q) => q.state === 'answered'), asked_at: old, project: 'archived' };
  const answer = { ...base.answer, at: old };
  const finished = { command: 'echo example', state: 'done', finished_at: Date.parse(recent) / 1000 };
  data.questions = [
    { ...base, qid: 'old-answer', answer },
    { ...base, qid: 'old-close', state: 'closed', closed_at: old, answer: null },
    { ...base, qid: 'closed-ready', state: 'closed', closed_at: old, answer: null, run: {command: 'echo test', state: 'ready'} },
    { ...base, qid: 'declined-ready', answer: {...answer, labels: ['Not now']}, run: {command: 'echo test', state: 'ready'} },
    { ...base, qid: 'open-ready', state: 'deferred', answer: null, run: {command: 'echo test', state: 'ready'}, project: 'current' },
    { ...base, qid: 'passkey-ready', answer, run: {command: 'echo test', root: true, state: 'ready'}, project: 'current' },
    { ...base, qid: 'manual', state: 'closed', closed_at: recent, answer: null, project: 'recent' },
    { ...base, qid: 'late-run', answer, run: finished, project: 'recent' },
    { ...base, qid: 'active-run', answer, run: {command: 'echo test', state: 'running'}, project: 'current' },
    { ...base, qid: 'unknown-date', state: 'closed', answer: null, project: 'current' },
    ...data.questions.filter((q) => ['open', 'deferred', 'oracle'].includes(q.state)).map((q) => ({ ...q, asked_at: old })),
  ];
  const p = await open(feeds, 'http://localhost/#questions');
  const visible = (id) => p.q('[data-question="' + id + '"]').length === 1;
  check('questions: unused local commands expire with closed or answered questions, live actions stay',
    !visible('closed-ready') && !visible('declined-ready') && visible('open-ready') && visible('passkey-ready'));
  check('questions: hide empty groups and old decisions, keep later results and unknown resolution dates',
    !visible('old-answer') && !visible('old-close') && !p.q('[data-question-group=archived]').length &&
    ['manual', 'late-run', 'active-run', 'unknown-date', 'q-open', 'q-deferred', 'q-7f3a'].every(visible));
  const C = p.dom.window.__aiConsole;
  C.S.skew += 1000;
  C.tick();
  check('questions: a clock tick ages out the group at seven days without another feed or deletion',
    !visible('manual') && !visible('late-run') && !p.q('[data-question-group=recent]').length &&
    ['active-run', 'unknown-date', 'q-open', 'q-deferred', 'q-7f3a'].every(visible) && C.S.feeds.projects.data.questions.length === 13);
  clean('question aging', p);
  p.close();

  // The Console can keep delivery results longer than a settled question stays on screen.
  const notice = (id, target) => ({ id, op: String(id).repeat(32), kind: 'answer', target, action: 'answer',
    state: 'answered', outcome: 'rejected', reason: 'question closed' });
  const ledger = { failed: [notice(1, 'old-answer'), notice(2, 'manual'), notice(3, 'active-run')],
    pending: [notice(4, 'old-close')] };
  const r = await open(feeds, 'http://localhost/#questions', false, undefined, undefined, null, ledger);
  const history = '[data-answer-history]';
  const q = (id) => r.q('[data-question="' + id + '"]');
  check('questions: past delivery errors do not keep old decisions on the board',
    !q('old-answer').length && r.q(history + ' details:not([open])').length === 1 &&
    /question closed/.test(r.q(history)[0]?.textContent) && !r.q('[data-oracle-results]').length);
  check('questions: keep syncing answers, live commands and recent failures with their cards',
    q('old-close').length === 1 && q('active-run').length === 1 && q('manual')[0]?.querySelector('[data-oracle-outcome]'));
  const clock = r.dom.window.__aiConsole;
  clock.S.skew += 1000;
  clock.tick();
  check('questions: aging moves only settled delivery notices into history on the same tick',
    !q('manual').length && q('active-run').length === 1 && r.q(history + ' [data-oracle-outcome]').length === 2);
  r.q(history + ' button')[0]?.click();
  check('questions: dismissing one old notice preserves the other and never submits a command',
    r.q(history + ' [data-oracle-outcome]').length === 1 && !r.posted.length && clock.S.feeds.projects.data.questions.length === 13);
  await r.tab('projects');
  check('projects: expired notices do not return in the active error banner',
    !/manual|old-answer/.test(r.q('[data-oracle-results]')[0]?.textContent ?? '') &&
    /active-run/.test(r.q('[data-oracle-results]')[0]?.textContent ?? ''));
  clean('question receipt aging', r);
  r.close();

  const byProject = await open(feeds, 'http://localhost/?project=archived#questions', false, undefined, undefined, null, ledger);
  check('questions: filtered history only shows notices for the selected project',
    byProject.q(history + ' [data-oracle-outcome]').length === 1 && /archived/.test(byProject.q(history)[0]?.textContent ?? '') &&
    !byProject.q('[data-question="old-answer"]').length && !byProject.q('[data-question="manual"]').length);
  clean('question history filter', byProject);
  byProject.close();
});
section(async () => {
  const feeds = allFeeds();
  const board = feeds.projects.data.projects;
  const plan = board.find((p) => p.id === 'decision-oracle').burn_to_finish;
  plan.antigravity_pct = [1, 2];
  const active = board.find((p) => p.id === 'hold');
  active.steps = [{ status: 'pending', title: 'Ready for pickup' }];
  const p = await open(feeds, 'http://localhost/#projects');
  check('projects: color a real Antigravity estimate and keep unstarted Active cards still',
    fillNames(p, '[data-project-card=decision-oracle] [data-basis] b') === 'f-burn-claude,f-burn-codex,f-burn-antigravity' &&
    p.q('[data-project-card=hold] [data-project-badge=active].working:not(.in-progress)').length === 1 &&
    fillNames(p, '[data-project-card=hold] [data-step-segment] b') === 'f-pending');
  clean('optional plan', p);
  p.close();
});

section(async () => {
  const feeds = allFeeds();
  const p = await open(feeds, 'http://localhost/#projects');
  const cards = () => p.q('[data-project-card]').map((el) => el.dataset.projectCard).sort().join();
  const all = cards();
  const input = p.q('#card-search')[0];
  const press = (el, key) => el.dispatchEvent(new p.dom.window.KeyboardEvent('keydown', { bubbles: true, key, cancelable: true }));
  const find = (text) => {
    input.value = text;
    input.dispatchEvent(new p.dom.window.Event('input', { bubbles: true }));
  };
  const scope = (name) => p.q('[data-card-scope="' + name + '"]')[0];
  const key = (name) => p.q('[data-project-card=decision-oracle] [data-step-count=' + name + ']')[0];
  check('projects: one legend for each progress color with a written count',
    key('working')?.textContent === '1 Running' && key('dependency')?.textContent === '1 Dependency' &&
    key('ok')?.textContent === '1 Done');
  input.focus();
  find('FLASH THE SWITCH');
  input.setSelectionRange(2, 8);
  p.dom.window.__aiConsole.render();
  check('projects: find a step across cards, preserve search focus, selection and query through redraw',
    cards() === 'lab-switch' && p.doc.activeElement === input && input.selectionStart === 2 && input.selectionEnd === 8 &&
    input.value === 'FLASH THE SWITCH' && scope('blocked')?.querySelector('.n')?.textContent === '1', cards());
  scope('dependency').click();
  check('projects: filter counts reflect the search, with a way back from zero results',
    !cards() && p.text().includes('No open projects match') && !p.q('[data-clear-filter]')[0]?.hidden);
  p.q('[data-clear-filter]')[0].click();
  check('projects: clear resets both filters and focuses the search field',
    cards() === all && input.value === '' && p.doc.activeElement === input && scope('all').getAttribute('aria-pressed') === 'true');
  find('Claude agent');
  check('projects: filter by worker', cards() === 'decision-oracle', cards());
  press(input, 'Escape');
  check('projects: Escape restores all cards without submitting a change', cards() === all && p.posted.length === 0);
  const row = p.q('[data-subnav=projects]')[0];
  const selected = () => row.querySelector('[role=tab][tabindex="0"][aria-selected=true]');
  press(selected(), 'ArrowRight');
  check('navigation: arrow keys move focus to the selected page and label its panel',
    selected()?.dataset.tab === 'questions' && selected() === p.doc.activeElement &&
    p.doc.getElementById(selected().getAttribute('aria-controls'))?.getAttribute('aria-labelledby') === selected().id);
  press(selected(), 'Home');
  check('navigation: Home selects Cards, one tab stop per tablist', selected()?.dataset.tab === 'projects' &&
    [row, p.q('nav.tabs')[0]].every((nav) => nav.querySelectorAll('[tabindex="0"]').length === 1));
  clean('project search and tab navigation', p);
  p.close();
});

// A step waiting for a blocked prerequisite keeps a distinct dependency color and its explanation;
// waiting for a pending or running one is ordinary order (checked on the decision-oracle card).
section(async () => {
  const feeds = allFeeds();
  const lab = feeds.projects.data.projects.find((c) => c.id === 'lab-switch');
  const flash = lab.steps.findIndex((step) => step.title === 'Flash the switch');
  const waitsOn = { project: 'lab-switch', id: flash, title: 'Flash the switch', status: 'blocked' };
  const base = feeds.projects.data.projects.find((c) => c.id === 'decision-oracle').steps.find((step) => step.title === 'Console page');
  lab.steps.push({ ...structuredClone(base), title: 'Mount the switch', depends_on: [waitsOn], blocked_by: [waitsOn] });
  const p = await open(feeds, 'http://localhost/#projects');
  const labCard = '[data-project-card="lab-switch"]';
  const mount = p.q(labCard + ' [data-step=pending]').find((e) => e.textContent.includes('Mount the switch'));
  check('stuck prerequisite: a dependent step keeps its pending status and its own dependency color',
    mount?.classList.contains('oracle-step-dependency') && mount.querySelector('[data-step-badge]')?.textContent === 'Dependency' &&
    mount.querySelector('[data-step-waiting-for]')?.textContent === 'Waiting for Flash the switch (blocked)', mount?.outerHTML);
  check('stuck prerequisite: the card and the waiting card name it beside the blocked step',
    p.q(labCard + ' [data-project-note]').map((e) => e.textContent).includes('Mount the switch: Waiting for Flash the switch (blocked)') &&
    p.q('[data-waiting]')[0]?.dataset.blockedSteps === '2' &&
    /Mount the switch \(Waiting for Flash the switch \(blocked\)\)/.test(p.q('[data-blocked-list]')[0]?.textContent ?? ''),
    p.q(labCard)[0]?.textContent);
  clean('stuck prerequisite', p);
});

section(async () => {
  const feeds = allFeeds();
  const project = feeds.projects.data.projects.find((c) => c.id === 'decision-oracle');
  project.steps[2].title = 'Codex adds Cancel';
  project.steps[2].worker = { kind: 'claude-agent', id: 'claude-7' };
  const p = await open(feeds, 'http://localhost/#projects');
  check('projects: a recorded worker is rendered independently of the title',
    p.q('[data-step-worker]')[0]?.textContent === 'Claude agent · claude-7' &&
    p.q('[data-project-workers]')[0]?.textContent === 'Workers: Claude agent' &&
    p.q('[data-step-worker]').length === 1 && p.q('[data-step-worker]')[0]?.closest('[hidden]') &&
    !p.q('[data-project-workers]')[0]?.closest('[hidden]'));
  p.close();
});

// The oracle's worker state shows on each step; a stalled step shows when its idle spell began, and a
// card with stalled steps is flagged. A feed without the fields renders as before.
section(async () => {
  const feeds = allFeeds();
  const p2 = (n) => String(n).padStart(2, '0');
  const localStamp = (ms) => { const d = new Date(ms); return p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds()); };
  const project = feeds.projects.data.projects.find((c) => c.id === 'decision-oracle');
  const states = ['ready', 'stalled', 'done', 'running', 'blocked', 'cancelled'];
  project.steps.forEach((step, i) => { step.worker_state = states[i % states.length]; });
  const stalledStep = project.steps[1];
  stalledStep.stalled = { since: '2026-11-27T03:30:00Z', alarm: null };
  project.stalled = 1;
  const p = await open(feeds, 'http://localhost/#projects');
  const card = '[data-project-card="decision-oracle"]';
  const rows = p.q(card + ' [data-step]');
  check('worker state: each step row shows its state and a stalled step shows when its idle spell began',
    rows[0]?.querySelector('[data-step-worker-state=ready]')?.textContent === 'Worker ready' &&
    rows[1]?.querySelector('[data-step-stalled]')?.textContent === 'Stalled since ' + localStamp(Date.parse(stalledStep.stalled.since)) &&
    p.q(card + ' [data-step-stalled]').length === 1, rows[1]?.textContent);
  check('worker state: a card with stalled steps carries the count as a flag',
    p.q(card + ' h2 [data-project-stalled]')[0]?.textContent === '1 stalled' &&
    p.q('[data-project-stalled]').length === 1, p.q(card + ' h2')[0]?.textContent);
  const alarmLine = card + ' [data-step-stall-notice]';
  check('a stalled step without an alarm makes no delivery claim', !p.q(alarmLine).length);
  const alarm = { at: '2026-11-27T05:30:01Z', notice: 'the idle alarm was not sent: <offline>' };
  stalledStep.stalled.alarm = alarm;
  p.dom.window.__aiConsole.apply(JSON.stringify({ now: NOW, feeds }));
  check('a failed stall notice shows its reason as text', p.q(alarmLine).length === 1 &&
    p.q(alarmLine)[0].textContent.includes(alarm.notice) && !p.q(alarmLine + ' offline').length);
  alarm.notice = null;
  p.dom.window.__aiConsole.apply(JSON.stringify({ now: NOW, feeds }));
  check('the same step shows when Duplex accepted its notice without implying a read',
    p.q(alarmLine).length === 1 && p.q(alarmLine)[0].textContent === 'Notice posted ' + localStamp(Date.parse(alarm.at)));
  project.stalled = 0;
  stalledStep.worker_state = 'running';
  delete stalledStep.stalled;
  p.dom.window.__aiConsole.apply(JSON.stringify({ now: NOW, feeds }));
  check('worker state: a refreshed card drops the flag and the mark when nothing is stalled',
    !p.q('[data-project-stalled]').length && !p.q('[data-step-stalled]').length && !p.q(alarmLine).length);
  clean('worker state', p);
  p.close();
});
section(async () => {
  const feeds = allFeeds();
  const p = await open(feeds, 'http://localhost/#projects');
  check('worker state: a feed without the fields shows no state, mark or flag',
    p.q('[data-project-card] [data-step]').length > 0 &&
    !p.q('[data-step-worker-state], [data-step-stalled], [data-project-stalled]').length);
  p.close();
});

// The board packs each column on its own: a card sits under the card above it in its column at the
// board's gap, whatever its neighbor's height, and goes under the shortest column (the left on a
// tie). jsdom has no layout, so the cards' heights and the board's tracks are given; the check reads
// back where the page put each card and redraws the board through Expand, as a click does.
section(async () => {
  const p = await open(allFeeds(), 'http://localhost/#projects');
  const w = p.dom.window;
  const heights = { 'decision-oracle': 1200, 'lab-switch': 300, 'house-notes': 500, hold: 200 };
  const realRect = w.HTMLElement.prototype.getBoundingClientRect;
  w.HTMLElement.prototype.getBoundingClientRect = function () {
    const height = heights[this.dataset.projectCard];
    return height == null ? realRect.call(this) : { top: 0, left: 0, right: 0, bottom: height, width: 0, height, x: 0, y: 0 };
  };
  const realStyle = w.getComputedStyle;
  let tracks = '600px 600px';
  w.getComputedStyle = (e, ...rest) => e.matches?.('[data-board]') ? { gridTemplateColumns: tracks, columnGap: '16px' } : realStyle(e, ...rest);
  const toggle = () => { p.q('[data-project-card="decision-oracle"] [data-step-toggle]')[0]?.click(); return new Promise((r) => setTimeout(r, 10)); };
  // Where each card sits: its column (by its left), its top and bottom, in DOM order.
  const placed = () => p.q('[data-project-card]').map((c) => ({ id: c.dataset.projectCard, left: c.style.left, top: parseFloat(c.style.top), bottom: parseFloat(c.style.top) + heights[c.dataset.projectCard] }));
  // The shortest-column rule replayed from the heights alone: the tops each card should have.
  const expected = (columns) => {
    const bottoms = Array(columns).fill(-16);
    return p.q('[data-project-card]').map((c) => {
      const column = bottoms.indexOf(Math.min(...bottoms));
      const top = bottoms[column] + 16;
      bottoms[column] = top + heights[c.dataset.projectCard];
      return top;
    });
  };
  const gaps = (cards) => cards.flatMap((c) => {
    const below = cards.filter((o) => o.left === c.left && o.top > c.top).sort((a, b) => a.top - b.top)[0];
    return below ? [below.top - c.bottom] : [];
  });
  const packed = (columns) => {
    const cards = placed();
    const lefts = new Set(cards.map((c) => c.left));
    return cards.length === 4 && lefts.size === columns && cards.every((c, i) => c.top === expected(columns)[i])
      && gaps(cards).every((g) => g === 16) && cards.every((c, i) => i === 0 || c.top >= cards[i - 1].top)
      && p.q('[data-board]')[0]?.style.height === Math.max(...cards.map((c) => c.bottom)) + 'px';
  };
  await toggle();
  check('board: in two columns each card sits at the gap under the card above it, under the shortest column', packed(2), JSON.stringify(placed()));
  check('board: the cards stay in priority order in the page, so tab order follows the board',
    p.q('[data-board] > [data-project-card]').map((c) => c.dataset.projectCard).join() === 'decision-oracle,lab-switch,house-notes,hold');
  heights['decision-oracle'] = 150;
  await toggle();
  check('board: a card that shrinks (collapsed) is packed again', packed(2), JSON.stringify(placed()));
  tracks = '358px';
  heights['decision-oracle'] = 1200;
  await toggle();
  check('board: one column on a narrow screen stacks the cards in order at the gap', packed(1), JSON.stringify(placed()));
  reconciled('board', p);
  clean('board', p);
  p.close();
});

// A pill shows only for a step an agent is working now: running, its worker not stalled and touched
// within the oracle's two-hour stall span. Neither an active card, a running control, an assigned
// worker nor a hand-set "working" model makes one.
section(async () => {
  const feeds = allFeeds();
  const cards = feeds.projects.data.projects;
  const minutesAgo = (m) => new Date(Date.parse(NOW) - m * 60000).toISOString();
  const project = cards.find((c) => c.id === 'decision-oracle');
  Object.assign(project.steps[2], { worker_state: 'running', active_at: minutesAgo(10) });
  Object.assign(project.steps[3], { status: 'running', blocked_by: [], worker: { kind: 'codex-subagent', id: 'codex-3' }, worker_state: 'running' });
  Object.assign(project.steps[1], { status: 'running', worker: { kind: 'codex-task', id: 'codex-1' }, worker_state: 'stalled' });
  // The live Security Watch card of 2026-12-02: active, control running, a Codex task assigned to a
  // blocked step, a hand-set "working" model and no step running.
  const watch = structuredClone(cards.find((c) => c.id === 'house-notes'));
  Object.assign(watch, { id: 'security-watch-backlog', title: 'Security Watch dependency follow-ups', state: 'active', control: 'running',
    models: [{ model: 'Codex subagent', role: 'Remaining Security Watch advisories', state: 'working' }],
    steps: [{ title: 'Close each group only when the next watch audit shows it resolved', status: 'pending', worker_state: 'ready' },
      { title: 'forge-review watch closes a fix request when its advisories drop', status: 'blocked', worker_state: 'blocked',
        note: 'Watch a resolved fix close its queued handoff', worker: { kind: 'codex-task', id: '01a225cd' } }] });
  cards.push(watch);
  const p = await open(feeds, 'http://localhost/#projects');
  const chips = (id) => p.q(`[data-project-card="${id}"] [data-step-chip]`);
  const text = (chip) => [...chip.childNodes].map((n) => n.textContent).join('|');
  const decision = chips('decision-oracle');
  check('step pills: two steps worked by different agents show two pills with kind and step, and a stalled one none',
    decision.length === 2 &&
    text(decision[0]) === 'Claude agent|Oracle skill|working' && text(decision[1]) === 'Codex subagent|Console page|working' &&
    decision.every((chip) => chip.classList.contains('working') && !chip.closest('[hidden]')),
    decision.map(text).join(' / '));
  const lab = chips('lab-switch');
  check('step pills: a running step with no recorded worker says Running without a kind',
    lab.length === 1 && text(lab[0]) === 'Running|Set up the switch|working', lab.map(text).join(' / '));
  check('step pills: a card with no running step shows none', !chips('house-notes').length && !chips('hold').length);
  // jsdom has no layout, so the one-line rule is checked in the rules that make it: the chip never wraps, the
  // kind and the state keep their width, the step truncates, and the full title is the tooltip only.
  const style = (node) => p.dom.window.getComputedStyle(node);
  const [kind, step, state] = [...decision[0].children];
  check('step pills: a chip is one line, its kind and state never shrink or wrap, its step truncates with an ellipsis',
    style(decision[0]).whiteSpace === 'nowrap' && style(decision[0]).maxWidth === '100%' &&
    style(kind).flexShrink === '0' && style(state).flexShrink === '0' && style(kind).flexGrow === '0' &&
    style(step).overflow === 'hidden' && style(step).textOverflow === 'ellipsis' && style(step).minWidth === '0px' && style(step).flexShrink === '1',
    [decision[0], kind, step, state].map((n) => style(n).whiteSpace + '/' + style(n).flexShrink + '/' + style(n).overflow + '/' + style(n).textOverflow).join(' ; '));
  check('step pills: the chip text is the kind, the step and the state, and the full step title is in the tooltip',
    decision[0].title === 'Oracle skill' && kind.textContent === 'Claude agent' && state.textContent === 'working' && !decision[0].textContent.includes('title'));
  const watchModel = p.q('[data-project-card="security-watch-backlog"] [data-model-state]');
  check('step pills: an active, running card with an assigned worker and a "working" model but no running step shows no working pill',
    p.q('[data-project-card="security-watch-backlog"]').length === 1 && !chips('security-watch-backlog').length &&
    watchModel.length === 1 && watchModel[0].dataset.modelState === 'idle' && text(watchModel[0]) === 'Codex subagent|Remaining Security Watch advisories|idle' &&
    !p.q('[data-project-card="security-watch-backlog"] .pill.working').some((n) => /working/i.test(n.textContent)),
    p.q('[data-project-card="security-watch-backlog"]')[0]?.textContent);
  // A model chip follows the worker chip: one line, the role truncates, the full text is the tooltip.
  const [mKind, mRole, mState] = [...watchModel[0].children];
  check('model chips: a chip is one line, its model and state never shrink or wrap, its role truncates with an ellipsis',
    style(watchModel[0]).whiteSpace === 'nowrap' && style(watchModel[0]).maxWidth === '100%' &&
    style(mKind).flexShrink === '0' && style(mState).flexShrink === '0' && style(mKind).whiteSpace === 'nowrap' &&
    style(mRole).overflow === 'hidden' && style(mRole).textOverflow === 'ellipsis' && style(mRole).minWidth === '0px' && style(mRole).flexShrink === '1',
    [watchModel[0], mKind, mRole, mState].map((n) => style(n).whiteSpace + '/' + style(n).flexShrink + '/' + style(n).overflow + '/' + style(n).textOverflow).join(' ; '));
  check('model chips: the chip sits in a box that may shrink, and the full model, role and state are the tooltip',
    style(watchModel[0].closest('.oracle-models-box')).minWidth === '0px' &&
    watchModel[0].title === 'Codex subagent · Remaining Security Watch advisories · idle' && mRole.textContent === 'Remaining Security Watch advisories' && mState.textContent === 'idle');
  check('step pills: a "working" model stays working on a card with a step being worked',
    p.q('[data-project-card="decision-oracle"] [data-model-state=working]').length === 1);
  Object.assign(project.steps[2], { active_at: minutesAgo(121) });
  p.dom.window.__aiConsole.apply(JSON.stringify({ now: NOW, feeds }));
  check('step pills: a step untouched past the stall span loses its pill though the feed still says running',
    chips('decision-oracle').map(text).join() === 'Codex subagent|Console page|working', chips('decision-oracle').map(text).join(' / '));
  clean('step pills', p);
  p.close();
});

// A running step's worker activity keeps it worked though its owner has not touched it, and the row
// says when the worker's log was last written and which log; the client takes the later of the two.
section(async () => {
  const feeds = allFeeds();
  const minutesAgo = (m) => new Date(Date.parse(NOW) - m * 60000).toISOString();
  const project = feeds.projects.data.projects.find((c) => c.id === 'decision-oracle');
  const step = project.steps[2];
  Object.assign(step, { worker_state: 'running', active_at: minutesAgo(180), activity: { at: minutesAgo(10), source: 'claude-agent log' } });
  const p = await open(feeds, 'http://localhost/#projects');
  const card = '[data-project-card="decision-oracle"]';
  const line = () => p.q(card + ' [data-step-activity]');
  const chip = () => p.q(card + ' [data-step-chip]');
  check('activity: a running step untouched for 3 h whose log was written 10 min ago shows the line and stays worked',
    line().length === 1 && line()[0].textContent === 'Last activity 10 min ago (claude-agent log)' &&
    line()[0].closest('[data-step]') && chip().length === 1, line()[0]?.textContent);
  step.activity.at = minutesAgo(180);
  p.dom.window.__aiConsole.apply(JSON.stringify({ now: NOW, feeds }));
  check('activity: a log as old as the touch lets the step go idle past the stall span',
    !chip().length && line()[0]?.textContent === 'Last activity 180 min ago (claude-agent log)', line()[0]?.textContent);
  step.activity = null;
  step.active_at = minutesAgo(10);
  p.dom.window.__aiConsole.apply(JSON.stringify({ now: NOW, feeds }));
  check('activity: with no worker log the touch alone decides and no line shows',
    !line().length && chip().length === 1);
  step.status = 'waiting';
  step.activity = { at: minutesAgo(1), source: 'claude-agent log' };
  p.dom.window.__aiConsole.apply(JSON.stringify({ now: NOW, feeds }));
  check('activity: a step that is not running shows no activity line', !line().length);
  clean('activity', p);
  p.close();
});

// A CLI from before step kinds sends burn with no counts: a zero then reads as no estimate.
section(async () => {
  const feeds = allFeeds();
  const oracle = feeds.projects.data.projects.find((c) => c.id === 'decision-oracle');
  oracle.burn_to_finish = { claude_pct: [0, 0], codex_pct: [0, 0], basis: 'estimate' };
  oracle.steps = oracle.steps.map(({ title, status }) => ({ title, status }));
  const p = await open(feeds, 'http://localhost/#projects');
  const plan = (id) => p.q(`[data-project-card="decision-oracle"] [data-burn-plan=${id}]`)[0];
  check('old CLI: a zero burn without step counts reads no estimate, not 0%',
    plan('claude')?.textContent === 'Claude no estimate' && plan('codex')?.textContent === 'Codex no estimate' &&
    p.q('[data-project-card="decision-oracle"] [data-burn-basis]')[0]?.textContent === 'No history yet', p.q('[data-project-card="decision-oracle"] [data-basis]')[0]?.textContent);
  clean('old CLI burn', p);
});

// Daily burn says what the oracle CLI says it rests on, and never calls a short history 24 h.
section(async () => {
  const feeds = allFeeds();
  const [claude, codex] = feeds.projects.data.plans;
  Object.assign(claude, { burn_pct_per_day: null, burn_basis: 'collecting', burn_window_h: 24 });
  Object.assign(codex, { burn_pct_per_day: 7.04, burn_basis: 'cycle_average', burn_window_h: 70, burn_span_h: 70.2 });
  let p = await open(feeds, 'http://localhost/#projects');
  const line = (id) => p.q(`[data-week=${id}] [data-burn-reading]`)[0];
  check('burn: collecting reads Collecting samples and a cycle average says it is an average since the reset',
    line('claude')?.textContent === 'Collecting samples for daily burn' && line('claude').dataset.burnReading === 'collecting' &&
    line('codex')?.textContent === 'Estimate: 7% per day, averaged over the 70.2 h since the weekly reset');
  clean('burn collecting', p);
  p.close();

  Object.assign(claude, { burn_basis: 'stale' });
  Object.assign(codex, { burn_basis: 'estimate', burn_window_h: 1, burn_span_h: 1.5, burn_pct_per_day: 6 });
  p = await open(feeds, 'http://localhost/#projects');
  check('burn: a stale reading is unavailable, and an estimate names its history, not 24 h',
    /unavailable: the latest reading is old/.test(line('claude')?.textContent) &&
    line('codex')?.textContent === 'Estimate: 6% per day from 1.5 h of history');
  p.close();

  // A CLI before burn_basis: a rate is a measurement over its window, null is unavailable.
  delete claude.burn_basis;
  delete codex.burn_basis;
  delete codex.burn_span_h;
  Object.assign(codex, { burn_window_h: 24 });
  p = await open(feeds, 'http://localhost/#projects');
  check('burn: a feed with no burn_basis keeps the old wording',
    line('claude')?.textContent === 'Daily burn unavailable' && line('codex')?.textContent === '6% per day over 24 h');
  p.close();
});

// The training-data drift check: current, failed, a missing report, a stale check and a stopped
// feed each read as themselves with the reason, and no feed reads as no data.
section(async () => {
  const states = [
    ['current', (d) => { d.report.status = 0; d.report.changes = []; d.report.stale_recorded = []; },
      (c) => c.querySelector('[data-drift=current]') && /Current/.test(c.textContent) && /Duplex 0\.13\.1/.test(c.textContent) && !c.querySelector('[data-drift-items]')],
    ['failed', (d) => { d.report.status = 2; d.report.error = 'tracegen exited 137 before completing the check'; },
      (c) => c.querySelector('[data-drift=failed]') && c.querySelector('[data-drift-reason]').textContent === 'tracegen exited 137 before completing the check' && c.querySelector('.badge.bad')],
    ['missing', (d) => { d.report = null; d.error = 'No such file or directory (os error 2)'; },
      (c) => c.querySelector('[data-drift=missing]') && /Report missing/.test(c.textContent) && c.querySelector('[data-drift-reason]').textContent === '~/.local/state/tracegen/drift-last.json: No such file or directory (os error 2)'],
    ['stale check', (d) => { d.report.status = 0; d.report.changes = []; d.report.stale_recorded = []; d.report.checked_at_unix -= 40 * 3600; },
      (c) => c.querySelector('[data-drift=current]') && c.querySelector('[data-drift-stale]') && /last check 1d 16h ago/.test(c.querySelector('[data-drift-stale-why]')?.textContent ?? '')],
  ];
  for (const [name, change, ok] of states) {
    const feeds = allFeeds();
    change(feeds.drift.data);
    const p = await open(feeds, 'http://localhost/#plans');
    await p.tab('drift');
    const c = p.q('[data-card=drift]')[0];
    check('drift: ' + name + ' reads as itself with its reason', c && ok(c), c?.textContent);
    clean('drift ' + name, p);
  }
  const stopped = allFeeds();
  stopped.drift.age_s = 3 * 3600;
  const q = await open(stopped, 'http://localhost/#health/drift');
  check('drift: a feed the producer stopped sending is stale and says so',
    /the drift feed is 3h 00m old/.test(q.q('[data-card=drift] [data-drift-stale-why]')[0]?.textContent ?? ''), q.q('[data-card=drift]')[0]?.textContent);
  clean('drift stopped', q);
  const none = allFeeds();
  none.drift = missing();
  const n = await open(none, 'http://localhost/#drift');
  check('drift: no feed reads as no data yet', n.q('[data-card=drift] [data-nodata=drift]').length === 1 && /drift feed has not been received/.test(n.q('[data-card=drift]')[0]?.textContent ?? ''), n.q('[data-card=drift]')[0]?.textContent);
  clean('drift none', n);
});

// The Copilot catalog: empty lists with no catalog state read as an unread catalog, not as zero
// routed models, and a catalog state the proxy sends is shown.
section(async () => {
  const unread = proxyFeeds();
  const cred = unread.proxy.data.credentials.find((c) => c.id === 'copilot-main.json');
  cred.models = { routed: [], excluded: [], catalog: null };
  const p = await open(unread, 'http://localhost/#quota', false, ON);
  const cell = () => row(p, 'copilot-main.json').querySelector('[data-models]');
  check('catalog: empty lists with no catalog state say the catalog is not read',
    /catalog not read/.test(cell()?.textContent ?? '') && !cell().querySelector('[data-routed]'), cell()?.textContent);
  p.close();
  const read = proxyFeeds();
  read.proxy.data.credentials.find((c) => c.id === 'copilot-main.json').models = { routed: [], excluded: [], catalog: 'expired' };
  const q = await open(read, 'http://localhost/#quota', false, ON);
  const shown = row(q, 'copilot-main.json').querySelector('[data-models]');
  check('catalog: a catalog state from the proxy is shown beside the counts',
    /models routed 0, excluded 0 · catalog expired/.test(shown?.textContent ?? '') && shown.querySelector('[data-catalog=expired]'), shown?.textContent);
  clean('catalog', q);
  check('catalog: no script errors', p.errors.length === 0 && q.errors.length === 0, [...p.errors, ...q.errors].join('\n'));
  q.close();
});

// Scenario 13: hostile names from the proxy are text.
section(async () => {
  const bad = '<img src=x onerror="window.__pwned=1">';
  const feeds = proxyFeeds();
  const c = feeds.proxy.data.credentials[1];
  c.email = bad; c.provider = bad; c.plan = bad; c.pace.windows[0].label = bad;
  feeds.proxy_usage.data.events[0].model = bad;
  const p = await open(feeds, 'http://localhost/', false, ON);
  for (const t of ['quota', 'proxy-usage']) {
    await p.tab(t);
    if (t === 'proxy-usage') p.q('[data-pwindow=day]')[0].click();
    check(`hostile proxy: ${t} made no element from a name`, p.q('img').length === 0 && p.dom.window.__pwned === undefined);
  }
  check('hostile proxy: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// Proxy management reads, ingress controls and stale edits.
section(async () => {
  let catalogReads = 0;
  const management = { writable: true, routes: {
    accounts: { providers: ['codex'], claude_subscription: false, accounts: [
      { id: 'demo-index', kind: 'subscription', provider: 'codex', account: 'a•••@e•••', plan: 'pro', status: 'active', removable: true },
      { kind: 'subscription', provider: 'codex', account: 'Cooling fixture', status: 'error', blocker: 'Cooling down', cooldowns: [{ reason: 'rate limited' }] },
      { kind: 'subscription', provider: 'codex', account: 'Demoted fixture', status: 'active', demoted: true },
      { kind: 'subscription', provider: 'codex', account: 'Failed fixture', status: 'error' },
      { kind: 'subscription', provider: 'codex', account: 'Unknown fixture' },
      { id: 'unread-index', kind: 'api_key', provider: 'xai', account: 'Unread fixture' },
    ] },
    keys: { keys: [{ id: 'k-12345678', harness: 'codex' }, { id: 'k-aaaaaaaa', harness: 'claude-code' }] },
    'models?account=demo-index': (answer) => {
      catalogReads++;
      return answer(200, { billing: 'free', models: [
        { id: 'antigravity-oauth/gemini-3-flash' }, { id: 'kimi-k28-instant', text_chat: true },
        { id: 'copilot/claude-haiku', claude_only: true }, { id: 'copilot/unavailable', blocker: 'Excluded by the account catalog' },
      ] });
    },
    'models?account=unread-index': (answer) => answer(502, { error: 'Could not read the catalog' }),
    config: { version: '"first"', data: { routing: {}, 'api-keys': { 'openai-compatibility': [
      { name: 'Bonsai', keys: [{ 'api-key': '__CONSOLE_SECRET_1_SET_27__' }], models: [] },
    ] } }, upstreams: ['openai-compatibility'], claude_subscription: false },
    'config?format=yaml': { version: '"first"', data: 'routing: {}', upstreams: ['openai-compatibility'], claude_subscription: false },
    'logs?level=&tail=80': { lines: ['[info ] proxy started'], files: [] },
    'test/model': { status: 200, latency_ms: 91, model: 'fixture-model', preview: 'Fixture reply' },
    'accounts/remove': { ok: true }, 'keys/revoke': { ok: true },
  } };
  const p = await open(allFeeds(), 'http://localhost/#accounts', false, undefined, undefined, management);
  check('accounts: Codex and the masked credential render, and the disabled Claude option is explained',
    /Codex.*a•••@e•••.*pro/i.test(p.text()) && /consumer terms/.test(p.text()), p.text());
  check('accounts: active login count and segments distinguish cooling, demotion, failure and unknown',
    /2 of 5 active logins/.test(p.text()) && fillNames(p, '[data-card=accounts] .seg b') === 'f-ok,f-warn,f-warn,f-bad,f-unk');
  themedBars('accounts', p);
  const row = (text) => () => p.q('.manage-row').find((r) => r.textContent.includes(text));
  await inPageConfirm('accounts: Remove', p, row('a•••@e•••'), 'Remove', 'remove', 'POST', 'accounts/remove');
  await p.tab('client-keys');
  check('client keys: fingerprint and harness are listed', /k-12345678.*codex/i.test(p.text()));
  await inPageConfirm('client keys: Revoke', p, row('k-12345678'), 'Revoke', 'revoke', 'POST', 'keys/revoke');
  await p.tab('api-keys');
  check('config: stored upstream key is write-only and shows its length',
    p.q('input[type=password]').some((input) => !input.value && /27 bytes/.test(input.placeholder)));
  check('config: API keys shows the upstreams alone', p.q('[data-card=upstream-config]').length === 1 && p.q('[data-card=routing-config], [data-card=proxy-config]').length === 0);
  await p.tab('config');
  check('config: Proxy settings leaves the upstreams to Providers and links there', p.q('[data-card=upstream-config]').length === 0 && p.q('[data-card=routing-config]').length === 1
    && p.q('[data-keys-elsewhere] a')[0]?.getAttribute('href') === '#providers/api-keys');
  p.q('.chips button').find((b) => b.textContent === 'Raw YAML').click();
  await new Promise((r) => setTimeout(r, 10));
  check('config: raw YAML mode loads the protected document', p.q('textarea')[0]?.value === 'routing: {}');
  check('config: the YAML editor has spellcheck off', p.q('textarea')[0]?.getAttribute('spellcheck') === 'false', p.q('textarea')[0]?.outerHTML.slice(0, 120));
  check('config: every enumerated attribute is a valid token', badAriaStates(p).length === 0, badAriaStates(p).slice(0, 3).join(' | '));
  management.routes['config?format=yaml'] = { ...management.routes['config?format=yaml'], version: '"next"', data: 'routing: {strategy: fill-first}' };
  management.routes['config/save'] = (answer) => answer(412, { error: 'stale' });
  p.q('button').find((b) => b.textContent === 'Save YAML').click();
  await new Promise((r) => setTimeout(r, 10));
  check('config: a stale edit reloads and displays the newest YAML',
    p.posted.some((r) => r.route === 'config/save' && r.body.version === '"first"')
    && p.q('textarea')[0]?.value === 'routing: {strategy: fill-first}' && /Another writer saved first/.test(p.text()));
  await p.tab('logs');
  check('logs: level and tail are selectable and the proxy lines render', p.q('select').length === 2 && /proxy started/.test(p.text()));
  await p.tab('request-tester');
  const model = p.q('[data-card=test-model]')[0];
  const [testerKey, testerAccount, testerPicker] = model.querySelectorAll('select');
  const testerId = model.querySelector('input');
  const select = (control, value) => { control.value = value; control.dispatchEvent(new p.dom.window.Event('change')); };
  check('tester: registry discovery waits for an account selection', catalogReads === 0 && testerPicker.disabled);
  select(testerKey, 'k-12345678');
  select(testerAccount, 'demo-index');
  await new Promise((r) => setTimeout(r, 10));
  const option = (id) => [...testerPicker.options].find((row) => row.value === id);
  check('tester: one read shows the exact route, text-only and excluded models without sending a prompt',
    catalogReads === 1 && !option('antigravity-oauth/gemini-3-flash')?.disabled && /Text chat only/.test(option('kimi-k28-instant')?.textContent)
    && option('copilot/unavailable')?.disabled && /Excluded/.test(option('copilot/unavailable')?.textContent)
    && !p.posted.some((r) => r.route === 'test/model'));
  check('tester: only the Claude Code key can select a known Claude route', option('copilot/claude-haiku')?.disabled);
  select(testerKey, 'k-aaaaaaaa');
  check('tester: changing harness enables the Claude model without a new catalog request', !option('copilot/claude-haiku')?.disabled && catalogReads === 1);
  select(testerPicker, 'copilot/claude-haiku');
  select(testerKey, 'k-12345678');
  check('tester: switching away from Claude Code clears the restricted model it selected', testerId.value === '');
  select(testerPicker, 'antigravity-oauth/gemini-3-flash');
  check('tester: choosing a registered model fills its exact ID without submitting', testerId.value === 'antigravity-oauth/gemini-3-flash'
    && !p.posted.some((r) => r.route === 'test/model'));
  select(testerAccount, 'unread-index');
  await new Promise((r) => setTimeout(r, 10));
  check('tester: an unavailable catalog leaves the typed field usable', /Could not read registered models/.test(model.textContent) && !testerId.disabled);
  testerId.value = 'fixture-alias';
  model.querySelector('textarea').value = 'Hello';
  model.querySelector('button').click();
  await new Promise((r) => setTimeout(r, 10));
  check('tester: a typed alias and selected key are sent and the response is shown', p.posted.some((r) => r.route === 'test/model' && r.body.key === 'k-12345678' && r.body.model === 'fixture-alias')
    && /HTTP 200.*91 ms.*fixture-model.*Fixture reply/.test(p.text()));
  check('management: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();

  management.writable = false;
  const lan = await open(allFeeds(), 'http://localhost/#client-keys', false, undefined, undefined, management);
  check('management: the LAN can read keys and sees disabled action controls',
    /Open AI Console through Home Assistant/.test(lan.text()) && lan.q('fieldset:disabled').length === 3, lan.text());
  await lan.tab('request-tester');
  const [lanKey, lanAccount, lanPicker] = lan.q('[data-card=test-model] select');
  lanAccount.value = 'demo-index';
  lanAccount.dispatchEvent(new lan.dom.window.Event('change'));
  await new Promise((r) => setTimeout(r, 10));
  check('tester: LAN discovery stays readable while sending requires ingress', lanKey.matches(':disabled')
    && !lanAccount.matches(':disabled') && !lanPicker.matches(':disabled') && lan.q('[data-card=test-model] button:disabled').length === 1
    && !lan.posted.length);
  lan.close();
});

// The Reviews pages: forge-review read through the console, the tiles from the reviews feed
// (fixtures/reviews-feed.json, which the Rust tests check against what the console builds from
// fixtures/forge-review.json, the live service's answers), and writes only through ingress.
const forgeReview = fx('forge-review.json');
const REVIEWS_ON = { configured: true, key_set: true, stopped: null };
const reviewFeeds = () => ({ ...allFeeds(), reviews: present({ ...fx('reviews-feed.json'), at: '2026-11-17T08:00:10Z' }) });
const settle = () => new Promise((r) => setTimeout(r, 20));
const sent = (p, method, route) => p.posted.find((r) => r.method === method && r.route === route);
const buttonIn = (el, title) => [...(el?.querySelectorAll('button') ?? [])].find((b) => b.textContent === title);
// The live answers, with the cases the live service has not met yet made from its own rows: a major
// off the changed lines (context), one dropped by a learning, an incomplete untriaged push, a
// candidate proposed from a dismissal, an opted-out repo, and advisories in the shape DESIGN.md gives.
function reviewStub(extra = {}) {
  const fixture = structuredClone(forgeReview);
  const real = fixture['/api/pushes/3'].findings[0];
  fixture['/api/pushes/3'].findings.push(
    { ...structuredClone(real), id: 90, line: 12, scope: 'context', snippet: 'rm -rf "$CACHE/$name"/*', triage: null },
    { ...structuredClone(real), id: 91, line: 20, state: 'dropped', state_reason: 'learning 1', learning: 1, severity: 'minor', triage: null });
  const incomplete = { ...structuredClone(fixture['/api/pushes'][0]), id: 10, outcome: 'incomplete', reason: 'semgrep did not complete', triage: 'untriaged' };
  fixture['/api/pushes'].push(incomplete);
  fixture['/api/pushes/10'] = { push: incomplete, threshold: 'major', findings: [], blocking: [], waivers: [],
    tools: [{ tool: 'semgrep', error: 'exit 2: rule parse error', disabled: false }, { tool: 'gitleaks', error: null, disabled: false }, { tool: 'ruff', error: null, disabled: true }] };
  Object.assign(fixture['/api/learnings'][0], { source_finding: 2, source_push: 3 });
  fixture['/api/repos'].find((r) => r.name === 'ha-ai-console').opt_out = true;
  fixture['/api/advisories'] = [
    { id: 5, advisory: 'RUSTSEC-2026-0187', repo: 'forge-review', package: 'hyper', version: '1.6.0', severity: 'major', state: 'fix-requested', first_seen: '2026-11-17T02:10:00Z' },
    { id: 4, advisory: 'PYSEC-2026-412', repo: 'ha-management', package: 'aiohttp', version: '3.12.1', severity: 'minor', state: 'open', first_seen: '2026-11-16T02:10:00Z' },
    { id: 3, advisory: 'GHSA-xxxx-2026', repo: 'forge-queue', package: 'tokio', version: '1.44.0', severity: 'minor', state: 'open', first_seen: '2026-11-15T02:10:00Z' },
    { id: 2, advisory: 'TEST-0002', repo: 'fixture', package: 'example', version: '1.0.0', severity: 'major', state: 'fixed', first_seen: '2026-11-14T02:10:00Z' },
    { id: 1, advisory: 'TEST-0001', repo: 'fixture', package: 'example', version: '1.0.0', severity: 'major', state: 'historical', first_seen: '2026-11-14T02:10:00Z', historical_sha256: 'a'.repeat(64) }];
  return { status: REVIEWS_ON, writable: true, fixture, answers: {}, read: [], ...extra };
}

// Scenario R1: configured and opened through ingress.
section(async () => {
  const stub = reviewStub();
  stub.answers['advisories?state=open'] = stub.fixture['/api/advisories'].filter((row) => row.state === 'open');
  const p = await open(reviewFeeds(), 'http://localhost/#reviews', false, undefined, undefined, null, {}, stub);
  await settle();
  check('reviews: the Security strip shows the reviews feed', p.q('[data-fresh]').map((e) => e.dataset.fresh).join() === 'reviews' && freshOf(p, 'reviews')?.state === 'ok');
  check('reviews: the old #reviews link opens Recent reviews inside Security Watch', p.q('[data-main=security]')[0]?.getAttribute('aria-selected') === 'true'
    && !p.q('[data-subnav=security]')[0].hidden && p.q('[data-subnav=security] [aria-selected=true]').map((b) => b.textContent).join() === 'Security watch' && p.q('#review-recent')[0]?.open
    && p.dom.window.location.hash === '#security/watch', p.dom.window.location.hash);
  const tile = (k) => p.q(`[data-review-tile=${k}] .figs > span`).map((d) => d.textContent).join(' ');
  check('reviews: four tiles from the live feed, once, above Security Watch', p.q('#pagetop [data-review-tile]').length === 4 && p.q('[data-review-tile]').length === 4 && tile('blocking') === '0open 0repos'
    && tile('minor') === '1open 1repos' && tile('learnings') === '1to approve 2active' && /Not available yet/.test(p.q('[data-review-tile=security]')[0]?.textContent),
    ['blocking', 'minor', 'learnings', 'security'].map(tile).join(' | '));
  check('reviews: a missing advisory count leaves the tiles usable',
    p.q('[data-page-summary]').length === 0 && !p.doc.getElementById('pagetop').hidden);
  p.q('[data-review-tile=learnings]')[0].click();
  await settle();
  check('reviews: the summary tiles are not repeated above the other pages', p.q('[data-review-tile]').length === 0 && p.q('[data-page-summary=review-learnings]')[0]?.textContent === '1 candidate to approve',
    p.q('#pagetop')[0].textContent);
  await p.tab('review-security');
  await settle();
  check('reviews: opening Watch directly keeps recent reviews collapsed', !p.q('#review-recent')[0]?.open && p.q('[data-review-tile]').length === 4);
  p.q('#review-recent summary')[0].click();
  await settle();
  const pill = (id) => p.q(`[data-push="${id}"] [data-outcome]`).map((e) => e.dataset.outcome + ':' + e.className.replace('pill ', '')).join();
  check('reviews: pushes list with an outcome pill each', p.q('[data-push]').length === 10, String(p.q('[data-push]').length));
  const repoChoices = [...p.q('[data-review-filter=repo]')[0].options].map((o) => o.value).join();
  check('reviews: the repo filter lists forge-review\'s repos, pushed or not', repoChoices === ',artifactsmmo,forge-queue,forge-review,ha-ai-console,ha-management', repoChoices);
  check('reviews: outcomes are pills in their tones', pill(9) === 'passed:ok' && pill(3) === 'blocked:bad' && pill(10) === 'incomplete:bad,untriaged:warn', [9, 3, 10].map(pill).join(' / '));
  check('reviews: the newest push is open with no findings', p.q('[data-card=review-push]').length === 1 && /No findings/.test(p.q('[data-card=review-push]')[0].textContent));
  p.q('[data-push="3"] button')[0].click();
  await settle();
  const card = () => p.q('[data-card=review-push]')[0];
  check('reviews: a blocked push shows its findings, the dropped one folded', p.q('[data-card=review-push] > [data-finding]').length === 2
    && p.q('[data-card=review-push] details [data-finding]').length === 1, card()?.textContent);
  check('reviews: a context finding is marked and never offers a waiver', p.q('[data-finding="90"][data-scope=context] [data-context]').length === 1
    && /not blocking/.test(p.q('[data-finding="90"]')[0]?.textContent) && p.q('[data-finding="2"][data-scope=change] [data-context]').length === 0
    && /never blocking/.test(card()?.textContent));
  check('reviews: only blocking findings offer a waiver', p.q('[data-finding]').filter((f) => buttonIn(f, 'Waive for this push…')).map((f) => f.dataset.finding).join() === '2');
  check('reviews: the tool severity and the triage raise show', /shellcheck rated it minor/.test(p.q('[data-finding="2"]')[0]?.textContent)
    && /Bonsai \(raise\): If \$name is empty/.test(p.text()) && p.q('[data-finding="2"] pre')[0]?.textContent.includes('rm -rf'));
  check('reviews: a dropped finding names its learning', /learning 1/.test(p.q('[data-finding="91"]')[0]?.textContent));
  check('reviews: no token or forge-review address reaches a read', stub.read.every((r) => !/token|8789/.test(r.route)));
  buttonIn(p.q('[data-finding="2"]')[0], 'Mark fixed').click();
  await settle();
  check('reviews: Mark fixed posts to the finding', !!sent(p, 'POST', 'findings/2/fixed'), JSON.stringify(p.posted));
  buttonIn(p.q('[data-finding="90"]')[0], 'Dismiss…').click();
  const reason = p.q('[data-finding="90"] input[type=text]')[0];
  reason.value = 'the cache path is always set';
  buttonIn(p.q('[data-finding="90"]')[0], 'Send').click();
  await settle();
  check('reviews: Dismiss sends its reason', sent(p, 'POST', 'findings/90/dismiss')?.body.reason === 'the cache path is always set', JSON.stringify(p.posted));
  buttonIn(p.q('[data-finding="2"]')[0], 'Waive for this push…').click();
  p.q('[data-finding="2"] input[type=text]')[0].value = 'test seed, reverted';
  buttonIn(p.q('[data-finding="2"]')[0], 'Send').click();
  await settle();
  const waiver = sent(p, 'POST', 'waivers')?.body;
  check('reviews: a waiver names the push and the fingerprint', waiver?.push === 3 && waiver.fingerprint === forgeReview['/api/pushes/3'].findings[0].fingerprint && waiver.text === 'test seed, reverted', JSON.stringify(waiver));
  buttonIn(card(), 'Raw output').click();
  await settle();
  buttonIn(card(), 'shellcheck').click();
  await settle();
  check('reviews: a tool\'s raw output opens', p.q('[data-raw=shellcheck]')[0]?.textContent === forgeReview['/api/pushes/3/raw/shellcheck']);
  // An ingress or proxy error page is text, not JSON; a route forge-review lacks stays unavailable.
  stub.answers['pushes/3/raw/gitleaks'] = () => ({ ok: false, status: 502, text: async () => '<html>Bad gateway</html>' });
  buttonIn(card(), 'gitleaks').click();
  await settle();
  check('reviews: a raw output that failed with a text page says its HTTP status', /HTTP 502/.test(card()?.textContent) && !/JSON|Unexpected/.test(card()?.textContent), card()?.textContent);
  buttonIn(card(), 'semgrep').click();
  await settle();
  check('reviews: a raw output forge-review does not offer says so', p.q('[data-card=review-push] [data-review-unavailable]').length === 1);
  p.q('[data-push="10"] button')[0].click();
  await settle();
  check('reviews: an incomplete push is red with its reasons', /Incomplete: semgrep did not complete/.test(p.q('[data-incomplete]')[0]?.textContent ?? '')
    && /rule parse error/.test(p.q('[data-incomplete]')[0]?.textContent ?? ''));
  buttonIn(card(), 'Raw output').click();
  await settle();
  check('reviews: a switched-off tool has no raw output to open', buttonIn(card(), 'ruff')?.disabled === true && buttonIn(card(), 'gitleaks')?.disabled === false);
  p.q('[data-review-filter=outcome]')[0].value = 'blocked';
  p.q('[data-review-filter=outcome]')[0].dispatchEvent(new p.dom.window.Event('change'));
  await settle();
  check('reviews: the outcome filter reaches forge-review', stub.read.some((r) => r.route === 'pushes?limit=50&outcome=blocked'), stub.read.map((r) => r.route).join());
  clean('reviews pushes', p);

  await p.tab('review-learnings');
  await settle();
  check('learnings: the top tab stays selected on a Security page', p.q('[data-main=security]')[0]?.getAttribute('aria-selected') === 'true');
  const candidates = p.q('[data-card=review-candidates] [data-learning]');
  check('learnings: the candidate with its scope, match and origin', candidates.length === 1
    && /path forge-review\/tools\/\*\.sh · shellcheck SC2115 · From finding 2 of push 3/.test(candidates[0].textContent), candidates[0]?.textContent);
  check('learnings: a rule match shows its tool and rule, not a fingerprint', !candidates[0].querySelector('label:not([hidden]) input[maxlength="32"]')
    && candidates[0].querySelector('input[value=SC2115]')?.closest('label')?.hidden === false);
  check('learnings: the candidate headline uses the plain-English description',
    candidates[0].querySelector('h4').textContent.includes('Ignore warnings for guarded cleanup in tests')
    && !candidates[0].querySelector('h4').textContent.includes('STATE_DIR')
    && candidates[0].querySelector('textarea').value.includes('STATE_DIR'));
  buttonIn(candidates[0], 'Approve').click();
  await settle();
  check('learnings: Approve posts', !!sent(p, 'POST', 'learnings/1/approve'));
  const fresh = p.q('[data-card=review-candidates] [data-learning="1"]')[0];
  fresh.querySelector('input[placeholder*="repo/path glob"]').value = 'forge-review/tools/clean.sh';
  fresh.querySelector('input[maxlength="200"]').value = '  Ignore warnings for guarded cleanup  ';
  buttonIn(fresh, 'Save edits').click();
  await settle();
  const edit = sent(p, 'PATCH', 'learnings/1')?.body;
  check('learnings: Save edits patches scope, match, effect and text in forge-review\'s shape', JSON.stringify(edit) === JSON.stringify({
    scope: { kind: 'path', value: 'forge-review/tools/clean.sh' }, match: { kind: 'rule', tool: 'shellcheck', rule_id: 'SC2115' },
    effect: 'suppress', text: forgeReview['/api/learnings'][0].text, description: 'Ignore warnings for guarded cleanup' }), JSON.stringify(edit));
  const active = () => p.q('[data-card=review-learnings] tr[data-learning]');
  check('learnings: active learnings listed with scope, match and hits', active().length === 2
    && /language shell/.test(active()[0].textContent) && /reviewers only/.test(active()[1].textContent) && /global/.test(active()[1].textContent));
  check('learnings: active rules keep the technical text in closed details',
    active()[0].firstElementChild.firstChild.textContent === 'Flag unsafe cleanup in shell scripts'
    && active()[0].querySelector('details:not([open])')?.textContent.includes('rm -rf')
    && active()[1].firstElementChild.firstChild.textContent === 'Keep this guidance in mind during reviews');
  check('learnings: a rejected learning is in neither list', p.q('[data-learning="4"]').length === 0);
  const search = p.q('[data-card=review-learnings] input[type=search]')[0];
  search.value = 'vault';
  search.dispatchEvent(new p.dom.window.Event('input'));
  check('learnings: search narrows the list', active().length === 1 && active()[0].dataset.learning === '3');
  search.value = 'unsafe cleanup';
  search.dispatchEvent(new p.dom.window.Event('input'));
  check('learnings: search includes the plain-English description', active().length === 1 && active()[0].dataset.learning === '2');
  const add = p.q('[data-card=review-learnings] details').find((el) => el.querySelector('summary').textContent === 'Add learning');
  // Scope, match, tool and effect, in that order.
  const picks = add.querySelectorAll('select');
  check('learnings: the add form picks scope, match, tool and effect', picks.length === 4, String(picks.length));
  const pick = (i, value) => { if (!picks[i]) return; picks[i].value = value; picks[i].dispatchEvent(new p.dom.window.Event('change')); };
  pick(0, 'global');
  pick(1, 'none');
  pick(3, 'note');
  add.querySelector('textarea').value = 'Prefer Rust for new code.';
  add.querySelector('input[maxlength="200"]').value = 'Use Rust for new code';
  buttonIn(add, 'Add learning').click();
  await settle();
  check('learnings: a reviewer-only note is added with an empty global scope', JSON.stringify(sent(p, 'POST', 'learnings')?.body) === JSON.stringify({
    scope: { kind: 'global', value: '' }, match: { kind: 'none' }, effect: 'note', text: 'Prefer Rust for new code.', description: 'Use Rust for new code' }), JSON.stringify(sent(p, 'POST', 'learnings')?.body));
  clean('reviews learnings', p);

  await p.tab('review-rules');
  await settle();
  check('rules: path instructions and repos', p.q('[data-path]').length === 2 && p.q('[data-repo]').length === 5);
  check('rules: a path instruction names its repos, or all repos', /ha-\*/.test(p.q('[data-path="1"] h4')[0]?.textContent) && /all repos/.test(p.q('[data-path="2"] h4')[0]?.textContent));
  check('rules: an opted-out repo cannot be covered', p.q('[data-repo=ha-ai-console] input[type=checkbox]')[0]?.disabled === true);
  buttonIn(p.q('[data-path="1"]')[0], 'Edit').click();
  const reposBox = p.q('[data-path="1"] input[type=text]')[1];
  if (reposBox) reposBox.value = 'ha-*, forge-review';
  buttonIn(p.q('[data-path="1"]')[0], 'Save').click();
  await settle();
  check('rules: a path instruction saves its repos as a list', JSON.stringify(sent(p, 'PATCH', 'paths/1')?.body?.repos) === '["ha-*","forge-review"]', JSON.stringify(sent(p, 'PATCH', 'paths/1')?.body));
  const cover = p.q('[data-repo=forge-queue] input[type=checkbox]')[0];
  cover.checked = false;
  cover.dispatchEvent(new p.dom.window.Event('change'));
  await settle();
  check('rules: covering a repo patches it', JSON.stringify(sent(p, 'PATCH', 'repos')?.body) === '{"name":"forge-queue","covered":false}', JSON.stringify(p.posted.at(-1)));
  const pathOne = () => p.q('[data-path="1"]')[0];
  await inPageConfirm('rules: Delete path instruction', p, pathOne, 'Delete', 'delete', 'DELETE', 'paths/1');
  // Left open, the question closes by itself after about ten seconds and sends nothing.
  const timers = [];
  const realTimeout = p.dom.window.setTimeout;
  p.dom.window.setTimeout = (fn, ms, ...rest) => (ms >= 5000 && ms <= 20000 ? timers.push([fn, ms]) : realTimeout.call(p.dom.window, fn, ms, ...rest));
  const beforeTimeout = p.posted.length;
  buttonIn(pathOne(), 'Delete').click();
  p.dom.window.setTimeout = realTimeout;
  const asked = !!buttonIn(pathOne(), 'Confirm delete');
  timers.forEach(([fn]) => fn());
  check('rules: an unanswered Delete closes after about ten seconds and sends nothing', asked && timers.length === 1 && timers[0][1] >= 9000
    && timers[0][1] <= 11000 && !!buttonIn(pathOne(), 'Delete') && !buttonIn(pathOne(), 'Confirm delete') && p.posted.length === beforeTimeout,
    JSON.stringify(timers.map(([, ms]) => ms)));
  clean('reviews rules', p);

  await p.tab('review-security');
  await settle();
  const advisoryState = () => p.q('[data-card=review-security] select')[0];
  const selectAdvisoryState = async (state) => {
    const pick = advisoryState();
    pick.value = state;
    pick.dispatchEvent(new p.dom.window.Event('change'));
    await settle();
  };
  const advisoryIds = () => p.q('[data-advisory]').map((row) => row.dataset.advisory).join();
  const historicalLabel = () => p.q('[data-advisory="1"] [data-l=State]')[0]?.textContent;
  check('security: the default agrees with the tile, including outstanding fix requests',
    advisoryState()?.value === 'active' && advisoryIds() === '5,4,3', advisoryIds());
  await selectAdvisoryState('open');
  check('security: select only open advisories without a fix request',
    stub.read.at(-1)?.route === 'advisories?state=open' && advisoryIds() === '4,3');
  await selectAdvisoryState('historical');
  check('security: Historical shows only historical advisories', advisoryState()?.value === 'historical' &&
    advisoryIds() === '1' && historicalLabel() === 'Historical');
  p.q('[data-review-tile=security]')[0].click();
  await settle();
  check('security: the overview opens exactly the outstanding items after a different filter',
    advisoryState()?.value === 'active' && advisoryIds() === '5,4,3' && p.doc.activeElement === advisoryState());
  await selectAdvisoryState('');
  check('security: All includes historical advisories', advisoryState()?.value === '' &&
    advisoryIds() === '5,4,3,2,1' && historicalLabel() === 'Historical');
  stub.fixture['/api/advisories'] = stub.fixture['/api/advisories'].filter((row) => row.state !== 'historical');
  await selectAdvisoryState('historical');
  check('security: Historical is empty when the backend only has the original states',
    advisoryState()?.value === 'historical' && advisoryIds() === '' && /No advisories in this state/.test(p.text()));
  await selectAdvisoryState('open');
  buttonIn(p.q('[data-card=review-security]')[0], 'Run watch now').click();
  await settle();
  check('security: Run watch now posts', !!sent(p, 'POST', 'watch/run'));
  clean('reviews security', p);

  await p.tab('review-scanners');
  await settle();
  check('scanners: the pack with its image, median times and one custom rule', p.q('[data-tool]').length === 9 && /16\.8 s/.test(p.text())
    && /forge-review-scanners:2/.test(p.q('[data-tool=semgrep]')[0]?.textContent) && p.q('[data-rule]').length === 1, p.q('[data-tool=semgrep]')[0]?.textContent);
  const semgrep = p.q('[data-tool=semgrep] input[type=checkbox]')[0];
  semgrep.checked = false;
  semgrep.dispatchEvent(new p.dom.window.Event('change'));
  await settle();
  check('scanners: turning a tool off patches it', JSON.stringify(sent(p, 'PATCH', 'scanners/semgrep')?.body) === '{"enabled":false}');
  const rule = p.q('[data-rule="1"]')[0];
  const ruleOn = rule.querySelector('input[type=checkbox]');
  check('scanners: a custom rule shows whether it is on', ruleOn?.checked === true && rule.dataset.enabled === 'true');
  if (ruleOn) ruleOn.checked = false;
  buttonIn(rule, 'Save rule').click();
  await settle();
  check('scanners: saving a rule sends its enabled state', sent(p, 'PATCH', 'scanners/rules/1')?.body?.enabled === false
    && sent(p, 'PATCH', 'scanners/rules/1')?.body?.name === 'no-unwrap-on-broker', JSON.stringify(sent(p, 'PATCH', 'scanners/rules/1')?.body));
  await inPageConfirm('scanners: Delete rule', p, () => p.q('[data-rule="1"]')[0], 'Delete', 'delete', 'DELETE', 'scanners/rules/1');
  clean('reviews scanners', p);
  check('reviews: every write went through the console route', p.posted.every((r) => r.route && !/^https?:/.test(r.route)));
  check('reviews: no script errors', p.errors.length === 0, p.errors.join('\n'));
  await p.tab('usage');
  check('reviews: the Security pages hide off Security', p.q('[data-subnav=security]')[0].hidden && !p.q('[data-subnav=usage]')[0].hidden);
  p.close();
});

// A slow response from a previous selection cannot undo a newer review or advisory filter.
section(async () => {
  const stub = reviewStub();
  const p = await open(reviewFeeds(), 'http://localhost/#security/watch', false, undefined, undefined, null, {}, stub);
  const change = (selector, value) => {
    const field = p.q(selector)[0];
    field.value = value;
    field.dispatchEvent(new p.dom.window.Event('change'));
  };
  const late = {};
  for (const [key, path, value] of [
    ['list', 'pushes?limit=50', stub.fixture['/api/pushes']],
    ['detail', 'pushes/3', stub.fixture['/api/pushes/3']],
    ['advisories', 'advisories?state=fixed', [stub.fixture['/api/advisories'][3]]],
  ]) stub.answers[path] = (answer) => new Promise((done) => { late[key] = () => done(answer(200, value)); });
  for (const [outcome, id] of [['blocked', 3], ['incomplete', 10]]) {
    stub.answers['pushes?limit=50&outcome=' + outcome] = stub.fixture['/api/pushes'].filter((row) => row.id === id);
  }
  stub.answers['advisories?state=fix-requested'] = [stub.fixture['/api/advisories'][0]];
  p.q('#review-recent summary')[0].click();
  await settle();
  change('[data-review-filter=outcome]', 'blocked');
  change('#review-advisories select', 'fixed');
  change('#review-advisories select', 'fix-requested');
  await settle();
  late.list();
  late.advisories();
  await settle();
  const ids = (name) => p.q('[data-' + name + ']').map((n) => n.dataset[name]).join();
  check('security: late list replies cannot change either current filter', ids('push') === '3' && ids('advisory') === '5');
  change('[data-review-filter=outcome]', 'incomplete');
  await settle();
  late.detail();
  await settle();
  check('security: a late review cannot replace the selected review',
    ids('push') === '10' && p.q('[data-card=review-push] [data-incomplete]').length === 1);
  clean('reviews out of order', p);
  p.close();
});

// Scenario R1b: a push's blast-radius pack in each state. Push 9 carries the live ready pack of
// ha-ai-console push 52, and 8, 7, 6 and 5 the pending, retried, failed and unknown answers
// (fixtures/forge-review-blast.json, which the Rust tests pass through the console).
section(async () => {
  const blastFx = fx('forge-review-blast.json');
  const stub = reviewStub();
  stub.fixture['/api/pushes/9/blast'] = { ...structuredClone(blastFx['/api/pushes/52/blast']), push: 9 };
  stub.fixture['/api/pushes/9/blast/prompt'] = blastFx['/api/pushes/52/blast/prompt'];
  stub.fixture['/api/pushes/8/blast'] = blastFx['/api/pushes/8/blast'];
  stub.fixture['/api/pushes/7/blast'] = blastFx['/api/pushes/7/blast'];
  stub.fixture['/api/pushes/6/blast'] = blastFx['/api/pushes/6/blast'];
  stub.answers['pushes/5/blast'] = (answer) => answer(404, blastFx['/api/pushes/9999999/blast']);
  for (const id of [8, 7, 6, 5]) {
    const push = { ...structuredClone(forgeReview['/api/pushes/9']), push: stub.fixture['/api/pushes'].find((r) => r.id === id) };
    stub.fixture['/api/pushes/' + id] = push;
  }
  const p = await open(reviewFeeds(), 'http://localhost/#reviews', false, undefined, undefined, null, {}, stub);
  await settle();
  const card = () => p.q('[data-card=review-push]')[0];
  const chip = () => [...(card()?.querySelectorAll('button') ?? [])].find((b) => b.textContent.startsWith('Blast radius'));
  const openBlast = async (id) => {
    p.q(`[data-push="${id}"] button`)[0].click();
    await settle();
    const label = chip()?.textContent;
    chip()?.click();
    await settle();
    return label;
  };
  const live = blastFx['/api/pushes/52/blast'].pack;
  const label9 = await openBlast(9);
  check('blast: the chip names the pack state', label9 === 'Blast radius · ready', label9);
  check('blast: the pack is read through the console', stub.read.some((r) => r.route === 'pushes/9/blast'), stub.read.map((r) => r.route).join());
  const ready = p.q('[data-blast=ready]')[0];
  check('blast: a ready pack counts its symbols and entries', /185 changed symbols · 47 entries/.test(ready?.textContent), ready?.textContent.slice(0, 200));
  check('blast: token use against the budget', /Tokens used5,984 of 6,000/.test(p.q('[data-blast-tokens]')[0]?.textContent)
    && p.q('[data-blast-tokens] [role=meter]')[0]?.getAttribute('aria-valuenow') === '100', p.q('[data-blast-tokens]')[0]?.textContent);
  check('blast: the first symbols show with name, change and location, the rest folded', p.q('[data-blast=ready] > .tw [data-symbol]').length === 15
    && p.q('[data-blast-more] [data-symbol]').length === 170 && /170 more symbols/.test(p.q('[data-blast-more] summary')[0]?.textContent));
  const first = live.symbols[0];
  const row = p.q('[data-symbol]')[0];
  check('blast: a symbol row', row?.dataset.symbol === first.name && row.textContent.includes(first.path + ':' + first.line)
    && row.querySelector('.badge')?.textContent === first.change && row.querySelector('.badge')?.className === 'badge bad', row?.textContent);
  const e0 = live.entries[0];
  const entry = p.q('[data-entry]')[0];
  check('blast: every entry with path:lines, kind, why and tokens', p.q('[data-entry]').length === 47 && entry?.dataset.entry === e0.path + ':' + e0.start + '-' + e0.end
    && entry.textContent.includes(e0.why) && entry.querySelector('.badge')?.textContent === e0.kind && entry.lastChild.textContent === String(e0.tokens), entry?.textContent);
  check('blast: what was left out and not read', /5,028 candidates the budget left out · not read: 36 files \(36 not text\)/.test(p.q('[data-blast-left]')[0]?.textContent)
    && p.q('[data-blast-unread] .review-src').length === 36 && /not text/.test(p.q('[data-blast-unread] .review-src')[0]?.textContent), p.q('[data-blast-left]')[0]?.textContent);
  clean('blast ready', p);
  // The prompt is the pack's code and prose, whose words this page's own checks would trip on.
  buttonIn(card(), 'Prompt (Markdown)').click();
  await settle();
  check('blast: the prompt opens as text', p.q('[data-blast-prompt]')[0]?.textContent === blastFx['/api/pushes/52/blast/prompt']);

  const label8 = await openBlast(8);
  check('blast: a pending pack says so', label8 === 'Blast radius · pending' && /pending: not built yet/.test(p.q('[data-blast=pending]')[0]?.textContent)
    && p.q('[data-blast-retry]').length === 0, card()?.textContent);
  await openBlast(7);
  check('blast: a pending pack retried after a failure says why and how often', /1 attempt.*no mirror at .*It will be built again/.test(p.q('[data-blast-retry]')[0]?.textContent), card()?.textContent);
  const label6 = await openBlast(6);
  check('blast: a failed pack shows its reason and attempts', label6 === 'Blast radius · failed' && /The pack failed to build: took longer than 120 s/.test(p.q('[data-blast=failed]')[0]?.textContent)
    && /3 attempts/.test(p.q('[data-blast=failed]')[0]?.textContent), card()?.textContent);
  const label5 = await openBlast(5);
  check('blast: an unknown push keeps forge-review\'s reason, and its findings still show', label5 === 'Blast radius' && /push not found/.test(card()?.textContent)
    && p.q('[data-blast]').length === 0, card()?.textContent);
  clean('blast states', p);
});


// Scenario R2: on the LAN the pages read and say why their controls are off.
section(async () => {
  const stub = reviewStub({ writable: false });
  const p = await open(reviewFeeds(), 'http://localhost/#reviews', false, undefined, undefined, null, {}, stub);
  await settle();
  p.q('[data-push="3"] button')[0].click();
  await settle();
  check('reviews LAN: says changes need Home Assistant', /Open AI Console through Home Assistant to make changes/.test(p.text()));
  check('reviews LAN: the write controls are disabled', p.q('[data-finding] fieldset:disabled').length === 3 && p.q('[data-finding] fieldset:not(:disabled)').length === 0);
  buttonIn(p.q('[data-finding="2"]')[0], 'Mark fixed').click();
  await settle();
  check('reviews LAN: a disabled control sends nothing', p.posted.length === 0, JSON.stringify(p.posted));
  check('reviews LAN: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// Scenario R3: routes forge-review has not built yet say so, here and in the tiles.
section(async () => {
  const stub = reviewStub();
  for (const key of ['/api/learnings', '/api/advisories', '/api/scanners', '/api/scanners/rules', '/api/paths']) delete stub.fixture[key];
  const feeds = reviewFeeds();
  feeds.reviews.data = { ...feeds.reviews.data, learnings: null, advisories: null };
  const p = await open(feeds, 'http://localhost/#review-learnings', false, undefined, undefined, null, {}, stub);
  await settle();
  check('not yet: learnings say forge-review does not offer them', p.q('[data-review-unavailable=learnings]').length === 1);
  await p.tab('review-security');
  await settle();
  check('not yet: the learning and security tiles say so', p.q('[data-review-tile]').filter((t) => /Not available yet/.test(t.textContent)).length === 2);
  await p.tab('review-rules');
  await settle();
  check('not yet: rules keep the repo settings', p.q('[data-review-unavailable="path instructions"]').length === 1 && p.q('[data-repo]').length === 5);
  await p.tab('review-scanners');
  await settle();
  check('not yet: both scanner views say so independently', ['review-scanners', 'review-rules'].every((card) => p.q(`[data-card=${card}] [data-review-unavailable]`).length === 1));
  clean('not yet', p);
  check('not yet: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// Scenario R4: off, no token, stopped after a refusal.
section(async () => {
  const off = await open(allFeeds(), 'http://localhost/#reviews', false, undefined, undefined, null, {}, reviewStub({ status: { configured: false, key_set: false, stopped: null } }));
  check('reviews off: says the pages are off and names the options', off.q('[data-reviews=off]').length === 1 && /review_url/.test(off.text()) && off.q('[data-fresh]').length === 0 && off.doc.getElementById('fresh').hidden);
  off.close();
  const unsetFx = fx('feeds-unset.json');
  const nokey = await open({ ...allFeeds(), reviews: unsetFx.feeds.reviews }, 'http://localhost/#reviews', false, undefined, undefined, null, {}, reviewStub({ status: unsetFx.reviews }));
  await settle();
  check('reviews no token: the notice names the option once and the page says only that forge-review is not called', nokey.q('[data-reviews=notoken]').length === 1
    && /review_token is not set in the add-on options, so forge-review is not called\. On Security\./.test(notice(nokey)) && nokey.q('#notice [data-setting=review_token]').length === 1
    && nokey.q('#view .banner').length === 0 && !/review_token/.test(nokey.q('#view')[0].textContent), notice(nokey) + ' / ' + nokey.q('#view')[0].textContent);
  check('reviews no token: no tiles above the page', nokey.q('[data-review-tile]').length === 0 && !/review_token/.test(nokey.q('#pagetop')[0].textContent));
  nokey.close();
  const why = 'forge-review refused the console token (HTTP 401); review reads are stopped until the add-on restarts';
  const feeds = reviewFeeds();
  feeds.reviews.error = why;
  const stub = reviewStub({ status: { ...REVIEWS_ON, stopped: why } });
  const stopped = await open(feeds, 'http://localhost/#reviews', false, undefined, undefined, null, {}, stub);
  await settle();
  check('reviews stopped: the page says it is not called and the notice says why, once', stopped.q('[data-reviews=stopped]').length === 1
    && /Code review and security watch failed: .*HTTP 401.*; showing the last reading/.test(notice(stopped)) && !/HTTP 401/.test(stopped.q('#view')[0].textContent)
    && freshOf(stopped, 'reviews')?.state === 'bad' && stub.read.length === 0, notice(stopped) + ' / ' + stopped.q('#view')[0].textContent);
  check('reviews stopped: the tiles keep the last reading', stopped.q('#pagetop [data-review-tile]').length === 4 && stub.read.length === 0);
  check('reviews stopped: no script errors', [off, nokey, stopped].every((x) => x.errors.length === 0), stopped.errors.join('\n'));
  stopped.close();
});

// Scenario R5: hostile strings from forge-review are text.
section(async () => {
  const bad = '<img src=x onerror="window.__pwned=1">';
  const stub = reviewStub();
  stub.fixture['/api/pushes'][0].repo = bad;
  stub.fixture['/api/pushes/3'].findings[0].message = bad;
  stub.fixture['/api/pushes/3'].findings[0].triage.note = bad;
  stub.fixture['/api/learnings'][0].text = bad;
  stub.fixture['/api/learnings'][0].description = bad;
  stub.fixture['/api/learnings'][0].scope.value = bad;
  const p = await open(reviewFeeds(), 'http://localhost/#reviews', false, undefined, undefined, null, {}, stub);
  await settle();
  p.q('[data-push="3"] button')[0].click();
  await settle();
  check('hostile reviews: the hostile finding drew as text', p.text().includes(bad));
  await p.tab('review-learnings');
  await settle();
  check('hostile reviews: no element made from a name', p.q('img').length === 0 && p.dom.window.__pwned === undefined);
  p.close();
});

// Projects and Questions use the same feed and play pending inbox events over its snapshot.
section(async () => {
  const prefix = '/api/hassio_ingress/TOKEN123/';
  const fixture = fx('projects.json');
  const inbox = fx('inbox.json');
  const lastId = inbox.items.at(-1).id;
  const multi = fixture.questions.find((q) => q.qid === 'q-open');
  multi.multi = true;
  const free = fixture.questions.find((q) => q.qid === 'q-deferred');
  free.project = 'decision-oracle';
  free.options = [];
  fixture.projects[0].questions_open = 2;
  fixture.projects[1].questions_open = 0;
  const feeds = allFeeds();
  feeds.projects = present({ ...fixture, projects: [...fixture.projects].reverse() });
  const oracle = {};
  const p = await open(feeds, 'http://localhost' + prefix, false, undefined, undefined, null, oracle);
  const projects = () => p.q('[data-project-card]').map((card) => card.dataset.projectCard);
  const card = (id) => `[data-project-card="${id}"]`;
  const question = (id) => `[data-question="${id}"]`;
  const click = (selector) => p.doc.querySelector(selector).click();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const unique = (values) => [...new Set(values)].sort().join();
  const covers = (attr, values) => unique(p.q('[data-' + attr + ']').map((e) => e.getAttribute('data-' + attr))) === unique(values);
  function write(selector, text) {
    const field = p.doc.querySelector(selector + ' textarea');
    field.value = text;
    field.dispatchEvent(new p.dom.window.Event('input'));
  }
  function sent(kind, body) {
    const post = p.posted.at(-1);
    if (!post) return false;
    const { op, ...payload } = post.body;
    return post.path === prefix + 'api/oracle/' + kind && post.type === 'application/json' &&
      /^[a-f0-9]{32}$/.test(op) && JSON.stringify(payload) === JSON.stringify(body);
  }
  const control = (project, action, extra) => sent('control', { project, action, ...extra });
  const shown = fixture.projects.find((project) => project.id === 'decision-oracle').orchestrator.session;
  const answer = (qid, labels, own = null) => sent('answer', { qid, labels, own });

  check('projects: the landing page is Cards, with its summary line', p.q('[data-tab=projects][aria-selected=true]').length === 1
    && /4 open cards/.test(p.q('[data-page-summary=projects]')[0]?.textContent), p.q('#pagetop')[0].textContent);
  await p.tab('questions');
  check('projects: Questions has its summary line', /open or deferred/.test(p.q('[data-page-summary=questions]')[0]?.textContent), p.q('#pagetop')[0].textContent);
  await p.tab('projects');
  check('projects: Cards show running projects first, then priority within each group', p.q('[data-tab=projects][aria-selected=true]').length === 1 && p.dom.window.location.hash === '#projects/cards' &&
    projects().join() === 'decision-oracle,lab-switch,house-notes,hold');
  const toggle = (id) => p.q(card(id) + ' [data-step-toggle]')[0];
  const panel = (id) => p.doc.getElementById(toggle(id)?.getAttribute('aria-controls'));
  const visible = (selector) => p.q(selector).some((node) => !node.closest('[hidden]'));
  const decision = card('decision-oracle');
  const lab = card('lab-switch');
  const running = p.q(lab + ' [data-step-chip]')[0];
  const blockedSummary = p.q(lab + ' [data-project-note]')[0];
  check('projects: only running cards show In Progress, with running work above blocked work',
    p.q('[data-project-progress]').map((badge) => badge.closest('[data-project-card]').dataset.projectCard).join() === 'decision-oracle,lab-switch' &&
    p.q('[data-project-progress]').every((badge) => badge.textContent === 'In progress' && badge.classList.contains('in-progress')) &&
    p.q('[data-project-card][data-project-running]').map((card) => card.dataset.projectCard).join() === 'decision-oracle,lab-switch' &&
    running?.textContent === 'RunningSet up the switchworking' && blockedSummary &&
    Boolean(running.compareDocumentPosition(blockedSummary) & p.dom.window.Node.DOCUMENT_POSITION_FOLLOWING));
  check('projects: step details default closed but the step bar, counts, burn, questions and controls stay visible',
    toggle('decision-oracle')?.textContent === 'Expand' && toggle('decision-oracle')?.getAttribute('aria-expanded') === 'false' &&
    panel('decision-oracle')?.hidden && panel('lab-switch')?.hidden &&
    ['[data-step-segment]', '.oracle-label .sub', '[data-basis]', '[data-questions-link]', '[data-action=down]']
      .every((selector) => visible(decision + ' ' + selector)));
  const stepToggle = toggle('decision-oracle');
  stepToggle?.focus();
  stepToggle?.click();
  check('projects: expanding one card preserves toggle focus and keeps the other card collapsed',
    stepToggle === toggle('decision-oracle') && p.doc.activeElement === stepToggle &&
    stepToggle?.textContent === 'Collapse' && stepToggle?.getAttribute('aria-expanded') === 'true' &&
    panel('decision-oracle')?.hidden === false && panel('lab-switch')?.hidden);
  stepToggle?.click();
  check('projects: Collapse hides the detailed list', panel('decision-oracle')?.hidden);

  check('projects: two weekly tiles show daily burn and need against remaining quota',
    p.q('[data-week]').length === 2 && /94% used.*9.1% per day.*13% needed.*6% left.*Over remaining quota/.test(p.q('[data-week=claude]')[0].textContent) &&
    /8% needed.*36% left/.test(p.q('[data-week=codex][data-over=false]')[0].textContent));
  check('projects: all project, step, model, control and burn states render',
    covers('project-state', fixture.projects.map((p) => p.state)) &&
    covers('step', fixture.projects.flatMap((p) => p.steps.map((s) => s.status))) &&
    covers('model-state', fixture.projects.flatMap((p) => p.models.map((m) => m.state))) &&
    covers('control-state', fixture.projects.map((p) => p.control)) &&
    covers('basis', fixture.projects.map((p) => p.burn_to_finish.basis)));
  check('projects: steps use the shared status fills and burn is split by plan',
    fillNames(p, card('decision-oracle') + ' [data-step-segment] b') === 'f-ok,f-warn,f-working,f-dependency' &&
    fillNames(p, card('decision-oracle') + ' [data-basis] b') === 'f-burn-claude,f-burn-codex');
  const burnPlan = (id, plan) => p.q(card(id) + ` [data-burn-plan=${plan}]`)[0];
  check('projects: burn says how many steps rest on the no-history default and what the figure rests on',
    burnPlan('decision-oracle', 'claude')?.textContent === 'Claude 10% (2 of 3 steps on the 1% default)' &&
    burnPlan('decision-oracle', 'codex')?.textContent === 'Codex 5% (2 of 3 steps on the 1% default)' &&
    p.q(card('decision-oracle') + ' [data-burn-basis]')[0]?.textContent === 'Partly on the no-history default',
    p.q(card('decision-oracle') + ' [data-basis]')[0]?.textContent);
  check('projects: a plan whose every open step is on the default reads no history, never a percent',
    burnPlan('house-notes', 'claude')?.textContent === 'Claude no history' && burnPlan('house-notes', 'claude').hasAttribute('data-burn-none') &&
    p.q(card('house-notes') + ' [data-burn-basis]')[0]?.textContent === 'No history yet' &&
    fillNames(p, card('house-notes') + ' [data-basis] b') === 'f-unk,f-unk',
    p.q(card('house-notes') + ' [data-basis]')[0]?.textContent);
  check('projects: a card with no open steps has nothing left to burn',
    burnPlan('hold', 'claude')?.textContent === 'Claude nothing left' && p.q(card('hold') + ' [data-burn-basis]')[0]?.textContent === 'Nothing left');
  check('projects: an open step names its kind and what its figure rests on',
    p.q(card('decision-oracle') + ' [data-step-kind=fix][title]').map((e) => e.title).includes('fix: Claude 8% estimated, Codex 3% estimated') &&
    p.q(card('decision-oracle') + ' [data-step-kind=review]')[0]?.title === 'review',
    p.q(card('decision-oracle') + ' [data-step-kind]').map((e) => e.title).join(' | '));
  const waitingEntry = (id) => p.q(`[data-waiting-project="${id}"]`)[0];
  check('projects: the waiting card lists each project with an open question and counts each question once',
    p.q('[data-waiting-project]').map((e) => e.dataset.waitingProject).join() === 'decision-oracle' && p.q('[data-waiting]')[0]?.dataset.waiting === '2' &&
    /2 waiting/.test(p.q('[data-waiting] h2')[0]?.parentNode.textContent ?? ''),
    p.q('[data-waiting-project]').map((e) => e.dataset.waitingProject).join() + ' ' + p.q('[data-waiting]')[0]?.dataset.waiting);
  check('projects: a waiting entry names its open questions, and a waiting step that names none is not on it',
    !/Round 4 questions/.test(waitingEntry('decision-oracle')?.textContent ?? '') && waitingEntry('decision-oracle').querySelector('[data-waiting-questions]')?.textContent === '2 open questions' &&
    p.q('[data-waiting-project="decision-oracle"] [data-waiting-question]').map((e) => e.dataset.waitingQuestion).sort().join() === 'q-deferred,q-open' &&
    /Store: Where should the precedent store live\?/.test(waitingEntry('decision-oracle').textContent), waitingEntry('decision-oracle')?.textContent);
  check('projects: a waiting project with no step naming an open question says so on its card only',
    !waitingEntry('house-notes') && /Waiting on you/.test(p.q(card('house-notes') + ' h2')[0]?.textContent ?? ''), waitingEntry('house-notes')?.textContent);
  check('projects: a project with nothing waiting is left off the waiting card', !waitingEntry('hold'));
  const blockedNote = fixture.projects.find((project) => project.id === 'lab-switch').steps.find((step) => step.status === 'blocked').note;
  check('projects: a running card stays active beside a blocked step, whose note stays on its card',
    p.q(card('lab-switch') + '[data-project-state=active]').length === 1 && p.q(card('lab-switch') + ' [data-project-badge=blocked]').length === 0 &&
    p.q(card('lab-switch') + ' [data-project-note]').map((e) => e.textContent).join('|') === 'Flash the switch: ' + blockedNote,
    p.q(card('lab-switch'))[0]?.textContent);
  check('projects: a blocked step shows its badge and note, apart from waiting and running steps',
    p.q(card('lab-switch') + ' [data-step=blocked] .dot.bad').length === 1 &&
    p.q(card('lab-switch') + ' [data-step=blocked] [data-step-badge]')[0]?.textContent === 'Blocked' &&
    p.q(card('lab-switch') + ' [data-step=blocked] [data-step-note]')[0]?.textContent === blockedNote &&
    p.q('[data-step-note]').length === 1 &&
    fillNames(p, card('lab-switch') + ' [data-step-segment] b') === 'f-ok,f-working,f-bad,f-skipped');
  check('projects: the waiting card lists a blocked step with its note under Blocked and does not count it',
    !waitingEntry('lab-switch') && p.q('[data-waiting]')[0]?.dataset.blockedSteps === '1' &&
    p.q('[data-blocked-list] [data-blocked="lab-switch"]')[0]?.textContent.includes('Flash the switch (' + blockedNote + ')'), p.q('[data-waiting]')[0]?.textContent);
  check('projects: a waiting step is drawn apart from running and pending ones',
    p.q(card('decision-oracle') + ' [data-step=waiting].oracle-step-waiting .dot.warn').length === 1 &&
    p.q(card('decision-oracle') + ' [data-step=running] .dot.working').length === 1 && p.q('.oracle-step-waiting:not([data-step=waiting])').length === 0);
  const consolePage = p.q(card('decision-oracle') + ' [data-step=pending]')[0];
  check('projects: a step waiting for a running prerequisite says so, keeps its status and is not drawn or counted as blocked',
    consolePage?.querySelector('[data-step-waiting-for]')?.textContent === 'Waiting for Oracle skill (running)' &&
    !consolePage.classList.contains('oracle-step-blocked') && consolePage.querySelector('[data-step-badge]')?.textContent === 'Dependency' &&
    !consolePage.querySelector('[data-step-after]') && p.q(card('decision-oracle') + ' [data-project-note]').length === 0, consolePage?.outerHTML);
  check('projects: a step whose prerequisites are done says what it runs after',
    p.q(card('lab-switch') + ' [data-step=blocked] [data-step-after]')[0]?.textContent === 'After: Order the console cable' &&
    p.q('[data-step-after]').length === 1 && p.q('[data-step-waiting-for]').length === 1);
  check('projects: steps without prerequisites render as before',
    p.q(card('decision-oracle') + ' [data-step=running]')[0]?.className === 'row' &&
    p.q(card('decision-oracle') + ' [data-step=waiting]')[0]?.className === 'row oracle-step-waiting' &&
    p.q(card('lab-switch') + ' [data-step=done]')[0]?.className === 'row');
  check('projects: derived mark and collapsed done list', p.q(card('house-notes') + ' [data-derived]').length === 1 &&
    p.q('[data-done-projects] details:not([open]) [data-done-project=gnome-snip]').length === 1);
  const snip = fixture.done.find((project) => project.id === 'gnome-snip');
  check('projects: a done project shows its completion summary',
    p.q('[data-done-project=gnome-snip] [data-done-summary]')[0]?.textContent === snip.summary,
    p.q('[data-done-project=gnome-snip]')[0]?.textContent);
  check('projects: a done project from before summaries shows only its title and finish time',
    p.q('[data-done-project=tidy-records]').length === 1 && p.q('[data-done-project=tidy-records] [data-done-summary]').length === 0 &&
    p.q('[data-done-project=tidy-records]')[0].textContent === 'Tidy records' + p.q('[data-done-project=tidy-records] time')[0]?.textContent,
    p.q('[data-done-project=tidy-records]')[0]?.textContent);
  check('projects: question link includes the count and relative filter',
    p.q('[data-questions-link=decision-oracle]')[0].textContent === '2 open questions' &&
    p.q('[data-questions-link=decision-oracle]')[0].getAttribute('href') === '?project=decision-oracle#questions');
  themedBars('projects', p);
  clean('projects', p);
  reconciled('projects', p);

  click(card('decision-oracle') + ' [data-action=down]');
  await settle();
  check('projects: Down posts the project and immediately changes its priority', control('decision-oracle', 'down') && /Priority 2/.test(p.q(card('decision-oracle'))[0].textContent));
  click(card('decision-oracle') + ' [data-action=up]');
  await settle();
  check('projects: Up posts the project', control('decision-oracle', 'up') && projects()[0] === 'decision-oracle');
  click(card('decision-oracle') + ' [data-action=pause]');
  await settle();
  check('projects: Pause posts and shows the pending state', control('decision-oracle', 'pause', { session: shown }) &&
    /Paused, syncing/.test(p.q(card('decision-oracle') + ' [data-control-state]')[0].textContent));
  click(card('decision-oracle') + ' [data-action=resume]');
  await settle();
  check('projects: Resume posts and shows the pending state', control('decision-oracle', 'resume', { session: shown }) &&
    /Resuming/.test(p.q(card('decision-oracle') + ' [data-control-state]')[0].textContent));
  const noRoute = card('hold');
  check('projects: an unpaused card without work never claims to be running',
    p.q(noRoute + ' [data-control-state=running]')[0].hidden &&
    !p.q(noRoute + ' [data-project-progress]').length);
  const noRouteButtons = p.q(noRoute + ' [data-action]');
  check('projects: unavailable session disables Pause and Note with its reason',
    ['pause', 'note'].every((action) => noRouteButtons.some((b) => b.dataset.action === action && b.disabled && b.title === 'No session is bound')) &&
    ['up', 'down'].every((action) => noRouteButtons.some((b) => b.dataset.action === action && !b.disabled)) &&
    /No session is bound/.test(p.q(noRoute + ' [data-control-route]')[0].textContent));
  check('projects: the page offers no Halt, which no hook enforces',
    !p.q('[data-action=halt]').length && !p.q('[data-halt-confirm]').length && !/Halt/.test(p.q('[data-project-card] [data-oracle-key=buttons]').map((e) => e.textContent).join()));
  click(card('decision-oracle') + ' summary');
  write(card('decision-oracle'), '😀'.repeat(4001));
  check('projects: notes count characters before sending', p.q(card('decision-oracle') + ' form button:disabled').length === 1);
  write(card('decision-oracle'), 'Check the questions page.');
  click(card('decision-oracle') + ' form button');
  await settle();
  check('projects: Note posts the text and shows it queued', control('decision-oracle', 'note', { text: 'Check the questions page.', session: shown }) &&
    /Note queued/.test(p.q(card('decision-oracle'))[0].textContent));

  // Cancel: finished and cancelled work apart in Done, a cancelled step closed with its reason, and
  // a Cancel per open step and per card, each confirmed once with an optional one-line reason.
  const scanner = fixture.done.find((project) => project.id === 'old-scanner');
  check('projects: Done lists cancelled work apart from finished work, with who cancelled it and why',
    p.q('[data-done-finished] [data-done-project]').map((e) => e.dataset.doneProject).join() === 'gnome-snip,tidy-records' &&
    p.q('[data-done-cancelled] [data-done-project]').map((e) => e.dataset.doneProject).join() === 'old-scanner' &&
    p.q('[data-done-project=old-scanner][data-done-outcome=cancelled] [data-done-cancel]')[0]?.textContent === 'Cancelled by lewis: ' + scanner.cancel.reason &&
    !p.q('[data-done-project=old-scanner] [data-done-summary]').length && /Done \(3\)/.test(p.q('[data-done-projects] summary')[0]?.textContent ?? ''),
    p.q('[data-done-projects]')[0]?.textContent);
  const spare = fixture.projects.find((project) => project.id === 'lab-switch').steps.find((step) => step.status === 'cancelled');
  check('projects: a cancelled step is closed with its reason and waits on nobody',
    p.q(card('lab-switch') + ' [data-step=cancelled] [data-step-cancel]')[0]?.textContent === 'Cancelled by lewis: ' + spare.cancel.reason &&
    /1 of 3 done · 1 cancelled/.test(p.q(card('lab-switch'))[0].textContent) &&
    !/Buy a spare switch/.test(waitingEntry('lab-switch')?.textContent ?? '') &&
    p.q(card('lab-switch') + ' [data-step-cancel-button]').map((b) => b.dataset.stepCancelButton).join() === 'Write the switch config,Flash the switch',
    p.q(card('lab-switch'))[0]?.textContent);
  const beforeCancel = p.posted.length;
  click(card('lab-switch') + ' [data-step-toggle]');
  const switchStep = p.q(lab + ' [data-step=running]')[0];
  const switchTitle = switchStep.querySelector('[data-step-original-title]');
  const switchDetails = switchTitle?.closest('details');
  const olderStep = p.q(lab + ' [data-step=done]')[0];
  check('projects: a labeled step keeps its original title in a closed Details disclosure while an old step keeps its title inline',
    switchStep.querySelector('[data-step-kind]')?.textContent === 'Set up the switch' && switchDetails?.open === false &&
    switchDetails.querySelector('summary')?.textContent === 'Details' && switchTitle.textContent === 'Write the switch config' &&
    olderStep.querySelector('[data-step-kind]')?.textContent === 'Order the console cable' && !olderStep.querySelector('[data-step-original-title]'));
  switchDetails?.querySelector('summary')?.click();
  p.dom.window.__aiConsole.apply(JSON.stringify({ now: NOW, feeds }));
  check('projects: an open technical Details disclosure survives a fresh feed',
    switchDetails?.isConnected && switchDetails.open &&
    p.q(lab + ' [data-step-original-title]')[0] === switchTitle);
  switchDetails?.querySelector('summary')?.click();
  click(lab + ' [data-step-cancel-button="Write the switch config"]');
  check('projects: a step Cancel waits for its confirm', p.posted.length === beforeCancel &&
    /Cancel the step Set up the switch\? The other steps stay as they are/.test(p.q(card('lab-switch') + ' [data-cancel-confirm]')[0]?.textContent ?? ''));
  reconciled('projects with a step cancel confirm open', p);
  const reason = p.doc.querySelector(card('lab-switch') + ' [data-cancel-reason]');
  reason.value = ' Done by hand, no config needed. ';
  reason.dispatchEvent(new p.dom.window.Event('input'));
  click(card('lab-switch') + ' [data-cancel-send]');
  await settle();
  check('projects: a confirmed step cancel posts its original title, position and one-line reason and shows it syncing',
    control('lab-switch', 'cancel', { step: 'Write the switch config',
      step_index: fixture.projects.find((project) => project.id === 'lab-switch').steps.findIndex((step) => step.title === 'Write the switch config'),
      seen: fixture.projects.find((project) => project.id === 'lab-switch').seen,
      reason: 'Done by hand, no config needed.' }) &&
    p.q(card('lab-switch') + ' [data-step-cancel-syncing]').length === 1 && !p.q(card('lab-switch') + ' [data-cancel-confirm]').length,
    JSON.stringify(p.posted.at(-1)?.body));
  click(card('hold') + ' [data-action=cancel]');
  check('projects: a card without a session says its cancel tells no one',
    /No session owns it, so no one is told/.test(p.q(card('hold') + ' [data-cancel-confirm]')[0]?.textContent ?? ''));
  click(card('hold') + ' [data-cancel-confirm] [data-oracle-key=keep]');
  check('projects: Keep closes the cancel confirm and sends nothing', p.posted.length === beforeCancel + 1 && !p.q('[data-cancel-confirm]').length);
  click(card('hold') + ' [data-action=cancel]');
  click(card('hold') + ' [data-cancel-send]');
  await settle();
  check('projects: a cancel without a route or reason posts the project alone and shows it syncing',
    control('hold', 'cancel', { seen: fixture.projects.find((project) => project.id === 'hold').seen }) && p.q(card('hold') + ' [data-cancel-syncing]').length === 1, JSON.stringify(p.posted.at(-1)?.body));
  click(card('house-notes') + ' [data-action=cancel]');
  check('projects: a card with a session says its cancel sends a stop notice and halts nothing',
    /Its session is sent a stop notice; nothing is halted/.test(p.q(card('house-notes') + ' [data-cancel-confirm]')[0]?.textContent ?? ''));
  const houseReason = p.doc.querySelector(card('house-notes') + ' [data-cancel-reason]');
  houseReason.value = '😀'.repeat(201);
  houseReason.dispatchEvent(new p.dom.window.Event('input'));
  check('projects: a cancel reason over 200 characters cannot be sent', p.q(card('house-notes') + ' [data-cancel-send]:disabled').length === 1);
  houseReason.value = '  Not wanted any more.  ';
  houseReason.dispatchEvent(new p.dom.window.Event('input'));
  click(card('house-notes') + ' [data-cancel-send]');
  await settle();
  const houseView = fixture.projects.find((project) => project.id === 'house-notes').seen;
  check('projects: a derived project cancel names the card\'s view and the trimmed reason, and no session',
    houseView?.kind === 'derived' && /^[0-9a-f]{16}$/.test(houseView.plan_revision) &&
    control('house-notes', 'cancel', { seen: houseView, reason: 'Not wanted any more.' }) && !('session' in p.posted.at(-1).body), JSON.stringify(p.posted.at(-1)?.body));

  click('[data-questions-link=decision-oracle]');
  check('questions: link opens the selected project and its questions',
    p.dom.window.location.search === '?project=decision-oracle' && p.q('[data-project-filter]').length === 1 &&
    p.q('[data-question-group]').length === 1 && p.q('[data-question]').length === 4);
  click('[data-project-filter] a');
  check('questions: all question states and oracle decisions render',
    covers('question-state', fixture.questions.map((q) => q.state)) &&
    covers('decision', fixture.questions.flatMap((q) => q.oracle ? [q.oracle.decision] : [])));
  check('questions: morning summary is first and the profile score is at the foot',
    p.q('#view > .grid > :first-child[data-morning-summary]').length === 1 && /1 answered.*3 deferred.*82% confidence/.test(p.q('[data-morning-summary]')[0].textContent) &&
    /Profile v4.*Latest blind score 79%/.test(p.q('#view footer:last-child')[0].textContent));
  check('questions: current answers show a confidence and reasons behind a disclosure',
    /Correct the oracle answer/.test(p.q(question('q-7f3a'))[0].textContent) &&
    /82% confidence.*agent-memory/.test(p.q(question('q-7f3a') + ' [data-decision]')[0].textContent) &&
    p.q(question('q-7f3a') + ' [data-decision] details:not([open])').length === 1);
  click(question('q-7f3a') + ' [data-answer-option="AI Console data"]');
  await settle();
  check('questions: a single option corrects the oracle and shows pending', answer('q-7f3a', ['AI Console data']) &&
    /Answered, syncing/.test(p.q(question('q-7f3a'))[0].textContent) && !p.q(question('q-7f3a') + ' fieldset').length);
  p.q(question('q-open') + ' input[type=checkbox]').forEach((box) => box.click());
  click(question('q-open') + ' .oracle-multi button');
  await settle();
  check('questions: multi-select posts both selected options', answer('q-open', ['agent-memory', 'AI Console data']));
  check('questions: a question with no options has a text box alone',
    p.q(question('q-deferred') + ' fieldset textarea').length === 1 && !p.q(question('q-deferred') + ' fieldset details').length);
  write(question('q-deferred'), 'Review both pages.');
  click(question('q-deferred') + ' form button');
  await settle();
  check('questions: a text answer posts own with no labels', answer('q-deferred', [], 'Review both pages.'));
  clean('questions', p);
  reconciled('questions', p);
  check('oracle pages: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();

  // A question that asks for a run shows the command and Copy; the run's own states show in place
  // and take no buttons; a question without a run is drawn as before.
  const runOf = (qid, run) => {
    const feed = structuredClone(fixture);
    const q = feed.questions.find((item) => item.qid === qid);
    q.multi = false;
    q.options = [{ label: 'Run the command', description: null }, { label: 'Not now', description: null }];
    q.run = { command: 'cargo install --locked proofscan', ...run };
    return feed;
  };
  const runPage = async (feed) => {
    const f = allFeeds();
    f.projects = present(feed);
    return open(f, 'http://localhost' + prefix + '?project=decision-oracle#questions', false, undefined, undefined, null, {});
  };
  const ready = await runPage(runOf('q-open', { state: 'ready' }));
  const readyCard = ready.q(question('q-open'))[0];
  check('run: a ready row shows the command, its host and Copy, and no digest',
    readyCard.querySelector('[data-run-command]')?.textContent === 'cargo install --locked proofscan' &&
    !readyCard.querySelector('[data-run-sha]') &&
    /runs on the workstation as the configured user/.test(readyCard.textContent) && readyCard.querySelectorAll('[data-run-copy]').length === 1, readyCard.textContent);
  check('run: a ready row offers Run the command, Not now and Other answer',
    ['Run the command', 'Not now'].every((label) => readyCard.querySelector(`[data-answer-option="${label}"]`)) && /Other/.test(readyCard.textContent));
  readyCard.querySelector('[data-answer-option="Run the command"]').click();
  await settle();
  const runPost = ready.posted.at(-1)?.body;
  check('run: Run the command sends the one label and no own text',
    ready.posted.at(-1)?.path === prefix + 'api/oracle/answer' && runPost?.qid === 'q-open' &&
    JSON.stringify(runPost?.labels) === '["Run the command"]' && runPost?.own === null, JSON.stringify(runPost));
  check('run: ready page has no script errors', ready.errors.length === 0, ready.errors.join('\n'));
  ready.close();
  const doneRun = { state: 'done', finished_at: 1795000000, exit: 0, duration_s: 102, tail: 'Installed package proofscan v0.9.3' };
  const doneFeed = runOf('q-open', doneRun);
  doneFeed.questions.find((item) => item.qid === 'q-open').state = 'answered';
  const done = await runPage(doneFeed);
  const doneCard = done.q(question('q-open'))[0];
  check('run: a done row shows the exit, the time and the tail, and no buttons',
    /Succeeded/.test(doneCard.querySelector('.oracle-run-pill')?.textContent) && /exit 0 \u00b7 1m 42s \u00b7 at \d\d:\d\d:\d\d/.test(doneCard.textContent) && doneCard.querySelectorAll('.oracle-run-ok').length === 1 && doneCard.querySelector('[data-run-tail]')?.textContent === doneRun.tail &&
    !doneCard.querySelector('[data-answer-option]') && !doneCard.querySelector('fieldset'), doneCard.textContent);
  done.close();
  const failedFeed = runOf('q-open', { state: 'failed', exit: 2, duration_s: 5, tail: 'error: no such rev' });
  failedFeed.questions.find((item) => item.qid === 'q-open').state = 'answered';
  const failedPage = await runPage(failedFeed);
  const failedCard = failedPage.q(question('q-open'))[0];
  check('run: a failed row says the exit in the error colour and has no buttons',
    /Failed/.test(failedCard.querySelector('.oracle-run-pill')?.textContent) && /exit 2 \u00b7 5s/.test(failedCard.textContent) && failedCard.querySelectorAll('.oracle-run-bad').length === 1 &&
    !failedCard.querySelector('[data-answer-option]'), failedCard.textContent);
  failedPage.close();
  for (const [state, word, tone, line] of [['rejected', 'Rejected', 'unk', 'Passkey declined; nothing ran'], ['refused', 'Not run', 'warn', 'the command changed']]) {
    const endFeed = runOf('q-open', { state, root: state === 'rejected', reason: state === 'refused' ? 'the command changed' : undefined });
    endFeed.questions.find((item) => item.qid === 'q-open').state = 'answered';
    const endPage = await runPage(endFeed);
    const endCard = endPage.q(question('q-open'))[0];
    check(`run: a ${state} row shows ${word} with its reason and has no buttons`,
      endCard.querySelector('.oracle-run-pill')?.textContent === word && endCard.querySelectorAll('.oracle-run-' + tone).length === 1 &&
      endCard.textContent.includes(line) && !endCard.querySelector('[data-answer-option]'), endCard.textContent);
    endPage.close();
  }
  const runningFeed = runOf('q-open', { state: 'running', started_at: 1795000000 });
  runningFeed.questions.find((item) => item.qid === 'q-open').state = 'answered';
  const runningPage = await runPage(runningFeed);
  const runningCard = runningPage.q(question('q-open'))[0];
  check('run: a running row says so with the start time, is not folded away and has no buttons',
    /Running on the workstation, started \d\d:\d\d:\d\d/.test(runningCard.textContent) && !runningCard.closest('details') &&
    !runningCard.querySelector('[data-answer-option]'), runningCard.textContent);
  runningPage.close();
  const rootFeed = runOf('q-open', { state: 'ready', root: true, approve_url: 'https://vault.example/approve/abc' });
  const rootPage = await runPage(rootFeed);
  const rootCard = rootPage.q(question('q-open'))[0];
  const run = rootCard.querySelector('[data-answer-option="Run the command"]');
  const before = rootPage.posted.length;
  run.addEventListener('click', (event) => event.preventDefault());
  run.click();
  await settle();
  check('run: a root row says so, and Run the command is a new-tab link to the approver that sends no answer',
    /runs on the workstation as root, passkey required/.test(rootCard.textContent) && run.tagName === 'A' &&
    run.getAttribute('href') === 'https://vault.example/approve/abc' && run.target === '_blank' && rootPage.posted.length === before,
    run.outerHTML);
  rootPage.close();
  const unchanged = structuredClone(fixture);
  unchanged.questions.find((item) => item.qid === 'q-open').multi = false;
  const plain = await runPage(unchanged);
  check('run: a row without run is drawn as before',
    !plain.q('[data-run]').length && plain.q(question('q-open') + ' [data-answer-option]').length === 2, plain.q(question('q-open'))[0].textContent);
  plain.close();

  const projection = itemStatus;
  // A feed from a CLI that does not take cancels offers none.
  const older = allFeeds();
  const { capabilities: _, ...uncapable } = fx('projects.json');
  older.projects = present(uncapable);
  const noCancel = await open(older, 'http://localhost/#projects');
  check('projects: a CLI that does not take cancels gets no Cancel buttons',
    noCancel.q('[data-project-card]').length > 0 && !noCancel.q('[data-action=cancel]').length &&
    !noCancel.q('[data-step-cancel-button]').length && noCancel.q('[data-action=pause]').length > 0);
  check('no-cancel page: no script errors', noCancel.errors.length === 0, noCancel.errors.join('\n'));
  noCancel.close();
  // A cancel whose stop notice was not sent says why on its Done row or cancelled step, from the
  // card's state, whatever the console's record holds.
  const unsentReason = 'the stop notice was not sent: no session owns the card';
  const stoppedReason = 'a plan call that took effect after the cancel changed the plan it was made against';
  const cancelRecord = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, {
    failed: [{ id: 31, op: '000000000000000000000000000000b1', kind: 'control', target: 'house-notes', action: 'cancel', state: 'cancelled', step: null,
      outcome: 'stopped_holding', reason: stoppedReason }] });
  check('projects: a cancelled project whose stop notice was not sent says so in Done',
    cancelRecord.q('[data-done-project=old-scanner] [data-done-notice]')[0]?.textContent === unsentReason &&
    !cancelRecord.q('[data-oracle-results]').length, cancelRecord.q('[data-done-projects]')[0]?.textContent);
  check('projects: a cancelled step whose stop notice was not sent says so on the step',
    cancelRecord.q(card('lab-switch') + ' [data-step=cancelled] [data-step-notice]')[0]?.textContent === unsentReason &&
    cancelRecord.q('[data-step-notice]').length === 1, cancelRecord.q(card('lab-switch'))[0]?.textContent);
  check('projects: a cancel that stopped holding shows on its card with the reason',
    cancelRecord.q(card('house-notes') + ' [data-oracle-outcome=stopped_holding]')[0]?.textContent.startsWith('Cancel stopped holding: ' + stoppedReason),
    cancelRecord.q(card('house-notes'))[0]?.textContent);
  // A note the oracle found undeliverable that reached its session by hand says so, not as a failure.
  const handReason = 'to local_f191e0b6-3738-4624-8db6-eadd0a26416d at 2026-11-28T09:00:39Z';
  const byHand = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, {
    failed: [{ id: 32, op: null, kind: 'control', target: 'house-notes', action: 'note', state: 'queued', step: null,
      outcome: 'delivered_by_hand', reason: handReason }] });
  const handRow = byHand.q(card('house-notes') + ' [data-oracle-outcome=delivered_by_hand]')[0];
  check('projects: a note delivered by hand says to whom and when, not undeliverable',
    handRow?.textContent.startsWith('Note was delivered by hand ' + handReason) && !handRow.classList.contains('t-bad'),
    byHand.q(card('house-notes'))[0]?.textContent);
  check('by-hand page: no script errors', byHand.errors.length === 0, byHand.errors.join('\n'));
  byHand.close();
  const houseCard = fixture.projects.find((project) => project.id === 'house-notes');
  check('projects: the derived card says which cancel stopped holding and why',
    cancelRecord.q(card('house-notes') + ' [data-released] [data-released-cancel=""]')[0]?.textContent ===
      'The cancel of this card (Cancelled by lewis: ' + houseCard.released[0].cancel.reason + ') stopped holding: ' + houseCard.released[0].reason,
    cancelRecord.q(card('house-notes'))[0]?.textContent);
  check('projects: a released step cancel includes its original position',
    cancelRecord.q(card('house-notes') + ' [data-released-cancel="Write notes"]')[0]?.textContent
      .startsWith('The cancel of step 2 (Write notes) (Cancelled by lewis:') === true,
    cancelRecord.q(card('house-notes'))[0]?.textContent);
  check('projects: plan calls with unrecognized results show with their agent and version',
    /^Unrecognized result: 1 plan call from codex 0\.172\.0 changed nothing/.test(cancelRecord.q(card('house-notes') + ' [data-unrecognized=codex]')[0]?.textContent ?? '') &&
    !cancelRecord.q(card('decision-oracle') + ' [data-unrecognized]').length, cancelRecord.q(card('house-notes'))[0]?.textContent);
  check('cancel record: no script errors', cancelRecord.errors.length === 0, cancelRecord.errors.join('\n'));
  cancelRecord.close();
  // The stub console's state from now on: the board, its pending items and its failed ones.
  const renderReply = (client, data, pending, failed = []) => {
    client.stub.served = { now: NOW, feeds: { ...feeds, projects: present(data) }, oracle: consoleRecord(pending.map(projection), failed) };
    client.dom.window.__aiConsole.apply(JSON.stringify(client.stub.served));
  };
  // A failure as the console records it with its item.
  const failure = (item, outcome, reason) => {
    const { state, ...row } = projection(item);
    return { ...row, outcome, reason };
  };
  const result = ({ outcome, reason, id, op }) => ({ id, op, outcome, reason });
  // A cancel carries the card's view as the feed has it when Confirm is pressed, not when the
  // confirm opened: a step change in between is sent as the new view, which the CLI then checks.
  const viewed = await open(feeds, 'http://localhost/#projects');
  viewed.doc.querySelector(card('lab-switch') + ' [data-action=cancel]').click();
  const restepped = structuredClone(fixture);
  const labSwitch = restepped.projects.find((project) => project.id === 'lab-switch');
  labSwitch.steps.push({ title: 'Label the switch', status: 'pending', note: null });
  labSwitch.seen = { ...labSwitch.seen, plan_revision: '00000000000000aa' };
  renderReply(viewed, restepped, []);
  viewed.doc.querySelector(card('lab-switch') + ' [data-cancel-send]').click();
  await settle();
  check('projects: a cancel takes the card\'s view when Confirm is pressed',
    viewed.posted.at(-1)?.body?.action === 'cancel' && viewed.posted.at(-1).body.seen?.plan_revision === '00000000000000aa',
    JSON.stringify(viewed.posted.at(-1)?.body));
  check('confirm-time view: no script errors', viewed.errors.length === 0, viewed.errors.join('\n'));
  viewed.close();
  oracle.pending = [
    { ...inbox.items[0], qid: 'q-open' },
    ...inbox.items.filter((item) => ['pause', 'note'].includes(item.action)),
  ].map(projection);
  const unacknowledged = { ...fixture, inbox_results: [] };
  const pendingFeeds = { ...feeds, projects: present(unacknowledged) };
  const reload = await open(pendingFeeds, 'http://localhost/?project=decision-oracle', false, undefined, undefined, null, oracle);
  check('questions: direct filter works and reload shows the persisted pending answer',
    reload.q('[data-question-group]').length === 1 && reload.q(question('q-open') + ' [data-answer-syncing]').length === 1 &&
    !reload.q(question('q-open') + ' .oracle-answer').length);
  await reload.tab('projects');
  // An answer on its way leaves the question open until the CLI records it: it is still counted,
  // and the waiting card says the answer is syncing.
  check('projects: reload shows pending controls and keeps counting a question whose answer is syncing',
    /Paused, syncing.*Note queued/.test(reload.q(card('decision-oracle'))[0].textContent) &&
    reload.q('[data-questions-link=decision-oracle]')[0].textContent === '2 open questions' &&
    reload.q('[data-waiting]')[0]?.dataset.waiting === '2' && reload.q('[data-waiting-question="q-open"] [data-answer-syncing]').length === 1);
  const changed = structuredClone(fixture);
  changed.inbox_results = oracle.pending.map(({ id, op }) => ({ id, op, outcome: 'applied', reason: null }));
  renderReply(reload, changed, []);
  check('oracle pages: applied entries stop showing pending state', !/syncing|Note queued/.test(reload.q('#view')[0].textContent));
  const projectCard = reload.q(card('decision-oracle'))[0];
  const savedToggle = projectCard.querySelector('[data-step-toggle]');
  savedToggle?.click();
  const noteEditor = projectCard.querySelector('details');
  noteEditor.querySelector('summary').click();
  const noteField = noteEditor.querySelector('textarea');
  noteField.value = 'Keep editing this note.';
  noteField.dispatchEvent(new reload.dom.window.Event('input'));
  noteField.focus();
  noteField.setSelectionRange(5, 12, 'backward');
  const reordered = structuredClone(changed);
  reordered.at = '2026-11-27T06:01:00Z';
  reordered.projects[0].priority = 5;
  reordered.projects[0].steps[0].title = 'Updated first step';
  renderReply(reload, reordered, []);
  check('projects: a reordered card keeps its step disclosure and mounted note editor, selection and draft',
    reload.q('[data-project-card]')[1] === projectCard &&
    projectCard.querySelector('[data-step-toggle]') === savedToggle && savedToggle?.getAttribute('aria-expanded') === 'true' &&
    reload.doc.getElementById(savedToggle?.getAttribute('aria-controls'))?.hidden === false &&
    projectCard.textContent.includes('Updated first step') &&
    reload.doc.activeElement === noteField && noteField.isConnected && noteEditor.open &&
    noteField.value === 'Keep editing this note.' && noteField.selectionStart === 5 &&
    noteField.selectionEnd === 12 && noteField.selectionDirection === 'backward');
  await reload.tab('questions');
  const other = reload.q(question('q-open') + ' fieldset details')[0];
  other.querySelector('summary').click();
  const field = other.querySelector('textarea');
  field.value = 'A third option';
  field.dispatchEvent(new reload.dom.window.Event('input'));
  field.focus();
  field.setSelectionRange(10, 10);
  const refreshed = structuredClone(reordered);
  refreshed.at = '2026-11-27T06:02:00Z';
  refreshed.profile.score_pct = 81;
  renderReply(reload, refreshed, []);
  check('questions: a changed snapshot preserves the mounted editor, focus, caret and draft',
    reload.q(question('q-open') + ' textarea')[0] === field && reload.doc.activeElement === field &&
    field.selectionStart === 10 && field.selectionEnd === 10 && field.value === 'A third option' &&
    other.open && /81%/.test(reload.q('[data-profile]')[0].textContent));
  other.querySelector('form button').click();
  await settle();
  check('questions: Other posts its text with no labels', reload.posted[0]?.body.own === 'A third option' &&
    reload.posted[0].body.labels.length === 0);
  const closingField = reload.q(question('q-deferred') + ' textarea')[0];
  closingField.focus();
  const closed = structuredClone(refreshed);
  closed.at = '2026-11-27T06:03:00Z';
  closed.questions.find((q) => q.qid === 'q-deferred').state = 'closed';
  renderReply(reload, closed, []);
  check('questions: a closed question removes the editor and moves to Resolved',
    !closingField.isConnected && reload.doc.activeElement !== closingField &&
    reload.q('.oracle-resolved ' + question('q-deferred') + '[data-question-state=closed]').length === 1 &&
    !reload.q(question('q-deferred') + ' fieldset').length);
  reload.close();

  // R7-1: the console recorded a Down whose reply was lost. The op stays in the outbox, the card says
  // so and takes no second Down, and the console's next reading acknowledges it: one item.
  const timeout = { dropReceipt: true };
  const retried = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, timeout);
  const down = card('decision-oracle') + ' [data-action=down]';
  retried.q(down)[0].click();
  await settle();
  const unconfirmed = /Not confirmed, retrying: the console could not be reached/.test(retried.q(card('decision-oracle'))[0].textContent);
  const blocked = retried.q(down)[0].closest('fieldset').disabled;
  retried.q(down)[0].click();
  await settle();
  const queued = timeout.receipts.values().next().value;
  renderReply(retried, fixture, [queued]);
  const outboxLeft = JSON.parse(retried.dom.window.localStorage.getItem('ai-console.oracle.outbox') || '{}');
  check('projects: a lost reply followed by a second click records one item, and the next reading acknowledges it',
    unconfirmed && blocked && retried.posted.length === 1 && timeout.receipts.size === 1 && !Object.keys(outboxLeft).length &&
    /Priority 2(?!\d)/.test(retried.q(card('decision-oracle'))[0].textContent) && /Move down, syncing/.test(retried.q(card('decision-oracle'))[0].textContent) &&
    !/Not confirmed/.test(retried.q(card('decision-oracle'))[0].textContent),
    retried.q(card('decision-oracle'))[0].textContent);
  const rejected = failure(queued, 'rejected', 'unknown project');
  renderReply(retried, { ...fixture, inbox_results: [result(rejected)] }, [], [rejected]);
  check('projects: a rejected local receipt clears the optimistic priority and reports the action and reason on its card',
    /Priority 1/.test(retried.q(card('decision-oracle'))[0].textContent) &&
    /Down was rejected: unknown project/.test(retried.q(card('decision-oracle') + ' [data-oracle-outcome=rejected]')[0]?.textContent ?? '') &&
    !retried.q('[data-oracle-results]').length, retried.q('#view')[0].textContent);
  reconciled('projects with a rejected receipt', retried);
  retried.q(card('decision-oracle') + ' [data-oracle-outcome] button')[0].click();
  const heldRejections = [rejected];
  check('projects: a card\'s rejection can be dismissed', !retried.q('[data-oracle-outcome]').length && !retried.q('[data-oracle-results]').length);
  retried.q(down)[0].click();
  await settle();
  check('projects: a separate Down gets a new operation key', timeout.receipts.size === 2);

  const applied = timeout.receipts.get(retried.posted.at(-1).body.op);
  const waiting = { ...inbox.items[0], qid: 'q-open' };
  const watcher = structuredClone(fixture);
  watcher.projects[0].priority = 2;
  watcher.inbox_results = [{ id: applied.id, op: applied.op, outcome: 'applied', reason: null }];
  renderReply(retried, watcher, [waiting], heldRejections);
  check('projects: watcher snapshot absorbs an applied Down while an earlier answer is pending',
    /Priority 2/.test(retried.q(card('decision-oracle'))[0].textContent) &&
    !/Move down, syncing/.test(retried.q(card('decision-oracle'))[0].textContent));
  await retried.tab('questions');
  check('questions: watcher snapshot leaves an earlier answer pending',
    retried.q(question('q-open') + ' [data-answer-syncing]').length === 1);
  const closedAnswer = failure(waiting, 'rejected', 'question closed');
  watcher.inbox_results.push(result(closedAnswer));
  watcher.questions.find((q) => q.qid === 'q-open').state = 'closed';
  heldRejections.push(closedAnswer);
  renderReply(retried, watcher, [], heldRejections);
  check('questions: a rejection from elsewhere removes the syncing state and shows why on its card',
    !retried.q(question('q-open') + ' [data-answer-syncing]').length &&
    /Answer was rejected: question closed/.test(retried.q(question('q-open') + ' [data-oracle-outcome=rejected]')[0]?.textContent ?? '') &&
    !retried.q('.oracle-resolved ' + question('q-open')).length && !retried.q('[data-oracle-results]').length);
  retried.q(question('q-open') + ' [data-oracle-outcome] button')[0].click();
  renderReply(retried, watcher, [], heldRejections);
  check('questions: a dismissed failure stays dismissed across feed refreshes', !retried.q('[data-oracle-outcome]').length &&
    !retried.q('[data-oracle-results]').length);
  retried.q(question('q-7f3a') + ' [data-answer-option]')[0].click();
  await settle();
  const turnedDown = timeout.receipts.get(retried.posted.at(-1).body.op);
  const closedOn = structuredClone(watcher);
  const turnedDownResult = failure(turnedDown, 'rejected', 'question closed');
  closedOn.inbox_results.push(result(turnedDownResult));
  closedOn.questions.find((q) => q.qid === 'q-7f3a').state = 'closed';
  renderReply(retried, closedOn, [], [...heldRejections, turnedDownResult]);
  check('questions: a rejected answer stays in view with its reason, not in Resolved or the banner',
    retried.q(question('q-7f3a') + ' [data-oracle-outcome=rejected]').length === 1 && !retried.q('.oracle-resolved ' + question('q-7f3a')).length &&
    /Answer was rejected: question closed/.test(retried.q(question('q-7f3a'))[0]?.textContent ?? '') && !retried.q('[data-oracle-results]').length,
    retried.q('#view')[0].textContent);
  retried.close();

  // A failure goes on its card when the view draws that card, and in the banner otherwise.
  const placed = {};
  const views = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, placed);
  const viewsClick = (selector) => views.doc.querySelector(selector).click();
  await views.tab('projects');
  viewsClick(card('decision-oracle') + ' [data-action=down]');
  await settle();
  await views.tab('questions');
  viewsClick(question('q-7f3a') + ' [data-answer-option]');
  await settle();
  const [lowered, chosen] = placed.receipts.values();
  const failures = [failure(lowered, 'rejected', 'project finished'), failure(chosen, 'undeliverable', 'answer options changed')];
  const decided = { ...fixture, inbox_results: failures.map(result) };
  renderReply(views, decided, [], failures);
  const banner = () => views.q('[data-oracle-results]')[0]?.textContent ?? '';
  check('questions: a rejected control shows in the banner, as the Questions page draws no project card',
    /Down was rejected: project finished \(decision-oracle\)/.test(banner()) &&
    views.q(question('q-7f3a') + ' [data-oracle-outcome=undeliverable]').length === 1 && !/Answer was/.test(banner()), banner());
  await views.tab('projects');
  check('projects: a failed answer shows in the banner, as the Projects page draws no question card',
    /Answer was undeliverable: answer options changed \(q-7f3a\)/.test(banner()) &&
    views.q(card('decision-oracle') + ' [data-oracle-outcome=rejected]').length === 1 && !/Down was/.test(banner()), banner());
  viewsClick('[data-questions-link=house-notes]');
  await settle();
  check('questions: a project filter moves failures of the projects it hides to the banner',
    /Answer was undeliverable/.test(banner()) && /Down was rejected/.test(banner()) && !views.q('[data-oracle-outcome]').length, banner());
  await views.tab('projects');
  // A day on, the feed moves both to inbox_done; the console still holds their outcomes.
  const aged = { ...fixture, inbox_results: [], inbox_done: failures.map(({ id, op }) => ({ id, op })) };
  renderReply(views, aged, [], failures);
  check('projects: a failure stays on its card after the feed moves it to inbox_done',
    /Down was rejected: project finished/.test(views.q(card('decision-oracle') + ' [data-oracle-outcome=rejected]')[0]?.textContent ?? ''),
    views.q('#view')[0].textContent);
  views.q(card('decision-oracle') + ' [data-oracle-outcome] button')[0].click();
  renderReply(views, aged, [], failures);
  check('projects: a dismissed failure stays dismissed while the console holds it',
    !views.q('[data-oracle-outcome]').length && /Answer was undeliverable/.test(banner()));
  reconciled('projects with failures', views);
  check('oracle failures: no script errors', views.errors.length === 0, views.errors.join('\n'));
  views.close();

  const sparse = structuredClone(fixture);
  sparse.projects.forEach((project, i) => { project.priority = (i + 1) * 10; });
  sparse.projects[0].orchestrator = null;
  sparse.projects[0].control_route = { deliverable: false, reason: 'No session is bound' };
  sparse.questions[0].project = null;
  sparse.summary.items[0].project = null;
  sparse.profile = { score_pct: 79 };
  const up = inbox.items.find((item) => item.action === 'up');
  const interop = await open({ ...feeds, projects: present(sparse) }, 'http://localhost/#projects', false, undefined, undefined, null,
    { pending: [projection({ ...up, id: lastId + 1, project: 'house-notes' })] });
  check('projects: pending Up adjusts the priority by one when priorities are sparse',
    interop.q('[data-project-card]')[0].dataset.projectCard === 'decision-oracle' &&
    /Priority 19/.test(interop.q(card('house-notes'))[0].textContent));
  await interop.tab('questions');
  check('questions: producer metadata may be absent or null',
    interop.q(question('q-7f3a'))[0].closest('[data-question-group]').querySelector('h2').textContent === 'Unassigned' &&
    /Unassigned/.test(interop.q('[data-morning-summary]')[0].textContent) &&
    /Latest blind score 79%/.test(interop.q('[data-profile]')[0].textContent));
  interop.close();

  const retry = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, { accessFailures: 1 });
  check('projects: unavailable ingress access leaves controls disabled', retry.q('[data-oracle-read-only]').length === 1);
  renderReply(retry, fixture, []);
  await settle();
  check('projects: the next feed poll retries a transient ingress access failure',
    !retry.q('[data-oracle-read-only]').length && !retry.q('fieldset:disabled').length);
  retry.close();

  const lan = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, { writable: false });
  lan.q(card('decision-oracle') + ' [data-action=pause]')[0].click();
  check('projects: LAN can read the board and gets disabled controls', lan.q('[data-oracle-read-only]').length === 1 &&
    lan.q('fieldset:disabled').length === fixture.projects.length && !lan.posted.length);
  await lan.tab('questions');
  lan.q(question('q-7f3a') + ' [data-answer-option]')[0].click();
  check('questions: LAN can read questions but cannot submit answers', lan.q('[data-oracle-read-only]').length === 1 &&
    lan.q('fieldset:disabled').length === 3 && !lan.posted.length);
  lan.close();

  const refused = await open(feeds, 'http://localhost/#questions', false, undefined, undefined, null, { forceRefusal: true });
  refused.q(question('q-7f3a') + ' [data-answer-option]')[0].click();
  await settle();
  check('questions: HTTP 403 is shown as a refusal without a pending answer',
    /Open AI Console through Home Assistant/.test(refused.q(question('q-7f3a') + ' [role=alert]')[0].textContent) &&
    !refused.q('[data-answer-syncing]').length);
  refused.close();
});

// Unconfirmed submissions, legacy feeds, session bindings and editor identity across feed changes.
section(async () => {
  const fixture = fx('projects.json');
  const feeds = allFeeds();
  const card = (id) => `[data-project-card="${id}"]`;
  const question = (id) => `[data-question="${id}"]`;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const reply = (client, data, pending = []) => client.dom.window.__aiConsole.apply(JSON.stringify({
    now: NOW, feeds: { ...feeds, projects: present(data) }, oracle: consoleRecord(pending),
  }));
  const actions = card('decision-oracle') + ' fieldset[data-oracle-key=actions]';

  // A pending item is the console's: a reload shows it from the console's state, and the page keeps
  // nothing of its inbox in browser storage but the outbox of unacknowledged sends and the dismissals.
  const posting = {};
  const first = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, posting);
  first.q(card('decision-oracle') + ' [data-action=down]')[0].click();
  await settle();
  // Only the outbox, empty once the console acknowledged the send, and the dismissals.
  const stored = Object.keys(first.dom.window.localStorage).filter((key) => key.startsWith('ai-console.oracle') &&
    !(key === 'ai-console.oracle.outbox' && first.dom.window.localStorage.getItem(key) === '{}') && key !== 'ai-console.oracle.dismissed');
  first.close();
  check('oracle pages: the page keeps no inbox state in browser storage', stored.length === 0, stored.join(', '));
  const receipt = posting.receipts.values().next().value;
  const op = receipt.op;
  const pendingDown = { id: receipt.id, op, kind: 'control', target: 'decision-oracle', action: 'down', state: 'queued' };
  const reloaded = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, { pending: [pendingDown] });
  check('projects: a pending Down survives a reload, from the console\'s state',
    /Move down, syncing/.test(reloaded.q(card('decision-oracle'))[0].textContent) && /Priority 2(?!\d)/.test(reloaded.q(card('decision-oracle'))[0].textContent) &&
    !reloaded.posted.length && !reloaded.q(actions + ':disabled').length);
  reloaded.close();

  // R7-2: the page is reloaded while a send is open, before or after the console recorded it. The
  // outbox was written before the POST, so the reloaded page sends the same op again, or finds it
  // acknowledged in the console's first reading; either way the console holds one item.
  for (const when of ['before', 'after']) {
    const sending = { hang: when };
    const left = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, sending);
    left.q(card('decision-oracle') + ' [data-action=down]')[0].click();
    await settle();
    const sendingShown = /Sending…/.test(left.q(card('decision-oracle'))[0].textContent);
    const saved = left.dom.window.localStorage.getItem('ai-console.oracle.outbox');
    const storage = saved == null ? {} : { 'ai-console.oracle.outbox': saved };
    const sentOp = left.posted[0]?.body.op;
    left.close();
    delete sending.hang;
    const back = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, { ...sending, storage });
    await settle();
    check(`projects: a reload during a send (reply lost ${when} the record) sends only the same op and the console holds one item`,
      sendingShown && back.posted.length === (when === 'before' ? 1 : 0) && back.posted.every((sent) => sent.body.op === sentOp) && back.stub.receipts?.size === 1 &&
      [...back.stub.receipts.keys()][0] === sentOp && /Move down, syncing/.test(back.q(card('decision-oracle'))[0].textContent) &&
      JSON.parse(back.dom.window.localStorage.getItem('ai-console.oracle.outbox') || '{}')['project:decision-oracle'] === undefined,
      back.q(card('decision-oracle'))[0].textContent + ' posted ' + back.posted.length);
    back.close();
  }

  // A send the console failed to save is retried with the same op once due; a send it then refuses
  // with a reason leaves the outbox and shows the reason on the card.
  const flaky = { serverErrors: 1 };
  const retrying = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, flaky);
  retrying.q(card('decision-oracle') + ' [data-action=down]')[0].click();
  await settle();
  const notConfirmed = /Not confirmed, retrying: Cannot save the oracle inbox/.test(retrying.q(card('decision-oracle'))[0].textContent);
  const box = () => JSON.parse(retrying.dom.window.localStorage.getItem('ai-console.oracle.outbox') || '{}');
  const due = box();
  if (due['project:decision-oracle']) due['project:decision-oracle'].next = 0;
  retrying.dom.window.localStorage.setItem('ai-console.oracle.outbox', JSON.stringify(due));
  flaky.refusal = 'Project decision-oracle is finished';
  retrying.dom.window.document.dispatchEvent(new retrying.dom.window.Event('visibilitychange'));
  await settle();
  check('projects: a failed send is retried with the same op, and a 4xx then leaves the outbox with its reason on the card',
    notConfirmed && retrying.posted.length === 2 && retrying.posted[0].body.op === retrying.posted[1].body.op &&
    !Object.keys(box()).length && /Project decision-oracle is finished/.test(retrying.q(card('decision-oracle') + ' [role=alert]')[0]?.textContent ?? '') &&
    !retrying.q(actions + ':disabled').length, retrying.q(card('decision-oracle'))[0].textContent + ' posted ' + retrying.posted.length);
  retrying.close();

  // A failed POST waits 15 s for its next try, but a reload sends it at the first reading.
  const waiting = { 'project:decision-oracle': { op: 'cd'.repeat(16), endpoint: 'control',
    body: { project: 'decision-oracle', action: 'down', op: 'cd'.repeat(16) }, created: Date.now() - 5000, next: Date.now() + 60000, tries: 1, error: 'the console could not be reached (timeout)' } };
  waiting['project:house-notes'] = { op: 'ef'.repeat(16), endpoint: 'control',
    body: { project: 'house-notes', action: 'halt', session: 'e2e-session', op: 'ef'.repeat(16) },
    created: Date.now() - 5000, next: 0, tries: 1 };
  const resent = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, { storage: { 'ai-console.oracle.outbox': JSON.stringify(waiting) } });
  await settle();
  check('projects: a reload retries a supported entry with its op and discards legacy Halt',
    resent.posted.length === 1 && resent.posted[0].body.op === 'cd'.repeat(16) && resent.stub.receipts?.size === 1,
    'posted ' + resent.posted.length);
  resent.close();

  // Storage that refuses outbox writes over a saved `{}`: the outbox lives in memory, so the click
  // is still sent and shows Sending.
  const full = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null,
    { storage: { 'ai-console.oracle.outbox': '{}' }, outboxWritesFail: true, hang: 'before' });
  full.q(card('decision-oracle') + ' [data-action=down]')[0].click();
  await settle();
  check('projects: with outbox writes refused, a click is still posted and shows Sending',
    full.posted.length === 1 && /Sending…/.test(full.q(card('decision-oracle'))[0].textContent) && !full.errors.length,
    full.q(card('decision-oracle'))[0].textContent + ' posted ' + full.posted.length + ' ' + full.errors.join(' '));
  full.close();

  // An op the console has not acknowledged in 24 hours stops and shows as an error, never dropped
  // silently, until dismissed.
  const stale = { 'project:decision-oracle': { op: 'ab'.repeat(16), endpoint: 'control',
    body: { project: 'decision-oracle', action: 'down', op: 'ab'.repeat(16) }, created: Date.now() - 25 * 3600 * 1000, next: 0, tries: 90, error: 'the console could not be reached (timeout)' } };
  const expired = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, { storage: { 'ai-console.oracle.outbox': JSON.stringify(stale) } });
  await settle();
  check('projects: an op unacknowledged for 24 hours is no longer sent and shows as an error on its card',
    !expired.posted.length && /Down was not confirmed in 24 hours/.test(expired.q(card('decision-oracle') + ' [role=alert]')[0]?.textContent ?? '') &&
    !expired.q(actions + ':disabled').length, expired.q(card('decision-oracle'))[0].textContent);
  expired.q(card('decision-oracle') + ' [data-oracle-key=dismiss-send]')[0]?.click();
  check('projects: a dismissed expired send leaves the outbox',
    !Object.keys(JSON.parse(expired.dom.window.localStorage.getItem('ai-console.oracle.outbox') || '{}')).length && !expired.q(card('decision-oracle') + ' [role=alert]').length);
  check('outbox: no script errors', expired.errors.length === 0 && retrying.errors.length === 0, [...expired.errors, ...retrying.errors].join('\n'));
  expired.close();

  // A post the console refuses shows its reason on the card at once, and nothing pends.
  const refusing = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, { forceRefusal: true });
  refusing.q(card('decision-oracle') + ' [data-action=down]')[0].click();
  await settle();
  check('projects: a refused post shows the console\'s reason on the card at once',
    /Open AI Console through Home Assistant/.test(refusing.q(card('decision-oracle') + ' [role=alert]')[0]?.textContent ?? '') &&
    !/syncing/.test(refusing.q(card('decision-oracle'))[0].textContent));
  refusing.q(card('decision-oracle') + ' [data-oracle-key=dismiss-send]')[0]?.click();
  check('projects: a send error is dismissed from the card', !refusing.q(card('decision-oracle') + ' [role=alert]').length);
  refusing.close();

  // An outcome the console serves from the CLI's ledger, for an item its record lacks after a
  // restore, has no detail: a failure shows in the banner by its id.
  const ledgerOnly = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, {
    served: { now: NOW, feeds, oracle: { generation: 2, items: [
      { id: 40, op: 'ef'.repeat(16), kind: null, target: null, action: null, state: null, decided: true, outcome: 'rejected', reason: 'unknown project' },
      { id: 41, op: 'fe'.repeat(16), kind: null, target: null, action: null, state: null, decided: true, outcome: 'applied', reason: null },
    ] } },
  });
  check('projects: an outcome served without its item shows in the banner by id, and an applied one shows nothing',
    /Request 40 was rejected: unknown project/.test(ledgerOnly.q('[data-oracle-results]')[0]?.textContent ?? '') &&
    !/syncing/.test(ledgerOnly.q('#view')[0].textContent), ledgerOnly.q('#view')[0].textContent);
  check('oracle served state: no script errors', ledgerOnly.errors.length === 0 && refusing.errors.length === 0, [...ledgerOnly.errors, ...refusing.errors].join('\n'));
  ledgerOnly.close();

  const legacy = structuredClone(fixture);
  delete legacy.inbox_results;
  delete legacy.inbox_done;
  legacy.inbox_applied = receipt.id - 1;
  legacy.projects.forEach((project) => { delete project.control_route; });
  legacy.projects[0].priority = 2;
  const old = await open({ ...feeds, projects: present(legacy) }, 'http://localhost/#projects', false, undefined, undefined, null, { pending: [pendingDown] });
  check('projects: a cursor feed shows the authoritative priority instead of replaying a move it may hold',
    /Priority 2(?!\d)/.test(old.q(card('decision-oracle'))[0].textContent) && /Move down, syncing/.test(old.q(card('decision-oracle'))[0].textContent));
  const reason = 'The oracle CLI does not check session bindings yet';
  check('projects: a feed without session routes disables Pause and Note',
    ['pause', 'note'].every((action) => old.q(card('decision-oracle') + ` [data-action=${action}]`).some((b) => b.disabled && b.title === reason)) &&
    !old.q(card('decision-oracle') + ' [data-action=down]')[0].disabled);
  old.close();

  const bound = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, {});
  const noteCard = bound.q(card('decision-oracle'))[0];
  noteCard.querySelector('details summary').click();
  const note = noteCard.querySelector('textarea');
  note.value = 'Pick this up.';
  note.dispatchEvent(new bound.dom.window.Event('input'));
  const rebound = structuredClone(fixture);
  rebound.projects[0].orchestrator.session = 'replacement-session';
  reply(bound, rebound);
  const kept = noteCard.querySelector('textarea') === note && note.value === 'Pick this up.';
  check('projects: a note draft whose session the feed rebinds says the session changed',
    kept && /Session changed/.test(noteCard.querySelector('[data-session-changed]')?.textContent ?? ''), noteCard.textContent);
  reconciled('projects with a session-changed note', bound);
  noteCard.querySelector('form button').click();
  await settle();
  const begunFor = fixture.projects[0].orchestrator.session;
  check('projects: a note carries the session shown when typing began, not the one bound when it is sent',
    bound.posted.at(-1)?.body.session === begunFor && bound.posted.at(-1).body.text === 'Pick this up.', JSON.stringify(bound.posted.at(-1)?.body));
  reply(bound, rebound);
  check('projects: a draft cleared by its receipt starts unbound', !noteCard.querySelector('[data-session-changed]'));
  const fresh = noteCard.querySelector('textarea');
  fresh.value = 'For the new session.';
  fresh.dispatchEvent(new bound.dom.window.Event('input'));
  noteCard.querySelector('form button').click();
  await settle();
  check('projects: a note begun after the rebind carries the new session', bound.posted.at(-1)?.body.session === 'replacement-session');
  const third = noteCard.querySelector('textarea');
  third.value = 'Begun before a second rebind.';
  third.dispatchEvent(new bound.dom.window.Event('input'));
  const again = structuredClone(rebound);
  again.projects[0].orchestrator.session = 'third-session';
  reply(bound, again);
  noteCard.querySelector('[data-session-changed] button').click();
  check('projects: rebinding a changed draft to the shown session clears the notice', !noteCard.querySelector('[data-session-changed]'));
  noteCard.querySelector('form button').click();
  await settle();
  check('projects: a rebound draft carries the shown session', bound.posted.at(-1)?.body.session === 'third-session' &&
    bound.posted.at(-1).body.text === 'Begun before a second rebind.');
  check('projects: session binding: no script errors', bound.errors.length === 0, bound.errors.join('\n'));
  bound.close();

  const stray = structuredClone(fixture);
  stray.projects.forEach((project) => { project.state = 'active'; project.steps = project.steps.filter((step) => !['waiting', 'blocked'].includes(step.status)); });
  stray.questions.find((q) => q.qid === 'q-open').project = null;
  stray.questions.find((q) => q.qid === 'q-deferred').project = 'gnome-snip';
  stray.questions.find((q) => q.qid === 'q-7f3a').project = 'gone-project';
  stray.questions.find((q) => q.qid === 'q-7f3a').state = 'open';
  const strays = await open({ ...feeds, projects: present(stray) }, 'http://localhost/#projects', false, undefined, undefined, null, {});
  const groupOf = (id) => strays.q(`[data-waiting-project="${id}"]`)[0];
  check('projects: questions with no project or a project off the board are on the waiting card',
    strays.q('[data-waiting-project]').map((e) => e.dataset.waitingProject).join() === 'off-board,unassigned' &&
    strays.q('[data-waiting]')[0]?.dataset.waiting === '3' &&
    /Off the board/.test(groupOf('off-board')?.textContent ?? '') && /Unassigned/.test(groupOf('unassigned')?.textContent ?? '') &&
    groupOf('off-board').querySelectorAll('[data-waiting-question]').length === 2 && /Snip/.test(groupOf('off-board').textContent) &&
    /gone-project/.test(groupOf('off-board').textContent) &&
    groupOf('unassigned').querySelector('[data-waiting-question]')?.dataset.waitingQuestion === 'q-open',
    strays.q('[data-waiting]')[0]?.textContent);
  reconciled('projects with stray questions', strays);
  strays.close();

  const focus = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, {});
  const downButton = focus.q(card('decision-oracle') + ' [data-action=down]')[0];
  downButton.focus();
  const moved = structuredClone(fixture);
  moved.projects[0].steps[0].title = 'Renamed step';
  reply(focus, moved);
  check('projects: a changed feed keeps focus on the focused control', focus.doc.activeElement === downButton && downButton.isConnected,
    focus.doc.activeElement?.outerHTML.slice(0, 80));
  const paused = structuredClone(moved);
  paused.projects[0].control = 'paused';
  reply(focus, paused);
  focus.q(card('decision-oracle') + ' [data-action=resume]')[0].click();
  await settle();
  check('projects: a control redrawn for a new state runs the new state\'s action',
    focus.posted.at(-1)?.body.action === 'resume', JSON.stringify(focus.posted.at(-1)?.body));
  const noteBox = focus.q(card('decision-oracle'))[0];
  noteBox.querySelector('details summary').click();
  const typeNote = (text) => {
    const area = noteBox.querySelector('textarea');
    area.value = text;
    area.dispatchEvent(new focus.dom.window.Event('input'));
  };
  typeNote('First note.');
  noteBox.querySelector('form button').click();
  await settle();
  typeNote('Second note.');
  noteBox.querySelector('form button').click();
  await settle();
  check('projects: a second note after the first is sent posts the second note\'s text',
    focus.posted.filter((post) => post.body.action === 'note').map((post) => post.body.text).join() === 'First note.,Second note.',
    focus.posted.filter((post) => post.body.action === 'note').map((post) => post.body.text).join());
  reconciled('projects after two notes', focus);
  check('projects: focus and note edge cases: no script errors', focus.errors.length === 0, focus.errors.join('\n'));
  focus.close();

  const editing = await open(feeds, 'http://localhost/#questions', false, undefined, undefined, null, {});
  const other = editing.q(question('q-open') + ' details')[0];
  other.querySelector('summary').click();
  const field = other.querySelector('textarea');
  field.value = 'Somewhere else';
  field.dispatchEvent(new editing.dom.window.Event('input'));
  field.focus();
  field.setSelectionRange(4, 9);
  const deferred = structuredClone(fixture);
  deferred.questions.find((q) => q.qid === 'q-open').state = 'deferred';
  reply(editing, deferred);
  check('questions: an open question that turns deferred keeps the focused editor, selection and draft',
    editing.q(question('q-open') + '[data-question-state=deferred] textarea')[0] === field && editing.doc.activeElement === field &&
    field.value === 'Somewhere else' && field.selectionStart === 4 && field.selectionEnd === 9);
  const answered = structuredClone(deferred);
  Object.assign(answered.questions.find((q) => q.qid === 'q-open'), {
    state: 'oracle', oracle: { labels: ['agent-memory'], own: null, confidence: 0.8, decision: 'answered', reasons: 'Precedent.' },
  });
  reply(editing, answered);
  check('questions: an oracle answer relabels the send button and keeps the focused editor',
    editing.q(question('q-open') + ' textarea')[0] === field && editing.doc.activeElement === field &&
    other.querySelector('form button').textContent === 'Send correction' && !other.querySelector('form button').disabled);
  other.querySelector('form button').click();
  await settle();
  check('questions: the kept editor sends its draft', editing.posted.at(-1)?.body.own === 'Somewhere else' && editing.posted.at(-1).body.qid === 'q-open');
  check('oracle edge cases: no script errors', editing.errors.length === 0, editing.errors.join('\n'));
  editing.close();
});

// A newer CLI may send a step status or project state this page does not know; it shows as waiting.
section(async () => {
  const newer = fx('projects.json');
  const hold = newer.projects.find((project) => project.id === 'hold');
  hold.state = 'parked';
  hold.steps = [{ title: 'Hold the line', status: 'parked' }];
  const feeds = allFeeds();
  feeds.projects = present(newer);
  const p = await open(feeds, 'http://localhost/#projects');
  const card = '[data-project-card="hold"]';
  check('projects: an unknown project state renders as waiting',
    p.q(card + '[data-project-state=waiting] h2 [data-project-badge=waiting]')[0]?.textContent === 'Waiting on you', p.q(card)[0]?.outerHTML.slice(0, 200));
  check('projects: an unknown step status renders as a waiting step',
    p.q(card + ' [data-step=waiting].oracle-step-waiting .dot.warn').length === 1 && /Waiting on you/.test(p.q(card + ' [data-step=waiting]')[0]?.textContent ?? '') &&
    fillNames(p, card + ' [data-step-segment] b') === 'f-warn');
  check('projects: an unknown status waits on the owner only through an open question it names',
    !p.q('[data-waiting-project="hold"]').length && p.q('[data-waiting]')[0]?.dataset.waiting === '2',
    p.q('[data-waiting]')[0]?.textContent);
  clean('projects with an unknown state', p);
  check('projects with an unknown state: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// The console's record of its inbox decides pendency and failures, not the CLI's feed.
section(async () => {
  const fixture = fx('projects.json');
  const feeds = allFeeds();
  const card = (id) => `[data-project-card="${id}"]`;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const DISMISSED_KEY = 'ai-console.oracle.dismissed';
  const status = ({ id, op, kind, project, qid, action }) => ({
    id, op, kind, target: project ?? qid, action: action ?? 'answer',
    state: ({ pause: 'paused', resume: 'running', halt: 'halted' })[action] ?? (kind === 'answer' ? 'answered' : 'queued'),
  });
  // The console's record: each item with its outcome, null while the CLI has not decided it.
  const recordReply = (client, data, items) => client.dom.window.__aiConsole.apply(JSON.stringify({
    now: NOW, feeds: { ...feeds, projects: present(data) },
    oracle: { items: items.map((item) => ({ ...status(item), decided: item.outcome != null, outcome: item.outcome ?? null, reason: item.reason ?? null })) },
  }));
  const unavailableReply = (client, data) => client.dom.window.__aiConsole.apply(JSON.stringify({
    now: NOW, feeds: { ...feeds, projects: present(data) }, oracle: { error: 'Cannot load the oracle inbox' },
  }));

  // The CLI lost its data directory: its feed reports no outcome, while the console recorded the
  // applied Down with its item before that.
  const lost = {};
  const p = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, lost);
  p.q(card('decision-oracle') + ' [data-action=down]')[0].click();
  await settle();
  const down = lost.receipts.values().next().value;
  check('projects: a new receipt shows syncing until the console records it', /Move down, syncing/.test(p.q(card('decision-oracle'))[0].textContent));
  const forgetful = structuredClone(fixture);
  forgetful.projects[0].priority = 2;
  forgetful.inbox_results = [];
  recordReply(p, forgetful, [{ ...down, outcome: 'applied' }]);
  check('projects: a receipt the console recorded as applied stops syncing though the CLI feed names no outcome',
    !/syncing/.test(p.q(card('decision-oracle'))[0].textContent) && /Priority 2(?!\d)/.test(p.q(card('decision-oracle'))[0].textContent),
    p.q(card('decision-oracle'))[0].textContent);
  p.close();

  // The inbox fails to load: the page keeps what it last read from the console and says why.
  const failedUp = { id: 30, op: 'cd'.repeat(16), kind: 'control', project: 'decision-oracle', action: 'up', outcome: 'rejected', reason: 'project finished' };
  const key = failedUp.id + ':' + failedUp.op;
  const { state: _, ...failedRow } = { ...status(failedUp), outcome: failedUp.outcome, reason: failedUp.reason };
  const q = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, { failed: [failedRow], storage: { [DISMISSED_KEY]: JSON.stringify([key]) } });
  recordReply(q, fixture, [failedUp]);
  check('projects: a saved dismissal hides the failure', !q.q('[data-oracle-outcome]').length && !q.q('[data-oracle-results]').length);
  unavailableReply(q, fixture);
  check('projects: an inbox that fails to load keeps the saved dismissals',
    JSON.parse(q.dom.window.localStorage.getItem(DISMISSED_KEY) || '[]').includes(key), q.dom.window.localStorage.getItem(DISMISSED_KEY));
  check('projects: an inbox that fails to load is reported', /Cannot load the oracle inbox/.test(q.q('#view')[0].textContent));
  recordReply(q, fixture, [failedUp]);
  check('projects: the dismissed failure stays dismissed once the inbox loads again',
    !q.q('[data-oracle-outcome]').length && !q.q('[data-oracle-results]').length, q.q('#view')[0].textContent);
  check('oracle record: no script errors', p.errors.length === 0 && q.errors.length === 0, [...p.errors, ...q.errors].join('\n'));
  q.close();
});

// N1: a Down the CLI applied, then a console restored from a backup taken before it recorded the
// item. The console serves the item decided from the CLI's ledger, so the page shows it done and
// offers nothing to send again.
section(async () => {
  const feeds = allFeeds();
  const fixture = fx('projects.json');
  const card = (id) => `[data-project-card="${id}"]`;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const restored = {};
  const p = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, restored);
  p.q(card('decision-oracle') + ' [data-action=down]')[0].click();
  await settle();
  const down = restored.receipts.values().next().value;
  const before = p.q(card('decision-oracle'))[0].textContent;
  const moved = structuredClone(fixture);
  moved.projects[0].priority = 2;
  const served = { now: NOW, feeds: { ...feeds, projects: present(moved) }, oracle: { generation: 1, items: [
    { id: down.id, op: down.op, kind: null, target: null, action: null, state: null, decided: true, outcome: 'applied', reason: null },
  ] } };
  p.dom.window.__aiConsole.apply(JSON.stringify(served));
  const after = p.q(card('decision-oracle'))[0].textContent;
  check('projects: a Down decided and then restored away from the console record shows decided, not lost',
    /Move down, syncing/.test(before) && !/syncing|lost|again/i.test(after) && /Priority 2(?!\d)/.test(after) &&
    !p.q('[data-oracle-outcome]').length && !p.q('[role=alert]').length, after);
  const kept = p.dom.window.localStorage;
  const storage = Object.fromEntries(Object.keys(kept).map((name) => [name, kept.getItem(name)]));
  p.close();
  const again = await open(feeds, 'http://localhost/#projects', false, undefined, undefined, null, { served, storage });
  check('projects: after a reload the restored, decided Down still shows decided and sends nothing',
    !/syncing|lost/i.test(again.q(card('decision-oracle'))[0].textContent) && !again.posted.length && !again.q('[data-oracle-outcome]').length,
    again.q(card('decision-oracle'))[0].textContent);
  check('restored record: no script errors', p.errors.length === 0 && again.errors.length === 0, [...p.errors, ...again.errors].join('\n'));
  again.close();
});

// The navigation: one row of six tabs, each with a row of pages that opens on its first; every page
// the page had before the tabs were grouped stays on exactly one tab; the URL hash keeps the tab and
// the page across a reload; the freshness strip shows each feed's state as a dot and an age bar.
section(async () => {
  const OLD_PAGES = ['projects', 'questions', 'usage', 'plans', 'routes', 'providers', 'quota', 'proxy-usage', 'accounts', 'client-keys',
    'config', 'logs', 'request-tester', 'review-learnings', 'review-rules', 'review-security', 'review-scanners'];
  const management = { writable: true, routes: {
    accounts: { providers: ['codex'], claude_subscription: false, accounts: [{ id: 'demo-index', kind: 'subscription', provider: 'codex', account: 'a•••@e•••', plan: 'pro', status: 'active', removable: true }] },
    keys: { keys: [{ id: 'k-12345678', harness: 'codex' }] },
    config: { version: '"first"', data: { routing: {}, 'api-keys': { 'openai-compatibility': [] } }, upstreams: ['openai-compatibility'], claude_subscription: false },
    'logs?level=&tail=80': { lines: ['[info ] proxy started'], files: [] },
  } };
  const feeds = () => { const r = reviewFeeds().reviews; return { ...proxyFeeds(), reviews: { ...r, data: { ...r.data, advisories: { open: 2, major: 1 } } } }; };
  const visit = (url) => open(feeds(), url, false, ON, undefined, management, {}, reviewStub());
  const p = await visit('http://localhost/');
  const hash = () => p.dom.window.location.hash;
  const picked = (sel) => p.q(sel + '[aria-selected=true]').map((b) => b.dataset.main || b.dataset.tab).join();
  const mains = p.q('.tabs[aria-label=Views] [data-main]').map((b) => b.textContent);
  check('nav: one row of six tabs', mains.join() === 'Projects,Usage,Proxy,Providers,Security,Health' && p.q('header nav').length === 1, mains.join());
  const rows = p.q('[data-subnav]');
  check('nav: no tab has an Overview page', rows.length === 6 && !p.q('[data-subnav] [data-tab]').some((b) => b.dataset.slug === 'overview' || /overview/i.test(b.textContent + b.dataset.tab)));
  check('nav: the pages sit under the tab row, outside the header frame', !p.doc.querySelector('header [data-subnav]') && p.q('#tabhead [data-subnav]').length === 6);
  const pages = p.q('[data-subnav] [data-tab]').map((b) => b.dataset.tab);
  check('nav: every page from before the tabs were grouped is on exactly one tab', OLD_PAGES.every((t) => pages.filter((x) => x === t).length === 1) && new Set(pages).size === pages.length,
    OLD_PAGES.filter((t) => pages.filter((x) => x === t).length !== 1).join());
  check('nav: only the open tab\'s pages show', rows.filter((r) => !r.hidden).map((r) => r.dataset.subnav).join() === 'projects');
  for (const row of rows) {
    const main = row.dataset.subnav;
    const own = p.q(`[data-subnav=${main}] [data-tab]`);
    own[own.length - 1].click();
    await settle();
    p.q(`[data-main=${main}]`)[0].click();
    await settle();
    check(`nav: ${main} opens on its first page, from any page of it`, hash() === `#${main}/${own[0].dataset.slug}` && picked('[data-main]') === main && picked(`[data-subnav=${main}] [data-tab]`) === own[0].dataset.tab
      && rows.filter((r) => !r.hidden).map((r) => r.dataset.subnav).join() === main, hash() + ' ' + picked('[data-main]'));
    check(`nav: ${main} heading names the tab`, p.doc.getElementById('tab-title').textContent === p.q(`[data-main=${main}]`)[0].textContent && p.doc.getElementById('tab-blurb').textContent.length > 10);
  }
  check('nav: the budget is above Usage, Calls and cost', (await (async () => { p.q('[data-main=usage]')[0].click(); await settle(); return p.q('#pagetop #budget .seg').length === 1; })()));
  const SUMMARIZED = ['projects', 'questions', 'usage', 'plans', 'routes', 'proxy-usage', 'providers', 'quota', 'review-security', 'review-learnings', 'harness', 'drift'];
  const summaries = new Map();
  for (const b of p.q('[data-subnav] [data-tab]')) {
    b.click();
    await settle();
    await settle();
    const main = b.closest('[data-subnav]').dataset.subnav;
    const view = p.q('#view')[0].textContent.replace(/\s+/g, ' ').trim();
    summaries.set(b.dataset.tab, p.q('#pagetop [data-page-summary]').map((e) => e.dataset.pageSummary).join());
    check(`nav: ${main}, ${b.textContent} draws and is in the hash`, hash() === `#${main}/${b.dataset.slug}` && b.getAttribute('aria-selected') === 'true'
      && picked('[data-main]') === main && view.length > 20 && !/Loading/.test(view) && p.q('[data-error]').length === 0, hash() + ' ' + view.slice(0, 160));
  }
  const wrongSummary = [...summaries].filter(([t, s]) => s !== (SUMMARIZED.includes(t) ? t : '')).map(([t, s]) => t + ': ' + (s || 'none'));
  check('nav: each page with a summary shows its own line on top, and only those', summaries.size === pages.length && wrongSummary.length === 0, wrongSummary.join(', '));
  // Every feed a page read while it was open is one its button declares. The strip and the
  // notice's tabs are made from these declarations.
  const reads = [...p.dom.window.__reads].map(([t, fs]) => [t, [...fs]]);
  const declared = new Map(p.q('[data-subnav] [data-tab]').map((b) => [b.dataset.tab, b.dataset.feeds === undefined
    ? [...b.closest('[data-subnav]').querySelectorAll('[data-feeds]')].flatMap((x) => x.dataset.feeds.split(' ').filter(Boolean)) : b.dataset.feeds.split(' ').filter(Boolean)]));
  const undeclared = reads.flatMap(([t, fs]) => fs.filter((n) => !(declared.get(t) || []).includes(n)).map((n) => t + ' reads ' + n));
  check('nav: every page reads only the feeds it declares', reads.length >= 10 && undeclared.length === 0, undeclared.join(', ') || JSON.stringify(reads));
  // The Tabs column of docs/feeds.md is what these declarations make of each feed.
  const cadence = read('docs/feeds.md').split('\n## Cadence\n')[1].split('\n## ')[0].split('\n')
    .filter((l) => l.startsWith('| ') && !l.startsWith('| Feed') && !l.startsWith('| ---')).map((l) => l.split(' | ').map((c) => c.replace(/^\| |\s\|$/g, '').trim()));
  const tabsOfFeed = (n) => p.q('[data-subnav]').filter((nav) => [...nav.querySelectorAll('[data-feeds]')].some((b) => b.dataset.feeds.split(' ').includes(n))).map((nav) => nav.dataset.subnav).join(', ');
  const wrongTabs = cadence.filter((c) => tabsOfFeed(c[0]) !== c[6]).map((c) => c[0] + ': docs say ' + c[6] + ', pages declare ' + tabsOfFeed(c[0]));
  check('nav: the Tabs column of the Cadence table is what the pages declare', cadence.length === 15 && wrongTabs.length === 0, wrongTabs.join('; '));
  // A page that draws itself once (Security watch) still follows its feed: the line is redrawn with
  // each reading. After the feed audit above, since a reading reads the oracle's feed on any tab.
  p.q('[data-tab=review-security]')[0].click();
  await settle();
  const before = p.q('[data-page-summary=review-security]')[0]?.textContent;
  const next = feeds();
  next.reviews.data.advisories = { open: 5, major: 0 };
  p.dom.window.__aiConsole.apply(JSON.stringify({ now: NOW, cliproxy: ON, reviews: REVIEWS_ON, feeds: next }));
  check('nav: the summary line follows a new feeds reading', before === '2 advisories open, 1 major' && p.q('[data-page-summary=review-security]')[0]?.textContent === '5 advisories open, 0 major',
    before + ' -> ' + p.q('#pagetop')[0].textContent);
  p.q('[data-tab=quota]')[0].click();
  await settle();
  check('nav: a page button opens its page', hash() === '#providers/quotas' && p.q('[data-cred]').length === 7);
  const reload = await visit(p.dom.window.location.href);
  check('nav: a reload keeps the tab and the page', reload.dom.window.location.hash === '#providers/quotas' && reload.q('[data-main=providers][aria-selected=true]').length === 1
    && reload.q('[data-tab=quota][aria-selected=true]').length === 1 && reload.q('[data-cred]').length === 7);
  reload.close();
  const pv = await visit('http://localhost/#providers');
  await settle();
  check('nav: Providers lists Quotas first and Model hosts second and opens on Quotas',
    pv.q('[data-subnav=providers] [data-tab]').map((b) => b.dataset.slug).slice(0, 2).join() === 'quotas,hosts'
    && pv.dom.window.location.hash === '#providers/quotas' && pv.q('[data-tab=quota][aria-selected=true]').length === 1, pv.dom.window.location.hash);
  pv.close();
  const ph = await visit('http://localhost/#providers/hosts');
  await settle();
  check('nav: #providers/hosts still opens Model hosts', ph.dom.window.location.hash === '#providers/hosts' && ph.q('[data-tab=providers][aria-selected=true]').length === 1);
  ph.close();
  for (const [from, to, tab] of [['#security/watch', '#security/watch', 'review-security'], ['#quota', '#providers/quotas', 'quota'], ['#plans', '#usage/plans', 'plans'],
    ['#health', '#health/harness', 'harness'], ['#proxy', '#proxy/routing', 'routes'], ['#security/overview', '#security/watch', 'review-security'], ['#security/pushes', '#security/watch', 'review-security'], ['#usage/overview', '#usage/calls', 'usage'],
    ['#security%2Fpushes', '#security/watch', 'review-security'], ['#reviews', '#security/watch', 'review-security'],
    ['#quota/overview', '#projects/cards', 'projects'], ['#usage/nope', '#projects/cards', 'projects'], ['#nope', '#projects/cards', 'projects'],
    ['#%', '#projects/cards', 'projects'], ['#%E0%A4%A', '#projects/cards', 'projects'], ['#usage%2F%', '#projects/cards', 'projects']]) {
    const q = await visit('http://localhost/' + from);
    await settle();
    if (['#reviews', '#security/pushes', '#security%2Fpushes'].includes(from)) {
      check(`nav: ${from} expands Recent reviews`, !!q.doc.getElementById('review-recent')?.open);
    }
    check(`nav: the hash ${from} opens ${to}`, q.dom.window.location.hash === to && q.q(`[data-tab=${tab}][aria-selected=true]`).length === 1
      && q.q('#view')[0].textContent.trim().length > 20 && q.errors.length === 0, q.dom.window.location.hash + ' ' + q.errors.join('\n'));
    q.close();
  }
  const changed = await visit('http://localhost/#usage/plans');
  for (const bad of ['%', '%E0%A4%A']) {
    changed.dom.window.location.hash = bad;
    await settle();
    check(`nav: changing the hash to #${bad} falls back like an unknown hash`, changed.dom.window.location.hash === '#projects/cards'
      && changed.q('[data-tab=projects][aria-selected=true]').length === 1 && changed.errors.length === 0, changed.dom.window.location.hash + ' ' + changed.errors.join('\n'));
  }
  changed.close();
  check('nav: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();

  // Freshness: ok fills by age over the late threshold (at least 4%), late is amber and full, failed
  // is red and full, and the notice names each late or failing source once with its tab. The
  // workstation pushes every ten minutes, so a 700 s push is on time and a 1300 s one is late.
  const f = feeds();
  f.quota = { ...f.quota, age_s: 1300 };
  f.meter = { ...f.meter, age_s: 700 };
  f.proxy_usage = { ...f.proxy_usage, age_s: 0 };
  f.router = { ...f.router, error: 'connection refused' };
  const s = await open(f, 'http://localhost/#usage', false, ON);
  await s.tab('plans');
  check('fresh: a late feed is amber with a full bar', freshOf(s, 'quota')?.state === 'warn' && freshOf(s, 'quota')?.width === '100%' && freshOf(s, 'quota')?.fill === 'f-warn'
    && s.q('[data-fresh=quota] .dot.warn').length === 1, JSON.stringify(freshOf(s, 'quota')));
  check('fresh: a push 700 s old is on time and fills by its age over its late threshold', freshOf(s, 'meter')?.state === 'ok' && freshOf(s, 'meter')?.width === '58%' && s.q('[data-fresh=meter] .dot.ok').length === 1, JSON.stringify(freshOf(s, 'meter')));
  check('fresh: the indicator is a dot and a bar, its words only in the tooltip', s.q('[data-fresh] .nm').map((e) => e.textContent).join() === 'Antigravity,Plan usage,Spend' && !/ago/.test(s.doc.getElementById('fresh').textContent));
  s.doc.querySelector('[data-fresh=quota]').dispatchEvent(new s.dom.window.Event('pointerenter'));
  const tip = s.doc.getElementById('tip');
  check('fresh: the tooltip gives the source, its age, its interval and why it is marked', !tip.hidden && /^Plan usage \(Claude and Codex\)Fromthe workstationLast arrived21m 40s agoDue every10 minLate: more than 20 min/.test(tip.textContent), tip.textContent);
  s.doc.querySelector('[data-fresh=quota]').dispatchEvent(new s.dom.window.Event('pointerleave'));
  check('fresh: the notice names each late or failing source once, with its tab',
    /Plan usage \(Claude and Codex\) last arrived 21m 40s ago, due every 10 min\. On Usage\./.test(notice(s)) && s.q('#notice [data-notice=quota]').length === 1
    && s.q('#notice [data-notice=router]').length === 1 && /2 of 14 sources late or failing/.test(notice(s)) && s.q('#notice [data-notice]').length === 2, notice(s));
  await s.tab('proxy-usage');
  check('fresh: a just-read feed shows the least fill, a failed one is red and full', freshOf(s, 'proxy_usage')?.width === '4%' && freshOf(s, 'router')?.state === 'bad'
    && freshOf(s, 'router')?.width === '100%' && s.q('[data-fresh=router] .dot.bad').length === 1);
  check('fresh: no banner repeats the notice on the tabs that use the failed source', s.q('#view .banner').length === 0);
  await s.tab('routes');
  check('fresh: nor on its pages', s.q('#view .banner').length === 0 && !/connection refused/.test(s.q('#view')[0].textContent));
  clean('fresh', s);
  check('fresh: no script errors', s.errors.length === 0, s.errors.join('\n'));
  s.close();

  // The drift card's Stale and its strip's late come from the same threshold.
  for (const [ageS, late] of [[3500, false], [3700, true]]) {
    const d = feeds();
    d.drift = { present: true, age_s: ageS, error: null, data: fx('drift.json') };
    const t = await open(d, 'http://localhost/#health/drift', false, ON);
    await settle();
    const why = t.q('[data-drift-stale-why]')[0]?.textContent || '';
    check(`fresh: a drift feed ${ageS} s old is ${late ? 'late on the strip and Stale on its card' : 'on time on both'}`,
      (freshOf(t, 'drift')?.state === 'warn') === late && /the drift feed is/.test(why) === late && t.errors.length === 0, JSON.stringify(freshOf(t, 'drift')) + ' ' + why);
    t.close();
  }
});

// A plan window's reading is stale on its card at the same age its feed reads late on the strip.
for (const [ageS, late] of [[700, false], [1300, true]]) section(async () => {
  const f = allFeeds();
  const data = { ...fx('quota.json'), at: new Date((NOW_S - ageS) * 1000).toISOString() };
  f.quota = present(data);
  const p = await open(f, 'http://localhost/#usage/plans');
  await settle();
  const claude = p.q('[data-window^="claude/"]');
  const stale = claude.filter((w) => w.querySelector('[data-stale]')).length;
  check(`plans: a quota reading ${ageS} s old is ${late ? 'stale on every Claude window and late on the strip' : 'fresh on both'}`,
    claude.length > 0 && stale === (late ? claude.length : 0) && (freshOf(p, 'quota')?.state === 'warn') === late && p.errors.length === 0,
    stale + ' of ' + claude.length + ' stale, ' + JSON.stringify(freshOf(p, 'quota')));
  p.close();
});

// The proxy key and the review token both empty, the feeds exactly as the server serves them after
// the real pullers ran (fixtures/feeds-unset.json, checked against the server by a Rust test): one
// notice line per option, no failure for any of its feeds, and their dots neutral.
section(async () => {
  const unsetFx = fx('feeds-unset.json');
  const both = await open({ ...allFeeds(), ...unsetFx.feeds }, 'http://localhost/#providers/quotas', false, unsetFx.cliproxy, undefined, null, {}, reviewStub({ status: unsetFx.reviews }));
  await settle();
  const lines = both.q('#notice .line').map((e) => e.textContent);
  check('unset: one notice line per option and nothing else', lines.length === 2 && both.q('#notice [data-setting=cliproxy_management_key]').length === 1
    && both.q('#notice [data-setting=review_token]').length === 1 && both.q('#notice [data-notice]').length === 0 && both.q('#notice [data-notice-count]').length === 0, lines.join(' | '));
  check('unset: the key line names every tab its feeds are on', /^cliproxy_management_key is not set in the add-on options, so the model proxy is not called\. On Proxy and Providers\.$/.test(lines.find((l) => l.startsWith('cliproxy')) || ''), lines.join(' | '));
  check('unset: no failure is said for the feeds the option keeps from being called', !/failed/.test(both.doc.getElementById('notice').textContent), both.doc.getElementById('notice').textContent);
  check('unset: the proxy dots are neutral, not red', ['proxy', 'proxy_usage'].every((n) => freshOf(both, n)?.state === 'unset') && both.q('#fresh .dot.bad').length === 0
    && both.q('[data-fresh=proxy] .dot')[0]?.getAttribute('class') === 'dot', JSON.stringify(['proxy', 'proxy_usage'].map((n) => freshOf(both, n))));
  await both.tab('review-scanners');
  check('unset: the reviews dot is neutral too', freshOf(both, 'reviews')?.state === 'unset' && both.q('#fresh .dot.bad').length === 0, JSON.stringify(freshOf(both, 'reviews')));
  check('unset: no script errors', both.errors.length === 0, both.errors.join('\n'));
  both.close();
});

// The live feed of 2026-11-29 02:15 UTC (fixtures/projects-waiting.json, times moved to the checks'
// clock, prose redacted): 49 questions, 6 open, one waiting step per open question naming its qid,
// 17 blocked steps, and the owner's answer to one of the open questions on its way. Every place that
// counts questions says 6, and Waiting on you counts each open question once.
section(async () => {
  const live = fx('projects-waiting.json');
  const openIds = live.questions.filter((q) => ['open', 'deferred'].includes(q.state)).map((q) => q.qid).sort();
  const syncing = openIds[0];
  const waitingSteps = live.projects.flatMap((card) => card.steps).filter((step) => step.status === 'waiting');
  waitingSteps.find((step) => step.title.includes(syncing)).label = 'Choose how to proceed';
  const blockedCard = live.projects.find((card) => card.steps.some((step) => step.status === 'blocked'));
  const labeledBlocked = blockedCard.steps.find((step) => step.status === 'blocked');
  labeledBlocked.label = 'Wait for the updated release';
  labeledBlocked.note = 'Prerequisite diff is recorded in /srv/work/release.lock';
  const feeds = { ...allFeeds(), projects: present(live) };
  const pending = [{ id: 41, op: 'ab'.repeat(16), kind: 'answer', target: syncing, action: 'answer', state: 'answered' }];
  const p = await open(feeds, 'http://localhost/#projects/questions', false, undefined, undefined, null, { pending });
  check('live waiting: the fixture holds 6 open questions', openIds.length === 6, openIds.join());
  check('live waiting: the Questions summary line says 6 questions open or deferred',
    p.q('[data-page-summary=questions]')[0]?.textContent === '6 questions open or deferred', p.q('[data-page-summary]').map((e) => e.textContent).join(' | '));
  const shown = p.q('[data-question]').filter((e) => ['open', 'deferred'].includes(e.dataset.questionState)).map((e) => e.dataset.question).sort();
  check('live waiting: the Questions page shows every open question', shown.join() === openIds.join(), shown.join());
  await p.tab('projects');
  const listed = p.q('[data-waiting-question]').map((e) => e.dataset.waitingQuestion).sort();
  check('live waiting: Waiting on you counts and lists the 6 open questions once each, the one whose answer is syncing too',
    p.q('[data-waiting]')[0]?.dataset.waiting === '6' && /6 waiting/.test(p.q('[data-waiting] h2')[0]?.textContent ?? '') && listed.join() === openIds.join() &&
    p.q(`[data-waiting-question="${syncing}"] [data-answer-syncing]`).length === 1, p.q('[data-waiting]')[0]?.dataset.waiting + ' ' + listed.join());
  check('live waiting: each open question carries the waiting step that names it',
    openIds.every((qid) => {
      const step = waitingSteps.find((step) => step.title.includes(qid));
      return p.q(`[data-waiting-question="${qid}"] [data-waiting-step]`).map((e) => e.textContent).join() === 'Step: ' + (step.label || step.title);
    }),
    p.q('[data-waiting-step]').map((e) => e.textContent).join(' | '));
  const blocked = live.projects.flatMap((c) => c.steps).filter((step) => step.status === 'blocked').length;
  check('live waiting: the 17 blocked steps are under Blocked and not counted as waits',
    blocked === 17 && p.q('[data-waiting]')[0]?.dataset.blockedSteps === '17' && p.q('[data-blocked-list] [data-blocked]').length === 17 &&
    !p.q('[data-waiting-project] [data-blocked]').length, p.q('[data-waiting]')[0]?.dataset.blockedSteps);
  check('live waiting: both blocked summaries show the label and keep the title and reason out of the summary',
    ['[data-blocked-list] [data-blocked]', '[data-project-note]'].every((selector) =>
      p.q(selector).some((node) => node.textContent.includes(labeledBlocked.label) &&
        !node.textContent.includes(labeledBlocked.title) && !node.textContent.includes(labeledBlocked.note))));
  const blockedProject = p.q(`[data-project-card="${blockedCard.id}"]`)[0];
  blockedProject.querySelector('[data-step-toggle]').click();
  const detail = [...blockedProject.querySelectorAll('[data-step=blocked] details')].find((node) =>
    node.querySelector('[data-step-original-title]')?.textContent === labeledBlocked.title);
  const technicalNote = detail?.querySelector('[data-step-note]');
  check('live waiting: the labeled blocked step keeps its full reason only in closed Details',
    detail?.open === false && technicalNote?.textContent === labeledBlocked.note &&
    ![...detail.closest('li').querySelectorAll('[data-step-note]')].some((node) => !detail.contains(node)));
  detail?.querySelector('summary')?.click();
  check('live waiting: opening Details reveals the original blocked title and full reason',
    detail?.open === true && detail.querySelector('[data-step-original-title]').textContent === labeledBlocked.title &&
    technicalNote.textContent === labeledBlocked.note);
  const links = p.q('[data-questions-link]').reduce((sum, a) => sum + Number(a.textContent.split(' ')[0]), 0);
  check('live waiting: the cards\' question links add up to 6', links === 6, String(links));
  clean('live waiting', p);
  reconciled('live waiting', p);
  check('live waiting: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// The waiting rule (oversight 4b): a step waits on the owner only when it is waiting and its title names
// a question the feed has open or deferred, and then it counts as that question, once.
section(async () => {
  const rule = fx('projects.json');
  const oracleCard = rule.projects.find((c) => c.id === 'decision-oracle');
  oracleCard.steps.find((step) => step.title === 'Round 4 questions').title = 'Owner answers q-open: round 4';
  oracleCard.steps.push({ title: 'Owner answers q-answered: old round', status: 'waiting', note: null });
  rule.projects.find((c) => c.id === 'house-notes').steps.push({ title: 'Owner answers q-deferred: notes', status: 'waiting', note: null });
  const p = await open({ ...allFeeds(), projects: present(rule) }, 'http://localhost/#projects/cards', false, undefined, undefined, null, {});
  const entry = (qid) => p.q(`[data-waiting-question="${qid}"]`)[0];
  check('waiting rule: a waiting step naming an open question counts once, with its question',
    p.q('[data-waiting]')[0]?.dataset.waiting === '2' && /Step: Owner answers q-open: round 4/.test(entry('q-open')?.textContent ?? '') &&
    /Step: Owner answers q-deferred: notes/.test(entry('q-deferred')?.textContent ?? ''), p.q('[data-waiting]')[0]?.textContent);
  check('waiting rule: a waiting step naming an answered question does not wait on the owner',
    !/old round/.test(p.q('[data-waiting]')[0]?.textContent ?? ''), p.q('[data-waiting]')[0]?.textContent);
  check('waiting rule: a waiting step that names no question does not wait on the owner',
    !/Finished work/.test(p.q('[data-waiting]')[0]?.textContent ?? ''), p.q('[data-waiting]')[0]?.textContent);
  check('waiting rule: a waiting project counts through its open question only',
    p.q('[data-waiting-project="house-notes"] [data-waiting-question]').length === 1 && !p.q('[data-waiting-project="hold"]').length);
  check('waiting rule: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// Explicit question links take precedence; old feeds still link by a token in the title.
section(async () => {
  const data = fx('projects.json');
  const steps = data.projects[0].steps;
  steps.push(
    { id: 1, title: 'Choose the release channel', status: 'waiting', question: 'q-open' },
    { id: 2, title: 'Legacy q-open title', status: 'waiting' },
    { id: 3, title: 'q-open title with an explicit deferred question', status: 'waiting', question: 'q-deferred' },
    { id: 4, title: 'q-open title with a closed question', status: 'waiting', question: 'q-answered' },
    { id: 5, title: 'q-open title with an unknown question', status: 'waiting', question: 'q-missing' },
    { id: 6, title: 'Running q-open', status: 'running', question: 'q-open' });
  const invalid = [null, '', '  ', false, 3, {}, []];
  invalid.forEach((question, i) => steps.push({ title: 'Invalid reference ' + i + ' q-open', status: 'waiting', question }));
  const p = await open({ ...allFeeds(), projects: present(data) }, 'http://localhost/#projects/cards');
  const titles = (qid) => p.q('[data-waiting-question="' + qid + '"] [data-waiting-step]').map((e) => e.textContent);
  check('question links: explicit qid links a step whose title names no question', titles('q-open').includes('Step: Choose the release channel'));
  check('question links: a missing reference keeps legacy title matching', titles('q-open').includes('Step: Legacy q-open title'));
  check('question links: an explicit reference takes precedence over a different title qid', titles('q-deferred').includes('Step: q-open title with an explicit deferred question') && !titles('q-open').includes('Step: q-open title with an explicit deferred question'));
  check('question links: closed and unknown targets do not fall back to the title', !titles('q-open').some((s) => /closed question|unknown question/.test(s)));
  check('question links: a running step is not a user wait', !titles('q-open').includes('Step: Running q-open'));
  invalid.forEach((_, i) => check('question links: invalid reference ' + i + ' keeps legacy title matching', titles('q-open').includes('Step: Invalid reference ' + i + ' q-open')));
  check('question links: linking steps does not increase the open question count', p.q('[data-waiting]')[0]?.dataset.waiting === '2');
  check('question links: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();
});

// Owner wording belongs to this viewer; feed prose and recorded identities remain unchanged.
for (const display_name of ['Alex Chen', 'Zoë Rivera', null, '<img src=x onerror=alert(1)>']) section(async () => {
  const owner = display_name || 'you';
  const data = fx('projects.json');
  const waiting = data.projects.find((p) => p.state === 'waiting');
  waiting.steps.push({ title: 'Lewis answers q-open: historical title', status: 'waiting' });
  const p = await open({ ...allFeeds(), projects: present(data) }, 'http://localhost/#projects/cards', false, undefined, undefined, null, { display_name });
  check('owner: waiting heading uses ' + owner, p.q('[data-waiting] h2')[0]?.textContent.startsWith('Waiting on ' + owner));
  check('owner: project badge uses ' + owner, p.q('[data-project-badge=waiting]').every((el) => el.textContent === 'Waiting on ' + owner) && p.q('[data-project-badge=waiting]').length > 0);
  check('owner: waiting step badge uses ' + owner, p.q('[data-step=waiting] [data-step-badge]').every((el) => el.textContent === 'Waiting on ' + owner) && p.q('[data-step=waiting] [data-step-badge]').length > 0);
  check('owner: historical step text stays unchanged for ' + owner, p.q('[data-waiting-step]').some((el) => el.textContent === 'Step: Lewis answers q-open: historical title'));
  check('owner: display name is plain text for ' + owner, p.q('[data-waiting] h2 img').length === 0);
  await p.tab('questions');
  check('owner: questions and answer controls remain available for ' + owner, p.q('[data-question]').length > 0 && p.q('[data-answer-option]').some((el) => !el.disabled));
  check('owner: no script errors for ' + owner, p.errors.length === 0, p.errors.join('\n'));
  p.close();
  data.questions = [];
  const empty = await open({ ...allFeeds(), projects: present(data) }, 'http://localhost/#projects/cards', false, undefined, undefined, null, { display_name });
  check('owner: empty waiting card uses ' + owner, empty.q('[data-waiting]')[0]?.textContent.includes('Nothing waits on ' + owner + '.'));
  empty.close();
});

// Native Antigravity quota groups remain independent of proxy and Claude/Codex feeds.
section(async () => {
  const native = fx('antigravity.json'); native.at = NOW;
  for (const tab of ['projects', 'plans', 'quota']) {
    const p = await open({ ...allFeeds(), antigravity: present(native) });
    await p.tab(tab);
    if (tab === 'projects') {
      const cards = p.q('[data-week^="antigravity/"]');
      check('native: separate weekly group cards', cards.length === 2);
      check('native: weekly usage has no invented demand', cards.every((e) => e.textContent.includes('not estimated')));
      check('native: unknown reset remains unknown on Projects', cards.some((e) => e.textContent.includes('No reset reported')));
    } else {
      check('native: four group windows on ' + tab, p.q('[data-window^="antigravity/"]').length === 4);
      check('native: no epoch reset on ' + tab, p.q('[data-plan="antigravity"]').every((e) => !e.textContent.includes('1970') && e.textContent.includes('No reset reported')));
      check('native: no API credit fallback on ' + tab, p.q('[data-plan="antigravity"]').some((e) => e.textContent.includes('no API credit fallback')));
    }
    check('native: no script errors on ' + tab, p.errors.length === 0, p.errors.join('\n'));
    p.close();
  }
  native.at = new Date(Date.parse(NOW) - 1801 * 1000).toISOString();
  const stale = await open({ ...allFeeds(), antigravity: present(native) }, 'http://localhost/#projects/cards');
  check('native: stale weekly reading is marked', stale.q('[data-week^="antigravity/"]').every((e) => e.textContent.includes('Reading is old')));
  stale.close();
});

// The procedure canvas (Projects, Procedures) on the procedure fixtures: a click is an act carrying the
// hash the block shows, pending until the feed's results name its seq; a run's events animate the
// blocks to done; Auto turns vertical when the stages overflow the canvas at 80%; a dragged layout is
// saved in the console and reloads.
{
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (ok, ms = 8000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await sleep(40); return ok(); };
  const fixtureRuns = fx('procedure-runs.json');
  const procFeeds = (procedures = fx('procedures.json'), runs = fixtureRuns) => ({ ...allFeeds(), procedures: present(procedures), 'procedure-runs': present(runs) });
  const URL_ = 'http://localhost/#projects/procedures';
  const block = (p, id) => p.doc.querySelector(`.pc-node[data-step="${id}"]`);
  const scan = fx('procedures.json').procedures[0];

  section(async () => {
    const branchDoc = fx('procedure-branches.json');
    const runs = { ...fixtureRuns, runs: [{
      id: 'test-branch-demo', procedure: 'branch-demo', mode: 'test', status: 'running', current: 'choose',
      started_at: NOW, updated_at: NOW, events: [
        { seq: 1, t: NOW, event: 'run-start', stages: 4 },
        { seq: 2, t: NOW, event: 'step-start', step: 'compare', stage: 1, stages: 4 },
        { seq: 3, t: NOW, event: 'step-end', step: 'compare', status: 'ok', source: 'live', outputs: { case: 'false' },
          edge: { to: 'choose', when: 'false' } },
      ],
    }] };
    const p = await open(procFeeds(branchDoc, runs), URL_);
    const labels = (id) => [...block(p, id).querySelectorAll('[data-branch-when]')].map((el) => el.textContent);
    const edge = (when) => p.q('.pc-lines [data-when="' + when + '"]')[0];
    const origin = (when) => edge(when)?.getAttribute('d').split(' C')[0];
    check('procedures: if and switch show one labeled handle per ordered route', labels('compare').join() === 'true,false'
      && labels('choose').join() === 'case-hold,case-report,default'
      && !block(p, 'compare').querySelector('.pc-hd.out') && !!block(p, 'choose').querySelector('.pc-hd.out')
      && !block(p, 'hold').querySelector('.pc-branch-path'));
    check('procedures: two routes to the same next block start at different handles', origin('true') !== origin('false')
      && edge('true')?.dataset.edge === edge('false')?.dataset.edge);
    check('procedures: a replay highlights only the selected condition edge', edge('false').classList.contains('flow')
      && !edge('true').classList.contains('flow') && p.q('[data-branch-output]')[0]?.textContent === 'Output case (string)'
      && p.text().includes('case: false'));
    p.q('[data-dir=h]')[0].click();
    check('procedures: horizontal branch edges still start at separate handles', origin('true') !== origin('false') && p.errors.length === 0);
    p.close();
  });

  section(async () => {
    const docs = fx('procedure-children.json');
    const emptyRuns = { ...fixtureRuns, runs: [] };
    const p = await open(procFeeds(docs, emptyRuns), URL_, false, undefined, undefined, null, { writable: false });
    const graphNames = () => p.q('[data-child-preview]').map((el) => el.dataset.childPreview);
    const view = (id) => block(p, id).querySelector('[data-view-child]').click();
    const toggle = () => p.q('[data-child-toggle]')[0];
    check('procedures: child graph is collapsed until opened', toggle()?.getAttribute('aria-expanded') === 'false' && !graphNames().length);
    view('call');
    check('procedures: a read-only viewer can expand a child without switching procedures',
      graphNames().join() === 'sample-child' && p.q('[data-procedure-pick]')[0].value === 'sample-root'
      && p.q('[data-child-preview=sample-child] path').length === 2 && p.q('[data-child-step]').length === 3);
    p.q('[data-child-step=next]')[0].click();
    check('procedures: a nested start block shows its own child inline', graphNames().join() === 'sample-child,sample-nested');
    const update = () => p.dom.window.__aiConsole.apply(JSON.stringify({ now: NOW, feeds: procFeeds(docs, emptyRuns) }));
    update();
    check('procedures: child previews stay expanded across a feed read', graphNames().join() === 'sample-child,sample-nested');
    p.q('[data-child-step=back]')[0].click();
    check('procedures: repeating an ancestor stops expansion', graphNames().join() === 'sample-child'
      && /This path already shows sample-root/.test(p.q('[data-child-preview=sample-child]')[0].textContent));
    toggle().click();
    check('procedures: collapsing removes the complete child view', !graphNames().length && toggle().getAttribute('aria-expanded') === 'false');
    for (const [id, message] of [['dynamic', 'chosen during the run'], ['missing', 'is unavailable'], ['legacy', 'did not provide this child target']]) {
      view(id);
      check('procedures: child preview explains ' + id + ' targets', !graphNames().length && p.text().includes(message));
    }
    docs.procedures.push({ ...docs.procedures[2], name: 'absent-sample' });
    view('missing');
    update();
    check('procedures: an expanded unavailable child appears when its graph arrives', graphNames().join() === 'absent-sample');
    check('procedures: inspecting children sends no acts or layout writes', p.posted.length === 0 && p.errors.length === 0, p.errors.join('\n'));
    p.close();
  });

  // Acts: the lock click, the pending mark, and the results that clear it.
  section(async () => {
    const stub = {};
    const p = await open(procFeeds(), URL_, false, undefined, undefined, null, {}, null, stub);
    await sleep(40);
    check('procedures: the page draws one block per node with its edges', p.q('.pc-node').length === scan.nodes.length
      && p.q('.pc-lines path').length === scan.edges.filter((e) => !(e.from === e.to && e.when === 'fail-stops')).length
      && /2 of 5 locked/.test(p.q('[data-lock-count]')[0]?.textContent) && block(p, 'review')?.classList.contains('changed'), p.text().slice(0, 300));
    block(p, 'hosts').querySelector('[data-a=lock]').click();
    await sleep(40);
    const act = p.posted.find((x) => x.path.endsWith('/api/procedure/act'))?.body;
    check('procedures: a lock click posts an act with the hash the block shows', act?.op === 'lock' && act.procedure === 'estate-scan' && act.step === 'hosts'
      && act.base === scan.nodes[0].hash && /^[0-9a-f]{32}$/.test(act.key), JSON.stringify(act));
    check('procedures: the locked block is pending until the watcher reports', block(p, 'hosts').classList.contains('pending') && !!block(p, 'hosts').querySelector('[data-pending]')
      && block(p, 'hosts').querySelector('[data-a=lock]').disabled, block(p, 'hosts').outerHTML.slice(0, 300));
    block(p, 'review').querySelector('[data-a=relock]').click();
    await sleep(40);
    const relock = p.posted.filter((x) => x.path.endsWith('/api/procedure/act')).at(-1)?.body;
    check('procedures: Relock on a changed block locks the hash it shows now', relock?.op === 'lock' && relock.step === 'review' && relock.base === scan.nodes[3].hash, JSON.stringify(relock));
    block(p, 'publish').querySelector('[data-a=disable]').click();
    await sleep(40);
    const C = p.dom.window.__aiConsole;
    const reading = (results, lockHosts) => {
      const doc = fx('procedures.json');
      doc.results = { ...doc.results, ...results };
      if (lockHosts) doc.procedures[0].nodes[0].lock = { locked: true, by: 'lewis', at: '2026-11-17T08:00:10Z', act: 415, changed: false };
      C.apply(JSON.stringify({ now: NOW, feeds: procFeeds(doc), procedure: { layouts: { schema_version: 1, procedures: {} } } }));
    };
    reading({}, false);
    await sleep(20);
    check('procedures: a reading without the result keeps the block pending', block(p, 'hosts').classList.contains('pending') && block(p, 'publish').classList.contains('pending'));
    reading({ 415: { status: 'applied', reason: null, at: '2026-11-17T08:00:10Z' }, 416: { status: 'applied', reason: null, at: '2026-11-17T08:00:11Z' }, 417: { status: 'refused', reason: 'changed since you looked', at: '2026-11-17T08:00:12Z' } }, true);
    await sleep(20);
    check('procedures: a result in the feed clears pending', !block(p, 'hosts').classList.contains('pending') && block(p, 'hosts').querySelector('[data-a=unlock]')?.textContent === 'Locked'
      && !block(p, 'publish').classList.contains('pending') && block(p, 'publish').classList.contains('refused'), block(p, 'hosts').outerHTML.slice(0, 300));
    check('procedures: each act was posted once', p.posted.filter((x) => x.path.endsWith('/api/procedure/act')).length === 3);
    // The paused fixture run waits on its gate: the Approval card answers through the oracle's path.
    check('procedures: the paused run shows its gate waiting', block(p, 'review').classList.contains('waiting') && p.q('[data-gate=review]').length === 1, p.text().slice(0, 400));
    check('procedures: an approval waits on a person, not an execution failure',
      block(p, 'review').dataset.tone === 'warn' && p.q('[data-run-status][data-tone=warn]').length === 1);
    p.q('[data-gate-answer=Approve]')[0]?.click();
    await sleep(40);
    const answer = p.posted.find((x) => x.path.endsWith('/api/oracle/answer'))?.body;
    check('procedures: Approve posts the gate answer to api/oracle/answer', answer?.qid === 'q-4c1e' && answer.labels.join() === 'Approve', JSON.stringify(answer));
    check('procedures: acts: no script errors', p.errors.length === 0, p.errors.join('\n'));
    p.close();
  });

  // A run opened mid-way replays its first events, then animates the rest from api/procedure/run to done.
  section(async () => {
    const base = fixtureRuns.runs[0];
    const tail = [
      { seq: 10, t: '2026-11-17T08:00:31.000Z', event: 'step-end', step: 'review', stage: 4, stages: 5, source: 'gate', status: 'ok', input: {}, outputs: {}, exit: null, duration_ms: 500, stderr: '', edge: { to: 'publish', when: 'ok' } },
      { seq: 11, t: '2026-11-17T08:00:31.100Z', event: 'step-start', step: 'publish', stage: 5, stages: 5, expected_ms: 300 },
      { seq: 12, t: '2026-11-17T08:00:31.400Z', event: 'step-end', step: 'publish', stage: 5, stages: 5, source: 'faked', status: 'ok', input: { run: 'publish report' }, outputs: {}, exit: 0, duration_ms: 300, stderr: '', edge: { to: 'done', when: 'ok' } },
      { seq: 13, t: '2026-11-17T08:00:31.500Z', event: 'run-end', status: 'done' },
    ];
    const events = [...base.events, ...tail];
    const run = { ...base, id: 'test-estate-scan-anim', status: 'running', current: 'hosts', started_at: '2026-11-17T08:00:00Z', events: events.slice(0, 2) };
    let polls = 0;
    const stub = { run: (id, after) => {
      if (id !== run.id) return null;
      polls++;
      return { ...run, status: 'done', current: 'done', last_seq: 13, events: events.filter((e) => e.seq > after) };
    } };
    const p = await open(procFeeds(undefined, { ...fixtureRuns, runs: [run, ...fixtureRuns.runs.slice(1)] }), URL_, false, undefined, undefined, null, {}, null, stub);
    await sleep(40);
    check('procedures: a run opened mid-way replays its events at once', block(p, 'hosts')?.dataset.state === 'run' && polls === 0, block(p, 'hosts')?.outerHTML.slice(0, 200));
    let packets = 0;
    check('procedures: active block and current run share the working tone',
      block(p, 'hosts').dataset.tone === 'working' && p.q('[data-run-status][data-tone=working]').length === 1);
    const state = () => p.q('[data-run-state]')[0]?.dataset.runState;
    const done = await until(() => { packets = Math.max(packets, p.q('.pc-pkt').length); return state() === 'done'; });
    const states = Object.fromEntries(p.q('.pc-node').map((e) => [e.dataset.step, e.dataset.state]));
    check('procedures: a fixture run\'s events animate to done', done && polls >= 1 && packets >= 1
      && states.hosts === 'ok' && states.unifi === 'skip' && states.merge === 'ok' && states.review === 'ok' && states.publish === 'ok' && p.q('[data-gate]').length === 0,
      JSON.stringify({ done, polls, packets, states }));
    check('procedures: the inspection panel shows the selected block\'s last run', (() => { block(p, 'merge').dispatchEvent(new p.dom.window.PointerEvent('pointerdown', { bubbles: true })); return /warning: one host skipped/.test(p.text()) && /report\.md/.test(p.text()); })(), p.text().slice(-600));
    check('procedures: a test run distinguishes simulated changes, live reads and disabled blocks',
      p.q('[data-run-status=done][data-tone=ok]').length === 1 && block(p, 'unifi').dataset.tone === 'unk' &&
      p.q('[data-result-source=faked]')[0]?.textContent === '2 simulated actions' &&
      p.q('[data-result-source=live]')[0]?.textContent === '1 live read' &&
      p.q('[data-result-source=pinned]')[0]?.textContent === '0 pinned results', p.q('[data-test-result-counts]')[0]?.textContent);
    check('procedures: a finished run stops polling', polls === (await (async () => { const n = polls; await sleep(1300); return n; })()));
    check('procedures: animation: no script errors', p.errors.length === 0, p.errors.join('\n'));
    p.close();
  });

  // Loading a finished real run shows its recorded path on the current definition.
  section(async () => {
    const archived = { id: 'archived-sample', procedure: 'estate-scan', mode: 'real', status: 'done', events: [],
      definition_sha256: 'previous-definition', started_at: '2026-11-16T08:00:00Z', updated_at: '2026-11-16T08:02:00Z',
      trail: [{ step: 'hosts', at: '2026-11-16T08:01:00Z', result: 'ok' },
        { step: 'merge', at: '2026-11-16T08:02:00Z', result: 'fail' }] };
    const p = await open(procFeeds(undefined, { ...fixtureRuns, history: [archived] }), URL_, false, undefined, undefined, null, {}, null, {});
    await sleep(35);
    const pick = (value) => {
      const select = p.q('[data-run-pick]')[0];
      select.value = value;
      select.dispatchEvent(new p.dom.window.Event('change', { bubbles: true }));
    };
    check('procedures: history initially follows the latest run', p.q('[data-run-pick]')[0]?.value === '');
    pick(archived.id);
    block(p, 'merge').dispatchEvent(new p.dom.window.PointerEvent('pointerdown', { bubbles: true }));
    check('procedures: saved live run draws the recorded results and reports a newer graph',
      block(p, 'hosts').dataset.state === 'ok' && block(p, 'merge').dataset.state === 'bad'
      && p.q('.pc-io')[0].textContent.includes('fail') && p.text().includes('used an earlier definition')
      && p.q('[data-gate]').length === 0, p.text().slice(-540));
    check('procedures: the active test remains controllable while viewing a past run',
      p.q('[data-run-test]')[0]?.textContent === 'Cancel test run');
    pick('');
    check('procedures: history returns to the current run', p.q('[data-gate=review]').length === 1 && p.errors.length === 0);
    p.close();
  });

  // Auto: horizontal while the stages fit the canvas at 80%, vertical once they do not.
  section(async () => {
    const p = await open(procFeeds(), URL_, false, undefined, undefined, null, {}, null, {});
    await sleep(40);
    const canvas = p.q('[data-canvas]')[0];
    const advance = timeoutClock(p.dom.window);
    const widen = async (w) => {
      Object.defineProperty(canvas, 'clientWidth', { configurable: true, get: () => w });
      p.dom.window.dispatchEvent(new p.dom.window.Event('resize'));
      await advance(220);
    };
    // Six stages need 6 * 260 + 180 = 1740 px, which fits 1600 px at 80% (2000) and not 1000 px (1250).
    await widen(1600);
    const wide = !canvas.classList.contains('vert') && /Auto: horizontal/.test(p.q('[data-dir-why]')[0].textContent);
    await widen(1000);
    check('procedures: Auto turns vertical when the fixture\'s stages overflow at 80%', wide && canvas.classList.contains('vert')
      && /Auto: vertical, 6 stages too wide/.test(p.q('[data-dir-why]')[0].textContent) && p.q('.pc-stage.v').length === 1, p.q('[data-dir-why]')[0].textContent);
    p.q('[data-dir=h]')[0].click();
    await sleep(20);
    check('procedures: Horizontal overrides Auto', !canvas.classList.contains('vert') && p.q('[data-dir-why]')[0].textContent === '');
    p.close();
  });

  // A dragged block's place is saved in the console a second after the drag and reloads on another page.
  section(async () => {
    const stub = {};
    const p = await open(procFeeds(), URL_, false, undefined, undefined, null, {}, null, stub);
    await sleep(40);
    const w = p.dom.window;
    const advance = timeoutClock(w);
    const at = (el) => [parseFloat(el.style.left), parseFloat(el.style.top)];
    const [x0, y0] = at(block(p, 'publish'));
    block(p, 'publish').querySelector('.pc-nh').dispatchEvent(new w.PointerEvent('pointerdown', { bubbles: true, clientX: 0, clientY: 0, pointerId: 1 }));
    w.dispatchEvent(new w.PointerEvent('pointermove', { clientX: 47, clientY: 306, pointerId: 1 }));
    w.dispatchEvent(new w.PointerEvent('pointerup', { clientX: 47, clientY: 306, pointerId: 1 }));
    const moved = at(block(p, 'publish'));
    check('procedures: a drag moves the block on the 20 px grid', moved[0] === x0 + 40 && moved[1] === y0 + 300, JSON.stringify([x0, y0, moved]));
    await advance(999);
    check('procedures: the drag is still pending before one second', !p.posted.some((x) => x.path.endsWith('/api/procedure/layout')));
    await advance(1);
    const saved = p.posted.find((x) => x.path.endsWith('/api/procedure/layout'))?.body;
    check('procedures: the layout is saved a second after the drag', saved?.procedure === 'estate-scan' && saved.mode === 'auto' && saved.direction === 'h'
      && saved.positions.publish?.join() === moved.join(), JSON.stringify(saved));
    p.close();
    const again = await open(procFeeds(), URL_, false, undefined, undefined, null, {}, null, { layouts: stub.layouts });
    await sleep(40);
    check('procedures: a saved layout reloads', at(block(again, 'publish')).join() === moved.join(), JSON.stringify(at(block(again, 'publish'))));
    check('procedures: layout: no script errors', again.errors.length === 0, again.errors.join('\n'));
    again.close();
  });

  section(async () => {
    const stub = {};
    const feeds = procFeeds(undefined, { ...fixtureRuns, runs: [] });
    const p = await open(feeds, URL_, false, undefined, undefined, null, {}, null, stub);
    const w = p.dom.window;
    const one = (selector) => p.q(selector)[0];
    const click = (selector) => one(selector).click();
    const canvas = one('[data-canvas]');
    const step = (id) => block(p, id);
    const at = (el) => [parseFloat(el.style.left), parseFloat(el.style.top)];
    const notes = () => p.q('[data-sticky]');
    const select = (target, options = {}) => target.dispatchEvent(
      new w.PointerEvent('pointerdown', { bubbles: true, pointerId: 5, ...options }));
    const drag = (target, dx, dy) => {
      select(target);
      w.dispatchEvent(new w.PointerEvent('pointermove', { pointerId: 5, clientX: dx, clientY: dy }));
      w.dispatchEvent(new w.PointerEvent('pointerup', { pointerId: 5 }));
    };
    const add = (text) => {
      click('[data-note-add]');
      const input = one('[data-note-text]');
      input.value = text;
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
      click('[data-note-save]');
    };
    const saved = () => stub.layouts?.procedures['estate-scan'];
    const posts = () => p.posted.filter((record) => record.path.endsWith('/api/procedure/layout'));
    await sleep(40);

    add('<em>Check the scope</em>');
    const id = notes()[0]?.dataset.sticky;
    check('procedures editor: a sticky note displays plain text and takes keyboard focus',
      id && notes()[0].textContent.includes('<em>Check the scope</em>') && !notes()[0].querySelector('em')
      && p.doc.activeElement.closest('[data-sticky]') === notes()[0]);
    click('[data-note-edit]');
    const input = one('[data-note-text]');
    check('procedures editor: edit opens the selected note text', input.value === '<em>Check the scope</em>');
    input.value = 'Check the scope';
    input.dispatchEvent(new w.Event('input', { bubbles: true }));
    click('[data-note-save]');
    check('procedures editor: saving an edit updates the same note', notes().length === 1 && notes()[0].dataset.sticky === id
      && notes()[0].querySelector('.pc-sticky-text').textContent === 'Check the scope');

    const source = notes()[0];
    click('[data-multi-select]');
    select(step('hosts'));
    select(step('merge'));
    click('[data-multi-select]');
    check('procedures editor: the touch toggle selects notes and steps together',
      one('[data-selection-count]').textContent === '3 items selected');
    const former = [at(step('hosts')), at(step('merge')), at(source)];
    drag(step('hosts').querySelector('.pc-nh'), 40, 60);
    const moved = [step('hosts'), step('merge'), notes()[0]].map(at);
    check('procedures editor: a mixed selection moves together on the grid',
      moved.every(([x, y], i) => x === former[i][0] + 40 && y === former[i][1] + 60), JSON.stringify({ former, moved }));
    await until(() => !!saved()?.revision);
    check('procedures editor: only the layout route receives the moved notes and step positions',
      saved()?.notes[id].h.join() === moved[2].join() && saved()?.h.hosts.join() === moved[0].join()
      && saved()?.h.merge.join() === moved[1].join() && p.posted.length === posts().length,
      JSON.stringify(saved()));

    const press = (key) => one('[data-note-copy]').dispatchEvent(
      new w.KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true }));
    press('c');
    press('v');
    check('procedures editor: keyboard copy and paste duplicate only the selected note',
      notes().length === 2 && notes().every((note) => note.textContent.includes('Check the scope'))
      && new Set(notes().map((note) => note.dataset.sticky)).size === 2 && p.q('.pc-node').length === feeds.procedures.data.procedures[0].nodes.length);
    press('z');
    check('procedures editor: Undo reverses paste while retaining the saved move', notes().length === 1 && at(notes()[0]).join() === moved[2].join());

    const search = one('[data-step-search]');
    search.value = 'mErGe';
    search.dispatchEvent(new w.Event('input', { bubbles: true }));
    check('procedures editor: case-insensitive search finds the named step', !!one('[data-step-result=merge]'));
    search.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    check('procedures editor: Enter selects the matching step and moves keyboard focus to its header',
      step('merge').querySelector('.pc-nh').getAttribute('aria-pressed') === 'true' && p.doc.activeElement === step('merge').querySelector('.pc-nh'));
    const beforeKeyMove = at(step('merge'));
    p.doc.activeElement.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true, cancelable: true }));
    check('procedures editor: Shift and an arrow key move the selected step by one grid cell',
      at(step('merge')).join() === [beforeKeyMove[0] + 20, beforeKeyMove[1]].join());
    press('z');
    check('procedures editor: keyboard movement is undoable', at(step('merge')).join() === beforeKeyMove.join());
    const toggle = p.q('.pc-edit-tools button').find((b) => b.textContent === 'Minimap');
    toggle.click();
    check('procedures editor: the minimap has an accessible name and represents notes and steps',
      !one('#pc-canvas-map').hidden && one('#pc-canvas-map').getAttribute('aria-label') === 'Canvas minimap'
      && p.q('#pc-canvas-map .step').length === p.q('.pc-node').length && p.q('#pc-canvas-map .note').length === 1);

    click('[data-dir=v]');
    await until(() => saved()?.mode === 'v');
    check('procedures editor: notes persist in both directions', notes()[0]?.dataset.sticky === id && saved()?.notes[id].v.length === 2);
    saved().revision += 1;
    saved().notes[id].text = 'Changed elsewhere';
    click('[data-note-add]');
    const draft = one('[data-note-text]');
    draft.value = 'A stale note';
    draft.dispatchEvent(new w.Event('input', { bubbles: true }));
    w.__aiConsole.apply(JSON.stringify({ now: NOW, feeds, procedure: { layouts: stub.layouts } }));
    check('procedures editor: a newer layout read keeps the open note draft and its original base',
      notes().length === 1 && notes()[0].textContent.includes('Check the scope') && p.doc.activeElement === draft);
    click('[data-note-save]');
    await until(() => p.text().includes('The saved layout has changed.'));
    const reload = p.q('.pc-note button').find((b) => b.textContent === 'Load saved layout');
    reload?.click();
    await until(() => notes().length === 1 && notes()[0].textContent.includes('Changed elsewhere'));
    check('procedures editor: a stale save never overwrites a newer layout and can load it',
      !!reload && notes().length === 1 && notes()[0].textContent.includes('Changed elsewhere') && Object.keys(saved().notes).length === 1
      && p.posted.length === posts().length, JSON.stringify(saved()));
    check('procedures editor: no script errors', p.errors.length === 0, p.errors.join('\n'));
    p.close();

    const readOnly = await open(feeds, URL_, false, undefined, undefined, null, { writable: false }, null, stub);
    await sleep(30);
    check('procedures editor: guests can search and view notes but every layout write stays disabled',
      readOnly.q('[data-step-search]').length === 1 && readOnly.q('[data-sticky]').length === 1
      && readOnly.q('[data-note-add], [data-note-edit], [data-note-delete], [data-note-paste], [data-layout-undo], [data-arrange], [data-dir]').every((b) => b.disabled)
      && readOnly.posted.length === 0);
    readOnly.close();
  });

  // On a phone a block's header drags the block: a touch gesture that starts there is no tab swipe,
  // while one that starts elsewhere on the page still is.
  section(async () => {
    const p = await open(procFeeds(), URL_, false, undefined, undefined, null, {}, null, {});
    await sleep(40);
    const w = p.dom.window;
    const swipe = async (target, dx) => {
      for (const [type, x, n] of [['touchstart', 200, 1], ['touchend', 200 + dx, 0]]) {
        const e = new w.Event(type, { bubbles: true });
        const point = { clientX: x, clientY: 300, target };
        Object.defineProperties(e, { touches: { value: Array(n).fill(point) }, changedTouches: { value: [point] } });
        target.dispatchEvent(e);
      }
      await sleep(20);
    };
    const head = block(p, 'publish').querySelector('.pc-nh');
    await swipe(head, 120);
    const onHead = w.location.hash;
    await p.tab('procedures');
    await swipe(block(p, 'merge').querySelector('.pc-nb'), 120);
    check('procedures: a touch drag on a block changes no tab', onHead === '#projects/procedures' && w.location.hash === '#projects/procedures', onHead + ' ' + w.location.hash);
    check('procedures: a block header and the stretch bar take touch moves themselves', /\.pc-nh \{[^}]*touch-action: none/.test(readFileSync(join(web, 'style.css'), 'utf8'))
      && /\.pc-grow \{[^}]*touch-action: none/.test(readFileSync(join(web, 'style.css'), 'utf8')));
    await swipe(p.q('.pc-side')[0], 120);
    check('procedures: a swipe that starts off the canvas still changes tab', w.location.hash !== '#projects/procedures' && w.location.hash.startsWith('#projects/'), w.location.hash);
    check('procedures: swipe: no script errors', p.errors.length === 0, p.errors.join('\n'));
    p.close();
  });

  // A test of a procedure that takes args asks for them first, prefilled from its newest run, and
  // sends them beside the mode; one that takes none starts at once.
  section(async () => {
    const idle = { ...fixtureRuns, runs: [] };
    const acts = (p) => p.posted.filter((x) => x.path.endsWith('/api/procedure/act')).map((x) => x.body);
    const p = await open(procFeeds(undefined, idle), URL_, false, undefined, undefined, null, {}, null, {});
    await sleep(40);
    const w = p.dom.window;
    p.q('[data-run-test]')[0].click();
    await sleep(20);
    let form = p.q('[data-test-args]')[0];
    const input = form?.querySelector('input[data-arg=scope]');
    check('procedures: a test of a procedure with args asks for them, prefilled from the newest run', acts(p).length === 0 && input?.value === 'all'
      && /every host/.test(form.textContent) && !form.querySelector('[data-test-start]').disabled, form?.outerHTML.slice(0, 400) ?? p.text().slice(0, 300));
    input.focus();
    input.value = 'lan';
    input.dispatchEvent(new w.Event('input', { bubbles: true }));
    w.__aiConsole.apply(JSON.stringify({ now: NOW, feeds: procFeeds(undefined, idle), procedure: { layouts: { schema_version: 1, procedures: {} } } }));
    await sleep(20);
    check('procedures: a feed reading keeps the args form and what was typed', p.q('[data-test-args] input[data-arg=scope]')[0] === input && input.value === 'lan'
      && p.doc.activeElement === input);
    p.q('[data-test-args] [data-test-start]')[0].click();
    await sleep(40);
    const sent = acts(p).at(-1);
    check('procedures: Start test sends the args beside the mode', sent?.op === 'test' && sent.procedure === 'estate-scan' && !('step' in sent)
      && JSON.stringify(sent.args) === '{"mode":"full","scope":"lan"}' && p.q('[data-test-args]').length === 0, JSON.stringify(sent));
    p.close();

    // No run with args: the form starts empty and Start waits for every arg; Cancel sends nothing.
    const doc = fx('procedures.json');
    doc.procedures[0].runs = [];
    const q = await open(procFeeds(doc, idle), URL_, false, undefined, undefined, null, {}, null, {});
    await sleep(40);
    const scrolled = [];
    q.dom.window.Element.prototype.scrollIntoView = function () { scrolled.push(this); };
    block(q, 'merge').dispatchEvent(new q.dom.window.PointerEvent('pointerdown', { bubbles: true }));
    q.q('[data-test=to]')[0].click();
    await sleep(20);
    form = q.q('[data-test-args]')[0];
    const empty = form?.querySelector('input[data-arg=scope]');
    check('procedures: with no run to copy, the args form starts empty and Start waits', empty?.value === '' && form.querySelector('[data-test-start]').disabled
      && /merge/.test(form.textContent), form?.outerHTML.slice(0, 400));
    check('procedures: the args form scrolls into view and takes the cursor in its empty field', scrolled.some((e) => e.contains(form))
      && q.doc.activeElement === empty, scrolled.map((e) => e.className).join(',') + ' active=' + q.doc.activeElement?.outerHTML.slice(0, 80));
    form.querySelector('[data-test-cancel]').click();
    await sleep(20);
    check('procedures: Cancel closes the args form and sends nothing', q.q('[data-test-args]').length === 0 && acts(q).length === 0);
    q.q('[data-test=to]')[0].click();
    await sleep(20);
    const field = q.q('[data-test-args] input[data-arg=scope]')[0];
    field.value = 'all';
    field.dispatchEvent(new q.dom.window.Event('input', { bubbles: true }));
    const start = q.q('[data-test-args] [data-test-start]')[0];
    check('procedures: Start is enabled once every arg is filled', !start.disabled);
    start.click();
    await sleep(40);
    const to = acts(q).at(-1);
    check('procedures: a block test sends its step, mode and args', to?.step === 'merge' && JSON.stringify(to.args) === '{"mode":"to","scope":"all"}', JSON.stringify(to));
    q.close();

    // A procedure that declares no args starts its test at once.
    const bare = fx('procedures.json');
    bare.procedures[1].args = {};
    const r = await open(procFeeds(bare, idle), URL_, false, undefined, undefined, null, {}, null, {});
    await sleep(40);
    const pick = r.q('[data-procedure-pick]')[0];
    pick.value = 'hacs-submit';
    pick.dispatchEvent(new r.dom.window.Event('change', { bubbles: true }));
    await sleep(20);
    r.q('[data-run-test]')[0].click();
    await sleep(40);
    const now = acts(r).at(-1);
    check('procedures: a procedure with no args starts its test at once', now?.procedure === 'hacs-submit' && JSON.stringify(now.args) === '{"mode":"full"}'
      && r.q('[data-test-args]').length === 0, JSON.stringify(now));
    check('procedures: test args: no script errors', [p, q, r].every((x) => x.errors.length === 0), [p, q, r].flatMap((x) => x.errors).join('\n'));
    r.close();

    // An arg with choices is a select: the newest run's value is chosen when it is listed, else an
    // empty first option is, and Start waits for a pick.
    const listed = fx('procedures.json');
    listed.procedures[0].args.scope.choices = ['all', 'lan'];
    const c = await open(procFeeds(listed, idle), URL_, false, undefined, undefined, null, {}, null, {});
    await sleep(40);
    c.q('[data-run-test]')[0].click();
    await sleep(20);
    let sel = c.q('[data-test-args] select[data-arg=scope]')[0];
    check('procedures: an arg with choices is a select, preselected from the newest run', sel?.value === 'all'
      && [...sel.options].map((o) => o.value).join() === 'all,lan' && c.q('[data-test-args] input[data-arg=scope]').length === 0
      && !c.q('[data-test-args] [data-test-start]')[0].disabled, c.q('[data-test-args]')[0]?.outerHTML.slice(0, 400));
    sel.value = 'lan';
    sel.dispatchEvent(new c.dom.window.Event('change', { bubbles: true }));
    c.q('[data-test-args] [data-test-start]')[0].click();
    await sleep(40);
    const picked = acts(c).at(-1);
    check('procedures: Start sends the picked choice', JSON.stringify(picked?.args) === '{"mode":"full","scope":"lan"}', JSON.stringify(picked));
    c.close();
    const stale = fx('procedures.json');
    stale.procedures[0].args.scope.choices = ['lan', 'none'];
    const e = await open(procFeeds(stale, idle), URL_, false, undefined, undefined, null, {}, null, {});
    await sleep(40);
    e.q('[data-run-test]')[0].click();
    await sleep(20);
    sel = e.q('[data-test-args] select[data-arg=scope]')[0];
    const go = e.q('[data-test-args] [data-test-start]')[0];
    check('procedures: a newest-run value outside the choices is not preselected and Start waits', sel?.value === ''
      && [...sel.options].map((o) => o.value).join() === ',lan,none' && go.disabled, sel?.outerHTML.slice(0, 300));
    sel.value = 'none';
    sel.dispatchEvent(new e.dom.window.Event('change', { bubbles: true }));
    check('procedures: picking a choice enables Start', !go.disabled);
    check('procedures: arg choices: no script errors', [c, e].every((x) => x.errors.length === 0), [c, e].flatMap((x) => x.errors).join('\n'));
    e.close();
  });

  // Failure controls use the installed file hash and ask for explicit rehearsal args.
  section(async () => {
    const doc = fx('procedures.json');
    doc.procedures[0].args.scope.choices = ['all', 'lan'];
    const idle = { ...fixtureRuns, runs: [] };
    const stub = {};
    const p = await open(procFeeds(doc, idle), URL_, false, undefined, undefined, null, {}, null, stub);
    const w = p.dom.window;
    const first = (sel) => p.q(sel)[0];
    const select = (sel, value) => {
      const input = first(sel);
      input.value = value;
      input.dispatchEvent(new w.Event('change', { bubbles: true }));
      return input;
    };
    const read = () => w.__aiConsole.apply(JSON.stringify({ now: NOW, feeds: procFeeds(doc, idle) }));
    const selectBlock = (id) => block(p, id).dispatchEvent(new w.PointerEvent('pointerdown', { bubbles: true }));
    const propose = () => first('[data-propose-failure]');
    const acts = () => p.posted.filter((x) => x.path.endsWith('/api/procedure/act')).map((x) => x.body);
    const ready = await until(() => first('[data-failure-settings]') && !first('.pc-failure-fields').disabled);
    check('procedures: failure fields show the current mode, retry and existing remedies', ready
      && first('[data-failure-mode]').value === 'stop' && !first('[data-failure-retry]').checked
      && first('[data-failure-target]').parentElement.hidden && propose().disabled
      && /absent \(Fix\)/.test(first('[data-failure-remedies]').textContent));
    check('procedures: an unlocked proposal is linked to its initiating block', block(p, 'hosts').classList.contains('proposal')
      && /Touches no locked blocks/.test(first('[data-proposal=p-0008]').textContent)
      && first('[data-proposal=p-0008] button').textContent === 'Accept');
    selectBlock('merge');
    check('procedures: legacy lock proposals still appear on their touched blocks', /merge/.test(first('[data-proposal=p-0007]').textContent)
      && first('[data-proposal=p-0007] button').textContent === 'Accept and relock');
    check('procedures: an explicit failure-to-Done retains its destination when retry is edited', first('[data-failure-mode]').value === 'branch'
      && first('[data-failure-target]').value === 'done' && propose().disabled);
    first('[data-failure-retry]').click();
    check('procedures: toggling retry keeps the explicit Done route', first('[data-failure-target]').value === 'done' && !propose().disabled);
    selectBlock('unifi');
    check('procedures: legacy nodes without the opt-in have no failure settings', !first('[data-failure-settings]'));
    selectBlock('done');
    check('procedures: Done has no failure settings', !first('[data-failure-settings]'));
    selectBlock('publish');
    check('procedures: Continue can lead to Done', first('[data-failure-mode]').value === 'continue'
      && first('[data-failure-retry]').checked);
    selectBlock('hosts');
    const mode = select('[data-failure-mode]', 'branch');
    check('procedures: a recovery branch waits for a destination', !first('[data-failure-target]').parentElement.hidden
      && [...first('[data-failure-target]').options].map((option) => option.value).join() === ',unifi,merge,review,publish,done'
      && propose().disabled);
    select('[data-failure-target]', 'review');
    first('[data-failure-retry]').click();
    mode.focus();
    read();
    check('procedures: a feed reading preserves failure fields, choice and focus', first('[data-failure-mode]') === mode
      && p.doc.activeElement === mode && first('[data-failure-target]').value === 'review' && !propose().disabled);
    propose().click();
    check('procedures: failure rehearsal starts with an empty choice and sends nothing yet',
      first('[data-failure-args] [data-arg=scope]')?.value === '' && first('[data-failure-start]').disabled
      && p.doc.activeElement === first('[data-failure-args] [data-arg=scope]') && !acts().length);
    first('[data-failure-cancel]').click();
    check('procedures: cancelling failure rehearsal preserves settings and sends nothing',
      !first('[data-failure-args]') && !propose().disabled && !acts().length);
    propose().click();
    select('[data-failure-args] [data-arg=scope]', 'lan');
    first('[data-failure-start]').click();
    const recorded = await until(() => /Recorded as act/.test(first('[data-pending-note]')?.textContent ?? ''));
    const sent = acts()[0];
    check('procedures: the owner action carries the procedure hash and nested explicit args', sent?.op === 'propose-failure'
      && sent.step === 'hosts' && sent.base === scan.sha256 && /^[0-9a-f]{32}$/.test(sent.key)
      && JSON.stringify(sent.args) === '{"retry":true,"mode":"branch","target":"review","test_args":{"scope":"lan"}}',
      JSON.stringify(sent));
    check('procedures: the failure proposal stays pending on its initiating block', recorded && block(p, 'hosts').classList.contains('pending')
      && first('.pc-failure-fields').disabled);
    doc.results[stub.acts[0].seq] = { status: 'refused', reason: 'Offline rehearsal stopped at review', at: NOW };
    read();
    check('procedures: watcher refusal clears pending and is shown on the block', !block(p, 'hosts').classList.contains('pending')
      && first('[data-refused=hosts] [role=alert]')?.textContent === 'Offline rehearsal stopped at review' && !propose().disabled,
      first('[data-selected=hosts]')?.textContent);
    doc.procedures[0].proposals[1].touches_locked = ['merge', 'review'];
    read();
    selectBlock('review');
    check('procedures: an initiating step does not hide the proposal from its touched locks',
      block(p, 'hosts').classList.contains('proposal') && block(p, 'merge').classList.contains('proposal')
      && first('[data-proposal=p-0008] button')?.textContent === 'Accept and relock');
    check('procedures: failure settings have no script errors', p.errors.length === 0, p.errors.join('\n'));
    p.close();

    doc.procedures[0].args = {};
    const qStub = {};
    const q = await open(procFeeds(doc, idle), URL_, false, undefined, undefined, null, {}, null, qStub);
    const qMode = q.q('[data-failure-mode]')[0];
    qMode.value = 'continue';
    qMode.dispatchEvent(new q.dom.window.Event('change', { bubbles: true }));
    q.q('[data-propose-failure]')[0].click();
    await until(() => !!qStub.acts?.length);
    check('procedures: a failure rehearsal with no declared args sends an empty map without prompting', !q.q('[data-failure-args]').length
      && JSON.stringify(qStub.acts?.[0].args) === '{"retry":false,"mode":"continue","test_args":{}}', JSON.stringify(qStub.acts?.[0]));
    q.close();
  });

  section(async () => {
    const doc = fx('procedures.json');
    const history = fx('procedure-versions.json');
    const idle = { ...fixtureRuns, runs: [] };
    const stub = {};
    const p = await open(procFeeds(doc, idle), URL_, false, undefined, undefined, null, {}, null, stub);
    const w = p.dom.window;
    const first = (s) => p.q(s)[0];
    const read = () => w.__aiConsole.apply(JSON.stringify({ now: NOW, feeds: procFeeds(doc, idle) }));
    const choose = (s, value) => {
      const control = first(s);
      control.value = value;
      control.dispatchEvent(new w.Event('change', { bubbles: true }));
      return control;
    };
    const revision = (i) => history.versions[i].commit;
    const load = () => first('[data-load-history]');
    const attempt = () => first('[data-propose-revert]');
    const sorted = () => stub.acts ?? [];
    check('procedures: older watchers do not offer version history', !load() && !first('[data-version-history]'));
    doc.watcher.version_history = true;
    read();
    const available = await until(() => load() && !load().disabled);
    check('procedures: an owner can load version history on demand', available && sorted().length === 0);
    load().click();
    const waiting = await until(() => /load history/.test(first('[data-version-pending]')?.textContent ?? ''));
    check('procedures: loading history sends only the name, file SHA and routine key', waiting && load().disabled
      && sorted()[0].op === 'load-history' && sorted()[0].procedure === doc.procedures[0].name
      && sorted()[0].base === history.base && sorted()[0].args === undefined && sorted()[0].step === undefined);
    doc.procedures[0].history = history;
    doc.results[sorted()[0].seq] = { status: 'applied', at: NOW };
    read();
    check('procedures: the installed revision cannot be proposed as a revert', !attempt()
      && /version is installed/.test(first('[data-version-history]').textContent));
    choose('[data-version-pick]', revision(2));
    check('procedures: unreadable historical definitions can be viewed without a revert button',
      !attempt() && /cannot be rehearsed/.test(first('[data-version-history]').textContent));
    const pick = choose('[data-version-pick]', revision(1));
    pick.focus();
    read();
    check('procedures: version selection and focus survive unchanged feed reads', first('[data-version-pick]') === pick
      && pick.value === revision(1) && p.doc.activeElement === pick);
    check('procedures: the bounded historical diff is literal text and reports truncation',
      first('[data-version-diff]').textContent === history.versions[1].diff && !first('[data-untrusted-diff]')
      && /Preview shortened/.test(first('[data-version-history]').textContent));
    attempt().click();
    check('procedures: revert asks for the historical version’s own unfilled arguments', first('[data-revert-start]').disabled
      && first('[data-revert-args] [data-arg=sample]').value === '' && !first('[data-revert-args] [data-arg=scope]')
      && sorted().length === 1);
    choose('[data-revert-args] [data-arg=sample]', 'beta');
    doc.procedures[0].history = { ...history, head: 'a'.repeat(40) };
    read();
    check('procedures: a changed history makes an open rehearsal form stale', first('[data-revert-start]').disabled
      && /history changed/.test(first('[data-revert-args] [role=alert]').textContent) && sorted().length === 1);
    first('[data-revert-cancel]').click();
    doc.procedures[0].history = history;
    read();
    attempt().click();
    choose('[data-revert-args] [data-arg=sample]', 'beta');
    first('[data-revert-start]').click();
    const testing = await until(() => /offline rehearsal/.test(first('[data-version-pending]')?.textContent ?? ''));
    check('procedures: a revert keeps pending and carries exact history, revision, and rehearsal values', testing
      && sorted()[1].op === 'propose-revert' && sorted()[1].base === history.base && sorted()[1].step === undefined
      && JSON.stringify(sorted()[1].args) === JSON.stringify({ head: history.head, commit: revision(1), test_args: { sample: 'beta' } }));
    doc.results[sorted()[1].seq] = { status: 'refused', reason: 'Forge main moved. Reload history.', at: NOW };
    read();
    check('procedures: watcher refusal shows the reason and permits a retry', !first('[data-version-pending]')
      && first('[data-version-refused]').textContent === 'Forge main moved. Reload history.' && !load().disabled);
    const restored = { id: 'sample-revert', step: null, revert_of: revision(1), base_sha256: history.base,
      status: 'open', touches_locked: ['merge'], diff: '+title = "Historical workflow"' };
    doc.procedures[0].proposals.push(restored);
    read();
    const review = first('[data-revert-proposals] [data-proposal=sample-revert]');
    check('procedures: an open revert is reviewable for the whole workflow and marks touched locks',
      !!review && review.textContent.includes(revision(1)) && block(p, 'merge').classList.contains('proposal')
      && review.querySelector('button').textContent === 'Accept and relock');
    review.querySelector('button').click();
    await until(() => sorted().length === 3);
    check('procedures: accepting a revert uses the ordinary proposal act', sorted()[2]?.op === 'accept'
      && sorted()[2]?.args.proposal === restored.id && sorted()[2]?.base === history.base);
    choose('[data-version-pick]', revision(3));
    attempt().click();
    await until(() => sorted().length === 4);
    check('procedures: a historical revision with no arguments sends an empty rehearsal map',
      sorted()[3]?.args.commit === revision(3) && Object.keys(sorted()[3].args.test_args).length === 0 && !first('[data-revert-args]'));
    doc.procedures[0].sha256 = '5'.repeat(64);
    read();
    check('procedures: history based on an older installed file is visibly stale and hides its diff',
      first('[data-version-stale]') && !first('[data-version-diff]') && !attempt());
    check('procedures: version checks have no script errors', p.errors.length === 0, p.errors.join('\n'));
    p.close();

    doc.procedures[0].sha256 = history.base;
    const reader = { owner: false };
    const q = await open(procFeeds(doc, idle), URL_, false, undefined, undefined, null, {}, null, reader);
    const versions = q.q('[data-version-pick]')[0];
    versions.value = revision(1);
    versions.dispatchEvent(new q.dom.window.Event('change', { bubbles: true }));
    check('procedures: a non-owner can read a loaded diff but cannot load, stage, or accept a revert',
      !!q.q('[data-version-diff]')[0] && !q.q('[data-load-history]').length && !q.q('[data-propose-revert]').length
      && q.q('[data-revert-proposals] button').every((button) => button.disabled) && !reader.acts?.length);
    q.close();
  });

  // A deploy while the page is open: a poll that names another build reloads the page, once per
  // build; while the args form is open the page keeps what was typed, says a new version is live,
  // and reloads on the first poll after the form is gone.
  section(async () => {
    const live = (p) => { const e = p.q('[data-build-notice]')[0]; return e && !e.hidden ? e.textContent : ''; };
    const poll = async (p) => { await p.dom.window.__aiConsole.load(); await sleep(20); };
    const p = await open(allFeeds());
    await poll(p);
    check('build: a poll naming the page\'s own build does not reload', !p.dom.window.__reloads && live(p) === '', live(p));
    p.stub.build = 'build-2';
    await poll(p);
    check('build: a poll naming a new build reloads the page', p.dom.window.__reloads === 1, String(p.dom.window.__reloads));
    await poll(p);
    check('build: one reload per new build; still served the old one, the page offers Reload', p.dom.window.__reloads === 1
      && /A new version is live/.test(live(p)) && !!p.q('[data-build-notice] button')[0], live(p) + ' reloads=' + p.dom.window.__reloads);
    p.q('[data-build-notice] button')[0]?.click();
    check('build: Reload reloads', p.dom.window.__reloads === 2, String(p.dom.window.__reloads));
    check('build: no script errors', p.errors.length === 0, p.errors.join('\n'));
    p.close();

    const q = await open(procFeeds(undefined, { ...fixtureRuns, runs: [] }), URL_, false, undefined, undefined, null, {}, null, {});
    await sleep(40);
    q.q('[data-run-test]')[0].click();
    await sleep(20);
    const input = q.q('[data-test-args] input[data-arg=scope]')[0];
    input.value = 'lan';
    input.dispatchEvent(new q.dom.window.Event('input', { bubbles: true }));
    input.blur();
    q.stub.build = 'build-2';
    await poll(q);
    check('build: mid-input, a new build shows the notice and does not reload', !q.dom.window.__reloads && /A new version is live/.test(live(q))
      && q.q('[data-test-args] input[data-arg=scope]')[0] === input && input.value === 'lan', live(q) + ' reloads=' + q.dom.window.__reloads);
    q.q('[data-test-args] [data-test-cancel]')[0].click();
    await sleep(20);
    await poll(q);
    check('build: once the input is gone, the next poll reloads', q.dom.window.__reloads === 1, String(q.dom.window.__reloads));
    check('build: mid-input: no script errors', q.errors.length === 0, q.errors.join('\n'));
    q.close();
  });
}

// Back after the app was hidden: the page's own reading is 25 minutes old, and the add-on answers
// HTTP 401 until Home Assistant renews the ingress session. The gap is the page's, so no source is
// called late for it; a 401 is retried before the page says the add-on did not answer.
section(async () => {
  const feeds = allFeeds();
  const p = await open(feeds);
  const w = p.dom.window;
  const C = w.__aiConsole;
  const advance = timeoutClock(w);
  const baseline = notice(p);
  C.S.fetchedAt -= 25 * 60 * 1000;
  C.tick();
  check('behind: a reading 25 min old calls no source late and says how old it is', p.q('#notice [data-notice]').length === 0
    && /Reading the add-on again\. Showing the last reading, from 25m/.test(notice(p)) && !/sources late/.test(notice(p)), notice(p));
  const real = w.fetch;
  let refusals = 2;
  w.fetch = async (u, init) => String(u).includes('api/feeds') && refusals-- > 0 ? { ok: false, status: 401, text: async () => '' } : real(u, init);
  C.load();
  await advance(50);
  check('resume: the first 401 is retried, not reported', p.q('#notice [data-offline]').length === 0 && C.S.offline === null, notice(p));
  // The 15 s poll lands while a retry is scheduled: it waits for the retry instead of spending one.
  C.load();
  await advance(20);
  check('resume: a poll during a scheduled retry sends nothing', refusals === 1, String(refusals));
  await advance(929);
  check('resume: a 401 waits a full second before retrying', refusals === 1, String(refusals));
  await advance(1);
  check('resume: the first retry runs after one second', refusals === 0, String(refusals));
  await advance(1999);
  check('resume: the second retry waits two seconds', refusals === 0, String(refusals));
  await advance(1);
  check('resume: the retry after the session renews clears the notice', refusals < 0 && C.S.offline === null && notice(p) === baseline, notice(p));
  refusals = 10;
  C.S.fetchedAt -= 25 * 60 * 1000;
  w.document.dispatchEvent(new w.Event('visibilitychange'));
  await advance(6999);
  check('persistent 401: the last retry waits four more seconds', refusals === 7 && C.S.offline === null, String(refusals));
  await advance(1);
  check('persistent 401: after the retries the page says the add-on did not answer, once, with the reading age', /The add-on did not answer \(HTTP 401\)\. Showing the last reading, from 25m/.test(notice(p))
    && p.q('#notice [data-notice]').length === 0 && p.q('#notice [data-behind]').length === 0, notice(p));
  check('behind: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();

  // A hide shorter than the behind threshold: a 1-minute source read 30 s before the last answer is
  // not late 100 s later, since the page's wait beyond one poll is not the source's.
  const short = allFeeds();
  short.router = { ...short.router, age_s: 30 };
  const r = await open(short);
  r.dom.window.__aiConsole.S.fetchedAt -= 100 * 1000;
  r.dom.window.__aiConsole.tick();
  check('short hide: the page\'s own wait makes no source late', !r.q('#notice [data-notice]').some((e) => e.dataset.notice === 'router') && freshOf(r, 'router')?.state !== 'warn', notice(r));
  r.close();

  // A source that was already late when the add-on last answered is still named while the page is behind.
  const lateFeeds = allFeeds();
  lateFeeds.projects = { ...lateFeeds.projects, age_s: 2000 };
  const q = await open(lateFeeds);
  q.dom.window.__aiConsole.S.fetchedAt -= 25 * 60 * 1000;
  q.dom.window.__aiConsole.tick();
  check('behind: a source late at the last answer is still named', q.q('#notice [data-notice]').map((e) => e.dataset.notice).join() === 'projects', notice(q));
  q.close();
});

// The first-run card: shown while setup is open, driven from the console's answers, and never on an
// install whose setup is not open.
section(async () => {
  const wait = () => new Promise((r) => setTimeout(r, 30));
  const state = { open: true, owner: 'none', allowed: [], services: [], refused: [
    { address: '192.0.2.40', wanted: ['answers', 'projects', 'quota'], count: 3, at: NOW }] };
  let refuse = null;
  const oracle = { setup(action, body) {
    if (action !== 'read' && refuse) return refuse;
    if (action === 'allow') { state.allowed.push(body.address); state.refused = []; }
    if (action === 'owner') state.owner = 'you';
    if (action === 'token') { state.services.push(body.name); return { ...state, token: 'f'.repeat(64) }; }
    if (action === 'finish') state.open = false;
    return { ...state };
  } };
  const p = await open(allFeeds(), undefined, undefined, undefined, undefined, null, oracle);
  await wait();
  const card = () => p.doc.getElementById('setup');
  const said = () => card().textContent.replace(/\s+/g, ' ');
  const button = (t) => [...card().querySelectorAll('button')].find((b) => b.textContent === t);
  const press = async (t) => { button(t).click(); await wait(); };
  check('setup: the card shows above the tabs with the refused address and what it tried', !card().hidden
    && /192\.0\.2\.40Tried to send projects, quota and read your answers, 3 times/.test(said()), said());
  const name = card().querySelector('input');
  name.value = 'backup-job';
  p.dom.window.__aiConsole.load();
  await wait();
  check('setup: a poll keeps a name being typed', card().querySelector('input') === name && name.value === 'backup-job');
  refuse = { status: 502, error: 'The Supervisor cannot be reached, so nothing was changed.' };
  await press('Allow');
  check('setup: a failed change says why and keeps the address', /nothing was changed/.test(said()) && !!button('Allow') && !button('Allow').disabled, said());
  refuse = null;
  await press('Allow');
  check('setup: Allow sends that address and then lists it as allowed', oracle.setupCalls.filter((c) => c.action === 'allow').at(-1).body.address === '192.0.2.40'
    && !button('Allow') && /Allowed: 192\.0\.2\.40/.test(said()), said());
  await press('Make me the owner');
  check('setup: the owner button goes once there is an owner', !button('Make me the owner') && /You are the owner/.test(said()), said());
  await press('Create token');
  const shown = () => card().querySelector('[data-setup-token]');
  check('setup: a new token is shown with its service named', shown()?.value === 'f'.repeat(64) && /Token for backup-job/.test(said()) && name.value === '');
  p.dom.window.__aiConsole.load();
  await wait();
  check('setup: a poll keeps the token until it is dismissed', shown()?.value.length === 64);
  await press('Dismiss');
  check('setup: a dismissed token is gone from the page', !shown() && !p.doc.documentElement.outerHTML.includes('f'.repeat(64)));
  check('setup: every change is sent as JSON', oracle.setupCalls.filter((c) => c.action !== 'read').every((c) => c.type === 'application/json' && c.body));
  await press('Finish setup');
  const reads = () => oracle.setupCalls.filter((c) => c.action === 'read').length;
  const before = reads();
  p.dom.window.__aiConsole.load();
  await wait();
  check('setup: finishing takes the card away and stops the asking', card().hidden && !card().firstChild && reads() === before);
  check('setup: no script errors', p.errors.length === 0, p.errors.join('\n'));
  p.close();

  const old = await open(allFeeds());
  await wait();
  check('setup: an install whose setup is not open shows nothing', old.doc.getElementById('setup').hidden && !old.doc.getElementById('setup').firstChild);
  old.close();

  const unknown = await open(allFeeds(), undefined, undefined, undefined, undefined, null, { setup: () => ({ open: true, blocked: 'Update the Supervisor to 2026.11 or later.' }) });
  await wait();
  check('setup: without word on the user\'s groups the card says why and offers nothing', /2026\.11/.test(unknown.doc.getElementById('setup').textContent) && !unknown.doc.querySelector('#setup button'));
  unknown.close();
});

async function runSection(index) {
  failures = 0;
  lines = [];
  try { await sections[index](); } catch (e) { check(`section ${index + 1} of ${sections.length} ran to its end`, false, String(e?.stack || e)); }
  return { index, failures, lines };
}

if (process.send) {
  process.on('message', async (index) => process.send(await runSection(index)));
  process.send({ ready: true });
} else {
  const total = sections.length;
  let next = 0, done = 0, failed = 0, checks = 0;
  await Promise.all(Array.from({ length: Math.min(total, 8, 2 * availableParallelism()) }, () => new Promise((resolve) => {
    const child = fork(fileURLToPath(import.meta.url));
    let working = false;
    child.on('message', (result) => {
      if (!result.ready) {
        working = false;
        done += 1;
        failed += result.failures;
        checks += result.lines.length;
        console.log(result.lines.join('\n'));
      }
      if (next < total) { working = true; child.send(next++); } else child.kill();
    });
    child.on('exit', (code, signal) => {
      if (working) console.log(`FAIL a section's process ended early (${signal ?? code})`);
      resolve();
    });
  })));
  if (done !== total) { failed += total - done; console.log(`FAIL ${total - done} of ${total} sections did not finish`); }
  console.log(failed ? `${failed} check(s) failed` : `all ${checks} page checks passed`);
  process.exitCode = failed ? 1 : 0;
}
