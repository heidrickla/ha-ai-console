# Development

Open an issue with the page, expected behavior and observed behavior. Use synthetic or redacted examples; keep credentials, account details, personal feeds and local settings out of issues and screenshots.

## Development

Use the stable Rust toolchain, cargo-nextest, cargo-deny, Node.js and npm. Build and run checks from the repository root:

```sh
cargo fmt --manifest-path ai_console/console/Cargo.toml --check
cargo clippy --locked --manifest-path ai_console/console/Cargo.toml --all-targets -- -D warnings
cargo nextest run --locked --manifest-path ai_console/console/Cargo.toml
cargo deny --manifest-path ai_console/console/Cargo.toml check
npm ci --prefix tools
node tools/page-check.mjs
```

The page checks load each view in jsdom with fixtures. Extend the relevant fixture and check for behavior changes. Run the cross-repository test when changing project controls or the inbox. It needs a Decision Oracle CLI with session records. The fixture uses a temporary home and loopback services. It submits an answer to a closed question and a priority change, syncs again, then removes the local receipts and replays the inbox. Only the priority change should write to the project, once. The regular suite skips this check because the CLI ships separately.

```sh
ORACLE_INTEROP_BIN="$(command -v oracle)" cargo nextest run --locked --manifest-path ai_console/console/Cargo.toml --run-ignored only console_and_oracle_reconcile
```

For a local development install, set `HA_SSH` to the SSH target and run `bash tools/deploy.sh`. It copies the app folder at HEAD to `/local_apps` and reloads the store; then install or update AI Console under Local apps and start it. Supervisor builds the image for the host architecture.

The page wears the shared airgap theme (`ai_console/console/src/web/airgap-theme`, vendored with `theme-sync copy` and served by the add-on beside the page); `theme-sync check ai_console/console/src/web/airgap-theme` confirms the copy. The header's toggle cycles dark (the first-visit mode), light and Home Assistant default, and the browser remembers the choice. `tools/local-demo.mjs` serves a mock router, Home Assistant and model proxy and seeds synthetic history for a local run; set `AI_CONSOLE_EXTRA_PUSH_SOURCES=127.0.0.1` and `AI_CONSOLE_HA_URL` for it.

For local screenshots, build the binary and use the fixture driver. It binds loopback, creates temporary stores and credentials, and stops its child processes when finished:

```sh
cargo build --locked --manifest-path ai_console/console/Cargo.toml
SCREENS=projects CHROME_PATH=google-chrome node tools/management-screenshots.mjs ai_console/console/target/debug/ai-console
```

## Live check after a deploy

After every deploy, check the deployed page in headless Chrome the way it is used on a phone, instead of asking someone to try it:

```sh
npm run live-check --prefix tools                    # http://homeassistant.local:8096, the read-only LAN port
npm run live-check --prefix tools -- --ingress       # through Home Assistant ingress as the check user console-check
npm run live-check --prefix tools -- <base-url> --verbose
```

It needs Google Chrome (`CHROME_PATH` names another binary) and no npm packages. At phone 375x812 and tablet 768x1024 with touch input, and desktop 1280x900, it checks:

1. Every tab and page renders from the live feeds with no console error, failed request, draw error or offline notice, the body no wider than the viewport, the dark theme by default, the page's `data-build` equal to `/api/feeds` `build`, and every feed present without an add-on error.
2. Touch only: a one-finger swipe on the tab head opens the next page and back; a drag on a canvas block header (`.pc-nh`) and on the stage keeps the page.
3. For each procedure that takes args, opened from Run test sequence (the button low on screen) and from a block's test button: the form lies inside the viewport, the cursor is in its first empty field, an arg with `choices` is a select of exactly those plus an empty "Pick one", Start stays disabled until every arg is set, and Cancel closes it with nothing sent. Start is never pressed.
4. With `--ingress`, at the first viewport: the estate-scan `networks` block's "Test this block" with `fresh` = no sends a test act the Console records (201, mode only, the check user's id), the watcher applies it and its run reaches done with those args (followed through `/api/feeds`, up to 5 minutes); and a layout write is refused with 403 naming the check user.
5. At the first viewport: with `/api/feeds` replies rewritten to name another build, the page reloads once at the next poll and then shows the "A new version is live" notice instead of reloading again.

Each check prints one `ok` or `FAIL` line and the run ends with a summary; it exits 0 only when every check passes (1 on a failure, 2 when it could not run). Failure screenshots go to `--shots <dir>`, default a temp dir that is removed when all pass. `--viewport phone,tablet` limits the run.

Every request other than GET or HEAD is answered 403 inside Chrome, except the two writes of check 4. On the LAN port `api/proxy/access` is answered writable inside Chrome so the procedure controls are live, as the owner sees them.

`--ingress` signs in as console-check, a Home Assistant user listed in the add-on's `check_user_ids`: its procedure test acts are accepted and every other write is refused. The session comes from the helper named by `CONSOLE_CHECK_SESSION` (default `~/PersonalProjects/ha-management/tools/console-check-session.sh`), which mints a minutes-long ingress session through the vault broker into a storage-state file in the check's temp dir. The check reads that file and deletes it at once, loads the cookie into Chrome, and never prints it. The base URL is then Home Assistant (default `https://homeassistant.local:8123`, on the host the session's cookie names, its self-signed certificate accepted) plus the ingress path. Not covered: the owner's own session (owner-only writes), iOS Safari and the companion app's webview.

Chrome keeps its profile and temp files in the check's temp dir and leaves nothing behind. When that path is too deep for Chrome's singleton socket (107 bytes), its temp files go in a short dir under `/tmp`, removed at the end.

`--page-from ai_console/console/src/web` serves the page assembled from a local web dir, as `src/page.rs` composes it, against the live feeds. Use it to check page code before a deploy, or to show a check red: with the stage's `data-no-swipe`, the args form's `scrollIntoView` and focus, and the `checkBuild` call removed, the swipe checks fail at tablet, the form checks at every viewport, and the build reload. With Start sending no args, the `--ingress` act check fails on the recorded act.

## Commits

Use Conventional Commit subjects such as `fix(page): preserve an answer draft`. Describe the resulting behavior and checks in the pull request. Keep the README, configuration guide and feed contract consistent with a change.
