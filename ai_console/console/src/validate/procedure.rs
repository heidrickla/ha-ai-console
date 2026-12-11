//! The procedure canvas's documents: the `procedures` and `procedure-runs` feeds, the acts the page
//! sends and the layouts it saves. The shapes are defined in docs/feeds.md.

use std::collections::HashSet;

use serde_json::{Map, Value, json};
use std::collections::BTreeSet;

use super::{
    R, bad, boolean, each, join, name, need, num, object, present, rows, string, time, unsigned,
};

/// The most bytes of one text field in a run's events, and the most lines of its stderr.
const TEXT_MAX: usize = 4096;
const STDERR_LINES: usize = 80;
const EVENTS: [&str; 5] = [
    "run-start",
    "step-start",
    "step-end",
    "gate-wait",
    "run-end",
];
const SOURCES: [&str; 5] = ["live", "faked", "pinned", "disabled", "gate"];
const OPS: [&str; 14] = [
    "lock",
    "lock-all",
    "unlock",
    "disable",
    "enable",
    "pin",
    "unpin",
    "accept",
    "reject",
    "test",
    "cancel-test",
    "propose-failure",
    "load-history",
    "propose-revert",
];
const HISTORY_MAX: usize = 8;
const HISTORY_DIFF_MAX: usize = 8192;

fn schema(v: &Value, version: u64) -> R {
    if need(v, "", "schema_version")?.as_u64() != Some(version) {
        return Err(bad("", "schema_version", &format!("expected {version}")));
    }
    time(v, "", "at", true)
}

fn flag(v: &Value, path: &str, key: &str) -> R {
    match need(v, path, key)? {
        Value::Bool(_) => Ok(()),
        _ => Err(bad(path, key, "expected true or false")),
    }
}

fn one_of(v: &Value, path: &str, key: &str, allowed: &[&str]) -> R {
    let value = need(v, path, key)?;
    if allowed.iter().any(|a| value == a) {
        Ok(())
    } else {
        Err(bad(
            path,
            key,
            &format!("expected one of {}", allowed.join(", ")),
        ))
    }
}

fn branch(n: &Value, path: &str, value: &Value) -> R {
    let at = join(path, "branch");
    one_of(value, &at, "kind", &["if", "switch"])?;
    if value["kind"] != n["step_kind"] || n["kind"] == "done" {
        return Err(bad(&at, "kind", "must match the block's step_kind"));
    }
    each(value, &at, "paths", true, |p, at| {
        name(p, at, "when", true)?;
        name(p, at, "to", true)
    })?;
    let paths = rows(value, &at, "paths", true)?;
    let labels: Vec<_> = paths
        .iter()
        .map(|p| p["when"].as_str().unwrap_or_default())
        .collect();
    if value["kind"] == "if" {
        if labels != ["true", "false"] {
            return Err(bad(&at, "paths", "expected true and false in order"));
        }
    } else {
        let cases = labels.strip_suffix(&["default"]).filter(|cases| {
            !cases.is_empty()
                && cases.iter().all(|label| {
                    label.strip_prefix("case-").is_some_and(|name| {
                        !name.is_empty()
                            && name.bytes().all(|b| {
                                b.is_ascii_lowercase()
                                    || b.is_ascii_digit()
                                    || b == b'_'
                                    || b == b'-'
                            })
                    })
                })
                && cases.iter().collect::<HashSet<_>>().len() == cases.len()
        });
        if cases.is_none() {
            return Err(bad(
                &at,
                "paths",
                "expected distinct case paths followed by default",
            ));
        }
    }
    Ok(())
}

