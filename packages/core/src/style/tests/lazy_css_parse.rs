// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

use crate::test_support::query_selector_id;
use crate::DomHandle;
use ::style::context::QuirksMode;
use ::style::media_queries::MediaList;
use ::style::shared_lock::SharedRwLock;
use ::style::stylesheets::{AllowImportRules, CssRule, Origin, Stylesheet, UrlExtraData};
use servo_arc::Arc;
use url::Url;

fn computed(html: &str, selector: &str, prop: &str) -> Option<String> {
    let dom = DomHandle::new(html, "https://example.com/");
    dom.set_viewport(800, 600);
    dom.resolve_layout();
    let node = query_selector_id(&dom, selector);
    dom.computed_style_value(node, prop)
}

#[test]
fn lazy_style_rules_defer_unmatched_and_materialize_on_match_or_cssom() {
    let pad = " ".repeat(260);
    let css = format!(
        "{pad}\n\
        .matched {{ color: rgb(1, 2, 3); font-size: 20px; }}\n\
        .unmatched {{ color: rgb(4, 5, 6); background-color: rgb(7, 8, 9); }}\n\
        .empty {{   }}\n\
        .with-comment {{ /* {{ @ }} */ color: rgb(10, 20, 30); }}\n\
        .with-strings {{ content: \"a\\\"b}}c\"; color: rgb(11, 22, 33); }}\n\
        .with-url {{ background-image: url(/img/a.png); color: rgb(12, 24, 36); }}\n\
        .with-quoted-url {{ background-image: url(\"data:text/plain,{{\"); color: rgb(13, 26, 39); }}\n\
        .with-var {{ color: var(--unset-c, rgb(18, 36, 54)); }}\n\
        .with-error-recovery {{ bad-decl; --bad: !important !important; color: rgb(14, 28, 42); }}\n\
        .with-nesting {{ color: rgb(15, 30, 45); & > span {{ color: rgb(16, 32, 48); }} }}\n\
        @media screen {{ .in-media {{ color: rgb(17, 34, 51); }} }}"
    );

    let lock = SharedRwLock::new();
    let url = UrlExtraData(Url::parse("https://example.com/test.css").unwrap().into());
    let media = Arc::new(lock.wrap(MediaList::empty()));
    let sheet = Stylesheet::from_str(
        &css,
        url,
        Origin::Author,
        media,
        lock.clone(),
        None,
        None,
        QuirksMode::NoQuirks,
        AllowImportRules::Yes,
    );

    let guard = lock.read();
    let rules = sheet.contents.read_with(&guard).rules.read_with(&guard);

    // Flat non-empty rules start unparsed; empty and nested rules are eager.
    let mut style_rules = Vec::new();
    for rule in &rules.0 {
        if let CssRule::Style(sr) = rule {
            style_rules.push(sr.read_with(&guard));
        }
    }
    assert_eq!(style_rules.len(), 10);
    assert_eq!(style_rules[0].block.len_if_parsed(&guard), 0);
    assert_eq!(style_rules[1].block.len_if_parsed(&guard), 0);
    // `.empty` stays eager (0 declarations).
    assert_eq!(style_rules[2].block.len_if_parsed(&guard), 0);
    // `.with-nesting` fell back to eager parsing and preserved its child rule.
    assert_eq!(style_rules[9].block.len_if_parsed(&guard), 1);
    assert!(style_rules[9].rules.is_some());

    // First read_with materializes on demand and caches the parsed declarations.
    assert_eq!(style_rules[0].block.read_with(&guard).len(), 2);
    assert_eq!(style_rules[0].block.len_if_parsed(&guard), 2);
    // Unmatched rule remains unparsed until read.
    assert_eq!(style_rules[1].block.len_if_parsed(&guard), 0);
    assert_eq!(style_rules[1].block.read_with(&guard).len(), 2);
    assert_eq!(style_rules[3].block.read_with(&guard).len(), 1);
    assert_eq!(style_rules[4].block.read_with(&guard).len(), 2);
    assert_eq!(style_rules[5].block.read_with(&guard).len(), 2);
    assert_eq!(style_rules[6].block.read_with(&guard).len(), 2);
    assert_eq!(style_rules[7].block.read_with(&guard).len(), 1);
    assert_eq!(style_rules[8].block.read_with(&guard).len(), 1);
    drop(guard);

    // End-to-end DOM styling + dynamic class change triggering lazy materialization.
    let html = format!(
        "<!DOCTYPE html><style>{css}</style>\
        <div id=\"m\" class=\"matched\"></div>\
        <div id=\"c\" class=\"with-comment\"></div>\
        <div id=\"s\" class=\"with-strings\"></div>\
        <div id=\"u\" class=\"with-url\"></div>\
        <div id=\"q\" class=\"with-quoted-url\"></div>\
        <div id=\"v\" class=\"with-var\"></div>\
        <div id=\"e\" class=\"with-error-recovery\"></div>\
        <div id=\"n\" class=\"with-nesting\"><span id=\"nc\"></span></div>\
        <div id=\"md\" class=\"in-media\"></div>"
    );
    let dom = DomHandle::new(&html, "https://example.com/");
    dom.set_viewport(800, 600);
    dom.resolve_layout();

    assert_eq!(
        dom.computed_style_value(query_selector_id(&dom, "#m"), "color")
            .as_deref(),
        Some("rgb(1, 2, 3)")
    );
    assert_eq!(
        dom.computed_style_value(query_selector_id(&dom, "#c"), "color")
            .as_deref(),
        Some("rgb(10, 20, 30)")
    );
    assert_eq!(
        dom.computed_style_value(query_selector_id(&dom, "#s"), "color")
            .as_deref(),
        Some("rgb(11, 22, 33)")
    );
    assert_eq!(
        dom.computed_style_value(query_selector_id(&dom, "#u"), "color")
            .as_deref(),
        Some("rgb(12, 24, 36)")
    );
    assert_eq!(
        dom.computed_style_value(query_selector_id(&dom, "#q"), "color")
            .as_deref(),
        Some("rgb(13, 26, 39)")
    );
    assert_eq!(
        dom.computed_style_value(query_selector_id(&dom, "#v"), "color")
            .as_deref(),
        Some("rgb(18, 36, 54)")
    );
    assert_eq!(
        dom.computed_style_value(query_selector_id(&dom, "#e"), "color")
            .as_deref(),
        Some("rgb(14, 28, 42)")
    );
    assert_eq!(
        dom.computed_style_value(query_selector_id(&dom, "#n"), "color")
            .as_deref(),
        Some("rgb(15, 30, 45)")
    );
    assert_eq!(
        dom.computed_style_value(query_selector_id(&dom, "#nc"), "color")
            .as_deref(),
        Some("rgb(16, 32, 48)")
    );
    assert_eq!(
        dom.computed_style_value(query_selector_id(&dom, "#md"), "color")
            .as_deref(),
        Some("rgb(17, 34, 51)")
    );

    // Mutate class to match `.unmatched` after initial layout to prove lazy materialization.
    let m_id = query_selector_id(&dom, "#m");
    dom.set_attribute(m_id, "class", "unmatched");
    dom.resolve_layout();
    assert_eq!(
        dom.computed_style_value(m_id, "color").as_deref(),
        Some("rgb(4, 5, 6)")
    );
    assert_eq!(
        dom.computed_style_value(m_id, "background-color")
            .as_deref(),
        Some("rgb(7, 8, 9)")
    );
}

