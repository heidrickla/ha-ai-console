use std::collections::{HashMap, HashSet};
use std::io;
use std::io::Write;
use std::path::Path;

use serde_json::{Value, json};

use crate::app::write_durably;
use crate::clock::{format_rfc3339, parse_rfc3339};
use crate::validate;

const KEEP_S: i64 = 30 * 24 * 3600;
const LOG: &str = "inbox.jsonl";
const CURSOR: &str = "inbox-sequence";
pub(crate) const BODY_LIMIT: usize = 64 * 1024;
/// The most asks one service may have waiting for the CLI.
const MAX_UNDECIDED_ASKS: usize = 10;

#[derive(Clone, Copy)]
pub(crate) enum Action {
    /// The owner's answer, through ingress.
    Answer,
    /// The owner's control of a project, through ingress.
    Control,
    /// A service's request to open a question from a template, by its token: it names a template
    /// and its params, never question or command text, and cannot answer or control anything.
    Ask,
}

/// Who sends an inbox item: the owner through ingress, or a service by the name of its token.
#[derive(Clone, Copy)]
pub(crate) enum Sender<'a> {
    Owner,
    Service(&'a str),
}

impl Action {
    pub(crate) fn route(method: &str, path: &str) -> Option<Self> {
        match (method, path) {
            ("POST", "/api/oracle/answer") => Some(Self::Answer),
            ("POST", "/api/oracle/control") => Some(Self::Control),
            ("POST", "/api/oracle/ask") => Some(Self::Ask),
            _ => None,
        }
    }

    /// Whether a service token, not ingress, authorizes the route.
    pub(crate) fn by_service(self) -> bool {
        matches!(self, Self::Ask)
    }

    pub(crate) fn submission(self, body: &Value, sender: Sender<'_>) -> Result<Value, String> {
        let op = body["op"]
            .as_str()
            .filter(|op| valid_op(op))
            .ok_or("op must be a 32-digit lowercase hexadecimal key")?;
        let (name, mut entry) = match (self, sender) {
            (Self::Answer, Sender::Owner) => ("answer", validate::oracle_answer(body)?),
            (Self::Control, Sender::Owner) => ("control", validate::oracle_control(body)?),
            (Self::Ask, Sender::Service(service)) => {
                let mut entry = validate::oracle_ask(body)?;
                entry["service"] = json!(service);
                ("ask", entry)
            }
            _ => return Err("This route does not take a request from this sender".into()),
        };
        entry["kind"] = json!(name);
        entry["op"] = json!(op);
        Ok(entry)
    }

    /// Check a new submission against the current feed; a replayed one skips this.
    pub(crate) fn admit(self, entry: &Value, feed: &Value) -> Result<(), String> {
        match self {
            Self::Answer => validate::oracle_question(entry, feed),
            Self::Control => validate::oracle_project(entry, feed),
            Self::Ask => validate::oracle_asks(feed),
        }
    }

    /// The reply to a saved or replayed item: the owner's page reads the whole item, a service only
    /// the id and op it can ask after.
    pub(crate) fn saved(self, item: &Value) -> (u16, Value) {
        match self {
            Self::Ask => (200, json!({"id": item["id"], "op": item["op"]})),
            Self::Answer | Self::Control => (201, item.clone()),
        }
    }
}

pub(crate) fn valid_op(op: &str) -> bool {
    op.len() == 32
        && op
            .bytes()
            .all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
}

type Key<'a> = (u64, Option<&'a str>);

/// What the CLI's projects feed says became of inbox items: each result with its outcome, reason
/// and revision, and from an older CLI the identities (or those under a legacy cursor) it gives
/// as decided without detail.
pub(crate) struct Outcomes<'a> {
    results: HashMap<Key<'a>, Value>,
    done: HashSet<Key<'a>>,
    legacy: u64,
}

fn key(entry: &Value) -> Option<Key<'_>> {
    Some((entry["id"].as_u64()?, entry["op"].as_str()))
}

/// An outcome's revision; a row from a CLI before revisions, and a decided mark, are 0.
fn revision(outcome: Option<&Value>) -> u64 {
    outcome.and_then(|o| o["rev"].as_u64()).unwrap_or(0)
}

impl<'a> Outcomes<'a> {
    pub(crate) fn from_feed(feed: &'a Value) -> Self {
        let rows = |field: &str| feed[field].as_array().into_iter().flatten();
        Self {
            results: rows("inbox_results")
                .filter_map(|row| {
                    Some((
                        key(row)?,
                        json!({"outcome": row["outcome"], "reason": row["reason"], "rev": revision(Some(row))}),
                    ))
                })
                .collect(),
            done: rows("inbox_done").filter_map(key).collect(),
            legacy: if feed.get("inbox_results").is_none() {
                feed["inbox_applied"].as_u64().unwrap_or(0)
            } else {
                0
            },
        }
    }

