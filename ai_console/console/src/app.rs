//! Request routing and the feed store. The store is the only writer of `/data/feeds`.

use std::collections::BTreeMap;
use std::io::Write;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

use serde_json::{Value, json};

use crate::cliproxy;
use crate::clock::{format_rfc3339, parse_rfc3339};
use crate::options::Secret;
use crate::oracle::{Action as OracleAction, Inbox, Outcomes};
use crate::page::{page, theme_asset};
use crate::reviews;
use crate::upstream::Upstream;
use crate::validate::{Kind, validate, validate_fresh};

/// Wall-clock unix seconds, for the times in feeds.
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;
/// Monotonic seconds, for scheduling: a step of the wall clock must not stall or speed up a poll.
pub type Mono = Arc<dyn Fn() -> u64 + Send + Sync>;

pub const MAX_BODY: usize = 4 * 1024 * 1024;
const KEEP_S: i64 = 24 * 3600;
const PAGE_ACTIVE_S: u64 = 120;
const SKEW_SHOWN_S: i64 = 60;
const FEEDS: [&str; 13] = [
    "projects",
    "drift",
    "quota",
    "antigravity",
    "meter",
    "routes",
    "router",
    "cloud",
    "health",
    "harness",
    cliproxy::CREDENTIALS,
    cliproxy::USAGE,
    reviews::FEED,
];
const REFRESH_EVERY_S: u64 = 10;

pub struct Config {
    pub data_dir: PathBuf,
    pub push_sources: Vec<IpAddr>,
    pub router_url: String,
    /// The model proxy's base URL; empty turns the proxy pages off.
    pub cliproxy_url: String,
    pub cliproxy_key: Secret,
    /// forge-review's base URL; empty turns the Reviews pages off.
    pub review_url: String,
    pub review_token: Secret,
    /// Most events kept in each of the routes and router stores.
    pub max_events: usize,
    /// Most events one `/api/feeds` reply carries per event feed, the newest.
    pub page_events: usize,
}

impl Config {
    pub fn new(data_dir: PathBuf, push_sources: Vec<IpAddr>, router_url: String) -> Config {
        Config {
            data_dir,
            push_sources,
            router_url,
            cliproxy_url: String::new(),
            cliproxy_key: Secret::default(),
            review_url: String::new(),
            review_token: Secret::default(),
            max_events: 20_000,
            page_events: 5_000,
        }
    }
}

pub struct Reply {
    pub status: u16,
    pub content_type: &'static str,
    pub body: Vec<u8>,
}

impl Reply {
    pub(crate) fn json(status: u16, v: &Value) -> Reply {
        Reply {
            status,
            content_type: "application/json",
            body: v.to_string().into_bytes(),
        }
    }
    fn text(status: u16, s: &str) -> Reply {
        Reply {
            status,
            content_type: "text/plain; charset=utf-8",
            body: s.as_bytes().to_vec(),
        }
    }
    fn empty(status: u16) -> Reply {
        Reply {
            status,
            content_type: "text/plain",
            body: vec![],
        }
    }
}

fn kind_of(name: &str) -> Option<Kind> {
    Some(match name {
        "quota" => Kind::Quota,
        "antigravity" => Kind::Antigravity,
        "meter" => Kind::Meter,
        "routes" => Kind::Routes,
        "router" => Kind::Router,
        "cloud" => Kind::Cloud,
        "health" => Kind::Health,
        "projects" => Kind::Projects,
        "drift" => Kind::Drift,
        _ => return None,
    })
}

fn is_event_feed(name: &str) -> bool {
    matches!(name, "routes" | "router" | cliproxy::USAGE)
}

fn event_time(e: &Value) -> i64 {
    e["t"].as_str().and_then(parse_rfc3339).unwrap_or(0)
}

/// The oracle inbox and the projects board are one commit: a projects feed is saved, its outcomes
/// recorded and the board replaced under this lock, each acceptance a new generation, and
/// `/api/feeds` reads the board and the inbox record under it, so both come from one generation.
struct Oracle {
    inbox: Result<Inbox, String>,
    generation: u64,
}

