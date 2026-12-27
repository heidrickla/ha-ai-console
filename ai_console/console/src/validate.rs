//! Feed validation: the first problem found, with the field named. A field the producer could not
//! read is absent or null, so optional fields accept null and are type-checked when present.

use serde_json::Value;

use crate::clock::parse_rfc3339;

mod ask;
mod procedure;
pub(crate) use ask::{admitted as oracle_asks, submission as oracle_ask};
pub(crate) use procedure::{
    act as procedure_act, act_in_feed as procedure_act_in_feed, layout as procedure_layout,
};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Quota,
    Antigravity,
    Meter,
    Routes,
    Router,
    Cloud,
    Health,
    Projects,
    Drift,
    Procedures,
    ProcedureRuns,
}

type R = Result<(), String>;

fn join(path: &str, key: &str) -> String {
    if path.is_empty() {
        key.to_string()
    } else {
        format!("{path}.{key}")
    }
}

fn bad(path: &str, key: &str, why: &str) -> String {
    format!("field `{}`: {why}", join(path, key))
}

fn present<'a>(v: &'a Value, path: &str, key: &str) -> Result<Option<&'a Value>, String> {
    match v {
        Value::Object(m) => Ok(m.get(key).filter(|x| !x.is_null())),
        _ => Err(format!("field `{path}`: expected an object")),
    }
}

fn need<'a>(v: &'a Value, path: &str, key: &str) -> Result<&'a Value, String> {
    present(v, path, key)?.ok_or_else(|| bad(path, key, "missing"))
}

fn num(v: &Value, path: &str, key: &str, required: bool) -> R {
    match present(v, path, key)? {
        Some(x) if x.is_number() => Ok(()),
        Some(_) => Err(bad(path, key, "expected a number")),
        None if required => Err(bad(path, key, "missing")),
        None => Ok(()),
    }
}

fn string(v: &Value, path: &str, key: &str, required: bool) -> R {
    match present(v, path, key)? {
        Some(x) if x.is_string() => Ok(()),
        Some(_) => Err(bad(path, key, "expected a string")),
        None if required => Err(bad(path, key, "missing")),
        None => Ok(()),
    }
}

fn name(v: &Value, path: &str, key: &str, required: bool) -> R {
    match present(v, path, key)? {
        Some(Value::String(s)) if !s.is_empty() && s.len() <= 300 => Ok(()),
        Some(Value::String(_)) => Err(bad(
            path,
            key,
            "expected a non-empty string of at most 300 bytes",
        )),
        Some(_) => Err(bad(path, key, "expected a string")),
        None if required => Err(bad(path, key, "missing")),
        None => Ok(()),
    }
}

fn positive(v: &Value, path: &str, key: &str) -> R {
    match present(v, path, key)?.and_then(Value::as_f64) {
        Some(n) if n > 0.0 => Ok(()),
        _ => Err(bad(path, key, "expected a number above 0")),
    }
}

fn boolean(v: &Value, path: &str, key: &str) -> R {
    match present(v, path, key)? {
        None | Some(Value::Bool(_)) => Ok(()),
        Some(_) => Err(bad(path, key, "expected true or false")),
    }
}

fn date(v: &Value, path: &str, key: &str) -> R {
    let ok = present(v, path, key)?
        .and_then(Value::as_str)
        .is_some_and(|d| {
            let b = d.as_bytes();
            b.len() == 10
                && b[4] == b'-'
                && b[7] == b'-'
                && d.bytes()
                    .enumerate()
                    .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
        });
    if ok {
        Ok(())
    } else {
        Err(bad(path, key, "expected a date as YYYY-MM-DD"))
    }
}

fn time(v: &Value, path: &str, key: &str, required: bool) -> R {
    match present(v, path, key)? {
        Some(Value::String(s)) if parse_rfc3339(s).is_some() => Ok(()),
        Some(_) => Err(bad(path, key, "expected an RFC 3339 time")),
        None if required => Err(bad(path, key, "missing")),
        None => Ok(()),
    }
}

fn object<'a>(v: &'a Value, path: &str, key: &str) -> Result<&'a Value, String> {
    let x = need(v, path, key)?;
    if x.is_object() {
        Ok(x)
    } else {
        Err(bad(path, key, "expected an object"))
    }
}

fn rows<'a>(v: &'a Value, path: &str, key: &str, required: bool) -> Result<&'a [Value], String> {
    match present(v, path, key)? {
        Some(Value::Array(a)) => Ok(a),
        Some(_) => Err(bad(path, key, "expected an array")),
        None if required => Err(bad(path, key, "missing")),
        None => Ok(&[]),
    }
}

fn each(
    v: &Value,
    path: &str,
    key: &str,
    required: bool,
    mut check: impl FnMut(&Value, &str) -> R,
) -> R {
    for (i, row) in rows(v, path, key, required)?.iter().enumerate() {
        check(row, &format!("{}[{i}]", join(path, key)))?;
    }
    Ok(())
}

fn envelope(v: &Value) -> R {
    if need(v, "", "v")?.as_i64() != Some(1) {
        return Err(bad("", "v", "expected 1"));
    }
    time(v, "", "at", true)
}

fn nums(v: &Value, path: &str, required: &[&str], optional: &[&str]) -> R {
    for k in required {
        num(v, path, k, true)?;
    }
    for k in optional {
        num(v, path, k, false)?;
    }
    Ok(())
}

fn stats(v: &Value, path: &str) -> R {
    nums(
        v,
        path,
        &[
            "requests",
            "ok",
            "failed",
            "refused",
            "input_tokens",
            "output_tokens",
            "cache_read",
            "cache_write",
            "cost_usd",
        ],
        &["p50_latency_ms"],
    )
}

