//! The model proxy (CLIProxyAPI) read through its v8 management API: the credentials with their
//! pace and affinity, and the usage queue drained into a 24-hour store. Only the fields the pages
//! use are kept, so a raw API key, an id token or a client key never reaches /data or the page.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::app::{App, Reply};
use crate::clock::{format_rfc3339, parse_rfc3339};

/// The credentials, with pace and affinity.
pub const CREDENTIALS: &str = "proxy";
/// The drained usage records.
pub const USAGE: &str = "proxy_usage";
/// The proxy keeps queued records 60 seconds by default; this leaves room for one failed drain.
pub const DRAIN_EVERY: Duration = Duration::from_secs(15);
const MGMT: &str = "/v8/management";
const PAGE: usize = 500;
const MAX_PAGES: usize = 20;
const PACE_STATES: [&str; 7] = [
    "on_pace",
    "over_pace",
    "hold",
    "spend",
    "limited",
    "unknown",
    "not_paced",
];
const VERDICTS: [&str; 6] = ["ok", "over_pace", "hold", "spend", "limited", "unknown"];
/// A Copilot catalog lists a few dozen models; the cap keeps a runaway answer off the page, for the
/// routed and the excluded list each.
const MAX_MODELS: usize = 200;

pub enum Failure {
    /// 401 or 403: the key or the address was refused. Retrying would count toward the proxy's ban.
    Refused(u16),
    Other(String),
}

fn bearer(app: &App) -> String {
    format!("Bearer {}", app.proxy().key().expose())
}

pub(crate) fn refused_text(code: u16) -> String {
    format!(
        "the proxy refused the management key or this address (HTTP {code}); proxy reads are stopped until the add-on restarts"
    )
}

/// One management GET. The key goes only into the Authorization header; ureq's errors do not carry headers.
fn get(agent: &ureq::Agent, app: &App, path: &str) -> Result<String, Failure> {
    let _wire = app.proxy().wire();
    if let Some(why) = app.proxy().blocked() {
        return Err(Failure::Other(why));
    }
    let sent = agent
        .get(format!("{}{MGMT}{path}", app.proxy().url()))
        .header("Authorization", bearer(app))
        .call();
    match sent {
        Ok(mut r) => r
            .body_mut()
            .with_config()
            .limit(16 * 1024 * 1024)
            .read_to_string()
            .map_err(|e| Failure::Other(e.to_string())),
        Err(ureq::Error::StatusCode(code @ (401 | 403))) => {
            app.proxy().stop(&refused_text(code));
            Err(Failure::Refused(code))
        }
        Err(e) => Err(Failure::Other(e.to_string())),
    }
}

fn failed(app: &App, name: &str, f: Failure) {
    match f {
        Failure::Refused(code) => {
            let why = refused_text(code);
            eprintln!("ai-console: {why}");
            app.proxy().stop(&why);
            app.pull_failed(CREDENTIALS, &why);
            app.pull_failed(USAGE, &why);
        }
        Failure::Other(e) => app.pull_failed(name, &e),
    }
}

/// One read of `GET /credentials` into the proxy feed.
pub fn pull_credentials(app: &App, agent: &ureq::Agent) {
    if app.proxy().unset().is_some() {
        return;
    }
    if let Some(why) = app.proxy().blocked() {
        app.pull_failed(CREDENTIALS, &why);
        return;
    }
    match get(agent, app, "/credentials") {
        Ok(body) => match serde_json::from_str::<Value>(&body)
            .map_err(|e| format!("not JSON: {e}"))
            .and_then(|v| credentials_from(&v))
        {
            Ok(doc) => app.ingest_own(CREDENTIALS, doc),
            Err(e) => app.pull_failed(CREDENTIALS, &e),
        },
        Err(f) => failed(app, CREDENTIALS, f),
    }
}