#[derive(Default)]
struct Store {
    /// The latest document of each feed that is not an event feed.
    docs: BTreeMap<String, Arc<Value>>,
    /// Events of `routes` and `router` by id, the merge behind each feed.
    events: BTreeMap<String, BTreeMap<String, Arc<Value>>>,
    /// `at` and `source` of the last accepted event document.
    meta: BTreeMap<String, Value>,
    errors: BTreeMap<String, String>,
}

pub struct App {
    cfg: Config,
    clock: Clock,
    mono: Mono,
    store: Mutex<Store>,
    /// Serializes file writes, so the file always holds the newest snapshot.
    io: Mutex<()>,
    oracle: Mutex<Oracle>,
    /// Monotonic second of the last `/api/feeds` read, plus one; 0 means never.
    last_poll: AtomicU64,
    discarded: Vec<String>,
    proxy: Upstream,
    reviews: Upstream,
    /// Monotonic second of each credential's last refresh.
    refreshed: Mutex<BTreeMap<String, u64>>,
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// A stored feed read back at start. The ones the add-on builds itself need only their list.
fn check_loaded(name: &str, doc: &Value) -> Result<(), String> {
    let list = match name {
        "harness" => "agents",
        cliproxy::CREDENTIALS => "credentials",
        cliproxy::USAGE => "events",
        reviews::FEED => "pushes",
        _ => return kind_of(name).map_or(Err("unknown feed".into()), |k| validate(k, doc)),
    };
    if doc[list].is_array() {
        Ok(())
    } else {
        Err(format!("no {list} list"))
    }
}

impl App {
    pub fn new(cfg: Config, clock: Clock) -> App {
        let start = Instant::now();
        App::with_mono(cfg, clock, Arc::new(move || start.elapsed().as_secs()))
    }

    pub fn with_mono(cfg: Config, clock: Clock, mono: Mono) -> App {
        let mut store = Store::default();
        let mut discarded = Vec::new();
        let mut loaded_events: BTreeMap<String, BTreeMap<String, Arc<Value>>> = BTreeMap::new();
        for name in FEEDS {
            let path = cfg.data_dir.join("feeds").join(format!("{name}.json"));
            let text = match std::fs::read_to_string(&path) {
                Ok(t) => t,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => {
                    discarded.push(format!("{name}.json: unreadable: {e}"));
                    continue;
                }
            };
            let loaded = serde_json::from_str::<Value>(&text)
                .map_err(|e| {
                    if text.is_empty() {
                        "empty file".to_string()
                    } else {
                        format!("not JSON: {e}")
                    }
                })
                .and_then(|doc| check_loaded(name, &doc).map(|_| doc));
            match loaded {
                Ok(doc) if is_event_feed(name) => {
                    for e in doc["events"].as_array().into_iter().flatten() {
                        loaded_events.entry(name.to_string()).or_default().insert(
                            e["id"].as_str().unwrap_or_default().to_string(),
                            Arc::new(e.clone()),
                        );
                    }
                    store.meta.insert(
                        name.to_string(),
                        json!({"at": doc["at"], "source": doc["source"]}),
                    );
                }
                Ok(doc) => {
                    store.docs.insert(name.to_string(), Arc::new(doc));
                }
                Err(why) => discarded.push(format!("{name}.json: {why}")),
            }
        }
        for note in &discarded {
            eprintln!("ai-console: discarded stored feed {note}");
        }
        let mut inbox = Inbox::load(&cfg.data_dir.join("oracle")).map_err(|e| {
            eprintln!("ai-console: cannot load oracle inbox: {e}");
            "Cannot load the oracle inbox".to_string()
        });
        // A projects feed saved before its outcomes were recorded (a stop between the two, or an
        // inbox from before outcomes were kept with their items) has them recorded now.
        if let (Ok(book), Some(feed)) = (inbox.as_mut(), store.docs.get("projects"))
            && let Err(e) = book.record(&cfg.data_dir.join("oracle"), &Outcomes::from_feed(feed))
        {
            eprintln!("ai-console: cannot record oracle outcomes: {e}");
        }
        let proxy = Upstream::new(
            "the proxy",
            ("cliproxy_url", cfg.cliproxy_url.clone()),
            ("cliproxy_management_key", cfg.cliproxy_key.clone()),
        );
        let reviews = Upstream::new(
            "forge-review",
            ("review_url", cfg.review_url.clone()),
            ("review_token", cfg.review_token.clone()),
        );
        let app = App {
            cfg,
            clock,
            mono,
            store: Mutex::new(Store::default()),
            io: Mutex::new(()),
            oracle: Mutex::new(Oracle {
                inbox,
                generation: 0,
            }),
            last_poll: AtomicU64::new(0),
            discarded,
            proxy,
            reviews,
            refreshed: Mutex::new(BTreeMap::new()),
        };
        // The same age and size limits as a push applies, so a stored file over the cap comes back capped.
        for (name, map) in loaded_events {
            store.events.insert(name, app.trimmed(map));
        }
        *lock(&app.store) = store;
        app
    }

