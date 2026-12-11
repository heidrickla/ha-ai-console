use super::*;

use crate::options::Secret;
use crate::test_upstream::{MockAnswer, MockApp, json_answer, serve_mock_with};

const FIRST_KEY: &str = "example-client-value";
const MANAGEMENT: &str = "example-management-value";
const ETAG: &str = "\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"";

fn serve_mock(handler: impl Fn(&str, &str, &str, &str) -> MockAnswer + Send + 'static) -> MockApp {
    serve_mock_with(
        |config, base| {
            config.cliproxy_url = base;
            config.cliproxy_key = Secret::new(MANAGEMENT);
        },
        handler,
    )
}

fn call(app: &App, path: &str, value: Option<Value>) -> Reply {
    let target = format!("/api/proxy/{path}");
    let route = route(
        if value.is_some() { "POST" } else { "GET" },
        target.split('?').next().unwrap(),
    )
    .unwrap();
    handle(
        app,
        route,
        &target,
        value.unwrap_or_default().to_string().as_bytes(),
        true,
        false,
        None,
    )
}

fn result(reply: Reply) -> Value {
    assert_eq!(
        reply.status,
        200,
        "{}",
        String::from_utf8_lossy(&reply.body)
    );
    serde_json::from_slice(&reply.body).unwrap()
}

#[test]
fn accounts_mask_subscription_identity_and_respect_login_option() {
    let app = serve_mock(|method, path, _, body| match (method, path) {
        ("GET", "/v8/management/credentials") => json_answer(json!({"files":[{
            "auth_index":"fixture-index", "id":"fixture-file.json", "name":"fixture-file.json",
            "provider":"codex", "account_type":"oauth", "email":"person@example.invalid",
            "source":"file", "status":"active", "id_token":{"plan_type":"pro","unused":"opaque-value"},
            "pace":{"demoted":true}
        }]})),
        ("GET", "/v8/management/config?view=console") => {
            (200, "X-HA-Claude-Subscription: false\r\n", "{}".into())
        }
        ("POST", "/v8/management/oauth/auth-url") => {
            let request = serde_json::from_str::<Value>(body).unwrap();
            assert!(matches!(
                request["provider"].as_str(),
                Some("codex" | "claude")
            ));
            assert_eq!(request["is_webui"], false);
            json_answer(
                json!({"url":"https://example.invalid/authorize", "state":"test-state", "ignored":"opaque-value"}),
            )
        }
        ("POST", "/v8/management/oauth/callback") => {
            assert!(body.contains("redirect_url"));
            json_answer(json!({"status":"ok"}))
        }
        ("GET", "/v8/management/oauth/status?state=test-state") => {
            json_answer(json!({"status":"wait"}))
        }
        ("DELETE", "/v8/management/oauth/session?state=test-state") => {
            json_answer(json!({"status":"ok"}))
        }
        ("DELETE", "/v8/management/credentials?name=fixture-file.json") => {
            json_answer(json!({"status":"ok"}))
        }
        _ => (404, "", "{}".into()),
    });
    let output = result(call(&app, "accounts", None));
    assert_ne!(output["accounts"][0]["account"], "person@example.invalid");
    assert_eq!(output["accounts"][0]["plan"], "pro");
    assert_eq!(output["accounts"][0]["demoted"], true);
    assert_eq!(output["accounts"][0]["removable"], true);
    assert!(!output.to_string().contains("fixture-file.json"));
    assert!(!output.to_string().contains("opaque-value"));
    assert!(
        !output["providers"]
            .as_array()
            .unwrap()
            .contains(&json!("claude"))
    );
    assert_eq!(
        call(&app, "oauth/start", Some(json!({"provider":"claude"}))).status,
        403
    );
    assert_eq!(
        result(call(&app, "oauth/start", Some(json!({"provider":"codex"}))))["state"],
        "test-state"
    );
    assert_eq!(
        result(call(
            &app,
            "oauth/status",
            Some(json!({"state":"test-state"}))
        ))["status"],
        "wait"
    );
    assert_eq!(
        result(call(
            &app,
            "oauth/callback",
            Some(json!({"redirect_url":"http://localhost/callback?code=example&state=test-state"}))
        ))["status"],
        "ok"
    );
    assert_eq!(
        result(call(
            &app,
            "oauth/cancel",
            Some(json!({"state":"test-state"}))
        ))["status"],
        "ok"
    );
    assert_eq!(
        result(call(
            &app,
            "accounts/remove",
            Some(json!({"id":"fixture-index"}))
        ))["ok"],
        true
    );
}

#[test]
fn client_keys_are_masked_except_once_and_mutations_use_the_version() {
    let app = serve_mock(|method, path, headers, body| {
        assert!(headers.contains(&format!("authorization: bearer {MANAGEMENT}")));
        match (method, path) {
            ("GET", "/v8/management/config/access") => (
                200,
                "ETag: \"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"\r\n",
                json!({"harness-keys":[{"key":FIRST_KEY,"harness":"codex"}]}).to_string(),
            ),
            ("PUT", "/v8/management/config/access/harness-keys") => {
                assert!(headers.contains(&format!("if-match: {ETAG}")));
                let keys = serde_json::from_str::<Value>(body).unwrap();
                if !keys.as_array().unwrap().is_empty() {
                    assert_eq!(keys[0]["key"], FIRST_KEY);
                    assert_eq!(keys[1]["harness"], "opencode");
                    assert_eq!(keys[1]["key"].as_str().unwrap().len(), 66);
                }
                json_answer(json!({"status":"ok"}))
            }
            _ => (404, "", "{}".into()),
        }
    });
    let list = result(call(&app, "keys", None));
    let id = client_fingerprint(FIRST_KEY).unwrap();
    assert_eq!(list["keys"][0]["id"], id);
    assert_eq!(list["keys"][0]["harness"], "codex");
    assert!(!list.to_string().contains(FIRST_KEY));
    let issued = result(call(
        &app,
        "keys/create",
        Some(json!({"harness":"opencode"})),
    ));
    assert_eq!(issued["key"].as_str().unwrap().len(), 66);
    assert_eq!(
        result(call(&app, "keys/revoke", Some(json!({"id":id}))))["key"],
        Value::Null
    );
}

