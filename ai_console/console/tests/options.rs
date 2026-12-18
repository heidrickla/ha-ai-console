use ai_console::options::parse;

#[test]
fn a_missing_options_file_accepts_no_push_and_pulls_no_router() {
    let o = parse(None, "").unwrap();
    assert!(o.push_sources.is_empty());
    assert!(o.router_url.is_empty());
    let o = parse(Some(r#"{"push_sources":[],"router_url":""}"#), "").unwrap();
    assert!(o.push_sources.is_empty() && o.router_url.is_empty());
}

#[test]
fn listed_sources_and_a_trailing_slash_are_normalized() {
    let o = parse(
        Some(r#"{"push_sources":["10.0.0.1","::1"],"router_url":"http://r:1/"}"#),
        "127.0.0.1, ",
    )
    .unwrap();
    assert_eq!(o.push_sources.len(), 3);
    assert_eq!(o.router_url, "http://r:1");
}

#[test]
fn an_entry_that_is_not_an_address_refuses_the_start_and_names_it() {
    for bad in ["1.2.3", "192.0.2.10/24", "workstation", "999.1.1.1"] {
        let e = parse(Some(&format!(r#"{{"push_sources":["{bad}"]}}"#)), "").unwrap_err();
        assert!(e.contains(bad) && e.contains("push_sources"), "{e}");
    }
    assert!(parse(None, "nope").unwrap_err().contains("nope"));
}

#[test]
fn damaged_or_wrongly_typed_options_refuse_the_start() {
    assert!(parse(Some("{broken"), "").unwrap_err().contains("not JSON"));
    assert!(
        parse(Some(r#"{"push_sources":"10.0.0.1"}"#), "")
            .unwrap_err()
            .contains("push_sources")
    );
    assert!(
        parse(Some(r#"{"router_url":"ftp://x"}"#), "")
            .unwrap_err()
            .contains("router_url")
    );
    assert!(
        parse(Some(r#"{"router_url":7}"#), "")
            .unwrap_err()
            .contains("router_url")
    );
}

#[test]
fn anything_but_an_object_refuses_the_start() {
    for bad in ["[]", "null", "7", "\"x\"", "true", ""] {
        let e = parse(Some(bad), "").unwrap_err();
        assert!(e.contains("options.json"), "{bad}: {e}");
    }
}

#[test]
fn the_model_proxy_is_off_by_default_and_its_url_is_checked() {
    let o = parse(None, "").unwrap();
    assert!(o.cliproxy_url.is_empty() && o.cliproxy_management_key.is_empty());
    let o = parse(
        Some(
            r#"{"cliproxy_url":"http://local-cliproxyapi:8317/","cliproxy_management_key":" k "}"#,
        ),
        "",
    )
    .unwrap();
    assert_eq!(o.cliproxy_url, "http://local-cliproxyapi:8317");
    assert_eq!(o.cliproxy_management_key.expose(), "k");
    for bad in [
        "ftp://x",
        "http://",
        "https:///path",
        "local-cliproxyapi:8317",
        "http://a b",
    ] {
        let e = parse(Some(&format!(r#"{{"cliproxy_url":"{bad}"}}"#)), "").unwrap_err();
        assert!(e.contains("cliproxy_url"), "{bad}: {e}");
    }
    assert!(
        parse(Some(r#"{"cliproxy_url":5}"#), "")
            .unwrap_err()
            .contains("cliproxy_url")
    );
}

#[test]
fn the_management_key_never_prints() {
    let o = parse(Some(r#"{"cliproxy_management_key":"key-example-9d2"}"#), "").unwrap();
    let shown = format!("{o:?}");
    assert!(!shown.contains("key-example-9d2"), "{shown}");
    assert!(shown.contains("Secret(set)"));
    for bad in [r#""a\nb""#, r#""a\u0000b""#, "7"] {
        let e = parse(Some(&format!(r#"{{"cliproxy_management_key":{bad}}}"#)), "").unwrap_err();
        assert!(e.contains("cliproxy_management_key"), "{bad}: {e}");
        assert!(!e.contains("a\nb"));
    }
}

#[test]
fn forge_review_is_off_by_default_and_its_token_is_kept_as_a_secret() {
    let o = parse(None, "").unwrap();
    assert!(o.review_url.is_empty() && o.review_token.is_empty());
    let o = parse(
        Some(r#"{"review_url":"http://203.0.113.5:8789/","review_token":" t-example "}"#),
        "",
    )
    .unwrap();
    assert_eq!(o.review_url, "http://203.0.113.5:8789");
    assert_eq!(o.review_token.expose(), "t-example");
    assert!(!format!("{o:?}").contains("t-example"));
    for bad in [r#""review_url":"ftp://x""#, r#""review_url":3"#] {
        let e = parse(Some(&format!("{{{bad}}}")), "").unwrap_err();
        assert!(e.contains("review_url"), "{bad}: {e}");
    }
    for bad in [r#""a\nb""#, "5"] {
        let e = parse(Some(&format!(r#"{{"review_token":{bad}}}"#)), "").unwrap_err();
        assert!(e.contains("review_token"), "{bad}: {e}");
    }
}

#[test]
fn the_owner_user_id_is_one_word_and_empty_allows_no_one() {
    assert!(parse(None, "").unwrap().owner_user_id.is_empty());
    let o = parse(
        Some(r#"{"owner_user_id":" 54c53af602444673918c7963330a0c87 "}"#),
        "",
    )
    .unwrap();
    assert_eq!(o.owner_user_id, "54c53af602444673918c7963330a0c87");
    for bad in [r#""two words""#, r#""a\nb""#, "5"] {
        let e = parse(Some(&format!(r#"{{"owner_user_id":{bad}}}"#)), "").unwrap_err();
        assert!(e.contains("owner_user_id"), "{bad}: {e}");
    }
}

#[test]
fn check_user_ids_are_a_list_of_one_word_ids_and_default_to_none() {
    assert!(parse(None, "").unwrap().check_user_ids.is_empty());
    let o = parse(
        Some(r#"{"check_user_ids":[" c4ec0000000000000000000000000001 ","0f0e"]}"#),
        "",
    )
    .unwrap();
    assert_eq!(
        o.check_user_ids,
        ["c4ec0000000000000000000000000001", "0f0e"]
    );
    for bad in [r#""one""#, r#"["two words"]"#, "[5]", r#"[""]"#] {
        let e = parse(Some(&format!(r#"{{"check_user_ids":{bad}}}"#)), "").unwrap_err();
        assert!(e.contains("check_user_ids"), "{bad}: {e}");
    }
}

#[test]
fn service_tokens_name_their_service_and_never_print() {
    let token = "[redacted credential-field 28 chars]";
    let o = parse(
        Some(&format!(
            r#"{{"service_tokens":[" driver-watch={token} ","loops=other-0123456789abcdef01234"]}}"#
        )),
        "",
    )
    .unwrap();
    let tokens = &o.service_tokens;
    assert_eq!(
        tokens.service(Some(&format!("Bearer {token}"))),
        Some("driver-watch")
    );
    assert_eq!(
        tokens.service(Some(&format!("bearer {token}"))),
        Some("driver-watch")
    );
    assert_eq!(
        tokens.service(Some("Bearer other-0123456789abcdef01234")),
        Some("loops")
    );
    for refused in [
        None,
        Some(""),
        Some(token),
        Some("Bearer"),
        Some("Bearer tok-0123456789abcdef012345678"),
        Some("Basic tok-0123456789abcdef0123456789"),
    ] {
        assert_eq!(tokens.service(refused), None, "{refused:?}");
    }
    assert!(!format!("{o:?}").contains(token));
    assert!(format!("{o:?}").contains("driver-watch"));
    assert!(parse(None, "").unwrap().service_tokens.is_empty());
    for bad in [
        r#""driver-watch""#.to_string(),
        format!(r#""Driver-Watch={token}""#),
        format!(r#""={token}""#),
        format!(r#""{}={token}""#, "a".repeat(51)),
        r#""driver-watch=short""#.to_string(),
        format!(r#""driver-watch={token} x""#),
        format!(r#""a={token}","b={token}""#),
        format!(r#""a={token}","a=x{token}""#),
        "7".to_string(),
    ] {
        let e = parse(Some(&format!(r#"{{"service_tokens":[{bad}]}}"#)), "").unwrap_err();
        assert!(e.contains("service_tokens"), "{bad}: {e}");
        assert!(!e.contains(token), "{e}");
    }
    assert!(
        parse(Some(r#"{"service_tokens":"a=b"}"#), "")
            .unwrap_err()
            .contains("service_tokens")
    );
}
