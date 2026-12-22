use super::*;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::options::Secret;
use crate::test_upstream::{
    MockAnswer, MockApp, json_answer, serve_mock_parallel_with, serve_mock_with,
};
use crate::upstream::Caller;

const TOKEN: &str = "console-token-example-0123456789abcdef";

type Seen = Arc<Mutex<Vec<(String, String, String)>>>;

/// A stand-in forge-review that wants the console token and logs method, target and body.
fn forge_review(
    answer: impl Fn(&str, &str, &str) -> MockAnswer + Send + Sync + 'static,
) -> (MockApp, Seen) {
    let seen: Seen = Arc::default();
    let log = seen.clone();
    let app = serve_mock_parallel_with(
        |config, base| {
            config.review_url = base;
            config.review_token = Secret::new(TOKEN);
        },
        move |method, path, headers, body| {
            log.lock()
                .unwrap()
                .push((method.into(), path.into(), body.into()));
            if !headers.contains(&format!("authorization: bearer {TOKEN}\r\n")) {
                return (401, "", r#"{"error":"bearer token required"}"#.into());
            }
            answer(method, path, body)
        },
    );
    (app, seen)
}

#[derive(Default)]
struct HeldCalls {
    state: Mutex<(usize, bool)>,
    changed: Condvar,
}

impl HeldCalls {
    fn hold_first_requests(&self) {
        let mut state = self.state.lock().unwrap();
        if state.0 >= CALLS {
            return;
        }
        state.0 += 1;
        self.changed.notify_all();
        let (state, _) = self
            .changed
            .wait_timeout_while(state, Duration::from_secs(3), |state| !state.1)
            .unwrap();
        assert!(state.1, "the test never released its held requests");
    }

    fn wait_until_full(&self) {
        let state = self.state.lock().unwrap();
        let (state, _) = self
            .changed
            .wait_timeout_while(state, Duration::from_secs(2), |state| state.0 < CALLS)
            .unwrap();
        assert_eq!(
            state.0, CALLS,
            "the mock did not receive every in-flight request"
        );
    }

    fn release(&self) {
        self.state.lock().unwrap().1 = true;
        self.changed.notify_all();
    }
}

fn call(app: &App, method: &str, path: &str, body: Option<Value>) -> Reply {
    let target = format!("/api/reviews/{path}");
    let found = route(method, target.split('?').next().unwrap())
        .unwrap_or_else(|| panic!("no route for {method} {target}"));
    let body = body.map(|b| b.to_string()).unwrap_or_default();
    handle(app, found, &target, body.as_bytes())
}

fn text(reply: &Reply) -> String {
    String::from_utf8_lossy(&reply.body).into_owned()
}

#[test]
fn reads_and_writes_reach_forge_review_with_the_console_token_and_their_own_method() {
    let (app, seen) = forge_review(|method, path, _| match (method, path) {
        ("GET", "/api/pushes?repo=ha-ai-console&outcome=blocked&limit=20") => {
            json_answer(json!([{"id": 7, "repo": "ha-ai-console", "outcome": "blocked"}]))
        }
        ("GET", "/api/pushes/7") => json_answer(json!({"push": {"id": 7}, "findings": []})),
        ("GET", "/api/pushes/7/raw/semgrep") => (200, "", "raw semgrep output".into()),
        ("POST", "/api/findings/3/dismiss") => json_answer(json!({"id": 3, "state": "dismissed"})),
        ("PATCH", "/api/repos") => json_answer(json!({"name": "ha-ai-console", "covered": false})),
        ("DELETE", "/api/paths/4") => json_answer(json!({"ok": true})),
        _ => (404, "", String::new()),
    });
    let list = call(
        &app,
        "GET",
        "pushes?repo=ha-ai-console&outcome=blocked&limit=20",
        None,
    );
    assert_eq!(list.status, 200, "{}", text(&list));
    assert_eq!(
        serde_json::from_slice::<Value>(&list.body).unwrap()[0]["id"],
        7
    );
    assert_eq!(call(&app, "GET", "pushes/7", None).status, 200);
    let raw = call(&app, "GET", "pushes/7/raw/semgrep", None);
    assert_eq!(
        (raw.status, raw.content_type, text(&raw).as_str()),
        (200, "text/plain; charset=utf-8", "raw semgrep output")
    );
    let dismissed = call(
        &app,
        "POST",
        "findings/3/dismiss",
        Some(json!({"reason": "BUILD_FROM supplies it"})),
    );
    assert_eq!(dismissed.status, 200, "{}", text(&dismissed));
    let patched = call(
        &app,
        "PATCH",
        "repos",
        Some(json!({"name": "ha-ai-console", "covered": false})),
    );
    assert_eq!(patched.status, 200, "{}", text(&patched));
    assert_eq!(call(&app, "DELETE", "paths/4", Some(json!({}))).status, 200);
    let seen = seen.lock().unwrap().clone();
    assert_eq!(
        seen[3],
        (
            "POST".into(),
            "/api/findings/3/dismiss".into(),
            r#"{"reason":"BUILD_FROM supplies it"}"#.into()
        )
    );
    assert_eq!(seen[4].0, "PATCH");
    assert_eq!(
        seen[5],
        ("DELETE".into(), "/api/paths/4".into(), String::new())
    );
}

#[test]
fn the_token_never_leaves_in_a_reply_a_log_line_or_the_status() {
    let (app, _) = forge_review(|_, path, _| match path {
        "/api/pushes/7" => (403, "", r#"{"error":"the gate token cannot edit"}"#.into()),
        "/api/pushes/8" => (500, "", "store error".into()),
        _ => json_answer(json!([])),
    });
    let replies = [
        call(&app, "GET", "pushes", None),
        call(&app, "GET", "pushes/7", None),
        call(&app, "GET", "pushes/8", None),
    ];
    for reply in &replies {
        assert!(!text(reply).contains(TOKEN), "{}", text(reply));
    }
    assert!(!refusal(401).contains(TOKEN), "the logged refusal");
    assert!(!app.reviews().status().to_string().contains(TOKEN));
    let refused = serve_refusing().0;
    let reply = call(&refused, "GET", "pushes", None);
    assert!(!text(&reply).contains("wrong-token-example"));
}

#[test]
fn a_busy_forge_review_is_answered_at_once_and_the_calls_in_flight_finish() {
    let held = Arc::new(HeldCalls::default());
    let requests = held.clone();
    let (app, _) = forge_review(move |_, _, _| {
        requests.hold_first_requests();
        json_answer(json!([]))
    });
    std::thread::scope(|s| {
        let running: Vec<_> = (0..CALLS)
            .map(|_| s.spawn(|| call(&app, "GET", "pushes", None).status))
            .collect();
        held.wait_until_full();
        let started = Instant::now();
        let busy = call(&app, "GET", "repos", None);
        let elapsed = started.elapsed();
        held.release();
        assert_eq!(busy.status, 503, "{}", text(&busy));
        assert!(text(&busy).contains("busy"), "{}", text(&busy));
        assert!(elapsed < Duration::from_millis(100), "{:?}", elapsed);
        for done in running {
            assert_eq!(done.join().unwrap(), 200);
        }
    });
    assert_eq!(call(&app, "GET", "repos", None).status, 200, "a slot frees");
}

#[test]
fn a_403_is_forge_review_s_own_answer_and_stops_nothing() {
    let (app, seen) =
        forge_review(|_, _, _| (403, "", r#"{"error":"the gate token cannot edit"}"#.into()));
    let first = call(&app, "POST", "findings/3/fixed", Some(json!({})));
    assert_eq!(first.status, 403);
    assert_eq!(
        serde_json::from_slice::<Value>(&first.body).unwrap()["error"],
        "the gate token cannot edit"
    );
    assert!(app.reviews().stopped().is_none());
    assert_eq!(call(&app, "GET", "pushes", None).status, 403);
    assert_eq!(seen.lock().unwrap().len(), 2, "the second call went out");
}

#[test]
fn failed_answers_say_what_failed() {
    let big = "x".repeat(4 * 1024 * 1024 + 1);
    let (app, _) = forge_review(move |_, path, _| match path {
        "/api/pushes" => (200, "", "<html>proxy page</html>".into()),
        "/api/repos" => (500, "", "store error".into()),
        "/api/learnings" => (200, "", format!("[\"{big}\"]")),
        _ => (404, "", String::new()),
    });
    let said = |r: &Reply| {
        serde_json::from_slice::<Value>(&r.body).unwrap()["error"]
            .as_str()
            .unwrap()
            .to_string()
    };
    let not_json = call(&app, "GET", "pushes", None);
    assert_eq!(
        (not_json.status, said(&not_json).as_str()),
        (502, "forge-review returned invalid JSON")
    );
    let error = call(&app, "GET", "repos", None);
    assert_eq!(
        (error.status, said(&error).as_str()),
        (500, "forge-review answered HTTP 500")
    );
    let over = call(&app, "GET", "learnings", None);
    assert_eq!(over.status, 502);
    assert!(said(&over).contains("4 MiB"), "{}", said(&over));

    // Nothing listens on a port just given up.
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let closed = serve_mock_with(
        |config, _| {
            config.review_url = format!("http://127.0.0.1:{port}");
            config.review_token = Secret::new(TOKEN);
        },
        |_, _, _, _| json_answer(json!([])),
    );
    let refused = call(&closed, "GET", "pushes", None);
    assert_eq!(
        (refused.status, said(&refused).as_str()),
        (502, "forge-review did not answer")
    );
    assert!(closed.reviews().stopped().is_none());
}

#[test]
fn the_pull_has_its_own_place_when_the_page_holds_every_other() {
    let held = Arc::new(HeldCalls::default());
    let requests = held.clone();
    let (app, _) = forge_review(move |_, path, _| {
        requests.hold_first_requests();
        match path {
            "/api/repos" | "/api/pushes?limit=20" => json_answer(json!([])),
            _ => (404, "", String::new()),
        }
    });
    std::thread::scope(|s| {
        let pages: Vec<_> = (0..CALLS)
            .map(|_| s.spawn(|| call(&app, "GET", "repos", None).status))
            .collect();
        held.wait_until_full();
        let busy = call(&app, "GET", "repos", None);
        pull(&app);
        held.release();
        assert_eq!(busy.status, 503, "the page's four are taken");
        let feeds = app.handle("GET", "/api/feeds", None, &[]);
        let feed = &serde_json::from_slice::<Value>(&feeds.body).unwrap()["feeds"][FEED];
        assert!(feed["error"].is_null(), "{feed}");
        assert_eq!(feed["present"], json!(true), "{feed}");
        for page in pages {
            assert_eq!(page.join().unwrap(), 200);
        }
    });
}

#[test]
fn a_failed_call_gives_its_place_back() {
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let closed = serve_mock_with(
        |config, _| {
            config.review_url = format!("http://127.0.0.1:{port}");
            config.review_token = Secret::new(TOKEN);
        },
        |_, _, _, _| json_answer(json!([])),
    );
    for _ in 0..CALLS + 2 {
        assert_eq!(call(&closed, "GET", "pushes", None).status, 502);
    }
    let held: Vec<_> = (0..CALLS)
        .map(|_| closed.reviews().try_call(Caller::Page, CALLS))
        .collect();
    assert!(held.iter().all(Option::is_some), "all four places are free");
    assert!(closed.reviews().try_call(Caller::Page, CALLS).is_none());
}

/// The page's own abort on a console call (`AbortSignal.timeout(32000)` in app.js).
const PAGE_ABORT: Duration = Duration::from_secs(32);

#[test]
fn a_call_gives_up_before_the_page_does() {
    assert!(
        CONNECT < TOTAL && TOTAL < PAGE_ABORT,
        "{CONNECT:?} {TOTAL:?}"
    );
}

#[test]
fn only_the_listed_routes_with_plain_ids_and_selectors_are_forwarded() {
    for (method, path) in [
        ("GET", "/api/reviews/pushes/../health"),
        ("GET", "/api/reviews/pushes/abc"),
        ("GET", "/api/reviews/pushes/7/raw/semgrep/x"),
        ("GET", "/api/reviews/pushes/7/raw/Sem%2Fgrep"),
        ("POST", "/api/reviews/pushes"),
        ("DELETE", "/api/reviews/repos"),
        ("POST", "/api/reviews/gate"),
        ("GET", "/api/reviews/health"),
        ("PUT", "/api/reviews/repos"),
        ("GET", "/api/reviews/"),
        ("GET", "/api/reviewspushes"),
    ] {
        assert!(route(method, path).is_none(), "{method} {path}");
    }
    for r in ROUTES {
        let path = format!("/api/reviews/{}", sample(r));
        assert!(
            std::ptr::eq(route(r.method, &path).unwrap(), r),
            "{} {path}",
            r.method
        );
        assert_eq!(r.method != "GET", r.body_limit > 0, "{}", r.pattern);
    }
    let (app, seen) = forge_review(|_, _, _| json_answer(json!([])));
    for query in ["repo=a b", "repo=x%0d%0aHost:evil", "outcome=<x>", "a=1#b"] {
        let reply = call(&app, "GET", &format!("pushes?{query}"), None);
        assert_eq!(reply.status, 400, "{query}");
    }
    assert!(seen.lock().unwrap().is_empty());
}

#[test]
fn a_route_forge_review_does_not_offer_yet_says_so_and_a_missing_item_keeps_its_reason() {
    let (app, _) = forge_review(|_, path, _| match path {
        "/api/pushes/9" => (404, "", r#"{"error":"push not found"}"#.into()),
        _ => (404, "", String::new()),
    });
    let missing = call(&app, "GET", "learnings", None);
    assert_eq!(missing.status, 404);
    let said: Value = serde_json::from_slice(&missing.body).unwrap();
    assert_eq!(said["unavailable"], true, "{said}");
    assert!(said["error"].as_str().unwrap().contains("not"), "{said}");
    let item = call(&app, "GET", "pushes/9", None);
    let said: Value = serde_json::from_slice(&item.body).unwrap();
    assert_eq!(
        (item.status, said["error"].as_str(), said.get("unavailable")),
        (404, Some("push not found"), None)
    );
}

#[test]
fn a_refused_token_stops_every_call_until_restart_and_is_never_shown() {
    let (app, seen) = serve_refusing();
    let first = call(&app, "GET", "pushes", None);
    assert_eq!(first.status, 401);
    let why = app
        .reviews()
        .stopped()
        .expect("the refusal stops the calls");
    assert!(why.contains("HTTP 401") && why.contains("restart"), "{why}");
    assert!(text(&first).contains("HTTP 401"));
    let again = call(
        &app,
        "POST",
        "findings/3/fixed",
        Some(json!({"reason": ""})),
    );
    assert_eq!(again.status, 409);
    assert!(text(&again).contains("HTTP 401"));
    assert_eq!(seen.lock().unwrap().len(), 1, "no call after the refusal");
    assert!(!text(&first).contains("wrong-token") && !text(&again).contains("wrong-token"));
}

/// The console holds a token forge-review does not know.
fn serve_refusing() -> (MockApp, Seen) {
    let seen: Seen = Arc::default();
    let log = seen.clone();
    let app = serve_mock_with(
        |config, base| {
            config.review_url = base;
            config.review_token = Secret::new("wrong-token-example");
        },
        move |method, path, _, body| {
            log.lock()
                .unwrap()
                .push((method.into(), path.into(), body.into()));
            (401, "", r#"{"error":"bearer token required"}"#.into())
        },
    );
    (app, seen)
}

#[test]
fn unset_url_or_token_is_said_without_a_call() {
    let (app, seen) = forge_review(|_, _, _| json_answer(json!([])));
    let unset = serve_mock_with(|_, _| {}, |_, _, _, _| json_answer(json!([])));
    let reply = call(&unset, "GET", "pushes", None);
    assert_eq!(reply.status, 409);
    assert!(text(&reply).contains("review_url"));
    let no_token = serve_mock_with(
        |config, base| config.review_url = base,
        |_, _, _, _| json_answer(json!([])),
    );
    let reply = call(&no_token, "GET", "pushes", None);
    assert_eq!(reply.status, 409);
    assert!(text(&reply).contains("review_token"));
    assert_eq!(call(&app, "GET", "pushes", None).status, 200);
    assert_eq!(seen.lock().unwrap().len(), 1);
}
