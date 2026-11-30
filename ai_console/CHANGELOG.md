# Changelog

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

- Run the command: a question that asks Lewis to run one command on the workstation shows the command, who it runs as (the configured user, or root with a passkey) and a Copy button, with Run the command and Not now as its options. Run the command sends the plain answer; the oracle CLI runs only the command it stored, never text from the page. A root run opens the approval page in a popup and sends no answer from the console.
- While the command runs the question stays among the current ones and says it is running on the workstation since when. A finished run shows a pill: Succeeded or Failed by its exit code, Rejected when the passkey was declined (nothing ran), or Not run when the request was refused, with the exit, duration, finish time, the reason and the last lines of output. The projects feed's question rows are checked for the `run` object's fields.

## 0.9.1

- Waiting on Lewis counts the questions the feed has open or deferred, each once. A waiting step counts only through the open question its title names and is listed under it; a waiting step or a waiting project that names no open question no longer counts. Blocked steps are listed apart under Blocked with their notes and are not counted as waiting on Lewis. With the live feed of 2026-11-29 the card read 28 waiting for 6 open questions; it now reads 6.
- A question whose answer is on its way still counts on Waiting on Lewis and on its project card until the oracle CLI records the answer, and says the answer is syncing; it no longer drops out of those counts while the Questions page and the Overview still count it.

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
- Done lists finished and cancelled work apart; a cancelled project and a cancelled step say who cancelled them and why. A cancelled step no longer counts as work and never waits on Lewis.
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

- Projects shows blocked steps and projects with the reason, counts them in the Waiting on Lewis card, and shows a done project's completion summary.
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
