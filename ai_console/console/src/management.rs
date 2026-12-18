use std::collections::BTreeMap;
use std::io::Read;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use hyper::Request;
use regex::Regex;
use serde_json::{Value, json};

use crate::app::{App, Reply};
use crate::cliproxy::{self, client_fingerprint};

const MGMT: &str = "/v8/management";
const SMALL: usize = 16 * 1024;
const CONFIG_LIMIT: usize = 1024 * 1024;
const PROVIDERS: &[&str] = &[
    "codex",
    "claude",
    "antigravity",
    "copilot",
    "devin",
    "kimi",
    "kimi-ai",
    "xai",
    "meta",
];
const UPSTREAMS: &[&str] = &[
    "openai-compatibility",
    "gemini",
    "claude",
    "codex",
    "xai",
    "meta",
    "vertex",
    "interactions",
];

#[derive(Clone, Copy)]
enum Action {
    Access,
    Refresh,
    Accounts,
    Models,
    StartLogin,
    FinishLogin,
    LoginStatus,
    CancelLogin,
    RemoveAccount,
    Keys,
    CreateKey,
    RevokeKey,
    Config,
    SaveConfig,
    Logs,
    ErrorLog,
    TestModel,
    TestUpstream,
}

pub(crate) struct Route {
    pub path: &'static str,
    pub body_limit: usize,
    action: Action,
}

impl Route {
    pub fn is_write(&self) -> bool {
        self.body_limit != 0
    }
}

macro_rules! routes {
    ($( $path:literal, $action:ident, $limit:expr; )*) => {
        pub(crate) const ROUTES: &[Route] = &[$(Route {
            path: concat!("/api/proxy/", $path), action: Action::$action, body_limit: $limit,
        },)*];
    };
}

routes! {
    "access", Access, 0;
    "refresh", Refresh, 4096;
    "accounts", Accounts, 0;
    "models", Models, 0;
    "oauth/start", StartLogin, SMALL;
    "oauth/callback", FinishLogin, SMALL;
    "oauth/status", LoginStatus, SMALL;
    "oauth/cancel", CancelLogin, SMALL;
    "accounts/remove", RemoveAccount, SMALL;
    "keys", Keys, 0;
    "keys/create", CreateKey, SMALL;
    "keys/revoke", RevokeKey, SMALL;
    "config", Config, 0;
    "config/save", SaveConfig, CONFIG_LIMIT;
    "logs", Logs, 0;
    "logs/error", ErrorLog, 0;
    "test/model", TestModel, SMALL;
    "test/upstream", TestUpstream, SMALL;
}

pub(crate) fn route(method: &str, path: &str) -> Option<&'static Route> {
    (method == "GET" || method == "POST").then_some(())?;
    ROUTES
        .iter()
        .find(|r| r.path == path && r.is_write() == (method == "POST"))
}

type Result<T> = std::result::Result<T, Reply>;

fn error(status: u16, message: impl AsRef<str>) -> Reply {
    Reply::json(status, &json!({"error": message.as_ref()}))
}

fn missing(field: &str) -> Reply {
    error(400, format!("Provide {field}"))
}

fn field<'a>(value: &'a Value, name: &str) -> Result<&'a str> {
    value[name]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| missing(name))
}

fn encode(value: &str) -> String {
    value
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
                char::from(b).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

// Console GETs accept only simple selectors generated from the page.
fn query<'a>(target: &'a str, name: &str) -> &'a str {
    target
        .split_once('?')
        .into_iter()
        .flat_map(|(_, q)| q.split('&'))
        .filter_map(|p| p.split_once('='))
        .find_map(|(k, v)| (k == name).then_some(v))
        .unwrap_or_default()
}

struct Answer {
    status: u16,
    version: Option<String>,
    claude: bool,
    masked: bool,
    text: String,
}

impl Answer {
    fn json(&self) -> Result<Value> {
        serde_json::from_str(&self.text).map_err(|_| error(502, "The proxy returned invalid JSON"))
    }