/// Drains the usage queue, page by page. The read is destructive, so what was read is kept even
/// when a later page fails.
pub fn drain_usage(app: &App, agent: &ureq::Agent) {
    if app.proxy().unset().is_some() {
        return;
    }
    if let Some(why) = app.proxy().blocked() {
        app.pull_failed(USAGE, &why);
        return;
    }
    let mut events = Vec::new();
    let mut error = None;
    for _ in 0..MAX_PAGES {
        let page = match get(
            agent,
            app,
            &format!("/observability/usage/queue?count={PAGE}"),
        ) {
            Ok(body) => match serde_json::from_str::<Vec<Value>>(&body) {
                Ok(p) => p,
                Err(e) => {
                    error = Some(Failure::Other(format!("usage queue is not a list: {e}")));
                    break;
                }
            },
            Err(f) => {
                error = Some(f);
                break;
            }
        };
        events.extend(page.iter().filter_map(usage_event));
        if page.len() < PAGE {
            break;
        }
    }
    if !events.is_empty() || error.is_none() {
        app.ingest_own(USAGE, json!({"v": 1, "events": events}));
    }
    if let Some(f) = error {
        failed(app, USAGE, f);
    }
}

/// `POST /api/proxy/refresh` with `{"id": ...}`: reads that credential's usage now, then the list.
pub fn refresh(app: &App, body: &[u8]) -> Reply {
    let id = serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|v| v["id"].as_str().map(str::trim).map(str::to_string))
        .filter(|id| !id.is_empty() && id.len() <= 512);
    let Some(id) = id else {
        return Reply::json(
            400,
            &json!({"error": "the body must be {\"id\": \"<credential id>\"}"}),
        );
    };
    if let Some(why) = app.proxy().blocked() {
        return Reply::json(409, &json!({"error": why}));
    }
    if !app.refresh_allowed(&id) {
        return Reply::json(
            429,
            &json!({"error": "this credential was refreshed less than 10 seconds ago"}),
        );
    }
    let wire = app.proxy().wire();
    if let Some(why) = app.proxy().blocked() {
        return Reply::json(409, &json!({"error": why}));
    }
    // The status is read here rather than as an error, so the proxy's reason reaches the page.
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(20)))
        .http_status_as_error(false)
        .max_redirects(0)
        .build()
        .into();
    let sent = agent
        .post(format!(
            "{}{MGMT}/credentials/quota/read",
            app.proxy().url()
        ))
        .header("Authorization", bearer(app))
        .header("Content-Type", "application/json")
        .send(json!({"id": id}).to_string());
    let mut resp = match sent {
        Ok(r) => r,
        Err(e) => return Reply::json(502, &json!({"error": e.to_string()})),
    };
    let status = resp.status().as_u16();
    let said = resp
        .body_mut()
        .with_config()
        .limit(64 * 1024)
        .read_to_string()
        .ok()
        .and_then(|b| serde_json::from_str::<Value>(&b).ok())
        .and_then(|v| v["error"].as_str().map(|e| clip(e, 200)))
        .unwrap_or_default();
    drop(wire);
    let pull = crate::pull::agent();
    match status {
        200 => {
            pull_credentials(app, &pull);
            Reply::json(200, &json!({"ok": true}))
        }
        // A refused key and an upstream that refused the credential both answer 401 or 403; the
        // list call tells them apart, and stops the reads if it was the key.
        401 | 403 => {
            pull_credentials(app, &pull);
            let why = app.proxy().stopped().unwrap_or_else(|| {
                format!("the provider refused the read (HTTP {status}) {said}")
                    .trim()
                    .to_string()
            });
            Reply::json(502, &json!({"error": why}))
        }
        404 => Reply::json(404, &json!({"error": "the proxy has no such credential"})),
        _ => Reply::json(
            502,
            &json!({"error": format!("the proxy answered HTTP {status} {said}").trim()}),
        ),
    }
}

fn clip(s: &str, max: usize) -> String {
    s.trim().chars().take(max).collect()
}

fn text(v: &Value, key: &str, max: usize) -> Value {
    v[key]
        .as_str()
        .map(|s| clip(s, max))
        .filter(|s| !s.is_empty())
        .map_or(Value::Null, Value::String)
}

fn number(v: &Value, key: &str) -> Value {
    v[key]
        .as_f64()
        .filter(|n| n.is_finite())
        .map_or(Value::Null, |_| v[key].clone())
}

fn count(v: &Value, key: &str) -> i64 {
    v[key].as_i64().filter(|n| *n >= 0).unwrap_or(0)
}

/// A time before the epoch is Go's zero time, which the proxy writes for a time it does not know.
pub(crate) fn stamp(v: &Value, key: &str) -> Value {
    v[key]
        .as_str()
        .and_then(parse_rfc3339)
        .filter(|t| *t > 0)
        .map_or(Value::Null, |t| json!(format_rfc3339(t)))
}

