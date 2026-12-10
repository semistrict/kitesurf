// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

use crate::test_support::query_selector_id;
use crate::DomHandle;

fn computed(html: &str, selector: &str, prop: &str) -> Option<String> {
    let dom = DomHandle::new(html, "https://example.com/");
    dom.set_viewport(800, 600);
    dom.resolve_layout();
    let node = query_selector_id(&dom, selector);
    dom.computed_style_value(node, prop)
}

#[test]
fn css_var_fallback_and_escape_edge_cases() {
    let html = r#"<!DOCTYPE html>
    <style>
      :root {
        --fg: rgb(1, 2, 3);
        --\62 g: rgb(4, 5, 6);
        --kw: /* comment */ inherit;
        --nested: var(--missing, var(--fg));
        --empty-fb: var(--missing, );
      }
      .\62 ox {
        color: var(--fg);
        background-color: var(--\62 g);
        width: 12\70 x;
      }
      #fb {
        color: var(--missing, rgb(7, 8, 9));
        background-color: var(--fg /* comment */ );
      }
      #invalid-curly {
        color: rgb(10, 20, 30);
        color: var(--fg) { invalid };
      }
      #invalid-curly-bg {
        background-color: rgb(10, 20, 30);
        background: var(--fg) { invalid };
      }
      #long-ident-rule {
        background-attachment: fixed;
        --very-long-custom-property-name-over-twenty-bytes: rgb(13, 14, 15);
        color: var(--very-long-custom-property-name-over-twenty-bytes);
      }
      #nested {
        color: var(--nested);
      }
      #wide-kw {
        color: rgb(11, 22, 33);
      }
      #wide-kw > span {
        color: inherit;
      }
      #mixed-var {
        border-top: 2px solid var(--fg);
      }
    </style>
    <div id="box" class="box"></div>
    <div id="fb"></div>
    <div id="invalid-curly"></div>
    <div id="invalid-curly-bg"></div>
    <div id="long-ident-rule"></div>
    <div id="nested"></div>
    <div id="wide-kw"><span id="child"></span></div>
    <div id="mixed-var"></div>"#;

    assert_eq!(
        computed(html, "#box", "color").as_deref(),
        Some("rgb(1, 2, 3)")
    );
    assert_eq!(
        computed(html, "#box", "background-color").as_deref(),
        Some("rgb(4, 5, 6)")
    );
    assert_eq!(computed(html, "#box", "width").as_deref(), Some("12px"));
    assert_eq!(
        computed(html, "#fb", "color").as_deref(),
        Some("rgb(7, 8, 9)")
    );
    assert_eq!(
        computed(html, "#fb", "background-color").as_deref(),
        Some("rgb(1, 2, 3)")
    );
    // Upstream Stylo rejects longhand `color: var(--fg) { invalid }` at parse time, while shorthand
    // `background: var(--fg) { invalid }` stays pending-substitution (IACVT), resetting background.
    assert_eq!(
        computed(html, "#invalid-curly", "color").as_deref(),
        Some("rgb(10, 20, 30)")
    );
    assert_eq!(
        computed(html, "#invalid-curly-bg", "background-color").as_deref(),
        Some("rgba(0, 0, 0, 0)")
    );
    assert_eq!(
        computed(html, "#long-ident-rule", "color").as_deref(),
        Some("rgb(13, 14, 15)")
    );
    assert_eq!(
        computed(html, "#long-ident-rule", "background-attachment").as_deref(),
        Some("fixed")
    );
    assert_eq!(
        computed(html, "#nested", "color").as_deref(),
        Some("rgb(1, 2, 3)")
    );
    assert_eq!(
        computed(html, "#child", "color").as_deref(),
        Some("rgb(11, 22, 33)")
    );
    assert_eq!(
        computed(html, "#mixed-var", "border-top-color").as_deref(),
        Some("rgb(1, 2, 3)")
    );
}