    fn checked(self) -> Result<Self> {
        if (200..300).contains(&self.status) {
            return Ok(self);
        }
        let value = self.json().unwrap_or_default();
        let message = match value["error"].as_str().unwrap_or_default() {
            "addon_config_protected" => value["field"]
                .as_str()
                .filter(|s| {
                    s.bytes()
                        .all(|b| b.is_ascii_alphabetic() || b"-/".contains(&b))
                })
                .map_or_else(
                    || "This setting is owned by the add-on".into(),
                    |s| format!("The add-on protects {s}"),
                ),
            "precondition_failed" | "config_changed" => {
                "The configuration changed. Reload the latest version.".into()
            }
            "invalid_secret_placeholder" => {
                "A stored secret marker was edited or moved to a different field.".into()
            }
            "invalid_config" | "invalid_body" => {
                "The proxy rejected the configuration or request body.".into()
            }
            "logging to file disabled" => "File logging is off. Enable it in Proxy config.".into(),
            _ if self.status == 404 => "The proxy could not find that item.".into(),
            _ => format!("The proxy refused the request (HTTP {}).", self.status),
        };
        Err(error(self.status, message))
    }

    fn etag(&self) -> Result<&str> {
        self.version
            .as_deref()
            .ok_or_else(|| error(502, "The proxy did not supply a config version"))
    }
}

static AGENT: LazyLock<ureq::Agent> = LazyLock::new(|| {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(25)))
        .http_status_as_error(false)
        .max_redirects(0)
        .build()
        .into()
});

fn send(
    app: &App,
    method: &str,
    path: &str,
    body: &str,
    version: Option<&str>,
    client: Option<&str>,
) -> Result<Answer> {
    let _wire = client.is_none().then(|| app.proxy().wire());
    if let Some(why) = app.proxy().blocked() {
        return Err(error(409, why));
    }
    let key = client.unwrap_or_else(|| app.proxy().key().expose());
    let management = client.is_none();
    let content_type = if path.starts_with("/config.yaml") {
        "application/yaml"
    } else {
        "application/json"
    };
    let mut req = Request::builder()
        .method(method)
        .uri(format!(
            "{}{}{path}",
            app.proxy().url(),
            if management { MGMT } else { "" }
        ))
        .header("Authorization", format!("Bearer {key}"))
        .header("Content-Type", content_type);
    if let Some(version) = version {
        req = req.header("If-Match", version);
    }
    let request = req
        .body(body)
        .map_err(|_| error(400, "Invalid proxy request"))?;
    let mut reply = AGENT
        .run(request)
        .map_err(|_| error(502, "The proxy did not answer"))?;
    let status = reply.status().as_u16();
    let version = reply
        .headers()
        .get("etag")
        .and_then(|h| h.to_str().ok())
        .map(str::to_owned);
    let claude = reply
        .headers()
        .get("x-ha-claude-subscription")
        .is_some_and(|h| h == "true");
    let masked = reply
        .headers()
        .get("x-ha-console-config")
        .is_some_and(|h| h == "masked");
    let callback = path == "/oauth/callback";
    if management
        && !callback
        && matches!(status, 401 | 403)
        && !reply
            .headers()
            .contains_key("x-cpa-management-authenticated")
    {
        let why = cliproxy::refused_text(status);
        app.proxy().stop(&why);
        return Err(error(status, why));
    }
    let text = reply
        .body_mut()
        .with_config()
        .limit(4 * CONFIG_LIMIT as u64)
        .read_to_string()
        .map_err(|_| error(502, "The proxy reply could not be read or was over 4 MiB"))?;
    Ok(Answer {
        status,
        version,
        claude,
        masked,
        text,
    })
}

fn get(app: &App, path: &str) -> Result<Answer> {
    send(app, "GET", path, "", None, None)?.checked()
}

fn change(
    app: &App,
    method: &str,
    path: &str,
    data: &Value,
    version: Option<&str>,
) -> Result<Answer> {
    send(app, method, path, &data.to_string(), version, None)?.checked()
}

fn safe_account(email: Option<&str>, index: &str) -> String {
    match email.and_then(|s| s.split_once('@')) {
        Some((name, domain)) => format!(
            "{}•••@{}•••",
            name.chars().next().unwrap_or('*'),
            domain.chars().next().unwrap_or('*')
        ),
        _ => format!("Account {}", index.chars().take(8).collect::<String>()),
    }
}

fn credentials(app: &App) -> Result<(Vec<Value>, Value)> {
    let raw = get(app, "/credentials")?.json()?;
    let projected = cliproxy::credentials_from(&raw)
        .map_err(|_| error(502, "Unable to read proxy accounts"))?;
    Ok((
        raw["files"].as_array().cloned().unwrap_or_default(),
        projected["credentials"].clone(),
    ))
}

