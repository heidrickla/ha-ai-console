//! forge-review, the estate's code review service, behind the Reviews pages: a pull that keeps the
//! `reviews` feed (recent pushes, open findings, learning candidates, advisories) and a forwarder
//! for the listed routes, sent with the console's own token. The token never reaches the page,
//! a log line or /data.

use std::collections::BTreeSet;
use std::sync::LazyLock;
use std::time::Duration;

use hyper::Request;
use serde_json::{Value, json};

use crate::app::{App, Reply};
use crate::upstream::Caller;

/// The feed the pull keeps.
pub const FEED: &str = "reviews";
const SMALL: usize = 16 * 1024;
/// A custom semgrep rule is YAML text.
const RULE: usize = 64 * 1024;
/// A tool's raw output for a push can be long.
const READ_LIMIT: u64 = 4 * 1024 * 1024;
/// The newest pushes the feed keeps for the page's list.
const SHOWN: usize = 20;
const COUNTS: [&str; 5] = ["critical", "major", "minor", "info", "dropped"];

/// One forwarded route: `/api/reviews/<pattern>` here is `api/<pattern>` on forge-review.
/// `{n}` is a numeric id and `{name}` a tool name; nothing else is forwarded. Every method but
/// GET writes, and a write has a body limit.
pub(crate) struct Route {
    pub method: &'static str,
    pub pattern: &'static str,
    pub body_limit: usize,
}

macro_rules! routes {
    ($( $method:literal $pattern:literal $limit:expr; )*) => {
        pub(crate) static ROUTES: &[Route] = &[$(Route {
            method: $method, pattern: $pattern, body_limit: $limit,
        },)*];
    };
}

routes! {
    "GET" "pushes" 0;
    "GET" "pushes/{n}" 0;
    "GET" "pushes/{n}/raw/{name}" 0;
    "GET" "pushes/{n}/blast" 0;
    "GET" "pushes/{n}/blast/prompt" 0;
    "POST" "findings/{n}/dismiss" SMALL;
    "POST" "findings/{n}/fixed" SMALL;
    "POST" "findings/{n}/restore" SMALL;
    "POST" "waivers" SMALL;
    "GET" "repos" 0;
    "PATCH" "repos" SMALL;
    "GET" "learnings" 0;
    "POST" "learnings" SMALL;
    "GET" "learnings/{n}" 0;
    "PATCH" "learnings/{n}" SMALL;
    "POST" "learnings/{n}/approve" SMALL;
    "POST" "learnings/{n}/reject" SMALL;
    "POST" "learnings/{n}/retire" SMALL;
    "GET" "paths" 0;
    "POST" "paths" SMALL;
    "PATCH" "paths/{n}" SMALL;
    "DELETE" "paths/{n}" SMALL;
    "GET" "advisories" 0;
    "POST" "watch/run" SMALL;
    "GET" "scanners" 0;
    "PATCH" "scanners/{name}" SMALL;
    "GET" "scanners/rules" 0;
    "POST" "scanners/rules" RULE;
    "PATCH" "scanners/rules/{n}" RULE;
    "DELETE" "scanners/rules/{n}" SMALL;
}

pub(crate) fn route(method: &str, path: &str) -> Option<&'static Route> {
    let rest = path.strip_prefix("/api/reviews/")?;
    ROUTES
        .iter()
        .find(|r| r.method == method && matches(r.pattern, rest))
}

fn matches(pattern: &str, path: &str) -> bool {
    let (mut want, mut have) = (pattern.split('/'), path.split('/'));
    loop {
        match (want.next(), have.next()) {
            (None, None) => return true,
            (Some("{n}"), Some(s)) if (1..=18).contains(&s.len()) => {
                if !s.bytes().all(|b| b.is_ascii_digit()) {
                    return false;
                }
            }
            (Some("{name}"), Some(s)) if (1..=64).contains(&s.len()) => {
                if !s
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                {
                    return false;
                }
            }
            (Some(w), Some(s)) if w == s => {}
            _ => return false,
        }
    }
}

