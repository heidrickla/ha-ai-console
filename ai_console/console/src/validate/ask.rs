//! A service's ask: a template name and its params, checked here and again by the oracle CLI,
//! which holds the templates and builds the command. Only these fields reach the inbox.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value, json};

use super::{R, bad, capable, need};

const MAX_PACKAGES: usize = 40;

/// A host name: a lowercase label of letters, digits, `.`, `_` and `-`, as the ask's key spells it.
/// The oracle CLI decides which hosts its templates reach and refuses any other.
static HOST: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9._-]{0,62}$").unwrap());
static KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9:._-]{1,120}$").unwrap());
/// A held driver package: hyphen-separated words of a-z and 0-9, or a dotted version, so it ends
/// in a letter or digit (a trailing `-` or `+` is an apt action, and `.` only appears in a
/// version such as `nvidia-firmware-580-server-580.196.07`).
static PACKAGE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(lib|xserver-xorg-video-)?nvidia(-([a-z0-9]+|[0-9]+(\.[0-9]+)+))*$").unwrap()
});
static VERSION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9A-Za-z.+:~-]{1,64}$").unwrap());

/// A template's params: each name with whether it is required.
struct Template {
    name: &'static str,
    params: &'static [(&'static str, bool)],
}

const TEMPLATES: [Template; 2] = [
    Template {
        name: "gpu-driver-upgrade",
        params: &[
            ("host", true),
            ("packages", true),
            ("installed", true),
            ("candidate", true),
            ("loaded", false),
        ],
    },
    Template {
        name: "gpu-driver-reload",
        params: &[("host", true), ("loaded", true), ("installed", true)],
    },
];

/// Refuses a field the object does not take.
fn only(v: &Map<String, Value>, path: &str, fields: &[&str]) -> R {
    match v.keys().find(|key| !fields.contains(&key.as_str())) {
        Some(key) => Err(bad(path, key, "not taken here")),
        None => Ok(()),
    }
}

fn matching(v: &Value, path: &str, key: &str, pattern: &Regex, why: &str) -> R {
    match v.as_str() {
        Some(s) if pattern.is_match(s) => Ok(()),
        _ => Err(bad(path, key, why)),
    }
}

/// The ask as the inbox keeps it, without its op, kind and service.
pub(crate) fn submission(v: &Value) -> Result<Value, String> {
    let body = v
        .as_object()
        .ok_or_else(|| "field ``: expected an object".to_string())?;
    only(body, "", &["op", "key", "template", "params"])?;
    matching(
        need(v, "", "key")?,
        "",
        "key",
        &KEY,
        "expected 1 to 120 of a-z 0-9 : . _ -",
    )?;
    let template = need(v, "", "template")?
        .as_str()
        .and_then(|name| TEMPLATES.iter().find(|t| t.name == name))
        .ok_or_else(|| {
            let names: Vec<_> = TEMPLATES.iter().map(|t| t.name).collect();
            bad("", "template", &format!("expected {}", names.join(" | ")))
        })?;
    let params = need(v, "", "params")?
        .as_object()
        .ok_or_else(|| bad("", "params", "expected an object"))?;
    let names: Vec<&str> = template.params.iter().map(|(name, _)| *name).collect();
    only(params, "params", &names)?;
    let mut kept = Map::new();
    for (name, required) in template.params {
        let value = match params.get(*name).filter(|v| !v.is_null()) {
            Some(value) => value,
            None if *required => return Err(bad("params", name, "missing")),
            None => continue,
        };
        match *name {
            "host" => matching(value, "params", name, &HOST, "expected a host name")?,
            "packages" => packages(value)?,
            _ => matching(
                value,
                "params",
                name,
                &VERSION,
                "expected a package version",
            )?,
        }
        kept.insert((*name).to_string(), value.clone());
    }
    Ok(json!({"key": v["key"], "template": template.name, "params": kept}))
}

fn packages(value: &Value) -> R {
    let list = value
        .as_array()
        .filter(|list| (1..=MAX_PACKAGES).contains(&list.len()))
        .ok_or_else(|| {
            bad(
                "params",
                "packages",
                &format!("expected 1 to {MAX_PACKAGES} package names"),
            )
        })?;
    for (i, package) in list.iter().enumerate() {
        matching(
            package,
            "params",
            &format!("packages[{i}]"),
            &PACKAGE,
            "expected an nvidia package name",
        )?;
    }
    Ok(())
}

/// A console newer than its CLI never queues an ask the CLI cannot read.
pub(crate) fn admitted(feed: &Value) -> R {
    if capable(feed, "ask") {
        Ok(())
    } else {
        Err(bad("", "template", "The oracle CLI does not take asks yet"))
    }
}
