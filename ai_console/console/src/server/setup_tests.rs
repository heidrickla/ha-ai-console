//! The first-run card's routes over the wire, against a stand-in Supervisor that keeps the options.

use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use super::oracle_tests::{Data, Wire};
use super::*;
use crate::app::Config;
use crate::options::Secret;
use crate::setup::Supervisor;
use crate::test_upstream::{MockApp, serve_mock_with};

const USER: &str = "54c53af602444673918c7963330a0c87";
const PROGRAM: Ipv4Addr = Ipv4Addr::new(192, 0, 2, 40);

/// What the stand-in Supervisor holds, and how it behaves.
struct Held {
    version: &'static str,
    options: Value,
    refuse: bool,
    writes: usize,
}

struct Rig {
    wire: Wire,
    data: Data,
    held: Arc<Mutex<Held>>,
    _supervisor: MockApp,
}

fn scratch(tag: &str) -> Data {
    let data =
        Data(std::env::temp_dir().join(format!("ai-console-setup-{tag}-{}", std::process::id())));
    let _ = std::fs::remove_dir_all(&data.0);
    std::fs::create_dir_all(&data.0).unwrap();
    std::fs::write(data.0.join("options.json"), "{}").unwrap();
    data
}

impl Rig {
    fn new(tag: &str) -> Rig {
        Rig::with(scratch(tag), "2026.12.4", |_| {})
    }

    fn with(data: Data, version: &'static str, tweak: impl Fn(&mut Config)) -> Rig {
        let held = Arc::new(Mutex::new(Held {
            version,
            options: json!({"push_sources": ["192.0.2.7"], "check_user_ids": [],
                "review_token": "!secret review"}),
            refuse: false,
            writes: 0,
        }));
        let (inner, mut base) = (held.clone(), String::new());
        let supervisor = serve_mock_with(
            |_, url| base = url,
            move |method, path, headers, body| {
                let mut held = inner.lock().unwrap();
                assert!(headers.contains("authorization: bearer supervisor-token"));
                let ok = |data: Value| (200, "", json!({"result": "ok", "data": data}).to_string());
                match (method, path) {
                    ("GET", "/info") => ok(json!({"supervisor": held.version})),
                    ("GET", "/addons/self/info") => ok(json!({"options": held.options})),
                    ("POST", "/addons/self/options") if held.refuse => (400, "", "{}".into()),
                    ("POST", "/addons/self/options") => {
                        held.options =
                            serde_json::from_str::<Value>(body).unwrap()["options"].take();
                        held.writes += 1;
                        ok(json!({}))
                    }
                    other => panic!("unexpected Supervisor call {other:?}"),
                }
            },
        );
        let mut cfg = Config::new(data.0.clone(), vec![], String::new());
        cfg.supervisor = Supervisor {
            url: base,
            token: Secret::new("supervisor-token"),
        };
        tweak(&mut cfg);
        let app = App::new(cfg, Arc::new(|| 1_795_800_000));
        Rig {
            wire: Wire::new(Arc::new(app)),
            data,
            held,
            _supervisor: supervisor,
        }
    }

    /// A request through ingress; `groups` as the Supervisor would send them.
    fn ask(&self, method: &str, path: &str, groups: Option<&str>, body: Value) -> (u16, Value) {
        let groups = groups.map_or(String::new(), |g| format!("X-Remote-User-Groups: {g}\r\n"));
        let headers = format!("X-Remote-User-Id: {USER}\r\n{groups}");
        let body = if method == "GET" {
            String::new()
        } else {
            body.to_string()
        };
        self.wire
            .request_with(INGRESS_GATEWAY, method, path, &headers, &body)
    }

    fn admin(&self, what: &str, body: Value) -> (u16, Value) {
        self.ask(
            "POST",
            &format!("/api/setup/{what}"),
            Some("system-users,system-admin"),
            body,
        )
    }

    fn read(&self) -> Value {
        self.ask("GET", "/api/setup", Some("system-admin"), Value::Null)
            .1
    }

    fn push(&self, from: Ipv4Addr) -> u16 {
        let feed = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/projects.json"),
        )
        .unwrap();
        self.wire
            .request(from, "POST", "/api/feed/projects", &feed)
            .0
    }

    fn options(&self) -> Value {
        self.held.lock().unwrap().options.clone()
    }
}

