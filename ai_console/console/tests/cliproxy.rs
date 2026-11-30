//! The model proxy's management API against a stand-in proxy on 127.0.0.1.
mod common;
use std::collections::HashMap;

use ai_console::cliproxy::{
    client_tag, credentials_from, drain_usage, harness, pull_credentials, usage_event,
};
use ai_console::options::Secret;
use ai_console::pull::agent;
use common::*;
use serde_json::{Value, json};

const KEY: &str = "mgmt-key-example-7f3a";
const CREDS: &str = "/v8/management/credentials";
const QUEUE: &str = "/v8/management/observability/usage/queue";
const READ: &str = "/v8/management/credentials/quota/read";
/// What the proxy hands over that must never reach /data or the page.
const NEVER_KEPT: [&str; 9] = [
    KEY,
    "sk-ant-example-not-a-real-key",
    "client-key-example-one",
    "client-key-example-two",
    "acct-example-1",
    "/data/auths",
    "0000example",
    "copilot-account-example",
    "ghu_example-grant-token",
];

fn proxy_routes() -> Routes {
    HashMap::from([
        (CREDS.to_string(), (401, fixture("proxy-credentials.json"))),
        (QUEUE.to_string(), (401, fixture("proxy-usage-queue.json"))),
        (
            READ.to_string(),
            (
                401,
                r#"{"id":"codex-main.json","auth_index":"a1","pace":{}}"#.into(),
            ),
        ),
    ])
}

fn proxy_rig(tag: &str, base: &str, key: &str) -> Rig {
    rig_with(tag, |c| {
        c.cliproxy_url = base.to_string();
        c.cliproxy_key = Secret::new(key);
    })
}

fn feeds(r: &Rig) -> Value {
    json(&get(r, "/api/feeds"))
}

fn stored(r: &Rig) -> String {
    ["proxy", "proxy_usage"]
        .iter()
        .map(|n| std::fs::read_to_string(r.dir.join("feeds").join(format!("{n}.json"))).unwrap())
        .collect()
}

fn refresh(r: &Rig, body: &str) -> ai_console::app::Reply {
    ai_console::cliproxy::refresh(&r.app, body.as_bytes())
}

#[test]
fn credentials_and_usage_are_read_with_the_key_and_kept_to_the_listed_fields() {
    let up = upstream(proxy_routes(), KEY);
    let r = proxy_rig("proxy-ok", &up.base, KEY);
    pull_credentials(&r.app, &agent());
    drain_usage(&r.app, &agent());
    let seen = up.seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 2, "{seen:?}");
    assert!(seen.iter().all(|l| l.ends_with("auth=true")), "{seen:?}");
    assert!(
        seen.iter().any(|l| l.contains("usage/queue?count=500 ")),
        "{seen:?}"
    );

    let f = feeds(&r);
    assert_eq!(
        f["cliproxy"],
        json!({"configured": true, "key_set": true, "stopped": null})
    );
    let proxy = &f["feeds"]["proxy"];
    assert!(proxy["error"].is_null(), "{proxy}");
    // The entry without an id is dropped; the record without a time, the string and the one
    // older than 24 hours are not kept.
    assert_eq!(proxy["data"]["credentials"].as_array().unwrap().len(), 7);
    let usage = &f["feeds"]["proxy_usage"];
    assert_eq!(usage["data"]["events"].as_array().unwrap().len(), 3);
    assert_eq!(usage["events_total"], json!(3));

    // The page and its check are built against these shapes; the fixture is what this produces.
    let mut data = proxy["data"].clone();
    data.as_object_mut().unwrap().remove("at");
    let mut events = usage["data"].clone();
    events.as_object_mut().unwrap().remove("at");
    let golden = fixture_json("proxy-feeds.json");
    assert_eq!(data, golden["proxy"]);
    assert_eq!(events, golden["proxy_usage"]);
    assert_eq!(usage["totals"], golden["proxy_usage_totals"]);

    let page = text(&get(&r, "/api/feeds"));
    let files = stored(&r);
    for secret in NEVER_KEPT {
        assert!(!page.contains(secret), "{secret} reached the page");
        assert!(!files.contains(secret), "{secret} reached /data");
    }
}

#[test]
fn the_proxy_feeds_survive_a_restart() {
    let up = upstream(proxy_routes(), KEY);
    let r = proxy_rig("proxy-restart", &up.base, KEY);
    pull_credentials(&r.app, &agent());
    drain_usage(&r.app, &agent());
    let again = build(r.dir.clone(), |_| {});
    assert!(
        again.app.discarded().is_empty(),
        "{:?}",
        again.app.discarded()
    );
    let f = json(&get(&again, "/api/feeds"));
    assert_eq!(f["feeds"]["proxy"]["present"], json!(true));
    assert_eq!(f["feeds"]["proxy_usage"]["events_total"], json!(3));
    assert_eq!(f["cliproxy"]["configured"], json!(false));
}

