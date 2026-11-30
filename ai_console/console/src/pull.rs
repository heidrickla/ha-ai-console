//! The pullers: the router's calls, cloud state and host health, the tracker's Home Assistant
//! entities, the model proxy's credentials and usage queue, and forge-review's summary.

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::app::App;
use crate::cliproxy::{DRAIN_EVERY, drain_usage, pull_credentials};
use crate::harness::harness_from;
use crate::reviews;

const HA_EVERY: Duration = Duration::from_secs(300);
const HA_DEFAULT: &str = "http://supervisor/core/api";

pub fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(8)))
        .max_redirects(0)
        .build()
        .into()
}

fn fetch(agent: &ureq::Agent, url: &str) -> Result<String, String> {
    let mut resp = agent.get(url).call().map_err(|e| e.to_string())?;
    resp.body_mut()
        .with_config()
        .limit(8 * 1024 * 1024)
        .read_to_string()
        .map_err(|e| e.to_string())
}

/// One pull of `/routes`, `/cloud` and `/health`; each failure stays with its feed as an error state.
pub fn pull_router_side(app: &App, agent: &ureq::Agent) {
    let base = app.router_url();
    let routes = format!("{base}/routes?since={}", app.router_since());
    for (name, url) in [
        ("router", routes),
        ("cloud", format!("{base}/cloud")),
        ("health", format!("{base}/health")),
    ] {
        // ingest_pulled records a validation failure itself; a failed fetch is recorded here.
        match fetch(agent, &url) {
            Ok(body) => {
                let _ = app.ingest_pulled(name, &body);
            }
            Err(e) => app.pull_failed(name, &e),
        }
    }
}

/// One read of the tracker's entities: the ids by integration, then their states.
pub fn pull_harness(app: &App, agent: &ureq::Agent, base: &str, token: Option<&str>) {
    let Some(token) = token else {
        app.pull_failed("harness", "no SUPERVISOR_TOKEN: homeassistant_api is off");
        return;
    };
    let auth = format!("Bearer {token}");
    let result = (|| -> Result<Value, String> {
        let template = json!({"template": "{{ integration_entities('agent_harness_performance_tracker') | tojson }}"});
        let mut r = agent
            .post(format!("{base}/template"))
            .header("Authorization", &auth)
            .header("Content-Type", "application/json")
            .send(template.to_string())
            .map_err(|e| e.to_string())?;
        let ids: Vec<String> =
            serde_json::from_str(&r.body_mut().read_to_string().map_err(|e| e.to_string())?)
                .map_err(|e| format!("template answer is not a list: {e}"))?;
        let mut r = agent
            .get(format!("{base}/states"))
            .header("Authorization", &auth)
            .call()
            .map_err(|e| e.to_string())?;
        let body = r
            .body_mut()
            .with_config()
            .limit(32 * 1024 * 1024)
            .read_to_string()
            .map_err(|e| e.to_string())?;
        let states: Vec<Value> =
            serde_json::from_str(&body).map_err(|e| format!("states is not a list: {e}"))?;
        Ok(harness_from(&ids, &states))
    })();
    match result {
        Ok(doc) => app.ingest_harness(doc),
        Err(e) => app.pull_failed("harness", &e),
    }
}

/// Where s6-overlay keeps the container's environment; a CMD started under s6 does not inherit it.
pub const S6_ENV: &str = "/run/s6/container_environment";

/// The Supervisor token: the process environment first, else s6's copy of the container environment.
pub fn supervisor_token(s6_env: &str) -> Option<String> {
    let clean = |t: String| Some(t.trim().to_owned()).filter(|t| !t.is_empty());
    std::env::var("SUPERVISOR_TOKEN")
        .ok()
        .and_then(clean)
        .or_else(|| {
            std::fs::read_to_string(std::path::Path::new(s6_env).join("SUPERVISOR_TOKEN"))
                .ok()
                .and_then(clean)
        })
}

/// One source's schedule on its own thread, so a hung upstream delays only its own feeds.
/// `every` answers None while the source is off; it is asked again a second later.
fn every(
    app: &Arc<App>,
    every: impl Fn(&App) -> Option<Duration> + Send + 'static,
    mut job: impl FnMut(&App, &ureq::Agent) + Send + 'static,
) -> std::thread::JoinHandle<()> {
    let app = app.clone();
    std::thread::spawn(move || {
        let agent = agent();
        let mut last: Option<Instant> = None;
        loop {
            if let Some(gap) = every(&app)
                && last.is_none_or(|t| t.elapsed() >= gap)
            {
                job(&app, &agent);
                last = Some(Instant::now());
            }
            std::thread::sleep(Duration::from_secs(1));
        }
    })
}

/// The pull schedule, on the monotonic clock: one thread per source.
pub fn run(app: Arc<App>) {
    let poll = |on: fn(&App) -> bool| {
        move |a: &App| on(a).then(|| Duration::from_secs(a.poll_interval_s()))
    };
    let base = std::env::var("AI_CONSOLE_HA_URL").unwrap_or_else(|_| HA_DEFAULT.into());
    let threads = [
        every(&app, poll(|a| !a.router_url().is_empty()), pull_router_side),
        // The credentials follow the router's cadence; the queue is drained before the proxy drops it.
        every(
            &app,
            poll(|a| !a.proxy().url().is_empty()),
            pull_credentials,
        ),
        every(
            &app,
            |a| (!a.proxy().url().is_empty()).then_some(DRAIN_EVERY),
            drain_usage,
        ),
        every(&app, poll(|a| !a.reviews().url().is_empty()), |a, _| {
            reviews::pull(a)
        }),
        every(
            &app,
            |_| Some(HA_EVERY),
            move |a, agent| {
                a.prune_oracle_inbox();
                pull_harness(a, agent, &base, supervisor_token(S6_ENV).as_deref());
            },
        ),
    ];
    for t in threads {
        let _ = t.join();
    }
}
