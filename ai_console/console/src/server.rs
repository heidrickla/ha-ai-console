//! The HTTP side on hyper 1.x (HTTP/1 only) over tokio: one request per connection, every phase under
//! a deadline, and the source and size refusals answered from the parsed head before the body is polled.

use std::io;
use std::net::{IpAddr, TcpListener};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::thread::JoinHandle;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::header::{AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, HeaderValue, TRANSFER_ENCODING};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{HeaderMap, Request, Response};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::json;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::Semaphore;

use crate::app::{App, CHECK_USER_TESTS_ONLY, MAX_BODY, Reply};
use crate::management;
use crate::oracle::{self, Action as OracleAction, Sender as OracleSender};
use crate::procedure::{self, Action as ProcedureAction};
use crate::reviews;
use crate::setup::{self, Action as SetupAction, Admin, INGRESS_GATEWAY};

const CSP: &str = "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'";
/// The request line and all headers together; hyper answers 431 beyond it.
const MAX_HEAD: usize = 16 * 1024;
const MAX_HEADERS: usize = 64;
/// Connections held at once; one over the cap is closed unanswered.
const MAX_CONNECTIONS: usize = 4096;

#[derive(Clone)]
pub struct ServerConfig {
    /// The whole request line and headers must arrive within this.
    pub head_timeout: Duration,
    /// The whole body must arrive within this.
    pub body_timeout: Duration,
}

impl Default for ServerConfig {
    fn default() -> Self {
        ServerConfig {
            head_timeout: Duration::from_secs(5),
            body_timeout: Duration::from_secs(30),
        }
    }
}

/// Reads the connection, and turns a line feed that no carriage return precedes into a control byte
/// until the end of the head, so hyper refuses the request instead of reading it differently from a
/// proxy in front. The body is passed through untouched.
struct HeadGuard {
    inner: TcpStream,
    in_head: bool,
    prev: u8,
    tail: [u8; 4],
}

impl AsyncRead for HeadGuard {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let start = buf.filled().len();
        let polled = Pin::new(&mut self.inner).poll_read(cx, buf);
        if !matches!(polled, Poll::Ready(Ok(()))) || !self.in_head {
            return polled;
        }
        let this = &mut *self;
        for b in &mut buf.filled_mut()[start..] {
            if !this.in_head {
                break;
            }
            if *b == b'\n' && this.prev != b'\r' {
                *b = 1;
            }
            this.prev = *b;
            this.tail = [this.tail[1], this.tail[2], this.tail[3], *b];
            if &this.tail == b"\r\n\r\n" {
                this.in_head = false;
            }
        }
        polled
    }
}

impl AsyncWrite for HeadGuard {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        b: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, b)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// Run the server on its own thread; the handle ends only if the runtime or the listener fails.
pub fn spawn(app: Arc<App>, listener: TcpListener, cfg: ServerConfig) -> JoinHandle<()> {
    std::thread::spawn(move || {
        let rt = match tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .max_blocking_threads(16)
            .enable_all()
            .build()
        {
            Ok(rt) => rt,
            Err(e) => return eprintln!("ai-console: cannot start the runtime: {e}"),
        };
        rt.block_on(accept_loop(app, listener, cfg));
    })
}

async fn accept_loop(app: Arc<App>, listener: TcpListener, cfg: ServerConfig) {
    let listener = match listener
        .set_nonblocking(true)
        .and_then(|()| tokio::net::TcpListener::from_std(listener))
    {
        Ok(l) => l,
        Err(e) => return eprintln!("ai-console: cannot use the listener: {e}"),
    };
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(a) => a,
            Err(e) => {
                eprintln!("ai-console: accept failed: {e}");
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        let Ok(slot) = slots.clone().try_acquire_owned() else {
            continue;
        };
        let (app, cfg) = (app.clone(), cfg.clone());
        tokio::spawn(async move {
            // Head, body and the answer each have a deadline of their own; this one ends what is left.
            let whole = cfg.head_timeout + cfg.body_timeout + Duration::from_secs(15);
            let _ = tokio::time::timeout(whole, serve(app, stream, peer.ip(), cfg)).await;
            drop(slot);
        });
    }
}

async fn serve(app: Arc<App>, stream: TcpStream, remote: IpAddr, cfg: ServerConfig) {
    let io = TokioIo::new(HeadGuard {
        inner: stream,
        in_head: true,
        prev: 0,
        tail: [0; 4],
    });
    let service = service_fn(move |req| {
        let (app, body_timeout) = (app.clone(), cfg.body_timeout);
        async move { Ok::<_, std::convert::Infallible>(answer(app, req, remote, body_timeout).await) }
    });
    let mut conn = http1::Builder::new();
    conn.timer(TokioTimer::new())
        .header_read_timeout(cfg.head_timeout)
        .keep_alive(false)
        .max_buf_size(MAX_HEAD)
        .max_headers(MAX_HEADERS);
    let _ = conn.serve_connection(io, service).await;
}

