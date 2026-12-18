mod common;
use ai_console::validate::{Kind, validate};
use common::fixture_json;
use serde_json::{Value, json};

fn walk<'a>(v: &'a mut Value, path: &str) -> &'a mut Value {
    let mut cur = v;
    for seg in path.split('.') {
        cur = match seg.parse::<usize>() {
            Ok(i) => &mut cur[i],
            Err(_) => &mut cur[seg],
        };
    }
    cur
}

fn without(mut v: Value, path: &str) -> Value {
    match path.rsplit_once('.') {
        Some((parent, last)) => walk(&mut v, parent).as_object_mut().unwrap().remove(last),
        None => v.as_object_mut().unwrap().remove(path),
    };
    v
}

fn with(mut v: Value, path: &str, new: Value) -> Value {
    *walk(&mut v, path) = new;
    v
}

const FIXTURES: [(&str, Kind); 10] = [
    ("projects.json", Kind::Projects),
    ("projects-waiting.json", Kind::Projects),
    ("quota.json", Kind::Quota),
    ("meter.json", Kind::Meter),
    ("routes.json", Kind::Routes),
    ("router.json", Kind::Router),
    ("cloud.json", Kind::Cloud),
    ("health.json", Kind::Health),
    ("procedures.json", Kind::Procedures),
    ("procedure-runs.json", Kind::ProcedureRuns),
];

#[test]
fn projects_validation_names_invalid_contract_fields() {
    let p = fixture_json("projects.json");
    for (path, value, error) in [
        ("inbox_results", json!(-1), "inbox_results"),
        (
            "plans.1.burn_pct_per_day",
            json!("unknown"),
            "plans[1].burn_pct_per_day",
        ),
        ("projects.0.state", json!("done"), "projects[0].state"),
        (
            "projects.0.steps.0.status",
            json!(""),
            "projects[0].steps[0].status",
        ),
        (
            "projects.3.steps.2.note",
            json!(null),
            "projects[3].steps[2].note",
        ),
        (
            "projects.3.steps.2.note",
            json!(" "),
            "projects[3].steps[2].note",
        ),
        (
            "projects.0.models.0.state",
            json!("pending"),
            "projects[0].models[0].state",
        ),
        (
            "projects.1.burn_to_finish.claude_pct",
            json!([7, 4]),
            "projects[1].burn_to_finish.claude_pct",
        ),
        ("projects.1.control", json!("pause"), "projects[1].control"),
        (
            "projects.2.control_route.deliverable",
            json!(true),
            "projects[2].control_route.deliverable",
        ),
        (
            "projects.2.control_route.reason",
            json!(null),
            "projects[2].control_route.reason",
        ),
        (
            "questions.0.oracle.decision",
            json!("pending"),
            "questions[0].oracle.decision",
        ),
        (
            "questions.0.options.0.label",
            json!(7),
            "questions[0].options[0].label",
        ),
        ("done.0.summary", json!(7), "done[0].summary"),
        ("capabilities", json!(["cancel", 7]), "capabilities[1]"),
        (
            "projects.1.seen.plan_revision",
            json!("ABC"),
            "projects[1].seen.plan_revision",
        ),
        (
            "projects.1.seen.plan_revision",
            json!(null),
            "projects[1].seen.plan_revision",
        ),
        // A registered card has a revision too.
        (
            "projects.2.seen.plan_revision",
            json!(null),
            "projects[2].seen.plan_revision",
        ),
        // A cancel that stopped holding says which, when and why; unrecognized results say whose.
        (
            "projects.1.released.0.cancel",
            json!(null),
            "projects[1].released[0].cancel",
        ),
        (
            "projects.1.released.0.at",
            json!("later"),
            "projects[1].released[0].at",
        ),
        (
            "projects.1.released.0.reason",
            json!(7),
            "projects[1].released[0].reason",
        ),
        ("projects.1.released", json!({}), "projects[1].released"),
        (
            "projects.1.unrecognized.count",
            json!(0),
            "projects[1].unrecognized.count",
        ),
        (
            "projects.1.unrecognized.agent",
            json!(""),
            "projects[1].unrecognized.agent",
        ),
        (
            "projects.1.unrecognized.version",
            json!(7),
            "projects[1].unrecognized.version",
        ),
        (
            "done.0.released",
            json!([{"step":7}]),
            "done[0].released[0].step",
        ),
        (
            "projects.3.steps.3.cancel.notice",
            json!(7),
            "projects[3].steps[3].cancel.notice",
        ),
        (
            "done.1.cancel.notice",
            json!(false),
            "done[1].cancel.notice",
        ),
        (
            "done.0.unrecognized",
            json!({"agent":"codex","version":null,"count":0,"at":"2026-11-27T05:56:00Z"}),
            "done[0].unrecognized.count",
        ),
        (
            "inbox_results",
            json!([{"id":1,"op":null,"outcome":"stopped_holding","reason":null,"rev":2}]),
            "inbox_results[0].reason",
        ),
        (
            "projects.1.seen.kind",
            json!("registered"),
            "projects[1].seen.id",
        ),
        ("projects.1.seen.owner", json!(7), "projects[1].seen.owner"),
        ("capabilities", json!("cancel"), "capabilities"),
        // A cancelled step or project says who cancelled it and when; a done one has no cancel.
        (
            "projects.3.steps.3.cancel",
            json!(null),
            "projects[3].steps[3].cancel",
        ),
        (
            "projects.3.steps.3.cancel.by",
            json!(""),
            "projects[3].steps[3].cancel.by",
        ),
        ("done.1.cancel.at", json!("yesterday"), "done[1].cancel.at"),
        ("done.1.cancel", json!(null), "done[1].cancel"),
        ("done.1.outcome", json!("dropped"), "done[1].outcome"),
        (
            "done.0.cancel",
            json!({"by":"lewis","at":"2026-11-26T20:00:00Z","reason":null}),
            "done[0].cancel",
        ),
        (
            "inbox_results",
            json!([{"id":1,"op":null,"outcome":"applied","reason":"","rev":1}]),
            "inbox_results[0].reason",
        ),
        (
            "summary.items.0.confidence",
            json!("high"),
            "summary.items[0].confidence",
        ),
    ] {
        names_field(Kind::Projects, &with(p.clone(), path, value), error);
    }
    // A CLI before capabilities sends none.
    let mut minimal = without(without(p, "summary"), "capabilities");
    // A CLI before burn_basis sends a rate, or null, with neither basis nor span.
    minimal["plans"][0]["burn_pct_per_day"] = Value::Null;
    minimal["plans"][0]
        .as_object_mut()
        .unwrap()
        .remove("burn_basis");
    minimal["plans"][0]
        .as_object_mut()
        .unwrap()
        .remove("burn_span_h");
    minimal["plans"][1]
        .as_object_mut()
        .unwrap()
        .remove("burn_basis");
    minimal["plans"][1]
        .as_object_mut()
        .unwrap()
        .remove("burn_span_h");
    minimal["profile"] = json!({"score_pct": 79.0});
    minimal["projects"][0]["orchestrator"] = Value::Null;
    minimal["projects"][0]["control_route"] =
        json!({"deliverable":false,"reason":"No session is bound"});
    minimal["questions"][0]["project"] = Value::Null;
    minimal["summary"] = fixture_json("projects.json")["summary"].clone();
    minimal["summary"]["items"][0]["project"] = Value::Null;
    assert_eq!(validate(Kind::Projects, &minimal), Ok(()));
}

