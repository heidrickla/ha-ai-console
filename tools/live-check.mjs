// Checks the deployed Console in headless Chrome the way the owner checks it on a phone: phone and tablet with touch
// input, and desktop. Run after every deploy: `node tools/live-check.mjs [--ingress] [base-url] [--verbose] [--shots <dir>]`.
// Every request other than GET or HEAD is answered 403 inside Chrome and counted, except the two writes the --ingress
// act check sends on purpose.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { launchChrome } from './cdp.mjs';

const USAGE = `usage: live-check [--ingress] [base-url] [--verbose] [--shots <dir>] [--page-from <web dir>] [--viewport <names>]
  base-url      the Console, default http://homeassistant.local:8096 (the read-only LAN port); with --ingress, Home Assistant,
                default https://homeassistant.local:8123, on the host the session's cookie names
  --ingress     sign in as the check user console-check through Home Assistant ingress (a session from the
                helper in CONSOLE_CHECK_SESSION, default ~/PersonalProjects/ha-management/tools/console-check-session.sh),
                run the same checks there, then send one real test act (estate-scan, networks only, fresh no)
                and follow it to done, and one layout write that must be refused
  --viewport    only these, comma separated: phone (375x812, touch), tablet (768x1024, touch), desktop (1280x900)
  --verbose     print each check's details and every console line and request seen
  --shots       where failure screenshots go (default: a temp dir, removed when all pass)
  --page-from   serve the page assembled from this web dir (ai_console/console/src/web) with the live feeds,
                to check page code before it is deployed or to show a check red against an older page`;

const argv = process.argv.slice(2);
const opt = { base: null, ingress: false, verbose: false, shots: null, pageFrom: null, viewports: null };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--verbose' || a === '-v') opt.verbose = true;
  else if (a === '--ingress') opt.ingress = true;
  else if (a === '--shots') opt.shots = argv[++i];
  else if (a === '--page-from') opt.pageFrom = argv[++i];
  else if (a === '--viewport') opt.viewports = argv[++i]?.split(',');
  else if (a === '--help' || a === '-h') { console.log(USAGE); process.exit(0); }
  else if (!a.startsWith('-')) opt.base = a;
  else { console.error(USAGE); process.exit(2); }
}
// The page's base, without its trailing slash: the LAN Console, or Home Assistant's ingress path for it once signed in.
let base = (opt.base ?? (opt.ingress ? 'https://homeassistant.local:8123' : 'http://homeassistant.local:8096')).replace(/\/+$/, '');
let origin = new URL(base).origin;

const VIEWPORTS = [
  { name: 'phone', width: 375, height: 812, touch: true },
  { name: 'tablet', width: 768, height: 1024, touch: true },
  { name: 'desktop', width: 1280, height: 900, touch: false },
].filter((vp) => !opt.viewports || opt.viewports.includes(vp.name));
if (!VIEWPORTS.length) { console.error(USAGE); process.exit(2); }
const POLL_MS = 15000;

const results = [];
const scratch = await mkdtemp(join(tmpdir(), 'ai-console-live-check-'));
const shots = opt.shots ?? join(scratch, 'shots');
await mkdir(shots, { recursive: true });
const detailOf = (d) => (typeof d === 'string' ? d : JSON.stringify(d));
let shoot = null;

async function check(name, ok, detail = '', more) {
  results.push({ name, ok });
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? '  ' + detailOf(detail) : ''));
  if (opt.verbose && more !== undefined) console.log('       ' + detailOf(more));
  if (!ok && shoot) await shoot(name).catch((e) => console.log('       (no screenshot: ' + e.message + ')'));
}
function skip(name, why) {
  results.push({ name, ok: true, skipped: true });
  console.log('skip ' + name + '  ' + why);
}

/* The page as page.rs composes it, from a local web dir, carrying the live build so it does not reload to the
   deployed page at its first poll. */
async function assemble(dir, build) {
  const read = (f) => readFile(join(dir, f), 'utf8');
  const [html, css, js, manage, reviews, oracle, procedure, setup, themeCss, themeJs] = await Promise.all(['index.html', 'style.css', 'app.js',
    'management.js', 'reviews.js', 'oracle.js', 'procedure.js', 'setup.js', 'airgap-theme/theme.css', 'airgap-theme/theme.js'].map(read));
  const script = js.replace('/*MANAGEMENT*/', () => manage).replace('/*REVIEWS*/', () => reviews).replace('/*ORACLE*/', () => oracle)
    .replace('/*PROCEDURE*/', () => procedure).replace('/*SETUP*/', () => setup);
  return {
    '/': ['text/html; charset=utf-8', html.replace('/*BUILD*/', build).replace('/*STYLE*/', () => css).replace('/*SCRIPT*/', () => script)],
    '/airgap-theme/theme.css': ['text/css; charset=utf-8', themeCss],
    '/airgap-theme/theme.js': ['text/javascript; charset=utf-8', themeJs],
  };
}