    /// Stored feed files that could not be read back at start, each with its reason.
    pub fn discarded(&self) -> &[String] {
        &self.discarded
    }

    fn now(&self) -> i64 {
        (self.clock)()
    }

    pub fn router_url(&self) -> &str {
        &self.cfg.router_url
    }

    /// The model proxy (CLIProxyAPI).
    pub fn proxy(&self) -> &Upstream {
        &self.proxy
    }

    /// forge-review, the code review service behind the Reviews pages.
    pub fn reviews(&self) -> &Upstream {
        &self.reviews
    }

    /// One refresh per credential per 10 seconds, so the page cannot hammer a provider's usage endpoint.
    pub fn refresh_allowed(&self, id: &str) -> bool {
        let now = (self.mono)();
        let mut seen = lock(&self.refreshed);
        if seen
            .get(id)
            .is_some_and(|t| now.saturating_sub(*t) < REFRESH_EVERY_S)
        {
            return false;
        }
        seen.insert(id.to_string(), now);
        true
    }

    /// The events kept: nothing older than 24 hours, and at most `max_events`, the newest.
    fn trimmed(&self, mut map: BTreeMap<String, Arc<Value>>) -> BTreeMap<String, Arc<Value>> {
        let cutoff = self.now() - KEEP_S;
        map.retain(|_, e| event_time(e) >= cutoff);
        if map.len() > self.cfg.max_events {
            let mut by_age: Vec<(i64, String)> = map
                .iter()
                .map(|(id, e)| (event_time(e), id.clone()))
                .collect();
            by_age.sort();
            for (_, id) in by_age.into_iter().take(map.len() - self.cfg.max_events) {
                map.remove(&id);
            }
        }
        map
    }

    fn event_bytes(
        map: &BTreeMap<String, Arc<Value>>,
        meta: &Value,
    ) -> serde_json::Result<Vec<u8>> {
        let mut evs: Vec<&Arc<Value>> = map.values().collect();
        evs.sort_by_key(|e| {
            (
                event_time(e),
                e["id"].as_str().unwrap_or_default().to_string(),
            )
        });
        let refs: Vec<&Value> = evs.iter().map(|e| &***e).collect();
        let mut doc = json!({"v": 1, "at": meta["at"], "events": refs});
        if !meta["source"].is_null() {
            doc["source"] = meta["source"].clone();
        }
        serde_json::to_vec(&doc)
    }

