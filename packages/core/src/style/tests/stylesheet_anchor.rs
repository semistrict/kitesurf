// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

#![cfg(test)]

use crate::test_support::query_selector_id;
use crate::DomHandle;
use style::stylesheets::Origin;

#[test]
fn insert_before_an_unregistered_anchor_appends() {
    let html = r##"<!DOCTYPE html>
<html><head><style>.a { color: red; }</style></head><body><p class="a">x</p></body></html>"##;
    let dom = DomHandle::new(html, "https://test.example/");
    dom.resolve_layout();
    let mut doc = dom.doc.borrow_mut();
    let doc = doc.as_mut();
    let before = doc.stylist.sheet_count(Origin::Author);
    let ghost = doc.make_stylesheet(".ghost { color: blue; }", Origin::Author);
    let sheet = doc.make_stylesheet(".b { color: green; }", Origin::Author);
    let lock = sheet.0.shared_lock.clone();
    doc.stylist
        .insert_stylesheet_before(sheet, ghost, &lock.read());
    assert_eq!(doc.stylist.sheet_count(Origin::Author), before + 1);
}

#[test]
fn stylesheet_cascade_order_with_dynamic_insert_remove_move_and_shadow() {
    let html = r##"<!DOCTYPE html>
<html>
<head>
  <style id="s1">.t { color: rgb(1, 0, 0); }</style>
  <style id="s2">.t { color: rgb(2, 0, 0); }</style>
</head>
<body>
  <div id="host"></div>
  <p id="target" class="t">x</p>
</body>
</html>"##;
    let dom = DomHandle::new(html, "https://test.example/");
    dom.resolve_layout();
    let target = query_selector_id(&dom, "#target");
    assert_eq!(
        dom.computed_style_value(target, "color").as_deref(),
        Some("rgb(2, 0, 0)")
    );

    // Insert a new <style> BEFORE s1 (higher NodeId, earlier tree position): s2 must still win.
    let head = query_selector_id(&dom, "head");
    let s1 = query_selector_id(&dom, "#s1");
    let s2 = query_selector_id(&dom, "#s2");
    let early = dom.create_element("style");
    let early_txt = dom.create_text_node(".t { color: rgb(9, 0, 0); }");
    assert!(dom.append_child_node(early, early_txt));
    assert!(dom.insert_before_node(head, early, s1));
    dom.resolve_layout();
    assert_eq!(
        dom.computed_style_value(target, "color").as_deref(),
        Some("rgb(2, 0, 0)"),
        "earlier tree-order sheet must not beat later s2"
    );

    // Remove rightmost s2 (invalidating doc_last_stylesheet): s1 must now beat early.
    assert!(dom.remove_node(s2));
    dom.resolve_layout();
    assert_eq!(
        dom.computed_style_value(target, "color").as_deref(),
        Some("rgb(1, 0, 0)"),
        "removing rightmost s2 leaves s1 winning over early"
    );

    // Move early AFTER s1 (reparent): early must now beat s1.
    assert!(dom.append_child_node(head, early));
    dom.resolve_layout();
    assert_eq!(
        dom.computed_style_value(target, "color").as_deref(),
        Some("rgb(9, 0, 0)"),
        "moving early after s1 makes early win"
    );

    // Negative control: a shadow-root <style> does not alter document cascade order.
    let host = query_selector_id(&dom, "#host");
    let shadow = dom.attach_shadow(host, "open") as u32;
    let shadow_style = dom.create_element("style");
    let shadow_txt = dom.create_text_node(".t { color: rgb(77, 77, 77); }");
    assert!(dom.append_child_node(shadow_style, shadow_txt));
    assert!(dom.append_child_node(shadow, shadow_style));
    dom.resolve_layout();
    assert_eq!(
        dom.computed_style_value(target, "color").as_deref(),
        Some("rgb(9, 0, 0)"),
        "shadow stylesheet must not affect document cascade"
    );
}

#[test]
fn next_stylesheet_in_scope_wide_siblings_and_deep_nesting() {
    // 70 siblings between s1 and s2 verify insertion before s2 via ancestor-chain comparison.
    let fillers: String = (0..70).map(|i| format!("<i id=\"f{i}\"></i>")).collect();
    let html = format!(
        "<!DOCTYPE html><html><head><style id=\"s1\">.t {{ color: rgb(1, 0, 0); }}</style>\
         {fillers}<style id=\"s2\">.t {{ color: rgb(2, 0, 0); }}</style></head>\
         <body><p id=\"target\" class=\"t\">x</p></body></html>"
    );
    let dom = DomHandle::new(&html, "https://test.example/");
    dom.resolve_layout();
    let head = query_selector_id(&dom, "head");
    let f0 = query_selector_id(&dom, "#f0");
    let target = query_selector_id(&dom, "#target");
    assert_eq!(
        dom.computed_style_value(target, "color").as_deref(),
        Some("rgb(2, 0, 0)")
    );
    // Insert a new sheet at f0 (70 siblings before s2); s2 must stay last in cascade order.
    let mid = dom.create_element("style");
    let mid_txt = dom.create_text_node(".t { color: rgb(5, 0, 0); }");
    assert!(dom.append_child_node(mid, mid_txt));
    assert!(dom.insert_before_node(head, mid, f0));
    dom.resolve_layout();
    assert_eq!(
        dom.computed_style_value(target, "color").as_deref(),
        Some("rgb(2, 0, 0)"),
        "sheet inserted 70 siblings before s2 must not beat s2"
    );

    // 45 nested divs exceed the 32-entry SmallVec inline depth in ancestor_chain_to_stop.
    let open: String = (0..45).map(|i| format!("<div id=\"d{i}\">")).collect();
    let close: String = (0..45).map(|_| "</div>").collect();
    let deep_html = format!(
        "<!DOCTYPE html><html><head><style id=\"s1\">.t {{ color: rgb(1, 0, 0); }}</style></head>\
         <body>{open}<style id=\"s2\">.t {{ color: rgb(3, 0, 0); }}</style>{close}\
         <p id=\"target\" class=\"t\">x</p></body></html>"
    );
    let deep_dom = DomHandle::new(&deep_html, "https://test.example/");
    deep_dom.resolve_layout();
    let deep_target = query_selector_id(&deep_dom, "#target");
    assert_eq!(
        deep_dom
            .computed_style_value(deep_target, "color")
            .as_deref(),
        Some("rgb(3, 0, 0)"),
        "deeply nested style must beat earlier head style"
    );
}