/* Through ingress the page is signed in as console-check, a Home Assistant user the Console lists in check_user_ids: its
   procedure test acts are accepted and every other write is refused. The helper mints a minutes-long ingress session
   through the vault broker into a storage-state file, which is read and deleted at once; the cookie is never printed. */
const STATE = join(scratch, 'console-check-state.json');
async function ingressSession() {
  const helper = process.env.CONSOLE_CHECK_SESSION || join(homedir(), 'PersonalProjects/ha-management/tools/console-check-session.sh');
  let stdout, cookies;
  try {
    ({ stdout } = await promisify(execFile)('bash', [helper, scratch], { timeout: 150000 }));
    ({ cookies } = JSON.parse(await readFile(STATE, 'utf8')));
  } finally {
    await rm(STATE, { force: true });
  }
  const path = stdout.match(/url=\S*?(\/api\/hassio_ingress\/[^/\s]+)\//)?.[1];
  const user = stdout.match(/user_id=(\S+)/)?.[1];
  if (!path || !user || !cookies?.length) throw new Error('the session helper gave no ingress path, user or cookie');
  return { path, user, cookies };
}

/* A JSON read from the Console as the page makes it: with the session cookie through ingress, whose certificate is
   Home Assistant's self-signed one. */
let session = null;
function getJson(path) {
  const url = new URL(path, base + '/');
  const options = { timeout: 10000, rejectUnauthorized: !session,
    headers: session ? { cookie: session.cookies.map((c) => c.name + '=' + c.value).join('; ') } : {} };
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).get(url, options, (r) => {
      let text = '';
      r.setEncoding('utf8').on('data', (c) => { text += c; }).on('end', () => {
        try { resolve({ status: r.statusCode, data: JSON.parse(text) }); } catch { reject(new Error(path + ' answered ' + r.statusCode + ' without JSON')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(path + ' timed out'))).on('error', reject);
  });
}

let browser;
let failedToRun = null;
try {
  if (opt.ingress) {
    session = await ingressSession();
    // The cookie is sent only to the host it was minted for, so that host is the page's.
    const at = new URL(origin);
    at.hostname = session.cookies[0].domain.replace(/^\./, '');
    origin = at.origin;
    base = origin + session.path;
  }
  // Push-fed sources may arrive after the add-on is ready. Explicit failures still fail.
  const waitingForPublisher = (reply) => Object.values(reply.feeds ?? {}).some((f) =>
    !f.present && !f.error && !f.unconfigured);
  let { status, data: feeds } = await getJson('api/feeds');
  const feedsDeadline = Date.now() + 120000;
  while (status === 200 && waitingForPublisher(feeds) && Date.now() < feedsDeadline) {
    await delay(2000);
    ({ status, data: feeds } = await getJson('api/feeds'));
  }
  const feedsReply = { ok: status === 200 };
  const build = feeds.build;
  const local = opt.pageFrom ? await assemble(opt.pageFrom, build) : null;
  const bad = Object.entries(feeds.feeds ?? {}).filter(([, f]) => !f.present || f.error || f.unconfigured)
    .map(([n, f]) => n + ': ' + (f.error || (f.unconfigured ? 'unconfigured' : 'absent')));
  const ownErrors = Object.entries(feeds.feeds ?? {}).filter(([, f]) => f.data?.error).map(([n]) => n);
  await check('feeds: every feed present without error', feedsReply.ok && bad.length === 0 && Object.keys(feeds.feeds ?? {}).length > 0,
    bad.join('; ') || Object.keys(feeds.feeds ?? {}).length + ' feeds' + (ownErrors.length ? ', a source reports its own error in: ' + ownErrors.join(', ') : ''));
  const procedures = (feeds.feeds?.procedures?.data?.procedures ?? []).filter((p) => Object.keys(p.args ?? {}).length);

  const host = new URL(base).hostname;
  // A document Chrome is handed (--page-from) has no address, so Chrome's private-network checks would refuse
  // its requests to the LAN Console; the live page is served by the Console and needs no exemption.
  browser = await launchChrome(join(scratch, 'chrome'), ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ' + host,
    ...(local ? ['--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights'] : []),
    ...(session ? ['--ignore-certificate-errors'] : [])]);
  const { send, on } = browser;
  // A request's path below the page's base ('/' is the page itself), or null for one elsewhere.
  const below = (href) => (href.startsWith(base + '/') ? '/' + href.slice(base.length + 1).split(/[?#]/)[0] : null);

  // Everything a page does, per DevTools session: console errors, failed requests, writes held back, reloads.
  const sessions = new Map();
  const st = (sid) => sessions.get(sid);
  const note = (s, list, line) => { s[list].push(line); if (opt.verbose) console.log('       [' + s.vp + '] ' + list + ': ' + line); };
  on('Runtime.consoleAPICalled', (p, sid) => {
    const s = st(sid);
    if (s && (p.type === 'error' || p.type === 'assert')) note(s, 'errors', p.args.map((a) => a.value ?? a.description ?? '').join(' '));
  });
  on('Runtime.exceptionThrown', (p, sid) => {
    const s = st(sid);
    if (s) note(s, 'errors', p.exceptionDetails.exception?.description ?? p.exceptionDetails.text);
  });
  on('Log.entryAdded', ({ entry }, sid) => {
    const s = st(sid);
    if (s && entry.level === 'error' && !s.unjudged.has(entry.networkRequestId)) note(s, 'errors', entry.text + (entry.url ? ' ' + entry.url : ''));
  });
  on('Network.requestWillBeSent', (p, sid) => {
    const s = st(sid);
    if (!s) return;
    s.inflight.set(p.requestId, p.request.method + ' ' + p.request.url);
    s.lastNet = Date.now();
  });
  const settled = (p, sid) => {
    const s = st(sid);
    if (!s) return null;
    s.lastNet = Date.now();
    const what = s.inflight.get(p.requestId);
    s.inflight.delete(p.requestId);
    return { s, what };
  };
  // A write let through on purpose is judged by its own check, from its answer.
  on('Network.loadingFinished', (p, sid) => {
    const sent = settled(p, sid)?.s.sent.get(p.requestId);
    if (sent) send('Network.getResponseBody', { requestId: p.requestId }, sid).then((b) => sent.resolve({ status: sent.status, body: b.body }),
      (e) => sent.resolve({ status: sent.status, body: e.message }));
  });
  on('Network.responseReceived', (p, sid) => {
    const s = st(sid);
    const sent = s?.sent.get(p.requestId);
    if (sent) sent.status = p.response.status;
    if (s && p.response.status >= 400 && !s.unjudged.has(p.requestId)) note(s, 'failed', p.response.status + ' ' + p.response.url);
  });
  on('Network.loadingFailed', (p, sid) => {
    const r = settled(p, sid);
    r?.s.sent.get(p.requestId)?.resolve({ status: 0, body: p.errorText });
    // A reload or the page's own abort cancels a request: that is not a failed load.
    if (r && !p.canceled && !r.s.unjudged.has(p.requestId)) note(r.s, 'failed', p.errorText + ' ' + r.what);
  });
  on('Page.frameNavigated', ({ frame }, sid) => {
    const s = st(sid);
    if (s && !frame.parentId && frame.url.startsWith(origin)) s.navigations++;
  });
  const fulfil = (sid, requestId, status, type, text) => send('Fetch.fulfillRequest', {
    requestId, responseCode: status, responseHeaders: [{ name: 'content-type', value: type }], body: Buffer.from(text).toString('base64'),
  }, sid);
  on('Fetch.requestPaused', async (p, sid) => {
    const s = st(sid);
    try {
      const url = new URL(p.request.url);
      const path = below(p.request.url);
      if (p.responseStatusCode !== undefined) {
        if (s?.rewriteBuild && p.responseStatusCode === 200) {
          const { body, base64Encoded } = await send('Fetch.getResponseBody', { requestId: p.requestId }, sid);
          const data = JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString() : body);
          data.build = s.rewriteBuild;
          s.rewrites++;
          return await fulfil(sid, p.requestId, 200, 'application/json', JSON.stringify(data));
        }
        return await send('Fetch.continueRequest', { requestId: p.requestId }, sid);
      }
      if (p.request.method !== 'GET' && p.request.method !== 'HEAD') {
        s?.unjudged.add(p.networkId);
        if (s?.allow?.test(p.request.method, path, p.request.postData ?? '')) {
          s.sent.set(p.networkId, { status: 0, resolve: s.allow.resolve });
          s.allow = null;
          note(s, 'writes', 'sent on purpose: ' + p.request.method + ' ' + path);
          return await send('Fetch.continueRequest', { requestId: p.requestId }, sid);
        }
        if (s) note(s, 'writes', p.request.method + ' ' + (path ?? url.pathname));
        return await fulfil(sid, p.requestId, 403, 'application/json', '{"error":"live-check sends no writes"}');
      }
      // As the owner sees it through ingress, so the procedure controls are live; their writes are held above.
      if (s?.owner && path === '/api/proxy/access') {
        return await fulfil(sid, p.requestId, 200, 'application/json', JSON.stringify({ writable: true, display_name: 'live check' }));
      }
      // The browser asks for a favicon itself, the Console serves none, and the page never asks for one.
      if (url.origin === origin && url.pathname === '/favicon.ico') s?.unjudged.add(p.networkId);
      if (local?.[path]) return await fulfil(sid, p.requestId, 200, ...local[path]);
      await send('Fetch.continueRequest', { requestId: p.requestId }, sid);
    } catch (e) {
      if (s) note(s, 'errors', 'live-check interception: ' + e.message);
      await send('Fetch.continueRequest', { requestId: p.requestId }, sid).catch(() => {});
    }
  });

  for (const vp of VIEWPORTS) {
    const { browserContextId } = await send('Target.createBrowserContext');
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const s = { vp: vp.name, errors: [], failed: [], writes: [], unjudged: new Set(), inflight: new Map(), lastNet: 0, navigations: 0,
      owner: false, rewriteBuild: null, rewrites: 0, allow: null, sent: new Map() };
    sessions.set(sessionId, s);
    const tab = (method, params) => send(method, params, sessionId);
    if (session) {
      await send('Storage.setCookies', { browserContextId, cookies: session.cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain,
        path: c.path, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, ...(c.expires > 0 ? { expires: c.expires } : {}) })) });
    }
    // The next write matching test(method, path, body) goes to the Console; the promise is its answer.
    const allowOnce = (test) => new Promise((resolve) => { s.allow = { test, resolve }; });
    const evalPage = async (expression) => {
      const r = await tab('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error('page script failed: ' + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text) + ' in ' + expression.slice(0, 120));
      return r.result.value;
    };
    const waitFor = async (expression, ms = 10000) => {
      for (const end = Date.now() + ms; Date.now() < end; await delay(100)) {
        if (await evalPage(expression).catch(() => false)) return true;
      }
      return false;
    };
    const idle = async (quiet = 400, ms = 8000) => {
      for (const end = Date.now() + ms; Date.now() < end; await delay(50)) {
        if (!s.inflight.size && Date.now() - s.lastNet >= quiet) return true;
      }
      return false;
    };
    // A scroll the page started (scrollIntoView smooth) is over when scrollY holds for three reads.
    const scrollSettled = async () => {
      let last = null, same = 0;
      for (let i = 0; i < 40 && same < 3; i++, await delay(100)) {
        const y = await evalPage('scrollY');
        same = y === last ? same + 1 : 0;
        last = y;
      }
    };
    const loadPage = async (hash) => {
      await tab('Page.navigate', { url: 'about:blank' });
      await tab('Page.navigate', { url: base + '/' + hash });
      if (!await waitFor('window.__aiConsole?.S.rendered === true', 20000)) throw new Error(vp.name + ': the page did not render its first reading' + (s.errors.length ? ': ' + s.errors[0] : ''));
      await idle();
    };
    const tap = async (x, y) => {
      if (vp.touch) {
        await tab('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await tab('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        await tab('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await tab('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await tab('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      }
      await delay(150);
    };
    const tapOn = async (selector) => {
      const at = await evalPage(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null;
        const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      if (!at) throw new Error('nothing to tap at ' + selector);
      await tap(at.x, at.y);
    };
    const swipe = async (from, to) => {
      await tab('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
      for (let i = 1; i <= 8; i++) {
        await tab('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from.x + (to.x - from.x) * i / 8, y: from.y + (to.y - from.y) * i / 8 }] });
        await delay(16);
      }
      await tab('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await delay(300);
      return evalPage('location.hash');
    };
    shoot = async (name) => {
      const { data } = await tab('Page.captureScreenshot', { format: 'png' });
      const path = join(shots, name.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') + '.png');
      await writeFile(path, Buffer.from(data, 'base64'));
      console.log('       screenshot ' + path);
    };
    const since = (mark) => ({ errors: s.errors.slice(mark.errors), failed: s.failed.slice(mark.failed), writes: s.writes.slice(mark.writes) });
    const mark = () => ({ errors: s.errors.length, failed: s.failed.length, writes: s.writes.length });

    for (const domain of ['Page', 'Runtime', 'Network', 'Log']) await tab(domain + '.enable');
    await tab('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }, { urlPattern: '*/api/feeds*', requestStage: 'Response' }] });
    await tab('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.touch });
    await tab('Emulation.setTouchEmulationEnabled', { enabled: vp.touch, maxTouchPoints: vp.touch ? 5 : 1 });
    const v = vp.name + ' ' + vp.width + 'x' + vp.height;

    // 1. Every tab and page renders from the live feeds with nothing wrong in the console or the network.
    let m = mark();
    await loadPage('#projects/cards');
    await check(v + ' build: the page and /api/feeds name one build', await evalPage('document.documentElement.dataset.build') === build,
      'page ' + await evalPage('document.documentElement.dataset.build') + ', feeds ' + build);
    const theme = await evalPage(`(() => { const [r, g, b] = getComputedStyle(document.body).backgroundColor.match(/\\d+/g).map(Number);
      return { theme: document.documentElement.dataset.theme, light: Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b) }; })()`);
    await check(v + ' theme: dark by default', theme.theme === 'dark' && theme.light < 80, 'data-theme ' + theme.theme + ', body luminance ' + theme.light);
    const nav = await evalPage(`[...document.querySelectorAll('[data-subnav]')].map((n) => ({ main: n.dataset.subnav,
      pages: [...n.querySelectorAll('[data-tab]')].map((b) => ({ tab: b.dataset.tab, slug: b.dataset.slug })) }))`);
    // The first page's check also counts what the first load logged.
    let first = true;
    for (const { main, pages } of nav) {
      for (const page of pages) {
        if (!first) m = mark();
        first = false;
        await evalPage(`location.hash = ${JSON.stringify('#' + main + '/' + page.slug)}`);
        const shown = await waitFor(`window.__aiConsole.S.tab === ${JSON.stringify(page.tab)} && document.getElementById('view').childElementCount > 0`);
        await idle();
        const look = await evalPage(`({ offline: window.__aiConsole.S.offline, drawErrors: [...document.querySelectorAll('[data-error]')].map((e) => e.dataset.error),
          overflow: document.documentElement.scrollWidth - innerWidth })`);
        const got = since(m);
        const problems = [
          shown ? null : 'did not render',
          look.offline ? 'offline: ' + look.offline : null,
          look.drawErrors.length ? 'could not draw: ' + look.drawErrors.join(', ') : null,
          look.overflow > 0 ? 'body ' + look.overflow + ' px wider than the viewport' : null,
          got.errors.length ? got.errors.length + ' console error(s): ' + got.errors[0].slice(0, 160) : null,
          got.failed.length ? got.failed.length + ' failed request(s): ' + got.failed[0] : null,
          got.writes.length ? 'tried to write: ' + got.writes.join(', ') : null,
        ].filter(Boolean);
        await check(v + ' page ' + main + '/' + page.slug, problems.length === 0, problems.join('; '), got);
      }
    }

    // 2. A one-finger sideways swipe changes page; a drag on a canvas block header or the stage does not.
    if (vp.touch) {
      m = mark();
      await evalPage('location.hash = "#projects/cards"');
      await waitFor('window.__aiConsole.S.tab === "projects"');
      await evalPage('scrollTo(0, 0)');
      const y = await evalPage('(() => { const r = document.getElementById("tab-title").getBoundingClientRect(); return r.top + r.height / 2; })()');
      const left = await swipe({ x: vp.width * 0.85, y }, { x: vp.width * 0.15, y: y + 6 });
      await check(v + ' swipe: left on the tab head opens the next page', left === '#projects/questions', 'from #projects/cards to ' + left);
      const right = await swipe({ x: vp.width * 0.15, y }, { x: vp.width * 0.85, y: y + 6 });
      await check(v + ' swipe: right opens the previous page', right === '#projects/cards', 'back to ' + right);

      await evalPage('location.hash = "#projects/procedures"');
      if (!await waitFor('Boolean(document.querySelector("[data-procedure-page] .pc-node .pc-nh"))')) {
        await check(v + ' swipe: canvas has blocks to drag', false, 'no block header on #projects/procedures');
      } else {
        // A finger lands once the canvas has drawn: a block redrawn under a moving finger takes its touchend with it.
        await idle();
        await delay(600);
        // Procedures is the tab's last page, so only a rightward drag could open another (the previous) page.
        const header = await evalPage(`(() => {
          for (const nm of document.querySelectorAll('.pc-node .pc-nh .pc-nm')) {
            nm.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
            const r = nm.getBoundingClientRect();
            const x = r.left + Math.min(r.width / 2, 20), y = r.top + r.height / 2;
            if (x > 0 && x < innerWidth - 110 && y > 0 && y < innerHeight && document.elementFromPoint(x, y)?.closest('.pc-nh')) return { x, y };
          }
          return null;
        })()`);
        if (!header) await check(v + ' swipe: a drag on a block header keeps the page', false, 'no block header with room to drag right');
        else {
          const after = await swipe(header, { x: header.x + 100, y: header.y + 4 });
          await check(v + ' swipe: a drag on a block header keeps the page', after === '#projects/procedures', 'after the drag ' + after, header);
          if (after !== '#projects/procedures') {
            await evalPage('location.hash = "#projects/procedures"');
            await waitFor('Boolean(document.querySelector("[data-procedure-page] .pc-stage"))');
          }
        }
        const stage = await evalPage(`(() => {
          const r = document.querySelector('.pc-canvas').getBoundingClientRect();
          for (let y = Math.max(r.top, 0) + 10; y < Math.min(r.bottom, innerHeight) - 10; y += 12) {
            for (let x = Math.max(r.left, 0) + 10; x < Math.min(r.right, innerWidth) - 110; x += 12) {
              const e = document.elementFromPoint(x, y);
              if (e && e.closest('.pc-stage') && !e.closest('.pc-node')) return { x, y };
            }
          }
          return null;
        })()`);
        if (!stage) await check(v + ' swipe: a drag on the canvas stage keeps the page', false, 'no open stage point with room to drag right');
        else {
          const after = await swipe(stage, { x: stage.x + 100, y: stage.y + 4 });
          await check(v + ' swipe: a drag on the canvas stage keeps the page', after === '#projects/procedures', 'after the drag ' + after, stage);
        }
      }
      const got = since(m);
      await check(v + ' swipe: no console error or failed request', !got.errors.length && !got.failed.length,
        [...got.errors, ...got.failed].slice(0, 2).join('; '), got);
    }

    // 3. The test-args form: in view, focused, a select for choices, Start waiting for every arg, Cancel closing it.
    m = mark();
    // On the LAN port the page is read only, so it is shown the owner's access; through ingress it has its own.
    s.owner = !session;
    await loadPage('#projects/procedures');
    if (!procedures.length) skip(v + ' procedures', 'no procedure in the feed takes args');
    const choose = async (name) => {
      const ok = await evalPage(`(() => { const pick = document.querySelector('[data-procedure-pick]');
        if (![...pick.options].some((o) => o.value === ${JSON.stringify(name)})) return false;
        pick.value = ${JSON.stringify(name)}; pick.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      await delay(300);
      return ok;
    };
    for (const p of procedures) {
      const pick = await choose(p.name);
      const label = await evalPage('document.querySelector("[data-run-test]")?.textContent');
      if (!pick || label !== 'Run test sequence') {
        skip(v + ' ' + p.name + ' form', pick ? 'a test is running ("' + label + '"), so the button would cancel it' : 'not in the picker');
        continue;
      }
      // Open it as from the bottom of the screen (the run button low in view), then from the block panel's test button.
      const ways = [
        ['Run test sequence', `(() => { const b = document.querySelector('[data-run-test]'); const r = b.getBoundingClientRect();
          scrollTo({ top: Math.max(0, scrollY + r.bottom - innerHeight + 12), behavior: 'instant' }); return true; })()`, '[data-run-test]'],
        ['block test button', null, '[data-procedure-page] .pc-side [data-test=only]'],
      ];
      for (const [how, place, target] of ways) {
        const name = v + ' ' + p.name + ' form from ' + how;
        if (place) await evalPage(place);
        else {
          const block = await evalPage(`(() => { const nm = document.querySelector('.pc-node:not(.terminal) .pc-nm');
            if (!nm) return null; nm.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
            const r = nm.getBoundingClientRect(); return { x: r.left + Math.min(r.width / 2, 20), y: r.top + r.height / 2 }; })()`);
          if (!block) { skip(name, 'no block with a test button'); continue; }
          await tap(block.x, block.y);
          if (!await waitFor(`Boolean(document.querySelector(${JSON.stringify(target)}))`, 3000)) { await check(name, false, 'a tap on a block opened no test button'); continue; }
          if (await evalPage(`document.querySelector(${JSON.stringify(target)}).disabled`)) { skip(name, 'the block test button is disabled (a test is pending)'); continue; }
          await evalPage(`document.querySelector(${JSON.stringify(target)}).scrollIntoView({ block: 'center', behavior: 'instant' })`);
        }
        await tapOn(target);
        if (!await waitFor('Boolean(document.querySelector("[data-test-args]"))', 3000)) { await check(name + ' opens', false, 'no [data-test-args] after the tap'); continue; }
        await scrollSettled();
        const form = await evalPage(`(() => {
          const f = document.querySelector('[data-test-args]'), r = f.getBoundingClientRect();
          const fields = [...f.querySelectorAll('[data-arg]')];
          return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: innerHeight,
            firstEmpty: fields.find((i) => i.value === '')?.dataset.arg ?? null, focused: document.activeElement?.dataset?.arg ?? document.activeElement?.tagName,
            fields: fields.map((i) => ({ arg: i.dataset.arg, tag: i.tagName, value: i.value,
              options: i.tagName === 'SELECT' ? [...i.options].map((o) => ({ value: o.value, text: o.textContent })) : null })),
            start: f.querySelector('[data-test-start]').disabled };
        })()`);
        await check(name + ': in view', form.top >= 0 && form.bottom <= form.height, 'box ' + form.top + '-' + form.bottom + ' of ' + form.height);
        await check(name + ': focus in the first empty field', form.firstEmpty === null || form.focused === form.firstEmpty,
          form.firstEmpty === null ? 'every field prefilled' : 'first empty ' + form.firstEmpty + ', focused ' + form.focused);
        for (const [arg, def] of Object.entries(p.args)) {
          if (!Array.isArray(def?.choices)) continue;
          const f = form.fields.find((x) => x.arg === arg);
          const want = [...(f?.value === '' ? [{ value: '', text: 'Pick one' }] : []), ...def.choices.map((c) => ({ value: c, text: c }))];
          await check(name + ': ' + arg + ' offers its choices', f?.tag === 'SELECT' && JSON.stringify(f.options) === JSON.stringify(want),
            f ? f.tag + ' ' + (f.options ?? []).map((o) => o.text).join('|') : 'no field', want);
        }
        // Clear one prefilled field if needed, then fill each empty field to exercise the Start guard.
        const steps = await evalPage(`(() => {
          const f = document.querySelector('[data-test-args]'), start = f.querySelector('[data-test-start]');
          const fields = [...f.querySelectorAll('[data-arg]')], seen = [];
          const set = (i, v) => { i.value = v; i.dispatchEvent(new Event(i.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); };
          let empty = fields.filter((i) => i.value === '');
          let previous;
          if (!empty.length && fields.length) {
            const field = fields[0];
            previous = field.value;
            set(field, '');
            empty = [field];
          }
          seen.push({ empty: empty.length, disabled: start.disabled });
          empty.forEach((i, n) => {
            set(i, previous ?? (i.tagName === 'SELECT' ? i.querySelector('option:not([disabled])').value : 'live-check/value'));
            seen.push({ empty: empty.length - n - 1, disabled: start.disabled });
          });
          return seen;
        })()`);
        await check(name + ': Start waits for every arg', steps.length > 1 && steps.every((x) => x.disabled === x.empty > 0),
          steps.map((x) => x.empty + ' empty: ' + (x.disabled ? 'disabled' : 'enabled')).join(', '));
        const writes = s.writes.length;
        await evalPage('document.querySelector("[data-test-cancel]").scrollIntoView({ block: "center", behavior: "instant" })');
        await tapOn('[data-test-cancel]');
        const closed = await waitFor('!document.querySelector("[data-test-args]")', 2000);
        await check(name + ': Cancel closes it and sends nothing', closed && s.writes.length === writes, closed ? (s.writes.length - writes) + ' writes' : 'still open');
      }
    }
    let got = since(m);
    await check(v + ' procedures: no console error or failed request', !got.errors.length && !got.failed.length,
      [...got.errors, ...got.failed].slice(0, 2).join('; '), got);
    s.owner = false;

    // 4. Through ingress, once: the check user's test act runs to done, and a write that is not a test act is refused.
    if (session && vp === VIEWPORTS[0]) {
      const name = v + ' ingress act';
      await loadPage('#projects/procedures');
      const block = '.pc-node[data-step="networks"] .pc-nm', only = '[data-procedure-page] .pc-side [data-test=only]';
      let opened = await choose('estate-scan') && await evalPage(`(() => { const nm = document.querySelector('${block}'); if (!nm) return false;
        nm.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }); return true; })()`);
      if (opened) {
        await tapOn(block);
        opened = await waitFor(`document.querySelector('${only}')?.disabled === false`, 5000);
      }
      if (opened) {
        await evalPage(`document.querySelector('${only}').scrollIntoView({ block: 'center', behavior: 'instant' })`);
        await tapOn(only);
        opened = await waitFor('Boolean(document.querySelector("[data-test-args] select[data-arg=fresh]"))', 3000);
      }
      if (!opened) await check(name + ': the estate-scan networks test form opens', false, 'no enabled "Test this block" on networks, or no fresh select');
      else {
        await scrollSettled();
        const ready = await evalPage(`(() => { const f = document.querySelector('[data-test-args]'), sel = f.querySelector('select[data-arg=fresh]');
          sel.value = 'no'; sel.dispatchEvent(new Event('change', { bubbles: true }));
          return !f.querySelector('[data-test-start]').disabled; })()`);
        const answer = allowOnce((method, path, body) => method === 'POST' && path === '/api/procedure/act' && /"op":"test"/.test(body));
        if (ready) await tapOn('[data-test-start]');
        const reply = ready ? await Promise.race([answer, delay(15000).then(() => null)]) : null;
        s.allow = null;
        let act = null;
        try { act = JSON.parse(reply?.body ?? 'null'); } catch { /* judged below */ }
        await check(name + ': Start sends the test act and the Console records it', reply?.status === 201 && Number.isSafeInteger(act?.seq)
          && act.op === 'test' && act.step === 'networks' && act.args?.mode === 'only' && act.args?.fresh === 'no' && act.ha_user === session.user,
          !ready ? 'Start stayed disabled with fresh = no' : reply ? reply.status + ' ' + String(reply.body).slice(0, 200) : 'no act sent within 15 s');
        if (reply?.status === 201 && Number.isSafeInteger(act?.seq)) {
          // The watcher applies the act and pushes its result and the run with the procedure feeds, about once a minute.
          let result = null, run = null;
          for (const end = Date.now() + 300000; Date.now() < end; await delay(5000)) {
            const { data } = await getJson('api/feeds').catch(() => ({ data: null }));
            result = data?.feeds?.procedures?.data?.results?.[act.seq] ?? result;
            const id = result?.reason?.match(/^test run (\S+)/)?.[1];
            run = (id && data?.feeds?.['procedure-runs']?.data?.runs?.find((r) => r.id === id)) || run;
            if ((result && result.status !== 'applied') || (run && !['running', 'pending', 'queued'].includes(run.status))) break;
          }
          await check(name + ': the watcher applied act ' + act.seq, result?.status === 'applied', result ? result.status + ': ' + result.reason : 'no result within 5 min');
          const start = run?.events?.find((e) => e.event === 'run-start');
          await check(name + ': its run reached done as a networks-only test with fresh = no', run?.status === 'done' && run.mode === 'test'
            && run.args?.fresh === 'no' && start?.step === 'networks' && start?.mode === 'only',
            run ? run.id + ' ' + run.status + ', ' + start?.mode + ' ' + start?.step + ', fresh ' + run.args?.fresh : 'no run within 5 min', run);
        }
      }
      // An empty layout: refused for a check user before the body is read; were the gate gone, it would be a 400.
      allowOnce((method, path, body) => method === 'POST' && path === '/api/procedure/layout' && body === '{}');
      const refused = await evalPage(`fetch('api/procedure/layout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
        .then(async (r) => ({ status: r.status, text: await r.text() }))`);
      s.allow = null;
      await check(name + ': a write that is not a test act is refused', refused.status === 403 && /check user/.test(refused.text),
        refused.status + ' ' + refused.text.slice(0, 160));
    }

    // 5. A new build on the server reloads an open page once; a reload that still names the old build does not loop.
    // It waits out two polls, so it runs at the first viewport only.
    if (vp === VIEWPORTS[0]) {
      await loadPage('#projects/cards');
      const before = s.navigations;
      s.rewriteBuild = 'live-check-' + randomBytes(4).toString('hex');
      let reloaded = false;
      for (const end = Date.now() + POLL_MS + 5000; !reloaded && Date.now() < end; await delay(200)) reloaded = s.navigations > before;
      await check(v + ' build: a new build reloads the page at the next poll', reloaded, (s.navigations - before) + ' reload(s), ' + s.rewrites + ' rewritten replies');
      if (reloaded) {
        await waitFor('window.__aiConsole?.S.rendered === true', 15000);
        await delay(POLL_MS + 2000);
        const notice = await evalPage('!document.querySelector("[data-build-notice]").hidden');
        await check(v + ' build: no second reload, the notice offers Reload', s.navigations === before + 1 && notice,
          (s.navigations - before) + ' reload(s) across ' + s.rewrites + ' rewritten replies, notice ' + (notice ? 'shown' : 'hidden'));
      }
      s.rewriteBuild = null;
    }
    sessions.delete(sessionId);
    shoot = null;
    await send('Target.disposeBrowserContext', { browserContextId });
  }
  await send('Browser.close').catch(() => {});
} catch (e) {
  failedToRun = e;
  console.log('FAIL live-check could not run: ' + e.message);
} finally {
  await browser?.close();
  await rm(STATE, { force: true });
}

const failed = results.filter((r) => !r.ok);
const skipped = results.filter((r) => r.skipped);
console.log(`live-check ${session ? origin + ' ingress as console-check' : base}${opt.pageFrom ? ' (page from ' + opt.pageFrom + ')' : ''}: ${results.length - failed.length - skipped.length} ok, ${failed.length} failed, ${skipped.length} skipped`
  + (failed.length && !failedToRun ? ', screenshots in ' + shots : ''));
// The scratch dir goes unless it holds failure screenshots; a --shots dir is the caller's.
if (!failed.length || opt.shots) await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
process.exit(failedToRun ? 2 : failed.length ? 1 : 0);