    /// The outcome the feed gives an entry: a result replaces what the console holds unless its
    /// revision is lower, and a decided mark without detail only marks an entry that holds none.
    fn of(&self, entry: &Entry) -> Option<Value> {
        let key = (entry.id, entry.value["op"].as_str());
        if let Some(result) = self.results.get(&key) {
            return (revision(Some(result)) >= revision(entry.result.as_ref()))
                .then(|| result.clone());
        }
        (entry.result.is_none() && (entry.id <= self.legacy || self.done.contains(&key)))
            .then(|| json!({"outcome": null, "reason": null}))
    }

    pub(crate) fn max_id(&self) -> u64 {
        self.results
            .keys()
            .chain(&self.done)
            .map(|(id, _)| *id)
            .max()
            .unwrap_or(0)
            .max(self.legacy)
    }
}

/// An inbox item and, once the CLI's feed reported it, its outcome. The console is where an
/// item's outcome is recorded: a decided item is served to the CLI no more.
#[derive(Clone)]
struct Entry {
    id: u64,
    time: i64,
    value: Value,
    result: Option<Value>,
}

impl Entry {
    fn line(&self) -> Value {
        let mut line = self.value.clone();
        if let Some(result) = &self.result {
            line["result"] = result.clone();
        }
        line
    }

    /// The page's view of an item: its target and action, without labels or text.
    fn status(&self) -> Option<Value> {
        let value = &self.value;
        let (kind, target, action, state) = match value["kind"].as_str()? {
            "answer" => ("answer", value["qid"].as_str()?, "answer", "answered"),
            // A service's ask shows by its key and template; its params stay in the inbox.
            "ask" => (
                "ask",
                value["key"].as_str()?,
                value["template"].as_str()?,
                "asked",
            ),
            "control" => {
                let action = value["action"].as_str()?;
                let state = match action {
                    "pause" => "paused",
                    "resume" => "running",
                    "halt" => "halted",
                    "note" | "up" | "down" => "queued",
                    "cancel" => "cancelled",
                    _ => return None,
                };
                ("control", value["project"].as_str()?, action, state)
            }
            _ => return None,
        };
        let mut row = json!({"id": self.id, "op": value["op"], "kind": kind, "target": target, "action": action, "state": state});
        // A cancel names its step, which the board shows anyway; its reason stays private.
        if action == "cancel" {
            row["step"] = value["step"].clone();
            row["step_index"] = value["step_index"].clone();
        }
        Some(row)
    }
}

pub(crate) struct Inbox {
    entries: Vec<Entry>,
    last: u64,
}