/// A plan's burn basis must agree with whether it has a rate, so the page can never word a missing
/// number as an estimate or a rate as collecting samples.
#[test]
fn burn_basis_agrees_with_whether_the_plan_has_a_rate() {
    let p = fixture_json("projects.json");
    // Both fixture plans carry a rate: one measured over a day, one an estimate over 12 hours.
    assert_eq!(p["plans"][0]["burn_basis"], "measured");
    assert_eq!(p["plans"][1]["burn_basis"], "estimate");
    assert_eq!(validate(Kind::Projects, &p), Ok(()));
    for basis in ["collecting", "stale"] {
        let mut none = with(p.clone(), "plans.1.burn_pct_per_day", Value::Null);
        none = with(none, "plans.1.burn_basis", json!(basis));
        none = without(none, "plans.1.burn_span_h");
        assert_eq!(validate(Kind::Projects, &none), Ok(()), "{basis}");
        names_field(
            Kind::Projects,
            &with(p.clone(), "plans.1.burn_basis", json!(basis)),
            "plans[1].burn_basis",
        );
    }
    for (path, value, error) in [
        ("plans.1.burn_basis", json!("guess"), "plans[1].burn_basis"),
        (
            "plans.0.burn_pct_per_day",
            Value::Null,
            "plans[0].burn_basis",
        ),
        ("plans.1.burn_span_h", Value::Null, "plans[1].burn_span_h"),
        ("plans.1.burn_span_h", json!("12"), "plans[1].burn_span_h"),
    ] {
        names_field(Kind::Projects, &with(p.clone(), path, value), error);
    }
    for basis in ["cycle_average", "estimate"] {
        let one = with(p.clone(), "plans.0.burn_basis", json!(basis));
        assert_eq!(validate(Kind::Projects, &one), Ok(()), "{basis}");
    }
}

