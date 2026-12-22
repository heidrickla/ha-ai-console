use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};

use serde_json::Value;

use super::*;
use crate::app::Config;
use crate::clock::parse_rfc3339;

/// The undecided items of the console's inbox record, as the pages read it.
fn pending(view: &Value) -> Value {
    let items = view["oracle"]["items"]
        .as_array()
        .expect("the inbox record");
    items
        .iter()
        .filter(|item| item["decided"] == false)
        .map(|item| {
            let mut row = json!({"id":item["id"],"op":item["op"],"kind":item["kind"],"target":item["target"],
                "action":item["action"],"state":item["state"]});
            for key in ["step", "step_index"] {
                if let Some(value) = item.get(key) {
                    row[key] = value.clone();
                }
            }
            row
        })
        .collect()
}

/// The rejected and undeliverable items of the console's inbox record.
fn failed(view: &Value) -> Value {
    let items = view["oracle"]["items"]
        .as_array()
        .expect("the inbox record");
    items
        .iter()
        .filter(|item| matches!(item["outcome"].as_str(), Some("rejected" | "undeliverable")))
        .map(|item| {
            json!({"id":item["id"],"op":item["op"],"kind":item["kind"],"target":item["target"],
                "action":item["action"],"outcome":item["outcome"],"reason":item["reason"]})
        })
        .collect()
}

pub(super) struct Data(pub(super) PathBuf);

impl Drop for Data {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(super) struct Wire {
    runtime: tokio::runtime::Runtime,
    app: Arc<App>,
}

impl Wire {
    pub(super) fn new(app: Arc<App>) -> Self {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        Self { runtime, app }
    }

    pub(super) fn request(
        &self,
        remote: Ipv4Addr,
        method: &str,
        path: &str,
        body: &str,
    ) -> (u16, Value) {
        self.request_as(remote, method, path, None, body)
    }

    /// A request carrying Home Assistant's `X-Remote-User-Id` when `user` is given.
    pub(super) fn request_as(
        &self,
        remote: Ipv4Addr,
        method: &str,
        path: &str,
        user: Option<&str>,
        body: &str,
    ) -> (u16, Value) {
        let user = user.map_or(String::new(), |u| format!("X-Remote-User-Id: {u}\r\n"));
        self.request_with(remote, method, path, &user, body)
    }