fn accounts(app: &App) -> Result<Value> {
    let (raw, rows) = credentials(app)?;
    let accounts: Vec<_> = rows.as_array().into_iter().flatten().filter_map(|row| {
        let id = row["auth_index"].as_str()?;
        let item = raw.iter().find(|item| item["auth_index"] == id)?;
        Some(json!({
            "id": id, "removable": item["account_type"] == "oauth" && item["runtime_only"] != true && item["source"] == "file",
            "account": safe_account(row["email"].as_str(), id), "provider": row["provider"],
            "plan": row["plan"], "kind": row["kind"], "status": row["status"], "disabled": row["disabled"],
            "unavailable": row["unavailable"], "requires_sign_in": row["requires_sign_in"],
            "retry_at": row["next_retry_after"], "cooldowns": row["cooldowns"],
            "demoted": row["pace"]["demoted"].as_bool().unwrap_or(false),
            "blocker": account_blocker(item),
            "inference_verified_at": inference_verified_at(item),
        }))
    }).collect();
    let claude = get(app, "/config?view=console")?.claude;
    Ok(
        json!({"accounts": accounts, "providers": PROVIDERS.iter().filter(|p| **p != "claude" || claude).collect::<Vec<_>>(), "claude_subscription": claude}),
    )
}

fn inference_verified_at(item: &Value) -> Value {
    if item["inference_verified"] == true {
        cliproxy::stamp(item, "last_inference_verified_at")
    } else {
        Value::Null
    }
}

fn account_blocker(item: &Value) -> Option<&'static str> {
    let status = item["status"].as_str().unwrap_or_default();
    if item["disabled"] == true || status == "disabled" {
        Some("Disabled")
    } else if item["requires_sign_in"] == true {
        Some("Sign-in required")
    } else if status == "refused" || item["refusal"].is_object() {
        Some("Login refused")
    } else if item["quota_blocked"] == true {
        Some("Quota blocked")
    } else if item["cooldowns"]
        .as_array()
        .is_some_and(|timers| timers.iter().any(|timer| timer["scope"] == "credential"))
    {
        Some("Cooling down")
    } else if item["unavailable"] == true {
        Some("Unavailable")
    } else {
        None
    }
}

fn model_id(id: &Value) -> Option<&str> {
    id.as_str().filter(|s| {
        !s.is_empty() && s.len() <= 256 && s.trim() == *s && !s.chars().any(char::is_control)
    })
}

fn same_model(registered: &str, observed: &str, provider: &str) -> bool {
    registered.eq_ignore_ascii_case(observed)
        || registered
            .split_once('/')
            .is_some_and(|(prefix, id)| prefix == provider && id.eq_ignore_ascii_case(observed))
}