/// A CLI from before outcomes sends done rows without one; an applied cancel whose stop notice was
/// not sent says so in its reason, and a cancel that stopped holding says why.
#[test]
fn done_rows_without_an_outcome_and_an_applied_reason_are_accepted() {
    let mut p = fixture_json("projects.json");
    for row in p["done"].as_array_mut().unwrap() {
        let row = row.as_object_mut().unwrap();
        if row["outcome"] == "done" {
            row.remove("outcome");
            row.remove("cancel");
        }
    }
    p["inbox_results"] = json!([{"id":21,"op":"00000000000000000000000000000021","outcome":"applied",
        "reason":"the stop notice was not sent: no session owns the card","rev":1},
        {"id":20,"op":"00000000000000000000000000000020","outcome":"stopped_holding",
        "reason":"a plan call that took effect after the cancel changed the plan it was made against","rev":2}]);
    assert_eq!(validate(Kind::Projects, &p), Ok(()));
    // A CLI before released and unrecognized sends neither.
    for row in p["projects"].as_array_mut().unwrap() {
        let row = row.as_object_mut().unwrap();
        row.remove("released");
        row.remove("unrecognized");
    }
    for row in p["done"].as_array_mut().unwrap() {
        row.as_object_mut().unwrap().remove("released");
    }
    assert_eq!(validate(Kind::Projects, &p), Ok(()));
}

/// An undeliverable note whose text later reached its session another way is delivered by hand,
/// with to whom and when.
#[test]
fn a_note_delivered_by_hand_is_accepted() {
    let mut p = fixture_json("projects.json");
    p["inbox_results"] = json!([{"id":5,"op":null,"outcome":"delivered_by_hand",
        "reason":"to local_f191e0b6-3738-4624-8db6-eadd0a26416d at 2026-11-28T09:00:39Z","rev":2}]);
    assert_eq!(validate(Kind::Projects, &p), Ok(()));
}

/// A newer CLI may send a step status or project state this console does not know; the page shows
/// it as waiting, so the feed is kept rather than refused.
#[test]
fn an_unknown_step_status_or_project_state_is_accepted() {
    let p = fixture_json("projects.json");
    let newer = with(
        with(p, "projects.0.steps.1.status", json!("parked")),
        "projects.0.state",
        json!("parked"),
    );
    assert_eq!(validate(Kind::Projects, &newer), Ok(()));
}

/// The worker state, idle spell and stalled count are optional, and the state takes only the
/// oracle's six values.
#[test]
fn worker_state_and_stalled_fields_are_optional_and_closed() {
    let p = fixture_json("projects.json");
    let stalled = with(
        with(
            with(
                p.clone(),
                "projects.0.steps.1.worker_state",
                json!("stalled"),
            ),
            "projects.0.steps.1.stalled",
            json!({"since":"2026-11-27T03:30:00Z","alarm":null}),
        ),
        "projects.0.stalled",
        json!(1),
    );
    assert_eq!(validate(Kind::Projects, &stalled), Ok(()));
    let path = "projects.0.steps.1.stalled.alarm";
    for reason in [json!(null), json!("owner offline")] {
        let alarm = json!({"at":"2026-11-27T05:31:00Z","notice":reason});
        let feed = with(stalled.clone(), path, alarm);
        assert_eq!(validate(Kind::Projects, &feed), Ok(()));
    }
    for alarm in [
        json!(true),
        json!({"at":"later"}),
        json!({"at":"2026-11-27T05:31:00Z","notice":7}),
    ] {
        let feed = with(stalled.clone(), path, alarm);
        let err = validate(Kind::Projects, &feed).unwrap_err();
        assert!(err.contains("alarm"), "{err}");
    }
    let err = validate(
        Kind::Projects,
        &with(
            p.clone(),
            "projects.0.steps.1.worker_state",
            json!("asleep"),
        ),
    )
    .unwrap_err();
    assert!(err.contains("worker_state"), "{err}");
    let err = validate(
        Kind::Projects,
        &with(
            stalled.clone(),
            "projects.0.steps.1.stalled",
            json!({"since":"soon"}),
        ),
    )
    .unwrap_err();
    assert!(err.contains("since"), "{err}");
    let err = validate(
        Kind::Projects,
        &with(stalled, "projects.0.stalled", json!(-1)),
    )
    .unwrap_err();
    assert!(err.contains("stalled"), "{err}");
}

/// A running step's worker activity is optional, null or an object with a time and its log.
#[test]
fn step_activity_is_optional_and_needs_its_time_and_source() {
    let p = fixture_json("projects.json");
    let at = "projects.0.steps.1.activity";
    let seen = json!({"at":"2026-11-27T05:48:00Z","source":"claude-agent log"});
    for ok in [json!(null), seen.clone()] {
        assert_eq!(validate(Kind::Projects, &with(p.clone(), at, ok)), Ok(()));
    }
    for (bad, field) in [
        (json!("recent"), "activity"),
        (json!({"at":"soon","source":"claude-agent log"}), "at"),
        (json!({"at":"2026-11-27T05:48:00Z"}), "source"),
    ] {
        let err = validate(Kind::Projects, &with(p.clone(), at, bad)).unwrap_err();
        assert!(err.contains(field), "{err}");
    }
}

