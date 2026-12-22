//! The first-run card: on a new install a Home Assistant administrator allows the addresses that
//! tried to send data, becomes the owner and makes service tokens, without editing an option. The
//! add-on's options stay the one place these are kept: each change is written there through the
//! Supervisor and used at once.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, Read};
use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{Map, Value, json};

use crate::app::{App, Reply, lock, write_durably};
use crate::clock::format_rfc3339;
use crate::options::Secret;
use crate::pull;

pub(crate) const BODY_LIMIT: usize = 4 * 1024;
const FILE: &str = "setup.json";
/// Any host on the network can be refused, so only this many addresses are kept, the latest.
const REFUSED_MAX: usize = 20;
/// Home Assistant's ingress proxy. Allowing it would let every signed-in user send feeds.
pub(crate) const INGRESS_GATEWAY: Ipv4Addr = Ipv4Addr::new(172, 30, 32, 2);
/// The first Supervisor that says which groups the signed-in user is in, and drops a client's claim.
const GROUPS_SINCE: (u32, u32) = (2026, 11);

const NOT_OPEN: &str =
    "Setup is finished. Change these settings on the app's Configuration tab in Home Assistant.";
const ADMIN_REQUIRED: &str = "Only a Home Assistant administrator can set up AI Console.";
const GROUPS_UNKNOWN: &str = "Home Assistant did not say whether you are an administrator. Update the Supervisor to 2026.11 or later, or use the app's Configuration tab.";
const NO_SUPERVISOR: &str = "The Supervisor cannot be reached, so nothing was changed. Try again, or use the app's Configuration tab.";
const SUPERVISOR_REFUSED: &str =
    "The Supervisor refused the change, so nothing was changed. Check the app's Configuration tab.";

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Action {
    Read,
    Allow,
    Owner,
    Token,
    Finish,
}

impl Action {
    pub(crate) fn route(method: &str, path: &str) -> Option<Self> {
        match (method, path) {
            ("GET", "/api/setup") => Some(Self::Read),
            ("POST", "/api/setup/allow") => Some(Self::Allow),
            ("POST", "/api/setup/owner") => Some(Self::Owner),
            ("POST", "/api/setup/token") => Some(Self::Token),
            ("POST", "/api/setup/finish") => Some(Self::Finish),
            _ => None,
        }
    }

    pub(crate) fn body_limit(self) -> usize {
        if self == Self::Read { 0 } else { BODY_LIMIT }
    }
}

/// Whether the signed-in user is a Home Assistant administrator, as the Supervisor says it.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Admin {
    Yes,
    No,
    /// Through ingress, with no word on the user's groups.
    Unknown,
}

/// The Supervisor's API, which lets an add-on read and write its own options.
#[derive(Clone, Default)]
pub struct Supervisor {
    pub url: String,
    pub token: Secret,
}

impl Supervisor {
    fn call(&self, path: &str, body: Option<&Value>) -> Result<Value, &'static str> {
        let url = format!("{}{path}", self.url);
        let auth = format!("Bearer {}", self.token.expose());
        let agent = pull::agent();
        let sent = match body {
            None => agent.get(url).header("Authorization", auth).call(),
            Some(body) => agent
                .post(url)
                .header("Authorization", auth)
                .header("Content-Type", "application/json")
                .send(body.to_string()),
        };
        // The Supervisor's own words can quote an option's value, so only the status is logged.
        let text = sent
            .and_then(|mut r| r.body_mut().read_to_string())
            .map_err(|e| {
                eprintln!("ai-console: Supervisor {path}: {e}");
                match e {
                    ureq::Error::StatusCode(400..=499) => SUPERVISOR_REFUSED,
                    _ => NO_SUPERVISOR,
                }
            })?;
        serde_json::from_str::<Value>(&text)
            .map(|mut v| v["data"].take())
            .map_err(|_| NO_SUPERVISOR)
    }

    /// Rewrite the add-on's options from what the Supervisor holds, where a `!secret` reference
    /// is still a reference; `/data/options.json` has the secret in its place.
    fn change_options(&self, edit: impl FnOnce(&mut Map<String, Value>)) -> Result<(), String> {
        let info = self.call("/info", None)?;
        if !since(info["supervisor"].as_str().unwrap_or_default()) {
            return Err(GROUPS_UNKNOWN.into());
        }
        let mut addon = self.call("/addons/self/info", None)?;
        let Value::Object(mut options) = addon["options"].take() else {
            return Err(NO_SUPERVISOR.into());
        };
        edit(&mut options);
        self.call("/addons/self/options", Some(&json!({"options": options})))?;
        Ok(())
    }
}

