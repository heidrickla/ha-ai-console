/* ---------- Reviews: forge-review, read and changed through the console's own server ---------- */
const reviewRequest = (path, body, method) => requestJson('api/reviews/' + path, body, method);
const SEVERITY_TONE = { critical: 'bad', major: 'bad', minor: 'warn', info: 'unk' };
const OUTCOME_TONE = { passed: 'ok', blocked: 'bad', waived: 'violet', skipped: 'unk', incomplete: 'bad' };
const EFFECTS = [['suppress', 'Suppress'], ['lower', 'Lower one step'], ['raise', 'Raise one step'], ['note', 'Reviewer note only']];
const SCOPES = [['path', 'Path glob'], ['repo', 'Repo'], ['language', 'Language'], ['global', 'Global']];
const MATCHES = [['rule', 'Tool rule'], ['fingerprint', 'One finding'], ['none', 'Reviewers only']];
const TOOLS = ['semgrep', 'gitleaks', 'shellcheck', 'hadolint', 'actionlint', 'yamllint', 'ruff', 'biome', 'eslint', 'forge-review'];
const short = (sha) => String(sha || '').slice(0, 7);
const clock = (iso) => { const d = new Date(tms(iso)); return isNum(d.getTime()) ? p2(d.getHours()) + ':' + p2(d.getMinutes()) : '–'; };
const cell = (label, ...kids) => h('td', { 'data-l': label }, kids);
const reviewCard = (id, title, span, ...content) => { const card = managementCard(id, title, ...content); card.classList.add(span); return card; };

/* Off, no token or stopped: what the Reviews pages say instead of a page. A missing token, why calls
   stopped, and a failed read are said once, in the header notice. Returns [stop, block]. */
function reviewGate() {
  const r = S.reviews || {};
  if (!r.configured) return [true, h('div', { class: 'empty block', 'data-reviews': 'off' }, h('b', null, 'The Reviews pages are off. '), 'Set review_url and review_token in the add-on options to read forge-review.')];
  if (!r.key_set) return [true, h('div', { class: 'empty block', 'data-reviews': 'notoken' }, h('b', null, 'forge-review is not called. '), 'The notice above says why.')];
  if (r.stopped) return [true, h('div', { class: 'empty block', 'data-reviews': 'stopped' }, h('b', null, 'forge-review is not called until the add-on restarts. '), 'The notice above says why.')];
  return [false, null];
}

/* The four tiles from the reviews feed: blocking, minor recorded, learnings to approve, security watch. */
function reviewTiles() {
  const d = feedData('reviews');
  if (!d) return noData('reviews', 'The summary needs a forge-review reading.');
  const t = d.totals || {};
  const fig = (n, label) => h('div', null, h('b', null, isNum(n) ? fmtN(n) : '–'), h('span', null, label));
  const later = () => h('p', null, 'Not available yet');
  const tile = (key, tone, title, ...body) => h('div', { class: 'tile ' + tone, 'data-review-tile': key }, h('h3', null, title), body);
  const learn = d.learnings, watch = d.advisories;
  return h('div', { class: 'tiles' },
    tile('blocking', t.blocking ? 'bad' : 'ok', ['Blocking', h('span', { class: 'badge bad' }, 'major')],
      h('div', { class: 'figs' }, fig(t.blocking, 'open'), fig(t.blocking_repos, 'repos'))),
    tile('minor', 'warn', 'Minor, recorded', h('div', { class: 'figs' }, fig(t.minor, 'open'), fig(t.minor_repos, 'repos'))),
    tile('learnings', 'violet', 'Learnings', learn ? h('div', { class: 'figs' }, fig(learn.candidates, 'to approve'), fig(learn.active, 'active')) : later()),
    tile('security', watch && watch.major ? 'bad' : '', 'Security watch',
      watch ? h('div', { class: 'figs' }, fig(watch.major, 'major open'), fig(watch.open, 'open')) : later()));
}

/* A page forge-review cannot serve yet says so instead of an error. */
function reviewFailure(e, what) {
  if (e && e.unavailable) return h('div', { class: 'empty block', 'data-review-unavailable': what }, h('b', null, 'Not available yet. '), 'forge-review does not offer ' + what + ' yet.');
  return message(String((e && e.message) || e), 'error');
}

/* A write's button: a note beside it says what happened, and the page reloads after it. */
const reviewAction = (title, note, run, cls = 'ghost') => actionButton(title, note, run, cls);

/* A checkbox or select that writes when it changes; the note says what failed. */
async function applyChange(note, run) {
  note.replaceChildren(message('Working…'));
  try { await run(); note.replaceChildren(); } catch (e) { note.replaceChildren(message(e.message, 'error')); }
}