/// The router's own answers, captured from a live router on 2026-11-17 (models trimmed to 25).
#[test]
fn the_live_router_answers_are_accepted() {
    assert_eq!(
        validate(Kind::Health, &fixture_json("live-health.json")),
        Ok(())
    );
    assert_eq!(
        validate(Kind::Cloud, &fixture_json("live-cloud.json")),
        Ok(())
    );
}

#[test]
fn cloud_model_availability_counts_are_optional_and_nonnegative() {
    let mut cloud = fixture_json("cloud.json");
    assert_eq!(validate(Kind::Cloud, &cloud), Ok(()));
    let provider = &mut cloud["providers"]["openrouter"];
    provider["model_count"] = json!(3);
    provider["routable_models"] = json!(1);
    provider["blocked_models"] = json!(1);
    assert_eq!(validate(Kind::Cloud, &cloud), Ok(()));
    for (field, invalid) in [
        ("model_count", json!(-1)),
        ("routable_models", json!(1.5)),
        ("blocked_models", json!("1")),
    ] {
        let mut invalid_cloud = cloud.clone();
        invalid_cloud["providers"]["openrouter"][field] = invalid;
        names_field(Kind::Cloud, &invalid_cloud, field);
    }
}

#[test]
fn each_fixture_is_accepted() {
    for (name, kind) in FIXTURES {
        assert_eq!(validate(kind, &fixture_json(name)), Ok(()), "{name}");
    }
}

fn names_field(kind: Kind, v: &Value, field: &str) {
    let e = validate(kind, v).expect_err(field);
    assert!(e.contains(field), "{e:?} should name {field}");
}

#[test]
fn a_missing_field_is_named() {
    let m = fixture_json("meter.json");
    names_field(
        Kind::Meter,
        &without(m.clone(), "cycle.budget_usd"),
        "cycle.budget_usd",
    );
    names_field(Kind::Meter, &without(m.clone(), "tiles.now"), "tiles.now");
    names_field(Kind::Meter, &without(m, "at"), "at");
    let q = fixture_json("quota.json");
    names_field(
        Kind::Quota,
        &without(q, "windows.0.plan"),
        "windows[0].plan",
    );
    let r = fixture_json("routes.json");
    names_field(Kind::Routes, &without(r, "events.1.id"), "events[1].id");
    let h = fixture_json("health.json");
    names_field(Kind::Health, &without(h, "hosts.0.name"), "hosts[0].name");
    let c = fixture_json("cloud.json");
    names_field(Kind::Cloud, &without(c, "providers"), "providers");
}

#[test]
fn a_wrong_type_is_named() {
    let m = fixture_json("meter.json");
    names_field(
        Kind::Meter,
        &with(m.clone(), "tiles.now.requests", json!("12")),
        "tiles.now.requests",
    );
    names_field(Kind::Meter, &with(m.clone(), "v", json!(2)), "v");
    names_field(
        Kind::Meter,
        &with(m, "records.0.t", json!("yesterday")),
        "records[0].t",
    );
    let q = fixture_json("quota.json");
    names_field(
        Kind::Quota,
        &with(q, "windows.2.used_pct", json!("18")),
        "windows[2].used_pct",
    );
    let r = fixture_json("routes.json");
    names_field(
        Kind::Routes,
        &with(r, "events.0.ok", json!("yes")),
        "events[0].ok",
    );
    let router = fixture_json("router.json");
    names_field(
        Kind::Router,
        &with(router, "events.1.status", json!("429")),
        "events[1].status",
    );
}

#[test]
fn a_null_ok_is_accepted() {
    let r = with(fixture_json("routes.json"), "events.0.ok", Value::Null);
    assert_eq!(validate(Kind::Routes, &r), Ok(()));
}

fn rejects(kind: Kind, v: &Value, field: &str) {
    let e = validate(kind, v).expect_err(&format!("{field} in {v}"));
    assert!(e.contains(field), "{e:?} should name {field}");
}