fn error(status: u16, message: impl AsRef<str>) -> Reply {
    Reply::json(status, &json!({"error": message.as_ref()}))
}

/// The page's calls to forge-review that may be in flight at once; the pull has one more of its
/// own.
pub(crate) const CALLS: usize = 4;
pub(crate) const CONNECT: Duration = Duration::from_secs(3);
/// A call gives up before the page does, so no write lands after the page said it failed.
pub(crate) const TOTAL: Duration = Duration::from_secs(20);

static AGENT: LazyLock<ureq::Agent> = LazyLock::new(|| {
    ureq::Agent::config_builder()
        .timeout_connect(Some(CONNECT))
        .timeout_global(Some(TOTAL))
        .http_status_as_error(false)
        .max_redirects(0)
        .build()
        .into()
});

/// Why a call did not get an answer the caller can use, with the status the page is given.
struct Failure(u16, String);

/// Why the calls stopped, as logged and shown.
pub(crate) fn refusal(status: u16) -> String {
    format!(
        "forge-review refused the console token (HTTP {status}); review reads are stopped until the add-on restarts"
    )
}

/// One call to forge-review with the console token: its status and body. A 401 (the token is not
/// known) stops every later call until the add-on restarts; a 403 (the token may not do this) is
/// forge-review's own answer. With every place in the budget taken, it answers 503 at once.
fn send(
    app: &App,
    caller: Caller,
    method: &str,
    path: &str,
    body: &str,
) -> Result<(u16, String), Failure> {
    let up = app.reviews();
    if let Some(why) = up.blocked() {
        return Err(Failure(409, why));
    }
    let max = match caller {
        Caller::Page => CALLS,
        Caller::Pull => 1,
    };
    let Some(_slot) = up.try_call(caller, max) else {
        return Err(Failure(
            503,
            format!("forge-review is busy with {CALLS} calls from the console; try again shortly"),
        ));
    };
    let request = Request::builder()
        .method(method)
        .uri(format!("{}{path}", up.url()))
        .header("Authorization", format!("Bearer {}", up.key().expose()))
        .header("Content-Type", "application/json")
        .body(body)
        .map_err(|_| Failure(400, "Invalid forge-review request".into()))?;
    let mut reply = AGENT
        .run(request)
        .map_err(|_| Failure(502, "forge-review did not answer".into()))?;
    let status = reply.status().as_u16();
    if status == 401 {
        let why = refusal(status);
        eprintln!("ai-console: {why}");
        up.stop(&why);
        return Err(Failure(status, why));
    }
    let text = reply
        .body_mut()
        .with_config()
        .limit(READ_LIMIT)
        .read_to_string()
        .map_err(|_| {
            Failure(
                502,
                "The forge-review reply could not be read or was over 4 MiB".into(),
            )
        })?;
    Ok((status, text))
}

/// The Reviews pages' call: the route's path and its selectors, forwarded as they came.
pub(crate) fn handle(app: &App, route: &Route, target: &str, body: &[u8]) -> Reply {
    let rest = target.strip_prefix("/api/reviews/").unwrap_or_default();
    let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
    if !query
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"-_.=&".contains(&b))
    {
        return error(400, "A selector holds a character that is not forwarded");
    }
    let forwarded = if query.is_empty() {
        format!("/api/{path}")
    } else {
        format!("/api/{path}?{query}")
    };
    let body = if route.method == "DELETE" {
        ""
    } else {
        std::str::from_utf8(body).unwrap_or_default()
    };
    let (status, text) = match send(app, Caller::Page, route.method, &forwarded, body) {
        Ok(answer) => answer,
        Err(Failure(status, why)) => return error(status, why),
    };
    let value = serde_json::from_str::<Value>(&text).ok();
    let said = value.as_ref().and_then(|v| v["error"].as_str());
    match status {
        // axum answers a route it does not have with an empty 404; a missing item names itself.
        404 if said.is_none() => Reply::json(
            404,
            &json!({"error": "forge-review does not offer this yet", "unavailable": true}),
        ),
        200..=299 if route.pattern.ends_with("/raw/{name}") => Reply {
            status,
            content_type: "text/plain; charset=utf-8",
            body: text.into_bytes(),
        },
        // The pack as reviewers load it; a pack not built yet is 202 with its pending line.
        200..=299 if route.pattern.ends_with("/blast/prompt") => Reply {
            status,
            content_type: "text/markdown; charset=utf-8",
            body: text.into_bytes(),
        },
        _ => match value {
            Some(v) => Reply::json(status, &v),
            None if (200..300).contains(&status) => {
                error(502, "forge-review returned invalid JSON")
            }
            None => error(status, format!("forge-review answered HTTP {status}")),
        },
    }
}