fn one_of(v: &Value, key: &str, allowed: &[&str]) -> Value {
    json!(
        v[key]
            .as_str()
            .filter(|s| allowed.contains(s))
            .unwrap_or("unknown")
    )
}

fn pace(p: &Value) -> Value {
    if !p.is_object() {
        return Value::Null;
    }
    let windows: Vec<Value> = p["windows"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|w| w.is_object())
        .map(|w| {
            json!({
                "id": text(w, "id", 64),
                "label": text(w, "label", 64),
                "used_percent": number(w, "used_percent"),
                "window_seconds": number(w, "window_seconds"),
                "resets_at": stamp(w, "resets_at"),
                "elapsed_fraction": number(w, "elapsed_fraction"),
                "pace": number(w, "pace"),
                "verdict": one_of(w, "verdict", &VERDICTS),
            })
        })
        .collect();
    json!({
        "state": one_of(p, "state", &PACE_STATES),
        "demoted": p["demoted"].as_bool().unwrap_or(false),
        "reason": text(p, "reason", 200),
        "observed_at": stamp(p, "observed_at"),
        "age_seconds": number(p, "age_seconds"),
        "source": text(p, "source", 16),
        "windows": windows,
    })
}

/// Which catalog models the proxy routes for a credential (their ids) and which it leaves out and why.
/// The proxy gives this block only for Copilot; elsewhere it is null. `catalog` is the proxy's state
/// of its model catalog when it sends one; until then it is null, and empty lists cannot tell an
/// unread catalog from one that routes nothing.
fn models(m: &Value) -> Value {
    if !m.is_object() {
        return Value::Null;
    }
    let routed: Vec<Value> = m["routed"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|id| id.as_str())
        .filter(|id| !id.is_empty())
        .take(MAX_MODELS)
        .map(|id| Value::from(id.chars().take(128).collect::<String>()))
        .collect();
    let excluded: Vec<Value> = m["excluded"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|x| x.is_object() && !text(x, "id", 128).is_null())
        .take(MAX_MODELS)
        .map(|x| json!({"id": text(x, "id", 128), "reason": text(x, "reason", 200), "since": stamp(x, "since")}))
        .collect();
    json!({"routed": routed, "excluded": excluded, "catalog": text(m, "catalog", 64)})
}

/// GitHub's Copilot quota as the proxy reads it for a Copilot credential. A snapshot or field the
/// answer lacks is null, which the page shows as unreadable, never as zero.
fn copilot_quota(q: &Value) -> Value {
    if !q.is_object() {
        return Value::Null;
    }
    let snapshot = |key: &str| {
        let s = &q["snapshots"][key];
        if !s.is_object() {
            return Value::Null;
        }
        json!({
            "entitlement": number(s, "entitlement"),
            "remaining": number(s, "remaining"),
            "unlimited": s["unlimited"].as_bool().map_or(Value::Null, Value::Bool),
            "observed_at": stamp(s, "observed_at"),
        })
    };
    json!({
        "plan": text(q, "plan", 64),
        "sku": text(q, "sku", 64),
        "reset_at": stamp(q, "reset_at"),
        "error": text(q, "error", 300),
        "snapshots": {
            "chat": snapshot("chat"),
            "completions": snapshot("completions"),
            "premium_interactions": snapshot("premium_interactions"),
        },
    })
}

/// The plan: Codex reports it as a quota signal and in its id token; header names are case-blind.
fn plan(e: &Value) -> Value {
    let signal = e["quota"]["signals"].as_object().and_then(|m| {
        m.iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("x-codex-plan-type"))
            .and_then(|(_, v)| v.as_str())
    });
    signal
        .or_else(|| e["id_token"]["plan_type"].as_str())
        .map(|s| clip(s, 40))
        .filter(|s| !s.is_empty())
        .map_or(Value::Null, Value::String)
}

