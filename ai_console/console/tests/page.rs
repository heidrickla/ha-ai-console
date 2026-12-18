mod common;
use ai_console::page::{ASSETS, build_id, build_of, page, theme_asset};
use common::*;

#[test]
fn the_page_is_one_document_with_its_style_and_script_inline() {
    let p = page();
    assert!(p.starts_with("<!doctype html>"));
    assert!(p.contains("<style>") && p.contains("<script>"));
    assert!(
        !p.contains("/*STYLE*/") && !p.contains("/*SCRIPT*/"),
        "placeholders replaced"
    );
    for tab in ["usage", "plans", "routes", "providers"] {
        assert!(p.contains(&format!("data-tab=\"{tab}\"")), "tab {tab}");
    }
    assert!(p.contains("data-theme=\"dark\""), "dark by default");
}

#[test]
fn the_page_links_the_shared_theme_ahead_of_its_own_style() {
    let p = page();
    let theme = p
        .find("href=\"airgap-theme/theme.css\"")
        .expect("theme link");
    assert!(theme < p.find("<style>").unwrap(), "theme before own css");
    assert!(p.contains("src=\"airgap-theme/theme.js\""));
    assert!(p.contains("data-theme-toggle"), "the toggle is the theme's");
    for path in ["/airgap-theme/theme.css", "/airgap-theme/theme.js"] {
        let (_, text) = theme_asset(path).expect(path);
        assert!(
            text.starts_with("/* airgap-theme 1."),
            "{path} carries the version header"
        );
    }
    assert!(theme_asset("/airgap-theme/other.css").is_none());
}

#[test]
fn the_page_reaches_nothing_outside_itself() {
    // The SVG namespace is an identifier, not a request.
    let p = page().replace("http://www.w3.org/2000/svg", "");
    assert!(
        !p.contains("https://") && !p.contains("http://"),
        "no external URL"
    );
    for bad in ["src=\"/", "href=\"/", "fetch('/", "fetch(\"/", "url(/"] {
        assert!(!p.contains(bad), "absolute URL {bad}");
    }
    assert!(p.contains("api/feeds"), "relative feed URL");
}

#[test]
fn get_root_serves_the_page_and_unknown_paths_404() {
    let r = rig("page");
    let reply = get(&r, "/");
    assert_eq!(reply.status, 200);
    assert!(reply.content_type.starts_with("text/html"));
    assert_eq!(text(&reply), page());
    assert_eq!(get(&r, "/index.html").status, 404);
    let css = get(&r, "/airgap-theme/theme.css");
    assert_eq!(css.status, 200);
    assert!(css.content_type.starts_with("text/css"));
    let js = get(&r, "/airgap-theme/theme.js");
    assert_eq!(js.status, 200);
    assert!(js.content_type.starts_with("text/javascript"));
    assert_eq!(get(&r, "/airgap-theme/missing.css").status, 404);
    assert_eq!(get(&r, "/healthz").status, 200);
    assert_eq!(r.app.handle("GET", "/?ingress=1", None, b"").status, 200);
}

#[test]
fn health_reports_the_contract_without_a_token_and_matches_config_yaml() {
    let r = rig("health");
    let reply = get(&r, "/health");
    assert_eq!(reply.status, 200);
    assert!(reply.content_type.starts_with("application/json"));
    let doc: serde_json::Value = serde_json::from_slice(&reply.body).unwrap();
    assert_eq!(doc["ready"], true);
    assert!(doc["schema"].is_null());
    let version = doc["version"].as_str().unwrap();
    let config = include_str!("../../config.yaml");
    assert!(
        config
            .lines()
            .any(|l| l == format!("version: \"{version}\"")),
        "/health version {version} must equal config.yaml"
    );
    assert_eq!(get(&r, "/healthz").status, 200);
}

#[test]
fn the_panel_and_the_page_are_titled_ai_console() {
    let config = include_str!("../../config.yaml");
    assert!(
        config.lines().any(|l| l == "panel_title: AI Console"),
        "the sidebar panel reads AI Console"
    );
    let p = page();
    assert!(p.contains("<title>AI Console</title>"), "the page title");
    assert!(
        p.contains("<h1 class=\"logo\">AI Console</h1>"),
        "the header"
    );
    assert!(!p.contains("AI usage through"), "no old name in messages");
}