/* A button that opens a one-line reason and sends it. */
function reasonButton(title, note, label, send, required = true) {
  const box = h('div', { class: 'manage-actions' });
  const open = manageButton(title, () => {
    const reason = control('text', { placeholder: label, maxlength: 2000, spellcheck: true });
    box.replaceChildren(formField(label, reason),
      actionButton('Send', note, async () => {
        if (required && !reason.value.trim()) throw new Error('Give a reason first.');
        await send(reason.value.trim());
      }),
      manageButton('Cancel', () => box.replaceChildren(), { class: 'ghost' }));
  }, { class: 'ghost' });
  return [open, box];
}

/* ---------- Pushes ---------- */
const reviewState = { push: null, repo: '', outcome: '', view: 'findings' };

function outcomePills(p) {
  const outcome = p.outcome || 'pending';
  return [h('span', { class: 'pill ' + (OUTCOME_TONE[outcome] || 'unk'), 'data-outcome': outcome }, outcome),
    p.triage === 'untriaged' ? h('span', { class: 'pill warn', 'data-outcome': 'untriaged' }, 'untriaged') : null];
}

function countsText(p) {
  const c = p.counts || {};
  const parts = [['critical', c.critical], ['major', c.major], ['minor', c.minor]].filter(([, n]) => n > 0).map(([k, n]) => n + ' ' + k);
  if (parts.length) return parts.join(' · ');
  return p.outcome === 'incomplete' || p.outcome === 'skipped' ? p.reason || p.outcome : '0';
}

async function pushesPage(box) {
  const list = h('div');
  const detail = h('div');
  const repos = feedData('reviews')?.repos || [];
  const repo = dropdown([['', 'All repos'], ...repos.map((r) => [r, r])], reviewState.repo);
  const outcome = dropdown([['', 'Any outcome'], ...['blocked', 'passed', 'waived', 'incomplete', 'skipped', 'pending'].map((o) => [o, o[0].toUpperCase() + o.slice(1)])], reviewState.outcome);
  async function showList() {
    reviewState.repo = repo.value;
    reviewState.outcome = outcome.value;
    const query = 'limit=50' + (repo.value ? '&repo=' + encodeURIComponent(repo.value) : '') + (outcome.value ? '&outcome=' + outcome.value : '');
    const rows = await reviewRequest('pushes?' + query);
    if (!rows.some((p) => p.id === reviewState.push)) reviewState.push = rows[0]?.id ?? null;
    list.replaceChildren(rows.length ? h('div', { class: 'tw' }, h('table', { class: 'stack-sm' },
      h('tr', null, h('th', null, 'Push'), h('th', null, 'Repo'), h('th', null, 'Gate'), h('th', { class: 'n' }, 'Findings')),
      rows.map((p) => h('tr', { 'data-push': p.id, class: p.id === reviewState.push ? 'on' : null },
        cell('Push', h('button', { type: 'button', class: 'linkish m', 'aria-pressed': p.id === reviewState.push, onclick: () => { reviewState.push = p.id; reviewState.view = 'findings'; showList().catch(fail); } }, short(p.head)),
          h('div', { class: 'review-src' }, (p.source || '') + ' · ' + clock(p.created_at))),
        cell('Repo', p.repo),
        cell('Gate', h('span', { class: 'review-pills' }, outcomePills(p))),
        h('td', { class: 'n m', 'data-l': 'Findings' }, countsText(p))))))
      : h('p', { class: 'sub' }, 'No pushes match.'));
    if (reviewState.push != null) await pushDetail(detail, reviewState.push, showList);
    else detail.replaceChildren();
  }
  const fail = (e) => list.replaceChildren(reviewFailure(e, 'pushes'));
  repo.addEventListener('change', () => showList().catch(fail));
  outcome.addEventListener('change', () => showList().catch(fail));
  box.replaceChildren(
    reviewCard('review-pushes', 'Pushes', 's5', h('div', { class: 'manage-actions' }, formField('Repo', repo), formField('Outcome', outcome)), list),
    span('s7', detail));
  await showList();
}