#[test]
fn css_selector_and_rule_prelude_edge_cases() {
    let html = r#"<!DOCTYPE html>
    <style>
      --not-a-rule: 1 { #a { color: rgb(255, 0, 0); } }
      \2d-escaped: 1 { #a { color: rgb(255, 0, 0); } }
      DIV#a .item , #b [data-k="v"] { color : rgb(12, 34, 56) ; }
      #c > span + em ~ b { color: rgb(65, 43, 21); }
      *|*#ns { color: rgb(9, 8, 7); }
    </style>
    <div id="a"><span class="item"></span></div>
    <div id="b"><span data-k="v"></span></div>
    <div id="c"><span></span><em></em><b id="target"></b></div>
    <div id="ns"></div>"#;

    assert_eq!(
        computed(html, "#a .item", "color").as_deref(),
        Some("rgb(12, 34, 56)")
    );
    assert_eq!(
        computed(html, "#b [data-k=\"v\"]", "color").as_deref(),
        Some("rgb(12, 34, 56)")
    );
    assert_eq!(
        computed(html, "#target", "color").as_deref(),
        Some("rgb(65, 43, 21)")
    );
    assert_eq!(
        computed(html, "#ns", "color").as_deref(),
        Some("rgb(9, 8, 7)")
    );
}

#[test]
fn style_and_script_rawdata_edge_cases() {
    // Exercise `<`, `\r\n`, bare `\r`, `\0`, multi-byte UTF-8, and `&` across 16-byte chunks.
    let pad = " ".repeat(20);
    let html = format!(
        "<!DOCTYPE html>\
        <style>{pad}#p &gt; span {{ color: rgb(1, 2, 3); }}\r\n\
        /* \u{1F600} < not-a-tag */\r\
        #q::before {{ content: \"a < b\"; }}\
        #r {{ color: rgb(4, 5, 6); }}</style>\
        <style>{pad}#p &gt; span {{ color: rgb(1, 2, 3); }}\r\n\
        /* \u{1F600} < not-a-tag */\r\
        #q::before {{ content: \"a < b\"; }}\
        #r {{ color: rgb(4, 5, 6); }}</style>\
        <script id=\"s\">{pad}var x = \"a &amp; b < c\u{1F600}\";\r\nvar y = 1;\rvar z = \"\0\";</script>\
        <div id=\"p\"><span id=\"ps\"></span></div><div id=\"q\"></div><div id=\"r\"></div>"
    );
    let dom = DomHandle::new(&html, "https://example.com/");
    dom.set_viewport(800, 600);
    dom.resolve_layout();

    let ps = query_selector_id(&dom, "#ps");
    let r = query_selector_id(&dom, "#r");
    let s = query_selector_id(&dom, "#s");
    assert_eq!(
        dom.computed_style_value(ps, "color").as_deref(),
        Some("rgb(1, 2, 3)")
    );
    assert_eq!(
        dom.computed_style_value(r, "color").as_deref(),
        Some("rgb(4, 5, 6)")
    );
    let script_text = dom.text_content(s);
    assert!(
        script_text.contains("a &amp; b < c\u{1F600}"),
        "{script_text:?}"
    );
    assert!(
        !script_text.contains('\r'),
        "CR must normalize to LF: {script_text:?}"
    );
    assert!(
        script_text.contains('\u{FFFD}'),
        "NUL must become U+FFFD: {script_text:?}"
    );
}

#[test]
fn thumb_pseudo_rewrite_chunk_boundaries_and_negative_controls() {
    for prefix_len in [0usize, 1, 2, 13, 14, 15, 16, 17, 18, 31, 32, 33] {
        let pad = " ".repeat(prefix_len);
        let html = format!(
            "<!DOCTYPE html><style>{pad}input::-webkit-slider-thumb {{ background-color: rgb(10, 20, 30); }}</style>\
            <input id=\"r\" type=\"range\">"
        );
        assert_eq!(
            computed(&html, "#r", "accent-color").as_deref(),
            Some("rgb(10, 20, 30)"),
            "webkit thumb at prefix_len={prefix_len}"
        );
        let html_moz = format!(
            "<!DOCTYPE html><style>{pad}input::-moz-range-thumb {{ background-color: rgb(40, 50, 60); }}</style>\
            <input id=\"r\" type=\"range\">"
        );
        assert_eq!(
            computed(&html_moz, "#r", "accent-color").as_deref(),
            Some("rgb(40, 50, 60)"),
            "moz thumb at prefix_len={prefix_len}"
        );
    }
    // Negative control: `hu` bigrams outside thumb pseudos must not synthesize accent-color.
    let neg = r#"<!DOCTYPE html>
        <style>.hue-thumb::before { background-color: rgb(99, 88, 77); }</style>
        <input id="r" class="hue-thumb" type="range">"#;
    assert_ne!(
        computed(neg, "#r", "accent-color").as_deref(),
        Some("rgb(99, 88, 77)")
    );
}

#[test]
fn html_fast_attr_paths_many_attrs_bare_amps_and_large_entities() {
    // 40 attrs (within MAX_FAST_ATTRS=96) and 110 attrs (negative control above cap).
    for count in [40usize, 110] {
        let mut attrs = String::new();
        for i in 0..count {
            use std::fmt::Write;
            let _ = write!(attrs, " data-k{i}=\"v{i}\"");
        }
        let html = format!("<!DOCTYPE html><div id=\"d\"{attrs}></div>");
        let dom = DomHandle::new(&html, "https://test.example/");
        let handle = query_selector_id(&dom, "#d");
        let d = dom.node_handles.borrow().resolve(handle).expect("node id");
        let doc = dom.doc.borrow();
        let node = doc.as_ref().get_node(d).expect("node");
        assert_eq!(node.attr(blitz_dom::local_name!("id")), Some("d"));
        let el = node.element_data().expect("element");
        assert_eq!(
            el.attrs
                .iter()
                .find(|a| &*a.name.local == "data-k0")
                .map(|a| a.value.as_str()),
            Some("v0")
        );
        let last_name = format!("data-k{}", count - 1);
        let last_val = format!("v{}", count - 1);
        assert_eq!(
            el.attrs
                .iter()
                .find(|a| &*a.name.local == last_name.as_str())
                .map(|a| a.value.as_str()),
            Some(last_val.as_str()),
            "count={count}"
        );
        drop(doc);
    }

    // Bare non-entity `&` and `=`-terminated legacy names stay literal in attributes, while
    // `;`-terminated entities decode identically to HTML5.
    let url_html = concat!(
        "<!DOCTYPE html><a id=\"u\" href=\"https://x.test/?a=1&W=608&crop=center",
        "&amp;b=2&notanentity&amp=3&lt;x&gt;&quot;q&quot;&copy=4&copy;5&\"></a>"
    );
    let dom = DomHandle::new(url_html, "https://test.example/");
    let u_handle = query_selector_id(&dom, "#u");
    let u = dom.node_handles.borrow().resolve(u_handle).expect("a id");
    let doc = dom.doc.borrow();
    let href = doc
        .as_ref()
        .get_node(u)
        .expect("a")
        .attr(blitz_dom::local_name!("href"))
        .expect("href")
        .to_string();
    drop(doc);
    assert_eq!(
        href,
        "https://x.test/?a=1&W=608&crop=center&b=2&notanentity&amp=3<x>\"q\"&copy=4\u{00A9}5&"
    );

    // Large quoted attribute (>100 KiB, crossing chunk boundaries) with entities, CR, NUL, bare &.
    let mut big = String::with_capacity(110_000);
    big.push_str("<!DOCTYPE html><div id=\"big\" data-p=\"");
    for _ in 0..2_000 {
        big.push_str("{&quot;k&quot;:&quot;https://x/?a=1&W=2&amp;b=3&quot;},");
    }
    big.push_str("line1\r\nline2\0end\"></div>");
    let dom = DomHandle::new(&big, "https://test.example/");
    let b_handle = query_selector_id(&dom, "#big");
    let b = dom.node_handles.borrow().resolve(b_handle).expect("big id");
    let doc = dom.doc.borrow();
    let val = doc
        .as_ref()
        .get_node(b)
        .expect("big")
        .element_data()
        .expect("el")
        .attrs
        .iter()
        .find(|a| &*a.name.local == "data-p")
        .expect("data-p")
        .value
        .clone();
    drop(doc);
    assert!(val.starts_with(r#"{"k":"https://x/?a=1&W=2&b=3"},"#));
    assert!(val.ends_with("line1\nline2\u{FFFD}end"));
    assert!(!val.contains('\r'));
}

#[test]
fn html_crlf_and_svg_cdata_fast_paths() {
    let html = concat!(
        "<!DOCTYPE html><html><head>",
        "<style>#t {\r\n  color: rgb(12, 34, 56);\r  font-size: 14px;\r\n}</style>",
        "<script id=\"sc\">var a = 1;\r\nvar b = 2;\rvar c = 3;</script>",
        "</head><body>",
        "<p id=\"t\" data-m=\"x\r\ny\rz\">hi\r\nthere\rend</p>",
        "<svg><script id=\"svgsc\"><![CDATA[a]b]]c\r\nd\re\0f]]></script></svg>",
        "</body></html>"
    );
    let dom = DomHandle::new(html, "https://test.example/");
    dom.resolve_layout();
    let t = query_selector_id(&dom, "#t");
    let sc = query_selector_id(&dom, "#sc");
    let svgsc = query_selector_id(&dom, "#svgsc");
    assert_eq!(
        dom.computed_style_value(t, "color").as_deref(),
        Some("rgb(12, 34, 56)")
    );
    assert_eq!(dom.text_content(t), "hi\nthere\nend");
    assert_eq!(dom.text_content(sc), "var a = 1;\nvar b = 2;\nvar c = 3;");
    assert_eq!(dom.text_content(svgsc), "a]b]]c\nd\ne\u{FFFD}f");
    let t_id = dom.node_handles.borrow().resolve(t).expect("p id");
    let doc = dom.doc.borrow();
    let dm = doc
        .as_ref()
        .get_node(t_id)
        .expect("p")
        .element_data()
        .expect("el")
        .attrs
        .iter()
        .find(|a| &*a.name.local == "data-m")
        .expect("data-m")
        .value
        .clone();
    drop(doc);
    assert_eq!(dm, "x\ny\nz");
}