#[test]
fn a_refused_address_is_listed_and_allowed_without_a_restart() {
    let rig = Rig::new("allow");
    assert_eq!(rig.read()["refused"], json!([]));
    assert_eq!(rig.push(PROGRAM), 403);
    assert_eq!(rig.push(PROGRAM), 403);
    rig.wire
        .request(PROGRAM, "GET", "/api/oracle/inbox?after=0", "");
    // Ingress itself is never offered: allowing it would let every signed-in user push.
    assert_eq!(rig.push(INGRESS_GATEWAY), 403);
    let refused = rig.read()["refused"].clone();
    assert_eq!(refused.as_array().unwrap().len(), 1);
    assert_eq!(refused[0]["address"], "192.0.2.40");
    assert_eq!(refused[0]["count"], 3);
    assert_eq!(refused[0]["wanted"], json!(["answers", "projects"]));

    let (status, after) = rig.admin("allow", json!({"address": "192.0.2.40"}));
    assert_eq!((status, &after["refused"]), (200, &json!([])));
    assert_eq!(after["allowed"], json!(["192.0.2.40"]));
    assert_eq!(rig.push(PROGRAM), 204);
    // The other options are written back as the Supervisor held them, a secret still a reference.
    let options = rig.options();
    assert_eq!(options["push_sources"], json!(["192.0.2.7", "192.0.2.40"]));
    assert_eq!(options["review_token"], "!secret review");
    // Only an address that was refused can be allowed.
    for body in [
        json!({"address": "192.0.2.41"}),
        json!({"address": "x"}),
        json!({}),
    ] {
        assert_eq!(rig.admin("allow", body).0, 400);
    }
    assert_eq!(rig.held.lock().unwrap().writes, 1);
}

#[test]
fn an_administrator_becomes_the_owner_once() {
    let rig = Rig::new("owner");
    assert_eq!(rig.read()["owner"], "none");
    assert_eq!(rig.admin("owner", json!({})).1["owner"], "you");
    assert_eq!(rig.options()["owner_user_id"], USER);
    let access = rig.ask("GET", "/api/proxy/access", None, Value::Null).1;
    assert_eq!(access["procedure_owner"], true);
    assert_eq!(rig.admin("owner", json!({})).0, 409);
}

#[test]
fn a_service_token_is_shown_once_and_works_at_once() {
    let rig = Rig::new("token");
    let (status, made) = rig.admin("token", json!({"name": "backup-job"}));
    assert_eq!((status, &made["services"]), (200, &json!(["backup-job"])));
    let token = made["token"].as_str().unwrap().to_string();
    assert_eq!(token.len(), 64);
    assert!(!rig.read().to_string().contains(&token));
    assert_eq!(
        rig.options()["service_tokens"],
        json!([format!("backup-job={token}")])
    );
    assert!(
        crate::options::parse(
            Some(&json!({"service_tokens": rig.options()["service_tokens"]}).to_string()),
            ""
        )
        .is_ok()
    );
    let auth = format!("Authorization: Bearer {token}\r\n");
    let asked = rig
        .wire
        .request_with(PROGRAM, "POST", "/api/oracle/ask", &auth, "{}");
    assert_eq!(asked.0, 400, "past the token check: {asked:?}");
    for name in ["backup-job", "", "Bad Name", "a=b"] {
        assert_eq!(rig.admin("token", json!({"name": name})).0, 400, "{name}");
    }
    // Nothing the console keeps in its data folder holds the token.
    for entry in std::fs::read_dir(&rig.data.0).unwrap() {
        let path = entry.unwrap().path();
        if path.is_file() {
            assert!(
                !std::fs::read_to_string(&path).unwrap().contains(&token),
                "{path:?}"
            );
        }
    }
}