function findingRow(f, push, waivable, reload) {
  const note = h('div', { 'aria-live': 'polite' });
  const after = async () => { await reload(); load(); };
  const [dismiss, dismissBox] = reasonButton('Dismiss…', note, 'Reason', async (reason) => {
    await reviewRequest('findings/' + f.id + '/dismiss', { reason });
    await after();
  });
  const [waive, waiveBox] = reasonButton('Waive for this push…', note, 'Waiver text', async (text) => {
    await reviewRequest('waivers', { push: push.id, fingerprint: f.fingerprint, text });
    await after();
  });
  const open = f.state === 'open';
  const actions = open
    ? [reviewAction('Mark fixed', note, async () => { await reviewRequest('findings/' + f.id + '/fixed', {}); await after(); }, 'ok'), dismiss, waivable ? waive : null]
    : [reviewAction('Restore', note, async () => { await reviewRequest('findings/' + f.id + '/restore', {}); await after(); })];
  // A context finding lies elsewhere in a changed file: shown, never blocking.
  const context = f.scope === 'context';
  const rated = f.tool_severity && f.tool_severity !== f.severity ? ' · ' + f.tool + ' rated it ' + f.tool_severity : '';
  return h('div', { class: 'review-find', 'data-finding': f.id, 'data-state': f.state, 'data-scope': f.scope },
    h('h4', null, h('span', { class: 'badge review-sev ' + (f.state === 'dropped' || context ? 'unk' : SEVERITY_TONE[f.severity] || 'unk') }, f.state === 'dropped' ? 'dropped' : f.severity),
      f.message, h('span', { class: 'review-src' }, f.tool + ' · ' + f.rule_id),
      context ? h('span', { class: 'badge unk', 'data-context': '' }, 'context · not blocking') : null,
      open || f.state === 'dropped' ? null : h('span', { class: 'badge unk' }, f.state)),
    h('div', { class: 'review-src' }, f.path + (f.line ? ':' + f.line : '') + rated + (f.learning ? ' · learning ' + f.learning : '')),
    f.snippet ? h('pre', null, f.snippet) : null,
    f.triage ? h('div', { class: 'review-tri' }, 'Bonsai (' + f.triage.verdict + '): ' + f.triage.note) : null,
    f.note ? h('div', { class: 'review-tri' }, 'Learning note: ' + f.note) : null,
    f.state_reason ? h('div', { class: 'review-tri' }, 'Reason: ' + f.state_reason) : null,
    writeControls(h('div', { class: 'btns' }, actions), dismissBox, waiveBox), note);
}

/* ---------- Blast radius: each changed symbol's callers and the docs that name it ---------- */
const CHANGE_TONE = { removed: 'bad', moved: 'bad', signature: 'warn', body: 'unk', added: 'ok' };
const NOT_READ = [['too_large', 'too large'], ['not_text', 'not text'], ['over_budget', 'past the byte budget'], ['path_not_utf8', 'path not UTF-8']];
/* The symbols shown before the rest fold away: the pack's header names this many at most. */
const SYMBOLS_SHOWN = 15;
const attemptsText = (n) => isNum(n) ? n + (n === 1 ? ' attempt' : ' attempts') : 'attempts unknown';
const blastChip = (b) => 'Blast radius' + (b && !(b instanceof Error) && b.state ? ' · ' + b.state : '');

function symbolRows(rows) {
  return h('div', { class: 'tw' }, h('table', { class: 'stack-sm' },
    h('tr', null, h('th', null, 'Symbol'), h('th', null, 'Change'), h('th', null, 'Location')),
    rows.map((s) => h('tr', { 'data-symbol': s.name },
      cell('Symbol', h('span', { class: 'm' }, s.name), h('div', { class: 'review-src' }, s.kind)),
      cell('Change', h('span', { class: 'badge ' + (CHANGE_TONE[s.change] || 'unk') }, s.change)),
      cell('Location', h('span', { class: 'review-src' }, s.path + ':' + s.line))))));
}

