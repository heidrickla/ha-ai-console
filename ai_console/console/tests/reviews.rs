//! forge-review read into the reviews feed, against a stand-in on 127.0.0.1.
mod common;

use ai_console::options::Secret;
use ai_console::reviews::pull;
use common::*;
use serde_json::{Value, json};

const TOKEN: &str = "console-token-example-fedcba9876543210";

/// forge-review's answers from the fixture, each given only to the console token.
fn answers(paths: &[&str]) -> Routes {
    let all = fixture_json("forge-review.json");
    paths
        .iter()
        .map(|p| (p.to_string(), (401, all[*p].to_string())))
        .collect()
}

fn review_rig(tag: &str, base: &str, token: &str) -> Rig {
    rig_with(tag, |c| {
        c.review_url = base.to_string();
        c.review_token = Secret::new(token);
    })
}

fn feeds(r: &Rig) -> Value {
    json(&get(r, "/api/feeds"))
}

fn stored(r: &Rig) -> String {
    std::fs::read_dir(r.dir.join("feeds"))
        .map(|d| {
            d.flatten()
                .map(|e| std::fs::read_to_string(e.path()).unwrap_or_default())
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn the_feed_from_the_live_answers_counts_candidates_and_never_holds_the_token() {
    let up = upstream(
        answers(&["/api/repos", "/api/pushes", "/api/learnings"]),
        TOKEN,
    );
    let r = review_rig("reviews-ok", &up.base, TOKEN);
    pull(&r.app);
    let seen = up.seen.lock().unwrap().clone();
    // The repos with each one's newest push, the recent pushes, learnings and advisories; no
    // repo's newest push is blocked, so no push detail is read.
    assert_eq!(seen.len(), 4, "{seen:?}");
    assert!(seen.iter().all(|l| l.ends_with("auth=true")), "{seen:?}");

    let f = feeds(&r);
    assert_eq!(
        f["reviews"],
        json!({"configured": true, "key_set": true, "stopped": null})
    );
    let feed = &f["feeds"]["reviews"];
    assert!(feed["error"].is_null(), "{feed}");
    let data = &feed["data"];
    // Every live newest push passed; artifactsmmo's holds one minor.
    assert_eq!(
        data["totals"],
        json!({"blocking": 0, "blocking_repos": 0, "minor": 1, "minor_repos": 1, "incomplete": 0})
    );
    assert_eq!(data["learnings"], json!({"candidates": 1, "active": 2}));
    assert_eq!(
        data["repos"],
        json!([
            "artifactsmmo",
            "forge-queue",
            "forge-review",
            "ha-ai-console",
            "ha-management"
        ])
    );
    assert!(
        data["advisories"].is_null(),
        "the live service serves no advisories yet"
    );
    assert_eq!(data["pushes"].as_array().unwrap().len(), 9);
    assert!(
        data["pushes"][0].get("base").is_none(),
        "only the listed fields are kept"
    );

    // The page check draws from this; the fixture is what the pull produces.
    let mut golden = data.clone();
    golden.as_object_mut().unwrap().remove("at");
    assert_eq!(golden, fixture_json("reviews-feed.json"));

    let page = text(&get(&r, "/api/feeds"));
    assert!(!page.contains(TOKEN), "the token reached the page");
    assert!(!stored(&r).contains(TOKEN), "the token reached /data");
}

#[test]
fn the_advisory_tile_counts_open_and_fix_requested_findings() {
    let mut routes = answers(&["/api/repos", "/api/pushes"]);
    let advisories = json!([
        {"state": "open", "severity": "minor"},
        {"state": "fix-requested", "severity": "major"},
        {"state": "open", "severity": "critical"},
        {"state": "fixed", "severity": "major"},
        {"state": "historical", "severity": "critical"},
    ]);
    routes.insert("/api/advisories".into(), (401, advisories.to_string()));
    let up = upstream(routes, TOKEN);
    let r = review_rig("reviews-advisories", &up.base, TOKEN);
    pull(&r.app);
    assert_eq!(
        feeds(&r)["feeds"]["reviews"]["data"]["advisories"],
        json!({"open": 3, "major": 2})
    );
}

#[test]
fn only_covered_repositories_that_have_not_opted_out_contribute_to_active_totals() {
    let all = fixture_json("forge-review.json");
    let mut repos = all["/api/repos"].as_array().unwrap().clone();
    let mut recent = all["/api/pushes"].as_array().unwrap().clone();
    let mut retired = recent.iter().find(|p| p["id"] == 3).unwrap().clone();
    retired["repo"] = json!("retired");
    retired["counts"]["minor"] = json!(15);
    let mut opted_out = retired.clone();
    opted_out["id"] = json!(100);
    opted_out["repo"] = json!("opted-out");
    opted_out["outcome"] = json!("incomplete");
    repos.extend([
        json!({"name": "retired", "covered": false, "opt_out": false, "newest_push": newest_of(&retired)}),
        json!({"name": "opted-out", "covered": true, "opt_out": true, "newest_push": newest_of(&opted_out)}),
    ]);
    recent.retain(|p| p["id"] != 3);
    recent.extend([retired, opted_out]);
    let up = upstream(
        [
            ("/api/repos".into(), (401, json!(repos).to_string())),
            ("/api/pushes".into(), (401, json!(recent).to_string())),
            (
                "/api/pushes/3".into(),
                (401, all["/api/pushes/3"].to_string()),
            ),
        ]
        .into_iter()
        .collect(),
        TOKEN,
    );
    let r = review_rig("reviews-active-coverage", &up.base, TOKEN);
    pull(&r.app);
    let f = feeds(&r);
    let feed = &f["feeds"]["reviews"];
    assert!(feed["error"].is_null(), "{feed}");
    let data = &feed["data"];
    assert_eq!(
        data["totals"],
        json!({
            "blocking": 0, "blocking_repos": 0, "minor": 1, "minor_repos": 1, "incomplete": 0,
        })
    );
    for repo in ["retired", "opted-out"] {
        assert!(data["repos"].as_array().unwrap().contains(&json!(repo)));
        assert!(
            data["pushes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["repo"] == repo)
        );
    }
    assert!(
        !up.seen
            .lock()
            .unwrap()
            .iter()
            .any(|l| l.starts_with("GET /api/pushes/3 "))
    );
}

#[test]
fn the_blocking_tile_counts_the_gate_s_blocking_findings_not_context_ones() {
    let all = fixture_json("forge-review.json");
    let mut summary = all["/api/pushes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == 3)
        .unwrap()
        .clone();
    let mut detail = all["/api/pushes/3"].clone();
    // A major elsewhere in the changed file: shown as context, counted by the list, never blocking.
    let mut context = detail["findings"][0].clone();
    context["id"] = json!(90);
    context["line"] = json!(12);
    context["scope"] = json!("context");
    detail["findings"].as_array_mut().unwrap().push(context);
    summary["counts"]["major"] = json!(2);
    let routes = [
        (
            "/api/repos".to_string(),
            (
                401,
                json!([covered_repo("forge-review", newest_of(&summary))]).to_string(),
            ),
        ),
        (
            "/api/pushes".to_string(),
            (401, json!([summary]).to_string()),
        ),
        ("/api/pushes/3".to_string(), (401, detail.to_string())),
    ]
    .into_iter()
    .collect();
    let up = upstream(routes, TOKEN);
    let r = review_rig("reviews-context", &up.base, TOKEN);
    pull(&r.app);
    let seen = up.seen.lock().unwrap().clone();
    assert!(
        seen.iter().any(|l| l.starts_with("GET /api/pushes/3 ")),
        "{seen:?}"
    );
    let feed = &feeds(&r)["feeds"]["reviews"];
    assert!(feed["error"].is_null(), "{feed}");
    assert_eq!(feed["data"]["totals"]["blocking"], json!(1), "{feed}");
    assert_eq!(feed["data"]["totals"]["blocking_repos"], json!(1));
}

/// A push as forge-review's repos list carries it (`RepoPush`).
fn newest_of(push: &Value) -> Value {
    json!({
        "id": push["id"], "outcome": push["outcome"], "git_ref": push["git_ref"],
        "head": push["head"], "created_at": push["created_at"], "counts": push["counts"],
    })
}

fn covered_repo(name: &str, newest_push: Value) -> Value {
    json!({"name": name, "covered": true, "opt_out": false, "newest_push": newest_push})
}

#[test]
fn a_repos_row_without_its_newest_push_counts_or_coverage_fails_the_pull_by_name() {
    let all = fixture_json("forge-review.json");
    let passed = all["/api/pushes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == 9)
        .unwrap()
        .clone();
    let mut uncounted = newest_of(&passed);
    uncounted.as_object_mut().unwrap().remove("counts");
    let mut no_minor = newest_of(&passed);
    no_minor["counts"].as_object_mut().unwrap().remove("minor");
    for (row, field) in [
        (json!({"name": "before-bc0aa9b"}), "newest_push"),
        (
            json!({"name": "before-65d02ca", "newest_push": uncounted}),
            "counts",
        ),
        (
            json!({"name": "half-counted", "newest_push": no_minor}),
            "counts.minor",
        ),
        (
            json!({"name": "no-outcome", "newest_push": {"id": 9, "counts": passed["counts"]}}),
            "outcome",
        ),
        (
            json!({"name": "no-coverage", "opt_out": false, "newest_push": null}),
            "covered",
        ),
        (
            json!({"name": "bad-opt-out", "covered": true, "opt_out": "false", "newest_push": null}),
            "opt_out",
        ),
    ] {
        let name = row["name"].as_str().unwrap().to_string();
        let routes = [
            ("/api/repos".to_string(), (401, json!([row]).to_string())),
            ("/api/pushes".to_string(), (401, json!([]).to_string())),
        ]
        .into_iter()
        .collect();
        let up = upstream(routes, TOKEN);
        let r = review_rig(&format!("reviews-row-{name}"), &up.base, TOKEN);
        pull(&r.app);
        let feed = &feeds(&r)["feeds"]["reviews"];
        let error = feed["error"].as_str().unwrap_or_default();
        assert!(
            error.contains(&name) && error.contains(field),
            "{name}: {feed}"
        );
        assert_eq!(
            feed["present"],
            json!(false),
            "no all-clear is stored: {feed}"
        );
    }
    // No pushes yet is a known state, not a fault.
    let routes = [
        (
            "/api/repos".to_string(),
            (401, json!([covered_repo("quiet", Value::Null)]).to_string()),
        ),
        ("/api/pushes".to_string(), (401, json!([]).to_string())),
    ]
    .into_iter()
    .collect();
    let up = upstream(routes, TOKEN);
    let r = review_rig("reviews-row-quiet", &up.base, TOKEN);
    pull(&r.app);
    assert!(feeds(&r)["feeds"]["reviews"]["error"].is_null());
}

#[test]
fn a_blocked_repo_counts_with_no_per_repo_push_calls() {
    let all = fixture_json("forge-review.json");
    let pushes = all["/api/pushes"].as_array().unwrap();
    let blocked = pushes.iter().find(|p| p["id"] == 3).unwrap();
    let passed = pushes.iter().find(|p| p["id"] == 9).unwrap();
    // The recent window holds only another repo's push; the blocked repo's newest is older.
    let routes = [
        (
            "/api/repos",
            json!([
                covered_repo("forge-review", newest_of(blocked)),
                covered_repo("ha-management", newest_of(passed)),
                covered_repo("quiet", Value::Null),
            ]),
        ),
        ("/api/pushes", json!([passed])),
        ("/api/pushes/3", all["/api/pushes/3"].clone()),
    ]
    .into_iter()
    .map(|(path, body)| (path.to_string(), (401, body.to_string())))
    .collect();
    let up = upstream(routes, TOKEN);
    let r = review_rig("reviews-window", &up.base, TOKEN);
    pull(&r.app);
    let seen = up.seen.lock().unwrap().clone();
    assert!(!seen.iter().any(|l| l.contains("pushes?repo=")), "{seen:?}");
    assert_eq!(
        seen.len(),
        5,
        "repos, one detail, recent, learnings, advisories: {seen:?}"
    );
    let data = &feeds(&r)["feeds"]["reviews"]["data"];
    assert_eq!(data["totals"]["blocking"], json!(1), "{data}");
    assert_eq!(data["totals"]["blocking_repos"], json!(1));
    assert_eq!(
        data["repos"],
        json!(["forge-review", "ha-management", "quiet"])
    );
}

#[test]
fn a_repo_with_minors_outside_any_recent_window_still_counts() {
    let counts = json!({"critical": 0, "major": 0, "minor": 3, "info": 0, "dropped": 1});
    let routes = [
        (
            "/api/repos",
            json!([covered_repo(
                "quiet",
                json!({
                    "id": 2, "outcome": "passed", "git_ref": "refs/heads/main", "head": "abc",
                    "created_at": "2026-11-01T00:00:00Z", "counts": counts,
                })
            )]),
        ),
        ("/api/pushes", json!([])),
    ]
    .into_iter()
    .map(|(path, body)| (path.to_string(), (401, body.to_string())))
    .collect();
    let up = upstream(routes, TOKEN);
    let r = review_rig("reviews-minor", &up.base, TOKEN);
    pull(&r.app);
    let seen = up.seen.lock().unwrap().clone();
    assert!(
        seen.iter()
            .any(|l| l.starts_with("GET /api/pushes?limit=20 ")),
        "only the page's list is read: {seen:?}"
    );
    let data = &feeds(&r)["feeds"]["reviews"]["data"];
    assert_eq!(data["totals"]["minor"], json!(3), "{data}");
    assert_eq!(data["totals"]["minor_repos"], json!(1));
}

#[test]
fn routes_forge_review_does_not_offer_yet_leave_their_part_unavailable() {
    let up = upstream(answers(&["/api/repos", "/api/pushes"]), TOKEN);
    let r = review_rig("reviews-partial", &up.base, TOKEN);
    pull(&r.app);
    let feed = &feeds(&r)["feeds"]["reviews"];
    assert!(feed["error"].is_null(), "{feed}");
    assert!(feed["data"]["learnings"].is_null());
    assert!(feed["data"]["advisories"].is_null());
    assert_eq!(feed["data"]["pushes"].as_array().unwrap().len(), 9);
}

#[test]
fn a_refused_token_stops_the_pulls_until_restart_and_is_never_shown() {
    let up = upstream(answers(&["/api/repos", "/api/pushes"]), TOKEN);
    let r = review_rig("reviews-refused", &up.base, "another-token-example-0000");
    pull(&r.app);
    let f = feeds(&r);
    let why = f["reviews"]["stopped"]
        .as_str()
        .expect("stopped")
        .to_string();
    assert!(why.contains("HTTP 401") && why.contains("restart"), "{why}");
    assert_eq!(f["feeds"]["reviews"]["error"], json!(why));
    pull(&r.app);
    assert_eq!(
        up.seen.lock().unwrap().len(),
        1,
        "no call after the refusal"
    );
    assert!(!text(&get(&r, "/api/feeds")).contains("another-token-example"));
}

#[test]
fn a_failed_read_keeps_the_last_reading_with_the_error() {
    let mut routes = answers(&["/api/repos", "/api/pushes"]);
    let up = upstream(routes.clone(), TOKEN);
    let r = review_rig("reviews-failed", &up.base, TOKEN);
    pull(&r.app);
    routes.insert(
        "/api/pushes".into(),
        (500, r#"{"error":"store error"}"#.into()),
    );
    let broken = upstream(routes, TOKEN);
    let again = build(r.dir.clone(), |c| {
        c.review_url = broken.base.clone();
        c.review_token = Secret::new(TOKEN);
    });
    pull(&again.app);
    let feed = &feeds(&again)["feeds"]["reviews"];
    assert_eq!(
        feed["present"],
        json!(true),
        "the stored reading survives a restart"
    );
    assert!(feed["error"].as_str().unwrap().contains("500"), "{feed}");
    assert!(again.app.reviews().stopped().is_none());
}

#[test]
fn unset_url_or_token_reads_nothing_and_says_so() {
    let r = rig("reviews-off");
    let f = feeds(&r);
    assert_eq!(
        f["reviews"],
        json!({"configured": false, "key_set": false, "stopped": null})
    );
    let up = upstream(answers(&["/api/repos", "/api/pushes"]), TOKEN);
    let r = review_rig("reviews-notoken", &up.base, "");
    pull(&r.app);
    assert!(up.seen.lock().unwrap().is_empty());
    let feed = feeds(&r)["feeds"]["reviews"].clone();
    assert_eq!(feed["error"], json!(null), "not set is no failure: {feed}");
    assert_eq!(feed["unconfigured"], json!("review_token"), "{feed}");
}

/// The blast-radius answers: the live service's for push 52 and an unknown push, and the
/// pending and failed shapes forge-review's API gives (fixtures/forge-review-blast.json).
fn blast_answers() -> (Value, Routes) {
    let all = fixture_json("forge-review-blast.json");
    let routes = all
        .as_object()
        .unwrap()
        .iter()
        .filter(|(path, _)| path.starts_with("/api/"))
        .map(|(path, body)| {
            let status = match path.as_str() {
                "/api/pushes/9999999/blast" => 404,
                "/api/pushes/8/blast/prompt" => 202,
                _ => 401,
            };
            let body = body
                .as_str()
                .map_or_else(|| body.to_string(), str::to_string);
            (path.clone(), (status, body))
        })
        .collect();
    (all, routes)
}

struct Answer {
    status: u16,
    content_type: String,
    body: String,
}

/// The console's real listener for the rig, as the page reaches it.
fn listen(r: &Rig) -> std::net::SocketAddr {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    ai_console::server::spawn(
        r.app.clone(),
        listener,
        ai_console::server::ServerConfig::default(),
    );
    addr
}

/// One call to the listener with no body, as the page's fetch makes it.
fn page_call(addr: std::net::SocketAddr, method: &str, path: &str) -> Answer {
    use std::io::{Read, Write};
    let mut s = std::net::TcpStream::connect(addr).unwrap();
    s.set_read_timeout(Some(std::time::Duration::from_secs(25)))
        .unwrap();
    write!(
        s,
        "{method} {path} HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    let mut all = Vec::new();
    let _ = s.read_to_end(&mut all);
    let all = String::from_utf8(all).unwrap();
    let (head, body) = all.split_once("\r\n\r\n").expect("an answer");
    let status = head.split(' ').nth(1).unwrap().parse().unwrap();
    let content_type = head
        .lines()
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case("content-type")
                .then(|| v.trim().to_string())
        })
        .unwrap_or_default();
    Answer {
        status,
        content_type,
        body: body.to_string(),
    }
}

fn page_get(addr: std::net::SocketAddr, path: &str) -> Answer {
    page_call(addr, "GET", path)
}

fn page_json(a: &Answer) -> Value {
    serde_json::from_str(&a.body)
        .unwrap_or_else(|e| panic!("not JSON ({e}): HTTP {} {}", a.status, a.body))
}

#[test]
fn a_ready_blast_pack_and_its_prompt_reach_the_page_whole_and_read_only() {
    let (all, routes) = blast_answers();
    let up = upstream(routes, TOKEN);
    let r = review_rig("blast-ready", &up.base, TOKEN);
    let page = listen(&r);
    let pack = page_get(page, "/api/reviews/pushes/52/blast");
    assert_eq!(pack.status, 200, "{}", pack.body);
    let live = &all["/api/pushes/52/blast"];
    assert_eq!(
        page_json(&pack),
        *live,
        "the live pack is passed on as it came"
    );
    assert_eq!(live["state"], "ready");
    assert_eq!(live["pack"]["symbols"].as_array().unwrap().len(), 185);
    assert_eq!(live["pack"]["entries"].as_array().unwrap().len(), 47);

    let prompt = page_get(page, "/api/reviews/pushes/52/blast/prompt");
    assert_eq!(prompt.status, 200, "{}", prompt.body);
    assert_eq!(prompt.content_type, "text/markdown; charset=utf-8");
    assert_eq!(
        prompt.body,
        all["/api/pushes/52/blast/prompt"].as_str().unwrap()
    );

    let seen = up.seen.lock().unwrap().clone();
    assert_eq!(
        seen,
        [
            "GET /api/pushes/52/blast HTTP/1.1 auth=true",
            "GET /api/pushes/52/blast/prompt HTTP/1.1 auth=true",
        ],
        "each read reaches forge-review once with the console token"
    );
    assert!(!pack.body.contains(TOKEN) && !prompt.body.contains(TOKEN));
    // Read only: no write method reaches either route.
    for method in ["POST", "PATCH", "DELETE"] {
        for path in [
            "/api/reviews/pushes/52/blast",
            "/api/reviews/pushes/52/blast/prompt",
        ] {
            let reply = page_call(page, method, path);
            assert_ne!(reply.status, 200, "{method} {path}: {}", reply.body);
        }
    }
    assert_eq!(up.seen.lock().unwrap().len(), 2, "no write was forwarded");
}

#[test]
fn a_pending_blast_pack_says_so_with_any_retried_failure() {
    let (all, routes) = blast_answers();
    let up = upstream(routes, TOKEN);
    let r = review_rig("blast-pending", &up.base, TOKEN);
    let page = listen(&r);
    let fresh = page_get(page, "/api/reviews/pushes/8/blast");
    assert_eq!(fresh.status, 200, "{}", fresh.body);
    assert_eq!(page_json(&fresh), json!({"push": 8, "state": "pending"}));
    let retried = page_get(page, "/api/reviews/pushes/7/blast");
    assert_eq!(page_json(&retried), all["/api/pushes/7/blast"]);
    assert_eq!(page_json(&retried)["attempts"], 1);
    // The prompt of a pack not built is forge-review's 202 with its pending line.
    let prompt = page_get(page, "/api/reviews/pushes/8/blast/prompt");
    assert_eq!(
        (prompt.status, prompt.content_type.as_str()),
        (202, "text/markdown; charset=utf-8")
    );
    assert!(
        prompt.body.contains("pending: not built yet"),
        "{}",
        prompt.body
    );
}

#[test]
fn a_failed_blast_pack_keeps_its_reason_and_attempts() {
    let (_, routes) = blast_answers();
    let up = upstream(routes, TOKEN);
    let r = review_rig("blast-failed", &up.base, TOKEN);
    let page = listen(&r);
    let failed = page_get(page, "/api/reviews/pushes/6/blast");
    assert_eq!(failed.status, 200, "{}", failed.body);
    let said = page_json(&failed);
    assert_eq!(
        (
            said["state"].as_str(),
            said["error"].as_str(),
            said["attempts"].as_i64()
        ),
        (Some("failed"), Some("took longer than 120 s"), Some(3))
    );
    let prompt = page_get(page, "/api/reviews/pushes/6/blast/prompt");
    assert_eq!(prompt.status, 200);
    assert!(
        prompt
            .body
            .contains("failed to build: took longer than 120 s")
    );
}

#[test]
fn an_unknown_push_s_blast_pack_is_forge_review_s_own_404() {
    let (_, routes) = blast_answers();
    let up = upstream(routes, TOKEN);
    let r = review_rig("blast-unknown", &up.base, TOKEN);
    let page = listen(&r);
    let missing = page_get(page, "/api/reviews/pushes/9999999/blast");
    assert_eq!(missing.status, 404, "{}", missing.body);
    let said = page_json(&missing);
    assert_eq!(said["error"], "push not found", "{said}");
    assert!(
        said.get("unavailable").is_none(),
        "a missing push is not a missing route"
    );
    // Only a plain numeric id is forwarded.
    for path in [
        "/api/reviews/pushes/x/blast",
        "/api/reviews/pushes/6/blast/raw",
    ] {
        assert_ne!(page_get(page, path).status, 200, "{path}");
    }
    assert_eq!(
        up.seen.lock().unwrap().clone(),
        ["GET /api/pushes/9999999/blast HTTP/1.1 auth=true"]
    );
}
