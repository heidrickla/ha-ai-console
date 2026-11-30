# Contributing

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

The page checks load each view in jsdom with fixtures. Extend the relevant fixture and check for behavior changes. The optional Oracle interoperability test requires `ORACLE_INTEROP_BIN` pointing to a compatible Oracle CLI; run it with `cargo nextest run --manifest-path ai_console/console/Cargo.toml --run-ignored all`.

For local screenshots, build the binary and use the fixture driver. It binds loopback, creates temporary stores and credentials, and stops its child processes when finished:

```sh
cargo build --locked --manifest-path ai_console/console/Cargo.toml
SCREENS=projects CHROME_PATH=google-chrome node tools/management-screenshots.mjs ai_console/console/target/debug/ai-console
```

Use Conventional Commit subjects such as `fix(page): preserve an answer draft`. Describe the resulting behavior and checks in the pull request. Keep the README, configuration guide and feed contract consistent with a change.