fn nonnegative_amount(v: &Value, path: &str, key: &str) -> Result<f64, String> {
    v.get(key)
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n >= 0.0)
        .ok_or_else(|| bad(path, key, "expected a non-negative number"))
}

fn meter_charge_basis(v: &Value, path: &str, cycle: bool) -> R {
    if v.get("charge_basis").is_none() {
        return Ok(());
    }
    let basis = object(v, path, "charge_basis")?;
    let basis_path = join(path, "charge_basis");
    let mut parts = 0.0;
    for key in ["usage_priced_usd", "reserve_booked_usd", "unclassified_usd"] {
        parts += nonnegative_amount(basis, &basis_path, key)?;
    }
    let total = if cycle {
        parts += basis["adjustments_usd"]
            .as_f64()
            .ok_or_else(|| bad(&basis_path, "adjustments_usd", "expected a number"))?;
        v["spent_usd"]
            .as_f64()
            .ok_or_else(|| bad(path, "spent_usd", "expected a number"))?
    } else {
        if basis.get("adjustments_usd").is_some() {
            return Err(bad(
                &basis_path,
                "adjustments_usd",
                "only allowed for the cycle",
            ));
        }
        nonnegative_amount(v, path, "cost_usd")?
    };
    // The meter rounds up to four components and their total independently to six places.
    if !parts.is_finite() || (parts - total).abs() > 0.000_003 {
        return Err(bad(
            path,
            "charge_basis",
            "components do not match the reported total",
        ));
    }
    Ok(())
}

fn meter(v: &Value) -> R {
    let cycle = object(v, "", "cycle")?;
    time(cycle, "cycle", "start", true)?;
    time(cycle, "cycle", "end", true)?;
    nums(
        cycle,
        "cycle",
        &["budget_usd", "spent_usd", "reserved_usd"],
        &[],
    )?;
    meter_charge_basis(cycle, "cycle", true)?;
    let tiles = object(v, "", "tiles")?;
    need(tiles, "tiles", "window_h")?;
    positive(tiles, "tiles", "window_h")?;
    stats(object(tiles, "tiles", "now")?, "tiles.now")?;
    stats(object(tiles, "tiles", "prev")?, "tiles.prev")?;
    each(tiles, "tiles", "spark", true, |r, p| {
        time(r, p, "t", true)?;
        nums(r, p, &["requests", "tokens", "cost_usd"], &[])
    })?;
    each(v, "", "hourly", true, |r, p| {
        time(r, p, "t", true)?;
        name(r, p, "model", true)?;
        nums(
            r,
            p,
            &[
                "requests",
                "input_tokens",
                "output_tokens",
                "cache_read",
                "cache_write",
                "cost_usd",
            ],
            &[],
        )
    })?;
    each(v, "", "by_model", true, |r, p| {
        name(r, p, "model", true)?;
        nums(r, p, &["requests", "tokens", "cost_usd", "share"], &[])
    })?;
    each(v, "", "records", true, |r, p| {
        time(r, p, "t", true)?;
        time(r, p, "t_end", false)?;
        name(r, p, "model", true)?;
        name(r, p, "status", true)?;
        string(r, p, "label", false)?;
        nums(
            r,
            p,
            &["id"],
            &[
                "http_status",
                "input_tokens",
                "output_tokens",
                "cache_read",
                "cache_write",
                "cost_usd",
            ],
        )?;
        let open = matches!(r["status"].as_str(), Some("reserved" | "batch-open"));
        if r.get("reserved_usd").is_some() {
            nonnegative_amount(r, p, "reserved_usd")?;
            if !open {
                return Err(bad(p, "reserved_usd", "only allowed for open reservations"));
            }
        }
        if open && r.get("charge_basis").is_some() {
            return Err(bad(
                p,
                "charge_basis",
                "only allowed for finalized requests",
            ));
        }
        meter_charge_basis(r, p, false)
    })?;
    each(v, "", "daily", true, |r, p| {
        date(r, p, "date")?;
        nums(r, p, &["requests", "tokens", "cost_usd"], &[])
    })
}

/// How far a native window's used and remaining percentages may total from 100: float rounding only.
const PCT_ROUNDING: f64 = 1e-9;

fn antigravity(v: &Value) -> R {
    choice(v, "", "provider", &["antigravity"])?;
    choice(v, "", "source", &["native-cli"])?;
    each(v, "", "windows", true, |r, p| {
        name(r, p, "model_group", true)?;
        choice(r, p, "window", &["week", "5h"])?;
        nums(r, p, &["used_pct", "remaining_pct"], &[])?;
        for key in ["used_pct", "remaining_pct"] {
            if r[key].as_f64().is_none_or(|n| !(0.0..=100.0).contains(&n)) {
                return Err(bad(p, key, "expected a percentage between 0 and 100"));
            }
        }
        // The collector sends `100 - remaining` in shortest round-trip form, and parsing it
        // back here can land a unit in the last place away, so equality allows float rounding.
        let total = r["used_pct"].as_f64().unwrap() + r["remaining_pct"].as_f64().unwrap();
        if (total - 100.0).abs() > PCT_ROUNDING {
            return Err(bad(p, "remaining_pct", "used and remaining must total 100"));
        }
        time(r, p, "resets_at", false)?;
        if r["resets_at"]
            .as_str()
            .and_then(parse_rfc3339)
            .is_some_and(|t| t <= 0)
        {
            return Err(bad(p, "resets_at", "use null for an unknown reset"));
        }
        Ok(())
    })?;
    let mut seen = std::collections::BTreeSet::new();
    for row in v["windows"].as_array().unwrap() {
        if !seen.insert((row["model_group"].as_str(), row["window"].as_str())) {
            return Err(bad("", "windows", "duplicate model group and window"));
        }
    }
    string(v, "", "error", false)
}