    /// Take a validated document. The new state is built aside and written first; it replaces the
    /// stored one only when the write worked or `durable` is false (a pulled feed is shown even when
    /// it cannot be saved, with the failure on the card). Err names why the snapshot was not saved.
    fn accept(&self, name: &str, doc: Value, durable: bool) -> Result<(), String> {
        let _io = lock(&self.io);
        enum Next {
            Events(BTreeMap<String, Arc<Value>>, Value),
            Doc(Arc<Value>),
        }
        let (next, bytes) = if is_event_feed(name) {
            let mut map = lock(&self.store)
                .events
                .get(name)
                .cloned()
                .unwrap_or_default();
            for e in doc["events"].as_array().into_iter().flatten() {
                if let Some(id) = e["id"].as_str() {
                    map.insert(id.to_string(), Arc::new(e.clone()));
                }
            }
            let map = self.trimmed(map);
            let meta = json!({"at": doc["at"], "source": doc.get("source")});
            let bytes = Self::event_bytes(&map, &meta);
            (Next::Events(map, meta), bytes)
        } else {
            let bytes = serde_json::to_vec(&doc);
            (Next::Doc(Arc::new(doc)), bytes)
        };
        let mut oracle = (name == "projects").then(|| lock(&self.oracle));
        // A projects feed needs the inbox it reports on.
        let usable = match oracle.as_deref() {
            Some(Oracle { inbox: Err(e), .. }) => Err(std::io::Error::other(e.clone())),
            _ => Ok(()),
        };
        let written = usable
            .and(bytes.map_err(std::io::Error::other))
            .and_then(|b| {
                write_durably(
                    &self.cfg.data_dir.join("feeds"),
                    &format!("{name}.json"),
                    &b,
                )
            })
            // Its outcomes are recorded once the feed is saved, so a refused feed records none.
            .and_then(|()| match (oracle.as_deref_mut(), &next) {
                (
                    Some(Oracle {
                        inbox: Ok(inbox), ..
                    }),
                    Next::Doc(doc),
                ) => inbox.record(&self.cfg.data_dir.join("oracle"), &Outcomes::from_feed(doc)),
                _ => Ok(()),
            });
        let failure = written.err().map(|e| {
            eprintln!("ai-console: cannot write feed {name}: {e}");
            format!("cannot save {name}: {e}")
        });
        if let (Some(f), true) = (&failure, durable) {
            lock(&self.store).errors.insert(name.to_string(), f.clone());
            return Err(f.clone());
        }
        let mut st = lock(&self.store);
        match next {
            Next::Events(map, meta) => {
                st.events.insert(name.to_string(), map);
                st.meta.insert(name.to_string(), meta);
            }
            Next::Doc(d) => {
                st.docs.insert(name.to_string(), d);
            }
        }
        match &failure {
            Some(f) => st.errors.insert(name.to_string(), f.clone()),
            None => st.errors.remove(name),
        };
        if let Some(oracle) = oracle.as_deref_mut() {
            oracle.generation += 1;
        }
        Ok(())
    }

    pub fn ingest_pulled(&self, name: &str, body: &str) -> Result<(), String> {
        let result = (|| {
            let kind = match kind_of(name) {
                Some(k @ (Kind::Router | Kind::Cloud | Kind::Health)) => k,
                _ => return Err(format!("{name} is not a pulled feed")),
            };
            let mut doc: Value =
                serde_json::from_str(body).map_err(|e| format!("not JSON: {e}"))?;
            validate(kind, &doc)?;
            validate_fresh(kind, &doc, self.now())?;
            if kind != Kind::Router {
                doc["at"] = json!(format_rfc3339(self.now()));
            }
            Ok(doc)
        })();
        match result {
            Ok(doc) => self.accept(name, doc, false),
            Err(e) => {
                self.pull_failed(name, &e);
                Err(e)
            }
        }
    }

    pub fn ingest_harness(&self, doc: Value) {
        self.ingest_own("harness", doc);
    }

    /// A feed the add-on built from what it read: stamped with the time it was read, shown even
    /// when it cannot be saved.
    pub fn ingest_own(&self, name: &str, mut doc: Value) {
        doc["at"] = json!(format_rfc3339(self.now()));
        let _ = self.accept(name, doc, false);
    }

    pub fn pull_failed(&self, name: &str, err: &str) {
        lock(&self.store)
            .errors
            .insert(name.to_string(), err.to_string());
    }