/// One tab of the page's navigation as its markup gives it: id and its pages as (view, hash slug).
struct Tab {
    id: String,
    pages: Vec<(String, String)>,
}

fn tabs(p: &str) -> Vec<Tab> {
    let nav =
        regex::Regex::new(r#"(?s)<nav class="subtabs"[^>]*?data-subnav="([^"]+)"(.*?)</nav>"#)
            .unwrap();
    let page = regex::Regex::new(r#"data-tab="([^"]+)" data-slug="([^"]+)""#).unwrap();
    nav.captures_iter(p)
        .map(|c| Tab {
            id: c[1].to_string(),
            pages: page
                .captures_iter(&c[2])
                .map(|x| (x[1].to_string(), x[2].to_string()))
                .collect(),
        })
        .collect()
}

/// One feed's cadence: (feed, from, every, late after, reading stale after, what an error means).
/// The tabs are not here: the page derives them from its pages' declarations, and the page check
/// compares them with the Tabs column.
type Cadence = (String, String, u64, u64, Option<u64>, String);

/// The page's SOURCES table, one line per feed.
fn page_cadence(p: &str) -> Vec<Cadence> {
    let line = regex::Regex::new(
        r"(?m)^  '?([\w-]+)'?: \{ name: '[^']+', short: '[^']+', from: '([^']+)', every: (\d+), late: (\d+), reading: (\d+|null), error: '(\w+)' \},$",
    )
    .unwrap();
    line.captures_iter(p)
        .map(|c| {
            (
                c[1].into(),
                c[2].into(),
                c[3].parse().unwrap(),
                c[4].parse().unwrap(),
                c[5].parse().ok(),
                c[6].into(),
            )
        })
        .collect()
}

/// The Cadence table of docs/feeds.md.
fn doc_cadence() -> Vec<Cadence> {
    let doc = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../docs/feeds.md"))
        .unwrap();
    let table = doc
        .split("\n## Cadence\n")
        .nth(1)
        .expect("docs/feeds.md has a Cadence section");
    let table = table.split("\n## ").next().unwrap();
    table
        .lines()
        .filter(|l| l.starts_with("| ") && !l.starts_with("| Feed") && !l.starts_with("| ---"))
        .map(|l| {
            let c: Vec<&str> = l
                .split(" | ")
                .map(|x| x.trim_matches(|ch| ch == '|' || ch == ' '))
                .collect();
            let reading = (c[4] != "none").then(|| c[4].parse().unwrap());
            (
                c[0].into(),
                c[1].into(),
                c[2].parse().unwrap(),
                c[3].parse().unwrap(),
                reading,
                c[5].into(),
            )
        })
        .collect()
}

#[test]
fn one_navigation_bar_of_six_tabs_with_no_overview_page() {
    let p = page();
    let main = regex::Regex::new(r#"data-main="([^"]+)""#).unwrap();
    // Limit markup checks to the header. The inline CSS also contains navigation selectors.
    let header = p
        .split_once("<header ")
        .unwrap()
        .1
        .split_once("</header>")
        .unwrap()
        .0;
    let mains: Vec<&str> = main
        .captures_iter(header)
        .map(|c| c.get(1).unwrap().as_str())
        .collect();
    assert_eq!(
        mains,
        [
            "projects",
            "usage",
            "proxy",
            "providers",
            "security",
            "health"
        ]
    );
    assert_eq!(p.matches("<nav class=\"tabs\"").count(), 1, "one tab row");
    let tabs = tabs(&p);
    assert_eq!(
        tabs.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
        mains,
        "each tab has its row of pages, in the tab order"
    );
    for t in &tabs {
        // A tab opens on its first page; an old main/overview hash lands there too.
        assert!(
            t.pages
                .iter()
                .all(|(tab, slug)| !tab.ends_with("-overview") && slug != "overview"),
            "{} has no Overview page",
            t.id
        );
        assert!(t.pages.len() >= 2, "{} has a row of pages", t.id);
        let mut slugs: Vec<&str> = t.pages.iter().map(|(_, s)| s.as_str()).collect();
        slugs.sort_unstable();
        slugs.dedup();
        assert_eq!(slugs.len(), t.pages.len(), "{}: one hash per page", t.id);
    }
    // The pages are an underlined row under the header, not a second framed row inside it.
    assert!(!header.contains("data-subnav="));
}

#[test]
fn the_original_views_have_one_home_and_reviews_are_inside_security_watch() {
    // Security Watch now hosts both the advisories and the old Reviews view.
    let old = [
        "projects",
        "questions",
        "usage",
        "plans",
        "routes",
        "providers",
        "quota",
        "proxy-usage",
        "accounts",
        "client-keys",
        "config",
        "logs",
        "request-tester",
        "review-learnings",
        "review-rules",
        "review-security",
        "review-scanners",
    ];
    let p = page();
    let tabs = tabs(&p);
    let security = tabs.iter().find(|t| t.id == "security").unwrap();
    assert_eq!(
        security.pages[0],
        ("review-security".into(), "watch".into())
    );
    assert!(p.contains("security/pushes") && p.contains("review-recent"));
    let views: Vec<&str> = tabs
        .iter()
        .flat_map(|t| t.pages.iter().map(|(v, _)| v.as_str()))
        .collect();
    for v in old {
        assert_eq!(
            views.iter().filter(|x| **x == v).count(),
            1,
            "{v} is on exactly one tab"
        );
    }
    assert!(!views.contains(&"reviews"), "no duplicate reviews screen");
    // The Plans page's harness and drift cards and the config's API keys became pages of their own.
    for v in ["harness", "drift", "api-keys"] {
        assert!(views.contains(&v), "{v}");
    }
    let mut unique = views.clone();
    unique.sort_unstable();
    unique.dedup();
    assert_eq!(unique.len(), views.len(), "no view on two tabs");
}

#[test]
fn the_page_cadence_table_is_the_one_in_feeds_md_and_covers_every_served_feed() {
    let p = page();
    let page = page_cadence(&p);
    let doc = doc_cadence();
    assert!(!doc.is_empty(), "the Cadence table has rows");
    assert_eq!(
        page, doc,
        "SOURCES in app.js against the Cadence table of docs/feeds.md"
    );
    let r = rig("page-sources");
    let feeds = json(&get(&r, "/api/feeds"));
    let mut served: Vec<&str> = feeds["feeds"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    let mut listed: Vec<&str> = doc.iter().map(|c| c.0.as_str()).collect();
    served.sort_unstable();
    listed.sort_unstable();
    assert_eq!(listed, served, "one row per feed the console serves");
    for (feed, _, every, late, reading, error) in &doc {
        assert!(late >= every, "{feed} reads late no sooner than it is due");
        assert!(
            reading.is_none_or(|r| r >= *late),
            "{feed}: a reading is stale no sooner than its feed is late"
        );
        assert!(error == "source" || error == "save", "{feed}: {error}");
    }
}

#[test]
fn the_page_and_the_feeds_name_one_build_that_follows_every_asset() {
    let id = build_id();
    assert!(
        id.len() == 12 && id.bytes().all(|b| b.is_ascii_hexdigit()),
        "a short hex id: {id}"
    );
    assert!(
        page().contains(&format!("data-build=\"{id}\"")),
        "the page carries its own build"
    );
    let r = rig("build");
    assert_eq!(
        json(&get(&r, "/api/feeds"))["build"],
        id,
        "the feeds name it"
    );
    assert_eq!(build_of(&ASSETS), id, "the id is the embedded assets' hash");
    for i in 0..ASSETS.len() {
        let edited = format!("{} ", ASSETS[i]);
        let mut changed = ASSETS;
        changed[i] = &edited;
        assert_ne!(build_of(&changed), id, "asset {i} changes the build");
    }
}