function blastView(id, b) {
  if (b instanceof Error) return reviewFailure(b, 'the blast radius');
  const when = b.at ? ' · ' + localStamp(tms(b.at)) : '';
  if (b.state === 'pending') return h('div', { 'data-blast': 'pending' },
    h('p', { class: 'sub' }, 'The blast-radius pack is pending: not built yet.'),
    b.error ? h('div', { class: 'banner', 'data-blast-retry': '' }, 'The last build failed for a reason that may clear (' + attemptsText(b.attempts) + when + '): ' + b.error + '. It will be built again.') : null);
  if (b.state === 'failed') return h('div', { class: 'banner error', 'data-blast': 'failed' },
    '✕ The pack failed to build: ' + (b.error || 'no reason given'), h('div', { class: 'sub' }, attemptsText(b.attempts) + when));
  if (b.state !== 'ready' || !b.pack) return message('forge-review gave a blast state this page does not know: ' + b.state, 'error');
  const p = b.pack;
  const symbols = p.symbols || [], entries = p.entries || [];
  const nr = p.not_read || {};
  const unread = NOT_READ.reduce((n, [k]) => n + (nr[k] || 0), 0);
  const named = nr.files || [];
  const prompt = h('div', { 'aria-live': 'polite' });
  const pct = p.budget > 0 ? 100 * p.tokens / p.budget : null;
  return h('div', { 'data-blast': 'ready' },
    h('div', { class: 'sub' }, short(p.base) + '..' + short(p.head) + ' · ' + symbols.length + ' changed symbols · ' + entries.length + ' entries' + when),
    h('div', { 'data-blast-tokens': '' },
      h('div', { class: 'bar-head' }, h('span', null, 'Tokens used'), h('b', null, fmtN(p.tokens) + ' of ' + fmtN(p.budget))),
      meterBar(pct, 'ok', 'Tokens used of the budget')),
    h('p', { class: 'sub', 'data-blast-left': '' }, (p.left_out ? fmtN(p.left_out) + ' candidates the budget left out' : 'Nothing the budget left out')
      + ' · ' + (unread ? 'not read: ' + unread + ' files (' + NOT_READ.filter(([k]) => nr[k]).map(([k, label]) => nr[k] + ' ' + label).join(', ') + ')' : 'every file read')),
    unread ? h('details', { 'data-blast-unread': '' }, h('summary', null, named.length < unread ? 'The first ' + named.length + ' files not read' : 'Files not read'),
      named.map((f) => h('div', { class: 'review-src' }, f.path + ' · ' + (NOT_READ.find(([k]) => k === f.why)?.[1] || f.why)))) : null,
    h('h3', null, 'Changed symbols'),
    symbols.length ? [symbolRows(symbols.slice(0, SYMBOLS_SHOWN)),
      symbols.length > SYMBOLS_SHOWN ? h('details', { 'data-blast-more': '' }, h('summary', null, (symbols.length - SYMBOLS_SHOWN) + ' more symbols'), symbolRows(symbols.slice(SYMBOLS_SHOWN))) : null]
      : h('p', { class: 'sub' }, 'No changed definitions in Rust, Python or TS/JS.'),
    h('h3', null, 'Entries'),
    entries.length ? h('div', { class: 'tw' }, h('table', { class: 'stack-sm' },
      h('tr', null, h('th', null, 'Entry'), h('th', null, 'Kind'), h('th', null, 'Why'), h('th', { class: 'n' }, 'Tokens')),
      entries.map((e) => h('tr', { 'data-entry': e.path + ':' + e.start + '-' + e.end },
        cell('Entry', h('span', { class: 'm' }, e.path + ':' + e.start + '-' + e.end)),
        cell('Kind', h('span', { class: 'badge ' + (e.kind === 'contract' ? 'violet' : 'unk') }, e.kind)),
        cell('Why', e.why),
        h('td', { class: 'n m', 'data-l': 'Tokens' }, fmtN(e.tokens)))))) : h('p', { class: 'sub' }, 'No callers or contract docs in the pack.'),
    h('div', { class: 'btns' }, manageButton('Prompt (Markdown)', async () => {
      prompt.replaceChildren(message('Reading…'));
      try { prompt.replaceChildren(h('pre', { 'data-blast-prompt': '' }, await readReply('api/reviews/pushes/' + id + '/blast/prompt', { text: true }))); }
      catch (e) { prompt.replaceChildren(reviewFailure(e, 'the blast prompt')); }
    }, { class: 'ghost' })), prompt);
}

async function pushDetail(box, id, reload) {
  const [d, blast] = await Promise.all([reviewRequest('pushes/' + id), reviewRequest('pushes/' + id + '/blast').catch((e) => e)]);
  const p = d.push;
  const blocking = new Set((d.blocking || []).map((f) => f.id));
  const kept = d.findings.filter((f) => f.state !== 'dropped');
  const dropped = d.findings.filter((f) => f.state === 'dropped');
  const failed = (d.tools || []).filter((t) => t.error);
  const context = kept.filter((f) => f.scope === 'context').length;
  const waivers = (d.waivers || []).map((w) => h('div', { class: 'review-tri', 'data-waiver': w.id }, 'Waived ' + w.fingerprint.slice(0, 8) + ' by ' + w.client + ': ' + w.text));
  const raw = h('div', { 'aria-live': 'polite' });
  const chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Push detail' },
    [['findings', 'Findings ' + kept.length], ['blast', blastChip(blast)], ['raw', 'Raw output']].map(([key, label]) => manageButton(label, () => { reviewState.view = key; pushDetail(box, id, reload).catch((e) => box.replaceChildren(reviewFailure(e, 'this push'))); }, { 'aria-pressed': reviewState.view === key, class: null })));
  const findings = () => [
    p.outcome === 'incomplete' ? h('div', { class: 'banner error', 'data-incomplete': '' }, '✕ Incomplete: ' + (p.reason || 'a tool did not complete'),
      failed.length ? h('div', { class: 'sub' }, failed.map((t) => t.tool + ': ' + t.error).join('; ')) : null) : null,
    p.outcome === 'waived' && p.reason ? h('div', { class: 'banner', 'data-waived': '' }, p.reason) : null,
    waivers,
    context ? h('p', { class: 'sub' }, context + ' in the changed files but off the changed lines: shown as context, never blocking.') : null,
    kept.length ? kept.map((f) => findingRow(f, p, blocking.has(f.id), reload)) : h('p', { class: 'sub' }, 'No findings.'),
    dropped.length ? h('details', null, h('summary', null, dropped.length + ' dropped as noise by triage (raw kept)'),
      dropped.map((f) => findingRow(f, p, false, reload))) : null,
  ];
  const rawView = () => [h('div', { class: 'chips' }, (d.tools || []).map((t) =>
    manageButton(t.tool, async () => {
      raw.replaceChildren(message('Reading…'));
      try {
        const text = await readReply('api/reviews/pushes/' + id + '/raw/' + encodeURIComponent(t.tool), { text: true });
        raw.replaceChildren(h('pre', { 'data-raw': t.tool }, text || 'Empty output.'));
      } catch (e) { raw.replaceChildren(reviewFailure(e, 'this output')); }
    }, { class: t.error ? 'bad' : null, title: t.disabled ? 'Switched off: not run' : null, disabled: t.disabled || null }))), raw];
  box.replaceChildren(reviewCard('review-push', [short(p.head) + ' · ' + p.repo], 's12',
    h('div', { class: 'sub' }, [p.subject, p.files + ' files', 'gate ' + (d.threshold || 'major')].filter(Boolean).join(' · ')),
    h('div', { class: 'review-pills' }, outcomePills(p)), chips,
    reviewState.view === 'raw' ? rawView() : reviewState.view === 'blast' ? blastView(id, blast) : findings()));
}

