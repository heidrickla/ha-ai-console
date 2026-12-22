//! The page, composed once from its embedded sources into one document, and the two shared theme
//! files it links by relative URL (so Home Assistant ingress keeps working).

use sha2::{Digest, Sha256};
use std::sync::LazyLock;

const HTML: &str = include_str!("web/index.html");
const CSS: &str = include_str!("web/style.css");
const MANAGE: &str = include_str!("web/management.js");
const REVIEWS: &str = include_str!("web/reviews.js");
const ORACLE: &str = include_str!("web/oracle.js");
const PROCEDURE: &str = include_str!("web/procedure.js");
const SETUP: &str = include_str!("web/setup.js");
const JS: &str = include_str!("web/app.js");
const THEME_CSS: &str = include_str!("web/airgap-theme/theme.css");
const THEME_JS: &str = include_str!("web/airgap-theme/theme.js");

/// Every embedded web asset: the build id is their hash.
pub const ASSETS: [&str; 10] = [
    HTML, CSS, MANAGE, REVIEWS, ORACLE, PROCEDURE, SETUP, JS, THEME_CSS, THEME_JS,
];

/// The first 12 hex digits of the SHA-256 of the assets, each prefixed by its length.
pub fn build_of(assets: &[&str]) -> String {
    let mut h = Sha256::new();
    for a in assets {
        h.update((a.len() as u64).to_le_bytes());
        h.update(a.as_bytes());
    }
    h.finalize()[..6]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// The build this binary serves, in the page and in `/api/feeds`: an open page that reads another
/// one is running old code and reloads.
pub fn build_id() -> &'static str {
    static ID: LazyLock<String> = LazyLock::new(|| build_of(&ASSETS));
    &ID
}

pub fn page() -> String {
    HTML.replace("/*BUILD*/", build_id())
        .replace("/*STYLE*/", CSS)
        .replace(
            "/*SCRIPT*/",
            &JS.replace("/*MANAGEMENT*/", MANAGE)
                .replace("/*REVIEWS*/", REVIEWS)
                .replace("/*ORACLE*/", ORACLE)
                .replace("/*PROCEDURE*/", PROCEDURE)
                .replace("/*SETUP*/", SETUP),
        )
}

/// The vendored theme file at a request path: its content type and text.
pub fn theme_asset(path: &str) -> Option<(&'static str, &'static str)> {
    match path {
        "/airgap-theme/theme.css" => Some(("text/css; charset=utf-8", THEME_CSS)),
        "/airgap-theme/theme.js" => Some(("text/javascript; charset=utf-8", THEME_JS)),
        _ => None,
    }
}