/// One credential as the page sees it. `account` is never read: for an API-key credential it is the key.
fn credential(e: &Value) -> Option<Value> {
    let id = text(e, "id", 512);
    if id.is_null() {
        return None;
    }
    let kind = match e["account_type"].as_str() {
        Some("oauth") => "subscription",
        Some("api_key") => "api_key",
        _ => "other",
    };
    let affinity = &e["affinity"];
    let cooldowns: Vec<Value> = e["cooldowns"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| c.is_object())
        .map(|c| {
            json!({
                "scope": text(c, "scope", 32),
                "model_key": text(c, "model_key", 128),
                "reason": text(c, "reason", 64),
                "retry_at": stamp(c, "retry_at"),
                "http_status": number(c, "http_status"),
            })
        })
        .collect();
    Some(json!({
        "id": id,
        "auth_index": text(e, "auth_index", 64),
        "provider": text(e, "provider", 64),
        "label": text(e, "label", 128),
        "email": text(e, "email", 256),
        "kind": kind,
        "plan": plan(e),
        "status": text(e, "status", 32),
        "status_message": text(e, "status_message", 200),
        "disabled": e["disabled"].as_bool().unwrap_or(false),
        "unavailable": e["unavailable"].as_bool().unwrap_or(false),
        "requires_sign_in": e["requires_sign_in"].as_bool().unwrap_or(false),
        "priority": number(e, "priority"),
        "next_retry_after": stamp(e, "next_retry_after"),
        "pace": pace(&e["pace"]),
        "affinity": if affinity.is_object() {
            json!({"sessions": number(affinity, "sessions"), "accounts": number(affinity, "accounts"), "sockets": number(affinity, "sockets")})
        } else {
            Value::Null
        },
        "cooldowns": cooldowns,
        "models": models(&e["models"]),
        "copilot_quota": copilot_quota(&e["copilot_quota"]),
    }))
}

/// The proxy's answer to `GET /credentials` (`{"files": [...]}`) as the proxy feed.
pub fn credentials_from(body: &Value) -> Result<Value, String> {
    let files = body["files"]
        .as_array()
        .ok_or("the credentials answer has no files list")?;
    let mut list: Vec<Value> = files.iter().filter_map(credential).collect();
    list.sort_by_key(|c| {
        (
            c["provider"].as_str().unwrap_or_default().to_string(),
            c["id"].as_str().unwrap_or_default().to_string(),
        )
    });
    Ok(json!({"v": 1, "observed_at": stamp(body, "observed_at"), "credentials": list}))
}

/// A client key as a short tag: enough to tell clients apart, too short to stand for the key.
pub fn client_tag(key: &str) -> Value {
    json!(client_fingerprint(key))
}

pub(crate) fn client_fingerprint(key: &str) -> Option<String> {
    let key = key.trim();
    if key.is_empty() {
        return None;
    }
    let digest = Sha256::digest(key.as_bytes());
    Some(format!(
        "k-{}",
        digest[..4]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    ))
}

/// The client harness from the user agent's first product token (`claude-cli/2.1 ...` gives `claude-cli`).
pub fn harness(user_agent: &str) -> String {
    let token = user_agent
        .split(|c: char| c == '/' || c.is_whitespace())
        .next()
        .unwrap_or_default();
    let token = clip(token, 40).to_ascii_lowercase();
    if token.is_empty() {
        "unknown".into()
    } else {
        token
    }
}

