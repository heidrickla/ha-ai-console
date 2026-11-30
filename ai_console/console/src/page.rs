//! The page, composed once from its embedded sources into one document, and the two shared theme
//! files it links by relative URL (so Home Assistant ingress keeps working).

const HTML: &str = include_str!("web/index.html");
const CSS: &str = include_str!("web/style.css");
const MANAGE: &str = include_str!("web/management.js");
const REVIEWS: &str = include_str!("web/reviews.js");
const ORACLE: &str = include_str!("web/oracle.js");
const JS: &str = include_str!("web/app.js");
const THEME_CSS: &str = include_str!("web/airgap-theme/theme.css");
const THEME_JS: &str = include_str!("web/airgap-theme/theme.js");

pub fn page() -> String {
    HTML.replace("/*STYLE*/", CSS).replace(
        "/*SCRIPT*/",
        &JS.replace("/*MANAGEMENT*/", MANAGE)
            .replace("/*REVIEWS*/", REVIEWS)
            .replace("/*ORACLE*/", ORACLE),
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