/// A list route's rows; None when forge-review does not offer the route yet.
fn list(app: &App, path: &str) -> Result<Option<Vec<Value>>, Failure> {
    let (status, text) = send(app, Caller::Pull, "GET", path, "")?;
    match status {
        404 => Ok(None),
        200..=299 => serde_json::from_str(&text)
            .map(Some)
            .map_err(|e| Failure(502, format!("forge-review {path} is not a list: {e}"))),
        _ => Err(Failure(
            502,
            format!("forge-review answered {path} with HTTP {status}"),
        )),
    }
}

/// A repo's newest push as forge-review's repos list carries it, with the open minor findings
/// the tile counts. Its counts are read whole: each of the five must be a number.
struct NewestPush {
    id: i64,
    outcome: String,
    minor: i64,
}

/// One row of `api/repos`. Keep its name for the history filter regardless of coverage.
struct RepoRow {
    name: String,
    active_push: Option<NewestPush>,
}

impl RepoRow {
    fn read(row: &Value) -> Result<RepoRow, String> {
        let name = row["name"]
            .as_str()
            .ok_or("a forge-review repos row has no name")?
            .to_string();
        let lacks = |field: &str| format!("forge-review's repos row for {name} lacks {field}");
        // A missing field indicates an incomplete reply, while null means no push has run.
        let newest_push = match row.get("newest_push").ok_or_else(|| lacks("newest_push"))? {
            Value::Null => None,
            push => {
                let counts = push
                    .get("counts")
                    .ok_or_else(|| lacks("newest_push.counts"))?;
                let n = |key: &str| {
                    counts[key]
                        .as_i64()
                        .ok_or_else(|| lacks(&format!("newest_push.counts.{key}")))
                };
                for key in COUNTS {
                    n(key)?;
                }
                Some(NewestPush {
                    id: push["id"].as_i64().ok_or_else(|| lacks("newest_push.id"))?,
                    outcome: push["outcome"]
                        .as_str()
                        .ok_or_else(|| lacks("newest_push.outcome"))?
                        .to_string(),
                    minor: n("minor")?,
                })
            }
        };
        let covered = row["covered"].as_bool().ok_or_else(|| lacks("covered"))?;
        let opt_out = row["opt_out"].as_bool().ok_or_else(|| lacks("opt_out"))?;
        let active_push = newest_push.filter(|_| covered && !opt_out);
        Ok(RepoRow { name, active_push })
    }
}

/// One read of forge-review into the `reviews` feed. The tiles use the newest push for each
/// covered repo that has not opted out. For blocked pushes, read the gate's blocking list
/// because the push counts also include context findings. On failure, retain the last reading
/// and publish the error.
pub fn pull(app: &App) {
    // A token not set is the feed's unconfigured state, which /api/feeds serves; nothing failed.
    if app.reviews().unset().is_some() {
        return;
    }
    let read = || -> Result<Value, Failure> {
        let repos = list(app, "/api/repos")?
            .ok_or_else(|| Failure(502, "forge-review does not serve /api/repos".into()))?
            .iter()
            .map(RepoRow::read)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|why| Failure(502, why))?;
        let mut blocking = Vec::new();
        for newest in repos.iter().filter_map(|r| r.active_push.as_ref()) {
            if newest.outcome == "blocked" {
                blocking.push(blocking_in(app, newest.id)?);
            }
        }
        let recent = list(app, &format!("/api/pushes?limit={SHOWN}"))?
            .ok_or_else(|| Failure(502, "forge-review does not serve /api/pushes".into()))?;
        let learnings = list(app, "/api/learnings")?;
        let advisories = list(app, "/api/advisories")?;
        Ok(feed_from(
            &repos,
            &blocking,
            &recent,
            learnings.as_deref(),
            advisories.as_deref(),
        ))
    };
    match read() {
        Ok(doc) => app.ingest_own(FEED, doc),
        Err(Failure(_, why)) => app.pull_failed(FEED, &why),
    }
}

