//! The add-on's options, checked at start: a value that is wrong refuses the start with its name.

use std::net::IpAddr;

use serde_json::Value;

/// A credential from the options. Debug shows only whether it is set, so printing the options
/// never prints it.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Secret(String);

impl Secret {
    pub fn new(value: &str) -> Secret {
        Secret(value.trim().to_string())
    }
    pub fn expose(&self) -> &str {
        &self.0
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(if self.0.is_empty() {
            "Secret(empty)"
        } else {
            "Secret(set)"
        })
    }
}

#[derive(Debug)]
pub struct Options {
    /// Empty accepts no push.
    pub push_sources: Vec<IpAddr>,
    /// Empty means no router is pulled.
    pub router_url: String,
    /// The model proxy's base URL; empty turns the proxy pages off.
    pub cliproxy_url: String,
    pub cliproxy_management_key: Secret,
    /// forge-review's base URL; empty turns the Reviews pages off.
    pub review_url: String,
    /// The console's own forge-review bearer token.
    pub review_token: Secret,
    /// The Home Assistant user id of the owner, the only user who may change procedures; empty
    /// allows no one.
    pub owner_user_id: String,
    /// Home Assistant user ids that may send procedure test acts and nothing else; empty by default.
    pub check_user_ids: Vec<String>,
}

fn address(entry: &str, origin: &str) -> Result<IpAddr, String> {
    entry
        .trim()
        .parse()
        .map_err(|_| format!("{origin} entry {entry:?} is not an IP address"))
}

/// An optional base URL: empty when absent, else http(s) with a host and no trailing slash.
fn base_url(opts: &Value, name: &str) -> Result<String, String> {
    let refuse = || format!("{name} must be an http:// or https:// URL");
    match opts.get(name) {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(u)) if u.trim().is_empty() => Ok(String::new()),
        Some(Value::String(u)) => {
            let rest = u
                .strip_prefix("http://")
                .or_else(|| u.strip_prefix("https://"))
                .ok_or_else(refuse)?;
            if rest.is_empty() || rest.starts_with('/') || u.chars().any(char::is_whitespace) {
                return Err(refuse());
            }
            Ok(u.trim_end_matches('/').to_string())
        }
        Some(_) => Err(refuse()),
    }
}

/// An optional credential. It goes into an Authorization header, so a control character in it
/// refuses the start.
fn secret(opts: &Value, name: &str) -> Result<Secret, String> {
    match opts.get(name) {
        None | Some(Value::Null) => Ok(Secret::default()),
        Some(Value::String(k)) if k.trim().chars().any(char::is_control) => {
            Err(format!("{name} holds a control character"))
        }
        Some(Value::String(k)) => Ok(Secret::new(k)),
        Some(_) => Err(format!("{name} must be a string")),
    }
}

/// An optional Home Assistant user id: one word, with no control character.
fn user_id(opts: &Value, name: &str) -> Result<String, String> {
    match opts.get(name) {
        None | Some(Value::Null) => Ok(String::new()),
        Some(v) => one_id(v).ok_or_else(|| format!("{name} must be one Home Assistant user id")),
    }
}

/// An optional list of Home Assistant user ids, each one non-empty word.
fn user_ids(opts: &Value, name: &str) -> Result<Vec<String>, String> {
    let refuse = || format!("{name} must be a list of Home Assistant user ids");
    match opts.get(name) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(ids)) => ids
            .iter()
            .map(|id| one_id(id).filter(|id| !id.is_empty()).ok_or_else(refuse))
            .collect(),
        Some(_) => Err(refuse()),
    }
}

/// A string holding one word, trimmed; None for any other value.
fn one_id(v: &Value) -> Option<String> {
    let id = v.as_str()?.trim();
    (!id.chars().any(|c| c.is_control() || c.is_whitespace())).then(|| id.to_string())
}

/// `text` is options.json when it exists; `extra` is the local-run list from the environment.
pub fn parse(text: Option<&str>, extra: &str) -> Result<Options, String> {
    let opts: Value = match text {
        None => Value::Object(Default::default()),
        Some(t) => serde_json::from_str(t).map_err(|e| format!("options.json is not JSON: {e}"))?,
    };
    if !opts.is_object() {
        return Err("options.json must be a JSON object".into());
    }
    let mut push_sources = match opts.get("push_sources") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|v| {
                v.as_str()
                    .ok_or_else(|| format!("push_sources entry {v} is not a string"))
                    .and_then(|s| address(s, "push_sources"))
            })
            .collect::<Result<_, _>>()?,
        Some(_) => return Err("push_sources must be a list of IP addresses".into()),
    };
    for entry in extra.split(',').filter(|e| !e.trim().is_empty()) {
        push_sources.push(address(entry, "AI_CONSOLE_EXTRA_PUSH_SOURCES")?);
    }
    Ok(Options {
        push_sources,
        router_url: base_url(&opts, "router_url")?,
        cliproxy_url: base_url(&opts, "cliproxy_url")?,
        cliproxy_management_key: secret(&opts, "cliproxy_management_key")?,
        review_url: base_url(&opts, "review_url")?,
        review_token: secret(&opts, "review_token")?,
        owner_user_id: user_id(&opts, "owner_user_id")?,
        check_user_ids: user_ids(&opts, "check_user_ids")?,
    })
}
