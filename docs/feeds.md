# Feeds

The AI Console add-on (`ai_console`, port 8096 and ingress) accepts eight producer feeds and pulls the others from the optional model router, Home Assistant and the optional model proxy. Each pushed feed is a JSON object with `"v": 1` (the two procedure feeds carry `schema_version` instead, see below) and `at` (RFC 3339 UTC, when it was produced). A field the producer cannot read is absent or null. The page shows "no data yet" until a feed arrives, then shows its age. Fixtures in `fixtures/` are the reference for each shape.

Feeds exclude secrets and raw model prompts or replies. The projects feed carries the oracle question, options and answer for the Questions page.

## Navigation

One row of six tabs: Projects, Usage, Proxy, Providers, Security and Health. Under the tab row each tab shows its name, a freshness strip and its pages as an underlined row. A tab opens on its first page. Most pages start with one line of live figures from their feed, such as `4 open cards, 3 done` or `2 of 3 hosts ready`, shown once the feed has arrived. The URL hash keeps the tab and the page (`#providers/quotas`), so a reload opens the same place; a page's old name (`#quota`, `?project=<id>#questions`) still opens it. On a phone or tablet, a one-finger swipe left opens the tab's next page and a swipe right its previous one, as a tap on the page would; a swipe that starts in a text field, a slider, a table that scrolls sideways or the procedure canvas or its stretch bar, or any element marked `data-no-swipe`, is left to that element ([Proxy traffic after a swipe left from Routing](screenshots/proxy-usage-390.png)).

Every view says "no data yet" and the feed's age when its feed is missing. Each tab's freshness strip has one indicator per feed it uses: a dot and an age bar (the age over the feed's late threshold), green while it arrives on time, amber once older than that threshold, red when the source failed; the tooltip gives the source, its age, its interval and why. Each feed's interval and thresholds come from the Cadence table below; each page declares the feeds it reads, and a tab's strip is what its pages declare. A late or failing source is said once, in the header notice, which names the tabs that use it. A key or token missing from the options is one notice line, not a failure: its feeds' dots stay neutral.

## Views

- Projects: the landing page. Weekly Claude and Codex use, daily burn and total demand against remaining quota. A Waiting on you card counts the questions the feed has open or deferred, each once, including one whose answer is on its way until the CLI records it. A waiting step counts only through its `question` reference, or the question its title names when the reference is absent or not a nonempty string (`Lewis answers q-<qid>: ...`) and is listed under that question; a waiting step or waiting project that names no open question does not wait on the user. The questions are grouped by project in board order, then under Off the board (questions whose project is not on the board) and Unassigned (questions with no project). Blocked steps are listed apart under Blocked, each with its project and note, and are not counted. Active, blocked and waiting cards show steps (waiting in amber, blocked in red with its note, running in blue), model roles and state, burn ranges, question counts and ingress controls. Burn to finish names what it rests on: Measured, Estimate, or Partly on the no-history default, with each plan's count of open steps on the CLI's 1% default; a plan whose every open step takes the default reads "no history", a card with no open step "nothing left", and a zero from a CLI before step kinds "no estimate", so a figure never passes for a measured 0%. Each step's title carries its kind and, on an open step, what its figure rests on and what a running step used so far, as a tooltip. A card's state is the CLI's: from its open steps, so a running step beside a blocked one leaves the card active with the blocked step's note in view. A blocked card has a Blocked badge and lists each blocked step with its note under the title. A step status or project state the page does not know shows as waiting, and such a step counts on the waiting card when it names an open question; the validator accepts any name there and refuses only a blocked step without a note and a `done` state on the board. Finished projects are collapsed below, each with its completion summary when it has one.
- Questions: the morning summary when present, questions by project, oracle decisions and reasons, and the latest profile score. Ingress allows answers and corrections. `?project=<id>#questions` opens a project's questions. Feed refreshes preserve drafts and focus in open editors on both pages.
- Usage: tiles with sparklines and a delta against the previous window (requests with success rate and failed count, tokens split input, output, cache read, cache write, cost, median latency), token trend as stacked bars by model with a cost-by-model list beside it, request records (filterable by model, label, status; collapsed to the newest 10 until expanded), a year heatmap of daily tokens. Source: the `meter` feed.
- Plan windows (Usage): one card per plan (Claude, Codex) with a bar per window (5-hour, weekly, and Claude's per-family weeks): percent used, time to reset, and for weekly windows the pace (percent used divided by percent of the window elapsed; over 1.0 is drawn as a warning). Source: the `quota` feed.
- Routes: callers on the left, routes on the right (workstation Bonsai, gpuhost Bonsai, each cloud provider, Claude, Codex), flows drawn with width by count and a failure count on each, over a chosen window (5 min, 1 h, 24 h). Sources: the `routes` feed and the router pull.
- Procedures (Projects): one procedure's step graph as blocks, from the `procedures` feed, with the procedure picked at the top. Each block shows its lock (Locked, Unlocked, or red with Relock and Unlock when it changed after it was locked), Enabled or Disabled, a gate tag on an approval step, its pin (stale when the block changed), and pending while an act about it waits for the watcher's result; an amber border marks a block an open proposal touches, with the proposal's reason, diff, Accept and relock, and Reject in the side panel. Lock all, the lock buttons, Disable and Enable, Pin output and Unpin, the proposal buttons, Run test sequence (Cancel test run while one is active), and per block Test this block, Run to here and Run from here each send one act to `POST /api/procedure/act` with a fresh key; the act stays in the page's outbox, resent with the same key until the console records it, and the block shows pending until the feed's `results` holds its seq, when a refusal shows with its reason. The run shown is the picked one, else the newest active test run, active run or finished test run: a page opened mid-run replays its events from `procedure-runs` at once, and while it is active the page reads `GET /api/procedure/run` every second and animates each new event (a step-start sets the block running with its bar filling over `expected_ms`, a step-end sets its dot and sends a packet along its edge, a gate-wait makes the block glow amber and shows the Approval card, whose Approve and Reject post to `api/oracle/answer`). The side panel shows the selected step's TOML (read only), its last input, output, exit, duration and stderr, and the run's log. Blocks are dragged on a 20 px grid; Auto-arrange places them by stage; Auto direction is horizontal unless the stages (260 px each plus 180) are wider than the canvas at 80% zoom, re-checked when the canvas width changes; the mode and positions are saved per procedure and direction with `POST /api/procedure/layout` a second after a drag. Zoom (40 to 150%), Fit, Hide panel and the stretched canvas height are kept per browser.

## Cadence

How often each feed should arrive, when the page calls it late, and which tabs show it. The page's `SOURCES` table in `app.js` is checked against this one row by row (`tests/page.rs`), and every feed `GET /api/feeds` serves has a row. Every staleness judgement on the page reads it: the freshness strips, the header notice, and the cards and tones that mark a reading stale.

- Late after: a feed older than this is late. Its freshness dot turns amber and the header notice names it.
- Reading stale after: a reading carried inside the feed, with its own time, is marked stale on its card past this age: a plan window's `read_at` (or the feed's `at`), a proxy login's pace (observed from the proxy's own traffic, so it ages while the login is idle), and the drift report's `checked_at_unix` (the check runs nightly). `none` when the feed carries no such reading. A drift feed older than Late after is also marked Stale on its card.
- An error means: `source` when the source failed (the dot is red), and `save` for a pushed feed whose error is the add-on failing to save a push (the reading shown is still the last good one). A pulled source that the add-on stops calling, or whose clock is dated ahead, is failed too.
- Unconfigured: a pulled feed whose source is on but whose credential option is empty (`cliproxy_management_key` for proxy and proxy_usage, `review_token` for reviews) is served with `unconfigured` naming the option and no error. It is a setting not made, not a failure: its dot is neutral, and the notice gives one line per option, naming the tabs of every feed it keeps from being called.
- Tabs: not set by hand. Each page's button in `index.html` declares the feeds the page reads (`data-feeds`); a tab's strip, and the tabs the notice names, are the feeds its pages declare. The page check opens every page and fails one that reads a feed it does not declare, and checks this column against the strips.