fn quota(v: &Value) -> R {
    string(v, "", "source", false)?;
    each(v, "", "windows", true, |r, p| {
        for k in ["plan", "window", "scope"] {
            name(r, p, k, true)?;
        }
        nums(r, p, &["used_pct"], &[])?;
        need(r, p, "length_s")?;
        positive(r, p, "length_s")?;
        time(r, p, "resets_at", true)?;
        time(r, p, "read_at", false)
    })?;
    each(v, "", "errors", false, |r, p| {
        name(r, p, "plan", true)?;
        string(r, p, "error", true)
    })
}

fn events(v: &Value) -> R {
    each(v, "", "events", true, |e, p| {
        name(e, p, "id", true)?;
        time(e, p, "t", true)?;
        name(e, p, "caller", true)?;
        name(e, p, "route", true)?;
        for k in ["model", "requested", "error"] {
            string(e, p, k, false)?;
        }
        nums(
            e,
            p,
            &[],
            &[
                "status",
                "latency_ms",
                "tool_calls",
                "input_tokens",
                "output_tokens",
            ],
        )?;
        boolean(e, p, "ok")
    })
}

fn quotas(v: &Value, path: &str) -> R {
    each(v, path, "quotas", false, |q, p| {
        for k in ["limits", "remaining"] {
            if let Some(m) = present(q, p, k)? {
                let Some(m) = m.as_object() else {
                    return Err(bad(p, k, "expected an object"));
                };
                if let Some((key, _)) = m.iter().find(|(_, x)| !x.is_number()) {
                    return Err(bad(&join(p, k), key, "expected a number"));
                }
            }
        }
        Ok(())
    })
}

fn cloud(v: &Value) -> R {
    for (i, n) in rows(v, "", "enabled", false)?.iter().enumerate() {
        if !n.as_str().is_some_and(|s| !s.is_empty()) {
            return Err(format!("field `enabled[{i}]`: expected a non-empty string"));
        }
    }
    let providers = object(v, "", "providers")?;
    for (key, row) in providers.as_object().into_iter().flatten() {
        let p = join("providers", key);
        if !row.is_object() {
            return Err(format!("field `{p}`: expected an object"));
        }
        nums(
            row,
            &p,
            &[],
            &["requests_today", "tokens_today", "backoff_until"],
        )?;
        for key in ["model_count", "routable_models", "blocked_models"] {
            if present(row, &p, key)?.is_some() {
                unsigned(row, &p, key)?;
            }
        }
        string(row, &p, "backoff_reason", false)?;
        boolean(row, &p, "credential_refused")?;
        match present(row, &p, "request_limit")? {
            None => {}
            Some(x) if x.is_number() || x.as_str() == Some("per model") => {}
            Some(_) => {
                return Err(bad(
                    &p,
                    "request_limit",
                    "expected a number or \"per model\"",
                ));
            }
        }
        quotas(row, &p)?;
    }
    if let Some(models) = present(v, "", "models")? {
        let Some(models) = models.as_object() else {
            return Err(bad("", "models", "expected an object"));
        };
        for (key, row) in models {
            let p = join("models", key);
            if !row.is_object() {
                return Err(format!("field `{p}`: expected an object"));
            }
            nums(row, &p, &[], &["backoff_until"])?;
            string(row, &p, "backoff_why", false)?;
            string(row, &p, "reason", false)?;
            boolean(row, &p, "routable")?;
        }
    }
    Ok(())
}

fn health(v: &Value) -> R {
    each(v, "", "hosts", true, |h, p| {
        name(h, p, "name", true)?;
        // The router state: voice and background are calls in flight,
        // committed and slots_committed are context tokens, capacity is the context size (n_ctx),
        // ceded names the swap-group peer holding the card. null means not known.
        for k in ["ready", "gate_up", "swap_up"] {
            boolean(h, p, k)?;
        }
        string(h, p, "ceded", false)?;
        nums(
            h,
            p,
            &[],
            &[
                "voice",
                "background",
                "committed",
                "capacity",
                "slots_busy",
                "slots_committed",
            ],
        )
    })?;
    boolean(v, "", "voice_live")?;
    string(v, "", "voice_host", false)?;
    nums(v, "", &[], &["waiting"])?;
    if let Some(c) = present(v, "", "cloud")? {
        if !c.is_object() {
            return Err(bad("", "cloud", "expected an object"));
        }
        nums(
            c,
            "cloud",
            &[],
            &["providers_enabled", "requests_today", "models_backing_off"],
        )?;
    }
    Ok(())
}

pub(crate) const CONTROL_ACTIONS: &[&str] =
    &["pause", "resume", "halt", "up", "down", "note", "cancel"];

/// The most characters a cancel's reason holds; it is one line.
pub(crate) const CANCEL_REASON_LIMIT: usize = 200;

/// Who cancelled a project or step, when, why or null, and why its stop notice was not sent or
/// null; a CLI before stop notices sends no `notice`.
fn cancel(v: &Value, path: &str) -> R {
    let c = object(v, path, "cancel")?;
    let p = join(path, "cancel");
    name(c, &p, "by", true)?;
    time(c, &p, "at", true)?;
    string(c, &p, "reason", false)?;
    string(c, &p, "notice", false)
}

/// What a step's worker can do now, as the oracle derives it.
const WORKER_STATES: &[&str] = &[
    "blocked",
    "ready",
    "running",
    "stalled",
    "done",
    "cancelled",
];