/* ---------- Learnings ---------- */
/* A learning's scope {kind, value}, match {kind, tool, rule_id | fingerprint}, effect and text, as forge-review takes them. */
function learningFields(l = {}) {
  const scope = l.scope || { kind: 'path', value: '' };
  const match = l.match || { kind: 'rule' };
  const f = {
    kind: dropdown(SCOPES, scope.kind),
    value: control('text', { value: scope.value || '', spellcheck: false, placeholder: 'repo/path glob, repo, or language' }),
    match: dropdown(MATCHES, match.kind),
    tool: dropdown(TOOLS.map((t) => [t, t]), match.tool || 'semgrep'),
    rule: control('text', { value: match.rule_id || '', spellcheck: false }),
    fingerprint: control('text', { value: match.fingerprint || '', spellcheck: false, maxlength: 32 }),
    effect: dropdown(EFFECTS, l.effect || 'suppress'),
    description: control('text', { value: l.description || '', maxlength: 200 }),
    text: h('textarea', { rows: 2 }),
  };
  f.text.value = l.text || '';
  const wrap = { value: formField('Scope value', f.value), tool: formField('Tool', f.tool), rule: formField('Rule id', f.rule), fingerprint: formField('Fingerprint', f.fingerprint) };
  const show = () => {
    wrap.value.hidden = f.kind.value === 'global';
    wrap.tool.hidden = wrap.rule.hidden = f.match.value !== 'rule';
    wrap.fingerprint.hidden = f.match.value !== 'fingerprint';
  };
  f.kind.addEventListener('change', show);
  f.match.addEventListener('change', show);
  show();
  const values = () => ({
    scope: { kind: f.kind.value, value: f.kind.value === 'global' ? '' : f.value.value.trim() },
    match: f.match.value === 'rule' ? { kind: 'rule', tool: f.tool.value, rule_id: f.rule.value.trim() }
      : f.match.value === 'fingerprint' ? { kind: 'fingerprint', fingerprint: f.fingerprint.value.trim() } : { kind: 'none' },
    effect: f.effect.value,
    text: f.text.value,
    description: f.description.value.trim(),
  });
  const view = [formField('Description', f.description), h('div', { class: 'manage-fields' }, formField('Scope', f.kind), wrap.value, formField('Match', f.match), wrap.tool, wrap.rule, wrap.fingerprint,
    formField('Effect', f.effect)), formField('Rule text, loaded into triage, ha-review and codex-review', f.text)];
  return [view, values];
}

const scopeText = (l) => [l.scope?.kind, l.scope?.value].filter(Boolean).join(' ');
const matchText = (m = {}) => m.kind === 'rule' ? m.tool + ' ' + m.rule_id : m.kind === 'fingerprint' ? 'fingerprint ' + String(m.fingerprint).slice(0, 8) : 'reviewers only';
const originText = (l) => l.source_push != null ? 'From finding ' + l.source_finding + ' of push ' + l.source_push : 'Added by ' + (l.created_by?.client || 'a client');
const EFFECT_TONE = { suppress: 'unk', lower: 'warn', raise: 'bad', note: 'violet' };
const EFFECT_DESCRIPTION = {
  suppress: 'Ignore this finding when it matches the rule',
  lower: 'Give this finding less weight in future reviews',
  raise: 'Pay closer attention to this issue in future reviews',
  note: 'Keep this guidance in mind during reviews',
};
const learningDescription = (l) => l.description?.trim() || EFFECT_DESCRIPTION[l.effect] || 'Review guidance';

