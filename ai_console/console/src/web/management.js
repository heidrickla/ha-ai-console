const READ_ONLY = 'Open AI Console through Home Assistant to make changes.';
let ingressAccess;
let ingressAccessRequest;
const ownerName = () => ingressAccess?.display_name || 'you';
const waitingLabel = () => 'Waiting on ' + ownerName();

const proxyRequest = (path, body) => requestJson('api/proxy/' + path, body);

function readIngressAccess() {
  ingressAccessRequest ??= proxyRequest('access').then((data) => { ingressAccess = data; })
    .catch(() => {
      ingressAccess = { writable: false, retry: true, reason: 'Could not check Home Assistant access.' };
    })
    .finally(() => {
      ingressAccessRequest = undefined;
      if (S.tab === 'quota' || ORACLE_TABS.includes(S.tab)) render();
    });
  return ingressAccessRequest;
}

const managementCard = (id, title, ...content) =>
  h('section', { class: 'card', 'data-card': id, 'data-order-key': id }, head(title), content);
const manageButton = (title, run, attrs = {}) => h('button', { type: 'button', onclick: run, ...attrs }, title);
const formField = (label, control, hint) => h('label', { class: 'manage-field' },
  h('span', null, label), control, hint);
const control = (type, attrs = {}) => h('input', { type, autocomplete: 'off', ...attrs });
const dropdown = (choices, value) => h('select', null,
  choices.map(([id, label]) => h('option', { value: id, selected: id === value }, label)));
const message = (text, style = 'warn') => h('div', { class: 'manage-message ' + style, role: 'status' }, text);
const writeControls = (...kids) => h('fieldset', { disabled: !ingressAccess?.writable }, kids);

function feedback(place, button, run) {
  return async () => {
    button.disabled = true;
    place.replaceChildren(message('Working…'));
    try { await run(); }
    catch (error) { place.replaceChildren(message(error.message, error.status === 412 ? 'warn' : 'error')); }
    finally { button.disabled = false; }
  };
}

function actionButton(title, place, run, cls = 'primary') {
  const button = h('button', { type: 'button', class: cls }, title);
  button.addEventListener('click', feedback(place, button, run));
  return button;
}

/* A destructive action asks in the page: Home Assistant's ingress iframe and embedded views never
   show a native dialog. The first click opens the question, only Confirm runs the action, and Cancel
   or ten seconds without an answer puts the button back. */
const CONFIRM_MS = 10000;
function confirmButton(title, place, question, verb, run, cls = 'ghost') {
  const box = h('span', { class: 'confirm' });
  let timer;
  const restore = () => {
    clearTimeout(timer);
    const focused = box.contains(document.activeElement);
    box.replaceChildren(open);
    if (focused) open.focus();
  };
  const ask = () => {
    place.replaceChildren();
    const yes = actionButton('Confirm ' + verb, place, async () => {
      clearTimeout(timer);
      try { await run(); } catch (error) { restore(); throw error; }
    }, 'danger');
    box.replaceChildren(h('div', { class: 'banner error', role: 'alert' }, h('span', null, question),
      h('div', { class: 'btns' }, yes, manageButton('Cancel', restore, { class: 'ghost' }))));
    yes.focus();
    timer = setTimeout(restore, CONFIRM_MS);
  };
  const open = manageButton(title, ask, { class: cls });
  box.append(open);
  return box;
}

const providerNames = {
  codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity', copilot: 'GitHub Copilot',
  devin: 'Devin', kimi: 'Kimi', 'kimi-ai': 'Kimi AI', xai: 'xAI', meta: 'Meta',
};
const providerLabel = (id) => own(providerNames, id) || id || 'Unknown provider';