fn choice(v: &Value, path: &str, key: &str, choices: &[&str]) -> R {
    if need(v, path, key)?
        .as_str()
        .is_some_and(|s| choices.contains(&s))
    {
        Ok(())
    } else {
        Err(bad(path, key, &format!("expected {}", choices.join(" | "))))
    }
}

/// What a plan's daily burn rests on. A CLI before `burn_basis` sends none, and its rate reads as
/// a measurement over `burn_window_h`; one that sends it must not label a missing rate as a
/// reading or a rate as no reading, so the page never calls an absent number an estimate.
fn burn_basis(plan: &Value, path: &str) -> R {
    let Some(basis) = present(plan, path, "burn_basis")? else {
        return Ok(());
    };
    let has_rate = present(plan, path, "burn_pct_per_day")?.is_some();
    match (basis.as_str(), has_rate) {
        (Some("measured" | "estimate" | "cycle_average"), true) => {
            need(plan, path, "burn_span_h")?;
            Ok(())
        }
        (Some("collecting" | "stale"), false) => Ok(()),
        (Some("measured" | "estimate" | "cycle_average"), false) => Err(bad(
            path,
            "burn_basis",
            "a rate basis needs burn_pct_per_day",
        )),
        (Some("collecting" | "stale"), true) => Err(bad(
            path,
            "burn_basis",
            "no basis can carry burn_pct_per_day",
        )),
        _ => Err(bad(
            path,
            "burn_basis",
            "expected measured | estimate | cycle_average | collecting | stale",
        )),
    }
}

fn unsigned(v: &Value, path: &str, key: &str) -> R {
    need(v, path, key)?
        .as_u64()
        .map(|_| ())
        .ok_or_else(|| bad(path, key, "expected a non-negative integer"))
}

fn range(v: &Value, path: &str, key: &str) -> R {
    let bounds = rows(v, path, key, true)?;
    if let [low, high] = bounds
        && let (Some(low), Some(high)) = (low.as_f64(), high.as_f64())
        && 0.0 <= low
        && low <= high
    {
        return Ok(());
    }
    Err(bad(
        path,
        key,
        "expected two non-negative bounds in ascending order",
    ))
}

fn selection(v: &Value, path: &str) -> R {
    let labels = rows(v, path, "labels", true)?;
    if labels
        .iter()
        .any(|label| !label.as_str().is_some_and(|s| !s.is_empty()))
    {
        return Err(bad(path, "labels", "expected non-empty strings"));
    }
    string(v, path, "own", false)
}

fn question(v: &Value, path: &str) -> R {
    name(v, path, "qid", true)?;
    name(v, path, "project", false)?;
    time(v, path, "asked_at", true)?;
    time(v, path, "closed_at", false)?;
    string(v, path, "header", false)?;
    string(v, path, "question", true)?;
    need(v, path, "multi")?;
    boolean(v, path, "multi")?;
    choice(
        v,
        path,
        "state",
        &["open", "oracle", "deferred", "answered", "closed"],
    )?;
    each(v, path, "options", true, |r, p| {
        name(r, p, "label", true)?;
        string(r, p, "description", false)
    })?;
    if let Some(oracle) = present(v, path, "oracle")? {
        let p = join(path, "oracle");
        selection(oracle, &p)?;
        choice(
            oracle,
            &p,
            "decision",
            &["answered", "suggested", "abstained", "failed"],
        )?;
        num(oracle, &p, "confidence", false)?;
        string(oracle, &p, "reasons", false)?;
    }
    if let Some(answer) = present(v, path, "answer")? {
        let p = join(path, "answer");
        selection(answer, &p)?;
        time(answer, &p, "at", false)?;
    }
    if let Some(run) = present(v, path, "run")? {
        let p = join(path, "run");
        string(run, &p, "command", true)?;
        string(run, &p, "state", true)?;
        string(run, &p, "tail", false)?;
        string(run, &p, "reason", false)?;
        string(run, &p, "approve_url", false)?;
        boolean(run, &p, "root")?;
        nums(
            run,
            &p,
            &[],
            &["started_at", "finished_at", "exit", "duration_s"],
        )?;
    }
    Ok(())
}

/// The cancels a card held that later plan calls undid, each with when derivation found it and
/// why; a CLI before them sends none.
fn released(v: &Value, path: &str) -> R {
    each(v, path, "released", false, |r, p| {
        string(r, p, "step", false)?;
        if present(r, p, "step_index")?.is_some() {
            unsigned(r, p, "step_index")?;
            string(r, p, "step", true)?;
        }
        cancel(r, p)?;
        time(r, p, "at", true)?;
        string(r, p, "reason", true)
    })
}

/// The plan calls of a card's session whose results the CLI did not recognize, by agent and
/// version; null when none had, and absent from a CLI before them.
fn unrecognized(v: &Value, path: &str) -> R {
    if present(v, path, "unrecognized")?.is_none() {
        return Ok(());
    }
    let p = join(path, "unrecognized");
    let u = &v["unrecognized"];
    name(u, &p, "agent", true)?;
    string(u, &p, "version", false)?;
    if !u["count"].as_u64().is_some_and(|count| count > 0) {
        return Err(bad(&p, "count", "expected a positive count"));
    }
    time(u, &p, "at", true)
}

fn control_session(v: &Value) -> Option<&str> {
    v["orchestrator"]["session"]
        .as_str()
        .filter(|session| !session.trim().is_empty())
}