#[test]
fn lazy_parse_preserves_source_locations_source_map_url_and_unicode() {
    let pad = "a".repeat(260);
    let css = format!(
        ".first {{ /* {pad}\r\n😀 */ color: rgb(1, 2, 3); content: \"😀\"; }}\n\
        .second {{ /*# sourceMappingURL=app.css.map */ color: rgb(4, 5, 6); }}\n\
        .third {{ color: rgb(7, 8, 9); }}"
    );
    let lock = SharedRwLock::new();
    let url = UrlExtraData(Url::parse("https://example.com/test.css").unwrap().into());
    let media = Arc::new(lock.wrap(MediaList::empty()));
    let sheet = Stylesheet::from_str(
        &css,
        url,
        Origin::Author,
        media,
        lock.clone(),
        None,
        None,
        QuirksMode::NoQuirks,
        AllowImportRules::Yes,
    );
    let guard = lock.read();
    let contents = sheet.contents.read_with(&guard);
    assert_eq!(contents.source_map_url.as_deref(), Some("app.css.map"));
    let rules = contents.rules.read_with(&guard);
    let locs: Vec<_> = rules
        .0
        .iter()
        .map(|r| match r {
            CssRule::Style(sr) => sr.read_with(&guard).source_location,
            _ => panic!("expected style rule"),
        })
        .collect();
    assert_eq!(locs[0].line, 0);
    assert_eq!(locs[1].line, 2);
    assert_eq!(locs[2].line, 3);

    // Unbalanced parens, CSS escapes, and `#url({})` inside flat-looking rules fall back cleanly.
    let edge_html = format!(
        "<!DOCTYPE html><style>\n\
        /* {pad} */\n\
        #esc {{ c\\6f lor: rgb(21, 22, 23); }}\n\
        #hashurl {{ --x: #url({{}}); color: rgb(41, 42, 43); }}\n\
        #hashurl2 {{ --x: #url(a b); color: rgb(51, 52, 53); }}\n\
        #after {{ color: rgb(31, 32, 33); }}\n\
        #unbal {{ foo: (bar; color: rgb(255, 0, 0); }}\n\
        #swallowed {{ color: rgb(99, 98, 97); }}\n\
        </style>\
        <div id=\"esc\"></div><div id=\"hashurl\"></div><div id=\"hashurl2\"></div>\
        <div id=\"after\"></div><div id=\"unbal\"></div><div id=\"swallowed\"></div>"
    );
    assert_eq!(
        computed(&edge_html, "#esc", "color").as_deref(),
        Some("rgb(21, 22, 23)")
    );
    assert_eq!(
        computed(&edge_html, "#hashurl", "color").as_deref(),
        Some("rgb(41, 42, 43)")
    );
    assert_eq!(
        computed(&edge_html, "#hashurl2", "color").as_deref(),
        Some("rgb(51, 52, 53)")
    );
    assert_eq!(
        computed(&edge_html, "#after", "color").as_deref(),
        Some("rgb(31, 32, 33)")
    );
    // Negative control: unclosed `(` in `#unbal` must swallow `#swallowed` per CSS Syntax.
    assert_ne!(
        computed(&edge_html, "#swallowed", "color").as_deref(),
        Some("rgb(99, 98, 97)")
    );

    // NUL before `url(` tokenizes as `Function("\u{FFFD}url")`, not `<url-token>`, so an
    // unclosed `[` inside it must swallow the following rule just like eager parsing.
    let nul_css = format!("/* {pad} */ a {{ \0url(x[y) }} b {{ color: rgb(1, 2, 3); }}");
    let nul_sheet = Stylesheet::from_str(
        &nul_css,
        UrlExtraData(Url::parse("https://example.com/nul.css").unwrap().into()),
        Origin::Author,
        Arc::new(lock.wrap(MediaList::empty())),
        lock.clone(),
        None,
        None,
        QuirksMode::NoQuirks,
        AllowImportRules::Yes,
    );
    let nul_guard = lock.read();
    let nul_rules = nul_sheet
        .contents
        .read_with(&nul_guard)
        .rules
        .read_with(&nul_guard);
    assert_eq!(
        nul_rules.0.len(),
        1,
        "NUL-prefixed url( must not close rule early and expose `b`"
    );
}

