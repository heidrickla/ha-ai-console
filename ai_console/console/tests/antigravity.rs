mod common;
use common::*;
use serde_json::json;
use std::sync::atomic::Ordering;

#[test]
fn native_quota_is_independent_protected_and_survives_restart() {
    let r = rig("native-quota");
    let doc = fixture_json("antigravity.json");
    r.clock.store(
        ai_console::clock::parse_rfc3339(doc["at"].as_str().unwrap()).unwrap(),
        Ordering::SeqCst,
    );
    assert_eq!(
        post(&r, "quota", &fixture("quota.json"), workstation()).status,
        204
    );
    assert_eq!(post(&r, "antigravity", &doc.to_string(), None).status, 403);
    assert_eq!(
        post(&r, "antigravity", &doc.to_string(), workstation()).status,
        204
    );
    assert_eq!(
        post(&r, "quota", &fixture("quota.json"), workstation()).status,
        204
    );
    let feeds = json(&get(&r, "/api/feeds"));
    assert_eq!(feeds["feeds"]["antigravity"]["data"], doc);
    assert_eq!(feeds["feeds"]["quota"]["data"], fixture_json("quota.json"));
    let again = build(r.dir.clone(), |_| {});
    assert_eq!(
        json(&get(&again, "/api/feeds"))["feeds"]["antigravity"]["data"],
        doc
    );
}

#[test]
fn native_quota_refuses_invented_readings_and_accepts_unknown_reset() {
    let r = rig("native-invalid");
    let doc = fixture_json("antigravity.json");
    r.clock.store(
        ai_console::clock::parse_rfc3339(doc["at"].as_str().unwrap()).unwrap(),
        Ordering::SeqCst,
    );
    for (key, value) in [
        ("used_pct", json!(101)),
        ("remaining_pct", json!(-1)),
        ("remaining_pct", json!(80)),
        ("window", json!("overall")),
        ("resets_at", json!("1970-01-01T00:00:00Z")),
    ] {
        let mut bad = doc.clone();
        bad["windows"][0][key] = value;
        assert_eq!(
            post(&r, "antigravity", &bad.to_string(), workstation()).status,
            400,
            "{key}"
        );
    }
    assert_eq!(
        post(&r, "antigravity", &doc.to_string(), workstation()).status,
        204
    );
}

#[test]
fn actual_collector_fractional_readings_remain_canonical() {
    let r = rig("native-fractional");
    let doc = fixture_json("antigravity-fractional.json");
    r.clock.store(
        ai_console::clock::parse_rfc3339(doc["at"].as_str().unwrap()).unwrap(),
        Ordering::SeqCst,
    );
    for row in doc["windows"].as_array().unwrap() {
        assert_eq!(
            row["used_pct"].as_f64().unwrap(),
            100.0 - row["remaining_pct"].as_f64().unwrap()
        );
    }
    assert_eq!(
        post(
            &r,
            "antigravity",
            &fixture("antigravity-fractional.json"),
            workstation()
        )
        .status,
        204
    );
    let mut inconsistent = doc;
    inconsistent["windows"][0]["remaining_pct"] = json!(99.5);
    inconsistent["windows"][0]["used_pct"] = json!(0.5001);
    assert_eq!(
        post(&r, "antigravity", &inconsistent.to_string(), workstation()).status,
        400
    );
    inconsistent["windows"][0]["used_pct"] = json!(0.5);
    assert_eq!(
        post(&r, "antigravity", &inconsistent.to_string(), workstation()).status,
        204
    );
}

#[test]
fn collector_readings_that_lose_a_unit_in_parsing_are_accepted() {
    // The collector's exact text for a 0.8474337369372327 fraction: used is 100 - remaining
    // there, but parsing both back here lands used one unit in the last place away.
    let r = rig("native-rounding");
    let body = r#"{"v":1,"at":"2026-12-27T09:00:00Z","provider":"antigravity","source":"native-cli","windows":[{"model_group":"Gemini Models","window":"week","remaining_pct":84.74337369372327,"used_pct":15.256626306276729,"resets_at":"2026-12-28T23:28:38Z"}]}"#;
    r.clock.store(
        ai_console::clock::parse_rfc3339("2026-12-27T09:00:00Z").unwrap(),
        Ordering::SeqCst,
    );
    assert_eq!(post(&r, "antigravity", body, workstation()).status, 204);
}