fn project(v: &Value, path: &str, has_outcomes: bool) -> R {
    name(v, path, "id", true)?;
    string(v, path, "title", true)?;
    // Any state name but done, which belongs in `done`: the page shows one it does not know as
    // waiting, so a newer CLI's state is kept rather than refusing the feed.
    name(v, path, "state", true)?;
    if v["state"] == "done" {
        return Err(bad(path, "state", "a done project belongs in `done`"));
    }
    choice(v, path, "source", &["registered", "derived"])?;
    unsigned(v, path, "priority")?;
    if let Some(orchestrator) = present(v, path, "orchestrator")? {
        let p = join(path, "orchestrator");
        for k in ["agent", "session", "host"] {
            string(orchestrator, &p, k, true)?;
        }
    }
    if has_outcomes || v.get("control_route").is_some() {
        let route = object(v, path, "control_route")?;
        let p = join(path, "control_route");
        match route["deliverable"].as_bool() {
            Some(true)
                if control_session(v).is_some() && route.get("reason") == Some(&Value::Null) => {}
            Some(false)
                if route["reason"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty() && s.chars().count() <= 120) => {}
            Some(true) if control_session(v).is_none() => {
                return Err(bad(&p, "deliverable", "a session binding is required"));
            }
            Some(_) => {
                return Err(bad(
                    &p,
                    "reason",
                    "expected null for a route or a short reason",
                ));
            }
            None => return Err(bad(&p, "deliverable", "expected true or false")),
        }
    }
    each(v, path, "steps", true, |r, p| {
        string(r, p, "title", true)?;
        if let Some(label) = present(r, p, "label")?
            && !label.as_str().is_some_and(|s| {
                !s.trim().is_empty() && s.chars().count() <= 120 && !s.chars().any(char::is_control)
            })
        {
            return Err(bad(
                p,
                "label",
                "expected 1 to 120 characters without controls",
            ));
        }
        // Any status name, for the same reason as the state; a blocked step gives its reason.
        name(r, p, "status", true)?;
        if let Some(worker) = present(r, p, "worker")? {
            let path = join(p, "worker");
            name(worker, &path, "kind", true)?;
            string(worker, &path, "id", true)?;
        }
        // A CLI before worker states sends none of the three.
        if present(r, p, "worker_state")?.is_some() {
            choice(r, p, "worker_state", WORKER_STATES)?;
        }
        time(r, p, "active_at", false)?;
        // When the worker's own log was last written and which log; a CLI before it sends none.
        if let Some(activity) = present(r, p, "activity")? {
            let path = join(p, "activity");
            if !activity.is_object() {
                return Err(bad(p, "activity", "expected an object"));
            }
            time(activity, &path, "at", true)?;
            name(activity, &path, "source", true)?;
        }
        if let Some(stalled) = present(r, p, "stalled")? {
            let path = join(p, "stalled");
            if !stalled.is_object() {
                return Err(bad(p, "stalled", "expected an object"));
            }
            time(stalled, &path, "since", true)?;
            if let Some(alarm) = present(stalled, &path, "alarm")? {
                let path = join(&path, "alarm");
                time(alarm, &path, "at", true)?;
                string(alarm, &path, "notice", false)?;
            }
        }
        // Prerequisites, met or not: a CLI before dependencies sends neither.
        for key in ["depends_on", "blocked_by"] {
            each(r, p, key, false, |d, p| {
                name(d, p, "project", true)?;
                unsigned(d, p, "id")?;
                string(d, p, "title", true)?;
                string(d, p, "label", false)?;
                name(d, p, "status", true)
            })?;
        }
        string(r, p, "note", false)?;
        if r["status"] == "blocked" && !r["note"].as_str().is_some_and(|s| !s.trim().is_empty()) {
            return Err(bad(p, "note", "a blocked step needs its reason"));
        }
        if r["status"] == "cancelled" {
            cancel(r, p)?;
        }
        // A CLI before kinds sends neither.
        string(r, p, "kind", false)?;
        if let Some(burn) = present(r, p, "burn")? {
            step_burn(burn, &join(p, "burn"))?;
        }
        Ok(())
    })?;
    // A CLI before worker states sends no count of stalled steps.
    if present(v, path, "stalled")?.is_some() {
        unsigned(v, path, "stalled")?;
    }
    each(v, path, "models", true, |r, p| {
        name(r, p, "model", true)?;
        string(r, p, "role", true)?;
        choice(r, p, "state", &["working", "idle", "done"])
    })?;
    let burn = object(v, path, "burn_to_finish")?;
    let p = join(path, "burn_to_finish");
    range(burn, &p, "claude_pct")?;
    range(burn, &p, "codex_pct")?;
    if present(burn, &p, "antigravity_pct")?.is_some() {
        range(burn, &p, "antigravity_pct")?;
    }
    choice(burn, &p, "basis", BASES)?;
    // A CLI before step kinds sends neither count.
    if present(burn, &p, "open_steps")?.is_some() {
        unsigned(burn, &p, "open_steps")?;
        let counts = object(burn, &p, "default_steps")?;
        let c = join(&p, "default_steps");
        unsigned(counts, &c, "claude")?;
        unsigned(counts, &c, "codex")?;
    }
    unsigned(v, path, "questions_open")?;
    choice(v, path, "control", &["running", "paused", "halted"])?;
    // The card's view, which a cancel of it echoes; a CLI before views sends none.
    if present(v, path, "seen")?.is_some() {
        let p = join(path, "seen");
        if v["seen"]["id"] != v["id"] || v["seen"]["kind"] != v["source"] {
            return Err(bad(&p, "id", "expected the card's own id and kind"));
        }
        view(&v["seen"], &p)?;
    }
    released(v, path)?;
    unrecognized(v, path)?;
    time(v, path, "updated_at", true)
}

/// What a burn figure rests on: finished steps of the same kind, the orchestrator's estimate, or
/// the CLI's stated default while there is no history.
const BASES: &[&str] = &["measured", "estimate", "default"];