fn models(app: &App, target: &str) -> Result<Value> {
    let account = query(target, "account");
    if account.is_empty()
        || account.len() > 64
        || !account
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    {
        return Err(missing("a proxy credential"));
    }
    let raw = get(app, &format!("/credentials?auth_index={account}"))?.json()?;
    let item = raw["files"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|item| item["auth_index"] == account)
        .ok_or_else(|| error(404, "The proxy has no such credential"))?;

    let blocker = account_blocker(item);
    let billing = item["billing"]
        .as_str()
        .filter(|s| matches!(*s, "free" | "paid") && item["billing_source"] != "invalid");
    let mut result = json!({
        "blocker": blocker,
        "billing": billing,
        "demoted": item["pace"]["demoted"] == true,
        "inference_verified_at": inference_verified_at(item),
        "models": [],
        "truncated": false,
    });
    if blocker.is_some() {
        return Ok(result);
    }

    let name = item["id"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 512)
        .ok_or_else(|| error(502, "The proxy did not identify this credential"))?;
    let registry = get(app, &format!("/credentials/models?name={}", encode(name)))?.json()?;
    let entries = registry["models"]
        .as_array()
        .ok_or_else(|| error(502, "The proxy did not return a model list"))?;
    let provider = item["provider"].as_str().unwrap_or_default();
    let known_exclusions = item["models"]["excluded"].as_array().into_iter().flatten();
    let refused = item["model_refusals"].as_array().into_iter().flatten();
    let cooldowns = item["cooldowns"].as_array().into_iter().flatten();
    let text_chat = billing == Some("free")
        && item["account_type"] == "oauth"
        && matches!(
            provider,
            "kimi" | "kimi-ai" | "kimi.ai" | "kimi.com" | "meta"
        );
    let mut rows = BTreeMap::new();
    for entry in entries {
        let Some(id) = model_id(&entry["id"]) else {
            continue;
        };
        let matches = |key: &Value| key.as_str().is_some_and(|s| same_model(id, s, provider));
        let blocker = if known_exclusions.clone().any(|m| matches(&m["id"])) {
            Some("Excluded by the account catalog")
        } else if refused.clone().any(|m| matches(&m["model"])) {
            Some("Refused by the provider")
        } else if cooldowns
            .clone()
            .any(|m| m["scope"] == "model" && matches(&m["model_key"]))
        {
            Some("Model is cooling down")
        } else {
            None
        };
        let claude_only = provider == "claude"
            || id.to_ascii_lowercase().contains("claude")
            || entry["display_name"]
                .as_str()
                .is_some_and(|s| s.to_ascii_lowercase().contains("claude"))
            || entry["owned_by"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case("anthropic"));
        rows.insert(
            id.to_owned(),
            json!({
                "id": id, "blocker": blocker, "claude_only": claude_only, "text_chat": text_chat,
            }),
        );
    }
    // An excluded Copilot model normally disappears from the registry. Keep the exclusion visible
    // with its own name, without turning its native ID into a selectable route.
    if provider == "copilot" {
        for entry in known_exclusions {
            if let Some(id) = model_id(&entry["id"]) {
                let id = if id.starts_with("copilot/") {
                    id.to_owned()
                } else {
                    format!("copilot/{id}")
                };
                rows.entry(id.clone()).or_insert_with(|| {
                    json!({
                        "id": id, "blocker": "Excluded by the account catalog",
                        "claude_only": false, "text_chat": false,
                    })
                });
            }
        }
    }
    const MODEL_LIMIT: usize = 300;
    result["truncated"] = json!(rows.len() > MODEL_LIMIT);
    result["models"] = json!(rows.into_values().take(MODEL_LIMIT).collect::<Vec<_>>());
    Ok(result)
}

fn oauth(app: &App, action: Action, value: &Value) -> Result<Value> {
    let answer = match action {
        Action::StartLogin => {
            let provider = field(value, "provider")?;
            if !PROVIDERS.contains(&provider) {
                return Err(missing("a supported provider"));
            }
            if provider == "claude" && !get(app, "/config?view=console")?.claude {
                return Err(error(
                    403,
                    "Claude subscription login is disabled in the add-on options",
                ));
            }
            change(
                app,
                "POST",
                "/oauth/auth-url",
                &json!({"provider": provider, "is_webui": false}),
                None,
            )?
        }
        Action::FinishLogin => change(
            app,
            "POST",
            "/oauth/callback",
            &json!({"redirect_url": field(value, "redirect_url")?}),
            None,
        )?,
        Action::LoginStatus => {
            let state = field(value, "state")?;
            if state.is_empty()
                || !state
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            {
                return Err(missing("a login session"));
            }
            get(app, &format!("/oauth/status?state={state}"))?
        }
        Action::CancelLogin => change(
            app,
            "DELETE",
            &format!("/oauth/session?state={}", encode(field(value, "state")?)),
            &Value::Null,
            None,
        )?,
        _ => unreachable!(),
    };
    let response = answer.json()?;
    if matches!(action, Action::StartLogin) {
        let url = response["url"]
            .as_str()
            .filter(|s| s.starts_with("https://"))
            .ok_or_else(|| error(502, "The proxy did not supply a secure sign-in URL"))?;
        Ok(
            json!({"url": url, "state": response["state"], "flow": response["flow"],
            "user_code": response["user_code"], "expires_in": response["expires_in"]}),
        )
    } else {
        let status = response["status"].as_str().unwrap_or("error");
        Ok(
            json!({"status": status, "error": if status == "error" { Some("Sign-in failed or expired. Start it again.") } else { None }}),
        )
    }
}