#[test]
fn config_refuses_unmasked_proxy_views_and_passes_the_revision_on_save() {
    let app = serve_mock(|method, path, headers, body| match (method, path) {
        ("GET", "/v8/management/config.yaml?view=console") => (
            200,
            "ETag: \"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"\r\n",
            "secret-key: private-example".into(),
        ),
        ("GET", "/v8/management/config?view=console") => (
            200,
            "ETag: \"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"\r\nX-HA-Console-Config: masked\r\n",
            r#"{"routing":{}}"#.into(),
        ),
        ("PUT", "/v8/management/config/observability/logs/debug?view=console") => {
            assert!(headers.contains(&format!("if-match: {ETAG}")));
            assert_eq!(body, "true");
            (412, "", r#"{"error":"precondition_failed"}"#.into())
        }
        _ => (404, "", "{}".into()),
    });
    assert_eq!(result(call(&app, "config", None))["version"], ETAG);
    let unmasked = call(&app, "config?format=yaml", None);
    assert_eq!(unmasked.status, 502);
    assert!(!String::from_utf8_lossy(&unmasked.body).contains("private-example"));
    assert_eq!(
        call(
            &app,
            "config/save",
            Some(json!({
                "version": ETAG, "section": "observability/logs/debug", "value": true,
            }))
        )
        .status,
        412
    );
}

#[test]
fn log_tails_filter_level_and_mask_tokens_before_returning() {
    let app = serve_mock(|_, path, _, _| match path {
        "/v8/management/observability/logs?limit=500" => json_answer(json!({"lines":[
            "[demo] [first] [info ] earlier", "[demo] [second] [warn ] Access token: older",
            "[demo] [third] [warn ] Authorization: Bearer simply-private",
            "[demo] [fourth] [warn ] newest api_key=fixture-value",
        ]})),
        "/v8/management/observability/logs/errors" => json_answer(json!({"files":[{
            "name":"error-fixture.log", "size":12, "modified":1
        }]})),
        "/v8/management/observability/logs/errors/error-fixture.log" => (
            200,
            "",
            format!(
                "early\nCookie: session=first-value; second=other-value\nAuthorization: Bearer {MANAGEMENT}\n"
            ),
        ),
        _ => (404, "", "{}".into()),
    });
    let output = result(call(&app, "logs?level=warn&tail=2", None));
    assert_eq!(output["lines"].as_array().unwrap().len(), 2);
    let contents = output.to_string();
    assert!(contents.contains("[masked]") && contents.contains("newest"));
    for excluded in ["info ", "older", "simply-private", "fixture-value"] {
        assert!(!contents.contains(excluded));
    }
    let file = result(call(&app, "logs/error?name=error-fixture.log&tail=2", None));
    assert!(file.to_string().contains("[masked]") && !file.to_string().contains(MANAGEMENT));
    assert!(!file.to_string().contains("early"));
    assert!(!file.to_string().contains("other-value"));
}

#[test]
fn request_tester_uses_the_selected_client_key_and_the_guarded_api_call() {
    let app = serve_mock(|method, path, headers, body| match (method, path) {
        ("GET", "/v8/management/config/access") => {
            json_answer(json!({"harness-keys":[{"key":FIRST_KEY,"harness":"codex"}]}))
        }
        ("POST", "/v1/chat/completions") => {
            assert!(headers.contains(&format!("authorization: bearer {FIRST_KEY}")));
            assert!(!headers.contains(MANAGEMENT));
            assert_eq!(
                serde_json::from_str::<Value>(body).unwrap()["model"],
                "fixture-alias"
            );
            json_answer(
                json!({"model":"fixture-model","choices":[{"message":{"content":format!("Answer {FIRST_KEY}")}}]}),
            )
        }
        ("POST", "/v8/management/requests/api-call") => {
            assert!(headers.contains(&format!("authorization: bearer {MANAGEMENT}")));
            let data: Value = serde_json::from_str(body).unwrap();
            assert_eq!(data["header"]["Authorization"], "Bearer $TOKEN$");
            assert_eq!(data["auth_index"], "fixture-index");
            (
                403,
                "X-CPA-Management-Authenticated: 1\r\n",
                r#"{"error":"outside the credential allowlist"}"#.into(),
            )
        }
        _ => (404, "", "{}".into()),
    });
    let model = result(call(
        &app,
        "test/model",
        Some(json!({
            "key": client_fingerprint(FIRST_KEY).unwrap(), "model": "fixture-alias", "prompt": "Test"
        })),
    ));
    assert_eq!(model["model"], "fixture-model");
    assert_eq!(model["harness"], "codex");
    assert_eq!(model["preview"], "Answer [masked]");
    let upstream = result(call(
        &app,
        "test/upstream",
        Some(json!({
            "credential": "fixture-index", "url": "https://example.invalid/v1/models", "method": "GET"
        })),
    ));
    assert_eq!(upstream["status"], 403);
    assert!(upstream["preview"].as_str().unwrap().contains("allowlist"));
    assert!(
        app.proxy().stopped().is_none(),
        "an allowlist refusal does not invalidate the management key"
    );
}