/// An open step's figure per plan and, on a running step, what it used so far.
fn step_burn(v: &Value, path: &str) -> R {
    for plan in ["claude", "codex"] {
        let figure = object(v, path, plan)?;
        let p = join(path, plan);
        range(figure, &p, "left_pct")?;
        choice(figure, &p, "basis", BASES)?;
        unsigned(figure, &p, "history")?;
    }
    if let Some(so_far) = present(v, path, "so_far")? {
        let p = join(path, "so_far");
        if !so_far.is_object() {
            return Err(format!("field `{p}`: expected an object"));
        }
        nums(so_far, &p, &[], &["claude_pct", "codex_pct"])?;
    }
    Ok(())
}

/// A card's view: its id, kind, owner and plan revision, as the CLI writes it.
fn view(v: &Value, path: &str) -> R {
    if !v.is_object() {
        return Err(format!("field `{path}`: expected an object"));
    }
    name(v, path, "id", true)?;
    choice(v, path, "kind", &["derived", "registered"])?;
    if v.get("owner").is_none() {
        return Err(bad(path, "owner", "missing"));
    }
    name(v, path, "owner", false)?;
    if v.get("plan_revision").is_none() {
        return Err(bad(path, "plan_revision", "missing"));
    }
    // Every card has one, a digest of its step titles, registered cards included.
    if !v["plan_revision"].as_str().is_some_and(revision) {
        return Err(bad(path, "plan_revision", "expected 16 hexadecimal digits"));
    }
    Ok(())
}

/// A plan revision as the CLI writes it: 16 lowercase hexadecimal digits.
fn revision(s: &str) -> bool {
    s.len() == 16
        && s.bytes()
            .all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
}

fn projects(v: &Value) -> R {
    if v.get("inbox_results").is_none() {
        unsigned(v, "", "inbox_applied")?;
    } else {
        // An item's identity is {id, op}: a restored console starts its ids again, so rows may
        // share an id with different keys, never an identity.
        let mut identities = std::collections::HashSet::new();
        let mut identity = |row: &Value, path: &str| {
            unsigned(row, path, "id")?;
            let id = row["id"].as_u64().unwrap_or(0);
            if id == 0 {
                return Err(bad(path, "id", "expected a positive inbox id"));
            }
            let op = row.get("op").ok_or_else(|| bad(path, "op", "missing"))?;
            if !op.is_null() && !op.as_str().is_some_and(crate::oracle::valid_op) {
                return Err(bad(
                    path,
                    "op",
                    "expected a hexadecimal operation key or null",
                ));
            }
            if !identities.insert((id, op.as_str().map(str::to_owned))) {
                return Err(bad(path, "op", "expected a distinct inbox identity"));
            }
            Ok(())
        };
        each(v, "", "inbox_results", true, |row, path| {
            identity(row, path)?;
            choice(
                row,
                path,
                "outcome",
                &[
                    "applied",
                    "rejected",
                    "undeliverable",
                    "delivered_by_hand",
                    "stopped_holding",
                ],
            )?;
            // A CLI before revisions sends none.
            if row.get("rev").is_some() && !row["rev"].as_u64().is_some_and(|rev| rev > 0) {
                return Err(bad(path, "rev", "expected a positive outcome revision"));
            }
            // An applied item's reason is null, or says what it could not do, as a cancel whose
            // stop notice was not sent; every other outcome, a cancel that stopped holding
            // included, says why.
            let plain = row["outcome"] == "applied" && row.get("reason") == Some(&Value::Null);
            if !plain
                && !row["reason"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty() && s.chars().count() <= 120)
            {
                return Err(bad(path, "reason", "expected a short outcome reason"));
            }
            Ok(())
        })?;
        each(v, "", "inbox_done", false, identity)?;
    }
    // What the CLI takes beyond answers and the session and priority controls; a CLI before
    // capabilities sends none.
    each(v, "", "capabilities", false, |row, path| {
        if row
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.len() <= 300)
        {
            Ok(())
        } else {
            Err(format!("field `{path}`: expected a capability name"))
        }
    })?;
    each(v, "", "plans", true, |r, p| {
        choice(r, p, "plan", &["claude", "codex"])?;
        nums(
            r,
            p,
            &["used_pct", "burn_window_h"],
            &["burn_pct_per_day", "burn_span_h"],
        )?;
        burn_basis(r, p)?;
        time(r, p, "resets_at", true)
    })?;
    nums(
        object(v, "", "need")?,
        "need",
        &["claude_pct", "codex_pct"],
        &[],
    )?;
    each(v, "", "projects", true, |row, path| {
        project(row, path, v.get("inbox_results").is_some())
    })?;
    each(v, "", "done", true, |r, p| {
        name(r, p, "id", true)?;
        string(r, p, "title", true)?;
        time(r, p, "finished_at", true)?;
        string(r, p, "summary", false)?;
        released(r, p)?;
        unrecognized(r, p)?;
        // A CLI before outcomes sends none: its finished projects are done.
        match r.get("outcome").and_then(Value::as_str) {
            None if r.get("outcome").is_none_or(Value::is_null) => Ok(()),
            Some("done") if r.get("cancel").is_none_or(Value::is_null) => Ok(()),
            Some("done") => Err(bad(p, "cancel", "a done project has no cancel")),
            Some("cancelled") => cancel(r, p),
            _ => Err(bad(p, "outcome", "expected done | cancelled")),
        }
    })?;
    each(v, "", "questions", true, question)?;
    if let Some(s) = present(v, "", "summary")? {
        time(s, "summary", "since", true)?;
        time(s, "summary", "until", false)?;
        unsigned(s, "summary", "answered")?;
        unsigned(s, "summary", "deferred")?;
        each(s, "summary", "items", true, |r, p| {
            name(r, p, "qid", true)?;
            name(r, p, "project", false)?;
            string(r, p, "answer", false)?;
            num(r, p, "confidence", false)
        })?;
    }
    if let Some(p) = present(v, "", "profile")? {
        name(p, "profile", "version", false)?;
        num(p, "profile", "score_pct", false)?;
        string(p, "profile", "scored_on", false)?;
        time(p, "profile", "rebuilt_at", false)?;
    }
    Ok(())
}

