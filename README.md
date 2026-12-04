# AI Console

A Home Assistant app for tracking AI projects, questions, usage, plan limits, routes and providers.

![AI Console project cards with synthetic data](docs/screenshots/projects-1280.png)

The demo uses synthetic project data and an example user named Alex. [Phone view](docs/screenshots/projects-390.png).

## Quickstart

Requires Home Assistant OS with Supervisor and the app store, on amd64 or aarch64. Home Assistant Container does not include apps. Optional producers and services supply the data; the console opens without them.

- [Add this repository to Home Assistant](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fheidrickla%2Fha-ai-console). Or open Settings, Apps, App store, Repositories and add `https://github.com/heidrickla/ha-ai-console`.
- Install AI Console, select Start, then Open Web UI. Enable Show in sidebar for direct access.
- Expect a dark console with Projects, Usage, Proxy, Providers, Security and Health tabs. A fresh install says "no data yet" until a producer sends a feed or an optional service is configured.

For example, check the running app from your LAN (replace `homeassistant.local` with your Home Assistant host if needed):

```sh
curl -fsS http://homeassistant.local:8096/health
```

Expected result:

```json
{"ready":true,"schema":null,"version":"0.24.0"}
```

If controls are read-only, open the app through Home Assistant's sidebar or Open Web UI; direct LAN access is read-only. If a producer receives HTTP 403, add its sending address to `push_sources` in the app options and save. See [configuration](ai_console/DOCS.md), [feed formats](docs/feeds.md), [development guide](docs/development.md) and the [MIT license](LICENSE).

## Views

One row of six tabs: Projects, Usage, Proxy, Providers, Security and Health. Under the tab row each tab shows its name, a freshness strip and its pages as an underlined row. A tab opens on its first page. Most pages start with one line of live figures from their feed, such as `4 open cards, 3 done` or `2 of 3 hosts ready`, shown once the feed has arrived. The URL hash keeps the tab and the page (`#providers/quotas`), so a reload opens the same place; a page's old name (`#quota`, `?project=<id>#questions`) still opens it. On a phone or tablet, a one-finger swipe left opens the tab's next page and a swipe right its previous one, as a tap on the page would; a swipe that starts in a text field, a slider or a table that scrolls sideways is left to that element ([Proxy traffic after a swipe left from Routing](docs/screenshots/proxy-usage-390.png)).

