# Changelog

## 0.30.1 - 2026-12-27

- Usage gives every model its own color when a new one arrives, such as Claude Opus 5.6 and Sonnet 5.6: a model that left the reading gives its color up, and models past the palette are dim. Before, new models all took the last color once older ones had filled the palette.
- A model with tokens and no booked charge says so on the charges card.
- Chart labels fit the width they have: the days under Tokens by model shorten on a phone instead of overlapping, and the caller and route names on Routing are no longer cut off.
- Quota readings whose used and remaining shares add up to 100 only after rounding are accepted instead of refused.

## 0.30.0 - 2026-12-22

- A new install shows an administrator a setup card that lists the addresses refused so far with an Allow button, makes the signed-in user the owner, and creates service tokens that are shown once. Existing installs do not show it.
- The option description and documentation name every feed that `push_sources` covers.

## 0.29.0

- A service ask takes any host name of lowercase letters, digits, `.`, `_` and `-`; the oracle CLI decides which hosts its templates reach.
- Keep the last good reading when charge components disagree with the cycle or request total.
- Keep API credits visible on the Quotas page when the model proxy is off, lacks a key or has yet to report.
- Stalled steps show when the broker accepted the notice or why the owner could not be notified.
- Filter projects by status and search across cards and steps. The shared theme distinguishes active work, dependencies, hard blocks and skipped steps, with separate burn colors for Codex, Claude and Antigravity.
- Hide resolved questions after seven days. Keep unfinished actions visible and move delivery errors for older decisions to Earlier delivery notices.
- Review pushes with their findings in Recent reviews and follow advisories in Security Watch. All open includes pending fix requests. Older links still work.
- Browse registered models by account in Request Tester. See login, harness and usage restrictions before sending a request.
- Show cloud provider calls alongside quota and availability. API budget views show usage-priced charges, amounts booked at reserve, unclassified charges, balance adjustments, and active reservations.
- Documentation and the option description name the owner instead of a person, and the screenshots are retaken from the fixture driver.

## 0.28.0

- Review past runs and saved versions on the procedure canvas, preview child workflows and labeled branches, and edit block layout and failure handling.
- Browse historical Security Watch findings. Active review totals count repositories with review coverage.
- Tolerate a publisher that has not sent its first feed during the Console startup checks.

- A service can ask the owner a question from a fixed template: `POST /api/oracle/ask` with `Authorization: Bearer <token>` from the new option `service_tokens` (`name=token` entries). The body names `gpu-driver-upgrade` or `gpu-driver-reload` with params that are checked before saving (the one GPU host the templates reach, nvidia package names, version strings, a key), never question or command text. The item joins the oracle inbox as `kind: "ask"` under the token's name, and the oracle CLI files the template's run question. Without a token, or with another one, the request gets 401; a token answers and controls nothing. The console takes an ask only once the oracle CLI's feed lists the `ask` capability. Package names are hyphen-separated words that end in a letter or digit (a dotted version only as a whole word), so none is an apt action, and a service with 10 undecided asks gets 429 for another.

## 0.27.0