fn remove_account(app: &App, value: &Value) -> Result<Value> {
    let id = field(value, "id")?;
    let (raw, _) = credentials(app)?;
    let name = raw
        .iter()
        .find(|row| {
            row["auth_index"] == id
                && row["account_type"] == "oauth"
                && row["runtime_only"] != true
                && row["source"] == "file"
        })
        .and_then(|row| row["name"].as_str())
        .ok_or_else(|| {
            error(
                404,
                "No removable subscription account matches this selection",
            )
        })?;
    change(
        app,
        "DELETE",
        &format!("/credentials?name={}", encode(name)),
        &Value::Null,
        None,
    )?;
    cliproxy::pull_credentials(app, &crate::pull::agent());
    Ok(json!({"ok": true}))
}

fn config(app: &App, value: Option<&Value>, raw: bool) -> Result<Value> {
    let path = if raw { "/config.yaml" } else { "/config" };
    if let Some(value) = value {
        let version = field(value, "version")?;
        if version.len() != 66
            || !(version.starts_with('"') && version.ends_with('"'))
            || !version[1..65].bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(missing("the displayed configuration version"));
        }
        let section = value["section"].as_str().unwrap_or_default();
        if raw {
            send(
                app,
                "PUT",
                "/config.yaml?view=console",
                field(value, "yaml")?,
                Some(version),
                None,
            )?
            .checked()?;
        } else {
            let allowed = matches!(
                section,
                "observability/logs/debug"
                    | "observability/logs/logging-to-file"
                    | "routing/retry"
                    | "routing"
            ) || section
                .strip_prefix("api-keys/")
                .is_some_and(|s| UPSTREAMS.contains(&s));
            if !allowed || value.get("value").is_none() {
                return Err(missing("an editable setting and value"));
            }
            change(
                app,
                "PUT",
                &format!("{path}/{section}?view=console"),
                &value["value"],
                Some(version),
            )?;
        }
        return Ok(json!({"ok": true}));
    }
    let answer = get(app, &format!("{path}?view=console"))?;
    if !answer.masked {
        return Err(error(
            502,
            "The proxy does not provide the masked configuration view. Use CLIProxyAPI add-on 0.3.0 or later.",
        ));
    }
    let data = if raw {
        json!(answer.text)
    } else {
        answer.json()?
    };
    Ok(
        json!({"version": answer.etag()?, "data": data, "upstreams": UPSTREAMS, "claude_subscription": answer.claude}),
    )
}

fn key_entries(config: &Value, name: &str) -> Vec<Value> {
    config[name].as_array().cloned().unwrap_or_default()
}

fn key_value(item: &Value) -> &str {
    item.as_str()
        .or_else(|| item["key"].as_str())
        .unwrap_or_default()
}

fn keys(app: &App, action: Action, value: &Value) -> Result<Value> {
    let answer = get(app, "/config/access")?;
    let config = answer.json()?;
    let mut bound = key_entries(&config, "harness-keys");
    let mut unbound = key_entries(&config, "api-keys");
    let rows = || {
        bound
            .iter()
            .chain(&unbound)
            .filter_map(|k| {
                let tag = client_fingerprint(key_value(k))?;
                Some(json!({"id": tag, "harness": k["harness"]}))
            })
            .collect::<Vec<_>>()
    };
    let (list, setting, created) = match action {
        Action::Keys => return Ok(json!({"keys": rows()})),
        Action::CreateKey => {
            let harness = field(value, "harness")?.trim();
            if harness.len() > 64
                || !harness
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
            {
                return Err(missing(
                    "a harness name using letters, numbers, hyphens or underscores",
                ));
            }
            let mut random = [0u8; 32];
            std::fs::File::open("/dev/urandom")
                .and_then(|mut f| f.read_exact(&mut random))
                .map_err(|_| error(500, "Unable to generate a client key"))?;
            let key = format!(
                "k-{}",
                random
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>()
            );
            bound.push(json!({"key": key, "harness": harness.to_ascii_lowercase()}));
            (bound, "harness-keys", Some(key))
        }
        Action::RevokeKey => {
            let id = field(value, "id")?;
            let found = |k: &Value| client_fingerprint(key_value(k)).as_deref() == Some(id);
            if bound.iter().chain(&unbound).filter(|k| found(k)).count() != 1 {
                return Err(error(
                    409,
                    "The key is missing or its fingerprint is ambiguous",
                ));
            }
            if let Some(i) = bound.iter().position(found) {
                bound.remove(i);
                (bound, "harness-keys", None)
            } else {
                unbound.retain(|k| !found(k));
                (unbound, "api-keys", None)
            }
        }
        _ => unreachable!(),
    };
    change(
        app,
        "PUT",
        &format!("/config/access/{setting}"),
        &json!(list),
        Some(answer.etag()?),
    )?;
    Ok(json!({"ok": true, "key": created}))
}

