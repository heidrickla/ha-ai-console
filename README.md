# AI Console

A Home Assistant app for tracking AI projects, questions, procedures, usage, plan limits, routes and providers.

![AI Console overview with navigation, model capacity, pending questions and example projects](docs/screenshots/projects-1280.png)

The preview shows synthetic projects and usage data. [Phone view](docs/screenshots/projects-390.png).

## Install

Requires Home Assistant OS with Supervisor and the app store, on amd64 or aarch64. Home Assistant Container does not include apps. Optional producers and services supply the data; the console opens without them.

- [Add this repository to Home Assistant](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fheidrickla%2Fha-ai-console). Or open Settings, Apps, App store, Repositories and add `https://github.com/heidrickla/ha-ai-console`.
- Install AI Console, select Start, then Open Web UI. Enable Show in sidebar for direct access.
- Expect a dark console with Projects, Usage, Proxy, Providers, Security and Health tabs. A fresh install says "no data yet" until a producer sends a feed or an optional service is configured.

## Example

Check the running app from your LAN (replace `homeassistant.local` with your Home Assistant host if needed):

```sh
curl -fsS http://homeassistant.local:8096/health
```

It answers `{"ready":true,"schema":null,"version":"<installed version>"}`.

Then let a machine push a feed. Add its address to `push_sources` in the app options, save, and send the example projects feed from this repository:

```sh
curl -fsS -H 'content-type: application/json' --data @fixtures/projects.json \
  http://homeassistant.local:8096/api/feed/projects
```

Projects, Cards then shows the example cards. A push from an address not in `push_sources` gets HTTP 403. Direct LAN access is read-only; buttons that change something work through Home Assistant's sidebar or Open Web UI.

## Views

Six tabs, each with its pages in a row under it, a one-line summary of live figures and a freshness strip that says how old each feed is. The URL hash keeps the tab and page, and on a phone a swipe moves between pages.

- Projects: Cards shows weekly Claude and Codex use against the work left, project cards with steps, models, burn to finish, the step each agent is working now and what is waiting on you, with priority, pause, resume, note and cancel controls through ingress. Questions shows the oracle's questions by project with its decisions and reasons, answered or corrected through ingress. Procedures draws a procedure's steps as blocks: lock, disable and pin blocks, accept or reject proposals, run test sequences and watch them step by step, and answer approval gates. A test of a procedure that takes args asks for them first, with a select where an arg lists its choices ([args form](docs/screenshots/procedures-args-1280.png), [light theme](docs/screenshots/procedures-light-1280.png)).
- Usage: Calls and cost (requests, tokens, cost and latency against the previous window, tokens by model, request records, a year heatmap and the billing cycle's API spend) and Plan windows (each plan's windows with percent used, time to reset and pace).
- Proxy: Routing (callers to local hosts and cloud providers as flows, with failures), and for the CLIProxyAPI model proxy Proxy traffic, Client keys, Proxy settings, Logs and Request tester.
- Providers: Quotas (pooled limits, pace and next reset per provider, each credential's windows), Model hosts (requests, success rate, latency and state per host), Logins and API keys.
- Security: from forge-review, the code review service, Pushes and findings with each gate outcome and blast radius, Security watch, Scanners, Review rules and Review learnings.
- Health: Agent harness pass rates and the Training-data drift check.

An open page reloads itself when a new version of the app is live, and keeps any text being typed by offering a Reload button instead. The header's toggle cycles dark (the default), light and Home Assistant's theme.

Every page and its data are described in [docs/feeds.md](docs/feeds.md#views).

## Feeds and options

Producers on your network push `projects`, `quota`, `antigravity`, `meter`, `routes`, `drift`, `procedures` and `procedure-runs` to `POST /api/feed/<name>` from the addresses in `push_sources`. The app pulls the rest: the optional model router (`router_url`) every 60 seconds, or every 15 while the console is open; the model proxy (`cliproxy_url`, `cliproxy_management_key`); forge-review (`review_url`, `review_token`); and Home Assistant's own tracker entities every five minutes. A page whose source is not configured says so instead of failing.

The oracle CLI polls `GET /api/oracle/inbox` for answers and controls sent from the Projects pages and for service asks (`POST /api/oracle/ask`, a fixed template by a token from `service_tokens`), and the procedure watcher polls `GET /api/procedure/inbox` for procedure acts. Only the Home Assistant user named in `owner_user_id` may change procedures; users in `check_user_ids` may only start procedure tests, so an automated check can sign in without the right to change anything else.

## Documentation

- [Configuration and options](ai_console/DOCS.md)
- [Feed formats, views and endpoints](docs/feeds.md)
- [Development guide](docs/development.md): building, tests, screenshots, the live check after a deploy and commit style
- [Changelog](ai_console/CHANGELOG.md)
- [MIT license](LICENSE)