- The data path of the procedure canvas. The new option `owner_user_id` names the one Home Assistant user who may change procedures; `POST /api/procedure/act` and `POST /api/procedure/layout` take a request only through ingress with that user in `X-Remote-User-Id`, else 403. The owner's acts are kept with their `ha_user` in `/data/procedure/inbox.jsonl` and read by the procedure watcher at `GET /api/procedure/inbox?after=<seq>` (`push_sources`). The `procedures` and `procedure-runs` feeds are pushed, validated and shown in `GET /api/feeds`; `GET /api/procedure/run` serves a run's newer events; saved layouts are served as `procedure.layouts`.
- The procedure canvas, Projects > Procedures: one procedure's step graph as blocks with connector handles, drawn from the `procedures` feed. Lock, Unlock, Relock (a block changed after it was locked shows red), Lock all, Disable, Enable, Pin output, Unpin, Accept and Reject of a proposal, and the test runs (full, one block, to here, from here, cancel) each send one act to `POST /api/procedure/act`; the act waits in the page's outbox, resent with the same key, and the block shows pending until the feed's `results` holds its seq, with a refusal's reason shown. The run shown replays its events from `procedure-runs` on load and, while active, reads `GET /api/procedure/run` every second and animates each step: the running block's bar over its expected time, the status dot, a packet along the edge taken, and the Approval card for a waiting gate, whose answer posts to `api/oracle/answer`. The side panel shows the step's TOML, its last input, output, exit, duration and stderr, and the run's log. Blocks drag on a 20 px grid; Auto-arrange, Auto, Horizontal and Vertical (Auto turns vertical when the stages do not fit the canvas at 80% zoom) are saved per procedure with `POST /api/procedure/layout`; zoom, Fit, Hide panel and the stretched height are kept per browser. The two procedure feeds have Cadence rows and freshness dots on the Projects tab.
- The new option `check_user_ids` lists Home Assistant users who may run procedure tests and change nothing else, so a live check can open the console through ingress as its own non-admin user. Their `test` acts, in any mode, land under their own `ha_user`; any other act op, a layout, an oracle answer or control, and every model proxy or review write get 403 saying the user is a check user. The owner keeps every op. Default empty.
- An open page no longer keeps running old code after an update: `GET /api/feeds` names the build (a hash of the page's embedded assets, also carried in the page), and a page that reads another build than its own reloads, once per build. While a field has focus or typed text, or a test's args form is open, it keeps the input, shows "A new version is live" with a Reload button, and reloads on the first poll after.
- On a phone, dragging a procedure block by its header no longer also swipes to another page: a touch gesture that starts on the canvas's blocks or its stretch bar, or on any element marked `data-no-swipe`, is left to that element.
- A test of a procedure that takes args asks for them first, in a small form above the canvas prefilled from the procedure's newest run that has them, and sends them beside the mode on the `test` act (`args.<name>`). A procedure without args starts its test at once. The form scrolls into view when it opens and puts the cursor in its first empty field, so it is not left off screen on a phone or after a block's test button. The act route takes each such arg as non-empty text of at most 300 bytes, named among the procedure's declared args in the current `procedures` feed, else 400 naming it; the feed's `args` is checked as `{<name>: {type, help}}`.
- A procedure arg that declares `choices` (estate-scan's `fresh`: yes or no) is a select in the test's args form, preselected from the newest run only when that run's value is listed, else empty so Start waits for a pick. The `procedures` feed's `args` takes an optional `choices`, a non-empty list of strings, and the act route refuses a `test` act whose value is not among them with 400 naming the arg, the list and the value.
- A `test` act must carry every arg the procedure declares in the current `procedures` feed (non-empty, within its choices); a missing one is 400 naming `args.<name>`. The page always sends the whole args form, so the watcher no longer needs to fill a gap from the newest run. The form still prefills from the newest run.

## 0.24.1

- A step waiting for a pending or running step is drawn as ordinary order, not in red as blocked. A step waiting for a blocked or cancelled step, which may never start, is drawn blocked and named on its card and under Blocked on the waiting card, so the card and its step list agree.

## 0.24.0

- The theme toggle cycles dark, light and Home Assistant default (airgap-theme 1.3.1). Default shows the console in Home Assistant's colors and body font, following the Home Assistant theme around the ingress panel. Light-mode cyan reaches 4.5:1 contrast.

## 0.23.3

- The project cards flow in two independent columns: each card sits under the card above it in its column at the normal gap, and the next card in priority order goes under the shorter column, so a short card beside a long expanded one no longer leaves a tall gap. The cards stay in priority order for the keyboard, reflow when a card expands, collapses or the window resizes, and stack in one column below 1100 px.

## 0.23.2

- A model chip on a project card is one line like a worker chip: the model and its state never wrap, the role truncates with an ellipsis, and the full model, role and state are the chip's tooltip.

## 0.23.1

- A worker chip on a project card is one line at any width: its kind ("Claude session") never wraps or breaks, the step text truncates with an ellipsis, and the state ("working") stays at the end. The full step title is the chip's tooltip. A model chip's name no longer breaks mid-word either; its role still wraps.

## 0.23.0

- A running step whose worker's own log the oracle read shows "Last activity <n> min ago (<log>)", such as `claude-agent log`, so a step worked for hours without a card update reads as worked rather than stalled. The working pill takes the later of the owner's last touch and that activity against the two-hour stall span, as the oracle does. An oracle that sends no activity shows no line and keeps the touch rule.

## 0.22.1

- The README's examples match the app: the health reply names the current version and the feed list includes `antigravity`. The screenshots are retaken, and the stale phone images in `docs/` are gone.

## 0.22.0

- A card shows a pill for each step an agent is working now, in the Models row's look: the worker's kind (any kind the feed sends, so a new kind still shows) and the step. A running step with no recorded worker reads "Running". A step counts as worked only while it runs, its worker is not stalled and, when the feed says when it was last touched, that was within the oracle's two-hour stall span. The pills replace the "Running · <step>" lines.
- A model set to "working" reads "idle" on a card with no step being worked now: the state is set by hand and nothing cleared it, so active cards with no work in progress showed a working pill.

## 0.21.0

- On Providers, Quotas is the first page and opens with the tab; Model hosts is second. A bare `#providers` link opens Quotas; `#providers/hosts`, `#providers/quotas` and an old `#quota` link still open their pages.

## 0.20.0

- Usage opens with Codex subscription windows above the existing API usage metrics. The card shows the reported percentage and reset for each window and labels unavailable or stale readings.

## 0.19.0

- On a touch screen, a one-finger swipe left opens the open tab's next page and a swipe right its previous one, as a tap on the page's button would, with no wrap past the first or last page. A mostly vertical gesture still scrolls, and a swipe that starts in a text field, select, slider or anything that scrolls sideways is left to it. A mouse drag is unchanged, and the browser no longer takes a sideways swipe on the page as back or forward.

## 0.18.0

- Each project step shows the worker state the oracle derived for it (blocked, ready, running, stalled, done, cancelled). A stalled step, a running one whose owner has been silent past the oracle's idle alarm, is marked with the time its idle spell began.
- A project card with stalled steps carries a flag with their count. An oracle that sends no worker states shows none of this.

## 0.17.0

- The Overview page is gone from every tab. A tab opens on its first page, and an old `#<tab>/overview` link opens that page too.
- Each page's line of live figures, the cyan line its Overview card showed, is now at the top of the page itself, under the page row. It follows each feeds reading and is absent until its feed has arrived. Pages that had no such line show none.
- The API spend for the billing cycle moves to the top of Usage, Calls and cost, and the four review tiles to the top of Security, Pushes and findings.

## 0.16.1

- A note the oracle could not deliver that later reached its session another way (typed or sent into it) says "Note was delivered by hand to <session> at <time>" on its card instead of "was undeliverable", and is not shown as a failure. It needs an oracle CLI that reports `delivered_by_hand`; an older CLI never sends it.

## 0.16.0

- See which work a project step is waiting for. Completed prerequisites show under "After"; unmet prerequisites show under "Waiting for" with their current status. The step keeps its own status badge.

## 0.15.1

- Coming back to the page after it was hidden no longer calls every source late. Every age on the page is the source's age when the add-on last answered, plus at most one poll of the page's own wait; while the page's reading is more than 40 seconds old, one line says how old it is.
- An HTTP 401 from the add-on is retried after 1, 2 and 4 seconds before the page says the add-on did not answer, since Home Assistant renews the ingress session just after the app comes back. A poll waits for a scheduled retry. A 401 that persists is still reported, with the age of the reading; a failed first load says nothing was read yet.

## 0.15.0

- Native Antigravity subscription readings have an independent feed, preserving Claude and Codex usage. Projects shows each measured weekly quota group; Plan windows and Quotas show weekly and five-hour readings with the existing bars.
- Unknown resets stay unknown, including the native 1970 sentinel. Daily burn and project demand are explicitly unavailable for native quota groups; no overall quota or plan tier is inferred.

## 0.14.0

- Waiting headings and badges use the signed-in Home Assistant user's display name. Direct LAN access and an ingress session without a display name say "Waiting on you".
- Waiting steps use the feed's question reference when supplied, with title matching for older feeds. Recorded names and step titles stay unchanged.

## 0.13.0

- Daily burn shows an estimate before 24 hours of history exists, labelled with the hours it rests on ("Estimate: 6% per day from 12 h of history"), and a measurement only over a full day. A new cycle's single reading shows an average since the weekly reset, and a plan with too little history reads "Collecting samples". Needs an oracle CLI that sends `burn_basis`; an older CLI's feed shows as before.

## 0.12.0

- Review learnings show an optional plain-English description, with technical rule text under details. The description is searchable and editable on candidates.

## 0.11.0

- Steps can show a short plain-English label. Expand the step list and open Details to see the original title and any blocked reason for a labeled step.

- Project Cards put running work first and mark it In Progress with a green card border. Running and blocked summaries stay visible when the detailed step list is collapsed.

- Project steps show their recorded worker and its ID. Cards list the worker kinds assigned to their open steps.

## 0.10.2

- Reloading the page discards old Halt requests left in browser storage and retries the controls the current page supports.
- Released step cancellations show their original step position when the feed supplies it.
- Cards display the reason recorded when their state was set by hand.

## 0.10.1

- A root run's Run the command is now a link that opens the approval page in a new tab, where the passkey prompt starts. The popup it opened before was dropped by the Home Assistant Companion app's webview, so the click did nothing there.

## 0.10.0

- Run the command: a question that asks the owner to run one command on the workstation shows the command, who it runs as (the configured user, or root with a passkey) and a Copy button, with Run the command and Not now as its options. Run the command sends the plain answer; the oracle CLI runs only the command it stored, never text from the page. A root run opens the approval page in a popup and sends no answer from the console.
- While the command runs the question stays among the current ones and says it is running on the workstation since when. A finished run shows a pill: Succeeded or Failed by its exit code, Rejected when the passkey was declined (nothing ran), or Not run when the request was refused, with the exit, duration, finish time, the reason and the last lines of output. The projects feed's question rows are checked for the `run` object's fields.

## 0.9.1

- Waiting on you counts the questions the feed has open or deferred, each once. A waiting step counts only through the open question its title names and is listed under it; a waiting step or a waiting project that names no open question no longer counts. Blocked steps are listed apart under Blocked with their notes and are not counted as waiting on you. With the live feed of 2026-11-29 the card read 28 waiting for 6 open questions; it now reads 6.
- A question whose answer is on its way still counts on Waiting on you and on its project card until the oracle CLI records the answer, and says the answer is syncing; it no longer drops out of those counts while the Questions page and the Overview still count it.

## 0.9.0

- One row of six tabs replaces the three rows: Projects, Usage, Proxy, Providers, Security and Health. Under the tab row each tab has its pages as an underlined row, and every page the console had is on one of them: Projects has Cards and Questions; Usage has Calls and cost (was Usage) and Plan windows (was Plans); Proxy has Routing (was Routes), Proxy traffic (was Proxy usage), Client keys, Proxy settings (was Config), Logs and Request tester; Providers has Model hosts (was Providers), Quotas (was Quota), Logins (was Accounts) and API keys; Security has Pushes and findings, Security watch, Scanners, Review rules and Review learnings (the Reviews pages); Health has Agent harness and Training-data drift, which were cards on Plans.
- Each tab opens on Overview: a short summary and a jump card for each of its other pages, with a line of live figures where its feed has arrived. Switching tab opens its Overview. The API spend for the billing cycle (spent, reserved for running jobs, left, budget) moves from the header to Usage, Overview, and the four review tiles from above every Reviews page to Security, Overview.
- The feed ages above the tabs become a freshness strip on each tab, for the feeds that tab uses: a dot and an age bar per feed, the bar the age over the feed's late threshold, green while on time, amber once past it, red when the source failed (an error, calls stopped after a refused key, or a clock dated ahead). The tooltip gives the source, the age, the interval and why.
- Each feed's interval, its late threshold, when a reading inside it is stale and what an error on it means come from one table, the Cadence table in docs/feeds.md, which the page's own table is tested against; every staleness mark on the page reads it, the strips, the notice, the plan and login cards and the drift card alike. The workstation's quota, meter and routes are due every ten minutes, as `delegate-ai-console-feed.timer` sends them, and late after twenty; a plan window's reading is marked old at the same twenty minutes. The drift feed reads late at one hour, the same age that marks its card Stale.
- Each page declares the feeds it reads, and a tab's freshness strip and the tabs the notice names come from those declarations, so Routing's strip shows the hosts and cloud limits it names its routes from.
- A late or failing source is said once, in a notice in the header that names the source, its reason or age, and the tab that uses it. So is an unset `cliproxy_management_key` or `review_token`, as one line per option and no failure: `/api/feeds` serves its feeds as `unconfigured` with the option's name, not as an error, their dots stay neutral, and the pages that need it say only that they are not called. The banners that repeated them above the views (router unreachable, proxy stopped or unreadable, a key or token not set, forge-review unreadable, the projects feed's error, the add-on not answering) are gone.
- Each pulled source (the router, the proxy's credentials, the proxy's usage queue, forge-review, Home Assistant) is read on its own thread, so one that hangs until its timeout no longer delays the others or makes their feeds read late.
- The API-key upstreams move from Config to their own page, Providers, API keys; Proxy settings links to it. Each still saves its own section of the proxy configuration.
- The URL hash holds the tab and the page (`#providers/quotas`), so a reload opens the same place. A page's old name (`#quota`, `?project=<id>#questions`) still opens it and is rewritten to the new form.
- `GET /health` answers `{"ready": true, "version": "<add-on version>", "schema": null}` without a token, for the estate's health checks; `/healthz` stays.

## 0.8.2

- A Routes line whose calls carry no result (the pushed Claude subagent and Codex calls often cannot tell) shows how many have no reported result, and says so when none do, instead of 0 succeeded and 0 failed.

## 0.8.1

- Hover or focus a line or a ✕ count on the Routes chart and the tooltip says in words what happened: which caller sent how many calls to which route, how many succeeded and failed, and for each failure (newest three) what was asked for, the route and model that failed, the reason first (rate limited, model not found, timed out, the provider refused the key, a server error, or the router's own error) with its HTTP code, and whether the same caller's next call for it succeeded within two minutes. Every tooltip had shown `[object HTMLDivElement]` in place of its rows; they show their rows again.

## 0.8.0

- Burn to finish says what it rests on: measured from finished steps of the same kind, the orchestrator's estimate, or the oracle CLI's no-history default, with how many open steps take the default per plan. A plan with no history reads "no history", a card with nothing open "nothing left", and a zero from an older CLI "no estimate", never a 0% that reads as measured. A step's tooltip gives its kind and figure. The projects feed takes the `default` basis, `open_steps`, `default_steps`, and each step's `kind` and `burn`; install this console before the oracle CLI that sends them.
- The Plans page shows the training-data drift check's last result (`tracegen drift`'s `drift-last.json`) from a new pushed feed, `drift`: current, drift with the counts and first entries, a failed check with its error, or a missing report with the reason, and Stale when the check is more than 26 hours old or the feed more than an hour old.
- The Quota page lists each Copilot login's routed models by name, beside its excluded models and why, each behind its own toggle. The proxy feed's `models.routed` is now the list of model ids, not a count.
- The sidebar panel, the page title and the header read AI Console, and the read-only notice says to open AI Console through Home Assistant.
- Work that is no longer wanted can be cancelled from the Projects page: each card has Cancel project and each step that is not done has Cancel. Each asks once in the page and takes an optional one-line reason (at most 200 characters), and goes through the inbox like the other controls, with its outcome on the card. A cancel closes the card or step and halts nothing: the oracle CLI sends the session that owns the card one stop notice, and when it cannot, the card still closes, and its Done row, or the cancelled step for a step cancel, says why the notice was not sent.
- The Projects page no longer has a Halt button: no hook enforces a halt, so the button promised what nothing did. Pause, Resume and Note stay.
- Done lists finished and cancelled work apart; a cancelled project and a cancelled step say who cancelled them and why. A cancelled step no longer counts as work and never waits on you.
- The console offers a cancel only when the oracle CLI says it takes one: the projects feed's `capabilities` lists `cancel`. With a CLI that does not, the page shows no Cancel buttons and the server refuses a cancel with the reason.
- A step cancel names the step by its position and its title, so a plan that repeats a title cancels the step that was clicked.
- A cancel applies only to the card that was on the page when Confirm was pressed: its id, kind, owner and plan, registered cards' step titles included. If any of them has changed since, the cancel is refused with a reason that names what changed, and the card shows as it is now.
- A cancel that stops holding is never silent: when a later plan call of the card's session undoes it, its outcome on the card becomes "stopped holding" with the reason, and the card lists the cancel that stopped holding. Plan calls whose results the oracle CLI did not recognize show on the card, and on its Done row, with the agent and version.
- The projects feed takes `outcome`, `cancel` and `released` on done rows, `released` and `unrecognized` on cards, a `cancelled` step with its `cancel`, an applied inbox outcome with a reason, a cancel's `notice`, `unrecognized` on done rows and the `stopped_holding` outcome; every card's view has a plan revision. Install this console before the oracle CLI that sends them.

## 0.7.3

- The Quota page shows a Copilot credential's GitHub quota: chat, completions and premium requests as used of the limit, with the reset date. A zero limit reads "none on this plan", a number GitHub did not give reads unreadable with a hatched bar, never zero, and a failed read shows its reason in place of the numbers.

## 0.7.2

- Deleting a path instruction or a scanner rule, removing a subscription credential and revoking a client key ask in the page: the first click shows the question with Confirm and Cancel, and only Confirm sends the request. Cancel, or ten seconds without an answer, puts the button back. In some embedded views of Home Assistant's ingress iframe the browser's own confirm dialog never shows, and these actions waited on "Working…" without sending anything.

## 0.7.1

- The Reviews tab's push detail has a Blast radius view of forge-review's context pack for the push, its state on the chip. A pending pack says so, with the last failure and attempts while it is retried; a failed one shows its reason and attempts; a ready one lists its changed symbols (name, change kind, location), its entries (path and lines, kind, why, tokens), the tokens used against the budget, what the budget left out and the files not read, and opens the Markdown prompt reviewers load. The add-on forwards forge-review's two blast routes read only, as it does a push's detail.

## 0.7.0

- A Reviews tab after Providers shows forge-review, the code review service: summary tiles (blocking findings, minor findings recorded, learnings to approve, security watch) and five pages under a Reviews bar. Pushes lists each push with its gate outcome (passed, blocked, waived, skipped, incomplete with its reasons, untriaged) and opens its findings with triage notes, dropped noise and each tool's raw output; a finding off the changed lines is marked context and never blocks. The Blocking tile counts the gate's own blocking findings. Learnings, Rules (path instructions and repo settings), Security watch and Scanners edit what forge-review keeps; a page forge-review does not offer yet says so.
- New options `review_url` and `review_token`. The add-on reads forge-review on the router's cadence into a `reviews` feed and forwards the tab's reads and writes with the console's own token, which never reaches the page, a log line or `/data`. A token forge-review does not know (401) stops the review calls until restart; at most four calls are in flight, and another is refused at once. Writes need Home Assistant ingress, as the Proxy pages' do.

## 0.6.0

- Projects shows blocked steps and projects with the reason, counts them in the Waiting on you card, and shows a done project's completion summary.
- The console works out whether each oracle request is pending from its own record and the oracle's ledger, and saves the board and the record together, so a restored backup or a refused feed no longer shows a stale state.
- A click goes into a small outbox in the browser and is resent with the same key until the console confirms it, so a lost reply, a second click or a reload records it once. A refused request shows its reason on the card.
- The console uses airgap-theme 1.2.1, whose scan sweep costs no GPU work while the page is idle.

## 0.5.0

- Projects opens the console with weekly Claude and Codex usage, daily burn, and a priority board with steps, models, open questions and estimated or measured burn to finish.
- Questions groups open, deferred and oracle-answered questions by project, with the morning summary, reasons, corrections and the latest blind profile score.
- Project controls and question answers go into the oracle inbox through Home Assistant ingress. The console shows pending changes until the producer confirms them in the projects feed.

## 0.4.1

- The console uses airgap-theme 1.2.0 for rounded, glowing bars. Quota marks attention in amber, failures in red and unknown readings with hatching. Proxy usage shows request and token splits.

## 0.4.0

- The Proxy section brings Accounts, Client keys, Config, Logs and Request tester alongside Quota and Proxy usage. Subscription login supports callback paste-back and device codes, and config edits use a versioned, masked YAML view.
- Proxy writes, including quota refresh and test requests, require Home Assistant ingress. The LAN pages show read-only controls with the reason.

## 0.3.0

- Two pages for the CLIProxyAPI model proxy, read from its v8 management API by the add-on's own server. Quota shows each provider's pooled binding limit, pace, next reset and where new traffic goes, and each credential's windows with a pace tick, reading age, pinned sessions, sockets, cache use, cooldowns and a Refresh button. Proxy usage shows the drained usage history over the last hour and day by credential, model and client harness. Emails are masked until shown; an unknown reading is drawn as unknown.
- New options `cliproxy_url` and `cliproxy_management_key`. Empty leaves the pages off. The key never reaches the page, a log or `/data`; a refused key stops the proxy reads until restart, so the proxy's ban is never reached.
- The usage queue is drained every 15 seconds into a 24-hour store in `/data/feeds/proxy_usage.json`; a client key is kept only as a short hash.
- `POST /api/proxy/refresh` reads one credential's usage now, JSON only, once per credential per 10 seconds.

## 0.2.1

- The page wears the shared airgap theme (airgap-theme 1.0.0): the animated background, the cards, tabs, badges, bars and tables of the other add-ons, and a light and dark toggle that the theme now owns. The add-on serves the two theme files beside the page, so its content policy allows scripts and styles from its own address. The page's views, controls and data are unchanged; the theme choice is stored under a new key, so it starts dark once.

## 0.2.0

- The request records on Usage and the newest calls on Routes each have a control that collapses the list to its newest 10 rows. Collapsed is the default; expanded shows every record or call the view holds (the old caps of 100 and 50 are gone). The choice is remembered per list in the browser.
- `push_sources` defaults to empty, which accepts no push, and `router_url` is optional and defaults to empty, which pulls no router. Set `push_sources` to the address of the machine that runs the feed commands before pushing. An installation that never set the option must now set it.
- The repository is ready to publish: MIT licence, add-on icon and logo, and neutral example names and addresses in the fixtures, tests and documentation.

## 0.1.3

- The harness strip reads Home Assistant again: the Supervisor token is taken from s6's copy of the container environment when the process environment lacks it, which it does under s6-overlay.
- The Providers view accepts the router's real host state: `voice` and `background` are calls in flight, `committed` and `slots_committed` context tokens, `capacity` the context size, `ready`, `gate_up` and `swap_up` may be null, and `ceded` names the peer holding the card. A host row shows calls in flight and context tokens committed; a host whose readiness is not known reads unknown, not down.

## 0.1.2

- The HTTP server is hyper 1.x (HTTP/1 only) on tokio. The head has a read deadline, a size limit and a header-count limit; two different `Content-Length` values, or a line feed without a carriage return in the head, are refused with 400; the source and size checks run on the parsed head before the body is polled, and a refused sender's body is never read. The body is read under a 4 MiB limit and a deadline. Connections are async with a cap, so stalled clients no longer occupy anything but a socket. A chunked push is answered 411.
- A push that cannot be saved is answered 500 naming the failure, the last good file and reading stay, and the card shows the error. A pulled feed that cannot be saved still shows, with the failure on its card.
- `options.json` that is not a JSON object refuses the start. A stored event file over the 20,000 cap or older than 24 hours comes back capped and trimmed.

## 0.1.1

- A feed or event dated more than 5 minutes ahead of the add-on's clock is refused, naming the field; a feed a little ahead is kept and the header marks it as clock skew. The router pull's `since` comes from the router's own last `at`, never from event times, so a wrong event can no longer stop the pull.
- The HTTP server is the add-on's own, on std: every read has a deadline, a push is checked against `push_sources` and its declared size (403, 411, 413) before any body is read, and a body that stalls gets 408. A slow sender can no longer hold the workers.
- Every field the page reads is validated, in the pulled feeds as well as the pushed ones; a pulled feed that fails validation is an error state and the last good reading stays. On the page each card and view draws on its own, so one that cannot draw shows its error and the rest still draw.
- At most 20,000 events are kept in each of the routes and router stores and `/api/feeds` carries the newest 5,000 of each. A write is a snapshot written outside the store lock, with fsync of the file and its directory; a stored file that cannot be read back at start is named in the log and discarded.
- Feed names such as `constructor` or `__proto__` are plain names on the page. The page makes one request at a time with a 10 second limit.
- An entry in `push_sources` that is not an IP address, or a damaged options file, refuses the start with the entry named. Poll scheduling uses the monotonic clock.

## 0.1.0

- First release: Usage, Plans, Routes and Providers views; the quota, meter and routes push endpoints with a source check, validation and a 4 MiB cap; the router pull for calls, cloud limits and host health; the agent harness strip from Home Assistant.