#[test]
fn every_field_the_page_reads_is_checked_in_cloud() {
    let ok = fixture_json("cloud.json");
    let mut v = ok.clone();
    v["models"]["x"] = Value::Null;
    rejects(Kind::Cloud, &v, "models.x");
    rejects(
        Kind::Cloud,
        &with(ok.clone(), "enabled", json!("a")),
        "enabled",
    );
    rejects(
        Kind::Cloud,
        &with(ok.clone(), "enabled", json!([1])),
        "enabled[0]",
    );
    rejects(
        Kind::Cloud,
        &with(
            ok.clone(),
            "providers.openrouter.request_limit",
            json!("lots"),
        ),
        "providers.openrouter.request_limit",
    );
    rejects(
        Kind::Cloud,
        &with(
            ok.clone(),
            "providers.openrouter.backoff_until",
            json!("soon"),
        ),
        "providers.openrouter.backoff_until",
    );
    rejects(
        Kind::Cloud,
        &with(ok.clone(), "providers.openrouter.quotas", json!({})),
        "providers.openrouter.quotas",
    );
    rejects(
        Kind::Cloud,
        &with(
            ok.clone(),
            "providers.openrouter.quotas.0.limits",
            json!([]),
        ),
        "providers.openrouter.quotas[0].limits",
    );
    rejects(
        Kind::Cloud,
        &with(
            ok.clone(),
            "providers.openrouter.credential_refused",
            json!("no"),
        ),
        "providers.openrouter.credential_refused",
    );
    let mut v = ok;
    v["models"]["zai/glm-4.7-flash"]["backoff_why"] = json!(3);
    rejects(Kind::Cloud, &v, "models.zai/glm-4.7-flash.backoff_why");
}

#[test]
fn every_field_the_page_reads_is_checked_in_health() {
    let ok = fixture_json("health.json");
    rejects(
        Kind::Health,
        &with(ok.clone(), "hosts.0.name", json!("")),
        "hosts[0].name",
    );
    rejects(
        Kind::Health,
        &with(ok.clone(), "hosts.0.ready", json!("yes")),
        "hosts[0].ready",
    );
    rejects(
        Kind::Health,
        &with(ok.clone(), "hosts.0.capacity", json!("4")),
        "hosts[0].capacity",
    );
    rejects(
        Kind::Health,
        &with(ok.clone(), "hosts.0.voice", json!(true)),
        "hosts[0].voice",
    );
    rejects(
        Kind::Health,
        &with(ok.clone(), "hosts.1.ceded", json!(true)),
        "hosts[1].ceded",
    );
    rejects(
        Kind::Health,
        &with(ok.clone(), "voice_live", json!(1)),
        "voice_live",
    );
    rejects(
        Kind::Health,
        &with(ok.clone(), "waiting", json!("0")),
        "waiting",
    );
    rejects(Kind::Health, &with(ok, "hosts", json!({})), "hosts");
}

#[test]
fn every_field_the_page_reads_is_checked_in_quota_and_meter() {
    let q = fixture_json("quota.json");
    rejects(
        Kind::Quota,
        &with(q.clone(), "windows.0.plan", json!("")),
        "windows[0].plan",
    );
    rejects(
        Kind::Quota,
        &with(q.clone(), "windows.0.length_s", json!(0)),
        "windows[0].length_s",
    );
    rejects(
        Kind::Quota,
        &with(q.clone(), "errors", json!([{"plan": "codex"}])),
        "errors[0].error",
    );
    rejects(
        Kind::Quota,
        &with(q, "windows.0.window", json!(5)),
        "windows[0].window",
    );
    let m = fixture_json("meter.json");
    rejects(
        Kind::Meter,
        &with(m.clone(), "records.0.model", json!("")),
        "records[0].model",
    );
    rejects(
        Kind::Meter,
        &with(m.clone(), "daily.0.date", json!("17 Nov")),
        "daily[0].date",
    );
    rejects(
        Kind::Meter,
        &with(m.clone(), "tiles.window_h", json!(0)),
        "tiles.window_h",
    );
    rejects(
        Kind::Meter,
        &with(m.clone(), "hourly.0.model", json!(7)),
        "hourly[0].model",
    );
    rejects(
        Kind::Meter,
        &with(m, "by_model.0.share", json!("0.6")),
        "by_model[0].share",
    );
}