async function learningsPage(box) {
  const rows = await reviewRequest('learnings');
  const reload = async () => { await learningsPage(box); load(); };
  const candidates = rows.filter((l) => l.state === 'candidate');
  const active = rows.filter((l) => l.state === 'active');
  const candidateCard = reviewCard('review-candidates', 'Candidates to approve', 's12',
    candidates.length ? candidates.map((l) => {
      const note = h('div', { 'aria-live': 'polite' });
      const [fields, values] = learningFields(l);
      return h('div', { class: 'review-find', 'data-learning': l.id },
        h('h4', null, h('span', { class: 'badge violet' }, 'candidate'), h('span', { class: 'badge ' + (EFFECT_TONE[l.effect] || 'unk') }, l.effect), learningDescription(l)),
        h('div', { class: 'review-src' }, scopeText(l) + ' · ' + matchText(l.match) + ' · ' + originText(l)),
        writeControls(fields,
          h('div', { class: 'btns' },
            reviewAction('Approve', note, async () => { await reviewRequest('learnings/' + l.id + '/approve', {}); await reload(); }, 'primary'),
            reviewAction('Save edits', note, async () => { await reviewRequest('learnings/' + l.id, values(), 'PATCH'); await reload(); }),
            reviewAction('Reject', note, async () => { await reviewRequest('learnings/' + l.id + '/reject', {}); await reload(); }, 'danger'))), note);
    }) : h('p', { class: 'sub' }, 'No candidates. Dismissing or fixing a finding proposes one.'));
  const search = control('search', { placeholder: 'Search descriptions and rules', spellcheck: false });
  const table = h('div');
  const draw = () => {
    const words = search.value.trim().toLowerCase();
    const shown = active.filter((l) => !words || [learningDescription(l), l.text, matchText(l.match), scopeText(l)].join(' ').toLowerCase().includes(words));
    table.replaceChildren(shown.length ? h('div', { class: 'tw' }, h('table', { class: 'stack-sm' },
      h('tr', null, h('th', null, 'Description'), h('th', null, 'Scope'), h('th', null, 'Effect'), h('th', { class: 'n' }, 'Hits'), h('th', null, '')),
      shown.map((l) => {
        const note = h('div', { 'aria-live': 'polite' });
        return h('tr', { 'data-learning': l.id }, cell('Description', learningDescription(l),
          h('div', { class: 'review-src' }, matchText(l.match) + ' · approved by ' + (l.approved_by?.client || '–')),
          h('details', null, h('summary', null, 'Rule text'), h('div', null, l.text)), note),
          cell('Scope', h('span', { class: 'm' }, scopeText(l))),
          cell('Effect', h('span', { class: 'badge ' + (EFFECT_TONE[l.effect] || 'unk') }, l.effect)),
          h('td', { class: 'n m', 'data-l': 'Hits', title: l.last_hit ? 'last ' + localStamp(tms(l.last_hit)) : null }, fmtN(l.hits)),
          h('td', null, writeControls(reviewAction('Retire', note, async () => { await reviewRequest('learnings/' + l.id + '/retire', {}); await reload(); }))));
      }))) : h('p', { class: 'sub' }, active.length ? 'No learning matches.' : 'No active learnings.'));
  };
  search.addEventListener('input', draw);
  draw();
  const addNote = h('div', { 'aria-live': 'polite' });
  const [addFields, addValues] = learningFields();
  const activeCard = reviewCard('review-learnings', ['Active learnings'], 's12', h('div', { class: 'sub' }, active.length + ' active · hits count each application'),
    formField('Search', search), table,
    h('details', null, h('summary', null, 'Add learning'), writeControls(addFields,
      h('div', { class: 'btns' }, reviewAction('Add learning', addNote, async () => { await reviewRequest('learnings', addValues()); await reload(); }, 'primary'))), addNote));
  box.replaceChildren(candidateCard, activeCard);
}

