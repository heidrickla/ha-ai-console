# AI Console

A Home Assistant app for tracking AI projects, questions, procedures, usage, plan limits, routes and providers.

![AI Console overview with navigation, model capacity, pending questions and example projects](docs/screenshots/projects-1280.png)

The preview shows synthetic projects and usage data. [Phone view](docs/screenshots/projects-390.png).

## Install

Requires Home Assistant OS with Supervisor and the app store, on amd64 or aarch64. Home Assistant Container does not include apps. Optional producers and services supply the data; the console opens without them.

- [Add this repository to Home Assistant](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fheidrickla%2Fha-ai-console). Or open Settings, Apps, App store, Repositories and add `https://github.com/heidrickla/ha-ai-console`.
- Install AI Console, select Start, then Open Web UI. Enable Show in sidebar for direct access.
- Follow the [Set up AI Console card](docs/screenshots/setup-1280.png), which a new install shows to a Home Assistant administrator: allow the addresses that send data, become the owner and make service tokens. [First run](ai_console/DOCS.md#first-run) describes each step.
- Expect a dark console with Projects, Usage, Proxy, Providers, Security and Health tabs. A fresh install says "no data yet" until a producer sends a feed or an optional service is configured.

## Example

Check the running app from your LAN (replace `homeassistant.local` with your Home Assistant host if needed):

```sh
curl -fsS http://homeassistant.local:8096/health
```

It answers `{"ready":true,"schema":null,"version":"<installed version>"}`.

Then let a machine push a feed. Send the example projects feed from a copy of this repository:

```sh
curl -fsS -H 'content-type: application/json' --data @fixtures/projects.json \
  http://homeassistant.local:8096/api/feed/projects
```

The first try gets HTTP 403, because no address is allowed yet. Open AI Console from Home Assistant, select Allow beside the address on the setup card, and send it again: Projects, Cards shows the example cards. After setup, allow an address with `push_sources` in the app options. Direct LAN access is read-only; buttons that change something work through Home Assistant's sidebar or Open Web UI.

## Views

Six tabs, each with its pages in a row under it, a one-line summary of live figures and a freshness strip that says how old each feed is. The URL hash keeps the tab and page, and on a phone a swipe moves between pages.

- Projects lets you search by card, step or worker. Filter by progress, dependencies or blockers, expand a card for details, and see how much of each plan the work may use. Answer questions and correct decisions in Questions. Resolved questions leave the list after seven days. Procedures lets you inspect a workflow, test its steps and answer approval gates. See the [argument form](docs/screenshots/procedures-args-1280.png) and [light theme](docs/screenshots/procedures-light-1280.png).
- Usage: Calls and cost (requests, tokens, cost and latency against the previous window, tokens by model, request records, a year heatmap and the billing cycle's API spend) and Plan windows (each plan's windows with percent used, time to reset and pace).
- Proxy shows routing, traffic, client keys, settings and logs. In [Request tester](docs/screenshots/request-tester-1280.png), choose an account to browse registered model IDs and see restrictions before sending a request.
- Providers: Quotas (pooled limits, pace and next reset per provider, each credential's windows), Model hosts (requests, success rate, latency and state per host), Logins and API keys.
- [Security Watch](docs/screenshots/reviews-security-1280.png) groups dependency advisories with [recent reviews](docs/screenshots/reviews-recent-1280.png). Select Blocking or Minor to see the affected repositories. Select Learnings to review candidates. Scanners and Review rules have their own pages.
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