pub(crate) fn oracle_answer(v: &Value) -> Result<Value, String> {
    name(v, "", "qid", true)?;
    selection(v, "")?;
    let labels = rows(v, "", "labels", true)?;
    let own = v["own"].as_str();
    let has_answer = match own {
        Some(text) => labels.is_empty() && !text.trim().is_empty(),
        None => !labels.is_empty(),
    };
    if !has_answer {
        return Err(bad("", "own", "send option labels or your own answer"));
    }
    let mut labels = labels.to_vec();
    labels.sort_unstable_by(|a, b| a.as_str().cmp(&b.as_str()));
    Ok(serde_json::json!({"qid": v["qid"], "labels": labels, "own": own}))
}

pub(crate) fn oracle_question(v: &Value, feed: &Value) -> R {
    let q = feed["questions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|q| q["qid"] == v["qid"])
        .ok_or_else(|| bad("", "qid", "not in the current projects feed"))?;
    if q["state"] == "closed" {
        return Err(bad("", "qid", "this question is closed"));
    }
    let labels = rows(v, "", "labels", true)?;
    if (q["multi"] != true && labels.len() > 1)
        || labels.iter().enumerate().any(|(i, label)| {
            labels[..i].contains(label)
                || !q["options"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|o| o["label"] == *label)
        })
    {
        return Err(bad(
            "",
            "labels",
            "send distinct options from this question",
        ));
    }
    Ok(())
}

/// Refuse a session control unless the feed routes it to the session the page displayed.
pub(crate) fn oracle_project(v: &Value, feed: &Value) -> R {
    let project = feed["projects"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|p| p["id"] == v["project"])
        .ok_or_else(|| {
            bad(
                "",
                "project",
                "not on the board in the current projects feed",
            )
        })?;
    if v["action"] == "cancel" {
        if !capable(feed, "cancel") {
            return Err(bad(
                "",
                "action",
                "The oracle CLI does not take cancels yet",
            ));
        }
        return cancellable(v, project);
    }
    if !is_session_action(v) {
        return Ok(());
    }
    // A feed without routes comes from a CLI that cannot check the binding it is handed.
    let route = project["control_route"].as_object().ok_or_else(|| {
        bad(
            "",
            "project",
            "The oracle CLI does not check session bindings yet",
        )
    })?;
    if route.get("deliverable") != Some(&Value::Bool(true)) {
        let reason = route.get("reason").and_then(Value::as_str);
        return Err(bad("", "project", reason.unwrap_or("No session is bound")));
    }
    if control_session(project) != v["session"].as_str() {
        return Err(bad(
            "",
            "session",
            "the project's session changed; review the card and try again",
        ));
    }
    Ok(())
}

/// Whether the feed's CLI takes this inbox request: the console offers only what its producer reads.
pub(crate) fn capable(feed: &Value, capability: &str) -> bool {
    feed["capabilities"]
        .as_array()
        .is_some_and(|names| names.iter().any(|name| name == capability))
}

/// A cancel closes the card whatever its route and halts nothing, and a step cancel needs a step
/// that is still work to do. A step is its position and its title.
fn cancellable(v: &Value, project: &Value) -> R {
    // A cancel applies only to the card the owner saw: its id, kind, owner and plan revision must be
    // the feed's now, compared in the CLI's order and refused with the CLI's reasons.
    let current = &project["seen"];
    if !current.is_object() {
        return Err(bad(
            "",
            "action",
            "The oracle CLI does not take cancels yet",
        ));
    }
    let seen = &v["seen"];
    if !seen.is_object() {
        return Err(bad("", "seen", "the cancel names no view of the card"));
    }
    for (field, name) in [
        ("id", "id"),
        ("kind", "kind"),
        ("owner", "owner"),
        ("plan_revision", "plan revision"),
    ] {
        if seen[field] != current[field] {
            return Err(bad(
                "",
                "seen",
                &format!("the card's {name} changed since you looked"),
            ));
        }
    }
    let Some(title) = v["step"].as_str() else {
        return Ok(());
    };
    let steps = project["steps"].as_array().map_or(&[][..], Vec::as_slice);
    let step = match v["step_index"].as_u64() {
        Some(index) => usize::try_from(index)
            .ok()
            .and_then(|index| steps.get(index))
            .filter(|step| step["title"] == title),
        None => {
            let mut named = steps.iter().filter(|step| step["title"] == title);
            let first = named.next();
            if named.next().is_some() {
                return Err(bad("", "step", "more than one step has this title"));
            }
            first
        }
    }
    .ok_or_else(|| bad("", "step", "not a step of this project"))?;
    match step["status"].as_str() {
        Some("done") => Err(bad("", "step", "this step is done")),
        Some("cancelled") => Err(bad("", "step", "this step is cancelled")),
        _ => Ok(()),
    }
}

/// Pause, resume, halt and note go only to a deliverable session.
fn is_session_action(v: &Value) -> bool {
    matches!(
        v["action"].as_str(),
        Some("pause" | "resume" | "halt" | "note")
    )
}

pub(crate) fn oracle_control(v: &Value) -> Result<Value, String> {
    name(v, "", "project", true)?;
    choice(v, "", "action", CONTROL_ACTIONS)?;
    let mut control = serde_json::json!({"project": v["project"], "action": v["action"]});
    if v["action"] == "note" {
        let text = need(v, "", "text")?
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.chars().take(4001).count() <= 4000)
            .ok_or_else(|| bad("", "text", "expected 1 to 4,000 characters"))?;
        control["text"] = serde_json::json!(text);
    } else if v.get("text").is_some() {
        return Err(bad("", "text", "only allowed with note"));
    }
    if v["action"] == "cancel" {
        // A cancel identifies the card, not a session.
        if v.get("session").is_some() {
            return Err(bad("", "session", "a cancel names no session"));
        }
        if present(v, "", "step")?.is_some() {
            let step = v["step"]
                .as_str()
                .filter(|s| !s.trim().is_empty() && s.chars().take(4001).count() <= 4000)
                .ok_or_else(|| bad("", "step", "expected a step title"))?;
            control["step"] = serde_json::json!(step);
            if present(v, "", "step_index")?.is_some() {
                unsigned(v, "", "step_index")?;
                control["step_index"] = v["step_index"].clone();
            }
        } else if v.get("step_index").is_some() {
            return Err(bad("", "step_index", "only allowed with step"));
        }
        if present(v, "", "seen")?.is_some() {
            view(&v["seen"], "seen")?;
            control["seen"] = v["seen"].clone();
        }
        if present(v, "", "reason")?.is_some() {
            let reason = v["reason"]
                .as_str()
                .map(str::trim)
                .filter(|s| {
                    !s.contains(['\n', '\r'])
                        && s.chars().take(CANCEL_REASON_LIMIT + 1).count() <= CANCEL_REASON_LIMIT
                })
                .ok_or_else(|| bad("", "reason", "expected one line of at most 200 characters"))?;
            if !reason.is_empty() {
                control["reason"] = serde_json::json!(reason);
            }
        }
        return Ok(control);
    }
    for key in ["step", "step_index", "seen", "reason"] {
        if v.get(key).is_some() {
            return Err(bad("", key, "only allowed with cancel"));
        }
    }
    if is_session_action(v) {
        name(v, "", "session", true)?;
        control["session"] = v["session"].clone();
    } else if v.get("session").is_some() {
        return Err(bad("", "session", "only allowed with a session control"));
    }
    Ok(control)
}

