//! The procedure canvas's documents: the `procedures` and `procedure-runs` feeds, the acts the page
//! sends and the layouts it saves. The shapes are defined in docs/feeds.md.

use serde_json::{Map, Value, json};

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
const OPS: [&str; 11] = [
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
];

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

fn node(n: &Value, path: &str) -> R {
    name(n, path, "id", true)?;
    name(n, path, "title", true)?;
    name(n, path, "kind", true)?;
    // The end node has no block to hash.
    name(n, path, "hash", n["kind"] != "done")?;
    string(n, path, "toml", false)?;
    flag(n, path, "disabled")?;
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

fn procedure(p: &Value, path: &str) -> R {
    name(p, path, "name", true)?;
    name(p, path, "title", true)?;
    string(p, path, "description", false)?;
    // The declared args, by name: the page asks for them before a test.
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
    each(p, path, "proposals", true, |x, at| {
        name(x, at, "id", true)?;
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
    })
}

/// `procedure graph --json` at schema 2, with the watcher's state and its results.
pub(super) fn procedures(v: &Value) -> R {
    schema(v, 2)?;
    let watcher = object(v, "", "watcher")?;
    name(watcher, "watcher", "version", true)?;
    time(watcher, "watcher", "seen_at", true)?;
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

/// Every active run and the newest finished test runs, each with its events.
pub(super) fn runs(v: &Value) -> R {
    schema(v, 1)?;
    each(v, "", "runs", true, run)
}

fn step_of(v: &Value) -> R {
    name(v, "", "step", true)
}

/// A test act's procedure args: every key of its `args` but `mode`.
fn test_args(args: &Value) -> impl Iterator<Item = &str> {
    args.as_object()
        .into_iter()
        .flatten()
        .map(|(k, _)| k.as_str())
        .filter(|k| *k != "mode")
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
        _ => {
            let args = object(v, "", "args")?;
            one_of(args, "args", "mode", &["full", "only", "to", "from"])?;
            if args["mode"] != "full" {
                step_of(v)?;
            }
            // The procedure's args sit beside `mode`, each a short text.
            for key in test_args(args) {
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

/// Refuse an act that names what the `procedures` feed on the page does not hold.
pub(crate) fn act_in_feed(entry: &Value, feed: &Value) -> R {
    let p = feed["procedures"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|p| p["name"] == entry["procedure"])
        .ok_or_else(|| bad("", "procedure", "not in the current procedures feed"))?;
    let has_step = |step: &str| {
        p["nodes"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|n| n["id"] == step && n["kind"] != "done")
    };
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
    if steps.iter().any(|s| !has_step(s)) {
        return Err(missing("step"));
    }
    if entry["op"] == "test"
        && let Some(key) = test_args(&entry["args"]).find(|k| p["args"].get(k).is_none())
    {
        return Err(missing(&format!("args.{key}")));
    }
    // Every declared arg is carried: the page sends the whole args form, so a gap is a bug.
    if entry["op"] == "test"
        && let Some(key) = p["args"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(k, _)| k.as_str())
            .find(|k| entry["args"].get(k).is_none())
    {
        return Err(bad("args", key, "required by the procedure"));
    }
    if entry["op"] == "test" {
        for key in test_args(&entry["args"]) {
            let Some(choices) = p["args"][key]["choices"].as_array() else {
                continue;
            };
            let value = &entry["args"][key];
            if !choices.contains(value) {
                let list: Vec<&str> = choices.iter().filter_map(Value::as_str).collect();
                let why = format!(
                    "must be one of {}, not {}",
                    list.join(", "),
                    value.as_str().unwrap_or_default()
                );
                return Err(bad("args", key, &why));
            }
        }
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
    for (step, at) in object(v, "", "positions")?
        .as_object()
        .into_iter()
        .flatten()
    {
        let ok = at.as_array().is_some_and(|a| {
            a.len() == 2
                && a.iter()
                    .all(|n| n.as_f64().is_some_and(|n| n.abs() <= 100_000.0))
        });
        if !ok {
            return Err(bad(
                "positions",
                step,
                "expected [x, y], each within 100000",
            ));
        }
    }
    Ok(
        json!({"procedure": v["procedure"], "mode": v["mode"], "direction": v["direction"], "positions": v["positions"]}),
    )
}