/* ---------- Rules: path instructions and repo settings ---------- */
async function rulesPage(box) {
  const [paths, repos] = await Promise.all([
    reviewRequest('paths').catch((e) => e), reviewRequest('repos').catch((e) => e)]);
  const reload = async () => { await rulesPage(box); };
  const pathFields = (p = {}) => {
    const glob = control('text', { value: p.glob || '', spellcheck: false, placeholder: 'custom_components/**/*.py' });
    const where = control('text', { value: (p.repos || []).join(', '), spellcheck: false, placeholder: 'empty for every repo; ha-*, forge-review' });
    const text = h('textarea', { rows: 2 });
    text.value = p.text || '';
    return [[h('div', { class: 'manage-fields' }, formField('Path glob', glob), formField('Repos', where)), formField('Instruction', text)],
      () => ({ glob: glob.value, repos: where.value.split(',').map((r) => r.trim()).filter(Boolean), text: text.value })];
  };
  const pathCard = reviewCard('review-paths', 'Path instructions', 's6', paths instanceof Error ? reviewFailure(paths, 'path instructions') : [
    paths.length ? paths.map((p) => {
      const note = h('div', { 'aria-live': 'polite' });
      const edit = h('div');
      const [fields, values] = pathFields(p);
      return h('div', { class: 'review-find', 'data-path': p.id },
        h('h4', { class: 'm' }, p.glob, h('span', { class: 'badge' }, p.repos?.length ? p.repos.join(', ') : 'all repos')),
        h('div', { class: 'review-tri' }, p.text),
        writeControls(h('div', { class: 'btns' },
          manageButton('Edit', () => edit.replaceChildren(...fields, h('div', { class: 'btns' },
            reviewAction('Save', note, async () => { await reviewRequest('paths/' + p.id, values(), 'PATCH'); await reload(); }, 'primary')))),
          confirmButton('Delete', note, 'Delete this path instruction?', 'delete', async () => {
            await reviewRequest('paths/' + p.id, {}, 'DELETE');
            await reload();
          }, 'danger')), edit), note);
    }) : h('p', { class: 'sub' }, 'No path instructions.'),
    (() => {
      const note = h('div', { 'aria-live': 'polite' });
      const [fields, values] = pathFields();
      return h('details', null, h('summary', null, 'Add path instruction'), writeControls(fields,
        h('div', { class: 'btns' }, reviewAction('Add', note, async () => { await reviewRequest('paths', values()); await reload(); }, 'primary'))), note);
    })()]);
  const repoNote = h('div', { 'aria-live': 'polite' });
  const change = (name, field, value) => applyChange(repoNote, async () => {
    await reviewRequest('repos', { name, [field]: value }, 'PATCH');
    await reload();
  });
  const repoCard = reviewCard('review-repos', 'Repo settings', 's6', repos instanceof Error ? reviewFailure(repos, 'repo settings') : [
    h('div', { class: 'tw' }, h('table', { class: 'stack-sm' },
      h('tr', null, h('th', null, 'Repo'), h('th', null, 'Covered'), h('th', null, 'Gate threshold')),
      repos.map((r) => {
        const covered = control('checkbox', { checked: r.covered, disabled: r.opt_out, 'aria-label': 'Cover ' + r.name });
        const threshold = dropdown(['critical', 'major', 'minor', 'info'].map((s) => [s, s]), r.threshold);
        threshold.setAttribute('aria-label', 'Gate threshold for ' + r.name);
        covered.addEventListener('change', () => change(r.name, 'covered', covered.checked));
        threshold.addEventListener('change', () => change(r.name, 'threshold', threshold.value));
        return h('tr', { 'data-repo': r.name }, cell('Repo', r.name, r.opt_out ? h('div', { class: 'review-src' }, 'opt-out file') : null),
          cell('Covered', writeControls(covered)), cell('Gate threshold', writeControls(threshold)));
      }))), repoNote]);
  box.replaceChildren(pathCard, repoCard);
}

/* ---------- Security watch ---------- */
const ADVISORY_TONE = { open: 'warn', 'fix-requested': 'violet', fixed: 'ok' };
async function securityPage(box, state = 'open') {
  // Older Forge Review versions can serve the list without recognizing the historical selector.
  const historical = state === 'historical';
  const advisories = await reviewRequest('advisories' + (state && !historical ? '?state=' + state : ''));
  const rows = historical ? advisories.filter((a) => a.state === 'historical') : advisories;
  const pick = dropdown([['open', 'Open'], ['fix-requested', 'Fix requested'], ['fixed', 'Fixed'], ['historical', 'Historical'], ['', 'All']], state);
  pick.addEventListener('change', () => securityPage(box, pick.value).catch((e) => box.replaceChildren(reviewFailure(e, 'the security watch'))));
  const note = h('div', { 'aria-live': 'polite' });
  box.replaceChildren(reviewCard('review-security', 'Security watch', 's12', h('div', { class: 'sub' }, 'Nightly over every covered repo; a new major opens a fix work item.'),
    formField('State', pick),
    rows.length ? h('div', { class: 'tw' }, h('table', { class: 'stack-sm' },
      h('tr', null, h('th', null, 'Advisory'), h('th', null, 'Repo'), h('th', null, 'Package'), h('th', null, 'Severity'), h('th', null, 'State')),
      rows.map((a) => h('tr', { 'data-advisory': a.id }, cell('Advisory', h('span', { class: 'm' }, a.advisory), h('div', { class: 'review-src' }, 'first seen ' + localStamp(tms(a.first_seen)))),
        cell('Repo', a.repo), cell('Package', h('span', { class: 'm' }, [a.package, a.version].filter(Boolean).join(' '))),
        cell('Severity', h('span', { class: 'badge ' + (SEVERITY_TONE[a.severity] || 'unk') }, a.severity)),
        cell('State', h('span', { class: 'pill ' + (ADVISORY_TONE[a.state] || 'unk') }, a.state === 'historical' ? 'Historical' : a.state)))))) : h('p', { class: 'sub' }, 'No advisories in this state.'),
    writeControls(h('div', { class: 'btns' }, reviewAction('Run watch now', note, async () => {
      await reviewRequest('watch/run', {});
      note.replaceChildren(message('The watch is running; new advisories show when it ends.', 'ok'));
    }))), note));
}