#[test]
fn lazy_parse_concurrent_materialization_and_write_with() {
    let mut css = String::new();
    for i in 0..64 {
        css.push_str(&format!(
            ".r{i} {{ color: rgb({i}, {}, {}); margin-top: {i}px; }}\n",
            i + 1,
            i + 2
        ));
    }
    let lock = SharedRwLock::new();
    let url = UrlExtraData(Url::parse("https://example.com/conc.css").unwrap().into());
    let media = Arc::new(lock.wrap(MediaList::empty()));
    let sheet = std::sync::Arc::new(Stylesheet::from_str(
        &css,
        url,
        Origin::Author,
        media,
        lock.clone(),
        None,
        None,
        QuirksMode::NoQuirks,
        AllowImportRules::Yes,
    ));

    let mut handles = Vec::new();
    for _ in 0..4 {
        let s = std::sync::Arc::clone(&sheet);
        let l = lock.clone();
        handles.push(std::thread::spawn(move || {
            let guard = l.read();
            let rules = s.contents.read_with(&guard).rules.read_with(&guard);
            for rule in &rules.0 {
                if let CssRule::Style(sr) = rule {
                    let block = sr.read_with(&guard).block.read_with(&guard);
                    assert_eq!(block.len(), 2);
                }
            }
        }));
    }
    for h in handles {
        h.join().unwrap();
    }

    // Verify write_with on an unparsed lazy block materializes before mutation.
    let sheet2 = Stylesheet::from_str(
        &css,
        UrlExtraData(Url::parse("https://example.com/w.css").unwrap().into()),
        Origin::Author,
        Arc::new(lock.wrap(MediaList::empty())),
        lock.clone(),
        None,
        None,
        QuirksMode::NoQuirks,
        AllowImportRules::Yes,
    );
    let block_arc = {
        let guard = lock.read();
        let rules = sheet2.contents.read_with(&guard).rules.read_with(&guard);
        match &rules.0[0] {
            CssRule::Style(sr) => {
                assert_eq!(sr.read_with(&guard).block.len_if_parsed(&guard), 0);
                sr.read_with(&guard).block.clone()
            }
            _ => panic!("expected style rule"),
        }
    };
    {
        let mut write_guard = lock.write();
        let block = block_arc.write_with(&mut write_guard);
        assert_eq!(block.len(), 2);
    }
}