fn node(n: &Value, path: &str) -> R {
    name(n, path, "id", true)?;
    name(n, path, "title", true)?;
    name(n, path, "kind", true)?;
    // The end node has no block to hash.
    name(n, path, "hash", n["kind"] != "done")?;
    string(n, path, "toml", false)?;
    flag(n, path, "disabled")?;
    if let Some(value) = present(n, path, "branch")? {
        branch(n, path, value)?;
    }
    if let Some(child) = present(n, path, "child")? {
        let at = join(path, "child");
        if n["step_kind"] != "start-procedure" || n["kind"] == "done" {
            return Err(bad(
                path,
                "child",
                "only start-procedure blocks have a child",
            ));
        }
        if !matches!(child.get("procedure"), Some(Value::String(_) | Value::Null)) {
            return Err(bad(&at, "procedure", "expected a procedure name or null"));
        }
    }
    if let Some(failure) = present(n, path, "failure")? {
        if n["kind"] == "done" {
            return Err(bad(path, "failure", "the end node has no failure settings"));
        }
        let at = join(path, "failure");
        flag(failure, &at, "retry")?;
        name(failure, &at, "on_ok", true)?;
        name(failure, &at, "on_fail", true)?;
        each(failure, &at, "remedies", true, |r, at| {
            name(r, at, "class", true)?;
            one_of(r, at, "action", &["fix", "route"])
        })?;
    }
    if let Some(lock) = present(n, path, "lock")? {
        let p = join(path, "lock");
        flag(lock, &p, "locked")?;
        boolean(lock, &p, "changed")?;
        string(lock, &p, "by", false)?;
        time(lock, &p, "at", false)?;
        num(lock, &p, "act", false)?;
    }
    if let Some(pin) = present(n, path, "pin")? {
        let p = join(path, "pin");
        time(pin, &p, "at", true)?;
        name(pin, &p, "from_run", true)?;
        flag(pin, &p, "stale")?;
    }
    if let Some(last) = present(n, path, "last")? {
        let p = join(path, "last");
        name(last, &p, "run", true)?;
        name(last, &p, "status", true)?;
        time(last, &p, "at", true)?;
        num(last, &p, "duration_ms", false)?;
        num(last, &p, "exit", false)?;
    }
    Ok(())
}

fn declared_args(p: &Value, path: &str) -> R {
    if let Some(args) = present(p, path, "args")? {
        let at = join(path, "args");
        let args = args
            .as_object()
            .ok_or_else(|| bad(path, "args", "expected an object of declared args"))?;
        for (arg, def) in args {
            let at = join(&at, arg);
            name(def, &at, "type", true)?;
            string(def, &at, "help", false)?;
            // The only values a test takes for it; the page offers them as a select.
            if present(def, &at, "choices")?.is_some() {
                if rows(def, &at, "choices", true)?.is_empty() {
                    return Err(bad(&at, "choices", "expected at least one value"));
                }
                each(def, &at, "choices", true, |c, at| {
                    c.as_str()
                        .filter(|c| !c.is_empty() && c.len() <= 300)
                        .map(|_| ())
                        .ok_or_else(|| {
                            format!(
                                "field `{at}`: expected a non-empty string of at most 300 bytes"
                            )
                        })
                })?;
            }
        }
    }
    Ok(())
}

fn hex_id(v: &Value, path: &str, key: &str, lengths: &[usize], why: &str) -> R {
    if need(v, path, key)?.as_str().is_some_and(|id| {
        lengths.contains(&id.len())
            && id
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    }) {
        Ok(())
    } else {
        Err(bad(path, key, why))
    }
}

fn sha256(v: &Value, path: &str, key: &str) -> R {
    hex_id(v, path, key, &[64], "expected a 64-digit lowercase SHA-256")
}

fn git_id(v: &Value, path: &str, key: &str) -> R {
    hex_id(
        v,
        path,
        key,
        &[40, 64],
        "expected a full lowercase Git object id",
    )
}

fn history(h: &Value, path: &str) -> R {
    git_id(h, path, "head")?;
    sha256(h, path, "base")?;
    if rows(h, path, "versions", true)?.len() > HISTORY_MAX {
        return Err(bad(path, "versions", "expected at most 8 revisions"));
    }
    let mut commits = BTreeSet::new();
    each(h, path, "versions", true, |v, at| {
        git_id(v, at, "commit")?;
        if !commits.insert(v["commit"].as_str().unwrap_or_default().to_owned()) {
            return Err(bad(at, "commit", "duplicate revision"));
        }
        time(v, at, "at", true)?;
        string(v, at, "subject", true)?;
        let diff = need(v, at, "diff")?
            .as_str()
            .ok_or_else(|| bad(at, "diff", "expected a string"))?;
        if diff.len() > HISTORY_DIFF_MAX {
            return Err(bad(at, "diff", "expected at most 8192 bytes"));
        }
        sha256(v, at, "sha256")?;
        flag(v, at, "truncated")?;
        declared_args(v, at)
    })
}

