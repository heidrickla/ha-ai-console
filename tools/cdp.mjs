// Headless Chrome over the DevTools pipe (fds 3 and 4), shared by the screenshot driver and the live check:
// `send(method, params, sessionId)` answers a command, `on(method, fn)` hears an event from any session.
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

/* Chrome keeps its profile in dir/profile and its temp files in dir/tmp, so close() leaves nothing behind. Its
   singleton socket lands at TMPDIR/com.google.Chrome.XXXXXX/SingletonSocket and a unix socket path is at most
   107 bytes: under a deep dir Chrome would exit at start, so its temp files then go in a short dir under /tmp. */
export async function launchChrome(dir, extraArgs = []) {
  const inside = join(dir, 'tmp');
  const tmp = inside.length + '/com.google.Chrome.XXXXXX/SingletonSocket'.length > 107 ? await mkdtemp('/tmp/chrome-') : inside;
  await mkdir(tmp, { recursive: true });
  const chrome = spawn(process.env.CHROME_PATH || 'google-chrome', [
    '--headless', '--disable-gpu', '--no-sandbox', '--no-first-run', '--disable-background-networking', '--disable-component-update',
    '--disable-domain-reliability', '--disable-sync', '--disable-default-apps', '--no-proxy-server',
    '--remote-debugging-pipe', '--user-data-dir=' + join(dir, 'profile'), ...extraArgs,
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: tmp } });
  const close = async () => {
    if (chrome.exitCode == null && chrome.signalCode == null) {
      const exited = new Promise((resolve) => chrome.once('exit', resolve));
      chrome.kill('SIGTERM');
      await exited;
    }
    for (const path of new Set([dir, tmp])) await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  };
  return { chrome, close, ...protocol(chrome) };
}

export function protocol(chrome) {
  const response = new Map();
  const listeners = new Map();
  let next = 0, incoming = '', fatal = '';
  // Chrome's stderr is noise until it dies; then its FATAL line (a TMPDIR too long for its socket) is the reason.
  chrome.stdio[2]?.setEncoding('utf8').on('data', (chunk) => { fatal = (chunk.match(/FATAL:.*/)?.[0] ?? fatal).slice(0, 300); });
  chrome.once('exit', (code, signal) => {
    const error = new Error('Chrome exited (' + (code ?? signal) + ')' + (fatal ? ': ' + fatal : ''));
    for (const reject of response.values()) reject({ error });
    response.clear();
  });
  chrome.stdio[4].on('error', () => {});
  chrome.stdio[3].on('error', () => {});
  chrome.stdio[4].setEncoding('utf8').on('data', (chunk) => {
    incoming += chunk;
    let end;
    while ((end = incoming.indexOf('\0')) !== -1) {
      const msg = JSON.parse(incoming.slice(0, end));
      incoming = incoming.slice(end + 1);
      if (msg.id === undefined) {
        for (const fn of listeners.get(msg.method) ?? []) fn(msg.params, msg.sessionId);
        continue;
      }
      response.get(msg.id)?.(msg);
      response.delete(msg.id);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (chrome.exitCode != null || chrome.signalCode != null) return reject(new Error('Chrome exited' + (fatal ? ': ' + fatal : '')));
    const id = ++next;
    const timer = setTimeout(() => { response.delete(id); reject(new Error(method + ' timed out')); }, 8000);
    response.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.error instanceof Error) reject(msg.error);
      else if (msg.error) reject(new Error(method + ' ' + msg.error.message));
      else resolve(msg.result);
    });
    chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const on = (method, fn) => listeners.set(method, [...(listeners.get(method) ?? []), fn]);
  return { send, on };
}
