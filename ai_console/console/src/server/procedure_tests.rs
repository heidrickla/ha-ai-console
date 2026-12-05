//! The procedure canvas's routes over the wire: the owner check, the act inbox, the feeds and the layouts.

use std::net::Ipv4Addr;
use std::sync::Arc;
use std::sync::atomic::AtomicI64;

use serde_json::{Value, json};

use super::oracle_tests::{Data, Wire};
use super::*;
use crate::app::Config;
use crate::clock::parse_rfc3339;

const OWNER: &str = "54c53af602444673918c7963330a0c87";
const OTHER: &str = "0f0e0d0c0b0a09080706050403020100";
const CHECK: &str = "c4ec0000000000000000000000000001";

struct Rig {
    wire: Wire,
    data: Data,
}

impl Rig {
    fn new(tag: &str, owner: &str) -> Rig {
        Rig::with_checks(tag, owner, &[])
    }

    fn with_checks(tag: &str, owner: &str, checks: &[&str]) -> Rig {
        let data = Data(
            std::env::temp_dir().join(format!("ai-console-procedure-{tag}-{}", std::process::id())),
        );
        let _ = std::fs::remove_dir_all(&data.0);
        let clock = Arc::new(AtomicI64::new(
            parse_rfc3339("2026-11-17T08:00:30Z").unwrap(),
        ));
        let mut cfg = Config::new(data.0.clone(), vec![PRODUCER.into()], String::new());
        cfg.owner_user_id = owner.into();
        cfg.check_user_ids = checks.iter().map(|c| c.to_string()).collect();
        let app = Arc::new(App::new(
            cfg,
            Arc::new(move || clock.load(std::sync::atomic::Ordering::SeqCst)),
        ));
        Rig {
            wire: Wire::new(app),
            data,
        }
    }

    fn push(&self, feed: &str, doc: &Value) -> (u16, Value) {
        self.wire.request(
            PRODUCER,
            "POST",
            &format!("/api/feed/{feed}"),
            &doc.to_string(),
        )
    }

    fn with_feeds(tag: &str) -> Rig {
        Rig::feeds(Rig::new(tag, OWNER))
    }

    fn feeds(rig: Rig) -> Rig {
        for (feed, file) in [
            ("procedures", PROCEDURES),
            ("procedure-runs", PROCEDURE_RUNS),
        ] {
            let doc: Value = serde_json::from_str(file).unwrap();
            assert_eq!(rig.push(feed, &doc).0, 204, "{feed}");
        }
        rig
    }

    fn act(&self, remote: Ipv4Addr, user: Option<&str>, body: &Value) -> (u16, Value) {
        self.wire.request_as(
            remote,
            "POST",
            "/api/procedure/act",
            user,
            &body.to_string(),
        )
    }
}

const PRODUCER: Ipv4Addr = Ipv4Addr::new(192, 0, 2, 10);
const LAN: Ipv4Addr = Ipv4Addr::new(192, 0, 2, 20);
const PROCEDURES: &str = include_str!("../../../../fixtures/procedures.json");
const PROCEDURE_RUNS: &str = include_str!("../../../../fixtures/procedure-runs.json");

fn lock_act() -> Value {
    json!({"op": "lock", "procedure": "estate-scan", "step": "hosts",
        "base": "c1f0a9d8e7b6a5948372615f4e3d2c1b0a99887766554433221100ffeeddccbb"})
}

#[test]
fn an_act_from_a_peer_that_is_not_ingress_gets_403_whatever_user_it_claims() {
    let rig = Rig::with_feeds("peer");
    for remote in [LAN, PRODUCER] {
        let (status, _) = rig.act(remote, Some(OWNER), &lock_act());
        assert_eq!(status, 403, "{remote}");
    }
    let inbox = rig
        .wire
        .request(PRODUCER, "GET", "/api/procedure/inbox", "");
    assert_eq!(inbox.0, 200);
    assert_eq!(inbox.1["items"], json!([]));
}

#[test]
fn ingress_with_another_ha_user_or_none_gets_403() {
    let rig = Rig::with_feeds("other");
    for user in [Some(OTHER), None, Some("")] {
        let (status, body) = rig.act(INGRESS_GATEWAY, user, &lock_act());
        assert_eq!(status, 403, "{user:?}");
        assert!(body["error"].as_str().unwrap().contains("owner"), "{body}");
    }
    // The layout route has the same owner.
    let layout =
        json!({"procedure": "estate-scan", "mode": "h", "direction": "h", "positions": {}});
    let (status, _) = rig.wire.request_as(
        INGRESS_GATEWAY,
        "POST",
        "/api/procedure/layout",
        Some(OTHER),
        &layout.to_string(),
    );
    assert_eq!(status, 403);
    let inbox = rig
        .wire
        .request(PRODUCER, "GET", "/api/procedure/inbox", "");
    assert_eq!(inbox.1["items"], json!([]));
}