| Feed | From | Every (s) | Late after (s) | Reading stale after (s) | An error means | Tabs | Producer |
| --- | --- | --- | --- | --- | --- | --- | --- |
| projects | the oracle CLI | 600 | 1200 | none | source | projects | The oracle CLI, every ten minutes (`oracle-sync.timer`) and after each change. |
| antigravity | the native CLI | 600 | 1200 | 1200 | save | projects, usage, providers | The native Antigravity collector on the workstation; an independent feed preserves Claude and Codex readings. |
| quota | the workstation | 600 | 1200 | 1200 | save | usage | `delegate feed` on the workstation, every ten minutes (`delegate-ai-console-feed.timer`, `OnUnitActiveSec=10min`). |
| meter | the cost meter | 600 | 1200 | none | save | usage, providers | The same `delegate feed` run. |
| routes | the workstation | 600 | 1200 | none | save | proxy, providers | The same `delegate feed` run. |
| router | the router | 60 | 120 | none | source | proxy, providers | The add-on's pull of `/routes`, every `poll_interval_s` (15 s while a page is open, 60 s otherwise). |
| cloud | the router | 60 | 120 | none | source | proxy, providers | The same pull, `/cloud`. |
| health | the router | 60 | 120 | none | source | proxy, providers | The same pull, `/health`. |
| proxy | the model proxy | 60 | 120 | 1800 | source | proxy, providers | The add-on's credentials read, every `poll_interval_s`. |
| proxy_usage | the model proxy | 15 | 30 | none | source | proxy, providers | The add-on's drain of the proxy's usage queue, every 15 s. |
| reviews | forge-review | 60 | 120 | none | source | security | The add-on's forge-review read, every `poll_interval_s`. |
| harness | Home Assistant | 300 | 600 | none | source | health | The add-on's read of the tracker's entities, every five minutes. |
| drift | tracegen | 600 | 3600 | 93600 | source | health | Planned: no producer is built yet. 600 s is the cadence planned for `delegate feed`, which is to send it on its ten-minute run. The check itself runs nightly at 03:30, hence a report stale after 26 hours. |
| procedures | the procedure watcher | 60 | 180 | none | save | projects | `procedure console` on the workstation, after each act and when anything it reads changed, else every 60 s. |
| procedure-runs | the procedure watcher | 60 | 180 | none | save | projects | The same watcher, every 2 s while a run is active, else with each `procedures` push; the canvas reads an active run's events every second from `GET /api/procedure/run`. |

Each source is pulled on its own schedule, so a source that hangs until its timeout delays only its own feeds.

## Push endpoints (the add-on)

`POST /api/feed/{projects,quota,antigravity,meter,routes,drift,procedures,procedure-runs}` takes a JSON body of at most 4 MiB. The add-on accepts pushes from addresses in `push_sources`, which defaults to empty. A body that fails validation gets 400 naming the field. The same applies to an `at` or event `t` more than five minutes ahead of the add-on's clock. The server checks source (403), declared length (411) and size (413) before reading the body. It keeps the latest feed in `/data/feeds/<name>.json` and merges `routes` events by `id` into a 24-hour store.