    /// Where the next router pull starts: a minute before the router's own last `at`, within 24 hours.
    /// Event times never enter it, so a wrong event cannot move the pull.
    pub fn router_since(&self) -> i64 {
        let now = self.now();
        let at = lock(&self.store)
            .meta
            .get("router")
            .and_then(|m| m["at"].as_str().and_then(parse_rfc3339));
        at.map_or(now - KEEP_S, |t| (t.min(now) - 60).max(now - KEEP_S))
    }

    /// The option whose being empty keeps this feed's source from being called, or None.
    pub fn unconfigured(&self, feed: &str) -> Option<&'static str> {
        match feed {
            cliproxy::CREDENTIALS | cliproxy::USAGE => self.proxy.unset(),
            reviews::FEED => self.reviews.unset(),
            _ => None,
        }
    }

    pub fn poll_interval_s(&self) -> u64 {
        let last = self.last_poll.load(Ordering::SeqCst);
        if last != 0 && (self.mono)().saturating_sub(last - 1) <= PAGE_ACTIVE_S {
            15
        } else {
            60
        }
    }

    pub fn prune_oracle_inbox(&self) {
        let _io = lock(&self.io);
        if let Ok(inbox) = lock(&self.oracle).inbox.as_mut()
            && let Err(e) = inbox.prune(&self.cfg.data_dir.join("oracle"), self.now())
        {
            eprintln!("ai-console: cannot prune oracle inbox: {e}");
        }
    }

    pub(crate) fn oracle_write(&self, action: OracleAction, body: &[u8]) -> Reply {
        let _io = lock(&self.io);
        let feed = lock(&self.store).docs.get("projects").cloned();
        let feed = feed.as_deref().unwrap_or(&Value::Null);
        let result = serde_json::from_slice::<Value>(body)
            .map_err(|_| "Request body must be JSON".to_string())
            .and_then(|value| action.submission(&value));
        let entry = match result {
            Ok(entry) => entry,
            Err(e) => return Reply::json(400, &json!({"error": e})),
        };
        let mut oracle = lock(&self.oracle);
        let inbox = match oracle.inbox.as_mut() {
            Ok(inbox) => inbox,
            Err(e) => return Reply::json(500, &json!({"error": e})),
        };
        match inbox.replay(&entry) {
            Ok(Some(item)) => return Reply::json(201, item),
            Ok(None) => (),
            Err(e) => return Reply::json(409, &json!({"error": e})),
        }
        if let Err(e) = action.admit(&entry, feed) {
            return Reply::json(400, &json!({"error": e}));
        }
        match inbox.push(
            &self.cfg.data_dir.join("oracle"),
            self.now(),
            Outcomes::from_feed(feed).max_id(),
            entry,
        ) {
            Ok(item) => Reply::json(201, &item),
            Err(e) => {
                eprintln!("ai-console: cannot save oracle inbox: {e}");
                Reply::json(500, &json!({"error": "Cannot save the oracle inbox"}))
            }
        }
    }

    fn inbox_reply(&self, url: &str) -> Reply {
        let after = match url.split_once('?') {
            None => 0,
            Some((_, query)) => match query.strip_prefix("after=").and_then(|id| id.parse().ok()) {
                Some(after) => after,
                None => {
                    return Reply::json(
                        400,
                        &json!({"error": "after must be a non-negative inbox id"}),
                    );
                }
            },
        };
        match lock(&self.oracle).inbox.as_ref() {
            Ok(inbox) => Reply::json(200, &json!({"v": 1, "items": inbox.after(after)})),
            Err(e) => Reply::json(500, &json!({"error": e})),
        }
    }