- Projects: Cards and Questions.
- Usage: Calls and cost (with the billing cycle's API spend on top), and Plan windows.
- Proxy: Routing, Proxy traffic, Client keys, Proxy settings, Logs and Request tester.
- Providers: Quotas, Model hosts, Logins and API keys.
- Security: Pushes and findings (with the review summary tiles on top), Security watch, Scanners, Review rules and Review learnings.
- Health: Agent harness and Training-data drift.

The pages:

- Cards: weekly Claude and Codex usage, daily burn and the work needed before reset. Cards show project priority, steps, models, burn to finish and open question counts, with a pill for each step an agent is working now (running, not stalled, and touched or with worker log activity within two hours) naming the worker's kind and the step; a running step shows when its worker's log was last written and which log; a blocked step shows its note, and a finished project its completion summary. Step prerequisites show as "After" when met or "Waiting for" with their status when unmet, while the step keeps its own status badge. Waiting headings and badges use your Home Assistant display name through ingress, or "you" without a name. Waiting steps appear under the open question their feed reference names, with title matching for older feeds. Use Home Assistant ingress to change priority, pause, resume, send a note or cancel a project or one of its steps; Done lists finished and cancelled work apart.
- Questions shows the morning summary, questions by project, the oracle's decisions and reasons, and the latest blind profile score. Follow a project's question count or open `?project=<id>#questions` to filter. Use ingress to answer or correct a question.
- Usage: tiles for requests (success rate, failed count), tokens (input, output, cache read, cache write), cost and median latency, each against the previous window with a sparkline; tokens by model over 7 days (day or hour); cost by model; request records with model, label and status filters, collapsed to the newest 10 until you expand the list; a year heatmap of daily tokens. The cycle budget (spent, reserved for running jobs, left, budget) is at the top of Usage, Calls and cost.
- Plan windows: one card per plan with a bar per window, percent used, time to reset and, for weekly windows, the pace (percent used over percent of the window elapsed, a warning above 1.0). Stale readings carry their age.
- Agent harness: Claude Code and Codex pass rate and regressed state from the Agent Harness Performance Tracker.
- Training-data drift: the drift check's last result: current, drift, failed or missing, with the reason, and stale when old.
- Routing: callers (voice, background, delegate) to routes (each local host, each cloud provider, Claude, Codex) as flows with width by call count and a red failure count, over 5 minutes, 1 hour or 24 hours, and the newest calls, collapsed to 10 until you expand the list.
- Model hosts: one row per local host and cloud provider with requests, success rate, median latency, the last 30 calls, today's usage against the daily limits and the host state (ready, down, ceded), and the models in backoff with time left.
- Quotas and Proxy traffic: the CLIProxyAPI model proxy read through its management API (options `cliproxy_url` and `cliproxy_management_key`): per provider the pooled binding limit, pace, next reset and where new traffic goes; per credential each window with a pace tick, the reading's age, pinned sessions, cache use, cooldowns and a Refresh button; and the usage history by credential, model and client harness. Off until the URL is set.

- Security: forge-review, the code review service (options `review_url` and `review_token`): blocking and minor findings, learnings to approve and the security watch as tiles at the top of Pushes and findings, with each gate outcome, its findings and its blast radius, Security watch, Scanners, Review rules and Review learnings. Changes go through ingress. Off until the URL is set.

Every view says "no data yet" and the feed's age when its feed is missing. Each tab's freshness strip has one indicator per feed it uses: a dot and an age bar (the age over the feed's late threshold), green while it arrives on time, amber once older than that threshold, red when the source failed; the tooltip gives the source, its age, its interval and why. Each feed's interval and thresholds come from the Cadence table in [docs/feeds.md](docs/feeds.md); each page declares the feeds it reads, and a tab's strip is what its pages declare. A late or failing source is said once, in the header notice, which names the tabs that use it. A key or token missing from the options is one notice line, not a failure: its feeds' dots stay neutral.

## Feeds

The add-on accepts `POST /api/feed/{projects,quota,antigravity,meter,routes,drift}` from `push_sources`; `drift` is the training-data drift check's last result, shown on Health, Training-data drift. It polls the optional model router every 60 seconds, or every 15 seconds while the console is open. It also reads Home Assistant tracker entities every five minutes, checks optional model proxy credentials on the router's cadence, and drains the proxy usage queue every 15 seconds.

The oracle CLI pushes `projects` and polls `GET /api/oracle/inbox?after=<id>` from a listed source. The pages use `POST /api/oracle/answer` and `POST /api/oracle/control` through ingress. See [feed and inbox formats](docs/feeds.md).

## Install

For a local development install, set `HA_SSH` to the SSH target and run `bash tools/deploy.sh`. It copies the app folder at HEAD to `/local_apps` and reloads the store; then install or update AI Console under Local apps and start it. Supervisor builds the image for the host architecture. See [configuration](ai_console/DOCS.md).

## Development

```
cargo nextest run --manifest-path ai_console/console/Cargo.toml
cd tools && npm ci && node page-check.mjs
/path/to/theme-sync check ai_console/console/src/web/airgap-theme
```

The page wears the shared airgap theme (`ai_console/console/src/web/airgap-theme`, vendored with `theme-sync copy` and served by the add-on beside the page). The header's toggle cycles dark (the first-visit mode), light and Home Assistant default, and the browser remembers the choice.

`tools/page-check.mjs` loads the page in jsdom with the fixtures behind a stubbed fetch and checks every view and every no-data state. `tools/local-demo.mjs` serves a mock router, Home Assistant and model proxy and seeds synthetic history for a local run; set `AI_CONSOLE_EXTRA_PUSH_SOURCES=127.0.0.1` and `AI_CONSOLE_HA_URL` for it.
