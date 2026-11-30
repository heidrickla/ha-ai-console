#!/usr/bin/env python3
"""Run each guard against one deliberately broken console in a disposable source snapshot."""
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parent.parent
CONSOLE = Path("ai_console/console")
MUTATIONS = [
    ("ingress-bypassed", "server.rs", "if !writable {", "if !writable && false {",
     "proxy_write_authority_covers_every_write_route"),
    ("account-unmasked", "management.rs", "safe_account(row[\"email\"].as_str(), id)", 'row["email"].as_str().unwrap_or(id)',
     "accounts_mask_subscription_identity_and_respect_login_option"),
    ("claude-option-ignored", "management.rs", "if provider == \"claude\" && !get", "if false && provider == \"claude\" && !get",
     "accounts_mask_subscription_identity_and_respect_login_option"),
    ("client-key-exposed", "management.rs", "let tag = client_fingerprint(key_value(k))?;",
     "let tag = client_fingerprint(key_value(k)).map(|_| key_value(k))?;",
     "client_keys_are_masked_except_once_and_mutations_use_the_version"),
    ("config-unmasked-view-accepted", "management.rs", "if !answer.masked {", "if !answer.masked && false {",
     "config_refuses_unmasked_proxy_views_and_passes_the_revision_on_save"),
    ("config-no-if-match", "management.rs", '&value["value"],\n                Some(version),',
     '&value["value"],\n                None,',
     "config_refuses_unmasked_proxy_views_and_passes_the_revision_on_save"),
    ("log-secrets-exposed", "management.rs", "let text = text.replace(app.cliproxy_key().expose(), \"[masked]\");",
     "if !text.is_empty() { return text.into(); } let text = text.replace(app.cliproxy_key().expose(), \"[masked]\");",
     "log_tails_filter_level_and_mask_tokens_before_returning"),
    ("tester-uses-management-key", "management.rs", 'Some(key),\n    )?;\n    let latency',
     'Some(app.cliproxy_key().expose()),\n    )?;\n    let latency',
     "request_tester_uses_the_selected_client_key_and_the_guarded_api_call"),
]


def run_guard(snapshot, test):
    env = {**os.environ, "CARGO_BUILD_JOBS": "2", "CARGO_NET_OFFLINE": "true",
           "CARGO_TARGET_DIR": str(ROOT / CONSOLE / "target" / "management-mutations")}
    return subprocess.run(
        ["nice", "-n", "19", "cargo", "test", "--locked", "--lib", test],
        cwd=snapshot / CONSOLE, env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        check=False,
    )


def main(revision):
    with tempfile.TemporaryDirectory(prefix="ai-console-mutations-") as work:
        snapshot = Path(work)
        with subprocess.Popen(["git", "archive", revision], cwd=ROOT, stdout=subprocess.PIPE) as archive:
            with tarfile.open(fileobj=archive.stdout, mode="r|") as data:
                data.extractall(snapshot, filter="data")
            if archive.wait() != 0:
                return 1
        for label, file, old, new, test in MUTATIONS:
            path = snapshot / CONSOLE / "src" / file
            source = path.read_text()
            if source.count(old) != 1:
                print(f"mutation {label}: expected one source match", flush=True)
                return 1
            path.write_text(source.replace(old, new, 1))
            result = run_guard(snapshot, test)
            if result.returncode == 0 or f"::{test} ... FAILED" not in result.stdout:
                print(result.stdout)
                print(f"mutation {label}: expected {test} to fail", flush=True)
                return 1
            path.write_text(source)
            result = run_guard(snapshot, test)
            if result.returncode != 0 or f"::{test} ... ok" not in result.stdout:
                print(result.stdout)
                print(f"mutation {label}: the unmodified guard did not pass", flush=True)
                return 1
            print(f"mutation {label}: {test} failed, then passed after restoration", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else "HEAD"))