    fn feeds_reply(&self) -> Reply {
        let (now, cutoff) = (self.now(), self.now() - KEEP_S);
        self.last_poll.store((self.mono)() + 1, Ordering::SeqCst);
        struct Snap {
            doc: Option<Arc<Value>>,
            events: Option<(Vec<Arc<Value>>, usize)>,
            totals: Option<Value>,
            meta: Option<Value>,
            error: Option<String>,
        }
        // The board and the inbox record are read in one generation.
        let oracle = lock(&self.oracle);
        let snaps: Vec<(&str, Snap)> = {
            let st = lock(&self.store);
            FEEDS
                .iter()
                .map(|&name| {
                    let mut totals = None;
                    let events = st.events.get(name).map(|m| {
                        let mut live: Vec<Arc<Value>> = m
                            .values()
                            .filter(|e| event_time(e) >= cutoff)
                            .cloned()
                            .collect();
                        let total = live.len();
                        live.sort_by_key(|e| {
                            (
                                event_time(e),
                                e["id"].as_str().unwrap_or_default().to_string(),
                            )
                        });
                        // Totals cover the whole store, not only the newest events the page gets.
                        if name == cliproxy::USAGE {
                            totals = Some(cliproxy::usage_totals(&live, now));
                        }
                        let skip = total.saturating_sub(self.cfg.page_events);
                        (live.split_off(skip), total)
                    });
                    (
                        name,
                        Snap {
                            doc: st.docs.get(name).cloned(),
                            events,
                            totals,
                            meta: st.meta.get(name).cloned(),
                            error: st.errors.get(name).cloned(),
                        },
                    )
                })
                .collect()
        };
        let mut feeds = serde_json::Map::new();
        // The board the inbox record is read with, from the same generation.
        let board = snaps
            .iter()
            .find(|(name, _)| *name == "projects")
            .and_then(|(_, snap)| snap.doc.clone());
        for (name, s) in snaps {
            let (data, at, total) = match (&s.doc, &s.events) {
                (Some(d), _) => (
                    Some((**d).clone()),
                    d["at"].as_str().and_then(parse_rfc3339),
                    None,
                ),
                (None, Some((evs, total))) => {
                    let m = s.meta.clone().unwrap_or_default();
                    let mut d = json!({"v": 1, "at": m["at"], "events": evs.iter().map(|e| &**e).collect::<Vec<&Value>>()});
                    if !m["source"].is_null() {
                        d["source"] = m["source"].clone();
                    }
                    (
                        Some(d),
                        m["at"].as_str().and_then(parse_rfc3339),
                        Some(*total),
                    )
                }
                (None, None) => (None, None, None),
            };
            let ahead = at.map(|t| t - now).filter(|d| *d > SKEW_SHOWN_S);
            let mut feed = json!({
                "present": data.is_some(),
                "age_s": at.map(|t| (now - t).max(0)),
                "skew_s": ahead,
                "error": s.error,
                "unconfigured": self.unconfigured(name),
                "events_total": total,
                "data": data,
            });
            if let Some(t) = s.totals {
                feed["totals"] = t;
            }
            feeds.insert(name.to_string(), feed);
        }
        // The console's record of its oracle inbox, or why it cannot be read: never an empty one
        // in its place, which would read as every item decided and every failure gone.
        let oracle = match oracle.inbox.as_ref() {
            Ok(inbox) => {
                let ledger = Outcomes::from_feed(board.as_deref().unwrap_or(&Value::Null));
                json!({"generation": oracle.generation, "items": inbox.report(&ledger)})
            }
            Err(e) => json!({"error": e}),
        };
        Reply::json(
            200,
            &json!({"now": format_rfc3339(now), "cliproxy": self.proxy.status(),
                "reviews": self.reviews.status(), "feeds": feeds, "oracle": oracle}),
        )
    }