/// Whether this Supervisor version is `GROUPS_SINCE` or later.
fn since(version: &str) -> bool {
    let mut parts = version.split('.').map(|p| p.parse::<u32>().ok());
    matches!((parts.next().flatten(), parts.next().flatten()), (Some(y), Some(m)) if (y, m) >= GROUPS_SINCE)
}

fn append(options: &mut Map<String, Value>, name: &str, entry: String) {
    match options.get_mut(name) {
        Some(Value::Array(list)) => list.push(json!(entry)),
        _ => {
            options.insert(name.into(), json!([entry]));
        }
    }
}

struct Refused {
    wanted: BTreeSet<String>,
    count: u64,
    at: i64,
}

pub(crate) struct Setup {
    open: AtomicBool,
    dir: PathBuf,
    refused: Mutex<BTreeMap<IpAddr, Refused>>,
    /// One change at a time: each reads the options, edits them and writes them back.
    changing: Mutex<()>,
}

/// Whether setup is open: on a new install, whose data folder holds nothing but its options, until
/// it is finished. A folder with anything else in it is from an install that predates the card.
fn load(dir: &Path) -> io::Result<bool> {
    match std::fs::read_to_string(dir.join(FILE)) {
        Ok(text) => {
            return Ok(serde_json::from_str::<Value>(&text)?["open"] == true);
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(e) => return Err(e),
    }
    match std::fs::read_dir(dir) {
        Ok(entries) => {
            for entry in entries {
                if entry?.file_name() != "options.json" {
                    return Ok(false);
                }
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(e) => return Err(e),
    }
    save(dir, true)?;
    Ok(true)
}

fn save(dir: &Path, open: bool) -> io::Result<()> {
    write_durably(dir, FILE, json!({"open": open}).to_string().as_bytes())
}

impl Setup {
    /// Called before anything else is written to `dir`.
    pub(crate) fn new(dir: &Path) -> Setup {
        let open = load(dir).unwrap_or_else(|e| {
            eprintln!("ai-console: cannot read {FILE}, so the setup card is off: {e}");
            false
        });
        Setup {
            open: AtomicBool::new(open),
            dir: dir.to_path_buf(),
            refused: Mutex::new(BTreeMap::new()),
            changing: Mutex::new(()),
        }
    }

    pub(crate) fn is_open(&self) -> bool {
        self.open.load(Ordering::SeqCst)
    }

    /// Remember an address that `push_sources` kept out, for the card to offer.
    pub(crate) fn refused(&self, address: IpAddr, wanted: &str, now: i64) {
        if !self.is_open() || address == INGRESS_GATEWAY {
            return;
        }
        let mut refused = lock(&self.refused);
        let seen = refused.entry(address).or_insert(Refused {
            wanted: BTreeSet::new(),
            count: 0,
            at: now,
        });
        seen.wanted.insert(wanted.to_string());
        seen.count += 1;
        seen.at = now;
        if refused.len() > REFUSED_MAX
            && let Some(oldest) = refused
                .iter()
                .filter(|(a, _)| **a != address)
                .min_by_key(|(_, r)| r.at)
                .map(|(a, _)| *a)
        {
            refused.remove(&oldest);
        }
    }
}

fn random_token() -> io::Result<String> {
    let mut random = [0u8; 32];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut random)?;
    Ok(random.iter().map(|b| format!("{b:02x}")).collect())
}

/// The refusal of a write before its body is read, or None.
pub(crate) fn refusal(app: &App, admin: Admin) -> Option<Reply> {
    let refuse = |status, why| Some(Reply::json(status, &json!({"error": why})));
    match admin {
        _ if !app.setup.is_open() => refuse(409, NOT_OPEN),
        Admin::Yes => None,
        Admin::No => refuse(403, ADMIN_REQUIRED),
        Admin::Unknown => refuse(403, GROUPS_UNKNOWN),
    }
}

pub(crate) fn handle(app: &App, action: Action, admin: Admin, user: &str, body: &[u8]) -> Reply {
    if action == Action::Read {
        return Reply::json(
            200,
            &match admin {
                _ if !app.setup.is_open() => json!({"open": false}),
                Admin::Yes => view(app, user),
                Admin::No => json!({"open": false}),
                Admin::Unknown => json!({"open": true, "blocked": GROUPS_UNKNOWN}),
            },
        );
    }
    let _changing = lock(&app.setup.changing);
    if let Some(refusal) = refusal(app, admin) {
        return refusal;
    }
    let result = match serde_json::from_slice::<Value>(body) {
        Err(_) => Err((400, "Request body must be JSON".to_string())),
        Ok(value) => change(app, action, user, &value),
    };
    match result {
        Ok(token) => {
            let mut answer = if action == Action::Finish {
                json!({"open": false})
            } else {
                view(app, user)
            };
            if let Some(token) = token {
                answer["token"] = json!(token);
            }
            Reply::json(200, &answer)
        }
        Err((status, why)) => Reply::json(status, &json!({"error": why})),
    }
}

/// Make one change; a new service token is returned to be shown this once.
fn change(
    app: &App,
    action: Action,
    user: &str,
    value: &Value,
) -> Result<Option<String>, (u16, String)> {
    let supervisor = |edit: &dyn Fn(&mut Map<String, Value>)| {
        app.supervisor()
            .change_options(edit)
            .map_err(|why| (502, why))
    };
    match action {
        Action::Read => unreachable!("answered before"),
        Action::Allow => {
            let address: IpAddr = value["address"]
                .as_str()
                .and_then(|a| a.parse().ok())
                .filter(|a| lock(&app.setup.refused).contains_key(a))
                .ok_or((400, "That address is not in the refused list".to_string()))?;
            supervisor(&|o| append(o, "push_sources", address.to_string()))?;
            app.access_mut().push_sources.push(address);
            lock(&app.setup.refused).remove(&address);
            Ok(None)
        }
        Action::Owner => {
            if user.is_empty() {
                return Err((400, "Home Assistant did not say who you are".into()));
            }
            if !app.access().owner_user_id.is_empty() {
                return Err((409, "The console already has an owner".into()));
            }
            supervisor(&|o| {
                o.insert("owner_user_id".into(), json!(user));
            })?;
            app.access_mut().owner_user_id = user.to_string();
            Ok(None)
        }
        Action::Token => {
            let name = value["name"].as_str().unwrap_or_default().trim();
            let token = random_token().map_err(|e| {
                eprintln!("ai-console: cannot make a service token: {e}");
                (500, "Cannot make a token".to_string())
            })?;
            let mut tokens = app.access().service_tokens.clone();
            tokens.add(name, &token).map_err(|why| (400, why))?;
            supervisor(&|o| append(o, "service_tokens", format!("{name}={token}")))?;
            app.access_mut().service_tokens = tokens;
            Ok(Some(token))
        }
        Action::Finish => {
            save(&app.setup.dir, false).map_err(|e| {
                eprintln!("ai-console: cannot save {FILE}: {e}");
                (500, "Cannot save that setup is finished".to_string())
            })?;
            app.setup.open.store(false, Ordering::SeqCst);
            lock(&app.setup.refused).clear();
            Ok(None)
        }
    }
}

fn view(app: &App, user: &str) -> Value {
    let access = app.access();
    let owner = match access.owner_user_id.as_str() {
        "" => "none",
        id if id == user => "you",
        _ => "other",
    };
    let mut refused: Vec<(i64, Value)> = lock(&app.setup.refused)
        .iter()
        .map(|(address, r)| {
            let row = json!({"address": address, "wanted": r.wanted, "count": r.count,
                "at": format_rfc3339(r.at)});
            (r.at, row)
        })
        .collect();
    refused.sort_by_key(|(at, _)| -at);
    json!({"open": true, "owner": owner, "allowed": access.push_sources,
        "services": access.service_tokens.names(),
        "refused": refused.into_iter().map(|(_, row)| row).collect::<Vec<_>>()})
}

#[cfg(test)]
mod tests {
    use super::since;

    #[test]
    fn only_a_supervisor_that_forwards_groups_is_trusted_with_them() {
        for v in ["2026.11.0", "2026.12.4", "2027.01.0", "2026.12.dev1201"] {
            assert!(since(v), "{v}");
        }
        for v in ["2026.10.3", "2025.12.1", "", "dev", "99999"] {
            assert!(!since(v), "{v}");
        }
    }
}