#[test]
fn a_refused_key_stops_every_proxy_read_and_is_never_shown() {
    let up = upstream(proxy_routes(), "the-proxy-wants-another-key");
    let r = proxy_rig("proxy-401", &up.base, KEY);
    pull_credentials(&r.app, &agent());
    assert_eq!(up.seen.lock().unwrap().len(), 1);
    // Nothing more is sent: each refused key counts toward the proxy's 30-minute ban.
    drain_usage(&r.app, &agent());
    pull_credentials(&r.app, &agent());
    assert_eq!(refresh(&r, r#"{"id":"codex-main.json"}"#).status, 409);
    assert_eq!(up.seen.lock().unwrap().len(), 1);

    let f = feeds(&r);
    let stopped = f["cliproxy"]["stopped"].as_str().unwrap();
    assert!(
        stopped.contains("HTTP 401") && stopped.contains("stopped"),
        "{stopped}"
    );
    for name in ["proxy", "proxy_usage"] {
        assert_eq!(f["feeds"][name]["error"], json!(stopped), "{name}");
    }
    assert!(!text(&get(&r, "/api/feeds")).contains(KEY));
}

#[test]
fn without_a_key_the_proxy_is_never_called() {
    let up = upstream(proxy_routes(), KEY);
    let r = proxy_rig("proxy-nokey", &up.base, "");
    pull_credentials(&r.app, &agent());
    drain_usage(&r.app, &agent());
    assert!(up.seen.lock().unwrap().is_empty());
    let f = feeds(&r);
    assert_eq!(f["cliproxy"]["key_set"], json!(false));
    for name in ["proxy", "proxy_usage"] {
        assert_eq!(
            f["feeds"][name]["error"],
            json!(null),
            "{name}: not set is no failure"
        );
        assert_eq!(
            f["feeds"][name]["unconfigured"],
            json!("cliproxy_management_key"),
            "{name}"
        );
    }
}

#[test]
fn an_unconfigured_proxy_is_off_and_says_so() {
    let r = rig("proxy-off");
    let f = feeds(&r);
    assert_eq!(f["cliproxy"]["configured"], json!(false));
    assert_eq!(f["feeds"]["proxy"]["present"], json!(false));
    let reply = refresh(&r, r#"{"id":"x"}"#);
    assert_eq!(reply.status, 409);
    assert!(text(&reply).contains("cliproxy_url"));
}

#[test]
fn a_refresh_reads_the_credential_then_the_list_and_is_throttled() {
    let up = upstream(proxy_routes(), KEY);
    let r = proxy_rig("proxy-refresh", &up.base, KEY);
    let reply = refresh(&r, r#"{"id":"codex-main.json"}"#);
    assert_eq!(reply.status, 200, "{}", text(&reply));
    let seen = up.seen.lock().unwrap().clone();
    assert!(seen[0].starts_with(&format!("POST {READ} ")) && seen[0].ends_with("auth=true"));
    assert!(seen[1].starts_with(&format!("GET {CREDS} ")), "{seen:?}");
    assert_eq!(feeds(&r)["feeds"]["proxy"]["present"], json!(true));

    assert_eq!(refresh(&r, r#"{"id":"codex-main.json"}"#).status, 429);
    r.mono.fetch_add(10, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(refresh(&r, r#"{"id":"codex-main.json"}"#).status, 200);
    for bad in ["", "{}", r#"{"id":""}"#, r#"{"id":7}"#, "not json"] {
        assert_eq!(refresh(&r, bad).status, 400, "{bad}");
    }
}

#[test]
fn a_refresh_the_proxy_cannot_answer_names_the_reason() {
    let mut routes = proxy_routes();
    routes.insert(
        READ.into(),
        (502, r#"{"error":"usage endpoint unreachable"}"#.into()),
    );
    let up = upstream(routes, KEY);
    let r = proxy_rig("proxy-refresh-bad", &up.base, KEY);
    let reply = refresh(&r, r#"{"id":"codex-main.json"}"#);
    assert_eq!(reply.status, 502);
    assert!(
        text(&reply).contains("usage endpoint unreachable"),
        "{}",
        text(&reply)
    );

    routes = proxy_routes();
    routes.remove(READ);
    let up = upstream(routes, KEY);
    let r = proxy_rig("proxy-refresh-404", &up.base, KEY);
    assert_eq!(refresh(&r, r#"{"id":"gone"}"#).status, 404);
}

#[test]
fn a_provider_refusing_the_read_does_not_stop_the_proxy_reads() {
    let mut routes = proxy_routes();
    routes.insert(
        READ.into(),
        (403, r#"{"error":"token revoked upstream"}"#.into()),
    );
    let up = upstream(routes, KEY);
    let r = proxy_rig("proxy-refresh-403", &up.base, KEY);
    let reply = refresh(&r, r#"{"id":"codex-main.json"}"#);
    assert_eq!(reply.status, 502);
    assert!(text(&reply).contains("token revoked upstream"));
    // The list answered, so it was the provider that refused, not the management key.
    assert!(feeds(&r)["cliproxy"]["stopped"].is_null());
}

#[test]
fn a_client_key_is_kept_only_as_a_short_hash() {
    let tag = client_tag("client-key-example-one");
    let t = tag.as_str().unwrap();
    assert!(t.starts_with("k-") && t.len() == 10, "{t}");
    assert!(t[2..].chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(tag, client_tag(" client-key-example-one "));
    assert_ne!(tag, client_tag("client-key-example-two"));
    assert!(client_tag("").is_null());

    let queue: Vec<Value> = fixture_json("proxy-usage-queue.json")
        .as_array()
        .unwrap()
        .clone();
    let e = usage_event(&queue[0]).unwrap();
    assert_eq!(e["client"], tag);
    assert!(!e.to_string().contains("client-key-example-one"));
    // The time is kept in UTC to the second; tokens come from the non-overlapping breakdown.
    assert_eq!(e["t"], json!("2026-11-17T07:59:58Z"));
    assert_eq!(
        (&e["input"], &e["cache_read"], &e["output"]),
        (&json!(1200), &json!(18000), &json!(300))
    );
    assert_eq!(e["harness"], json!("codex_cli_rs"));
}

#[test]
fn the_harness_is_the_user_agents_product() {
    assert_eq!(harness("claude-cli/2.1.0 (external, cli)"), "claude-cli");
    assert_eq!(harness("OpenCode/1.0"), "opencode");
    assert_eq!(harness(""), "unknown");
    assert_eq!(harness("   "), "unknown");
}

#[test]
fn the_totals_split_the_last_hour_from_the_day() {
    let up = upstream(proxy_routes(), KEY);
    let r = proxy_rig("proxy-totals", &up.base, KEY);
    drain_usage(&r.app, &agent());
    let t = feeds(&r)["feeds"]["proxy_usage"]["totals"].clone();
    assert_eq!(t["hour"]["all"]["requests"], json!(2));
    assert_eq!(t["day"]["all"]["requests"], json!(3));
    assert_eq!(t["day"]["all"]["failures"], json!(1));
    assert_eq!(t["hour"]["all"]["cache_read"], json!(58000));
    assert_eq!(t["hour"]["all"]["cache_write"], json!(3000));
    // 58,000 read of 1,700 + 58,000 + 3,000 prompt tokens.
    let rate = t["hour"]["all"]["hit_rate"].as_f64().unwrap();
    assert!((rate - 58000.0 / 62700.0).abs() < 1e-9, "{rate}");
    let harnesses: Vec<&str> = t["day"]["by_harness"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["key"].as_str().unwrap())
        .collect();
    assert_eq!(harnesses.len(), 3);
    assert!(harnesses.contains(&"opencode"), "{harnesses:?}");
    // A day with nothing in it has no hit rate rather than a zero one.
    r.clock
        .fetch_add(3 * 86_400, std::sync::atomic::Ordering::SeqCst);
    let t = feeds(&r)["feeds"]["proxy_usage"]["totals"].clone();
    assert!(t["day"]["all"]["hit_rate"].is_null());
    assert!(t["day"]["all"]["p50_latency_ms"].is_null());
}

#[test]
fn a_full_page_is_followed_by_the_next_up_to_a_cap() {
    let full: Vec<Value> = (0..500)
        .map(|i| json!({"timestamp": "2026-11-17T07:00:00Z", "execution_id": format!("e-{i}"), "model": "m"}))
        .collect();
    let mut routes = proxy_routes();
    routes.insert(QUEUE.into(), (401, Value::Array(full).to_string()));
    let up = upstream(routes, KEY);
    let r = proxy_rig("proxy-pages", &up.base, KEY);
    drain_usage(&r.app, &agent());
    // The stand-in never empties, so the drain stops at its cap of 20 pages in one round.
    assert_eq!(up.seen.lock().unwrap().len(), 20);
    assert_eq!(
        feeds(&r)["feeds"]["proxy_usage"]["events_total"],
        json!(500)
    );
}

#[test]
fn records_read_before_a_failed_page_are_kept() {
    let mut routes = proxy_routes();
    routes.insert(
        QUEUE.into(),
        (200, "[{\"timestamp\": \"2026-11-17T07:00:00Z\"}, 7".into()),
    );
    let up = upstream(routes, KEY);
    let r = proxy_rig("proxy-badpage", &up.base, KEY);
    drain_usage(&r.app, &agent());
    let f = feeds(&r);
    assert!(
        f["feeds"]["proxy_usage"]["error"]
            .as_str()
            .unwrap()
            .contains("not a list")
    );
    assert!(f["cliproxy"]["stopped"].is_null());
}

#[test]
fn a_copilot_credential_carries_its_routed_models_and_why_each_model_is_excluded() {
    let body = json!({"files": [
        {"id": "copilot-a.json", "provider": "copilot", "account": "who@example.com", "models": {
            "routed": ["gpt-5.1", "claude-sonnet-4.5", 7],
            "excluded": [
                {"id": "gpt-4o-mini", "reason": "policy disabled", "since": "2026-11-17T06:00:00.25Z"},
                {"id": "oswe", "reason": "catalog expired", "since": "0001-01-01T00:00:00Z"},
                {"reason": "no id"},
                "gpt-x"
            ]}},
        {"id": "copilot-b.json", "provider": "copilot", "models": {"routed": [], "excluded": []}},
        {"id": "copilot-c.json", "provider": "copilot", "models": {"routed": [], "excluded": [], "catalog": "not read"}},
        {"id": "codex-a.json", "provider": "codex"}
    ]});
    let feed = credentials_from(&body).unwrap();
    let by_id = |id: &str| {
        feed["credentials"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == id)
            .unwrap()["models"]
            .clone()
    };
    assert_eq!(
        by_id("copilot-a.json"),
        json!({"routed": ["gpt-5.1", "claude-sonnet-4.5"], "excluded": [
            {"id": "gpt-4o-mini", "reason": "policy disabled", "since": "2026-11-17T06:00:00Z"},
            {"id": "oswe", "reason": "catalog expired", "since": null}
        ], "catalog": null})
    );
    assert_eq!(
        by_id("copilot-b.json"),
        json!({"routed": [], "excluded": [], "catalog": null})
    );
    assert_eq!(
        by_id("copilot-c.json"),
        json!({"routed": [], "excluded": [], "catalog": "not read"})
    );
    assert!(by_id("codex-a.json").is_null());
    assert!(!feed.to_string().contains("who@example.com"));
}

#[test]
fn a_copilot_quota_keeps_its_snapshots_and_a_missing_field_stays_null() {
    let body = json!({"files": [
        {"id": "copilot-a.json", "provider": "copilot", "copilot_quota": {
            "plan": "individual", "sku": "free_limited_copilot", "reset_at": "2026-12-01T00:00:00Z",
            "error": null, "token": "ghu_secret",
            "snapshots": {
                "chat": {"entitlement": 200, "remaining": 200, "unlimited": false, "observed_at": "2026-11-28T00:51:00Z"},
                "completions": {"entitlement": 2000, "unlimited": false},
                "premium_interactions": "garbled"
            }}},
        {"id": "copilot-b.json", "provider": "copilot", "copilot_quota": {"error": "GitHub answered HTTP 401"}},
        {"id": "codex-a.json", "provider": "codex"}
    ]});
    let feed = credentials_from(&body).unwrap();
    let quota = |id: &str| {
        feed["credentials"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == id)
            .unwrap()["copilot_quota"]
            .clone()
    };
    assert_eq!(
        quota("copilot-a.json"),
        json!({"plan": "individual", "sku": "free_limited_copilot", "reset_at": "2026-12-01T00:00:00Z", "error": null,
        "snapshots": {
            "chat": {"entitlement": 200, "remaining": 200, "unlimited": false, "observed_at": "2026-11-28T00:51:00Z"},
            "completions": {"entitlement": 2000, "remaining": null, "unlimited": false, "observed_at": null},
            "premium_interactions": null
        }})
    );
    assert_eq!(quota("copilot-b.json")["error"], "GitHub answered HTTP 401");
    assert_eq!(
        quota("copilot-b.json")["snapshots"],
        json!({"chat": null, "completions": null, "premium_interactions": null})
    );
    assert!(quota("codex-a.json").is_null());
    assert!(!feed.to_string().contains("ghu_secret"));
}