fn reason(status: u16) -> &'static str {
    match status {
        400 => "Bad Request",
        408 => "Request Timeout",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        500 => "Internal Server Error",
        _ => "Error",
    }
}

fn response(reply: Reply) -> Response<Full<Bytes>> {
    let mut r = Response::new(Full::new(Bytes::from(reply.body)));
    *r.status_mut() = hyper::StatusCode::from_u16(reply.status)
        .unwrap_or(hyper::StatusCode::INTERNAL_SERVER_ERROR);
    let h = r.headers_mut();
    h.insert("content-type", HeaderValue::from_static(reply.content_type));
    h.insert("cache-control", HeaderValue::from_static("no-store"));
    h.insert("content-security-policy", HeaderValue::from_static(CSP));
    h.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    r
}

fn plain(status: u16) -> Response<Full<Bytes>> {
    response(Reply {
        status,
        content_type: "text/plain",
        body: format!("{status} {}\n", reason(status)).into_bytes(),
    })
}

/// The declared body length, None when absent, unparsable or sent chunked.
fn declared_length(headers: &HeaderMap) -> Option<usize> {
    if headers.contains_key(TRANSFER_ENCODING) {
        return None;
    }
    headers.get(CONTENT_LENGTH)?.to_str().ok()?.parse().ok()
}

fn ingress(remote: IpAddr, headers: &HeaderMap) -> bool {
    remote == INGRESS_GATEWAY
        && headers
            .get("x-ingress-path")
            .and_then(|v| v.to_str().ok())
            .and_then(|p| p.strip_prefix("/api/hassio_ingress/"))
            .is_some_and(|p| !p.trim_matches('/').is_empty())
        && headers
            .get("x-forwarded-for")
            .is_some_and(|v| !v.is_empty())
}