async function accountsPage(box) {
  const data = await proxyRequest('accounts');
  const flow = h('div', { class: 'manage-stack' });
  const note = h('div', { 'aria-live': 'polite' });
  const provider = dropdown(data.providers.map((id) => [id, providerLabel(id)]), 'codex');
  const start = actionButton('Start sign-in', note, async () => {
    const login = await proxyRequest('oauth/start', { provider: provider.value });
    if (!login.state || !login.url) throw new Error('The proxy did not return a login session.');
    note.replaceChildren();
    provider.disabled = true;
    start.hidden = true;
    showLogin(login);
  });
  const signIn = managementCard('account-login', 'Add a subscription', writeControls(
    h('div', { class: 'manage-actions' }, formField('Provider', provider), start), flow, note),
    !data.claude_subscription ? message('Claude subscription sign-in is hidden while the add-on option is off. Anthropic’s consumer terms restrict subscription use through third-party tools.') : null);

  function showLogin(login) {
    const redirect = control('url', { placeholder: 'Paste the callback URL', spellcheck: false });
    let pending = true;
    function finish() {
      pending = false;
      flow.replaceChildren();
      provider.disabled = false;
      start.hidden = false;
    }
    async function poll() {
      if (!pending || !box.isConnected) return;
      try {
        const result = await proxyRequest('oauth/status', { state: login.state });
        if (!pending) return;
        if (result.status === 'ok') {
          finish();
          await accountsPage(box);
          const card = box.querySelector('[data-card=account-login]');
          card.append(message('Subscription connected.', 'ok'));
          return;
        }
        if (result.status === 'error') {
          finish();
          note.replaceChildren(message(result.error, 'error'));
          return;
        }
      } catch (error) { note.replaceChildren(message(error.message, 'error')); }
      if (pending && box.isConnected) setTimeout(poll, 2500);
    }
    flow.replaceChildren(h('div', { class: 'tile manage-stack' },
      h('a', { class: 'btn', href: login.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open provider sign-in'),
      login.flow === 'device'
        ? h('div', null, 'Enter this code on the provider’s page and approve the sign-in.', h('pre', null, login.user_code || 'Follow the provider’s instructions.'))
        : [h('p', { class: 'sub' }, 'After approving sign-in, copy the complete URL from the localhost callback tab, even if the browser reports a connection error.'),
          formField('Callback URL', redirect)],
      h('div', { class: 'manage-actions' },
        login.flow !== 'device' && actionButton('Complete sign-in', note, async () => {
          await proxyRequest('oauth/callback', { redirect_url: redirect.value.trim() });
          redirect.value = '';
          note.replaceChildren(message('Waiting for the provider to finish…'));
        }),
        actionButton('Cancel sign-in', note, async () => {
          await proxyRequest('oauth/cancel', { state: login.state });
          finish();
          note.replaceChildren();
        }, 'ghost'))));
    setTimeout(poll, 1200);
  }

  const rows = data.accounts.filter((row) => row.kind === 'subscription');
  const health = (row) => {
    const status = row.blocker || (row.status === 'active' && row.demoted ? 'Demoted' : row.status || 'Unknown');
    const tone = status.toLowerCase() === 'unknown' ? 'unk' : status === 'active' ? 'ok'
      : ['error', 'Unavailable', 'Login refused'].includes(status) ? 'bad' : 'warn';
    return { status, tone };
  };
  const accounts = rows.map((row) => ({ row, ...health(row) }));
  const active = rows.filter((row) => row.status === 'active' && !row.blocker).length;
  const list = managementCard('accounts', 'Connected subscriptions',
    rows.length ? [h('div', { class: 'sub' }, active + ' of ' + rows.length + ' active logins'),
      h('div', { class: 'seg', 'aria-hidden': 'true' }, accounts.map(({ tone }) => segment(100, tone))),
      accounts.map(({ row, status, tone }) => {
      const cooling = row.cooldowns || [];
      const localNote = h('div');
      return h('div', { class: 'manage-row' }, h('div', null, h('b', null, row.account),
        h('div', { class: 'sub' }, providerLabel(row.provider), row.plan ? ' · ' + row.plan : ''),
        row.inference_verified_at && h('div', { class: 'sub' }, 'Login last verified ', localStamp(tms(row.inference_verified_at))),
        cooling.map((c) => h('div', { class: 'sub' }, c.model_key || 'Account', c.retry_at ? ' · ' + resetText(c.retry_at) : ' · Cooldown')),
        !cooling.length && row.retry_at ? h('div', { class: 'sub' }, resetText(row.retry_at)) : null,
        localNote),
        h('div', { class: 'manage-actions' }, h('span', { class: 'badge ' + tone }, status),
          row.removable && writeControls(confirmButton('Remove', localNote, 'Remove this subscription credential?', 'remove', async () => {
            await proxyRequest('accounts/remove', { id: row.id });
            await accountsPage(box);
            load();
          }, 'ghost'))));
    })] : h('p', { class: 'sub' }, 'No subscription accounts have been added.'));
  box.replaceChildren(signIn, list);
}

async function keysPage(box) {
  const rows = h('div');
  const note = h('div', { 'aria-live': 'polite' });
  const harness = control('text', { placeholder: 'codex', maxlength: 64, spellcheck: false });
  const create = actionButton('Create key', note, async () => {
    const { key } = await proxyRequest('keys/create', { harness: harness.value });
    const value = control('text', { readonly: true, value: key, spellcheck: false });
    note.replaceChildren(h('div', { class: 'tile manage-stack' },
      formField('New client key', value, h('small', { class: 'sub' }, 'Copy this key now. The list shows its fingerprint after you leave this view.')),
      h('div', { class: 'manage-actions' },
        manageButton('Copy key', async () => {
          value.select();
          if (navigator.clipboard) await navigator.clipboard.writeText(value.value).catch(() => {});
        }), manageButton('Dismiss', () => note.replaceChildren(), { class: 'ghost' }))));
    await listKeys().catch(() => rows.replaceChildren(message("Could not reload keys. Reopen this view to retry.", "error")));
  });
  async function listKeys() {
    const data = await proxyRequest('keys');
    rows.replaceChildren(data.keys.length ? h('div', null, data.keys.map((key) => {
      const localNote = h('div');
      return h('div', { class: 'manage-row' }, h('div', null, h('code', null, key.id),
        h('div', { class: 'sub' }, key.harness || 'Unbound'), localNote),
        writeControls(confirmButton('Revoke', localNote, 'Revoke this key? Clients using it will lose access.', 'revoke', async () => {
          await proxyRequest('keys/revoke', { id: key.id });
          await listKeys();
        }, 'ghost')));
    })) : h('p', { class: 'sub' }, 'No client keys are configured.'));
  }
  box.replaceChildren(managementCard('create-key', 'Issue a client key',
    writeControls(h('div', { class: 'manage-actions' }, formField('Harness', harness), create), note)),
    managementCard('client-keys', 'Client access keys', rows));
  await listKeys();
}

const configLocks = [
  ['Client keys required', 'Every model request needs a client key.'],
  ['Claude client rule', 'Only keys bound to claude-code can reach Claude models.'],
  ['Management key and networks', 'The add-on owns the key and restricts management to its internal network.'],
  ['Plugins and control panel', 'Both are disabled in the add-on.'],
];

/* The proxy's configuration in two places by subject: Proxy settings (routing, logging, the raw
   document) and Providers, API keys (the API-key upstreams). Each card saves its own section. */
async function configPage(box, raw = false, priorNote = null, part = 'settings') {
  const settings = await proxyRequest('config' + (raw ? '?format=yaml' : ''));
  const note = h('div', { 'aria-live': 'polite' }, priorNote);
  const selector = h('div', { class: 'chips' },
    [false, true].map((yaml) => manageButton(yaml ? 'Raw YAML' : 'Structured',
      () => configPage(box, yaml).catch((e) => note.replaceChildren(message(e.message, 'error'))),
      { 'aria-pressed': yaml === raw })));
  const save = (place, title, changes) => actionButton(title, place, async () => {
    try { await proxyRequest('config/save', { version: settings.version, ...changes() }); }
    catch (error) {
      if (error.status !== 412 && error.status !== 409) throw error;
      await configPage(box, raw, message('Another writer saved first. The current configuration has been loaded.'), part);
      return;
    }
    await configPage(box, raw, message('Saved. The proxy reloads the configuration.', 'ok'), part);
  });
  const locks = configLocks.concat(!settings.claude_subscription
    ? [['Claude subscription exclusion', 'The Home Assistant option is off. Every Claude subscription model stays excluded.']] : []);
  const protectedCard = managementCard('protected-config', 'Add-on settings',
    locks.map(([label, reason]) => h('div', { class: 'manage-row' },
      h('div', null, h('b', null, label), h('div', { class: 'sub' }, reason)), h('span', { class: 'badge unk' }, 'Read-only'))));
  if (part === 'keys') {
    box.replaceChildren(managementCard('upstream-config', 'API-key upstreams', note,
      upstreamEditor(settings, save, settings.data['api-keys'] || {})));
    return;
  }
  const title = managementCard('proxy-config', 'Proxy configuration', selector,
    h('p', { class: 'sub', 'data-keys-elsewhere': '' }, 'Provider API keys are on ', h('a', { href: '#providers/api-keys' }, 'Providers, API keys'), '.'), note);
  box.replaceChildren(title);
  if (raw) {
    const editor = h('textarea', { class: 'manage-code', rows: 20, spellcheck: false, readonly: !ingressAccess?.writable });
    editor.value = settings.data;
    put(box, managementCard('config-yaml', 'YAML document',
      h('p', { class: 'sub' }, 'Keep stored secret markers to reuse their values. Add-on settings are locked by the proxy.'),
      formField('Configuration YAML', editor),
      writeControls(save(note, 'Save YAML', () => ({ yaml: editor.value })))), protectedCard);
    return;
  }

  const routing = { ...(settings.data.routing || {}) };
  const retry = { ...(routing.retry || {}) };
  const retryFields = [
    ['request-retry', 'Retry rounds', 3], ['max-retry-credentials', 'Credentials per round', 0],
    ['max-retry-interval', 'Maximum retry interval (s)', 30],
  ].map(([key, label, fallback]) => [key, control('number', { min: 0, value: retry[key] ?? fallback }), label]);
  const strategy = dropdown([['round-robin', 'Round robin'], ['weighted-round-robin', 'Weighted round robin'], ['fill-first', 'Fill first']], routing.strategy || 'round-robin');
  const toggles = [
    ['session-affinity', 'Session affinity'], ['account-affinity', 'Account affinity'],
    ['codex-websocket-for-http', 'Codex WebSocket'],
  ].map(([key, label]) => [key, label, control('checkbox', { checked: routing[key] === true })]);
  const routingNote = h('div');
  const logsNote = h('div');
  const flags = settings.data.observability?.logs || {};
  put(box, managementCard('routing-config', 'Routing and retries', writeControls(
    h('div', { class: 'manage-fields' }, formField('Strategy', strategy), retryFields.map(([, input, label]) => formField(label, input))),
    h('div', { class: 'manage-actions toggles' }, toggles.map(([, label, input]) => formField(label, input))),
    save(routingNote, 'Save routing', () => ({
      section: 'routing', value: { ...routing, strategy: strategy.value,
        ...Object.fromEntries(toggles.map(([key, , input]) => [key, input.checked])),
        retry: { ...retry, ...Object.fromEntries(retryFields.map(([key, input]) => [key, Number(input.value)])) } },
    })))), routingNote);
  put(box, managementCard('log-config', 'Logging', logsNote, writeControls(
    ['debug', 'logging-to-file'].map((key) => {
      const input = control('checkbox', { checked: flags[key] === true });
      return h('div', { class: 'manage-actions toggles' }, formField(key === 'debug' ? 'Debug logging' : 'File logging', input),
        save(logsNote, 'Save', () => ({ section: 'observability/logs/' + key, value: input.checked })));
    }))), protectedCard);
}

function upstreamEditor(settings, save, groups) {
  const providers = settings.upstreams.map((id) => [id, id === 'openai-compatibility' ? 'OpenAI-compatible' : providerLabel(id[0].toUpperCase() + id.slice(1))]);
  const select = dropdown(providers, providers[0][0]);
  const list = h('div', { class: 'manage-stack' });
  const note = h('div', { 'aria-live': 'polite' });
  const root = h('div', { class: 'manage-stack' }, formField('Provider family', select), list);
  function draw() {
    const id = select.value;
    const entries = groups[id] || (groups[id] = []);
    const cards = entries.map((entry, index) => {
      const fields = [['name', 'Name'], ['base-url', 'Base URL'], ['prefix', 'Model prefix']]
        .map(([key, title]) => {
          const input = control('text', { value: entry[key] || '', spellcheck: false });
          input.addEventListener('input', () => { entry[key] = input.value; });
          return formField(title, input);
        });
      const remove = (from, i) => { from.splice(i, 1); draw(); };
      const keys = entry.keys || (entry.keys = []);
      const modelRows = entry.models || (entry.models = []);
      return h('div', { class: 'tile manage-stack' }, h('div', { class: 'manage-actions' },
        h('b', null, entry.name || 'New upstream'), manageButton('Remove upstream', () => remove(entries, index), { class: 'ghost' })),
        h('div', { class: 'manage-fields' }, fields),
        h('div', { class: 'manage-sublist' }, keys.map((key, i) => {
          const length = /^__CONSOLE_SECRET_\d+_SET_(\d+)__$/.exec(key['api-key']);
          const value = control('password', { placeholder: length ? 'Set · ' + length[1] + ' bytes' : key['api-key'] ? 'New value entered' : 'Enter API key', autocomplete: 'new-password' });
          const prior = key['api-key'] || '';
          value.addEventListener('input', () => { key['api-key'] = value.value || prior; });
          return h('div', { class: 'manage-actions' }, formField('API key ' + (i + 1), value),
            manageButton('Remove key', () => remove(keys, i), { class: 'ghost' }));
        }), manageButton('Add API key', () => { keys.push({ 'api-key': '' }); draw(); }, { class: 'ghost' })),
        h('div', { class: 'manage-sublist' }, modelRows.map((model, i) => {
          const name = control('text', { value: model.name || '' });
          const alias = control('text', { value: model.alias || '' });
          name.addEventListener('input', () => { model.name = name.value; });
          alias.addEventListener('input', () => { model.alias = alias.value; });
          return h('div', { class: 'manage-actions' }, formField('Upstream model', name), formField('Alias', alias),
            manageButton('Remove model', () => remove(modelRows, i), { class: 'ghost' }));
        }), manageButton('Add model', () => { modelRows.push({ name: '', alias: '' }); draw(); }, { class: 'ghost' })));
    });
    list.replaceChildren();
    put(list, !entries.length ? h('p', { class: 'sub' }, 'No upstreams configured for this family.') : null,
      writeControls(cards, h('div', { class: 'manage-actions' },
        manageButton('Add upstream', () => { entries.push({ name: '', keys: [] }); draw(); }, { class: 'ghost' }),
        save(note, 'Save upstreams', () => ({ section: 'api-keys/' + id, value: entries })))), note);
  }
  select.addEventListener('change', draw);
  draw();
  return root;
}

async function logsPage(box) {
  const level = dropdown([['', 'All levels'], ['debug', 'Debug'], ['info', 'Info'], ['warn', 'Warning'], ['error', 'Error'], ['fatal', 'Fatal']], '');
  const tail = dropdown([['30', '30 lines'], ['80', '80 lines'], ['200', '200 lines'], ['500', '500 lines']], '80');
  const lines = h('div', { 'aria-live': 'polite' });
  const files = h('div');
  const detail = h('div');
  let latest = 0;
  async function refresh() {
    const request = ++latest;
    detail.replaceChildren();
    lines.replaceChildren(message('Reading logs…'));
    try {
      const data = await proxyRequest('logs?level=' + level.value + '&tail=' + tail.value);
      if (request !== latest) return;
      lines.replaceChildren(data.warning ? message(data.warning) :
        data.lines.length ? h('pre', null, data.lines.join('\n')) : h('p', { class: 'sub' }, 'No log entries match.'));
      files.replaceChildren(data.files.length ? h('div', null, data.files.map((file) =>
        h('div', { class: 'manage-row' }, h('div', null, h('b', null, file.label),
          h('div', { class: 'sub' }, localStamp(file.modified * 1000), ' · ', file.bytes, ' B')),
          file.name && actionButton('View tail', detail, async () => {
            const log = await proxyRequest('logs/error?name=' + encodeURIComponent(file.name) + '&tail=' + tail.value);
            detail.replaceChildren(h('pre', null, log.lines.join('\n') || 'This file is empty.'));
          }, 'ghost')))) : h('p', { class: 'sub' }, 'No error logs.'));
    } catch (e) { if (request === latest) lines.replaceChildren(message(e.message, 'error')); }
  }
  box.replaceChildren(managementCard('proxy-logs', 'Proxy log', h('div', { class: 'manage-actions' },
    formField('Level', level), formField('Tail', tail), manageButton('Reload', refresh)), lines),
    managementCard('proxy-errors', 'Request error logs', files, detail));
  level.addEventListener('change', refresh);
  tail.addEventListener('change', refresh);
  await refresh();
}

async function testerPage(box) {
  const [keys, accounts] = await Promise.all([proxyRequest('keys'), proxyRequest('accounts')]);
  const note = h('div', { 'aria-live': 'polite' });
  const key = dropdown([['', 'Choose a key'], ...keys.keys.map((k) => [k.id, k.id + ' · ' + (k.harness || 'Unbound')])], '');
  const model = control('text', { placeholder: 'Model or alias', spellcheck: false });
  const prompt = h('textarea', { rows: 4, placeholder: 'Enter a test prompt' });
  const accountsByName = accounts.accounts.map((a) => [a.id, providerLabel(a.provider) + ' · ' + a.account]);
  const catalogAccount = dropdown([['', 'Choose an account'], ...accountsByName], '');
  const registered = dropdown([['', 'Choose a registered model']], '');
  registered.disabled = true;
  const catalogStatus = h('div', { class: 'sub', role: 'status' });
  let catalog = null;
  let catalogRequest = 0;
  let chosenModel = '';
  function showCatalog() {
    const models = catalog?.models || [];
    const harness = keys.keys.find((k) => k.id === key.value)?.harness?.toLowerCase();
    const options = models.map((item) => {
      const blocker = item.blocker || (item.claude_only && harness !== 'claude-code' ? 'Claude Code key required' : '');
      return h('option', { value: item.id, disabled: !!blocker, 'data-model-blocker': blocker || null },
        item.id, blocker ? ' · ' + blocker : item.text_chat ? ' · Text chat only' : '');
    });
    registered.replaceChildren(h('option', { value: '' }, 'Choose a registered model'), ...options);
    registered.disabled = !models.length;
    if (options.some((option) => option.value === chosenModel && !option.disabled && model.value === chosenModel)) {
      registered.value = chosenModel;
    } else if (chosenModel && model.value === chosenModel) {
      model.value = '';
      chosenModel = '';
    }
  }
  catalogAccount.addEventListener('change', async () => {
    const account = catalogAccount.value;
    const request = ++catalogRequest;
    catalog = null;
    showCatalog();
    catalogStatus.textContent = account ? 'Reading registered models…' : '';
    if (!account) return;
    try {
      const data = await proxyRequest('models?account=' + encodeURIComponent(account));
      if (request !== catalogRequest || !box.isConnected) return;
      catalog = data;
      showCatalog();
      const evidence = data.inference_verified_at ? 'Login last verified ' + localStamp(tms(data.inference_verified_at)) + '.' : '';
      const billing = data.billing === 'free' ? 'Free login.' : data.billing === 'paid' ? 'Paid login.' : 'Billing unknown.';
      const registration = data.models.length ? 'Registry read. The proxy checks eligibility when you send.' : 'No models listed for this account.';
      catalogStatus.textContent = [data.blocker || registration, billing, data.demoted ? 'Pace demoted.' : '',
        evidence, data.truncated ? 'More models may be available. You can type an exact ID.' : ''].filter(Boolean).join(' ');
    } catch {
      if (request === catalogRequest && box.isConnected) catalogStatus.textContent = 'Could not read registered models. You can type a model ID.';
    }
  });
  key.addEventListener('change', showCatalog);
  registered.addEventListener('change', () => {
    const selected = registered.selectedOptions[0];
    if (selected && !selected.disabled && selected.value) model.value = chosenModel = selected.value;
  });
  model.addEventListener('input', () => { chosenModel = ''; registered.value = ''; });
  async function test(mode, data) {
    const r = await proxyRequest('test/' + mode, data);
    note.replaceChildren(h('div', { class: 'manage-actions' }, h('span', {
      class: 'badge ' + (r.status < 300 ? 'ok' : r.status >= 400 ? 'bad' : 'warn'),
    }, 'HTTP ' + r.status), h('span', { class: 'sub' }, r.latency_ms + ' ms'), r.model && h('b', null, r.model)),
    h('pre', null, r.preview || 'No response body.'));
  }
  const credential = dropdown([['', 'Choose a credential'], ...accountsByName], '');
  const method = dropdown([['GET', 'GET'], ['POST', 'POST']], 'GET');
  const auth = dropdown([['bearer', 'Bearer'], ['api-key', 'x-api-key'], ['none', 'None']], 'bearer');
  const url = control('url', { placeholder: 'Provider endpoint URL', spellcheck: false });
  const data = h('textarea', { rows: 3, placeholder: '{}', spellcheck: false });
  const sendModel = actionButton('Send model request', note, () => test('model', {
    key: key.value, model: model.value, prompt: prompt.value,
  }));
  const modelCard = managementCard('test-model', 'Model request', h('div', { class: 'manage-stack' },
    writeControls(formField('Client key and harness', key)),
    formField('Browse models by account', catalogAccount), formField('Registered model', registered,
      h('small', { class: 'sub' }, 'Selecting a model fills its ID. The proxy chooses the login when you send.')),
    catalogStatus,
    writeControls(h('div', { class: 'manage-stack' }, formField('Model or alias', model), formField('Prompt', prompt),
      sendModel))));
  const upstreamCard = managementCard('test-upstream', 'Upstream request', writeControls(h('div', { class: 'manage-stack' },
    formField('Proxy credential', credential), formField('URL', url),
    h('div', { class: 'manage-fields' }, formField('Method', method), formField('Credential header', auth)),
    formField('Request body', data), actionButton('Send upstream request', note, () => test('upstream', {
      credential: credential.value, method: method.value, auth: auth.value, url: url.value, data: data.value,
    })))));
  modelCard.classList.add('s6');
  upstreamCard.classList.add('s6');
  box.replaceChildren(h('div', { class: 'grid' }, modelCard, upstreamCard), managementCard('test-result', 'Response', note));
}

const managementPages = { accounts: accountsPage, 'client-keys': keysPage, config: (box) => configPage(box), 'api-keys': (box) => configPage(box, false, null, 'keys'),
  logs: logsPage, 'request-tester': testerPage };

async function openManagement(view, tab) {
  view.dataset.current = tab;
  const banner = h('div');
  const body = h('div', { class: 'grid manage-grid' }, message('Loading…'));
  view.replaceChildren(banner, body);
  if (!ingressAccess) await readIngressAccess();
  if (!body.isConnected) return;
  if (tab !== 'logs' && !ingressAccess.writable) banner.replaceChildren(message(ingressAccess.reason || READ_ONLY));
  try { await managementPages[tab](body); }
  catch (e) { body.replaceChildren(message(e.message, 'error')); }
}