#[test]
fn meter_charge_basis_is_optional_and_types_are_strict_when_present() {
    let legacy = fixture_json("meter.json");
    assert_eq!(validate(Kind::Meter, &legacy), Ok(()));
    let mut meter = legacy;
    meter["cycle"]["charge_basis"] = json!({
        "usage_priced_usd": 17.68, "reserve_booked_usd": 2, "unclassified_usd": 1,
        "adjustments_usd": -0.25,
    });
    meter["records"][0]["charge_basis"] = json!({
        "usage_priced_usd": 0.0021, "reserve_booked_usd": 0, "unclassified_usd": 0,
    });
    let mut open = meter["records"][0].clone();
    open.as_object_mut().unwrap().remove("charge_basis");
    open["status"] = json!("batch-open");
    open["cost_usd"] = json!(0);
    open["reserved_usd"] = json!(7.5);
    meter["records"].as_array_mut().unwrap().push(open);
    assert_eq!(validate(Kind::Meter, &meter), Ok(()));
    for (path, value, field) in [
        ("cycle.charge_basis", json!(null), "cycle.charge_basis"),
        ("cycle.spent_usd", json!(20.44), "cycle.charge_basis"),
        ("cycle.spent_usd", json!(20.42), "cycle.charge_basis"),
        (
            "records.0.cost_usd",
            json!(0.0022),
            "records[0].charge_basis",
        ),
        (
            "records.0.cost_usd",
            json!(0.0020),
            "records[0].charge_basis",
        ),
        ("records.0.cost_usd", json!(null), "records[0].cost_usd"),
        (
            "cycle.charge_basis",
            json!({}),
            "cycle.charge_basis.usage_priced_usd",
        ),
        (
            "cycle.charge_basis.reserve_booked_usd",
            json!(-1),
            "cycle.charge_basis.reserve_booked_usd",
        ),
        (
            "cycle.charge_basis.adjustments_usd",
            json!("-0.25"),
            "cycle.charge_basis.adjustments_usd",
        ),
        (
            "records.0.charge_basis.unclassified_usd",
            json!(-1),
            "records[0].charge_basis.unclassified_usd",
        ),
        (
            "records.0.charge_basis.adjustments_usd",
            json!(1),
            "records[0].charge_basis.adjustments_usd",
        ),
        (
            "records.0.reserved_usd",
            json!(1),
            "records[0].reserved_usd",
        ),
        (
            "records.1.reserved_usd",
            json!(-1),
            "records[1].reserved_usd",
        ),
        (
            "records.1.reserved_usd",
            json!(null),
            "records[1].reserved_usd",
        ),
        (
            "records.1.status",
            json!("settled"),
            "records[1].reserved_usd",
        ),
    ] {
        rejects(Kind::Meter, &with(meter.clone(), path, value), field);
    }
    rejects(
        Kind::Meter,
        &without(meter, "records.0.cost_usd"),
        "records[0].cost_usd",
    );
}

#[test]
fn meter_charge_basis_accepts_independent_rounding_and_signed_adjustments() {
    let mut meter = fixture_json("meter.json");
    // The producer sums the ledger before rounding the components and totals to six places.
    for amount in [
        0.000000499_f64,
        0.000000501,
        0.0494326,
        1.0342215,
        123.4433225,
    ] {
        let round = |n: f64| (n * 1e6).round() / 1e6;
        for adjustment in [amount, -amount, -4.0 * amount] {
            meter["cycle"]["spent_usd"] = json!(round(amount * 3.0 + adjustment));
            meter["cycle"]["charge_basis"] = json!({
                "usage_priced_usd": round(amount), "reserve_booked_usd": round(amount),
                "unclassified_usd": round(amount), "adjustments_usd": round(adjustment)
            });
            meter["records"][0]["cost_usd"] = json!(round(amount * 3.0));
            meter["records"][0]["charge_basis"] = json!({
                "usage_priced_usd": round(amount), "reserve_booked_usd": round(amount),
                "unclassified_usd": round(amount)
            });
            assert_eq!(validate(Kind::Meter, &meter), Ok(()));
        }
    }
}

#[test]
fn a_router_accepts_upstream_failed_in_a_cloud_attempt() {
    let mut router = fixture_json("router.json");
    let event = &mut router["events"][1];
    event["route"] = json!("cloud:openrouter");
    event["error"] = json!("upstream failed");
    event["attempts"] = json!([
        {"provider":"openrouter", "model":"openrouter/test", "status":200,
          "latency_ms":10, "error":"upstream failed"},
    ]);
    assert_eq!(validate(Kind::Router, &router), Ok(()));
}

#[test]
fn an_event_needs_non_empty_names() {
    let r = fixture_json("routes.json");
    rejects(
        Kind::Routes,
        &with(r.clone(), "events.0.route", json!("")),
        "events[0].route",
    );
    rejects(
        Kind::Routes,
        &with(r.clone(), "events.0.caller", json!("")),
        "events[0].caller",
    );
    rejects(
        Kind::Routes,
        &with(r, "events.0.id", json!("")),
        "events[0].id",
    );
}

#[test]
fn a_future_time_is_refused_by_the_freshness_check_only() {
    use ai_console::validate::validate_fresh;
    let now = common::NOW;
    let m = fixture_json("meter.json");
    assert_eq!(validate_fresh(Kind::Meter, &m, now), Ok(()));
    let ahead = with(m, "at", json!("2026-11-17T08:30:00Z"));
    assert_eq!(validate(Kind::Meter, &ahead), Ok(()));
    assert!(
        validate_fresh(Kind::Meter, &ahead, now)
            .unwrap_err()
            .contains("`at`")
    );
}