/* ---------- Scanners ---------- */
async function scannersPage(box) {
  const [tools, rules] = await Promise.all([reviewRequest('scanners'), reviewRequest('scanners/rules').catch((e) => e)]);
  const reload = async () => { await scannersPage(box); };
  const toolNote = h('div', { 'aria-live': 'polite' });
  const pack = reviewCard('review-scanners', 'Scanner pack', 's12', h('div', { class: 'sub' }, 'Run in the pinned scanner image; median over each tool\'s last 20 runs'),
    h('div', { class: 'tw' }, h('table', { class: 'stack-sm' },
      h('tr', null, h('th', null, 'Tool'), h('th', null, 'Image'), h('th', { class: 'n' }, 'Median'), h('th', null, 'Enabled')),
      tools.map((t) => {
        const on = control('checkbox', { checked: t.enabled, 'aria-label': 'Run ' + t.tool });
        on.addEventListener('change', () => applyChange(toolNote, async () => {
          await reviewRequest('scanners/' + encodeURIComponent(t.tool), { enabled: on.checked }, 'PATCH');
          await reload();
        }));
        return h('tr', { 'data-tool': t.tool }, cell('Tool', t.tool), cell('Image', h('span', { class: 'm' }, t.image || '–')),
          h('td', { class: 'n m', 'data-l': 'Median' }, isNum(t.median_seconds) ? fmtMs(t.median_seconds * 1000) : '–'), cell('Enabled', writeControls(on)));
      }))), toolNote);
  const ruleEditor = (r = {}) => {
    const name = control('text', { value: r.name || '', spellcheck: false, placeholder: 'rule-id' });
    const yaml = h('textarea', { class: 'manage-code', rows: 8, spellcheck: false });
    yaml.value = r.yaml || '';
    const on = control('checkbox', { checked: r.enabled ?? true, 'aria-label': 'Rule enabled' });
    return [[formField('Name', name), formField('Semgrep rule (YAML)', yaml), h('div', { class: 'toggles' }, formField('Enabled', on))],
      () => ({ name: name.value, yaml: yaml.value, enabled: on.checked })];
  };
  const custom = reviewCard('review-rules', 'Custom semgrep rules', 's12', rules instanceof Error ? reviewFailure(rules, 'custom rules') : [
    rules.length ? rules.map((r) => {
      const note = h('div', { 'aria-live': 'polite' });
      const [fields, values] = ruleEditor(r);
      return h('div', { class: 'review-find manage-stack', 'data-rule': r.id, 'data-enabled': String(r.enabled) },
        h('h4', { class: 'm' }, r.name, r.enabled ? null : h('span', { class: 'badge unk' }, 'off')), writeControls(fields, h('div', { class: 'btns' },
        reviewAction('Save rule', note, async () => { await reviewRequest('scanners/rules/' + r.id, values(), 'PATCH'); await reload(); }, 'primary'),
        confirmButton('Delete', note, 'Delete this rule?', 'delete', async () => {
          await reviewRequest('scanners/rules/' + r.id, {}, 'DELETE');
          await reload();
        }, 'danger'))), note);
    }) : h('p', { class: 'sub' }, 'No custom rules.'),
    (() => {
      const note = h('div', { 'aria-live': 'polite' });
      const [fields, values] = ruleEditor();
      return h('details', null, h('summary', null, 'Add rule'), writeControls(fields,
        h('div', { class: 'btns' }, reviewAction('Add rule', note, async () => { await reviewRequest('scanners/rules', values()); await reload(); }, 'primary'))), note);
    })()]);
  box.replaceChildren(pack, custom);
}

const reviewPages = { reviews: [pushesPage, 'pushes'], 'review-learnings': [learningsPage, 'learnings'], 'review-rules': [rulesPage, 'rules'],
  'review-security': [securityPage, 'the security watch'], 'review-scanners': [scannersPage, 'the scanner settings'] };

async function openReviews(view, tab) {
  view.dataset.current = tab;
  const [stop, block] = reviewGate();
  if (stop) { view.replaceChildren(block); return; }
  const access = h('div');
  const body = h('div', { class: 'grid', 'data-review-page': tab }, message('Loading…'));
  view.replaceChildren(access, body);
  if (!ingressAccess) await readIngressAccess();
  if (view.dataset.current !== tab) return;
  if (!ingressAccess.writable) access.replaceChildren(message(ingressAccess.reason || READ_ONLY));
  const [page, what] = reviewPages[tab];
  try { await page(body); }
  catch (e) { body.replaceChildren(reviewFailure(e, what)); }
}