/// How many findings block push `id`, from its detail.
fn blocking_in(app: &App, id: i64) -> Result<usize, Failure> {
    let path = format!("/api/pushes/{id}");
    let (status, text) = send(app, Caller::Pull, "GET", &path, "")?;
    if !(200..300).contains(&status) {
        return Err(Failure(
            502,
            format!("forge-review answered {path} with HTTP {status}"),
        ));
    }
    serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|d| d["blocking"].as_array().map(Vec::len))
        .ok_or_else(|| Failure(502, format!("forge-review {path} has no blocking list")))
}

fn clip(v: &Value, max: usize) -> Value {
    v.as_str().map_or(Value::Null, |s| {
        json!(s.chars().take(max).collect::<String>())
    })
}

/// Build active totals alongside the historical repo names and recent pushes. Include learning
/// and advisory counts when forge-review offers them.
fn feed_from(
    repos: &[RepoRow],
    blocking: &[usize],
    recent: &[Value],
    learnings: Option<&[Value]>,
    advisories: Option<&[Value]>,
) -> Value {
    let (mut minor, mut minor_repos, mut incomplete) = (0, 0, 0);
    for newest in repos.iter().filter_map(|r| r.active_push.as_ref()) {
        incomplete += i64::from(newest.outcome == "incomplete");
        minor += newest.minor;
        minor_repos += i64::from(newest.minor > 0);
    }
    let names: BTreeSet<String> = repos
        .iter()
        .map(|r| r.name.chars().take(200).collect())
        .collect();
    let mut newest_first: Vec<&Value> = recent.iter().collect();
    newest_first.sort_by_key(|p| std::cmp::Reverse(p["id"].as_i64().unwrap_or(0)));
    let shown: Vec<Value> = newest_first
        .iter()
        .take(SHOWN)
        .map(|p| {
            let counts: serde_json::Map<String, Value> = COUNTS
                .iter()
                .map(|k| (k.to_string(), p["counts"][k].clone()))
                .collect();
            json!({
                "id": p["id"], "repo": clip(&p["repo"], 200), "head": clip(&p["head"], 40),
                "source": clip(&p["source"], 20), "outcome": clip(&p["outcome"], 20),
                "reason": clip(&p["reason"], 300), "triage": clip(&p["triage"], 20),
                "subject": clip(&p["subject"], 200), "created_at": clip(&p["created_at"], 40),
                "counts": counts,
            })
        })
        .collect();
    let states = |rows: &[Value], state: &str| rows.iter().filter(|r| r["state"] == state).count();
    json!({
        "v": 1,
        "totals": {
            "blocking": blocking.iter().sum::<usize>(), "blocking_repos": blocking.len(),
            "minor": minor, "minor_repos": minor_repos, "incomplete": incomplete,
        },
        "repos": names,
        "pushes": shown,
        "learnings": learnings.map(|rows| json!({
            "candidates": states(rows, "candidate"), "active": states(rows, "active"),
        })),
        "advisories": advisories.map(|rows| {
            let open: Vec<&Value> = rows
                .iter()
                .filter(|a| matches!(a["state"].as_str(), Some("open" | "fix-requested")))
                .collect();
            json!({
                "open": open.len(),
                "major": open.iter().filter(|a| matches!(a["severity"].as_str(), Some("major" | "critical"))).count(),
            })
        }),
    })
}

/// A path that matches the route, for tests.
#[cfg(test)]
pub(crate) fn sample(r: &Route) -> String {
    r.pattern.replace("{n}", "7").replace("{name}", "semgrep")
}

#[cfg(test)]
#[path = "reviews_tests.rs"]
mod tests;
