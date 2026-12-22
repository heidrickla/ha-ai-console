//! A stand-in upstream on 127.0.0.1 for the forwarding tests: each request's method, target,
//! lowercased headers and body go to a handler, whose answer is written back.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::ops::Deref;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use serde_json::Value;

use crate::app::{App, Config};

/// Status, extra header lines (each ending in CRLF) and body.
pub type MockAnswer = (u16, &'static str, String);

pub struct MockApp {
    app: App,
    scratch: PathBuf,
}

impl Deref for MockApp {
    type Target = App;
    fn deref(&self) -> &App {
        &self.app
    }
}

impl Drop for MockApp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.scratch);
    }
}

pub fn json_answer(value: Value) -> MockAnswer {
    (200, "", value.to_string())
}

/// An app whose config `point` aims at the stand-in, given its base URL.
pub fn serve_mock_with(
    point: impl FnOnce(&mut Config, String),
    handler: impl Fn(&str, &str, &str, &str) -> MockAnswer + Send + 'static,
) -> MockApp {
    serve(point, move |conn| answer(conn, &handler))
}

/// A mock that can answer a pull while page connections remain in flight.
pub fn serve_mock_parallel_with(
    point: impl FnOnce(&mut Config, String),
    handler: impl Fn(&str, &str, &str, &str) -> MockAnswer + Send + Sync + 'static,
) -> MockApp {
    let handler = Arc::new(handler);
    serve(point, move |conn| {
        let handler = handler.clone();
        std::thread::spawn(move || answer(conn, &*handler));
    })
}

fn serve(
    point: impl FnOnce(&mut Config, String),
    accept: impl Fn(TcpStream) + Send + 'static,
) -> MockApp {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    static SEQUENCE: AtomicUsize = AtomicUsize::new(0);
    let scratch = std::env::temp_dir().join(format!(
        "ai-console-upstream-{}-{}",
        std::process::id(),
        SEQUENCE.fetch_add(1, Ordering::Relaxed)
    ));
    let mut config = Config::new(scratch.clone(), vec![], String::new());
    point(
        &mut config,
        format!("http://{}", listener.local_addr().unwrap()),
    );
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            accept(conn.unwrap());
        }
    });
    MockApp {
        app: App::new(config, Arc::new(|| 0)),
        scratch,
    }
}

fn answer(mut conn: TcpStream, handler: impl Fn(&str, &str, &str, &str) -> MockAnswer) {
    conn.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
    let mut reader = BufReader::new(&mut conn);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let mut headers = String::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
            break;
        }
        headers.push_str(&line);
    }
    let headers = headers.to_ascii_lowercase();
    let length = headers
        .lines()
        .find_map(|s| s.strip_prefix("content-length:"))
        .and_then(|s| s.trim().parse::<usize>().ok())
        .unwrap_or_default();
    let mut data = vec![0; length];
    reader.read_exact(&mut data).unwrap();
    let mut words = line.split_ascii_whitespace();
    let (verb, path) = (words.next().unwrap(), words.next().unwrap());
    let (status, extra, body) = handler(verb, path, &headers, std::str::from_utf8(&data).unwrap());
    write!(
        conn,
        "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n{extra}\r\n{body}",
        body.len()
    )
    .unwrap();
}