#[test]
fn only_an_administrator_through_ingress_sees_or_uses_the_card() {
    let rig = Rig::new("admin");
    rig.push(PROGRAM);
    let writes = [
        ("allow", json!({"address": "192.0.2.40"})),
        ("owner", json!({})),
        ("token", json!({"name": "x"})),
        ("finish", json!({})),
    ];
    let user = Some("system-users");
    assert_eq!(
        rig.ask("GET", "/api/setup", user, Value::Null).1,
        json!({"open": false})
    );
    let unsaid = rig.ask("GET", "/api/setup", None, Value::Null).1;
    assert!(unsaid["blocked"].as_str().unwrap().contains("2026.11"));
    assert!(unsaid.get("refused").is_none());
    for (what, body) in &writes {
        let path = format!("/api/setup/{what}");
        for groups in [user, None, Some(""), Some("not-system-admin")] {
            assert_eq!(
                rig.ask("POST", &path, groups, body.clone()).0,
                403,
                "{what} {groups:?}"
            );
        }
        // From the network the same headers count for nothing.
        let forged = format!("X-Remote-User-Id: {USER}\r\nX-Remote-User-Groups: system-admin\r\n");
        let lan = rig
            .wire
            .request_with(PROGRAM, "POST", &path, &forged, &body.to_string());
        assert_eq!(lan.0, 403, "{what}");
    }
    let forged = "X-Remote-User-Groups: system-admin\r\n";
    assert_eq!(
        rig.wire
            .request_with(PROGRAM, "GET", "/api/setup", forged, "")
            .1,
        json!({"open": false})
    );
    assert_eq!(rig.held.lock().unwrap().writes, 0);
}

#[test]
fn a_supervisor_that_would_pass_on_a_claimed_group_changes_nothing() {
    let rig = Rig::with(scratch("old"), "2026.10.3", |_| {});
    let (status, answer) = rig.admin("owner", json!({}));
    assert_eq!(status, 502);
    assert!(answer["error"].as_str().unwrap().contains("2026.11"));
    assert_eq!(rig.read()["owner"], "none");
    assert_eq!(rig.held.lock().unwrap().writes, 0);
}

#[test]
fn a_refused_write_changes_nothing_and_can_be_tried_again() {
    let rig = Rig::new("refuse");
    rig.push(PROGRAM);
    rig.held.lock().unwrap().refuse = true;
    let (status, answer) = rig.admin("allow", json!({"address": "192.0.2.40"}));
    assert_eq!(status, 502);
    assert!(
        answer["error"]
            .as_str()
            .unwrap()
            .contains("nothing was changed")
    );
    assert_eq!(rig.admin("token", json!({"name": "x"})).0, 502);
    assert_eq!(rig.push(PROGRAM), 403);
    assert_eq!(rig.read()["services"], json!([]));
    rig.held.lock().unwrap().refuse = false;
    assert_eq!(rig.admin("allow", json!({"address": "192.0.2.40"})).0, 200);
    assert_eq!(rig.push(PROGRAM), 204);
}

#[test]
fn a_finished_setup_stays_finished() {
    let rig = Rig::new("finish");
    assert_eq!(
        rig.admin("finish", json!({})),
        (200, json!({"open": false}))
    );
    assert_eq!(rig.read(), json!({"open": false}));
    assert_eq!(rig.admin("owner", json!({})).0, 409);
    let again = App::new(
        Config::new(rig.data.0.clone(), vec![], String::new()),
        Arc::new(|| 0),
    );
    assert!(!again.setup.is_open());
}

#[test]
fn an_unfinished_setup_is_still_open_after_a_restart() {
    let data = scratch("reopen");
    let start = || {
        App::new(
            Config::new(data.0.clone(), vec![], String::new()),
            Arc::new(|| 0),
        )
    };
    assert!(start().setup.is_open());
    std::fs::create_dir_all(data.0.join("feeds")).unwrap();
    assert!(start().setup.is_open());
}

#[test]
fn an_install_that_predates_the_card_never_sees_it() {
    let data = scratch("existing");
    std::fs::create_dir_all(data.0.join("feeds")).unwrap();
    std::fs::write(data.0.join("feeds/harness.json"), r#"{"agents":[]}"#).unwrap();
    let rig = Rig::with(data, "2026.12.4", |_| {});
    assert_eq!(rig.read(), json!({"open": false}));
    assert_eq!(rig.admin("owner", json!({})).0, 409);
    assert_eq!(rig.push(PROGRAM), 403);
    assert!(!rig.data.0.join("setup.json").exists());
    assert_eq!(rig.held.lock().unwrap().writes, 0);
}

#[test]
fn a_check_user_cannot_set_up_even_as_an_administrator() {
    let rig = Rig::with(scratch("check"), "2026.12.4", |c| {
        c.check_user_ids = vec![USER.into()];
    });
    assert_eq!(rig.admin("owner", json!({})).0, 403);
    assert_eq!(rig.held.lock().unwrap().writes, 0);
}
