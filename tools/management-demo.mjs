import { createHash } from 'node:crypto';

const version = '"' + 'a'.repeat(64) + '"';
const key = (harness) => createHash('sha256').update('demo/' + harness).digest('hex');

const config = {
  'config-version': 8,
  access: { 'require-keys': true, 'claude-client-rule': true },
  management: { 'allow-remote': false, 'disable-control-panel': true },
  oauth: { 'excluded-models': { claude: ['*'] } },
  routing: {
    strategy: 'weighted-round-robin', 'session-affinity': true, 'account-affinity': true,
    'codex-websocket-for-http': true,
    retry: { 'request-retry': 3, 'max-retry-credentials': 0, 'max-retry-interval': 30 },
  },
  'api-keys': { 'openai-compatibility': [
    { name: 'Bonsai lab', 'base-url': 'http://upstream.invalid/v1', keys: [{ 'api-key': '__CONSOLE_SECRET_1_SET_32__' }],
      models: [{ name: 'bonsai-tools', alias: 'lab-tools' }] },
  ] },
  observability: { logs: { debug: false, 'logging-to-file': true } },
  plugins: { enabled: false },
};

const yaml = `config-version: 8
access:
  require-keys: true
  claude-client-rule: true
management:
  allow-remote: false
  disable-control-panel: true
oauth:
  excluded-models:
    claude: ["*"]
routing:
  strategy: weighted-round-robin
  session-affinity: true
  account-affinity: true
  codex-websocket-for-http: true
  retry:
    request-retry: 3
    max-retry-credentials: 0
    max-retry-interval: 30
api-keys:
  openai-compatibility:
    - name: Bonsai lab
      base-url: http://upstream.invalid/v1
      keys:
        - api-key: __CONSOLE_SECRET_1_SET_32__
      models:
        - name: bonsai-tools
          alias: lab-tools
observability:
  logs:
    debug: false
    logging-to-file: true
plugins:
  enabled: false
`;

const logs = [
  '[2026-11-17 08:00:11] [--------] [info ] proxy listening on port 8317',
  '[2026-11-17 08:00:12] [--------] [info ] loaded 3 subscription credentials',
  '[2026-11-17 08:00:15] [demo-101] [info ] lab-tools served by Bonsai lab',
  '[2026-11-17 08:00:19] [demo-102] [warn ] provider cooldown until 08:02:00',
  '[2026-11-17 08:00:22] [demo-103] [info ] codex routed an existing session',
];

const registeredModels = {
  'codex-main.json': ['gpt-6-sol', 'gpt-6-luna'],
  'claude-main.json': ['claude-opus-5-6', 'claude-sonnet-5-6'],
  'gemini-main.json': ['gemini-3-flash'],
  'copilot-main.json': ['copilot/gpt-4.1', 'copilot/gpt-4o', 'copilot/gpt-4o-mini'],
};

export function managementFixture(path, res, send) {
  switch (path) {
    case '/v8/management/config':
    case '/v8/management/config.yaml':
      res.setHeader('ETag', version);
      res.setHeader('X-HA-Console-Config', 'masked');
      res.setHeader('X-HA-Claude-Subscription', 'false');
      send(200, config, path.endsWith('.yaml') ? yaml : undefined);
      return true;
    case '/v8/management/config/access':
      res.setHeader('ETag', version);
      send(200, { 'harness-keys': ['codex', 'claude-code', 'opencode'].map((harness) => ({ key: key(harness), harness })) });
      return true;
    case '/v8/management/credentials/models': {
      const name = new URL(res.req.url, 'http://fixture.invalid').searchParams.get('name');
      const models = Object.hasOwn(registeredModels, name) ? registeredModels[name] : [];
      send(200, { models: models.map((id) => ({ id })) });
      return true;
    }
    case '/v8/management/observability/logs':
      send(200, { lines: logs });
      return true;
    case '/v8/management/observability/logs/errors':
      send(200, { files: [{ name: 'error-demo.log', modified: 1794902419, size: 1457 }] });
      return true;
    case '/v8/management/observability/logs/errors/error-demo.log':
      send(200, null, 'HTTP 429\nProvider requested a cooldown.\n');
      return true;
    default:
      return false;
  }
}