#[test]
fn burn_resting_on_the_default_and_each_steps_figure_are_accepted_and_checked() {
    let p = fixture_json("projects.json");
    assert_eq!(p["projects"][0]["burn_to_finish"]["basis"], "default");
    assert!(p["projects"][0]["steps"][3]["burn"].is_object());
    validate(Kind::Projects, &p).unwrap();
    let refused = |v: Value, field: &str| {
        let err = validate(Kind::Projects, &v).unwrap_err();
        assert!(err.contains(&format!("`{field}`")), "{field}: {err}");
    };
    refused(
        with(p.clone(), "projects.0.burn_to_finish.basis", json!("guess")),
        "projects[0].burn_to_finish.basis",
    );
    refused(
        without(p.clone(), "projects.0.burn_to_finish.default_steps"),
        "projects[0].burn_to_finish.default_steps",
    );
    refused(
        with(
            p.clone(),
            "projects.0.steps.3.burn.codex.basis",
            json!("guess"),
        ),
        "projects[0].steps[3].burn.codex.basis",
    );
    refused(
        with(
            p.clone(),
            "projects.0.steps.2.burn.so_far",
            json!({"claude_pct": "1"}),
        ),
        "projects[0].steps[2].burn.so_far.claude_pct",
    );
    // A CLI before step kinds sends no counts, kinds or step figures.
    let mut old = without(p.clone(), "projects.0.burn_to_finish.open_steps");
    old = without(old, "projects.0.burn_to_finish.default_steps");
    old = without(old, "projects.0.steps.3.burn");
    old = with(old, "projects.0.burn_to_finish.basis", json!("estimate"));
    validate(Kind::Projects, &old).unwrap();
}

#[test]
fn question_closure_is_optional_and_requires_an_unambiguous_time() {
    let mut feed = fixture_json("projects.json");
    let field = "questions[0].closed_at";
    for t in [
        Value::Null,
        json!("2026-12-14T21:35:00-06:00"),
        json!("2026-12-15T03:35:00Z"),
    ] {
        feed["questions"][0]["closed_at"] = t;
        assert_eq!(validate(Kind::Projects, &feed), Ok(()));
    }
    for t in [
        json!("2026-12-14 21:35"),
        json!(false),
        json!(1_795_000_000),
    ] {
        feed["questions"][0]["closed_at"] = t;
        names_field(Kind::Projects, &feed, field);
    }
}

#[test]
fn a_question_run_is_optional_and_checked_when_present() {
    let p = fixture_json("projects.json");
    let run = json!({"command":"uname -a","state":"done","exit":0,
        "duration_s":102,"finished_at":1_795_000_000,"tail":"Linux","root":true,"approve_url":"https://vault.example/a"});
    assert_eq!(validate(Kind::Projects, &p), Ok(()));
    assert_eq!(
        validate(
            Kind::Projects,
            &with(p.clone(), "questions.0.run", run.clone())
        ),
        Ok(())
    );
    let mut bad = run;
    bad["exit"] = json!("zero");
    names_field(
        Kind::Projects,
        &with(p.clone(), "questions.0.run", bad),
        "run.exit",
    );
    names_field(
        Kind::Projects,
        &with(p, "questions.0.run", json!({"state":"ready"})),
        "run.command",
    );
}

#[test]
fn optional_step_identity_and_question_fields_are_forward_compatible() {
    let mut projects = fixture_json("projects.json");
    assert_eq!(validate(Kind::Projects, &projects), Ok(()));
    projects["projects"][0]["steps"][0]["id"] = json!(17);
    projects["projects"][0]["steps"][0]["question"] = json!("q-open");
    assert_eq!(validate(Kind::Projects, &projects), Ok(()));
}

#[test]
fn step_labels_are_optional_plain_text() {
    let projects = fixture_json("projects.json");
    let field = "projects.0.steps.0.label";
    assert_eq!(validate(Kind::Projects, &projects), Ok(()));
    assert_eq!(
        validate(
            Kind::Projects,
            &with(projects.clone(), field, json!("☕".repeat(120))),
        ),
        Ok(())
    );
    for invalid in [
        json!(" "),
        json!("two\nlines"),
        json!("☕".repeat(121)),
        json!(1),
    ] {
        names_field(
            Kind::Projects,
            &with(projects.clone(), field, invalid),
            "projects[0].steps[0].label",
        );
    }
}