static SECRET_LABEL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r#"(?i)((?:bearer|basic)\s+|["']?(?:[\w-]*(?:api[-_ ]?key|token|secret|password|authorization)|cookie|set-cookie)["']?\s*[:=]\s*["']?(?:(?:bearer|basic)\s+)?)[^\s"',;\]}]+"#
).unwrap()
});

static COOKIE_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?im)((?:^|[ \t])(?:set-)?cookie[ \t]*:[ \t]*)[^\r\n]*").unwrap()
});

static KEY_LIKE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)\b(?:sk[-_][a-z0-9_-]{4,}|k-[a-f0-9]{16,}|gh[pousr]_[a-z0-9_]+|AIza[a-z0-9_-]{12,}|eyJ[a-z0-9_.=-]{10,}|[a-z0-9_+/=-]{32,})"
).unwrap()
});

fn scrub(app: &App, text: &str) -> String {
    let text = text.replace(app.proxy().key().expose(), "[masked]");
    let text = COOKIE_HEADER.replace_all(&text, "${1}[masked]");
    let text = SECRET_LABEL.replace_all(&text, "${1}[masked]");
    KEY_LIKE.replace_all(&text, "[masked]").into_owned()
}

fn logs(app: &App, target: &str, file: bool) -> Result<Value> {
    let tail = query(target, "tail")
        .parse::<usize>()
        .unwrap_or(80)
        .clamp(1, 500);
    if file {
        let name = query(target, "name");
        if !name.starts_with("error-")
            || !name.ends_with(".log")
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        {
            return Err(missing("an error log filename"));
        }
        let answer = get(app, &format!("/observability/logs/errors/{name}"))?;
        let lines: Vec<_> = answer
            .text
            .lines()
            .rev()
            .take(tail)
            .map(|s| scrub(app, s))
            .collect();
        return Ok(json!({"lines": lines.into_iter().rev().collect::<Vec<_>>()}));
    }
    let level = query(target, "level");
    let entries = get(app, "/observability/logs/errors")?.json()?;
    let files: Vec<_> = entries["files"].as_array().into_iter().flatten().take(50).enumerate().filter_map(|(i, row)| {
        let name = row["name"].as_str()?;
        let clean = scrub(app, name);
        Some(json!({"label": format!("Error log {}", i+1), "name": if clean == name { Some(name) } else { None }, "bytes": row["size"], "modified": row["modified"]}))
    }).collect();
    let answer = get(app, "/observability/logs?limit=500");
    let (lines, warning) = match answer {
        Ok(answer) => {
            let data = answer.json()?;
            let lines: Vec<_> = data["lines"]
                .as_array()
                .into_iter()
                .flatten()
                .rev()
                .filter_map(Value::as_str)
                .filter(|s| {
                    level.is_empty()
                        || s.split('[')
                            .nth(3)
                            .and_then(|part| part.split_once(']'))
                            .is_some_and(|(actual, _)| actual.trim().eq_ignore_ascii_case(level))
                })
                .take(tail)
                .map(|s| scrub(app, s))
                .collect();
            (lines.into_iter().rev().collect::<Vec<_>>(), Value::Null)
        }
        Err(reply) => (
            vec![],
            serde_json::from_slice::<Value>(&reply.body).unwrap_or_default()["error"].clone(),
        ),
    };
    Ok(json!({"lines": lines, "files": files, "warning": warning}))
}

fn preview(app: &App, text: &str) -> String {
    scrub(app, text).chars().take(1200).collect()
}

