/* The first-run card, above every tab until a Home Assistant administrator finishes setup. The console
   answers {open:false} to everyone else and on any install that predates the card, and the page then
   stops asking. The card's fields are built once and only its lists are redrawn, so a poll never
   clears a name being typed or a token not yet copied. */
let setupCard = null;
let setupClosed = false;

async function readSetup() {
  if (setupClosed) return;
  try { showSetup(await readReply('api/setup')); } catch { /* The next poll asks again. */ }
}

function showSetup(state) {
  const place = $('setup');
  setupClosed = !state.open;
  place.hidden = setupClosed;
  if (setupClosed) { place.replaceChildren(); return; }
  if (state.blocked) { place.replaceChildren(managementCard('setup', 'Set up AI Console', message(state.blocked))); return; }
  setupCard ??= buildSetup(place);
  setupCard.update(state);
}

const redraw = (box, ...kids) => { box.replaceChildren(); put(box, ...kids); };
const SETUP_WANTED = { answers: 'read your answers' };
function setupWanted(row) {
  const feeds = row.wanted.filter((w) => !SETUP_WANTED[w]);
  return [feeds.length && 'send ' + feeds.join(', '), ...row.wanted.map((w) => SETUP_WANTED[w])].filter(Boolean).join(' and ');
}

function buildSetup(place) {
  const senders = h('div'), owner = h('div'), services = h('div');
  const senderNote = h('div', { 'aria-live': 'polite' });
  const ownerNote = h('div', { 'aria-live': 'polite' });
  const tokenNote = h('div', { 'aria-live': 'polite' });
  const finishNote = h('div', { 'aria-live': 'polite' });
  const send = async (path, body = {}) => {
    const state = await requestJson('api/setup/' + path, body);
    showSetup(state);
    return state;
  };
  const name = control('text', { placeholder: 'backup-job', maxlength: 50, spellcheck: false });
  const create = actionButton('Create token', tokenNote, async () => {
    const { token } = await send('token', { name: name.value });
    const value = control('text', { readonly: true, value: token, spellcheck: false, 'data-setup-token': true });
    tokenNote.replaceChildren(h('div', { class: 'tile manage-stack' },
      formField('Token for ' + name.value.trim(), value, h('small', { class: 'sub' }, 'Copy this token now and give it to that service. The console does not show it again.')),
      h('div', { class: 'manage-actions' },
        manageButton('Copy token', async () => {
          value.select();
          if (navigator.clipboard) await navigator.clipboard.writeText(value.value).catch(() => {});
        }), manageButton('Dismiss', () => tokenNote.replaceChildren(), { class: 'ghost' }))));
    name.value = '';
  });
  place.replaceChildren(managementCard('setup', 'Set up AI Console',
    h('p', { class: 'sub' }, 'Do the steps you need, then finish. Everything set here is also on the app\'s Configuration tab, where you can change it later.'),
    h('div', { class: 'manage-stack' },
      h('section', null, h('h3', null, 'Who may send data'),
        h('p', { class: 'sub' }, 'Programs on your network send the console what it shows. An address that is not allowed is refused and listed here.'),
        senders, senderNote),
      h('section', null, h('h3', null, 'Owner'),
        h('p', { class: 'sub' }, 'Only the owner may change procedures. Until there is one, nobody can.'), owner, ownerNote),
      h('section', null, h('h3', null, 'Service tokens'),
        h('p', { class: 'sub' }, 'A service needs a token to put a question on the Questions page. The token lets it do nothing else.'),
        services, h('div', { class: 'manage-actions' }, formField('Service name', name), create), tokenNote),
      h('div', { class: 'manage-actions' }, actionButton('Finish setup', finishNote, () => send('finish'))), finishNote)));
  return { update(state) {
    const allowed = state.allowed.length ? h('p', { class: 'sub' }, 'Allowed: ' + state.allowed.join(', ')) : null;
    redraw(senders, state.refused.length ? state.refused.map((row) =>
      h('div', { class: 'manage-row' }, h('div', null, h('code', null, row.address),
        h('div', { class: 'sub' }, 'Tried to ' + setupWanted(row) + ', ' + plural(row.count, 'time', 'times') + '. Last tried ' + localStamp(tms(row.at)) + '.')),
        actionButton('Allow', senderNote, async () => {
          await send('allow', { address: row.address });
          senderNote.replaceChildren(message(row.address + ' is allowed. Its data is accepted from its next try.', 'ok'));
        })))
      : h('p', { class: 'sub' }, 'No address has been refused yet.'), allowed);
    redraw(owner, state.owner === 'none' ? actionButton('Make me the owner', ownerNote, async () => {
      await send('owner');
      ownerNote.replaceChildren();
      readIngressAccess();
    }) : h('p', { class: 'sub' }, state.owner === 'you' ? 'You are the owner.' : 'Another Home Assistant user is the owner.'));
    redraw(services, state.services.length ? h('p', { class: 'sub' }, 'Services with a token: ' + state.services.join(', ')) : null);
  } };
}
