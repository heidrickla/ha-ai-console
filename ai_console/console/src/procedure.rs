//! The procedure canvas's store: the acts the owner sends from the page, which the workstation's
//! watcher pulls, and the layouts the page saves. Feeds go through the feed store like any other.

use std::collections::HashSet;
use std::io::{self, Write};
use std::path::Path;

use serde_json::{Value, json};

use crate::app::write_durably;
use crate::clock::format_rfc3339;

pub(crate) const BODY_LIMIT: usize = 64 * 1024;
const ACTS: &str = "inbox.jsonl";
const LAYOUTS: &str = "layouts.json";
const GRID: f64 = 20.0;

#[derive(Clone, Copy)]
pub(crate) enum Action {
    Act,
    Layout,
}

impl Action {
    pub(crate) fn route(method: &str, path: &str) -> Option<Self> {
        match (method, path) {
            ("POST", "/api/procedure/act") => Some(Self::Act),
            ("POST", "/api/procedure/layout") => Some(Self::Layout),
            _ => None,
        }
    }
}

/// The value of a query parameter, or Ok(None) when absent; Err when it is not a non-negative number.
pub(crate) fn number_param(url: &str, name: &str) -> Result<Option<u64>, String> {
    let Some((_, query)) = url.split_once('?') else {
        return Ok(None);
    };
    match query
        .split('&')
        .find_map(|p| p.strip_prefix(name)?.strip_prefix('='))
    {
        None => Ok(None),
        Some(n) => n
            .parse()
            .map(Some)
            .map_err(|_| format!("{name} must be a non-negative number")),
    }
}

pub(crate) fn text_param<'a>(url: &'a str, name: &str) -> Option<&'a str> {
    url.split_once('?')?
        .1
        .split('&')
        .find_map(|p| p.strip_prefix(name)?.strip_prefix('='))
}

/// What a run reply carries: the run without the events the page already holds.
pub(crate) fn run_view(run: &Value, after: u64) -> Value {
    let events: Vec<&Value> = run["events"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| e["seq"].as_u64().unwrap_or(0) > after)
        .collect();
    let last = run["events"]
        .as_array()
        .and_then(|e| e.last())
        .and_then(|e| e["seq"].as_u64())
        .unwrap_or(0);
    json!({"id": run["id"], "procedure": run["procedure"], "mode": run["mode"], "status": run["status"],
        "current": run["current"], "updated_at": run["updated_at"], "last_seq": last, "events": events})
}

pub(crate) struct Book {
    acts: Vec<Value>,
    last: u64,
    layouts: Value,
}

fn read(dir: &Path, name: &str) -> io::Result<Option<String>> {
    match std::fs::read_to_string(dir.join(name)) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn invalid(why: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, why)
}

impl Book {
    pub(crate) fn load(dir: &Path) -> io::Result<Self> {
        let mut acts: Vec<Value> = Vec::new();
        let mut last = 0;
        for (i, line) in read(dir, ACTS)?.unwrap_or_default().lines().enumerate() {
            let act: Value = serde_json::from_str(line)?;
            let seq = act["seq"].as_u64().filter(|s| *s > last);
            last = seq.ok_or_else(|| invalid(format!("invalid seq on act line {}", i + 1)))?;
            acts.push(act);
        }
        let layouts = match read(dir, LAYOUTS)? {
            None => json!({"schema_version": 1, "procedures": {}}),
            Some(text) => {
                let doc: Value = serde_json::from_str(&text)?;
                if !doc["procedures"].is_object() {
                    return Err(invalid("layouts.json has no procedures object".into()));
                }
                doc
            }
        };
        Ok(Self {
            acts,
            last,
            layouts,
        })
    }

    pub(crate) fn layouts(&self) -> &Value {
        &self.layouts
    }

    /// The acts the watcher has yet to read, after a sequence number.
    pub(crate) fn after(&self, after: u64) -> Vec<&Value> {
        self.acts
            .iter()
            .filter(|a| a["seq"].as_u64() > Some(after))
            .collect()
    }

    /// The act already saved under this submission's key: Ok(None) when the key is new or absent.
    pub(crate) fn replay(&self, submission: &Value) -> Result<Option<&Value>, &'static str> {
        let Some(key) = submission["key"].as_str() else {
            return Ok(None);
        };
        let Some(saved) = self.acts.iter().find(|a| a["key"] == key) else {
            return Ok(None);
        };
        let mut original = saved.clone();
        if let Some(fields) = original.as_object_mut() {
            for field in ["seq", "t", "ha_user"] {
                fields.remove(field);
            }
        }
        if original != *submission {
            return Err("The key was already used for a different act");
        }
        Ok(Some(saved))
    }

    pub(crate) fn push(
        &mut self,
        dir: &Path,
        now: i64,
        ha_user: &str,
        mut act: Value,
    ) -> io::Result<Value> {
        let seq = self
            .last
            .checked_add(1)
            .ok_or_else(|| io::Error::other("act sequence exhausted"))?;
        act["seq"] = json!(seq);
        act["t"] = json!(format_rfc3339(now));
        act["ha_user"] = json!(ha_user);
        let mut bytes = Vec::new();
        for line in self.acts.iter().chain([&act]) {
            serde_json::to_writer(&mut bytes, line)?;
            bytes.write_all(b"\n")?;
        }
        write_durably(dir, ACTS, &bytes)?;
        self.acts.push(act.clone());
        self.last = seq;
        Ok(act)
    }

    /// Save the procedure's notes and one direction's layout at the editor's base revision.
    /// Older position-only writers retain notes, and removed steps are pruned in both directions.
    pub(crate) fn save_layout(
        &mut self,
        dir: &Path,
        now: i64,
        layout: &Value,
        steps: &HashSet<&str>,
    ) -> io::Result<Value> {
        let snap = |n: &Value| (n.as_f64().unwrap_or(0.0) / GRID).round() as i64 * GRID as i64;
        let point = |at: &Value| json!([snap(&at[0]), snap(&at[1])]);
        let keep = |positions: &Value| -> serde_json::Map<String, Value> {
            positions
                .as_object()
                .into_iter()
                .flatten()
                .filter(|(step, _)| steps.contains(step.as_str()))
                .map(|(step, at)| (step.clone(), point(at)))
                .collect()
        };
        let name = layout["procedure"].as_str().unwrap_or_default();
        let direction = layout["direction"].as_str().unwrap_or("h");
        let mut doc = self.layouts.clone();
        let entry = &mut doc["procedures"][name];
        let revision = entry["revision"].as_u64().unwrap_or(0);
        if layout["base_revision"]
            .as_u64()
            .is_some_and(|base| base != revision)
        {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "The saved layout has changed. Load it to continue.",
            ));
        }
        let other = if direction == "h" { "v" } else { "h" };
        let notes = layout["notes"].as_object().map_or_else(
            || entry["notes"].as_object().cloned().unwrap_or_default(),
            |notes| {
                notes
                    .iter()
                    .map(|(id, n)| {
                        (
                            id.clone(),
                            json!({
                                "text": n["text"], "h": point(&n["h"]), "v": point(&n["v"])
                            }),
                        )
                    })
                    .collect()
            },
        );
        *entry = json!({"mode": layout["mode"], other: keep(&entry[other]),
            direction: keep(&layout["positions"]), "notes": notes,
            "revision": revision.saturating_add(1), "at": format_rfc3339(now)});
        write_durably(dir, LAYOUTS, &serde_json::to_vec(&doc)?)?;
        let saved = doc["procedures"][name].clone();
        self.layouts = doc;
        Ok(saved)
    }
}