fn test_request(app: &App, action: Action, value: &Value) -> Result<Value> {
    if matches!(action, Action::TestUpstream) {
        let method = field(value, "method")?;
        if !matches!(method, "GET" | "POST") {
            return Err(missing("GET or POST"));
        }
        let mut headers = json!({"Content-Type": "application/json"});
        match value["auth"].as_str() {
            Some("api-key") => headers["x-api-key"] = json!("$TOKEN$"),
            Some("none") => {}
            _ => headers["Authorization"] = json!("Bearer $TOKEN$"),
        }
        let body = json!({"auth_index": field(value, "credential")?, "method": method, "url": field(value, "url")?,
            "header": headers, "data": value["data"].as_str().unwrap_or_default()});
        let start = Instant::now();
        let answer = send(
            app,
            "POST",
            "/requests/api-call",
            &body.to_string(),
            None,
            None,
        )?;
        let latency = start.elapsed().as_millis();
        let reply = answer.json()?;
        let content = reply["body"]
            .as_str()
            .or_else(|| reply["error"].as_str())
            .unwrap_or_default();
        let model = serde_json::from_str::<Value>(content).unwrap_or_default()["model"]
            .as_str()
            .map(|s| preview(app, s));
        return Ok(
            json!({"status": reply["status_code"].as_u64().unwrap_or(answer.status.into()), "latency_ms": latency,
            "model": model, "preview": preview(app, content)}),
        );
    }

    let model = field(value, "model")?;
    let prompt = field(value, "prompt")?;
    let id = field(value, "key")?;
    let current = get(app, "/config/access")?.json()?;
    let bound = key_entries(&current, "harness-keys");
    let unbound = key_entries(&current, "api-keys");
    let mut matches = bound
        .iter()
        .chain(&unbound)
        .filter(|k| client_fingerprint(key_value(k)).as_deref() == Some(id));
    let item = matches
        .next()
        .filter(|_| matches.next().is_none())
        .ok_or_else(|| error(409, "The key is missing or its fingerprint is ambiguous"))?;
    let key = key_value(item);
    let body =
        json!({"model": model, "messages": [{"role": "user", "content": prompt}], "stream": false});
    let start = Instant::now();
    let answer = send(
        app,
        "POST",
        "/v1/chat/completions",
        &body.to_string(),
        None,
        Some(key),
    )?;
    let latency = start.elapsed().as_millis();
    let result = answer.json().unwrap_or_default();
    let content = result["choices"][0]["message"]["content"]
        .as_str()
        .or_else(|| result["error"]["message"].as_str())
        .unwrap_or(&answer.text);
    let redact = |s: &str| preview(app, &s.replace(key, "[masked]"));
    Ok(
        json!({"status": answer.status, "latency_ms": latency, "model": result["model"].as_str().map(redact),
        "harness": item["harness"], "preview": redact(content)}),
    )
}

pub(crate) const INGRESS_REQUIRED: &str = "Open AI Console through Home Assistant to make changes.";

pub(crate) fn handle(
    app: &App,
    route: &Route,
    target: &str,
    body: &[u8],
    writable: bool,
    procedure_owner: bool,
    display_name: Option<&str>,
) -> Reply {
    let value = if route.is_write() && !matches!(route.action, Action::Refresh) {
        match serde_json::from_slice::<Value>(body) {
            Ok(value) if value.is_object() => value,
            _ => return error(400, "A JSON object is required"),
        }
    } else {
        Value::Null
    };
    let result = match route.action {
        Action::Access => Ok(
            json!({"writable": writable, "reason": if writable { None } else { Some(INGRESS_REQUIRED) },
                "display_name": display_name, "procedure_owner": procedure_owner}),
        ),
        Action::Refresh => return cliproxy::refresh(app, body),
        Action::Accounts => accounts(app),
        Action::Models => models(app, target),
        Action::RemoveAccount => remove_account(app, &value),
        Action::StartLogin | Action::FinishLogin | Action::LoginStatus | Action::CancelLogin => {
            oauth(app, route.action, &value)
        }
        Action::Keys | Action::CreateKey | Action::RevokeKey => keys(app, route.action, &value),
        Action::Config => config(app, None, query(target, "format") == "yaml"),
        Action::SaveConfig => config(app, Some(&value), value.get("yaml").is_some()),
        Action::Logs | Action::ErrorLog => {
            logs(app, target, matches!(route.action, Action::ErrorLog))
        }
        Action::TestModel | Action::TestUpstream => test_request(app, route.action, &value),
    };
    result.map_or_else(|e| e, |v| Reply::json(200, &v))
}

#[cfg(test)]
#[path = "management_tests.rs"]
mod tests;
