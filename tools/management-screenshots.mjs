// Runs the console and fixtures locally, then captures each tab's first page with its summary line, Usage,
// the Proxy pages, the Reviews pages, the setup card and the procedure canvas in Chromium, dark (the canvas also light). `SCREENS=reviews` (or another name prefix) captures only the views whose
// names start with it; `SHOTS_DIR` writes them somewhere other than docs/screenshots.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { launchChrome } from './cdp.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = await mkdtemp(join(tmpdir(), 'ai-console-screens-'));
const children = [];
let browser;
const launch = (command, args, options) => {
  const child = spawn(command, args, { cwd: root, ...options });
  children.push(child);
  return child;
};

function waitFor(stream, pattern) {
  return new Promise((resolve, reject) => {
    let data = '';
    const timer = setTimeout(() => reject(new Error('process did not become ready')), 8000);
    stream.on('data', (part) => {
      data += part.toString();
      const match = pattern.exec(data);
      if (match) { clearTimeout(timer); resolve(match); }
    });
    stream.once('end', () => { clearTimeout(timer); reject(new Error('process exited before readiness')); });
  });
}

try {
  const mock = launch(process.execPath, ['tools/local-demo.mjs', 'mock', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [, upstream] = await waitFor(mock.stdout, /mock upstream listening on (\d+)/);
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  await writeFile(join(scratch, 'options.json'), JSON.stringify({
    cliproxy_url: 'http://127.0.0.1:' + upstream, router_url: 'http://127.0.0.1:' + upstream,
    push_sources: ['127.0.0.1'],
    cliproxy_management_key: randomBytes(24).toString('hex'),
    review_url: 'http://127.0.0.1:' + upstream, review_token: randomBytes(24).toString('hex'),
  }), { mode: 0o600 });
  const consoleApp = launch(process.argv[2] || 'ai_console/console/target/debug/ai-console',
    ['serve', '--port', String(port), '--data', scratch, '--options', join(scratch, 'options.json')], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, SUPERVISOR_TOKEN: randomBytes(24).toString('hex'), AI_CONSOLE_HA_URL: 'http://127.0.0.1:' + upstream + '/ha' },
    });
  await waitFor(consoleApp.stderr, /ai-console listening on/);
  const access = await (await fetch(base + '/api/proxy/access')).json();
  if (access.writable) throw new Error('the fixture listener granted LAN write access');
  const seed = launch(process.execPath, ['tools/local-demo.mjs', 'seed', base], { stdio: 'ignore' });
  if ((await once(seed, 'exit'))[0] !== 0) throw new Error('could not seed console feeds');

  browser = await launchChrome(join(scratch, 'chrome'), ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']);
  const { send } = browser;
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const tab = (method, params) => send(method, params, sessionId);
  await tab('Page.enable');
  const evalPage = async (expression) => {
    const answer = await tab('Runtime.evaluate', { expression, returnByValue: true });
    if (answer.exceptionDetails) throw new Error('Browser check failed: ' + expression);
    return answer.result.value;
  };
  const waitForSelector = async (selector) => {
    for (let i = 0; i < 80; i++) {
      if (await evalPage('Boolean(document.querySelector(' + JSON.stringify(selector) + '))')) return;
      await delay(75);
    }
    throw new Error('Browser did not render ' + selector + ' ' + await evalPage('document.querySelector("main")?.textContent'));
  };

  // Chrome simulates authenticated access and one model result. All page reads reach the actual console.
  await tab('Page.addScriptToEvaluateOnNewDocument', { source: `
    const upstreamFetch = window.fetch.bind(window);
    // The setup card as an administrator sees it on a new install, on the setup view alone.
    const setup = { open: true, refused: [{ address: '192.0.2.24', wanted: ['projects', 'quota'], count: 3, at: new Date(Date.now() - 60000).toISOString() }],
      allowed: ['192.0.2.20'], owner: 'you', services: ['backup-job'] };
    window.fetch = (path, init) => {
      if (path === 'api/setup' && new URLSearchParams(location.search).has('setup')) {
        return Promise.resolve(new Response(JSON.stringify(setup)));
      }
      if (path === 'api/proxy/access') return Promise.resolve(new Response(JSON.stringify({ writable: true, display_name: 'Alex' })));
      if (path === 'api/proxy/test/model') return Promise.resolve(new Response(JSON.stringify({
        status: 200, latency_ms: 184, model: 'copilot/gpt-4.1', preview: 'The proxy and upstream are responding.',
      })));
      return upstreamFetch(path, init);
    };
  ` });

  const output = process.env.SHOTS_DIR || join(root, 'docs', 'screenshots');
  await mkdir(output, { recursive: true });
  const views = Object.fromEntries(Object.entries({
    'tab-projects': '[data-page-summary=projects]', 'tab-usage': '[data-page-summary=usage]', 'tab-proxy': '[data-page-summary=routes]',
    'tab-providers': '[data-page-summary=quota]', 'tab-security': '[data-review-tile]', 'tab-health': '[data-page-summary=harness]',
    setup: 'setup', projects: '[data-project-card]', usage: 'trend', quota: 'proxy-head', 'proxy-usage': 'pu-model',
    accounts: 'accounts', 'client-keys': 'client-keys', config: 'routing-config', 'api-keys': 'upstream-config', 'config-yaml': 'config-yaml',
    logs: 'proxy-errors', 'request-tester': 'test-result',
    'reviews-recent': 'review-push', 'reviews-learnings': 'review-candidates', 'reviews-rules': 'review-repos',
    'reviews-security': '[data-advisory]', 'reviews-scanners': 'review-rules',
    procedures: '[data-procedure-page] .pc-node[data-step=review].waiting', 'procedures-light': '[data-procedure-page] .pc-node[data-step=review].waiting',
    'procedures-args': '[data-procedure-page] .pc-node[data-step=review].waiting',
  }).filter(([view]) => view.startsWith(process.env.SCREENS || '')));
  // A bare tab opens on its first page.
  const hashOf = { 'tab-projects': 'projects', 'tab-usage': 'usage', 'tab-proxy': 'proxy', 'tab-providers': 'providers',
    'tab-security': 'security', 'tab-health': 'health', 'config-yaml': 'config', 'reviews-recent': 'security/pushes', 'reviews-learnings': 'review-learnings', 'reviews-rules': 'review-rules',
    'reviews-security': 'review-security', 'reviews-scanners': 'review-scanners', procedures: 'projects/procedures', 'procedures-light': 'projects/procedures',
    'procedures-args': 'projects/procedures' };
  // Exercise narrow cards and the minimum phone layout as well as the screenshot sizes.
  for (const width of [1280, 1024, 900, 390, 320]) {
    await tab('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const [view, card] of Object.entries(views)) {
      await tab('Page.navigate', { url: base + (view === 'setup' ? '/?setup#projects' : '/#' + (hashOf[view] || view)) });
      // A view named -light is the same page in the light theme: the theme is read from storage at load.
      const light = view.endsWith('-light') && (width === 1280 || width === 390);
      if (light) {
        await evalPage('localStorage.setItem("airgap-theme", "light")');
        await tab('Page.reload');
        await waitForSelector('html[data-theme=light]');
      }
      if (view === 'config') {
        // The page keeps the Raw YAML choice from the previous width, so pick the structured form again.
        await waitForSelector('[data-card=proxy-config]');
        await evalPage('[...document.querySelectorAll(".chips button")].find((b) => b.textContent === "Structured")?.click()');
      }
      if (view === 'config-yaml') {
        await waitForSelector('[data-card=proxy-config]');
        await evalPage('[...document.querySelectorAll(".chips button")].find((b) => b.textContent === "Raw YAML").click()');
      }
      // A hash change keeps the page, so the canvas goes back to estate-scan after procedures-args.
      if (view.startsWith('procedures')) {
        await evalPage(`{
          const pick = document.querySelector('[data-procedure-pick]');
          if (pick && pick.value !== 'estate-scan') { pick.value = 'estate-scan'; pick.dispatchEvent(new Event('change', { bubbles: true })); }
        }`);
      }
      // A card name, or a selector for a page forge-review does not serve yet.
      await waitForSelector(card.startsWith('[') ? card : '[data-card=' + card + ']');
      if (view === 'projects') {
        await tab('Runtime.evaluate', { expression: 'document.fonts.ready.then(() => true)', awaitPromise: true });
        const rows = await evalPage(`[...document.querySelectorAll('.top .tabs button')]
          .reduce((a, el) => { a[el.offsetTop] = (a[el.offsetTop] || 0) + 1; return a; }, {})`);
        if (Object.values(rows).join() !== (width <= 450 ? '3,3' : '6')) {
          throw new Error('Unbalanced navigation at ' + width + ': ' + JSON.stringify(rows));
        }
      }
      if (view === 'reviews-recent') {
        // A legacy link opens the recent reviews disclosure on Security Watch.
        await waitForSelector('[data-push="3"] button');
        await evalPage('document.querySelector("[data-push=\'3\'] button").click()');
        await waitForSelector('[data-finding]');
      }
      if (view === 'procedures-args') {
        // The fixture's estate-scan test is paused; HACS submit's Run button opens its args form.
        await evalPage(`{
          const pick = document.querySelector('[data-procedure-pick]');
          pick.value = 'hacs-submit';
          pick.dispatchEvent(new Event('change', { bubbles: true }));
          document.querySelector('[data-run-test]').click();
        }`);
        await waitForSelector('[data-test-args] input[data-arg]');
      }
      if (view === 'proxy-usage') await evalPage('document.querySelector("[data-pwindow=day]").click()');
      if (view === 'tab-usage') {
        await waitForSelector('#budget .seg b');
        const css = await evalPage(`(() => {
          const bar = document.querySelector('#budget .seg');
          const fill = getComputedStyle(bar.querySelector('b'));
          return { gap: getComputedStyle(bar).columnGap, radius: fill.borderRadius, shadow: fill.boxShadow };
        })()`);
        if (css.gap !== '3px' || css.radius !== '999px' || css.shadow === 'none') throw new Error('Budget theme styles missing: ' + JSON.stringify(css));
      }
      if (view === 'quota') {
        const unknown = await evalPage(`(() => {
          const style = getComputedStyle(document.querySelector('[data-summary=gemini] .seg .f-unk'));
          return style.backgroundImage.startsWith('repeating-linear-gradient(') && style.boxShadow === 'none';
        })()`);
        if (!unknown) throw new Error('Quota unknown fill is missing its hatching');
        if (!await evalPage('document.querySelector("[data-summary=codex] .seg .tick")?.offsetHeight > 0')) {
          throw new Error('Quota summary has no visible pace tick');
        }
      }
      if (view === 'tab-security' && !await evalPage('document.querySelectorAll("#pagetop [data-review-tile] .figs").length >= 2')) {
        throw new Error(view + ' did not draw the summary tiles from the pulled reviews feed');
      }
      // No page row offers an Overview, and the page's summary line is cyan and above the page.
      if (await evalPage('[...document.querySelectorAll("[data-subnav] [data-tab]")].some((b) => /overview/i.test(b.textContent + b.dataset.tab))')) {
        throw new Error(view + ' still offers an Overview');
      }
      if (view.startsWith('tab-') && !await evalPage(`(() => {
          const line = document.querySelector('#pagetop [data-page-summary]');
          return line && getComputedStyle(line).color === getComputedStyle(document.documentElement).getPropertyValue('--cyan').trim().replace(/^#(..)(..)(..)$/, (m, r, g, b) => 'rgb(' + [r, g, b].map((x) => parseInt(x, 16)).join(', ') + ')')
            && line.getBoundingClientRect().bottom <= document.getElementById('view').getBoundingClientRect().top;
        })()`)) {
        throw new Error(view + ' has no cyan summary line above the page');
      }
      if (view === 'accounts' && !await evalPage('document.querySelector("[data-card=accounts]").textContent.includes("Demoted")')) {
        throw new Error('Accounts did not display the demoted fixture');
      }
      if (view === 'request-tester') {
        await evalPage(`{
          const form = document.querySelector('[data-card=test-model]');
          const [key, account] = form.querySelectorAll('select');
          key.selectedIndex = 1;
          key.dispatchEvent(new Event('change'));
          account.value = [...account.options].find((o) => /copilot/i.test(o.text)).value;
          account.dispatchEvent(new Event('change'));
        }`);
        await waitForSelector('[data-card=test-model] option[value="copilot/gpt-4.1"]:enabled');
        await evalPage(`{
          const form = document.querySelector('[data-card=test-model]');
          const registered = form.querySelectorAll('select')[2];
          registered.value = 'copilot/gpt-4.1';
          registered.dispatchEvent(new Event('change'));
          if (form.querySelector('input').value !== registered.value) throw new Error('Model ID missing');
          form.querySelector('textarea').value = 'Reply with a short health check.';
          form.querySelector('button').click();
        }`);
        await waitForSelector('[data-card=test-result] pre');
      }
      // A card clips what spills past its edge, so the page never scrolls; measure each card's contents, except inside a scroll box.
      const spill = await evalPage(`[...document.querySelectorAll('.card')].flatMap((card) => {
          const edge = card.getBoundingClientRect().right + 0.5;
          const scrolls = (e) => { for (let a = e.parentElement; a && a !== card; a = a.parentElement) if (/auto|scroll/.test(getComputedStyle(a).overflowX)) return true; return false; };
          return [...card.querySelectorAll('*')].filter((e) => e.getClientRects().length && e.getBoundingClientRect().right > edge && !scrolls(e))
            .map((e) => (card.dataset.summary || card.dataset.card || 'card') + ' > ' + e.tagName + '.' + (e.className || ''));
        }).slice(0, 8).join(', ')`);
      if (spill) throw new Error(view + ' spills out of a card at ' + width + ': ' + spill);
      // The freshness strip of every tab with a configured feed is drawn, one dot and bar per feed.
      if (view.startsWith('tab-') && !await evalPage('[...document.querySelectorAll("#fresh [data-fresh]")].every((e) => e.querySelector(".dot") && e.querySelector(".age b"))')) {
        throw new Error(view + ' has no freshness strip');
      }
      if (await evalPage('document.documentElement.scrollWidth') > width) {
        const right = await evalPage(`[...document.querySelectorAll('main *')].filter((e) => e.getBoundingClientRect().right > ${width})
          .slice(0, 8).map((e) => e.tagName + ' ' + (e.className || e.dataset.card || '')).join(', ')`);
        throw new Error(view + ' overflows at ' + width + ': ' + right);
      }
      if (width !== 1280 && width !== 390) continue;
      const size = await tab('Page.getLayoutMetrics');
      const { data } = await tab('Page.captureScreenshot', {
        format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: Math.ceil(size.cssContentSize.height), scale: 1 },
      });
      const path = join(output, view + '-' + width + '.png');
      await writeFile(path, Buffer.from(data, 'base64'));
      console.log(path);
      if (light) {
        await evalPage('localStorage.removeItem("airgap-theme")');
        await tab('Page.reload');
        await waitForSelector('html[data-theme=dark]');
      }
    }
  }
  await send('Browser.close');
} finally {
  await browser?.close();
  await Promise.all(children.map(async (child) => {
    if (child.exitCode != null || child.signalCode != null || !child.pid) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  }));
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