`GET /api/feeds` returns pushed and pulled feeds with their ages, each as `{present, age_s, skew_s, error, unconfigured, events_total, data}` (`unconfigured` is the empty option's name, as under Cadence, or null), `build`, the 12-hex-digit hash of the page's embedded assets that the served page also carries as `data-build` on its root element (a page that reads another build reloads, or, while text is being entered, offers a Reload), and `procedure`, `{"layouts":{...}}` (the saved procedure layouts, see Procedure endpoints) or `{"error":"..."}` when they cannot be read, and `oracle`, the state of each oracle inbox item as the console computes it: `{"generation":n,"items":[...]}` with one `{id, op, kind, target, action, state, decided, outcome, reason}` per item (a cancel also gives `step` and `step_index`, its step's title and position from 0, or null), or `{"error":"..."}` when the inbox cannot be loaded. An item is decided when either the console's record or the CLI's ledger in the accepted projects feed (`inbox_results`, highest `rev` per `{id, op}`, and legacy `inbox_done`) holds an outcome for its `{id, op}`, the higher revision winning; it is pending otherwise. An outcome the ledger holds for an item the record lacks, as after a restore from an older backup, is served decided with `kind`, `target`, `action` and `state` null. `outcome` is `applied`, `rejected`, `undeliverable`, `delivered_by_hand` (an undeliverable note whose text later reached its session another way, as the session's transcript records; its reason names the session, the desktop app's `local_` id when it maps one, and when) or `stopped_holding` (an applied cancel that a later plan call of the card's session undid) with its `reason`, and null while pending or for an item an older CLI marked decided without detail. The page renders this state and keeps no receipt, pending or lost state of its own; the one thing it adds is the outbox of sends the console has not acknowledged, described below. An inbox that fails to load leaves the page's last reading in place and says so. The record and the projects board are one commit: a projects feed is saved, then its outcomes are recorded and the board replaced under one lock, each acceptance a new `generation`, and this reply reads both under that lock, so the board, the record and the ledger always come from the same generation. A feed that cannot be saved is refused and records nothing; a stop between saving the feed and recording its outcomes is repaired at the next start from the saved feed. Known limit: a Home Assistant restore from a backup taken after a click but before the CLI saw it drops that click with no notice, since neither the record nor the ledger holds it and the outbox entry left when the console first acknowledged it. The target is a question ID or a project ID. Answers use `action: "answer"` and `state: "answered"`. Pause, resume and halt project their requested state. Priority changes and notes use `state: "queued"`, and a cancel `state: "cancelled"`; a cancel's reason stays in the producer inbox like note text. Queued selection labels and free text are available in the producer inbox and the submitter's receipt.

## projects

The oracle CLI sends this feed every ten minutes and after each change. See [projects.json](../fixtures/projects.json).

| Field | Contents |
| --- | --- |
| `capabilities` | The inbox requests the CLI takes beyond answers and the session and priority controls, such as `cancel`. The page shows Cancel buttons, and the server accepts a cancel, only when the accepted feed lists `cancel`; otherwise the server refuses it with `The oracle CLI does not take cancels yet`. A CLI before capabilities sends none. |
| `plans` | Weekly Claude and Codex usage, reset times, and daily burn scaled from the oracle CLI's recorded history of the current weekly cycle. The CLI computes the rate and the page only words it. `burn_basis` says what it rests on: `measured` (a full 24 hours), `estimate` (the shorter history the cycle has so far, from one hour, refined as readings accrue), `cycle_average` (one reading, spread over the time since the cycle began) or, with a null rate, `collecting` or `stale`. `burn_window_h` is the whole hours the rate covers and `burn_span_h` the hours of history. A reset or a fall in usage starts a new history, so a rate never spans one. A feed with no `burn_basis` is read as before: a rate is a measurement over `burn_window_h`, null is unavailable. |
| `need` | Upper estimates or measurements of burn to finish across the projects on the board, summed per plan. |
| `projects` | Active, blocked and waiting projects, priority 1 first, each registered or derived. Includes the title, steps, models, burn ranges and basis, open question count, control state and last update. `burn_to_finish` is `{claude_pct, codex_pct, basis, open_steps, default_steps}`: ranges summed over the open steps, `basis` the weakest among them (`measured`, `estimate` or `default`), `open_steps` and, per plan, how many open steps take the default; a CLI before step kinds sends neither count. A step may carry a numeric stable `id` and a `question` string naming its question; the explicit reference takes precedence over title matching. Each step has `kind`, and an open step `burn`: per plan `{left_pct, basis, history}` and `so_far`, what a running step used since it started (null otherwise). A running step may carry `active_at`, its owner's last touch, and `activity`, `{at, source}` or null: when its worker's own log was last written and which log (`claude-agent log`, `codex-task rollout` and so on); the page shows it on the step and takes the later of the two against the two-hour stall span. See the oracle's docs/contract.md for how the CLI computes them. The orchestrator may be null. `control_route` gives the delivery capability of the bound session and a reason when unavailable. `seen` is the card's view: `id`, `kind` (`derived` or `registered`), `owner` (`agent:session` or null) and `plan_revision` (16 hexadecimal digits that change with the card's step titles, on a derived and a registered card alike). `released` lists the card's cancels that stopped holding, each `{step, cancel, at, reason}`: the step's title or null for the card, the cancel `{by, at, reason}`, when the CLI found it and why. `unrecognized` is `{agent, version, count, at}` for plan calls whose results the CLI did not recognize, which changed nothing, or null. A CLI before them sends neither. |
| `done` | Projects finished in the last seven days, each with `summary`, the completion summary (plain text), or null for one finished before summaries or cancelled, and `outcome`: `done` with `cancel: null`, or `cancelled` with `cancel`, `{by, at, reason, notice}`: who cancelled it, when, the one-line reason or null, and why the stop notice to the card's session was not sent, or null when it was (a CLI before stop notices sends no `notice`); and `released` and `unrecognized`, as on a card. A CLI from before outcomes sends neither, and its rows are done. A step with status `cancelled` carries `cancel` the same way, and the page shows a step cancel's `notice` on the cancelled step and a project cancel's on its Done row, from the card, whatever the console's record holds. Once a cancel is applied, its reason is LAN-readable here, in `done[].cancel.reason` and `steps[].cancel.reason`, like the rest of the feed; it stays out of the `oracle` state only while the cancel is pending. |
| `questions` | The question, options and multi-select flag, project, state, oracle answer and decision, and Lewis's answer when present. A question that asks Lewis to run one command on the workstation carries `run`: `command`, `state` (`ready`, `running`, `done`, `failed`, `rejected` or `refused`), `root`, and when known `started_at`, `finished_at`, `exit`, `duration_s`, `tail`, `reason` and `approve_url`; see the oracle's README. A question without a project appears under Unassigned. |
| `summary` | Start, end, counts and items for the last away period. End is null while away. The whole summary is absent when there is no ongoing away period and none ended in the last 24 hours. |
| `profile` | Profile version and latest blind score. |
| `inbox_results` | Every outcome in the CLI's ledger, whatever the age of its decision. Each gives the inbox `id`, operation key `op`, `outcome`, `reason` and `rev`, the outcome's revision: 1 when decided, one more each time the outcome changes. Applied items have a null reason, except a cancel whose stop notice was not sent, whose reason says why. A `stopped_holding` item is a later revision of an applied cancel and says why; a `delivered_by_hand` item is a later revision of an undeliverable note and says to whom and when. The CLI reconciles these from its cards on every feed it builds, so a lost or pruned ledger row, or a resend recorded under another id, carries the card's outcome. Items queued before operation keys have `op: null`. An item's identity is `{id, op}`: ids restart on a console restored from a backup, so rows may share an id with different keys, never an identity. |
| `inbox_done` | Sent only by a CLI from before revisions: older identities as `{id, op}`, decided without detail. Rows without `rev` read as revision 0. |

A step may carry an optional `worker` object with its recorded `kind` and `id`. The page displays that record beside the step and lists the worker kinds of open steps on the card.

A step may also carry a plain-English `label` of 1 to 120 characters on one line, without control characters. Console shows that label in step summaries and the detailed list, and offers Details for the original title when it differs. If a blocked step has a label, its full reason is shown in Details. Existing feeds without labels continue to show the original titles. Matching a waiting step to a question and sending a step cancellation still use the original title.

A step may carry `depends_on`, the steps it runs after, each `{project, id, title, label?, status}`, and `blocked_by`, those of them that are not done yet, in the same shape. A step whose prerequisites are all done shows "After: " and their labels or titles. A step with `blocked_by` shows "Waiting for " and each one with its status, such as "Waiting for Oracle skill (running)", in the blocked style, and keeps its own status badge. Feeds without these fields render as before.

Cards with a running step appear first, with priority ordering within each group and a green border around running cards. Running steps are summarized above blocked steps. The step bar and counts, worker kinds, burn estimate, questions and controls remain visible. Expand opens the detailed step list for that card, and the selection survives feed refreshes.

### Oracle inbox

| Endpoint | Access and body |
| --- | --- |
| `POST /api/oracle/answer` | Home Assistant ingress. Send `{"op":"0123456789abcdef0123456789abcdef","qid":"q-7f3a","labels":["agent-memory"],"own":null}` or send empty `labels` and text in `own`. Corrections use the same request. |
| `POST /api/oracle/control` | Home Assistant ingress. Send `{"op":"fedcba9876543210fedcba9876543210","project":"decision-oracle","action":"pause","session":"bd15b3df-4c89-475f-a072-ecab3993e765"}`. Actions are `up`, `down`, `pause`, `resume`, `halt`, `note` and `cancel`. The page offers no Halt, since no hook enforces one; the server still takes `halt` for the CLI's controls. For `note`, include `text` of at most 4,000 characters. Up and down take no `session`. A cancel closes the project, or with `step` (a step title) and `step_index` (its position from 0) that step; every cancel carries the card's `seen` as the feed on the page has it when Confirm is pressed. A cancel takes an optional `reason`, one line of at most 200 characters, and never a `session`: it identifies the card, not a session, and halts nothing. |
| `GET /api/oracle/inbox?after=<id>` | Addresses in `push_sources`. Returns `{"v":1,"items":[...]}` with the undecided items whose IDs are strictly above `after`, oldest first by ID. |

A request body is an item of [inbox.json](../fixtures/inbox.json) without `id`, `t` and `kind`, and the server tests post both examples above. Each submission generates its `op`, and a post repeated with the same `op` is recorded once.

The server validates question IDs and selection labels against the current feed and refuses answers to closed questions. A cancel needs a feed whose `capabilities` list `cancel`, its project on the board, and a `seen` equal to the card's in that feed: a cancel applies only to the card Lewis saw, identified by id, kind, owner and revision. Without one it is refused with `the cancel names no view of the card`, and otherwise with the first field that changed, in the order id, kind, owner, plan revision (`the card's owner changed since you looked`, for example). The CLI checks the same once it has derived the card from its session's effects, and refuses a derived card whose session a registered project now holds; and, for a step, a step of that project that is neither done nor cancelled. A step is its position and its title: with `step_index` the step at that position must have that title, and without one the title must name a single step; it needs no route, since the card closes whatever the binding. The CLI sends the session that owns the card one stop notice over duplex and halts nothing; when the notice is not sent the cancel is still `applied`, with the reason. Pause, resume, halt and note require a deliverable session and carry the `session` the page showed when Lewis began the action: the click for pause and resume and the start of typing for a note. A note draft whose project the feed rebinds says the session changed and offers to address the new one; the server refuses one that no longer matches the feed's binding, and refuses all four while the feed has no `control_route`, since the CLI that sent it cannot check a binding. The saved item keeps that `session`. The producer returns `undeliverable` if the session is gone or has changed. Up lowers the project's numeric priority by one, down raises it by one, and 1 is the highest priority. Both write endpoints require `op`, a 128-bit random operation key in lowercase hexadecimal. HTTP 201 returns the saved item with `op`, an increasing `id`, a UTC timestamp `t` and a `kind` of `answer` or `control`. Repeating the same submission returns the original item. A different payload with the same key gets HTTP 409. The inbox lives in `/data/oracle/inbox.jsonl`. The console is where an item's outcome is recorded: when it accepts a projects feed, before it answers with success, it stores each outcome the feed reports with its item (`inbox_results` gives the outcome, reason and revision, and the console keeps per `{id, op}` the outcome with the highest revision, so a row with a lower one leaves what it holds in place; an `inbox_done` identity from an older CLI marks an item decided when it holds no outcome). A decided item is served to the CLI no more, whatever later feeds say, so a CLI that lost its data directory and a console restored from a backup replay nothing the backup holds an outcome for. Decided items are kept 30 days, undecided ones until the CLI decides them. See [inbox.json](../fixtures/inbox.json). The pages draw failures from the `oracle` record, whichever browser submitted the item. A `rejected`, `undeliverable` or `stopped_holding` item shows with its action and reason on its project's or question's card when the current view draws that card, and a question with such an answer stays among the current ones; otherwise it shows in a banner, so the Projects page lists failed answers in the banner, the Questions page failed controls, and a project filter the failures of the projects it hides. A failure stays until Lewis dismisses it, and a dismissed one stays dismissed while the console's record holds it; a record that cannot be read drops no dismissal. An item shows as syncing while the `oracle` state lists it pending, and takes its outcome once that state lists it decided; the page holds no receipt of its own and has no lost state. With the producer watcher running, ordinary answers are applied on its 15-second poll and their outcomes are pushed in the projects feed; the 10-minute sync remains a second path. The page stops showing syncing after that outcome is accepted.

The page's outbox holds the one state the console cannot give back, a send it has not acknowledged. Each click makes one `op`, written with its payload to browser storage (`ai-console.oracle.outbox`, one entry per project's controls or question's answer) before the POST. The entry leaves when the console acknowledges it, by an HTTP 201 carrying the recorded item or by a reading of `oracle` that lists its `op`. While it is there, that card's controls stay disabled and show Sending, then "Not confirmed, retrying" with the last error once a POST failed, so a second click never makes a second `op`. The same `op` and payload are sent again at the first reading 15 seconds or more after a failed POST, then at each reading, and at the first reading after a reload whatever the wait; the console records a repeated `op` once and returns the item it holds, and the CLI applies an `op` once even when a console restored from an older backup records it again under a new `id`. A refusal with a reason (an HTTP 4xx other than 408 and 429) removes the entry and shows the reason on the card until the next send or a dismissal. An entry unacknowledged for 24 hours is no longer sent and shows on its card as not confirmed until Lewis dismisses it, never dropped silently. The outbox and the dismissals are all the page keeps of the inbox in browser storage. When browser storage refuses a write of the outbox (full or blocked), the page keeps the outbox in memory from then on, so the click is still sent; that tab then loses it on a reload.

## drift

The training-data drift check's last result: `tracegen drift` (tool-call-traces, nightly at 03:30 America/Chicago from `tracegen-drift.timer`) writes `~/.local/state/tracegen/drift-last.json` on the workstation, and a producer there pushes it wrapped as below. See [drift.json](../fixtures/drift.json). The producer is not built yet: `delegate feed`, which pushes quota, meter and routes from the same host, is the one to send it.

| Field | Contents |
| --- | --- |
| `source`, `path` | The producer's host name and the report's path, both optional. |
| `report` | The file as `tracegen drift` wrote it (its report format, schema 1: `checked_at_unix`, `status` 0 current, 1 drift or flagged records, 2 capture or execution failure, the lists `changes`, `invalid_handwritten` and `stale_recorded` of strings, `duplex_version`, `duplex_binary_sha256`, `applied`, `error`), or null when the producer could not read or parse it. |
| `error` | Why `report` is null (required then), such as `No such file or directory (os error 2)`; null otherwise. |

The Training-data drift page (Health) shows one state with its reason: Current (with the Duplex version), Drift (the counts of interface changes, invalid hand-written records and stale recorded traces, the first five entries, and whether it was applied), Check failed (the report's `error`), or Report missing (the path and the producer's `error`). A check older than its Reading stale after in the Cadence table (26 hours), or a drift feed older than its Late after (an hour), is marked Stale with why; no feed reads as no data yet.

## antigravity

The native subscription collector posts `POST /api/feed/antigravity` independently of the Claude/Codex quota producer. The shape in [antigravity.json](../fixtures/antigravity.json) is derived from the native CLI `/usage` reading of 2026-11-30 04:09 UTC: `v`, `at`, `provider: "antigravity"`, `source: "native-cli"`, and `windows` with literal `model_group`, `window` (`week` or `5h`), `remaining_pct`, `used_pct` and nullable `resets_at`. The collector derives used_pct as exactly 100.0 minus remaining_pct, without rounding; the consumer checks that canonical relationship. The actual collector’s serialized fractional readings (99.9 and 33.3 remaining) are regression fixtures. A 1970 reset sentinel becomes null, never a real reset. Duplicate group/window pairs are refused. An unsuccessful read sends empty `windows` and a safe `error`; no plan tier or overall quota is inferred.

Projects shows one weekly card per measured group, with daily burn and project demand explicitly unavailable. Plan windows and Providers → Quotas show both weekly and five-hour windows using the existing bars. Groups stay separate: the native “Claude and GPT models” bucket is not a claim that Claude routing is enabled. Only Gemini/GPT-OSS native routing is permitted; the controller disables AI credits. A missing native feed stays visibly unread, and its reading becomes stale after 20 minutes. Existing proxy logins are separate from this native account.

## quota

```json
{"v":1,"at":"2026-11-17T08:00:00Z","source":"workstation",
 "windows":[
  {"plan":"claude","window":"5h","scope":"session","used_pct":12.0,"resets_at":"2026-11-17T10:00:00Z","length_s":18000},
  {"plan":"claude","window":"week","scope":"all-models","used_pct":18.0,"resets_at":"2026-11-23T05:59:59Z","length_s":604800},
  {"plan":"claude","window":"week","scope":"fable","used_pct":0.0,"resets_at":"2026-11-23T05:59:59Z","length_s":604800},
  {"plan":"codex","window":"5h","scope":"primary","used_pct":31.0,"resets_at":"2026-11-17T11:12:00Z","length_s":18000,"read_at":"2026-11-17T05:00:00Z"},
  {"plan":"codex","window":"week","scope":"secondary","used_pct":77.0,"resets_at":"2026-11-17T21:49:22Z","length_s":604800,"read_at":"2026-11-17T05:00:00Z"}],
 "errors":[]}
```

`read_at` is when the figure was observed when that is older than `at` (Codex readings come from the newest rollout). `errors` is a list of `{"plan","error"}` for a plan that could not be read; its windows are then absent.

## meter

Produced by whatever meters your API spend. Times are RFC 3339 UTC; money is USD as a number rounded to 6 places.

```json
{"v":1,"at":"2026-11-17T08:00:00Z",
 "cycle":{"start":"2026-11-01T00:00:00Z","end":"2026-12-01T00:00:00Z","budget_usd":169.53,"spent_usd":20.43,"reserved_usd":0.0},
 "tiles":{"window_h":24,
   "now":{"requests":12,"ok":11,"failed":1,"refused":0,"input_tokens":52000,"output_tokens":4100,"cache_read":180000,"cache_write":9000,"cost_usd":0.41,"p50_latency_ms":3400},
   "prev":{"requests":3,"ok":3,"failed":0,"refused":0,"input_tokens":9000,"output_tokens":800,"cache_read":20000,"cache_write":3000,"cost_usd":0.06,"p50_latency_ms":2900},
   "spark":[{"t":"2026-11-16T08:00:00Z","requests":0,"tokens":0,"cost_usd":0.0}]},
 "hourly":[{"t":"2026-11-17T07:00:00Z","model":"claude-haiku-5-5","requests":4,"input_tokens":20000,"output_tokens":1500,"cache_read":60000,"cache_write":3000,"cost_usd":0.012}],
 "by_model":[{"model":"claude-haiku-5-5","requests":40,"tokens":900000,"cost_usd":0.31,"share":0.62}],
 "records":[{"id":812,"t":"2026-11-17T07:41:02Z","t_end":"2026-11-17T07:41:05Z","label":"review-abc123","path":"/v1/messages","model":"claude-haiku-5-5","status":"settled","http_status":200,"input_tokens":5000,"output_tokens":300,"cache_read":12000,"cache_write":0,"cost_usd":0.0021,"note":null}],
 "daily":[{"date":"2026-11-17","requests":12,"tokens":245100,"cost_usd":0.41}]}
```

- `tiles.now` is the last `window_h` hours, `prev` the window before it; `spark` is 24 hourly points over `now`. `failed` counts rows whose status is not settled, refused, batch-call or reserved; `refused` counts refused rows. Latency is `t_end - t` over rows with both.
- `hourly` covers the last 7 days, one row per hour and model with any request. `by_model` covers the current cycle. `records` are the newest 200 rows. `daily` covers the last 366 days, days with no request omitted.
- `tokens` is input plus output plus cache read plus both cache writes.

## routes

Pushed by the producer: the calls of Claude subagents and Codex runs over the last 24 hours. Events are merged by `id`, so a push may repeat earlier events.

```json
{"v":1,"at":"2026-11-17T08:00:00Z","source":"workstation",
 "events":[
  {"id":"claude:a0a013094295beecb","t":"2026-11-17T06:43:26Z","caller":"delegate","route":"claude","model":"claude-opus-5-5","ok":true,"tool_calls":54},
  {"id":"codex:01a1b255-85ee-7dd0-a832-fb7a6b17bb34","t":"2026-11-17T05:00:00Z","caller":"delegate","route":"codex","model":"gpt-6-sol","ok":true,"latency_ms":412000}]}
```

`ok` is false for an agent or run that ended in an error, or null when that cannot be told.

## router (pulled by the add-on)

`GET <router_url>/routes?since=<unix seconds>` on the model router, inside Home Assistant's network. The router keeps the last 2000 calls in memory (lost on restart) and returns those at or after `since`.

```json
{"v":1,"at":"2026-11-17T08:00:00Z","capacity":2000,
 "events":[
  {"id":"r-1731830400-17","t":"2026-11-17T07:59:58Z","caller":"voice","requested":"bonsai","route":"workstation","model":"bonsai","ok":true,"status":200,"latency_ms":820,"input_tokens":1200,"output_tokens":40},
  {"id":"r-1731830400-18","t":"2026-11-17T07:59:59Z","caller":"background","requested":"job:coding","route":"openrouter","model":"nvidia/nemotron-3-ultra-550b-a55b:free","ok":false,"status":429,"latency_ms":300,"error":"rate limited"}]}
```

- `caller` is `voice` or `background`; `requested` is the model or `job:<labels>` the caller asked for; `route` is the local host name the router uses or the cloud provider id; `model` is what served it. `error` is a short reason, never a body.
- The add-on polls every 15 seconds while a page is open and every 60 seconds otherwise, keeping 24 hours.

## Providers and harness (added 2026-11-17, Lewis: "You can adapt other useful views to our data as well.")

Two more views and three more pulled feeds. None is pushed. All are pulled by the add-on, so they have no `v` and `at`: the add-on stamps the time it last read each one, and that is the age `/api/feeds` reports.

- Providers: one row per route, each local host and each cloud provider. Requests, success rate and median latency over the chosen window come from the `router` feed; the strip of the last 30 calls is the newest 30 `router` events of that route (green ok, red failed, gray unknown); today's usage against the daily limits comes from `cloud` (providers) and `health` (host slots); models in backoff come from `cloud`; the host state (ready, down, ceded) comes from `health`.
- Agent harness (Health): Claude Code and Codex pass rate and the regressed state, from the Agent Harness Performance Tracker's Home Assistant entities, source `harness`.

### cloud

`GET <router_url>/cloud` on the router, polled on the same cadence as `/routes`. Fixture `fixtures/cloud.json`. Fields the page reads: `providers.<id>` with `requests_today`, `tokens_today`, `request_limit` (a number, `"per model"` or null), `backoff_until` (unix seconds or null), `backoff_reason`, `credential_refused`, and `quotas[]` (`limits` and `remaining` keyed `rpd`, `rpm`, `tpd`, ...); `models.<provider/model>` with `backoff_until`, `backoff_why`, `routable`. Read from `router.py` `CloudRouter.state()` and `cloud_limits.py` `CloudLimits.snapshot()`.

### health

`GET <router_url>/health`, same cadence. Fixture `fixtures/health.json`. Fields the page reads: `voice_live`, `voice_host`, `waiting`, `hosts[]` with `name`, `ready`, `gate_up`, `swap_up` (true, false or null when not known), `voice` and `background` (calls in flight), `committed` and `slots_committed` (context tokens committed), `capacity` (the context size, n_ctx), `slots_busy`, `ceded` (the swap-group peer holding the card, or null), and `cloud` (`providers_enabled`, `requests_today`, `models_backing_off`). Host state: ceded when `ceded` names a peer, else ready when `ready` is true, else down when `ready`, `gate_up` or `swap_up` is false, else unknown. `fixtures/live-health.json` and `fixtures/live-cloud.json` are the live router's answers (2026-11-17, models trimmed to 25) and are accepted as they are. Read from `router.py` `LocalRouter.state()`.

### harness

Read every 5 minutes through Home Assistant's Core API behind the Supervisor proxy (`http://supervisor/core/api`, `SUPERVISOR_TOKEN`, `homeassistant_api: true`). The entities are matched by integration: `POST /template` with `{{ integration_entities('agent_harness_performance_tracker') | tojson }}` gives the tracker's entity ids, `GET /states` their states. An agent is the id's text between the domain and the suffix (`claude_code_on_workstation`); `binary_sensor.<agent>_harness_regressed` is the regressed state (`on`, `off`), `sensor.<agent>_window_success_rate` and `sensor.<agent>_success_rate` the pass rates in percent. A state of `unavailable` or `unknown`, or no token, is shown as unavailable. Fixtures `fixtures/ha-entities.json` and `fixtures/ha-states.json`.

## proxy and proxy_usage (pulled from the model proxy)

Read from the CLIProxyAPI add-on's management API at `<cliproxy_url>/v8/management` with `Authorization: Bearer <cliproxy_management_key>`. The proxy answers only loopback and the add-on network (172.30.32.0/23) and bans an address for 30 minutes after five refused keys, so a 401 or 403 stops every proxy read until the add-on restarts. Like the other pulled feeds, the add-on stamps `at` with the time it read them. `fixtures/proxy-credentials.json` and `fixtures/proxy-usage-queue.json` are the proxy's answers; `fixtures/proxy-feeds.json` is what the add-on makes of them, which the tests check and the page check draws.

### proxy

`GET /credentials` on the router's cadence. The answer is `{"observed_at", "files": [...]}`; each entry is reduced to:

```json
{"id":"codex-main.json","auth_index":"a1","provider":"codex","label":"main@example.com","email":"main@example.com",
 "kind":"subscription","plan":"pro","status":"active","status_message":null,"disabled":false,"unavailable":false,
 "requires_sign_in":false,"priority":10,"next_retry_after":null,
 "pace":{"state":"on_pace","demoted":false,"reason":null,"observed_at":"2026-11-17T07:58:00Z","age_seconds":150,"source":"response",
   "windows":[{"id":"primary","label":"5-hour","used_percent":41,"window_seconds":18000,"resets_at":"2026-11-17T09:55:00Z","elapsed_fraction":0.62,"pace":0.66,"verdict":"ok"}]},
 "affinity":{"sessions":4,"accounts":1,"sockets":1},
 "cooldowns":[{"scope":"credential","model_key":null,"reason":"quota","retry_at":"2026-11-17T10:55:00Z","http_status":429}],
 "models":null,"copilot_quota":null}
```

- `kind` is `subscription` for an OAuth login, `api_key` for an API key, else `other`, from `account_type`. `account` is never read: for an API key it is the key.
- `plan` is the `X-Codex-Plan-Type` quota signal, else the Codex id token's `plan_type`, else null. Nothing else of `quota`, `id_token`, `path` or `name` is kept.
- `pace.state` is one of `on_pace`, `over_pace`, `hold`, `spend`, `limited`, `unknown`, `not_paced` and a window's `verdict` one of `ok`, `over_pace`, `hold`, `spend`, `limited`, `unknown`; anything else reads `unknown`. A number the proxy does not give is null, and the page draws a null `used_percent` as unknown. `pace` or `affinity` is null when the proxy has no such block.
- `models` is the proxy's model routing for the credential, which it gives only for Copilot (`{"routed": [ids], "excluded": [{"id", "reason", "since"}]}`), reduced to `{"routed": [ids], "excluded": [{"id", "reason", "since"}], "catalog": <state or null>}` with at most 200 entries in each list; a routed entry that is not a non-empty string and an excluded entry without an `id` are dropped. It is null when the proxy has no such block. `catalog` is the proxy's state of its Copilot model catalog, passed through when the proxy sends one; the proxy sends none yet, and it gives empty lists both before it has read the catalog and when the catalog routes nothing. The Quota page shows `models routed N, excluded M` on the row, with the catalog state when present, then the routed models and the excluded models with their reasons, each behind a toggle. With no catalog state and both lists empty it shows `catalog not read`.
- `copilot_quota` is GitHub's Copilot quota, which the proxy reads with the credential's grant token and hands on for Copilot only: `{"plan", "sku", "reset_at", "error", "snapshots": {"chat", "completions", "premium_interactions"}}`, each snapshot `{"entitlement", "remaining", "unlimited", "observed_at"}`. The token never leaves the proxy. A snapshot or field the answer lacks is null, and the Quota page shows it as unreadable, never as zero; a zero entitlement is "none on this plan"; `error` replaces the cells with the reason. It is null when the proxy has no such block.
- An entry without an `id` is dropped. Times are RFC 3339 UTC to the second; a time before 1970 (Go's zero time, which the proxy writes for a time it does not know) reads null.

`POST /credentials/quota/read` with `{"id"}` is what the page's Refresh asks for, through `POST /api/proxy/refresh`; a 401 or 403 there is followed by a list read, which tells a refused key (reads stop) from a provider that refused the credential (the row shows the reason).

### proxy_usage

`GET /observability/usage/queue?count=500` every 15 seconds (the proxy keeps a record 60 seconds by default), page after page while a page comes back full, at most 20 pages a round. The read removes the records from the proxy, so what was read is kept even when a later page fails. Each record becomes an event, merged by `id` and kept 24 hours, at most 20,000:

```json
{"id":"e-1","t":"2026-11-17T07:59:58Z","auth_index":"a1","provider":"codex","model":"gpt-6-sol","alias":null,
 "latency_ms":2100,"ttft_ms":400,"input":1200,"output":300,"cache_read":18000,"cache_write":0,
 "failed":false,"status":200,"error":null,"session":"11111111-1111-4111-8111-111111111111",
 "client":"k-14e2c48c","harness":"codex_cli_rs","service_tier":"default","stream":true}
```

- `id` is the record's `execution_id`, else `request_id`, else a hash of its time, credential, model and tokens. A record without a readable `timestamp` is dropped.
- Tokens come from `token_breakdown` (schema 2, whose buckets do not overlap): `input` is the uncached input, `cache_read` and `cache_write` the cached parts, `output` the output total. Without a breakdown the flat `tokens` counts are used.
- `client` is `k-` and the first 8 hex digits of the SHA-256 of the client key; the key itself is never kept. `harness` is the user agent's first product token, lowercased. The client address, the user agent, the access-token hash and the response headers are not kept; `error` is the first 160 characters of a failure's body.

`/api/feeds` gives the newest 5,000 events and `totals` over all stored ones: for `hour` and `day`, `all` and lists `by_credential` (key: auth index), `by_model` and `by_harness`, each with `requests`, `failures`, `input`, `output`, `cache_read`, `cache_write`, `hit_rate` (cache read over input plus cache read and write; null without prompt tokens) and `p50_latency_ms`, the busiest first.

## procedures

The procedure canvas's data: `procedure graph --json` at schema 2, pushed by `procedure console` on the workstation (the watcher) when anything it reads changed, after each act and every 60 s. Unlike the other pushed feeds it carries `schema_version` (2) and `at`, not `v`. See [procedures.json](../fixtures/procedures.json) and the design in ha-management `docs/procedure-canvas.md`.

| Field | Contents |
| --- | --- |
| `schema_version`, `at` | `2`, and when the watcher built it. |
| `watcher` | `{version, seen_at}`: the watcher's version and the time of its last pass. |
| `results` | `{<act seq>: {status, reason, at}}` for the last 200 acts: `status` is `applied` or `refused`, `reason` why or null. The page clears an act's pending state when its seq appears here. |
| `procedures[]` | One per procedure: `name`, `title`, `description`, `path`, `sha256`, `args` (`{<name>: {type, owner, help, choices?}}`, the declared args; the page asks for them before a test, `choices` as a select), `first`, `lock` (the procedure's own), `proposals`, `nodes`, `edges` and `runs` as `procedure graph --json` gives them. |
| `proposals[]` | `id`, `reason`, `by`, `at`, `base_sha256`, `new_sha256`, `diff`, `path` and `touches_locked`, the step ids of locked blocks the proposal changes (a list, possibly empty). |
| `nodes[]` | `id`, `title`, `kind`, `hash` (the block hash; null only on the `done` node), `toml` (the step's text), `lock` (`{locked, by, at, act, changed}` or null: `changed` marks a locked block whose hash moved), `disabled` (true or false), `pin` (`{at, from_run, stale}` or null, no values), `last` (`{run, status, exit, duration_ms, at}`: the newest test-run record of the step, or null), and the step fields of schema 1. |
| `edges[]` | `{from, to, when}`; `when` is `ok`, a condition, `fail`, `fail-stops` or `await-lewis`. |

## procedure-runs

Pushed by the same watcher every 2 s while a test run or a real run is active, else with each `procedures` push. Every active test or real run, and the five newest finished test runs per procedure, each with its events. See [procedure-runs.json](../fixtures/procedure-runs.json). `schema_version` is 1, with `at`. The watcher passes step records through the extraction scrubber before it pushes them, cuts each text field to 4 KiB and stderr to its last 80 lines; the add-on refuses a feed that is over either.

| Field | Contents |
| --- | --- |
| `runs[]` | `id`, `procedure`, `mode` (`test` or `real`), `status`, `current` (the step now), `args`, `started_at`, `updated_at` and `events`. A real run may carry no events. |
| `events[]` | `seq` (increasing within the run), `t`, `event` (`run-start`, `step-start`, `step-end`, `gate-wait`, `run-end`) and, by event: `step`; `stage` and `stages` (`step-end`); `expected_ms` (`step-start`, null when unknown); `source` (`live`, `faked`, `pinned`, `disabled` or `gate`), `status`, `input`, `outputs`, `exit`, `duration_ms`, `stderr` and `edge` (`{to, when}` or null) on `step-end`; `question` (the oracle question id) on `gate-wait`. |

## Procedure endpoints

The add-on option `owner_user_id` is the Home Assistant user id of the owner (Settings, People, the user's id; Home Assistant sends it as `X-Remote-User-Id` on every ingress request). Only that user may change procedures. Empty, the default, allows no one: the routes below answer 403.

| Endpoint | Access and body |
| --- | --- |
| `POST /api/procedure/act` | Home Assistant ingress, and `X-Remote-User-Id` equal to `owner_user_id`; any other request gets 403 before its body is read. Body `{op, procedure, step?, base?, args?, key?}`. The ops and their fields: `lock` (`step`, `base`: the block hash the page showed), `lock-all` (`base`: `{step: hash}`), `unlock`, `disable`, `enable`, `unpin` (`step`), `pin` (`step`, `args.from_run`), `accept` and `reject` (`args.proposal`, `base`: the proposal's `base_sha256`), `test` (`args.mode` of `full`, `only`, `to` or `from`, and `step` for the last three, with the procedure's args beside it as `args.<name>`, each non-empty text of at most 300 bytes, declared in the feed's `args`, and one of its `choices` when it has them) and `cancel-test` (`args.run`). The procedure, each step and the proposal must be in the current `procedures` feed, else 400 naming the field. `key` is optional, 32 lowercase hexadecimal digits: a repeat of the same act with the same key returns the first act, a different act under it gets 409, so the page can resend from its outbox. 201 returns the saved act `{seq, t, ha_user, op, ...}`. |
| `GET /api/procedure/inbox?after=<seq>` | Addresses in `push_sources`. Returns `{"v":1,"items":[...]}` with the acts whose `seq` is above `after`, oldest first. Acts are kept until pruned by hand, about 200 bytes each; the watcher keeps its own cursor. They are in `/data/procedure/inbox.jsonl`. |
| `GET /api/procedure/run?id=<run>&after=<seq>` | Any reader of the page. The run's events with `seq` above `after`, from the stored `procedure-runs` feed: `{id, procedure, mode, status, current, updated_at, last_seq, events}`. 404 for an unknown run. |
| `POST /api/procedure/layout` | Home Assistant ingress and the owner, as for acts. Body `{procedure, mode, direction, positions}`: `mode` is `auto`, `h` or `v`, `direction` is `h` or `v`, and `positions` is `{step: [x, y]}` for that direction. Positions snap to the 20 px grid, and positions of steps the procedure's feed no longer has are dropped from both directions. The procedure must be in the feed. Saved in `/data/procedure/layouts.json` as `{"schema_version":1,"procedures":{<name>:{"mode","h","v","at"}}}` and served in `GET /api/feeds` as `procedure.layouts`. Returns the saved entry. |

The act inbox is the console's record of what the owner clicked: the watcher pulls it, applies each act and reports the result in the `procedures` feed's `results`. Gate answers go through `POST /api/oracle/answer`, never through this inbox.