    /// A request carrying these extra header lines, each ending in CRLF.
    pub(super) fn request_with(
        &self,
        remote: Ipv4Addr,
        method: &str,
        path: &str,
        headers: &str,
        body: &str,
    ) -> (u16, Value) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let app = self.app.clone();
        self.runtime.spawn(async move {
            let listener = tokio::net::TcpListener::from_std(listener).unwrap();
            let (stream, _) = listener.accept().await.unwrap();
            serve(app, stream, remote.into(), ServerConfig::default()).await;
        });
        let mut stream = TcpStream::connect(address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        write!(
            stream,
            "{method} {path} HTTP/1.1\r\nHost: test.invalid\r\nX-Ingress-Path: /api/hassio_ingress/example\r\nX-Forwarded-For: 192.0.2.20\r\n{headers}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        let (head, body) = response.split_once("\r\n\r\n").unwrap();
        (
            head.split_ascii_whitespace()
                .nth(1)
                .unwrap()
                .parse()
                .unwrap(),
            serde_json::from_str(body).unwrap_or_else(|_| {
                assert!(body.is_empty(), "{head}\n{body}");
                Value::Null
            }),
        )
    }
}

#[test]
fn oracle_inbox_replays_receipts_and_projects_only_pending_status() {
    let data =
        Data(std::env::temp_dir().join(format!("ai-console-oracle-test-{}", std::process::id())));
    let producer = Ipv4Addr::new(192, 0, 2, 10);
    let lan = Ipv4Addr::new(192, 0, 2, 20);
    let now = parse_rfc3339("2026-11-27T06:08:00Z").unwrap();
    let clock = Arc::new(AtomicI64::new(now));
    let app = || {
        let clock = clock.clone();
        Arc::new(App::new(
            Config::new(data.0.clone(), vec![producer.into()], String::new()),
            Arc::new(move || clock.load(Ordering::SeqCst)),
        ))
    };
    let wire = Wire::new(app());
    let mut feed: Value =
        serde_json::from_str(include_str!("../../../../fixtures/projects.json")).unwrap();
    let inbox: Value =
        serde_json::from_str(include_str!("../../../../fixtures/inbox.json")).unwrap();
    let records = inbox["items"].as_array().unwrap();
    let first = records.first().unwrap()["id"].as_u64().unwrap();
    let last = records.last().unwrap()["id"].as_u64().unwrap();
    let before = first - 1;
    feed["inbox_done"] = json!([{"id": before, "op": null}]);
    feed["questions"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|q| q["qid"] == "q-open")
        .unwrap()["multi"] = json!(true);
    assert_eq!(
        wire.request(producer, "POST", "/api/feed/projects", &feed.to_string())
            .0,
        204
    );

    let invalid = [
        (
            "answer",
            json!({"qid":"q-closed","labels":[],"own":"The first report."}),
        ),
        (
            "answer",
            json!({"qid":"missing","labels":["Console"],"own":null}),
        ),
        (
            "answer",
            json!({"qid":"q-7f3a","labels":["Console"],"own":null}),
        ),
        (
            "answer",
            json!({"qid":"q-7f3a","labels":["agent-memory","AI Console data"],"own":null}),
        ),
        (
            "answer",
            json!({"qid":"q-open","labels":["agent-memory","agent-memory"],"own":null}),
        ),
        (
            "answer",
            json!({"qid":"q-open","labels":["agent-memory"],"own":"Also email"}),
        ),
        ("answer", json!({"qid":"q-deferred","labels":[],"own":" "})),
        (
            "control",
            json!({"project":"decision-oracle","action":"stop"}),
        ),
        ("control", json!({"project":"missing","action":"pause"})),
        (
            "control",
            json!({"project":"decision-oracle","action":"pause","text":"Invalid"}),
        ),
        (
            "control",
            json!({"project":"decision-oracle","action":"note","text":"é".repeat(4001)}),
        ),
        // A cancel's reason is one line of at most 200 characters, only a cancel takes a step or
        // a reason, a cancel names no session, and the step must still be work to do.
        (
            "control",
            json!({"project":"decision-oracle","action":"cancel","reason":"Two\nlines"}),
        ),
        (
            "control",
            json!({"project":"decision-oracle","action":"cancel","reason":"é".repeat(201)}),
        ),
        (
            "control",
            json!({"project":"decision-oracle","action":"down","reason":"Why"}),
        ),
        (
            "control",
            json!({"project":"decision-oracle","action":"down","step":"Oracle skill"}),
        ),
        (
            "control",
            json!({"project":"decision-oracle","action":"cancel","step":"Oracle skill",
                "session":"bd15b3df-4c89-475f-a072-ecab3993e765"}),
        ),
        (
            "control",
            json!({"project":"decision-oracle","action":"cancel",
                "session":"bd15b3df-4c89-475f-a072-ecab3993e765"}),
        ),
        (
            "control",
            json!({"project":"decision-oracle","action":"cancel","step":"Profile v4 and blind scores"}),
        ),
        (
            "control",
            json!({"project":"decision-oracle","action":"cancel","step":"Missing"}),
        ),
        (
            "control",
            json!({"project":"lab-switch","action":"cancel","step":"Buy a spare switch"}),
        ),
        ("control", json!({"project":"gnome-snip","action":"cancel"})),
        // A step is its position and its title: a position must hold that title, and only a step
        // cancel takes one.
        (
            "control",
            json!({"project":"decision-oracle","action":"cancel","step":"Console page","step_index":2}),
        ),
        (
            "control",
            json!({"project":"decision-oracle","action":"cancel","step":"Console page","step_index":-1}),
        ),
        (
            "control",
            json!({"project":"decision-oracle","action":"cancel","step_index":3}),
        ),
        (
            "control",
            json!({"project":"decision-oracle","action":"down","step_index":3}),
        ),
    ];
    for (endpoint, mut body) in invalid {
        body["op"] = json!("00000000000000000000000000000000");
        let path = format!("/api/oracle/{endpoint}");
        assert_eq!(
            wire.request(INGRESS_GATEWAY, "POST", &path, &body.to_string())
                .0,
            400,
            "{body}"
        );
    }

    for record in records {
        let path = format!("/api/oracle/{}", record["kind"].as_str().unwrap());
        let mut body = record.clone();
        for field in ["id", "t", "kind"] {
            body.as_object_mut().unwrap().remove(field);
        }
        assert_eq!(
            wire.request(producer, "POST", &path, &body.to_string()).0,
            403
        );
        let (status, mut saved) = wire.request(INGRESS_GATEWAY, "POST", &path, &body.to_string());
        assert_eq!(status, 201, "{saved}");
        assert_eq!(saved["t"], "2026-11-27T06:08:00Z");
        saved["t"] = record["t"].clone();
        assert_eq!(saved, *record);
    }

    let read = |wire: &Wire, after: u64| {
        wire.request(
            producer,
            "GET",
            &format!("/api/oracle/inbox?after={after}"),
            "",
        )
    };
    let feeds = |wire: &Wire| wire.request(producer, "GET", "/api/feeds", "").1;
    assert_eq!(
        wire.request(INGRESS_GATEWAY, "GET", "/api/oracle/inbox?after=12", "")
            .0,
        403
    );
    assert_eq!(
        wire.request(producer, "GET", "/api/oracle/inbox?after=-1", "")
            .0,
        400
    );
    let (status, reply) = read(&wire, before);
    assert_eq!(status, 200);
    assert_eq!(reply["v"], 1);
    assert_eq!(reply["items"].as_array().unwrap().len(), records.len());
    let status_rows: Vec<_> = records.iter().map(|item| {
        let action = item["action"].as_str().unwrap_or("answer");
        let state = match action {
            "answer" => "answered",
            "pause" => "paused",
            "resume" => "running",
            "halt" => "halted",
            "cancel" => "cancelled",
            _ => "queued",
        };
        let mut row = json!({"id":item["id"],"op":item["op"],"kind":item["kind"],
            "target":item[item["kind"].as_str().map_or("project", |kind| if kind == "answer" {"qid"} else {"project"})],
            "action":action,"state":state});
        // A cancel names its step; its reason stays in the producer inbox.
        if action == "cancel" {
            row["step"] = item["step"].clone();
            row["step_index"] = item["step_index"].clone();
        }
        row
    }).collect();
    assert_eq!(wire.request(lan, "GET", "/api/oracle/inbox", "").0, 403);
    // A cancel's reason stays in the producer inbox.
    let reason = records
        .iter()
        .find_map(|item| item["reason"].as_str())
        .unwrap();
    assert!(read(&wire, before).1.to_string().contains(reason));
    for peer in [lan, producer] {
        assert!(
            !wire
                .request(peer, "GET", "/api/feeds", "")
                .1
                .to_string()
                .contains(reason)
        );
    }
    for peer in [lan, producer] {
        assert_eq!(
            pending(&wire.request(peer, "GET", "/api/feeds", "").1),
            json!(status_rows)
        );
    }

    drop(wire);
    let wire = Wire::new(app());
    assert_eq!(read(&wire, before).1, reply);
    let retry = json!({"op":"00000000000000000000000000000012","qid":"q-7f3a","labels":["agent-memory"],"own":null});
    let (status, receipt) = wire.request(
        INGRESS_GATEWAY,
        "POST",
        "/api/oracle/answer",
        &retry.to_string(),
    );
    assert_eq!(
        (status, receipt["id"].as_u64()),
        (201, Some(first)),
        "a lost response must replay the original receipt across restart"
    );
    let down = json!({"op":"000000000000000000000000000000a0","project":"decision-oracle","action":"down"});
    let (status, second_down) = wire.request(
        INGRESS_GATEWAY,
        "POST",
        "/api/oracle/control",
        &down.to_string(),
    );
    assert_eq!(status, 201);
    assert_eq!(second_down["id"], last + 1);
    let mut conflict = down.clone();
    conflict["action"] = json!("up");
    assert_eq!(
        wire.request(
            INGRESS_GATEWAY,
            "POST",
            "/api/oracle/control",
            &conflict.to_string()
        )
        .0,
        409
    );

    let result = |record: &Value| json!({"id":record["id"],"op":record["op"],"outcome":"applied","reason":null});
    feed["inbox_results"] = json!([result(&second_down)]);
    assert_eq!(
        wire.request(producer, "POST", "/api/feed/projects", &feed.to_string())
            .0,
        204
    );
    assert_eq!(
        pending(&feeds(&wire)),
        json!(status_rows),
        "a later applied control leaves an earlier answer pending"
    );
    feed["inbox_results"] = json!(
        records
            .iter()
            .chain([&second_down])
            .map(result)
            .collect::<Vec<_>>()
    );
    feed["questions"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|q| q["qid"] == "q-7f3a")
        .unwrap()["state"] = json!("closed");
    assert_eq!(
        wire.request(producer, "POST", "/api/feed/projects", &feed.to_string())
            .0,
        204
    );
    assert_eq!(pending(&feeds(&wire)), json!([]));
    assert_eq!(
        read(&wire, 0).1["items"],
        json!([]),
        "decided items are not served"
    );
    let (status, replay) = wire.request(
        INGRESS_GATEWAY,
        "POST",
        "/api/oracle/answer",
        &retry.to_string(),
    );
    assert_eq!(status, 201, "a retry does not revalidate a closed question");
    assert_eq!(replay, reply["items"][0]);

    feed["inbox_done"] = json!(
        feed["inbox_results"]
            .as_array()
            .unwrap()
            .iter()
            .map(|result| json!({"id":result["id"],"op":result["op"]}))
            .collect::<Vec<_>>()
    );
    feed["inbox_results"] = json!([]);
    assert_eq!(
        wire.request(producer, "POST", "/api/feed/projects", &feed.to_string())
            .0,
        204
    );
    assert_eq!(
        pending(&feeds(&wire)),
        json!([]),
        "aged-out outcomes cannot revive a pending row"
    );

    let log_lines = || {
        std::fs::read_to_string(data.0.join("oracle/inbox.jsonl"))
            .unwrap()
            .lines()
            .count()
    };
    clock.store(now + 30 * 86400, Ordering::SeqCst);
    wire.app.prune_oracle_inbox();
    assert_eq!(log_lines(), records.len() + 1);
    clock.fetch_add(1, Ordering::SeqCst);
    wire.app.prune_oracle_inbox();
    assert_eq!(read(&wire, 0).1["items"], json!([]));
    assert!(
        std::fs::read(data.0.join("oracle/inbox.jsonl"))
            .unwrap()
            .is_empty()
    );

    // The saved sequence survives the expiry of all records and a replacement feed.
    feed["inbox_done"] = json!([]);
    feed["questions"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|q| q["qid"] == "q-7f3a")
        .unwrap()["state"] = json!("oracle");
    assert_eq!(
        wire.request(producer, "POST", "/api/feed/projects", &feed.to_string())
            .0,
        204
    );
    drop(wire);
    let wire = Wire::new(app());
    let correction = json!({"op":"000000000000000000000000000000a1","qid":"q-7f3a","labels":[],"own":"Use the console."});
    let (status, item) = wire.request(
        INGRESS_GATEWAY,
        "POST",
        "/api/oracle/answer",
        &correction.to_string(),
    );
    assert_eq!(status, 201, "{item}");
    assert_eq!(item["id"], last + 2);
    assert_eq!(item["own"], correction["own"]);
}

#[test]
fn session_controls_reach_only_the_displayed_routed_session() {
    let data =
        Data(std::env::temp_dir().join(format!("ai-console-oracle-route-{}", std::process::id())));
    let producer = Ipv4Addr::LOCALHOST;
    let now = parse_rfc3339("2026-11-27T06:08:00Z").unwrap();
    let wire = Wire::new(Arc::new(App::new(
        Config::new(data.0.clone(), vec![producer.into()], String::new()),
        Arc::new(move || now),
    )));
    let mut feed: Value =
        serde_json::from_str(include_str!("../../../../fixtures/projects.json")).unwrap();
    let publish = |feed: &Value| {
        assert_eq!(
            wire.request(producer, "POST", "/api/feed/projects", &feed.to_string())
                .0,
            204
        );
    };
    publish(&feed);
    let shown = "bd15b3df-4c89-475f-a072-ecab3993e765";
    let mut index = 0;
    let mut post = |action: &str, project, session: Option<&str>| {
        index += 1;
        let mut body = json!({"op":format!("{index:032x}"),"project":project,"action":action});
        if action == "note" {
            body["text"] = json!("Finish the step.");
        }
        if let Some(session) = session {
            body["session"] = json!(session);
        }
        wire.request(
            INGRESS_GATEWAY,
            "POST",
            "/api/oracle/control",
            &body.to_string(),
        )
    };
    let refused = |(status, refusal): (u16, Value), why: &str| {
        assert_eq!(status, 400, "{refusal}");
        assert!(
            refusal["error"].as_str().unwrap().contains(why),
            "{refusal}"
        );
    };
    for action in ["pause", "resume", "halt", "note"] {
        refused(post(action, "hold", Some(shown)), "No session is bound");
        refused(post(action, "decision-oracle", None), "`session`: missing");
        refused(
            post(action, "decision-oracle", Some("e2e-session")),
            "session changed",
        );
    }
    for action in ["up", "down"] {
        let (status, receipt) = post(action, "hold", None);
        assert_eq!(status, 201, "{receipt}");
        assert!(receipt.get("session").is_none());
        refused(
            post(action, "hold", Some(shown)),
            "only allowed with a session control",
        );
    }
    // The documented request bodies are accepted as written.
    let docs = include_str!("../../../../docs/feeds.md");
    let rows: Vec<_> = docs
        .lines()
        .filter(|line| {
            line.starts_with("| `POST /api/oracle/") && line.contains("| Home Assistant ingress.")
        })
        .collect();
    assert_eq!(rows.len(), 2);
    for row in rows {
        let path = row.split('`').nth(1).unwrap().trim_start_matches("POST ");
        let example = row.split('`').find(|part| part.starts_with('{')).unwrap();
        let (status, receipt) = wire.request(INGRESS_GATEWAY, "POST", path, example);
        assert_eq!(status, 201, "{path} {example}: {receipt}");
    }
    let (status, receipt) = post("halt", "house-notes", Some("e2e-session"));
    assert_eq!(status, 201, "{receipt}");
    assert_eq!(receipt["session"], "e2e-session");
    let (status, receipt) = post("note", "decision-oracle", Some(shown));
    assert_eq!(status, 201, "{receipt}");
    assert_eq!(receipt["session"], shown);

    // A feed from a CLI without routes cannot check a binding, so session controls wait for it.
    for project in feed["projects"].as_array_mut().unwrap() {
        project.as_object_mut().unwrap().remove("control_route");
    }
    feed.as_object_mut().unwrap().remove("inbox_results");
    feed.as_object_mut().unwrap().remove("inbox_done");
    feed["inbox_applied"] = json!(0);
    publish(&feed);
    refused(
        post("pause", "decision-oracle", Some(shown)),
        "does not check session bindings",
    );
    assert_eq!(post("down", "decision-oracle", None).0, 201);
}

/// The console offers only what its CLI takes: a cancel waits for a feed that lists it. A step is
/// its position and its title, so a repeated title needs its position.
#[test]
fn a_cancel_needs_a_cli_that_takes_it_and_names_its_step_by_position_and_title() {
    let data =
        Data(std::env::temp_dir().join(format!("ai-console-oracle-cancel-{}", std::process::id())));
    let producer = Ipv4Addr::LOCALHOST;
    let now = parse_rfc3339("2026-11-27T06:08:00Z").unwrap();
    let wire = Wire::new(Arc::new(App::new(
        Config::new(data.0.clone(), vec![producer.into()], String::new()),
        Arc::new(move || now),
    )));
    let mut feed: Value =
        serde_json::from_str(include_str!("../../../../fixtures/projects.json")).unwrap();
    feed["projects"][0]["steps"][1]["title"] = json!("Console page");
    let publish = |feed: &Value| {
        assert_eq!(
            wire.request(producer, "POST", "/api/feed/projects", &feed.to_string())
                .0,
            204
        );
    };
    let mut index = 0;
    let oracle_view = feed["projects"][0]["seen"].clone();
    let mut post = |step: Option<(&str, Option<u64>)>| {
        index += 1;
        let mut body = json!({"op":format!("{index:032x}"),"project":"decision-oracle",
            "action":"cancel","seen":oracle_view});
        if let Some((title, position)) = step {
            body["step"] = json!(title);
            if let Some(position) = position {
                body["step_index"] = json!(position);
            }
        }
        wire.request(
            INGRESS_GATEWAY,
            "POST",
            "/api/oracle/control",
            &body.to_string(),
        )
    };
    let refused = |(status, refusal): (u16, Value), why: &str| {
        assert_eq!(status, 400, "{refusal}");
        assert!(
            refusal["error"].as_str().unwrap().contains(why),
            "{refusal}"
        );
    };
    let mut older = feed.clone();
    older.as_object_mut().unwrap().remove("capabilities");
    publish(&older);
    refused(post(None), "does not take cancels yet");
    refused(
        post(Some(("Oracle skill", None))),
        "does not take cancels yet",
    );

    publish(&feed);
    refused(
        post(Some(("Console page", None))),
        "more than one step has this title",
    );
    refused(
        post(Some(("Console page", Some(2)))),
        "not a step of this project",
    );
    let (status, receipt) = post(Some(("Console page", Some(3))));
    assert_eq!(status, 201, "{receipt}");
    assert_eq!(receipt["step_index"], 3);
    let (status, receipt) = post(Some(("Console page", Some(1))));
    assert_eq!(status, 201, "{receipt}");
    let (status, receipt) = post(None);
    assert_eq!(status, 201, "{receipt}");

    // A cancel applies only to the card the page showed: id, kind, owner and plan revision.
    let shown = feed["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "house-notes")
        .unwrap()["seen"]
        .clone();
    let mut derived = |seen: Option<Value>| {
        index += 1;
        let mut body =
            json!({"op":format!("{index:032x}"),"project":"house-notes","action":"cancel"});
        if let Some(seen) = seen {
            body["seen"] = seen;
        }
        wire.request(
            INGRESS_GATEWAY,
            "POST",
            "/api/oracle/control",
            &body.to_string(),
        )
    };
    let changed = |field: &str, value: Value| {
        let mut seen = shown.clone();
        seen[field] = value;
        Some(seen)
    };
    refused(derived(None), "the cancel names no view of the card");
    refused(
        derived(changed("id", json!("hold"))),
        "the card's id changed since you looked",
    );
    refused(
        derived(changed("kind", json!("registered"))),
        "the card's kind changed since you looked",
    );
    refused(
        derived(changed("owner", json!("codex:another-session"))),
        "the card's owner changed since you looked",
    );
    refused(
        derived(changed("plan_revision", json!("0123456789abcdef"))),
        "the card's plan revision changed since you looked",
    );
    refused(
        derived(changed("plan_revision", json!("not a revision"))),
        "expected 16 hexadecimal digits",
    );
    // Every card has a revision, a registered one too: its step titles.
    refused(
        derived(changed("plan_revision", Value::Null)),
        "expected 16 hexadecimal digits",
    );
    let (status, receipt) = derived(Some(shown.clone()));
    assert_eq!(status, 201, "{receipt}");
    assert_eq!(receipt["seen"], shown);
}

#[test]
#[ignore = "requires ORACLE_INTEROP_BIN from the decision-oracle checkout"]
fn console_and_oracle_reconcile_a_closed_answer_and_later_priority() {
    let oracle = std::env::var_os("ORACLE_INTEROP_BIN").expect("set ORACLE_INTEROP_BIN");
    let data = Data(
        std::env::temp_dir().join(format!("ai-console-oracle-interop-{}", std::process::id())),
    );
    let index = data.0.join("cli");
    let transcripts = ["empty-claude", "empty-codex", "empty-archive"].map(|root| index.join(root));
    for root in &transcripts {
        std::fs::create_dir_all(root).unwrap();
    }
    let producer = Ipv4Addr::LOCALHOST;
    let tick = crate::clock::now_unix();
    let wire = Wire::new(Arc::new(App::new(
        Config::new(data.0.join("console"), vec![producer.into()], String::new()),
        Arc::new(move || tick),
    )));
    let listener = || {
        let listener = TcpListener::bind((producer, 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        (listener, url)
    };
    let (console, console_url) = listener();
    let app = wire.app.clone();
    wire.runtime.spawn(async move {
        let console = tokio::net::TcpListener::from_std(console).unwrap();
        while let Ok((socket, peer)) = console.accept().await {
            tokio::spawn(serve(
                app.clone(),
                socket,
                peer.ip(),
                ServerConfig::default(),
            ));
        }
    });

    let (memory, memory_url) = listener();
    let update = wire.runtime.spawn(async move {
        let memory = tokio::net::TcpListener::from_std(memory).unwrap();
        let (stream, _) = memory.accept().await.unwrap();
        http1::Builder::new()
            .serve_connection(
                TokioIo::new(stream),
                service_fn(|request: Request<Incoming>| async move {
                    let body: Value = serde_json::from_slice(
                        &request.into_body().collect().await.unwrap().to_bytes(),
                    )
                    .unwrap();
                    assert_eq!(body["params"]["name"], "memory_update");
                    assert_eq!(body["params"]["arguments"]["id"], "fixture-project");
                    assert_eq!(body["params"]["arguments"]["revision"], 1);
                    let content: Value = serde_json::from_str(
                        body["params"]["arguments"]["changes"]["content"]
                            .as_str()
                            .unwrap(),
                    )
                    .unwrap();
                    assert_eq!(content["priority"], 2);
                    let reply = json!({"updated":{"id":"fixture-project","revision":2}});
                    let response = json!({"result":{"content":[{"text":reply.to_string()}]}});
                    Ok::<_, std::convert::Infallible>(Response::new(Full::new(Bytes::from(
                        response.to_string(),
                    ))))
                }),
            )
            .await
            .unwrap();
    });

    let post = |peer, path, value: &Value| wire.request(peer, "POST", path, &value.to_string());
    let mut feed: Value =
        serde_json::from_str(include_str!("../../../../fixtures/projects.json")).unwrap();
    let quota: Value =
        serde_json::from_str(include_str!("../../../../fixtures/quota.json")).unwrap();
    feed["inbox_results"] = json!([]);
    feed["inbox_done"] = json!([]);
    feed["at"] = json!(crate::clock::format_rfc3339(tick));
    // An old running step would send an unrelated stall notice during sync.
    feed["projects"][0]["updated_at"] = feed["at"].clone();
    assert_eq!(post(producer, "/api/feed/projects", &feed).0, 204);
    assert_eq!(post(producer, "/api/feed/quota", &quota).0, 204);

    let answer = json!({"op":"00000000000000000000000000000001","qid":"q-open","labels":["agent-memory"],"own":null});
    let down = json!({"op":"00000000000000000000000000000002","project":"decision-oracle","action":"down"});
    assert_eq!(post(INGRESS_GATEWAY, "/api/oracle/answer", &answer).0, 201);
    assert_eq!(post(INGRESS_GATEWAY, "/api/oracle/control", &down).0, 201);
    let lan = Ipv4Addr::new(192, 0, 2, 20);
    let view = || wire.request(lan, "GET", "/api/feeds", "").1;
    assert_eq!(pending(&view()).as_array().unwrap().len(), 2);

    let mut closed = feed["questions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|question| question["qid"] == "q-open")
        .unwrap()
        .clone();
    closed["state"] = json!("closed");
    closed["correction"] = Value::Null;
    // Oracle stores control on the owning session. Seed it with the card so sync
    // can only write the priority update, without first migrating the fixture.
    let card = &feed["projects"][0];
    let owner = card["seen"]["owner"].as_str().unwrap();
    let cached = json!({"records":{
        (format!("Session {owner}")):{"id":"fixture-session","revision":1,"content":{
            "key":owner,"host":card["orchestrator"]["host"],"control":card["control"],"seen_at":feed["at"]
        }},
        "Oracle answer q-open":{"id":"fixture-answer","revision":2,"content":closed},
        "Project decision-oracle":{"id":"fixture-project","revision":1,"content":stored_card(card)}
    }});
    std::fs::write(index.join("index.json"), cached.to_string()).unwrap();

    for (applied, lost_ledger) in [(1, false), (0, false), (0, true)] {
        // The CLI loses its outcomes: the console holds them and serves neither item again.
        if lost_ledger {
            for name in ["inbox-ledger.json", "feed-accepted.json"] {
                std::fs::remove_file(index.join(name)).unwrap();
            }
            // The op ledger (oracle 4a5cdf8 on) keeps outcomes too; a build before it has none.
            match std::fs::remove_file(index.join("inbox-ops.json")) {
                Err(err) if err.kind() != std::io::ErrorKind::NotFound => panic!("{err}"),
                _ => {}
            }
        }
        let output = std::process::Command::new("timeout")
            .args(["--kill-after=1s", "20s"])
            .arg(&oracle)
            .args(["--json", "sync"])
            .env_clear()
            .env("HOME", &data.0)
            .env("ORACLE_DATA", &index)
            .env("ORACLE_CLAUDE_TMP", &transcripts[0])
            .env("ORACLE_CONSOLE_URL", &console_url)
            .env("ORACLE_MEMORY_URL", &memory_url)
            .env("AGENT_MEMORY_TOKEN_CLAUDE", "fixture")
            .env("ORACLE_CLAUDE_DIR", &transcripts[0])
            .env("ORACLE_CODEX_DIR", &transcripts[1])
            .env("ORACLE_ARCHIVE_DIR", &transcripts[2])
            .env("ORACLE_HA_ENTITY", "fixture")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let sync: Value = serde_json::from_slice(&output.stdout).unwrap();
        for part in ["projects", "inbox", "stalls", "feed"] {
            assert_eq!(sync[part]["state"], "ok", "{sync}");
        }
        assert_eq!(sync["inbox"]["applied"], applied);
        assert_eq!(sync["stalls"]["sent"], 0);
        let stored: Value =
            serde_json::from_slice(&std::fs::read(index.join("index.json")).unwrap()).unwrap();
        let records = &stored["records"];
        assert_eq!(records["Project decision-oracle"]["revision"], 2);
        assert_eq!(records["Project decision-oracle"]["content"]["priority"], 2);
        assert_eq!(records[format!("Session {owner}")]["revision"], 1);
        assert_eq!(records.as_object().unwrap().len(), 3);
    }
    let view = view();
    assert_eq!(pending(&view), json!([]));
    let feed = &view["feeds"]["projects"]["data"];
    assert_eq!(feed["projects"][0]["priority"], 2);
    // The step dependency survives the round trip: the console's feed row, Oracle's stored card
    // and Oracle's republished feed row name the same prerequisite, still unmet.
    let fixture_step = |card: &Value| {
        card["steps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|step| step["title"] == "Console page")
            .cloned()
            .unwrap()
    };
    let sent = fixture_step(&cached["records"]["Project decision-oracle"]["content"]);
    assert_eq!(sent["depends_on"], json!([{"step": 2}]), "{sent}");
    let shown = fixture_step(&feed["projects"][0]);
    assert_eq!(
        shown["depends_on"],
        json!([{"project":"decision-oracle","id":2,"title":"Oracle skill","status":"running"}])
    );
    assert_eq!(shown["blocked_by"], shown["depends_on"]);
    assert_eq!(feed["questions"][0]["state"], "closed");
    // The CLI without its ledger reports only the effect its project record holds; the console
    // keeps the rejection it recorded before.
    assert_eq!(
        feed["inbox_results"],
        json!([{"id":2,"op":down["op"],"outcome":"applied","reason":null,"rev":1}])
    );
    assert_eq!(
        failed(&view),
        json!([{"id":1,"op":answer["op"],"kind":"answer","target":"q-open","action":"answer",
            "outcome":"rejected","reason":"question closed"}])
    );
    update.abort();
}

/// A feed card as Oracle stores it: the feed shows no step ids and names each prerequisite by
/// card and id with its title and status; the store numbers its steps and keeps only the
/// reference, with the card omitted for a step on the same card. `blocked_by` is derived.
fn stored_card(feed_card: &Value) -> Value {
    let mut card = feed_card.clone();
    let id = card["id"].clone();
    for (at, step) in card["steps"].as_array_mut().unwrap().iter_mut().enumerate() {
        let step = step.as_object_mut().unwrap();
        step.insert("id".into(), json!(at));
        step.remove("blocked_by");
        if let Some(Value::Array(on)) = step.remove("depends_on") {
            let stored: Vec<Value> = on
                .iter()
                .map(|pre| match &pre["project"] {
                    project if *project == id => json!({"step": pre["id"]}),
                    project => json!({"project": project, "step": pre["id"]}),
                })
                .collect();
            step.insert("depends_on".into(), json!(stored));
        }
    }
    card
}

fn copy_dir(from: &std::path::Path, to: &std::path::Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let path = entry.unwrap().path();
        let target = to.join(path.file_name().unwrap());
        if path.is_dir() {
            copy_dir(&path, &target);
        } else {
            std::fs::copy(&path, &target).unwrap();
        }
    }
}

#[test]
fn a_decided_item_is_not_served_again_after_a_lost_ledger_or_a_restored_backup() {
    let base =
        std::env::temp_dir().join(format!("ai-console-oracle-outcomes-{}", std::process::id()));
    let (live, backup) = (Data(base.join("live")), Data(base.join("backup")));
    let _base = Data(base);
    let producer = Ipv4Addr::LOCALHOST;
    let now = parse_rfc3339("2026-11-27T06:08:00Z").unwrap();
    let clock = Arc::new(AtomicI64::new(now));
    let app = |dir: &PathBuf| {
        let clock = clock.clone();
        Wire::new(Arc::new(App::new(
            Config::new(dir.clone(), vec![producer.into()], String::new()),
            Arc::new(move || clock.load(Ordering::SeqCst)),
        )))
    };
    let wire = app(&live.0);
    let mut feed: Value =
        serde_json::from_str(include_str!("../../../../fixtures/projects.json")).unwrap();
    let publish = |wire: &Wire, feed: &Value| {
        assert_eq!(
            wire.request(producer, "POST", "/api/feed/projects", &feed.to_string())
                .0,
            204
        );
    };
    publish(&wire, &feed);
    let mut items = Vec::new();
    for (op, action) in [
        ("000000000000000000000000000000e1", "down"),
        ("000000000000000000000000000000e2", "up"),
        ("000000000000000000000000000000e3", "down"),
    ] {
        let body = json!({"op":op,"project":"decision-oracle","action":action});
        let (status, item) = wire.request(
            INGRESS_GATEWAY,
            "POST",
            "/api/oracle/control",
            &body.to_string(),
        );
        assert_eq!(status, 201, "{item}");
        items.push(item);
    }
    let served = |wire: &Wire| -> Vec<Value> {
        let (status, reply) = wire.request(producer, "GET", "/api/oracle/inbox?after=0", "");
        assert_eq!(status, 200);
        reply["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["op"].clone())
            .collect()
    };
    let result = |item: &Value, outcome: &str, reason: Value| json!({"id":item["id"],"op":item["op"],"outcome":outcome,"reason":reason});
    feed["inbox_results"] = json!([
        result(&items[0], "applied", Value::Null),
        result(&items[1], "rejected", json!("unknown project")),
    ]);
    publish(&wire, &feed);
    assert_eq!(served(&wire), [items[2]["op"].clone()]);
    copy_dir(&live.0, &backup.0);

    // The CLI loses its data directory: its feed names no outcome, and nothing decided returns.
    feed["inbox_results"] = json!([]);
    publish(&wire, &feed);
    assert_eq!(served(&wire), [items[2]["op"].clone()]);
    let view = wire.request(producer, "GET", "/api/feeds", "").1;
    assert_eq!(pending(&view).as_array().unwrap().len(), 1);
    // A failure stays with its item, whatever the later feeds say.
    assert_eq!(
        failed(&view),
        json!([{"id":items[1]["id"],"op":items[1]["op"],"kind":"control","target":"decision-oracle",
            "action":"up","outcome":"rejected","reason":"unknown project"}])
    );
    feed["inbox_results"] = json!([result(&items[2], "applied", Value::Null)]);
    publish(&wire, &feed);
    assert_eq!(served(&wire), Vec::<Value>::new());
    drop(wire);

    // HA is restored from the backup: it holds the first two outcomes, and serves only the third.
    let restored = app(&backup.0);
    assert_eq!(served(&restored), [items[2]["op"].clone()]);
    assert_eq!(
        failed(&restored.request(producer, "GET", "/api/feeds", "").1)[0]["reason"],
        "unknown project"
    );
    // A decided item expires from the record with the others after 30 days; its outcome stays
    // decided, without detail, while the accepted feed's ledger still holds it, and goes with the
    // CLI's next feed once its ledger drops it.
    clock.store(now + 30 * 86400 + 1, Ordering::SeqCst);
    restored.app.prune_oracle_inbox();
    assert_eq!(
        failed(&restored.request(producer, "GET", "/api/feeds", "").1),
        json!([{"id":items[1]["id"],"op":items[1]["op"],"kind":null,"target":null,
            "action":null,"outcome":"rejected","reason":"unknown project"}])
    );
    feed["inbox_results"] = json!([]);
    publish(&restored, &feed);
    assert_eq!(
        failed(&restored.request(producer, "GET", "/api/feeds", "").1),
        json!([])
    );
    assert_eq!(served(&restored), [items[2]["op"].clone()]);
}

/// A console on a clock and data directory of its own, with the producer's address.
fn console_at(dir: &std::path::Path, clock: &Arc<AtomicI64>) -> Wire {
    let clock = clock.clone();
    Wire::new(Arc::new(App::new(
        Config::new(
            dir.to_path_buf(),
            vec![Ipv4Addr::LOCALHOST.into()],
            String::new(),
        ),
        Arc::new(move || clock.load(Ordering::SeqCst)),
    )))
}

fn publish_projects(wire: &Wire, feed: &Value) -> u16 {
    wire.request(
        Ipv4Addr::LOCALHOST,
        "POST",
        "/api/feed/projects",
        &feed.to_string(),
    )
    .0
}

fn post_control(wire: &Wire, op: &str, action: &str) -> Value {
    let body = json!({"op":op,"project":"decision-oracle","action":action});
    let (status, item) = wire.request(
        INGRESS_GATEWAY,
        "POST",
        "/api/oracle/control",
        &body.to_string(),
    );
    assert_eq!(status, 201, "{item}");
    item
}

fn served_ops(wire: &Wire) -> Vec<Value> {
    let (status, reply) = wire.request(Ipv4Addr::LOCALHOST, "GET", "/api/oracle/inbox?after=0", "");
    assert_eq!(status, 200);
    reply["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["op"].clone())
        .collect()
}

#[test]
fn a_restored_console_that_reuses_an_id_takes_the_outcome_of_each_identity() {
    let base =
        std::env::temp_dir().join(format!("ai-console-oracle-reused-{}", std::process::id()));
    let (live, backup) = (Data(base.join("live")), Data(base.join("backup")));
    let _base = Data(base);
    let clock = Arc::new(AtomicI64::new(
        parse_rfc3339("2026-11-27T06:08:00Z").unwrap(),
    ));
    let mut feed: Value =
        serde_json::from_str(include_str!("../../../../fixtures/projects.json")).unwrap();
    let wire = console_at(&live.0, &clock);
    assert_eq!(publish_projects(&wire, &feed), 204);
    // HA is backed up before the owner's first control.
    copy_dir(&live.0, &backup.0);
    let first = post_control(&wire, "000000000000000000000000000000f1", "down");
    feed["inbox_results"] =
        json!([{"id":first["id"],"op":first["op"],"outcome":"applied","reason":null,"rev":1}]);
    assert_eq!(publish_projects(&wire, &feed), 204);
    drop(wire);

    // Restored, the console starts its ids again: the next control reuses the first one's id.
    let restored = console_at(&backup.0, &clock);
    let second = post_control(&restored, "000000000000000000000000000000f2", "up");
    assert_eq!(second["id"], first["id"]);
    assert_eq!(served_ops(&restored), [second["op"].clone()]);
    // The CLI's ledger holds both identities; the feed that reports them is accepted and each
    // outcome goes to its own item.
    feed["inbox_results"] = json!([
        {"id":first["id"],"op":first["op"],"outcome":"applied","reason":null,"rev":1},
        {"id":second["id"],"op":second["op"],"outcome":"rejected","reason":"unknown project","rev":1},
    ]);
    assert_eq!(publish_projects(&restored, &feed), 204);
    assert_eq!(served_ops(&restored), Vec::<Value>::new());
}

#[test]
fn the_console_keeps_the_newest_revision_of_an_outcome_whatever_the_decision_age() {
    let dir = Data(
        std::env::temp_dir().join(format!("ai-console-oracle-revision-{}", std::process::id())),
    );
    let now = parse_rfc3339("2026-11-27T06:08:00Z").unwrap();
    let clock = Arc::new(AtomicI64::new(now));
    let mut feed: Value =
        serde_json::from_str(include_str!("../../../../fixtures/projects.json")).unwrap();
    let wire = console_at(&dir.0, &clock);
    assert_eq!(publish_projects(&wire, &feed), 204);
    let pause = json!({"op":"000000000000000000000000000000f3","project":"decision-oracle",
        "action":"pause","session":"bd15b3df-4c89-475f-a072-ecab3993e765"});
    let (status, item) = wire.request(
        INGRESS_GATEWAY,
        "POST",
        "/api/oracle/control",
        &pause.to_string(),
    );
    assert_eq!(status, 201, "{item}");
    let row = |outcome: &str, reason: Value, rev: u64| json!({"id":item["id"],"op":item["op"],"outcome":outcome,"reason":reason,"rev":rev});
    feed["inbox_results"] = json!([row("applied", Value::Null, 1)]);
    assert_eq!(publish_projects(&wire, &feed), 204);
    // Five days on, delivery finds the control undeliverable: a newer revision of its outcome.
    clock.store(now + 5 * 86400, Ordering::SeqCst);
    feed["at"] = json!(crate::clock::format_rfc3339(now + 5 * 86400));
    feed["inbox_results"] = json!([row(
        "undeliverable",
        json!("The control names no session"),
        2
    )]);
    assert_eq!(publish_projects(&wire, &feed), 204);
    let failed = |wire: &Wire| {
        wire.request(Ipv4Addr::LOCALHOST, "GET", "/api/feeds", "")
            .1
            .to_string()
    };
    assert!(failed(&wire).contains("The control names no session"));
    // A CLI that lost its ledger republishes the effect its record holds as the first revision;
    // the console keeps the newer one.
    feed["inbox_results"] = json!([row("applied", Value::Null, 1)]);
    assert_eq!(publish_projects(&wire, &feed), 204);
    assert!(
        failed(&wire).contains("The control names no session"),
        "{}",
        failed(&wire)
    );
}

#[test]
fn an_inbox_that_fails_to_load_is_reported_not_shown_as_empty() {
    let dir = Data(std::env::temp_dir().join(format!(
        "ai-console-oracle-unreadable-{}",
        std::process::id()
    )));
    std::fs::create_dir_all(dir.0.join("oracle")).unwrap();
    std::fs::write(dir.0.join("oracle/inbox.jsonl"), "not json\n").unwrap();
    let clock = Arc::new(AtomicI64::new(
        parse_rfc3339("2026-11-27T06:08:00Z").unwrap(),
    ));
    let wire = console_at(&dir.0, &clock);
    let view = wire.request(Ipv4Addr::LOCALHOST, "GET", "/api/feeds", "").1;
    assert_eq!(
        view["oracle"],
        json!({"error": "Cannot load the oracle inbox"})
    );
}

#[test]
fn a_refused_projects_feed_leaves_the_inbox_record_and_the_board_as_they_were() {
    let dir = Data(
        std::env::temp_dir().join(format!("ai-console-oracle-refused-{}", std::process::id())),
    );
    let clock = Arc::new(AtomicI64::new(
        parse_rfc3339("2026-11-27T06:08:00Z").unwrap(),
    ));
    let mut feed: Value =
        serde_json::from_str(include_str!("../../../../fixtures/projects.json")).unwrap();
    let wire = console_at(&dir.0, &clock);
    assert_eq!(publish_projects(&wire, &feed), 204);
    let down = post_control(&wire, "000000000000000000000000000000e1", "down");
    let view = || wire.request(Ipv4Addr::LOCALHOST, "GET", "/api/feeds", "").1;
    let generation = view()["oracle"]["generation"].clone();
    // The feed cannot be saved: a directory sits at its path.
    let stored = dir.0.join("feeds/projects.json");
    std::fs::remove_file(&stored).unwrap();
    std::fs::create_dir_all(stored.join("block")).unwrap();
    feed["projects"][0]["priority"] = json!(2);
    feed["inbox_results"] =
        json!([{"id":down["id"],"op":down["op"],"outcome":"applied","reason":null,"rev":1}]);
    assert_ne!(publish_projects(&wire, &feed), 204);
    let after = view();
    assert_eq!(pending(&after).as_array().unwrap().len(), 1, "{after}");
    assert_eq!(
        after["feeds"]["projects"]["data"]["projects"][0]["priority"],
        1
    );
    assert_eq!(after["oracle"]["generation"], generation);
    assert_eq!(served_ops(&wire), [down["op"].clone()]);
    // Once the feed can be saved, the board and the record move together, one generation on.
    std::fs::remove_dir_all(&stored).unwrap();
    assert_eq!(publish_projects(&wire, &feed), 204);
    let accepted = view();
    assert_eq!(pending(&accepted), json!([]));
    assert_eq!(
        accepted["feeds"]["projects"]["data"]["projects"][0]["priority"],
        2
    );
    assert_eq!(
        accepted["oracle"]["generation"].as_u64(),
        generation.as_u64().map(|g| g + 1)
    );
}

#[test]
fn an_item_decided_and_then_restored_away_from_the_record_is_served_as_decided() {
    let base =
        std::env::temp_dir().join(format!("ai-console-oracle-ledger-{}", std::process::id()));
    let (live, backup) = (Data(base.join("live")), Data(base.join("backup")));
    let _base = Data(base);
    let clock = Arc::new(AtomicI64::new(
        parse_rfc3339("2026-11-27T06:08:00Z").unwrap(),
    ));
    let mut feed: Value =
        serde_json::from_str(include_str!("../../../../fixtures/projects.json")).unwrap();
    let wire = console_at(&live.0, &clock);
    assert_eq!(publish_projects(&wire, &feed), 204);
    copy_dir(&live.0, &backup.0);
    let down = post_control(&wire, "000000000000000000000000000000f9", "down");
    drop(wire);
    // HA is restored from the backup taken before the click; the CLI decided the item and its
    // next feed names it.
    let restored = console_at(&backup.0, &clock);
    feed["projects"][0]["priority"] = json!(2);
    feed["inbox_results"] =
        json!([{"id":down["id"],"op":down["op"],"outcome":"applied","reason":null,"rev":1}]);
    assert_eq!(publish_projects(&restored, &feed), 204);
    let view = restored
        .request(Ipv4Addr::LOCALHOST, "GET", "/api/feeds", "")
        .1;
    let items = view["oracle"]["items"].as_array().unwrap();
    let item = items.iter().find(|item| item["op"] == down["op"]);
    assert_eq!(
        item.map(|item| (&item["decided"], &item["outcome"])),
        Some((&json!(true), &json!("applied"))),
        "{}",
        view["oracle"]
    );
    assert_eq!(pending(&view), json!([]));
}

#[test]
fn a_run_answer_is_the_plain_label() {
    let data =
        Data(std::env::temp_dir().join(format!("ai-console-run-test-{}", std::process::id())));
    let producer = Ipv4Addr::new(192, 0, 2, 10);
    let now = parse_rfc3339("2026-11-27T06:08:00Z").unwrap();
    let app = Arc::new(App::new(
        Config::new(data.0.clone(), vec![producer.into()], String::new()),
        Arc::new(move || now),
    ));
    let wire = Wire::new(app);
    let mut feed: Value =
        serde_json::from_str(include_str!("../../../../fixtures/projects.json")).unwrap();
    let q = feed["questions"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|q| q["qid"] == "q-open")
        .unwrap();
    q["options"] = json!([{"label":"Run the command"},{"label":"Not now"}]);
    q["run"] = json!({"command":"uname -a","state":"ready"});
    assert_eq!(
        wire.request(producer, "POST", "/api/feed/projects", &feed.to_string())
            .0,
        204
    );
    let post = |op: &str, own: Value| {
        let body = json!({"op":op,"qid":"q-open","labels":["Run the command"],"own":own});
        wire.request(
            INGRESS_GATEWAY,
            "POST",
            "/api/oracle/answer",
            &body.to_string(),
        )
        .0
    };
    // A label takes no text beside it, a digest included.
    assert_eq!(
        post("00000000000000000000000000000001", json!("3f".repeat(32))),
        400
    );
    assert_eq!(post("00000000000000000000000000000002", Value::Null), 201);
}

/// The services the ask tests configure, with tokens made for them.
const ASK_TOKEN: &str = "dw-0123456789abcdef0123456789";
const OTHER_TOKEN: &str = "ot-0123456789abcdef0123456789";

fn ask_console(dir: &std::path::Path, clock: &Arc<AtomicI64>) -> Wire {
    let clock = clock.clone();
    let mut cfg = Config::new(
        dir.to_path_buf(),
        vec![Ipv4Addr::LOCALHOST.into()],
        String::new(),
    );
    cfg.service_tokens = crate::options::ServiceTokens::parse(&[
        &format!("driver-watch={ASK_TOKEN}"),
        &format!("other-service={OTHER_TOKEN}"),
    ])
    .unwrap();
    Wire::new(Arc::new(App::new(
        cfg,
        Arc::new(move || clock.load(Ordering::SeqCst)),
    )))
}

fn ask(wire: &Wire, authorization: Option<&str>, body: &Value) -> (u16, Value) {
    let header = authorization.map_or(String::new(), |a| format!("Authorization: {a}\r\n"));
    // From a LAN address: ingress grants a service route nothing, so where it comes from is moot.
    let service = Ipv4Addr::new(192, 0, 2, 30);
    wire.request_with(
        service,
        "POST",
        "/api/oracle/ask",
        &header,
        &body.to_string(),
    )
}

/// The shared fixture's ask items as a service posts them: without the fields the console sets.
fn posted_asks() -> Vec<Value> {
    let inbox: Value =
        serde_json::from_str(include_str!("../../../../fixtures/inbox-ask.json")).unwrap();
    inbox["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            let mut body = item.clone();
            for field in ["id", "t", "kind", "service"] {
                body.as_object_mut().unwrap().remove(field);
            }
            body
        })
        .collect()
}

#[test]
fn a_service_ask_needs_its_token_and_the_clis_capability() {
    let dir =
        Data(std::env::temp_dir().join(format!("ai-console-ask-auth-{}", std::process::id())));
    let clock = Arc::new(AtomicI64::new(
        parse_rfc3339("2026-11-27T06:08:00Z").unwrap(),
    ));
    let wire = ask_console(&dir.0, &clock);
    let mut feed: Value =
        serde_json::from_str(include_str!("../../../../fixtures/projects.json")).unwrap();
    assert_eq!(publish_projects(&wire, &feed), 204);
    let body = &posted_asks()[0];
    let bearer = format!("Bearer {ASK_TOKEN}");
    for refused in [
        None,
        Some("Bearer wrong-0123456789abcdef0123456789".to_string()),
        Some(format!("Bearer {}", &ASK_TOKEN[..ASK_TOKEN.len() - 1])),
        Some(format!("Bearer {ASK_TOKEN}x")),
        Some(format!("Basic {ASK_TOKEN}")),
        Some(ASK_TOKEN.to_string()),
        Some("Bearer ".to_string()),
    ] {
        let (status, reply) = ask(&wire, refused.as_deref(), body);
        assert_eq!(status, 401, "{refused:?}");
        assert!(!reply.to_string().contains(ASK_TOKEN));
    }
    // Through ingress, as the owner, an ask still needs a token.
    assert_eq!(
        wire.request(
            INGRESS_GATEWAY,
            "POST",
            "/api/oracle/ask",
            &body.to_string()
        )
        .0,
        401
    );
    // A token answers nothing and controls nothing.
    for (path, payload) in [
        (
            "/api/oracle/answer",
            json!({"op":"0000000000000000000000000000a001","qid":"q-open","labels":["agent-memory"],"own":null}),
        ),
        (
            "/api/oracle/control",
            json!({"op":"0000000000000000000000000000a002","project":"decision-oracle","action":"up"}),
        ),
    ] {
        let header = format!("Authorization: {bearer}\r\n");
        let lan = Ipv4Addr::new(192, 0, 2, 30);
        assert_eq!(
            wire.request_with(lan, "POST", path, &header, &payload.to_string())
                .0,
            403,
            "{path}"
        );
    }
    // A CLI that does not list `ask` is never handed one.
    let (status, reply) = ask(&wire, Some(&bearer), body);
    assert_eq!(status, 400);
    assert!(
        reply["error"]
            .as_str()
            .unwrap()
            .contains("does not take asks yet"),
        "{reply}"
    );
    feed["capabilities"] = json!(["cancel", "ask"]);
    assert_eq!(publish_projects(&wire, &feed), 204);
    let (status, reply) = ask(&wire, Some(&bearer), body);
    assert_eq!(status, 200, "{reply}");
    assert_eq!(reply["op"], body["op"]);
    assert!(reply["id"].as_u64().is_some());
    assert_eq!(reply.as_object().unwrap().len(), 2);
    let saved = std::fs::read_to_string(dir.0.join("oracle/inbox.jsonl")).unwrap();
    assert!(!saved.contains(ASK_TOKEN));
}

#[test]
fn a_service_ask_is_saved_once_per_op_from_validated_params() {
    let dir = Data(std::env::temp_dir().join(format!("ai-console-ask-{}", std::process::id())));
    let clock = Arc::new(AtomicI64::new(
        parse_rfc3339("2026-11-27T06:08:00Z").unwrap(),
    ));
    let wire = ask_console(&dir.0, &clock);
    let mut feed: Value =
        serde_json::from_str(include_str!("../../../../fixtures/projects.json")).unwrap();
    feed["capabilities"] = json!(["cancel", "ask"]);
    assert_eq!(publish_projects(&wire, &feed), 204);
    let bearer = format!("Bearer {ASK_TOKEN}");
    let asks = posted_asks();
    let good = asks[0].clone();

    // Each rule refuses on its own, naming the field.
    let with = |path: &[&str], value: Value| {
        let mut body = good.clone();
        let mut at = &mut body;
        for key in &path[..path.len() - 1] {
            at = &mut at[*key];
        }
        let last = path[path.len() - 1];
        if value.is_null() {
            at.as_object_mut().unwrap().remove(last);
        } else {
            at[last] = value;
        }
        body
    };
    let packages = |list: Value| with(&["params", "packages"], list);
    let many: Vec<String> = (0..41).map(|i| format!("nvidia-{i}")).collect();
    let invalid = [
        (with(&["op"], json!("ABC")), "op"),
        (with(&["op"], Value::Null), "op"),
        (with(&["template"], json!("gpu-driver-remove")), "template"),
        (with(&["template"], Value::Null), "template"),
        (with(&["key"], json!("Driver Watch")), "key"),
        (with(&["key"], json!("k".repeat(121))), "key"),
        (with(&["key"], Value::Null), "key"),
        (with(&["service"], json!("other-service")), "service"),
        (with(&["command"], json!("reboot")), "command"),
        (with(&["params"], json!("gpu-host")), "params"),
        (
            with(&["params", "host"], json!("gpu-host; reboot")),
            "params.host",
        ),
        (with(&["params", "host"], json!("-gpu-host")), "params.host"),
        (with(&["params", "host"], json!("GPU-HOST")), "params.host"),
        (
            with(&["params", "host"], json!("h".repeat(64))),
            "params.host",
        ),
        (
            with(&["params", "host"], json!(["gpu-host"])),
            "params.host",
        ),
        (with(&["params", "host"], Value::Null), "params.host"),
        (
            with(&["params", "command"], json!("reboot")),
            "params.command",
        ),
        (packages(json!([])), "params.packages"),
        (packages(json!(many)), "params.packages"),
        (
            packages(json!("nvidia-driver-580-server")),
            "params.packages",
        ),
        (
            packages(json!(["nvidia-driver-580-server", "linux-image-generic"])),
            "params.packages[1]",
        ),
        (packages(json!(["nvidia; reboot"])), "params.packages[0]"),
        (packages(json!(["nvidia$(id)"])), "params.packages[0]"),
        (packages(json!([7])), "params.packages[0]"),
        // A trailing `-` or `+` is an apt action, and `.` outside a version an apt pattern.
        (
            packages(json!(["nvidia-driver-580-server-"])),
            "params.packages[0]",
        ),
        (
            packages(json!(["nvidia-driver-580-server+"])),
            "params.packages[0]",
        ),
        (
            packages(json!(["nvidia-driver-580-server."])),
            "params.packages[0]",
        ),
        (packages(json!(["nvidia-.*"])), "params.packages[0]"),
        (packages(json!(["nvidia--driver"])), "params.packages[0]"),
        (
            packages(json!(["nvidia-driver-580-server=580.211.01"])),
            "params.packages[0]",
        ),
        (
            with(&["params", "installed"], json!("580 196")),
            "params.installed",
        ),
        (
            with(&["params", "candidate"], json!("9".repeat(65))),
            "params.candidate",
        ),
        (
            with(&["params", "candidate"], Value::Null),
            "params.candidate",
        ),
        (with(&["params", "loaded"], json!("$(id)")), "params.loaded"),
    ];
    for (body, field) in invalid {
        let (status, reply) = ask(&wire, Some(&bearer), &body);
        assert_eq!(status, 400, "{body}");
        let error = reply["error"].as_str().unwrap();
        assert!(
            field == "op" || error.starts_with(&format!("field `{field}`")),
            "{field}: {error}"
        );
    }
    // The reload takes no packages, and needs what it names.
    let mut reload = asks[1].clone();
    reload["params"]["packages"] = json!(["nvidia-driver-580-server"]);
    assert_eq!(ask(&wire, Some(&bearer), &reload).0, 400);
    reload["params"].as_object_mut().unwrap().remove("packages");
    reload["params"].as_object_mut().unwrap().remove("loaded");
    assert_eq!(ask(&wire, Some(&bearer), &reload).0, 400);
    // Every nvidia package held on the reference GPU host (gpumonitor's src/driver_fixtures/showhold.txt).
    let held = json!([
        "libnvidia-cfg1-580-server",
        "libnvidia-common-580-server",
        "libnvidia-compute-580-server",
        "libnvidia-decode-580-server",
        "libnvidia-egl-wayland1",
        "libnvidia-encode-580-server",
        "libnvidia-extra-580-server",
        "libnvidia-fbc1-580-server",
        "libnvidia-gl-580-server",
        "libnvidia-ml-dev",
        "nvidia-compute-utils-580-server",
        "nvidia-cuda-dev",
        "nvidia-cuda-gdb",
        "nvidia-cuda-toolkit",
        "nvidia-cuda-toolkit-doc",
        "nvidia-dkms-580-server",
        "nvidia-driver-580-server",
        "nvidia-firmware-580-server-580.196.07",
        "nvidia-kernel-common-580-server",
        "nvidia-kernel-source-580-server",
        "nvidia-opencl-dev",
        "nvidia-profiler",
        "nvidia-utils-580-server",
        "nvidia-visual-profiler",
        "xserver-xorg-video-nvidia-580-server"
    ]);
    let mut all_held = packages(held);
    all_held["op"] = json!("0000000000000000000000000000b002");
    let (status, reply) = ask(&wire, Some(&bearer), &all_held);
    assert_eq!(status, 200, "{reply}");
    // The upgrade's loaded version is optional.
    let mut unloaded = with(&["params", "loaded"], Value::Null);
    unloaded["op"] = json!("0000000000000000000000000000b001");
    assert_eq!(ask(&wire, Some(&bearer), &unloaded).0, 200);
    // Any host name is taken; the oracle CLI decides which hosts its templates reach.
    let mut elsewhere = with(&["params", "host"], json!("gpu-host-2.lan"));
    elsewhere["op"] = json!("0000000000000000000000000000b003");
    assert_eq!(ask(&wire, Some(&bearer), &elsewhere).0, 200);

    // The fixture's asks are saved as the CLI reads them, the service from the token.
    let shared: Value =
        serde_json::from_str(include_str!("../../../../fixtures/inbox-ask.json")).unwrap();
    let mut ids = Vec::new();
    for body in &asks {
        let (status, reply) = ask(&wire, Some(&bearer), body);
        assert_eq!(status, 200, "{reply}");
        ids.push(reply["id"].clone());
    }
    // The same op again is the same item; another body or another service under it is refused.
    for (body, id) in asks.iter().zip(&ids) {
        let (status, reply) = ask(&wire, Some(&bearer), body);
        assert_eq!((status, &reply["id"]), (200, id));
    }
    // The documented request body is accepted as written.
    let docs = include_str!("../../../../docs/feeds.md");
    let row = docs
        .lines()
        .find(|line| line.starts_with("| `POST /api/oracle/ask`"))
        .unwrap();
    let example: Value =
        serde_json::from_str(row.split('`').find(|part| part.starts_with('{')).unwrap()).unwrap();
    assert_eq!(ask(&wire, Some(&bearer), &example).0, 200);

    let mut changed = good.clone();
    changed["params"]["candidate"] = json!("580.211.02");
    assert_eq!(ask(&wire, Some(&bearer), &changed).0, 409);
    let other = format!("Bearer {OTHER_TOKEN}");
    assert_eq!(ask(&wire, Some(&other), &good).0, 409);

    let (status, inbox) = wire.request(Ipv4Addr::LOCALHOST, "GET", "/api/oracle/inbox?after=0", "");
    assert_eq!(status, 200);
    let served: Vec<Value> = inbox["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| ids.contains(&item["id"]))
        .map(|item| {
            let mut item = item.clone();
            item["id"] = Value::Null;
            item["t"] = Value::Null;
            item
        })
        .collect();
    let expected: Vec<Value> = shared["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            let mut item = item.clone();
            item["id"] = Value::Null;
            item["t"] = Value::Null;
            item
        })
        .collect();
    assert_eq!(served, expected);

    // The page sees the key and template, not the params.
    let view = wire.request(Ipv4Addr::LOCALHOST, "GET", "/api/feeds", "").1;
    let rows: Vec<Value> = view["oracle"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| ids.contains(&row["id"]))
        .map(|row| {
            json!([
                row["kind"],
                row["target"],
                row["action"],
                row["state"],
                row["decided"]
            ])
        })
        .collect();
    assert_eq!(
        rows,
        [
            json!(["ask", asks[0]["key"], "gpu-driver-upgrade", "asked", false]),
            json!(["ask", asks[1]["key"], "gpu-driver-reload", "asked", false]),
        ]
    );
    assert!(
        !view["oracle"]
            .to_string()
            .contains("nvidia-driver-580-server")
    );
}

#[test]
fn a_service_waits_with_at_most_ten_undecided_asks() {
    let dir = Data(std::env::temp_dir().join(format!("ai-console-ask-cap-{}", std::process::id())));
    let clock = Arc::new(AtomicI64::new(
        parse_rfc3339("2026-11-27T06:08:00Z").unwrap(),
    ));
    let wire = ask_console(&dir.0, &clock);
    let mut feed: Value =
        serde_json::from_str(include_str!("../../../../fixtures/projects.json")).unwrap();
    feed["capabilities"] = json!(["cancel", "ask"]);
    assert_eq!(publish_projects(&wire, &feed), 204);
    let bearer = format!("Bearer {ASK_TOKEN}");
    let body = |n: u32| {
        let mut body = posted_asks()[0].clone();
        body["op"] = json!(format!("{n:032x}"));
        body["key"] = json!(format!("driver-watch:gpu-host:update:580.{n}"));
        body
    };
    let mut saved = Vec::new();
    for n in 1..=10 {
        let (status, reply) = ask(&wire, Some(&bearer), &body(n));
        assert_eq!(status, 200, "{reply}");
        saved.push(reply);
    }
    let (status, reply) = ask(&wire, Some(&bearer), &body(11));
    assert_eq!(status, 429, "{reply}");
    assert!(
        reply["error"]
            .as_str()
            .unwrap()
            .contains("10 undecided asks")
    );
    // A repeat of a saved op is still answered, and another service has its own room.
    assert_eq!(ask(&wire, Some(&bearer), &body(1)).0, 200);
    assert_eq!(
        ask(&wire, Some(&format!("Bearer {OTHER_TOKEN}")), &body(12)).0,
        200
    );
    // Once the CLI decides one, the service may ask again.
    feed["inbox_results"] = json!([{"id": saved[0]["id"], "op": saved[0]["op"],
        "outcome": "applied", "reason": null, "rev": 1}]);
    assert_eq!(publish_projects(&wire, &feed), 204);
    assert_eq!(ask(&wire, Some(&bearer), &body(11)).0, 200);
    assert_eq!(ask(&wire, Some(&bearer), &body(13)).0, 429);
}