fn procedure(p: &Value, path: &str) -> R {
    name(p, path, "name", true)?;
    name(p, path, "title", true)?;
    string(p, path, "description", false)?;
    declared_args(p, path)?;
    if let Some(h) = present(p, path, "history")? {
        history(h, &join(path, "history"))?;
    }
    each(p, path, "proposals", true, |x, at| {
        name(x, at, "id", true)?;
        name(x, at, "step", false)?;
        if present(x, at, "revert_of")?.is_some() {
            git_id(x, at, "revert_of")?;
            if !x["step"].is_null() {
                return Err(bad(
                    at,
                    "step",
                    "a revert is a proposal for the whole procedure",
                ));
            }
        }
        each(x, at, "touches_locked", true, |s, at| {
            s.is_string()
                .then_some(())
                .ok_or_else(|| format!("field `{at}`: expected a step id"))
        })
    })?;
    each(p, path, "nodes", true, node)?;
    each(p, path, "edges", true, |e, at| {
        name(e, at, "from", true)?;
        name(e, at, "to", true)?;
        name(e, at, "when", true)
    })?;
    branch_edges(p, path)
}

fn branch_edges(p: &Value, path: &str) -> R {
    let nodes = rows(p, path, "nodes", true)?;
    if !nodes.iter().any(|n| n["branch"].is_object()) {
        return Ok(());
    }
    let ids: HashSet<_> = nodes.iter().filter_map(|n| n["id"].as_str()).collect();
    let edges: HashSet<_> = rows(p, path, "edges", true)?
        .iter()
        .map(|e| (e["from"].as_str(), e["when"].as_str(), e["to"].as_str()))
        .collect();
    for (index, n) in nodes.iter().enumerate() {
        for (row, route) in n["branch"]["paths"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
        {
            let from = n["id"].as_str();
            let when = route["when"].as_str();
            let to = route["to"].as_str().unwrap_or_default();
            if !ids.contains(to) || !edges.contains(&(from, when, Some(to))) {
                return Err(bad(
                    &format!("{}.nodes[{index}].branch.paths[{row}]", path),
                    "to",
                    "expected a graph edge with this branch and destination",
                ));
            }
        }
    }
    Ok(())
}

/// `procedure graph --json` at schema 2, with the watcher's state and its results.
pub(super) fn procedures(v: &Value) -> R {
    schema(v, 2)?;
    let watcher = object(v, "", "watcher")?;
    name(watcher, "watcher", "version", true)?;
    time(watcher, "watcher", "seen_at", true)?;
    boolean(watcher, "watcher", "version_history")?;
    for (seq, result) in object(v, "", "results")?.as_object().into_iter().flatten() {
        let path = format!("results.{seq}");
        if seq.parse::<u64>().is_err() {
            return Err(format!("field `{path}`: expected an act sequence number"));
        }
        one_of(result, &path, "status", &["applied", "refused"])?;
        string(result, &path, "reason", false)?;
        time(result, &path, "at", true)?;
    }
    each(v, "", "procedures", true, procedure)
}

/// Text that reaches the page is cut to 4 KiB by the producer; one longer is a producer fault.
fn short_text(s: &str, path: &str) -> R {
    if s.len() > TEXT_MAX {
        return Err(format!("field `{path}`: over {TEXT_MAX} bytes"));
    }
    Ok(())
}

fn values(v: &Value, path: &str, key: &str) -> R {
    let Some(map) = present(v, path, key)? else {
        return Ok(());
    };
    let map = map
        .as_object()
        .ok_or_else(|| bad(path, key, "expected an object"))?;
    for (k, value) in map {
        if let Some(s) = value.as_str() {
            short_text(s, &format!("{}.{k}", join(path, key)))?;
        }
    }
    Ok(())
}

fn event(e: &Value, path: &str) -> R {
    one_of(e, path, "event", &EVENTS)?;
    time(e, path, "t", true)?;
    let kind = e["event"].as_str().unwrap_or_default();
    if kind != "run-start" && kind != "run-end" {
        name(e, path, "step", true)?;
    }
    match kind {
        "step-start" => num(e, path, "expected_ms", false),
        "gate-wait" => name(e, path, "question", true),
        "step-end" => {
            unsigned(e, path, "stage")?;
            unsigned(e, path, "stages")?;
            one_of(e, path, "source", &SOURCES)?;
            name(e, path, "status", true)?;
            values(e, path, "input")?;
            values(e, path, "outputs")?;
            num(e, path, "exit", false)?;
            num(e, path, "duration_ms", true)?;
            if let Some(stderr) = present(e, path, "stderr")? {
                let text = stderr
                    .as_str()
                    .ok_or_else(|| bad(path, "stderr", "expected a string"))?;
                short_text(text, &join(path, "stderr"))?;
                if text.lines().count() > STDERR_LINES {
                    return Err(bad(path, "stderr", &format!("over {STDERR_LINES} lines")));
                }
            }
            if let Some(edge) = present(e, path, "edge")? {
                let p = join(path, "edge");
                name(edge, &p, "to", true)?;
                name(edge, &p, "when", true)?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn run(r: &Value, path: &str) -> R {
    name(r, path, "id", true)?;
    name(r, path, "procedure", true)?;
    one_of(r, path, "mode", &["test", "real"])?;
    name(r, path, "status", true)?;
    time(r, path, "updated_at", true)?;
    name(r, path, "definition_sha256", false)?;
    if r.get("trail").is_some() {
        if r["mode"] != "real" {
            return Err(bad(path, "trail", "expected a real run"));
        }
        each(r, path, "trail", true, |entry, at| {
            name(entry, at, "step", true)?;
            time(entry, at, "at", true)?;
            name(entry, at, "result", true)
        })?;
    }
    each(r, path, "events", true, event)?;
    let mut last = 0;
    for (i, e) in rows(r, path, "events", true)?.iter().enumerate() {
        let seq = need(e, "", "seq")
            .ok()
            .and_then(Value::as_u64)
            .filter(|s| *s > last)
            .ok_or_else(|| {
                format!("field `{path}.events[{i}].seq`: expected a number above the one before")
            })?;
        last = seq;
    }
    Ok(())
}

/// Active runs and the execution history, with recorded events or paths.
pub(super) fn runs(v: &Value) -> R {
    schema(v, 1)?;
    each(v, "", "runs", true, run)?;
    each(v, "", "history", false, run)
}

fn step_of(v: &Value) -> R {
    name(v, "", "step", true)
}

/// Test acts carry their mode beside the procedure args, while proposals nest them.
fn arg_names(args: &Value, beside_mode: bool) -> impl Iterator<Item = &str> {
    args.as_object()
        .into_iter()
        .flatten()
        .map(|(k, _)| k.as_str())
        .filter(move |k| !beside_mode || *k != "mode")
}

fn failure_act(v: &Value) -> R {
    step_of(v)?;
    sha256(v, "", "base")?;
    let args = object(v, "", "args")?;
    flag(args, "args", "retry")?;
    one_of(args, "args", "mode", &["stop", "continue", "branch"])?;
    if args["mode"] == "branch" {
        name(args, "args", "target", true)?;
    } else if args.get("target").is_some() {
        return Err(bad("args", "target", "only allowed for branch mode"));
    }
    let test_args = object(args, "args", "test_args")?;
    for key in arg_names(test_args, false) {
        name(test_args, "args.test_args", key, true)?;
    }
    if let Some(key) = arg_names(args, false)
        .find(|key| !matches!(*key, "retry" | "mode" | "target" | "test_args"))
    {
        return Err(bad("args", key, "not a failure setting"));
    }
    Ok(())
}

fn version_act(v: &Value) -> R {
    sha256(v, "", "base")?;
    if v.get("step").is_some() {
        return Err(bad(
            "",
            "step",
            "version history is for the whole procedure",
        ));
    }
    if v["op"] == "load-history" {
        return if v.get("args").is_some() {
            Err(bad("", "args", "loading history takes no arguments"))
        } else {
            Ok(())
        };
    }
    let args = object(v, "", "args")?;
    git_id(args, "args", "head")?;
    git_id(args, "args", "commit")?;
    let test_args = object(args, "args", "test_args")?;
    for key in arg_names(test_args, false) {
        name(test_args, "args.test_args", key, true)?;
    }
    if let Some(key) =
        arg_names(args, false).find(|key| !matches!(*key, "head" | "commit" | "test_args"))
    {
        return Err(bad("args", key, "not a revert setting"));
    }
    Ok(())
}

/// The act the page sends, reduced to the fields its op takes.
pub(crate) fn act(v: &Value) -> Result<Value, String> {
    one_of(v, "", "op", &OPS)?;
    name(v, "", "procedure", true)?;
    let op = v["op"].as_str().unwrap_or_default();
    let mut entry = json!({"op": op, "procedure": v["procedure"]});
    let args = |key: &str| -> Result<(), String> {
        name(
            present(v, "", "args")?.unwrap_or(&json!({})),
            "args",
            key,
            true,
        )
    };
    match op {
        "lock" => {
            step_of(v)?;
            name(v, "", "base", true)?;
        }
        "lock-all" => {
            let base = object(v, "", "base")?;
            for (step, hash) in base.as_object().into_iter().flatten() {
                if !hash
                    .as_str()
                    .is_some_and(|h| !h.is_empty() && h.len() <= 300)
                {
                    return Err(bad("base", step, "expected a block hash"));
                }
            }
            if base.as_object().is_some_and(Map::is_empty) {
                return Err(bad("", "base", "name at least one step"));
            }
        }
        "unlock" | "disable" | "enable" | "unpin" => step_of(v)?,
        "pin" => {
            step_of(v)?;
            args("from_run")?;
        }
        "accept" | "reject" => {
            args("proposal")?;
            name(v, "", "base", true)?;
        }
        "cancel-test" => args("run")?,
        "propose-failure" => failure_act(v)?,
        "load-history" | "propose-revert" => version_act(v)?,
        _ => {
            let args = object(v, "", "args")?;
            one_of(args, "args", "mode", &["full", "only", "to", "from"])?;
            if args["mode"] != "full" {
                step_of(v)?;
            }
            // The procedure's args sit beside `mode`, each a short text.
            for key in arg_names(args, true) {
                name(args, "args", key, true)?;
            }
        }
    }
    for key in ["step", "base", "args"] {
        if let Some(x) = present(v, "", key)? {
            entry[key] = x.clone();
        }
    }
    if let Some(key) = present(v, "", "key")? {
        let key = key.as_str().filter(|k| crate::oracle::valid_op(k));
        entry["key"] =
            json!(key.ok_or_else(|| bad("", "key", "expected 32 lowercase hexadecimal digits"))?);
    }
    Ok(entry)
}

fn rehearsal_args(p: &Value, args: &Value, path: &str, beside_mode: bool) -> R {
    if let Some(key) = arg_names(args, beside_mode).find(|k| p["args"].get(k).is_none()) {
        return Err(bad(path, key, "not in the current procedures feed"));
    }
    // Every declared arg is carried: the page sends the whole form.
    if let Some(key) = arg_names(&p["args"], false).find(|k| args.get(k).is_none()) {
        return Err(bad(path, key, "required by the procedure"));
    }
    for key in arg_names(args, beside_mode) {
        let Some(choices) = p["args"][key]["choices"].as_array() else {
            continue;
        };
        let value = &args[key];
        if !choices.contains(value) {
            let list: Vec<&str> = choices.iter().filter_map(Value::as_str).collect();
            let why = format!(
                "must be one of {}, not {}",
                list.join(", "),
                value.as_str().unwrap_or_default()
            );
            return Err(bad(path, key, &why));
        }
    }
    Ok(())
}

/// Refuse an act that names what the `procedures` feed on the page does not hold.
pub(crate) fn act_in_feed(entry: &Value, feed: &Value) -> R {
    let p = feed["procedures"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|p| p["name"] == entry["procedure"])
        .ok_or_else(|| bad("", "procedure", "not in the current procedures feed"))?;
    let node = |id: &str| {
        p["nodes"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|n| n["id"] == id)
    };
    let step = |id: &str| node(id).filter(|n| n["kind"] != "done");
    let missing = |key: &str| bad("", key, "not in the current procedures feed");
    let steps: Vec<&str> = match entry["op"].as_str() {
        Some("lock-all") => entry["base"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(s, _)| s.as_str())
            .collect(),
        _ => entry["step"].as_str().into_iter().collect(),
    };
    if steps.iter().any(|s| step(s).is_none()) {
        return Err(missing("step"));
    }
    if entry["op"] == "test" {
        rehearsal_args(p, &entry["args"], "args", true)?;
    }
    if matches!(
        entry["op"].as_str(),
        Some("load-history" | "propose-revert")
    ) && entry["base"] != p["sha256"]
    {
        return Err(bad("", "base", "the procedure changed since you opened it"));
    }
    if entry["op"] == "load-history"
        && feed["watcher"]["version_history"] != true
        && !p["history"].is_object()
    {
        return Err(bad("", "op", "the watcher does not offer version history"));
    }
    if entry["op"] == "propose-revert" {
        let history = &p["history"];
        if history["base"] != entry["base"] || history["head"] != entry["args"]["head"] {
            return Err(bad("args", "head", "load the current version history"));
        }
        let revision = history["versions"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|v| v["commit"] == entry["args"]["commit"])
            .ok_or_else(|| bad("args", "commit", "not in the current version history"))?;
        if revision["sha256"] == p["sha256"] {
            return Err(bad("args", "commit", "this version is already installed"));
        }
        if !revision["args"].is_object() {
            return Err(bad("args", "commit", "this version cannot be rehearsed"));
        }
        rehearsal_args(
            revision,
            &entry["args"]["test_args"],
            "args.test_args",
            false,
        )?;
    }
    if entry["op"] == "propose-failure" {
        let id = entry["step"].as_str().unwrap_or_default();
        if !step(id).is_some_and(|n| n["failure"].is_object()) {
            return Err(bad(
                "",
                "step",
                "failure settings are unavailable for this block",
            ));
        }
        if entry["base"] != p["sha256"] {
            return Err(bad("", "base", "the procedure changed since you opened it"));
        }
        if let Some(target) = entry["args"]["target"].as_str()
            && node(target).is_none()
        {
            return Err(missing("args.target"));
        }
        rehearsal_args(p, &entry["args"]["test_args"], "args.test_args", false)?;
    }
    if matches!(entry["op"].as_str(), Some("accept" | "reject"))
        && !p["proposals"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|x| x["id"] == entry["args"]["proposal"])
    {
        return Err(missing("args.proposal"));
    }
    Ok(())
}

/// One procedure's layout in one direction, as the page saves it.
pub(crate) fn layout(v: &Value) -> Result<Value, String> {
    name(v, "", "procedure", true)?;
    one_of(v, "", "mode", &["auto", "h", "v"])?;
    one_of(v, "", "direction", &["h", "v"])?;
    let positions = object(v, "", "positions")?;
    for (step, at) in positions.as_object().into_iter().flatten() {
        layout_point(at, "positions", step, -100_000.0)?;
    }
    let mut layout = json!({"procedure": v["procedure"], "mode": v["mode"],
        "direction": v["direction"], "positions": positions});
    if let Some(base) = v.get("base_revision") {
        unsigned(v, "", "base_revision")?;
        layout["base_revision"] = base.clone();
    }
    if v.get("notes").is_some() {
        unsigned(v, "", "base_revision")?;
        let notes = object(v, "", "notes")?;
        let entries = notes.as_object().expect("object validated");
        if entries.len() > 24 {
            return Err(bad("", "notes", "expected at most 24 sticky notes"));
        }
        for (id, note) in entries {
            let path = join("notes", id);
            if id.len() != 32
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            {
                return Err(bad("notes", id, "expected a 32-digit lowercase hex ID"));
            }
            if !note.as_object().is_some_and(|n| n.len() == 3) {
                return Err(bad("notes", id, "expected text and an h and v position"));
            }
            if !note["text"]
                .as_str()
                .is_some_and(|text| !text.trim().is_empty() && text.encode_utf16().count() <= 320)
            {
                return Err(bad(
                    &path,
                    "text",
                    "expected a non-blank note of up to 320 characters",
                ));
            }
            layout_point(&note["h"], &path, "h", 0.0)?;
            layout_point(&note["v"], &path, "v", 0.0)?;
        }
        layout["notes"] = notes.clone();
    }
    Ok(layout)
}

fn layout_point(at: &Value, path: &str, field: &str, min: f64) -> R {
    let ok = at.as_array().is_some_and(|a| {
        a.len() == 2
            && a.iter()
                .all(|n| n.as_f64().is_some_and(|n| (min..=100_000.0).contains(&n)))
    });
    if !ok {
        return Err(bad(
            path,
            field,
            &format!("expected [x, y], each from {min} to 100000"),
        ));
    }
    Ok(())
}