// Identity is presentation only and uses the same trusted ingress boundary as writes.
fn ingress_display_name(remote: IpAddr, headers: &HeaderMap) -> Option<String> {
    ingress(remote, headers).then_some(())?;
    std::str::from_utf8(headers.get("x-remote-user-display-name")?.as_bytes())
        .ok()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

const SERVICE_TOKEN_REQUIRED: &str =
    "A service token is required: Authorization: Bearer <token> from service_tokens";

const OWNER_REQUIRED: &str = "Only the owner can change procedures. Set owner_user_id in the add-on options to your Home Assistant user id.";

/// The Home Assistant user behind an ingress request. Trusted only on a request that passed
/// `ingress`, which the callers check first: any other peer can send the header.
fn ingress_user_id(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("x-remote-user-id")?
        .to_str()
        .ok()
        .map(str::trim)
}

/// What the Supervisor says of the user's groups. Only `ingress` requests can be administrators.
fn admin(ingress: bool, headers: &HeaderMap) -> Admin {
    match headers
        .get("x-remote-user-groups")
        .and_then(|v| v.to_str().ok())
    {
        _ if !ingress => Admin::No,
        None => Admin::Unknown,
        Some(groups) if groups.split(',').any(|g| g.trim() == "system-admin") => Admin::Yes,
        Some(_) => Admin::No,
    }
}

fn ingress_write_head(limit: usize, writable: bool, headers: &HeaderMap) -> Result<(), Reply> {
    if !writable {
        return Err(Reply::json(
            403,
            &json!({"error": management::INGRESS_REQUIRED}),
        ));
    }
    let json_type = headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json"));
    if !json_type {
        return Err(Reply::json(
            415,
            &json!({"error": "Content-Type must be application/json"}),
        ));
    }
    match declared_length(headers) {
        None => Err(Reply::json(
            411,
            &json!({"error": "Content-Length is required"}),
        )),
        Some(n) if n > limit => Err(Reply::json(
            413,
            &json!({"error": "Request body is too large"}),
        )),
        Some(_) => Ok(()),
    }
}

async fn answer(
    app: Arc<App>,
    req: Request<Incoming>,
    remote: IpAddr,
    body_timeout: Duration,
) -> Response<Full<Bytes>> {
    let method = req.method().as_str().to_string();
    let target = req
        .uri()
        .path_and_query()
        .map_or("/", |p| p.as_str())
        .to_string();
    let writable = ingress(remote, req.headers());
    let display_name = ingress_display_name(remote, req.headers());
    let ha_user = ingress_user_id(req.headers()).map(str::to_owned);
    let route = management::route(&method, req.uri().path());
    let oracle = OracleAction::route(&method, req.uri().path());
    let review = reviews::route(&method, req.uri().path());
    let procedure = ProcedureAction::route(&method, req.uri().path());
    let first_run = SetupAction::route(&method, req.uri().path());
    let admin = admin(writable, req.headers());
    // A service route is authorized by its token alone; ingress grants it nothing.
    let service = match oracle.filter(|action| action.by_service()) {
        Some(_) => {
            let authorization = req
                .headers()
                .get(AUTHORIZATION)
                .and_then(|v| v.to_str().ok());
            match app.service(authorization) {
                Some(name) => Some(name),
                None => {
                    return response(Reply::json(401, &json!({"error": SERVICE_TOKEN_REQUIRED})));
                }
            }
        }
        None => None,
    };
    let route_limit = route
        .map(|r| r.body_limit)
        .or(oracle.map(|_| oracle::BODY_LIMIT))
        .or(review.map(|r| r.body_limit))
        .or(procedure.map(|_| procedure::BODY_LIMIT))
        .or(first_run.map(SetupAction::body_limit));
    if let Some(limit) = route_limit {
        if limit > 0
            && let Err(refusal) =
                ingress_write_head(limit, writable || service.is_some(), req.headers())
        {
            return response(refusal);
        }
        let user = ingress_user_id(req.headers());
        if service.is_some() {
            // A service is no Home Assistant user: the owner and check-user rules do not apply.
        } else if limit > 0 && app.is_check_user(user) {
            // The op of an act is in its body, so procedure_write refuses a check user's other ops.
            if !matches!(procedure, Some(ProcedureAction::Act)) {
                return response(Reply::json(403, &json!({"error": CHECK_USER_TESTS_ONLY})));
            }
        } else if procedure.is_some() && !app.is_owner(user) {
            return response(Reply::json(403, &json!({"error": OWNER_REQUIRED})));
        } else if limit > 0
            && first_run.is_some()
            && let Some(refusal) = setup::refusal(&app, admin)
        {
            return response(refusal);
        }
    } else {
        let length = if method == "POST" {
            declared_length(req.headers())
        } else {
            Some(0)
        };
        let (app, method, target) = (app.clone(), method.clone(), target.clone());
        match tokio::task::spawn_blocking(move || {
            app.precheck(&method, &target, Some(remote), length)
        })
        .await
        {
            Ok(Some(refusal)) => return response(refusal),
            Err(_) => return plain(500),
            Ok(None) => {}
        }
    }
    let mut body = Bytes::new();
    let limit = route_limit.unwrap_or(if method == "POST" { MAX_BODY } else { 0 });
    if limit > 0 {
        let limited = Limited::new(req.into_body(), limit);
        match tokio::time::timeout(body_timeout, limited.collect()).await {
            Ok(Ok(all)) => body = all.to_bytes(),
            Ok(Err(e))
                if e.downcast_ref::<http_body_util::LengthLimitError>()
                    .is_some() =>
            {
                return plain(413);
            }
            Ok(Err(_)) => return plain(400),
            Err(_) => return plain(408),
        }
    }
    let handled = tokio::task::spawn_blocking(move || {
        if let Some(route) = route {
            management::handle(
                &app,
                route,
                &target,
                &body,
                writable,
                writable && app.is_owner(ha_user.as_deref()),
                display_name.as_deref(),
            )
        } else if let Some(action) = oracle {
            let sender = service
                .as_deref()
                .map_or(OracleSender::Owner, OracleSender::Service);
            app.oracle_write(action, sender, &body)
        } else if let Some(action) = procedure {
            app.procedure_write(action, ha_user.as_deref().unwrap_or_default(), &body)
        } else if let Some(action) = first_run {
            setup::handle(
                &app,
                action,
                admin,
                ha_user.as_deref().unwrap_or_default(),
                &body,
            )
        } else if let Some(review) = review {
            reviews::handle(&app, review, &target, &body)
        } else {
            app.handle(&method, &target, Some(remote), &body)
        }
    })
    .await;
    match handled {
        Ok(reply) => response(reply),
        Err(_) => plain(500),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{Ipv4Addr, TcpStream};

    use crate::app::Config;

    #[test]
    fn display_names_follow_the_ingress_boundary_per_request() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-ingress-path",
            "/api/hassio_ingress/example".parse().unwrap(),
        );
        headers.insert("x-forwarded-for", "192.0.2.20".parse().unwrap());
        let gateway = IpAddr::V4(INGRESS_GATEWAY);
        let lan = IpAddr::V4(Ipv4Addr::LOCALHOST);
        for name in ["Alex Chen", "Zoë Rivera"] {
            headers.insert("x-remote-user-display-name", name.parse().unwrap());
            assert_eq!(
                ingress_display_name(gateway, &headers).as_deref(),
                Some(name)
            );
            assert_eq!(ingress_display_name(lan, &headers), None);
        }
        headers.remove("x-remote-user-display-name");
        headers.insert("x-remote-user-name", "username-only".parse().unwrap());
        assert_eq!(ingress_display_name(gateway, &headers), None);
        assert!(
            ingress(gateway, &headers),
            "identity grants no write authority"
        );
        headers.insert("x-remote-user-display-name", "  ".parse().unwrap());
        assert_eq!(ingress_display_name(gateway, &headers), None);
        headers.insert("x-remote-user-display-name", "Alex".parse().unwrap());
        headers.remove("x-ingress-path");
        assert_eq!(ingress_display_name(gateway, &headers), None);
        headers.insert(
            "x-ingress-path",
            "/api/hassio_ingress/example".parse().unwrap(),
        );
        headers.remove("x-forwarded-for");
        assert_eq!(ingress_display_name(gateway, &headers), None);
    }

    #[test]
    fn ingress_write_authority_covers_every_write_route() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-ingress-path",
            "/api/hassio_ingress/example".parse().unwrap(),
        );
        headers.insert("x-forwarded-for", "192.0.2.20".parse().unwrap());
        headers.insert(
            CONTENT_TYPE,
            "application/json; charset=utf-8".parse().unwrap(),
        );
        headers.insert(CONTENT_LENGTH, "2".parse().unwrap());
        let lan = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let gateway = IpAddr::V4(INGRESS_GATEWAY);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let data =
            std::env::temp_dir().join(format!("ai-console-ingress-test-{}", std::process::id()));
        let app = App::new(Config::new(data, vec![], String::new()), Arc::new(|| 0));
        spawn(Arc::new(app), listener, ServerConfig::default());
        let routes = management::ROUTES
            .iter()
            .filter(|r| r.is_write())
            .map(|r| ("POST", r.path.to_string(), r.body_limit))
            .chain(
                ["/api/oracle/answer", "/api/oracle/control"]
                    .map(|p| ("POST", p.to_string(), oracle::BODY_LIMIT)),
            )
            .chain(
                reviews::ROUTES
                    .iter()
                    .filter(|r| r.body_limit > 0)
                    .map(|r| {
                        (
                            r.method,
                            format!("/api/reviews/{}", reviews::sample(r)),
                            r.body_limit,
                        )
                    }),
            );
        for (method, path, limit) in routes {
            assert_eq!(
                ingress_write_head(limit, ingress(lan, &headers), &headers)
                    .err()
                    .unwrap()
                    .status,
                403,
                "{}",
                path
            );
            assert!(
                ingress_write_head(limit, ingress(gateway, &headers), &headers).is_ok(),
                "{}",
                path
            );
            let mut wire = TcpStream::connect(address).unwrap();
            wire.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            write!(wire, "{method} {path} HTTP/1.1\r\nHost: example.invalid\r\nX-Ingress-Path: /api/hassio_ingress/example\r\nX-Forwarded-For: 192.0.2.20\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{{}}").unwrap();
            let mut answer = String::new();
            wire.read_to_string(&mut answer).unwrap();
            assert!(answer.starts_with("HTTP/1.1 403 "), "{path}: {answer}");
        }
        headers.remove("x-forwarded-for");
        assert!(!ingress(gateway, &headers));
        headers.insert("x-forwarded-for", "192.0.2.20".parse().unwrap());
        headers.remove("x-ingress-path");
        assert!(!ingress(gateway, &headers));
    }

    #[test]
    fn proxy_writes_refuse_other_media_and_oversized_bodies() {
        let route = management::route("POST", "/api/proxy/refresh").unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, "application/jsonp".parse().unwrap());
        assert_eq!(
            ingress_write_head(route.body_limit, true, &headers)
                .err()
                .unwrap()
                .status,
            415
        );
        headers.insert(CONTENT_TYPE, "application/json".parse().unwrap());
        assert_eq!(
            ingress_write_head(route.body_limit, true, &headers)
                .err()
                .unwrap()
                .status,
            411
        );
        headers.insert(CONTENT_LENGTH, "4097".parse().unwrap());
        assert_eq!(
            ingress_write_head(route.body_limit, true, &headers)
                .err()
                .unwrap()
                .status,
            413
        );
    }
}

#[cfg(test)]
mod oracle_tests;

#[cfg(test)]
mod procedure_tests;

#[cfg(test)]
mod setup_tests;