fn read(dir: &Path, name: &str) -> io::Result<Option<String>> {
    match std::fs::read_to_string(dir.join(name)) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

impl Inbox {
    pub(crate) fn load(dir: &Path) -> io::Result<Self> {
        let mut entries = Vec::new();
        let mut last = 0;
        for (i, line) in read(dir, LOG)?.unwrap_or_default().lines().enumerate() {
            let mut value: Value = serde_json::from_str(line)?;
            let result = value.as_object_mut().and_then(|line| line.remove("result"));
            let id = value["id"].as_u64().filter(|id| *id > last);
            let time = value["t"].as_str().and_then(parse_rfc3339);
            let (Some(id), Some(time)) = (id, time) else {
                let message = format!("invalid id or time on inbox line {}", i + 1);
                return Err(io::Error::new(io::ErrorKind::InvalidData, message));
            };
            entries.push(Entry {
                id,
                time,
                value,
                result,
            });
            last = id;
        }
        if let Some(cursor) = read(dir, CURSOR)? {
            last = last.max(cursor.trim().parse().map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidData, "invalid inbox sequence")
            })?);
        }
        Ok(Self { entries, last })
    }

    /// The items the CLI has yet to decide, after an id.
    pub(crate) fn after(&self, after: u64) -> Vec<&Value> {
        self.entries
            .iter()
            .filter(|entry| entry.id > after && entry.result.is_none())
            .map(|entry| &entry.value)
            .collect()
    }

    /// Each item's state as the pages read it: decided when the console's record or the CLI ledger
    /// in the accepted feed holds an outcome for its `{id, op}`, the higher revision winning, and
    /// pending otherwise. An outcome the ledger holds for an item the record lacks (a console
    /// restored from a backup taken before the item) is served without the item's detail.
    pub(crate) fn report(&self, ledger: &Outcomes<'_>) -> Vec<Value> {
        let mut seen = HashSet::new();
        let mut rows: Vec<Value> = self
            .entries
            .iter()
            .filter_map(|entry| {
                let mut row = entry.status()?;
                seen.insert((entry.id, entry.value["op"].as_str().map(str::to_owned)));
                let result = ledger.of(entry).or_else(|| entry.result.clone());
                row["decided"] = json!(result.is_some());
                row["outcome"] = result
                    .as_ref()
                    .map_or(Value::Null, |r| r["outcome"].clone());
                row["reason"] = result.as_ref().map_or(Value::Null, |r| r["reason"].clone());
                Some(row)
            })
            .collect();
        let unheld = ledger
            .results
            .iter()
            .map(|(key, result)| (key, Some(result)))
            .chain(ledger.done.iter().map(|key| (key, None)))
            .filter(|((id, op), _)| !seen.contains(&(*id, op.map(str::to_owned))));
        let mut unheld: Vec<Value> = unheld
            .map(|((id, op), result)| {
                json!({"id": id, "op": op, "kind": null, "target": null, "action": null,
                    "state": null, "decided": true,
                    "outcome": result.map_or(Value::Null, |r| r["outcome"].clone()),
                    "reason": result.map_or(Value::Null, |r| r["reason"].clone())})
            })
            .collect();
        unheld.sort_by_key(|row| (row["id"].as_u64(), row["op"].as_str().map(str::to_owned)));
        rows.extend(unheld);
        rows
    }

    /// Records the outcomes a projects feed reports with their items, durably, before the feed
    /// is accepted.
    pub(crate) fn record(&mut self, dir: &Path, outcomes: &Outcomes<'_>) -> io::Result<()> {
        let mut entries = self.entries.clone();
        let mut changed = false;
        for entry in &mut entries {
            if let Some(result) = outcomes
                .of(entry)
                .filter(|r| entry.result.as_ref() != Some(r))
            {
                entry.result = Some(result);
                changed = true;
            }
        }
        if changed {
            Self::save(dir, &entries)?;
            self.entries = entries;
        }
        Ok(())
    }

    /// Refuses a new ask from a service that already holds [`MAX_UNDECIDED_ASKS`] the CLI has
    /// yet to decide, so a service in a loop cannot fill the inbox or the Console.
    pub(crate) fn ask_room(&self, submission: &Value) -> Result<(), String> {
        let Some(service) = submission["service"].as_str() else {
            return Ok(());
        };
        let held = self
            .entries
            .iter()
            .filter(|e| e.result.is_none() && e.value["kind"] == "ask")
            .filter(|e| e.value["service"] == service)
            .count();
        if held >= MAX_UNDECIDED_ASKS {
            return Err(format!(
                "{service} holds {held} undecided asks; at most {MAX_UNDECIDED_ASKS} wait at once"
            ));
        }
        Ok(())
    }

    pub(crate) fn replay(&self, submission: &Value) -> Result<Option<&Value>, &'static str> {
        let Some(entry) = self
            .entries
            .iter()
            .find(|entry| entry.value["op"] == submission["op"])
        else {
            return Ok(None);
        };
        let mut original = entry.value.clone();
        if let Some(fields) = original.as_object_mut() {
            fields.remove("id");
            fields.remove("t");
        }
        if original != *submission {
            return Err("Operation key was already used for a different submission");
        }
        Ok(Some(&entry.value))
    }

    pub(crate) fn prune(&mut self, dir: &Path, now: i64) -> io::Result<()> {
        let keep = |entry: &Entry| entry.time >= now - KEEP_S || entry.result.is_none();
        if self.entries.iter().all(keep) {
            return Ok(());
        }
        // Keep the sequence when the entry carrying the largest id expires.
        if self
            .entries
            .iter()
            .rfind(|entry| keep(entry))
            .map_or(0, |entry| entry.id)
            < self.last
        {
            write_durably(dir, CURSOR, self.last.to_string().as_bytes())?;
        }
        let kept: Vec<_> = self.entries.iter().filter(|e| keep(e)).cloned().collect();
        Self::save(dir, &kept)?;
        self.entries = kept;
        Ok(())
    }

    pub(crate) fn push(
        &mut self,
        dir: &Path,
        now: i64,
        feed_max: u64,
        mut value: Value,
    ) -> io::Result<Value> {
        let id = self
            .last
            .max(feed_max)
            .checked_add(1)
            .ok_or_else(|| io::Error::other("oracle inbox id space exhausted"))?;
        value["id"] = json!(id);
        value["t"] = json!(format_rfc3339(now));
        let mut entries = self.entries.clone();
        entries.push(Entry {
            id,
            time: now,
            value: value.clone(),
            result: None,
        });
        Self::save(dir, &entries)?;
        self.entries = entries;
        self.last = id;
        Ok(value)
    }

    fn save(dir: &Path, entries: &[Entry]) -> io::Result<()> {
        // Replace the log atomically so a reader or a restart sees only complete lines.
        let mut bytes = Vec::new();
        for entry in entries {
            serde_json::to_writer(&mut bytes, &entry.line())?;
            bytes.write_all(b"\n")?;
        }
        write_durably(dir, LOG, &bytes)
    }
}