#[test]
fn with_no_owner_option_no_one_is_the_owner() {
    let rig = Rig::new("unset", "");
    assert_eq!(
        rig.push("procedures", &serde_json::from_str(PROCEDURES).unwrap())
            .0,
        204
    );
    for user in [Some(OWNER), Some("")] {
        assert_eq!(
            rig.act(INGRESS_GATEWAY, user, &lock_act()).0,
            403,
            "{user:?}"
        );
    }
}

#[test]
fn the_owners_act_lands_in_the_inbox_with_the_ha_user() {
    let rig = Rig::with_feeds("owner");
    let (status, saved) = rig.act(INGRESS_GATEWAY, Some(OWNER), &lock_act());
    assert_eq!(status, 201, "{saved}");
    assert_eq!(saved["seq"], 1);
    assert_eq!(saved["ha_user"], OWNER);
    // A test act carries the procedure's args beside its mode.
    let second = json!({"op": "test", "procedure": "estate-scan", "step": "merge",
        "args": {"mode": "to", "scope": "lan"}});
    assert_eq!(rig.act(INGRESS_GATEWAY, Some(OWNER), &second).1["seq"], 2);

    // The watcher's pull: only the push sources read it, and after= skips what it holds.
    assert_eq!(
        rig.wire.request(LAN, "GET", "/api/procedure/inbox", "").0,
        403
    );
    let (status, all) = rig
        .wire
        .request(PRODUCER, "GET", "/api/procedure/inbox?after=0", "");
    assert_eq!(status, 200);
    let items = all["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["ha_user"], OWNER);
    assert_eq!(items[0]["op"], "lock");
    assert_eq!(items[0]["step"], "hosts");
    assert!(items[0]["t"].as_str().and_then(parse_rfc3339).is_some());
    let (_, rest) = rig
        .wire
        .request(PRODUCER, "GET", "/api/procedure/inbox?after=1", "");
    assert_eq!(rest["items"].as_array().unwrap().len(), 1);
    assert_eq!(rest["items"][0]["seq"], 2);
    assert_eq!(
        rest["items"][0]["args"],
        json!({"mode": "to", "scope": "lan"})
    );
    assert_eq!(
        rig.wire
            .request(PRODUCER, "GET", "/api/procedure/inbox?after=x", "")
            .0,
        400
    );

    // The sequence and the acts survive a restart.
    let file = rig.data.0.join("procedure/inbox.jsonl");
    assert_eq!(std::fs::read_to_string(file).unwrap().lines().count(), 2);
}

#[test]
fn an_act_that_does_not_fit_the_feed_or_its_op_is_400_and_stores_nothing() {
    let rig = Rig::with_feeds("invalid");
    let hash = "c1f0a9d8e7b6a5948372615f4e3d2c1b0a99887766554433221100ffeeddccbb";
    for (act, why) in [
        (json!({"op": "explode", "procedure": "estate-scan"}), "op"),
        (
            json!({"op": "lock", "procedure": "estate-scan", "step": "hosts"}),
            "base",
        ),
        (
            json!({"op": "lock", "procedure": "estate-scan", "step": "nope", "base": hash}),
            "step",
        ),
        (
            json!({"op": "lock", "procedure": "nope", "step": "hosts", "base": hash}),
            "procedure",
        ),
        (json!({"op": "unlock", "procedure": "estate-scan"}), "step"),
        (
            json!({"op": "pin", "procedure": "estate-scan", "step": "hosts"}),
            "args.from_run",
        ),
        (
            json!({"op": "test", "procedure": "estate-scan", "args": {"mode": "sideways"}}),
            "args.mode",
        ),
        (
            json!({"op": "test", "procedure": "estate-scan", "args": {"mode": "only"}}),
            "step",
        ),
        (
            json!({"op": "test", "procedure": "estate-scan", "args": {"mode": "full", "scope": 5}}),
            "args.scope",
        ),
        (
            json!({"op": "test", "procedure": "estate-scan", "args": {"mode": "full", "scope": ""}}),
            "args.scope",
        ),
        (
            json!({"op": "test", "procedure": "estate-scan", "args": {"mode": "full", "scope": "x".repeat(301)}}),
            "args.scope",
        ),
        (
            json!({"op": "test", "procedure": "estate-scan", "args": {"mode": "full", "fresh": "yes"}}),
            "args.fresh",
        ),
        (
            json!({"op": "test", "procedure": "estate-scan", "args": {"mode": "full"}}),
            "args.scope",
        ),
        (
            json!({"op": "test", "procedure": "estate-scan", "step": "merge", "args": {"mode": "only"}}),
            "args.scope",
        ),
        (
            json!({"op": "accept", "procedure": "estate-scan", "base": hash, "args": {"proposal": "p-9999"}}),
            "args.proposal",
        ),
        (
            json!({"op": "lock-all", "procedure": "estate-scan", "base": {"hosts": 7}}),
            "base",
        ),
    ] {
        let (status, body) = rig.act(INGRESS_GATEWAY, Some(OWNER), &act);
        assert_eq!(status, 400, "{act}: {body}");
        assert!(
            body["error"].as_str().unwrap().contains(why),
            "{act}: {body}"
        );
    }
    let (_, inbox) = rig
        .wire
        .request(PRODUCER, "GET", "/api/procedure/inbox", "");
    assert_eq!(inbox["items"], json!([]));
}

/// A test act's arg outside the choices the feed declares for it is 400 naming the arg, the
/// list and the value; a listed value is saved, and an arg without choices takes any text.
#[test]
fn a_test_arg_outside_its_choices_is_400_naming_it() {
    let rig = Rig::with_feeds("choices");
    let mut doc: Value = serde_json::from_str(PROCEDURES).unwrap();
    doc["procedures"][0]["args"]["scope"]["choices"] = json!(["all", "lan"]);
    assert_eq!(rig.push("procedures", &doc).0, 204);
    let test = |scope: &str| json!({"op": "test", "procedure": "estate-scan", "args": {"mode": "full", "scope": scope}});
    let (status, body) = rig.act(INGRESS_GATEWAY, Some(OWNER), &test("lan please"));
    assert_eq!(status, 400, "{body}");
    assert!(
        body["error"]
            .as_str()
            .unwrap()
            .contains("args.scope`: must be one of all, lan, not lan please"),
        "{body}"
    );
    let (status, body) = rig.act(INGRESS_GATEWAY, Some(OWNER), &test("lan"));
    assert_eq!(status, 201, "{body}");
    let (_, inbox) = rig
        .wire
        .request(PRODUCER, "GET", "/api/procedure/inbox", "");
    assert_eq!(inbox["items"].as_array().unwrap().len(), 1, "{inbox}");
}

#[test]
fn a_repeated_key_returns_the_first_act_and_a_changed_payload_under_it_is_409() {
    let rig = Rig::with_feeds("replay");
    let mut act = lock_act();
    act["key"] = json!("0123456789abcdef0123456789abcdef");
    let (first, saved) = rig.act(INGRESS_GATEWAY, Some(OWNER), &act);
    let (second, again) = rig.act(INGRESS_GATEWAY, Some(OWNER), &act);
    assert_eq!((first, second), (201, 201));
    assert_eq!(saved, again);
    act["step"] = json!("unifi");
    assert_eq!(rig.act(INGRESS_GATEWAY, Some(OWNER), &act).0, 409);
    let (_, inbox) = rig
        .wire
        .request(PRODUCER, "GET", "/api/procedure/inbox", "");
    assert_eq!(inbox["items"].as_array().unwrap().len(), 1);
}

#[test]
fn a_feed_failing_its_validator_is_refused_naming_the_field_and_keeps_the_last() {
    let rig = Rig::with_feeds("validator");
    let mut bad: Value = serde_json::from_str(PROCEDURES).unwrap();
    bad["procedures"][0]["nodes"][0]["lock"]["locked"] = json!("yes");
    let (status, body) = rig.push("procedures", &bad);
    assert_eq!(status, 400);
    assert!(
        body["error"]
            .as_str()
            .unwrap()
            .contains("procedures[0].nodes[0].lock.locked"),
        "{body}"
    );
    let mut bad: Value = serde_json::from_str(PROCEDURE_RUNS).unwrap();
    bad["runs"][0]["events"][2]["source"] = json!("imagined");
    let (status, body) = rig.push("procedure-runs", &bad);
    assert_eq!(status, 400);
    assert!(
        body["error"]
            .as_str()
            .unwrap()
            .contains("runs[0].events[2].source"),
        "{body}"
    );
    let feeds = rig.wire.request(LAN, "GET", "/api/feeds", "").1;
    assert_eq!(
        feeds["feeds"]["procedures"]["data"]["procedures"][0]["name"],
        "estate-scan"
    );
    assert_eq!(
        feeds["feeds"]["procedure-runs"]["data"]["runs"][0]["events"][2]["source"],
        "live"
    );
}

#[test]
fn a_run_is_read_from_the_stored_feed_after_a_sequence_number() {
    let rig = Rig::with_feeds("run");
    let id = "test-estate-scan-20261117T075900Z";
    let (status, run) = rig.wire.request(
        LAN,
        "GET",
        &format!("/api/procedure/run?id={id}&after=7"),
        "",
    );
    assert_eq!(status, 200);
    assert_eq!(run["status"], "paused");
    assert_eq!(run["last_seq"], 9);
    let seqs: Vec<u64> = run["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["seq"].as_u64().unwrap())
        .collect();
    assert_eq!(seqs, [8, 9]);
    let (_, all) = rig
        .wire
        .request(LAN, "GET", &format!("/api/procedure/run?id={id}"), "");
    assert_eq!(all["events"].as_array().unwrap().len(), 9);
    assert_eq!(
        rig.wire
            .request(LAN, "GET", "/api/procedure/run?id=nope", "")
            .0,
        404
    );
    assert_eq!(
        rig.wire.request(LAN, "GET", "/api/procedure/run", "").0,
        400
    );
    assert_eq!(
        rig.wire
            .request(
                LAN,
                "GET",
                &format!("/api/procedure/run?id={id}&after=-1"),
                ""
            )
            .0,
        400
    );
}

#[test]
fn a_layout_is_saved_snapped_pruned_and_served_with_the_feeds() {
    let rig = Rig::with_feeds("layout");
    let save = |body: Value| {
        rig.wire.request_as(
            INGRESS_GATEWAY,
            "POST",
            "/api/procedure/layout",
            Some(OWNER),
            &body.to_string(),
        )
    };
    let (status, saved) = save(
        json!({"procedure": "estate-scan", "mode": "auto", "direction": "h",
        "positions": {"hosts": [513, 141], "merge": [-30, 7], "removed-step": [0, 0]}}),
    );
    assert_eq!(status, 200, "{saved}");
    let feeds = rig.wire.request(LAN, "GET", "/api/feeds", "").1;
    let layout = &feeds["procedure"]["layouts"]["procedures"]["estate-scan"];
    assert_eq!(layout["mode"], "auto");
    assert_eq!(layout["h"], json!({"hosts": [520, 140], "merge": [-40, 0]}));
    assert!(layout["at"].as_str().and_then(parse_rfc3339).is_some());
    // The other direction is kept when this one is saved.
    save(
        json!({"procedure": "estate-scan", "mode": "v", "direction": "v", "positions": {"hosts": [20, 40]}}),
    );
    let feeds = rig.wire.request(LAN, "GET", "/api/feeds", "").1;
    let layout = &feeds["procedure"]["layouts"]["procedures"]["estate-scan"];
    assert_eq!(
        (layout["mode"].as_str(), layout["v"]["hosts"].clone()),
        (Some("v"), json!([20, 40]))
    );
    assert_eq!(layout["h"]["hosts"], json!([520, 140]));
    // A refused layout names why and changes nothing.
    for bad in [
        json!({"procedure": "nope", "mode": "h", "direction": "h", "positions": {}}),
        json!({"procedure": "estate-scan", "mode": "diagonal", "direction": "h", "positions": {}}),
        json!({"procedure": "estate-scan", "mode": "h", "direction": "h", "positions": {"hosts": ["a", 1]}}),
    ] {
        assert_eq!(save(bad).0, 400);
    }
    // It survives a restart.
    let again = Arc::new(App::new(
        {
            let mut cfg = Config::new(rig.data.0.clone(), vec![], String::new());
            cfg.owner_user_id = OWNER.into();
            cfg
        },
        Arc::new(|| 0),
    ));
    let after = Wire::new(again).request(LAN, "GET", "/api/feeds", "").1;
    assert_eq!(
        after["procedure"]["layouts"]["procedures"]["estate-scan"]["v"]["hosts"],
        json!([20, 40])
    );
}

/// A check user (check_user_ids) sends test acts in any mode, as the live check does, and they
/// land under its own id.
#[test]
fn a_check_users_test_act_lands_in_every_mode() {
    let rig = Rig::feeds(Rig::with_checks("check-test", OWNER, &[CHECK]));
    for (n, args) in [
        json!({"mode": "full", "scope": "all"}),
        json!({"mode": "only", "scope": "all"}),
        json!({"mode": "to", "scope": "lan"}),
        json!({"mode": "from", "scope": "all"}),
    ]
    .into_iter()
    .enumerate()
    {
        let mut act = json!({"op": "test", "procedure": "estate-scan", "args": args});
        if act["args"]["mode"] != "full" {
            act["step"] = json!("merge");
        }
        let (status, saved) = rig.act(INGRESS_GATEWAY, Some(CHECK), &act);
        assert_eq!(status, 201, "{act}: {saved}");
        assert_eq!(
            (saved["seq"].as_u64(), &saved["ha_user"]),
            (Some(n as u64 + 1), &json!(CHECK))
        );
    }
    // Feed reads are unchanged for it.
    let (status, feeds) =
        rig.wire
            .request_as(INGRESS_GATEWAY, "GET", "/api/feeds", Some(CHECK), "");
    assert_eq!(status, 200);
    assert_eq!(
        feeds["feeds"]["procedures"]["data"]["procedures"][0]["name"],
        "estate-scan"
    );
}

/// Every other write from a check user is 403 naming why, and stores nothing; the owner keeps
/// every op even when listed as a check user, and an unlisted user is still not the owner.
#[test]
fn a_check_user_gets_403_for_every_write_but_a_test_act() {
    let rig = Rig::feeds(Rig::with_checks("check-refused", OWNER, &[CHECK, OWNER]));
    let hash = "c1f0a9d8e7b6a5948372615f4e3d2c1b0a99887766554433221100ffeeddccbb";
    for act in [
        lock_act(),
        json!({"op": "lock-all", "procedure": "estate-scan", "base": {"hosts": hash}}),
        json!({"op": "unlock", "procedure": "estate-scan", "step": "hosts"}),
        json!({"op": "disable", "procedure": "estate-scan", "step": "hosts"}),
        json!({"op": "enable", "procedure": "estate-scan", "step": "hosts"}),
        json!({"op": "pin", "procedure": "estate-scan", "step": "hosts", "args": {"from_run": "r"}}),
        json!({"op": "unpin", "procedure": "estate-scan", "step": "hosts"}),
        json!({"op": "accept", "procedure": "estate-scan", "base": hash, "args": {"proposal": "p-1"}}),
        json!({"op": "reject", "procedure": "estate-scan", "base": hash, "args": {"proposal": "p-1"}}),
        json!({"op": "cancel-test", "procedure": "estate-scan", "args": {"run": "r"}}),
    ] {
        let (status, body) = rig.act(INGRESS_GATEWAY, Some(CHECK), &act);
        assert_eq!(status, 403, "{act}: {body}");
        let why = body["error"].as_str().unwrap();
        assert!(
            why.contains("check user") && why.contains("test"),
            "{act}: {body}"
        );
    }
    let layout =
        json!({"procedure": "estate-scan", "mode": "h", "direction": "h", "positions": {}});
    for (path, body) in [
        ("/api/procedure/layout", layout),
        (
            "/api/oracle/answer",
            json!({"op": "000000000000000000000000000000b1", "id": 1, "answer": "yes"}),
        ),
        (
            "/api/oracle/control",
            json!({"op": "000000000000000000000000000000b2", "project": "p", "action": "down"}),
        ),
        ("/api/proxy/keys/revoke", json!({"key": "k"})),
        ("/api/reviews/scanners/rules", json!({"rule": "r"})),
    ] {
        let (status, reply) = rig.wire.request_as(
            INGRESS_GATEWAY,
            "POST",
            path,
            Some(CHECK),
            &body.to_string(),
        );
        assert_eq!(status, 403, "{path}: {reply}");
        assert!(
            reply["error"].as_str().unwrap().contains("check user"),
            "{path}: {reply}"
        );
    }
    let (_, inbox) = rig
        .wire
        .request(PRODUCER, "GET", "/api/procedure/inbox", "");
    assert_eq!(inbox["items"], json!([]));
    // An unlisted user is still refused as not the owner.
    let (status, body) = rig.act(INGRESS_GATEWAY, Some(OTHER), &lock_act());
    assert_eq!(status, 403);
    assert!(body["error"].as_str().unwrap().contains("owner"), "{body}");
    // The owner keeps every op, listed or not.
    assert_eq!(rig.act(INGRESS_GATEWAY, Some(OWNER), &lock_act()).0, 201);
}