    /// The answer that needs no body, given the request line, the sender and the declared length:
    /// refusals come before a byte of the body is read. None means the request may go on.
    pub fn precheck(
        &self,
        method: &str,
        url: &str,
        remote: Option<IpAddr>,
        content_length: Option<usize>,
    ) -> Option<Reply> {
        let path = url.split('?').next().unwrap_or("");
        if path == "/api/oracle/inbox" && matches!(method, "GET" | "HEAD") {
            return if self.is_push_source(remote) {
                None
            } else {
                Some(Reply::json(
                    403,
                    &json!({"error": "Address is not in push_sources"}),
                ))
            };
        }
        if let Some(name) = path.strip_prefix("/api/feed/") {
            if method != "POST" {
                return Some(Reply::json(405, &json!({"error": "POST only"})));
            }
            if !matches!(
                name,
                "quota" | "antigravity" | "meter" | "routes" | "projects" | "drift"
            ) {
                return Some(Reply::json(404, &json!({"error": "unknown feed"})));
            }
            let seen = remote.map_or("unknown".to_string(), |a| a.to_string());
            if !self.is_push_source(remote) {
                eprintln!("ai-console: push {name} refused from {seen}");
                return Some(Reply::json(
                    403,
                    &json!({"error": format!("{seen} is not in push_sources")}),
                ));
            }
            return match content_length {
                None => Some(Reply::json(
                    411,
                    &json!({"error": "Content-Length is required"}),
                )),
                Some(n) if n > MAX_BODY => {
                    Some(Reply::json(413, &json!({"error": "body is over 4 MiB"})))
                }
                Some(_) => None,
            };
        }
        match (method, path) {
            ("GET" | "HEAD", "/" | "/healthz" | "/health" | "/api/feeds") => None,
            ("GET" | "HEAD", p) if theme_asset(p).is_some() => None,
            ("GET" | "HEAD", _) => Some(Reply::text(404, "not found")),
            _ => Some(Reply::json(405, &json!({"error": "method not allowed"}))),
        }
    }

    fn is_push_source(&self, remote: Option<IpAddr>) -> bool {
        remote.is_some_and(|a| self.cfg.push_sources.contains(&a))
    }

    fn push(&self, name: &str, remote: Option<IpAddr>, body: &[u8]) -> Reply {
        let kind = kind_of(name).unwrap_or(Kind::Meter);
        let outcome = serde_json::from_slice::<Value>(body)
            .map_err(|e| format!("body is not JSON: {e}"))
            .and_then(|doc| validate(kind, &doc).map(|_| doc))
            .and_then(|doc| validate_fresh(kind, &doc, self.now()).map(|_| doc));
        match outcome {
            Ok(doc) => match self.accept(name, doc, true) {
                Ok(()) => {
                    eprintln!(
                        "ai-console: push {name} accepted from {}",
                        remote.map_or("unknown".into(), |a| a.to_string())
                    );
                    Reply::empty(204)
                }
                Err(e) => Reply::json(500, &json!({"error": e})),
            },
            Err(e) => {
                self.pull_failed(name, &e);
                Reply::json(400, &json!({"error": e}))
            }
        }
    }

    pub fn handle(&self, method: &str, url: &str, remote: Option<IpAddr>, body: &[u8]) -> Reply {
        if let Some(refusal) = self.precheck(method, url, remote, Some(body.len())) {
            return refusal;
        }
        let path = url.split('?').next().unwrap_or("");
        if let Some((content_type, text)) = theme_asset(path) {
            return Reply {
                status: 200,
                content_type,
                body: text.as_bytes().to_vec(),
            };
        }
        match path {
            "/" => Reply {
                status: 200,
                content_type: "text/html; charset=utf-8",
                body: page().into_bytes(),
            },
            "/healthz" => Reply::text(200, "ok"),
            "/health" => Reply::json(
                200,
                // The Console keeps no store schema, so `schema` is null.
                &json!({"ready": true, "version": env!("CARGO_PKG_VERSION"), "schema": null}),
            ),
            "/api/feeds" => self.feeds_reply(),
            "/api/oracle/inbox" => self.inbox_reply(url),
            p => self.push(&p["/api/feed/".len()..], remote, body),
        }
    }
}

pub(crate) fn write_durably(dir: &Path, name: &str, bytes: &[u8]) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!("{name}.tmp"));
    let mut f = std::fs::File::create(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    drop(f);
    std::fs::rename(&tmp, dir.join(name))?;
    // A directory cannot be opened for sync on Windows; the add-on runs on Linux.
    #[cfg(unix)]
    std::fs::File::open(dir)?.sync_all()?;
    Ok(())
}