/// The training-data drift check's last result, as `tracegen drift` writes `drift-last.json`,
/// wrapped by its producer: `report` is the file, or null with `error` saying why it was not read.
fn drift(v: &Value) -> R {
    string(v, "", "source", false)?;
    string(v, "", "path", false)?;
    let Some(report) = present(v, "", "report")? else {
        return match present(v, "", "error")? {
            Some(Value::String(s)) if !s.trim().is_empty() => Ok(()),
            _ => Err(bad("", "error", "expected why the report was not read")),
        };
    };
    string(v, "", "error", false)?;
    let p = "report";
    if !report.is_object() {
        return Err(format!("field `{p}`: expected an object"));
    }
    unsigned(report, p, "schema_version")?;
    unsigned(report, p, "checked_at_unix")?;
    if !matches!(need(report, p, "status")?.as_u64(), Some(0..=2)) {
        return Err(bad(p, "status", "expected 0, 1 or 2"));
    }
    for key in ["changes", "invalid_handwritten", "stale_recorded"] {
        let list = need(report, p, key)?
            .as_array()
            .ok_or_else(|| bad(p, key, "expected a list"))?;
        if let Some(i) = list.iter().position(|x| !x.is_string()) {
            return Err(format!("field `{p}.{key}[{i}]`: expected a string"));
        }
    }
    string(report, p, "duplex_version", false)?;
    string(report, p, "duplex_binary_sha256", false)?;
    boolean(report, p, "applied")?;
    string(report, p, "error", false)
}

pub fn validate(kind: Kind, v: &Value) -> Result<(), String> {
    if !v.is_object() {
        return Err("field `(body)`: expected a JSON object".into());
    }
    match kind {
        Kind::Quota => envelope(v).and_then(|_| quota(v)),
        Kind::Antigravity => envelope(v).and_then(|_| antigravity(v)),
        Kind::Meter => envelope(v).and_then(|_| meter(v)),
        Kind::Routes | Kind::Router => envelope(v).and_then(|_| events(v)),
        Kind::Cloud => cloud(v),
        Kind::Health => health(v),
        Kind::Projects => envelope(v).and_then(|_| projects(v)),
        Kind::Drift => envelope(v).and_then(|_| drift(v)),
        Kind::Procedures => procedure::procedures(v),
        Kind::ProcedureRuns => procedure::runs(v),
    }
}

/// How far ahead of the add-on's clock a producer's timestamp may be before its feed is refused.
pub const SKEW_S: i64 = 300;

/// Refuse a feed whose `at`, or an event's `t`, is ahead of `now` by more than SKEW_S.
pub fn validate_fresh(kind: Kind, v: &Value, now: i64) -> Result<(), String> {
    let ahead = |path: String, iso: Option<&str>| -> R {
        match iso.and_then(parse_rfc3339) {
            Some(t) if t > now + SKEW_S => Err(format!(
                "field `{path}`: {}s ahead of this clock, more than {SKEW_S}s of clock skew",
                t - now
            )),
            _ => Ok(()),
        }
    };
    if kind != Kind::Cloud && kind != Kind::Health {
        ahead("at".into(), v["at"].as_str())?;
    }
    if kind == Kind::Routes || kind == Kind::Router {
        for (i, e) in v["events"].as_array().into_iter().flatten().enumerate() {
            ahead(format!("events[{i}].t"), e["t"].as_str())?;
        }
    }
    Ok(())
}