/// One queued usage record as a stored event, or None without a readable time. Tokens come from
/// the v2 breakdown, whose buckets do not overlap, else from the flat counts.
pub fn usage_event(r: &Value) -> Option<Value> {
    let t = r["timestamp"].as_str().and_then(parse_rfc3339)?;
    let b = &r["token_breakdown"];
    let (input, cache_read, cache_write, output) = if b["input"].is_object() {
        (
            count(&b["input"], "uncached_tokens"),
            count(&b["input"], "cache_read_tokens"),
            count(&b["input"], "cache_write_tokens"),
            count(&b["output"], "total_tokens"),
        )
    } else {
        let tk = &r["tokens"];
        (
            count(tk, "input_tokens"),
            count(tk, "cache_read_tokens"),
            count(tk, "cache_creation_tokens"),
            count(tk, "output_tokens"),
        )
    };
    let failed = r["failed"].as_bool().unwrap_or(false);
    let auth_index = text(r, "auth_index", 64);
    let model = text(r, "model", 128);
    let id = [&r["execution_id"], &r["request_id"]]
        .into_iter()
        .find_map(|v| v.as_str().filter(|s| !s.trim().is_empty()))
        .map(|s| clip(s, 128))
        .unwrap_or_else(|| {
            let seed = format!("{t}|{auth_index}|{model}|{input}|{output}");
            client_tag(&seed)
                .as_str()
                .unwrap_or_default()
                .replacen("k-", "u-", 1)
        });
    let tier = text(r, "effective_service_tier", 32);
    Some(json!({
        "id": id,
        "t": format_rfc3339(t),
        "auth_index": auth_index,
        "provider": text(r, "provider", 64),
        "model": model,
        "alias": text(r, "alias", 128),
        "latency_ms": number(r, "latency_ms"),
        "ttft_ms": number(r, "ttft_ms"),
        "input": input,
        "output": output,
        "cache_read": cache_read,
        "cache_write": cache_write,
        "failed": failed,
        "status": number(&r["fail"], "status_code"),
        "error": if failed { text(&r["fail"], "body", 160) } else { Value::Null },
        "session": text(r, "session_id", 64),
        "client": client_tag(r["api_key"].as_str().unwrap_or_default()),
        "harness": harness(r["user_agent"].as_str().unwrap_or_default()),
        "service_tier": if tier.is_null() { text(r, "service_tier", 32) } else { tier },
        "stream": r["stream"].as_bool().unwrap_or(false),
    }))
}

/// The median of sorted values; the mean of the middle two when their count is even.
fn median(sorted: &[i64]) -> Option<i64> {
    let n = sorted.len();
    match n {
        0 => None,
        _ if n % 2 == 1 => Some(sorted[n / 2]),
        _ => Some((sorted[n / 2 - 1] + sorted[n / 2]) / 2),
    }
}

#[derive(Default)]
struct Sums {
    requests: u64,
    failures: u64,
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    latency: Vec<i64>,
}

impl Sums {
    fn add(&mut self, e: &Value) {
        self.requests += 1;
        self.failures += u64::from(e["failed"].as_bool().unwrap_or(false));
        self.input += count(e, "input");
        self.output += count(e, "output");
        self.cache_read += count(e, "cache_read");
        self.cache_write += count(e, "cache_write");
        if let Some(ms) = e["latency_ms"].as_i64() {
            self.latency.push(ms);
        }
    }
    fn into_json(mut self, key: Option<&str>) -> Value {
        let prompt = self.input + self.cache_read + self.cache_write;
        self.latency.sort_unstable();
        let mut v = json!({
            "requests": self.requests,
            "failures": self.failures,
            "input": self.input,
            "output": self.output,
            "cache_read": self.cache_read,
            "cache_write": self.cache_write,
            // The share of prompt tokens served from the cache.
            "hit_rate": if prompt > 0 { json!(self.cache_read as f64 / prompt as f64) } else { Value::Null },
            "p50_latency_ms": median(&self.latency),
        });
        if let Some(k) = key {
            v["key"] = json!(k);
        }
        v
    }
}

fn grouped(map: BTreeMap<String, Sums>) -> Value {
    let mut rows: Vec<Value> = map
        .into_iter()
        .map(|(k, s)| s.into_json(Some(&k)))
        .collect();
    rows.sort_by_key(|r| std::cmp::Reverse(r["requests"].as_u64().unwrap_or(0)));
    Value::Array(rows)
}

/// Totals over the last hour and day: all, by credential (auth index), by model and by client harness.
pub fn usage_totals(events: &[Arc<Value>], now: i64) -> Value {
    let mut out = Map::new();
    for (name, span) in [("hour", 3600), ("day", 86_400)] {
        let mut all = Sums::default();
        let mut by: [BTreeMap<String, Sums>; 3] = Default::default();
        for e in events {
            let t = e["t"].as_str().and_then(parse_rfc3339).unwrap_or(0);
            if t < now - span || t > now + 300 {
                continue;
            }
            all.add(e);
            for (map, key) in by.iter_mut().zip(["auth_index", "model", "harness"]) {
                let k = e[key].as_str().unwrap_or("unknown").to_string();
                map.entry(k).or_default().add(e);
            }
        }
        let [cred, model, harness] = by;
        out.insert(
            name.into(),
            json!({
                "all": all.into_json(None),
                "by_credential": grouped(cred),
                "by_model": grouped(model),
                "by_harness": grouped(harness),
            }),
        );
    }
    Value::Object(out)
}