#[test]
fn step_dependencies_are_optional_rows_naming_their_step() {
    let projects = fixture_json("projects.json");
    assert_eq!(validate(Kind::Projects, &projects), Ok(()));
    // An older CLI sends neither field.
    let old = without(
        without(projects.clone(), "projects.0.steps.3.depends_on"),
        "projects.0.steps.3.blocked_by",
    );
    assert_eq!(validate(Kind::Projects, &old), Ok(()));
    for (field, invalid) in [
        ("depends_on.0.id", json!("2")),
        ("depends_on.0.project", json!("")),
        ("blocked_by.0.title", json!(null)),
        ("blocked_by.0.status", json!(3)),
        ("depends_on.0.label", json!(7)),
    ] {
        let path = format!("projects.0.steps.3.{field}");
        let (list, rest) = field.split_once('.').unwrap();
        let (row, key) = rest.split_once('.').unwrap();
        names_field(
            Kind::Projects,
            &with(projects.clone(), &path, invalid),
            &format!("projects[0].steps[3].{list}[{row}].{key}"),
        );
    }
    names_field(
        Kind::Projects,
        &with(projects, "projects.0.steps.3.depends_on", json!({})),
        "projects[0].steps[3].depends_on",
    );
}

#[test]
fn procedure_feeds_name_the_field_that_breaks_their_contract() {
    let p = fixture_json("procedures.json");
    for (path, value, error) in [
        ("schema_version", json!(1), "schema_version"),
        ("at", json!("yesterday"), "at"),
        ("watcher.version", json!(null), "watcher.version"),
        (
            "results",
            json!({"x": {"status": "applied", "at": "2026-11-17T07:58:00Z"}}),
            "results.x",
        ),
        (
            "results",
            json!({"410": {"status": "done", "at": "2026-11-17T07:58:00Z"}}),
            "results.410.status",
        ),
        (
            "procedures.0.nodes.0.hash",
            json!(null),
            "procedures[0].nodes[0].hash",
        ),
        (
            "procedures.0.nodes.1.disabled",
            json!("no"),
            "procedures[0].nodes[1].disabled",
        ),
        (
            "procedures.0.nodes.1.pin.stale",
            json!(null),
            "procedures[0].nodes[1].pin.stale",
        ),
        (
            "procedures.0.nodes.2.lock.locked",
            json!(1),
            "procedures[0].nodes[2].lock.locked",
        ),
        (
            "procedures.0.proposals.0.touches_locked",
            json!("merge"),
            "procedures[0].proposals[0].touches_locked",
        ),
        (
            "procedures.0.edges.0.when",
            json!(null),
            "procedures[0].edges[0].when",
        ),
        ("procedures.0.args", json!([]), "procedures[0].args"),
        (
            "procedures.0.args.scope.type",
            json!(null),
            "procedures[0].args.scope.type",
        ),
        (
            "procedures.0.args.scope.help",
            json!(7),
            "procedures[0].args.scope.help",
        ),
        (
            "procedures.0.args.scope.choices",
            json!("all"),
            "procedures[0].args.scope.choices",
        ),
        (
            "procedures.0.args.scope.choices",
            json!([]),
            "procedures[0].args.scope.choices",
        ),
        (
            "procedures.0.args.scope.choices",
            json!(["all", 7]),
            "procedures[0].args.scope.choices[1]",
        ),
        (
            "procedures.0.args.scope.choices",
            json!(["all", ""]),
            "procedures[0].args.scope.choices[1]",
        ),
    ] {
        let e = validate(Kind::Procedures, &with(p.clone(), path, value)).expect_err(path);
        assert!(e.contains(error), "{path}: {e}");
    }
    let chosen = with(
        p.clone(),
        "procedures.0.args.scope.choices",
        json!(["all", "lan"]),
    );
    validate(Kind::Procedures, &chosen).expect("an arg's choices are a list of names");
    names_field(Kind::Procedures, &without(p, "watcher"), "watcher");

    let r = fixture_json("procedure-runs.json");
    for (path, value, error) in [
        ("runs.0.mode", json!("dry"), "runs[0].mode"),
        (
            "runs.0.events.1.step",
            json!(null),
            "runs[0].events[1].step",
        ),
        (
            "runs.0.events.2.source",
            json!("guessed"),
            "runs[0].events[2].source",
        ),
        (
            "runs.0.events.2.duration_ms",
            json!("slow"),
            "runs[0].events[2].duration_ms",
        ),
        (
            "runs.0.events.2.edge.to",
            json!(null),
            "runs[0].events[2].edge.to",
        ),
        ("runs.0.events.3.seq", json!(2), "runs[0].events[3].seq"),
        (
            "runs.0.events.2.outputs.out",
            json!("x".repeat(4097)),
            "runs[0].events[2].outputs.out",
        ),
        (
            "runs.0.events.6.stderr",
            json!("x\n".repeat(81)),
            "runs[0].events[6].stderr",
        ),
        (
            "runs.0.events.8.question",
            json!(null),
            "runs[0].events[8].question",
        ),
    ] {
        let e = validate(Kind::ProcedureRuns, &with(r.clone(), path, value)).expect_err(path);
        assert!(e.contains(error), "{path}: {e}");
    }
}
