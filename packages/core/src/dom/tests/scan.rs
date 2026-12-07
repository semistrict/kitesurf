// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

#![cfg(test)]

use blitz_dom::node::NodeData;
use blitz_dom::{BaseDocument, DocumentConfig, NodeId};
use blitz_html::HtmlDocument;
use serde_json::{json, Value};

// The scan feeds the page document, which parses with scripting on; compare against that parse.
// With scripting off, <noscript> content would come up as live elements the scan never reports.
fn parse_full(html: &str) -> HtmlDocument {
    crate::parse_html_document(
        html,
        DocumentConfig {
            base_url: Some("https://example.com/".to_string()),
            ..Default::default()
        },
        true,
    )
}

fn scan_value(html: &str) -> Value {
    let mut scanner = crate::dom::scan::DocScanner::new();
    scanner.push(html.as_bytes());
    serde_json::from_str(&scanner.finish()).expect("scan JSON parses")
}

fn scan_in_chunks(html: &str, chunk_bytes: usize) -> Value {
    serde_json::to_value(crate::dom::scan::scan_document_in_chunks(html, chunk_bytes))
        .expect("scan serializes")
}

#[test]
fn scan_is_the_same_whatever_the_input_chunking() {
    let html = "<!DOCTYPE html>\r\n<html><head><title>Tést &amp;\r\n café 😀</title>\
        <base href=\"/b/\"><meta http-equiv=\"Content-Security-Policy\" content=\"script-src 'self'\">\
        <script type=\"importmap\">{\"imports\":{\"a\":\"./é.js\"}}</script></head><body>\
        <!-- c --><script src=\"x.js\" nonce=\"n\"></script><script>let s = '</scr' + 'ipt>é';\0\
        </script><svg><script>1</script></svg><textarea><script>no</script></textarea>\
        <iframe src=\"f.html\" srcdoc=\"&lt;p&gt;\"></iframe><p>&notin;&#x1F600;&#128512;</p></body></html>";
    let whole = scan_in_chunks(html, html.len());

    assert_eq!(
        whole,
        scan_value(html),
        "the exported scan reads the same document"
    );
    assert!(
        whole["scripts"].as_array().is_some_and(|s| s.len() >= 2),
        "{whole}"
    );

    for chunk_bytes in [1, 2, 3, 5, 7, 64] {
        assert_eq!(
            scan_in_chunks(html, chunk_bytes),
            whole,
            "chunks of {chunk_bytes} bytes"
        );
    }
}

// The XHTML sniff settles only at the root tag, after the leading comment; until then the scan
// holds the input back, since XHTML closes `<script/>` where HTML would read on as script text.
#[test]
fn xhtml_scan_is_the_same_whatever_the_input_chunking() {
    let html = "<!-- lead é -->\n<html xmlns=\"http://www.w3.org/1999/xhtml\"><head>\
        <title>X</title><script src=\"a.js\"/><script src=\"b.js\"></script></head><body/></html>";
    let whole = scan_value(html);

    assert_eq!(
        whole["scripts"].as_array().map(Vec::len),
        Some(2),
        "{whole}"
    );

    for chunk_bytes in [1, 2, 3, 5, 7, 64, html.len()] {
        assert_eq!(
            scan_in_chunks(html, chunk_bytes),
            whole,
            "chunks of {chunk_bytes} bytes"
        );
    }
}

fn element_local(doc: &BaseDocument, id: NodeId) -> Option<&str> {
    match &doc.get_node(id)?.data {
        NodeData::Element(d) => Some(&*d.name.local),
        _ => None,
    }
}

fn element_is_html_ns(doc: &BaseDocument, id: NodeId) -> bool {
    match &doc.get_node(id).map(|n| &n.data) {
        Some(NodeData::Element(d)) => &**d.namespace() == "http://www.w3.org/1999/xhtml",
        _ => false,
    }
}

fn has_ancestor_in(doc: &BaseDocument, id: NodeId, names: &[&str]) -> bool {
    let mut cur = doc.get_node(id).and_then(|n| n.parent_id());
    while let Some(pid) = cur {
        if let Some(local) = element_local(doc, pid) {
            if names.contains(&local) {
                return true;
            }
        }
        cur = doc.get_node(pid).and_then(|n| n.parent_id());
    }
    false
}

fn attrs_of(doc: &BaseDocument, id: NodeId) -> Vec<(String, String)> {
    match &doc.get_node(id).map(|n| &n.data) {
        Some(NodeData::Element(d)) => d
            .attrs
            .iter()
            .map(|a| (str::to_ascii_lowercase(&a.name.local), a.value.to_string()))
            .collect(),
        _ => Vec::new(),
    }
}

fn attr<'a>(attrs: &'a [(String, String)], name: &str) -> Option<&'a str> {
    attrs
        .iter()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.as_str())
}

fn ground_truth(html: &str) -> Value {
    let document = parse_full(html);
    let doc: &BaseDocument = &document;
    let sel = |s: &str| -> Vec<NodeId> {
        doc.query_selector_all(s)
            .map(|ids| ids.into_iter().collect())
            .unwrap_or_default()
    };
    let script_ids = sel("script");
    let iframe_ids = sel("iframe");
    let link_ids = sel("link");
    let title_ids = sel("title");
    let base_ids = sel("base");
    let meta_ids = sel("meta");

    let hidden = ["template", "noscript"];

    let mut scripts = Vec::new();
    let mut import_maps = Vec::new();
    let visible_scripts: Vec<NodeId> = script_ids
        .iter()
        .filter_map(|&id| (!has_ancestor_in(doc, id, &hidden)).then_some(id))
        .collect();
    for (i, &id) in visible_scripts.iter().enumerate() {
        let attrs = attrs_of(doc, id);
        let raw_type = attr(&attrs, "type")
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if raw_type == "importmap" {
            let body = doc
                .get_node(id)
                .map(|n| n.text_content())
                .unwrap_or_default();
            if attr(&attrs, "src").is_none() && !body.trim().is_empty() {
                import_maps.push(json!({
                    "body": body,
                    "scriptDomIndex": i,
                    "baseHref": base_ids
                        .iter()
                        .copied()
                        .filter(|&base_id| base_id < id)
                        .find_map(|base_id| {
                            attr(&attrs_of(doc, base_id), "href").map(str::to_string)
                        }),
                    "nonce": attr(&attrs, "nonce").filter(|v| !v.is_empty()),
                }));
            }
            continue;
        }
        if !raw_type.is_empty()
            && raw_type != "text/javascript"
            && raw_type != "application/javascript"
            && raw_type != "module"
        {
            continue;
        }
        let src = attr(&attrs, "src").map(str::trim).unwrap_or("");
        let body = if src.is_empty() {
            doc.get_node(id)
                .map(|n| n.text_content())
                .unwrap_or_default()
        } else {
            String::new()
        };
        if src.is_empty() && body.trim().is_empty() {
            continue;
        }
        scripts.push(json!({
            "src": if src.is_empty() { Value::Null } else { src.into() },
            "kind": if raw_type == "module" { "module" } else { "classic" },
            "defer": attr(&attrs, "defer").is_some(),
            "async": attr(&attrs, "async").is_some(),
            "body": body,
            "crossOrigin": attr(&attrs, "crossorigin"),
            "integrity": attr(&attrs, "integrity")
                .map(str::trim)
                .filter(|v| !v.is_empty()),
            "nonce": attr(&attrs, "nonce").filter(|v| !v.is_empty()),
            "scriptDomIndex": i,
        }));
    }

    let mut iframes = Vec::new();
    for &id in iframe_ids.iter() {
        if has_ancestor_in(doc, id, &["template", "noscript", "svg", "math"]) {
            continue;
        }
        let attrs = attrs_of(doc, id);
        iframes.push(json!({
            "src": attr(&attrs, "src"),
            "srcdoc": attr(&attrs, "srcdoc"),
            "sandbox": attr(&attrs, "sandbox"),
            "name": attr(&attrs, "name"),
            "id": attr(&attrs, "id"),
            "loading": attr(&attrs, "loading"),
            "docOrderIndex": iframes.len(),
        }));
    }

    let mut module_preloads = Vec::new();
    for &id in link_ids.iter() {
        if !element_is_html_ns(doc, id) || has_ancestor_in(doc, id, &hidden) {
            continue;
        }
        let attrs = attrs_of(doc, id);
        let is_modulepreload = attr(&attrs, "rel")
            .unwrap_or("")
            .split_ascii_whitespace()
            .any(|rel| rel.eq_ignore_ascii_case("modulepreload"));
        let script_destination = attr(&attrs, "as")
            .map(|value| value.is_empty() || value.eq_ignore_ascii_case("script"))
            .unwrap_or(true);
        if let Some(href) = attr(&attrs, "href").filter(|href| !href.is_empty()) {
            if is_modulepreload && script_destination {
                module_preloads.push(json!({
                    "href": href,
                    "nonce": attr(&attrs, "nonce"),
                    "integrity": attr(&attrs, "integrity"),
                    "crossOrigin": attr(&attrs, "crossorigin"),
                }));
            }
        }
    }

    let title = title_ids
        .iter()
        .copied()
        .find(|&id| element_is_html_ns(doc, id) && !has_ancestor_in(doc, id, &hidden))
        .map(|id| {
            doc.get_node(id)
                .map(|n| n.text_content())
                .unwrap_or_default()
        })
        .unwrap_or_default();

    let base_href = base_ids
        .iter()
        .copied()
        .filter(|&id| !has_ancestor_in(doc, id, &hidden))
        .find_map(|id| attr(&attrs_of(doc, id), "href").map(|v| v.to_string()));

    let meta_csp: Vec<String> = meta_ids
        .iter()
        .copied()
        .filter(|&id| !has_ancestor_in(doc, id, &hidden))
        .filter_map(|id| {
            let attrs = attrs_of(doc, id);
            let equiv = attr(&attrs, "http-equiv")
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            (equiv == "content-security-policy")
                .then(|| {
                    attr(&attrs, "content")
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                })
                .flatten()
                .map(|v| v.to_string())
        })
        .collect();

    json!({
        "title": title,
        "baseHref": base_href,
        "metaCsp": meta_csp,
        "importMaps": import_maps,
        "scripts": scripts,
        "iframes": iframes,
        "modulePreloads": module_preloads,
    })
}

fn check(html: &str) {
    let mut scan = scan_value(html);
    if let Some(obj) = scan.as_object_mut() {
        obj.remove("source");
    }
    let truth = ground_truth(html);
    assert_eq!(
        scan, truth,
        "scan vs full-parse mismatch for:\n{html}\nscan: {scan}\ntruth: {truth}"
    );
}

fn fixture_bodies() -> Vec<String> {
    let root = crate::test_assets::engine_dir().join("test/fixtures-worker/assets");
    let mut out = Vec::new();
    let mut stack = vec![root];
    while let Some(dir) = stack.pop() {
        let entries = std::fs::read_dir(&dir)
            .unwrap_or_else(|e| panic!("fixture assets readable ({}): {e}", dir.display()));
        for entry in entries {
            let path = entry.expect("fixture asset entry").path();
            if path.is_dir() {
                stack.push(path);
            } else if path.extension().is_some_and(|e| e == "html") {
                out.push(std::fs::read_to_string(&path).expect("fixture asset readable"));
            }
        }
    }
    out
}

#[test]
fn differential_against_fixture_worker_documents() {
    let bodies = fixture_bodies();
    assert!(
        bodies.len() >= 60,
        "expected >= 60 fixture documents on disk, got {}",
        bodies.len()
    );
    for html in &bodies {
        check(html);
    }
}

#[test]
fn script_containing_markup_lookalikes() {
    check(r#"<script>var a = "</div>"; if (x<!--y) { z(); } //--></script><div>after</div>"#);
    check("<script><!-- document.write('<script>inner<\\/script>'); --></script><script>tail()</script>");
}

#[test]
fn script_type_filtering_and_index_consumption() {
    let html = concat!(
        "<script type=text/plain>data blob</script>",
        "<script type='application/ld+json'>{\"a\":1}</script>",
        "<script>real()</script>",
        "<script type=module src=/m.js></script>",
    );
    check(html);
    let v = scan_value(html);
    assert_eq!(v["scripts"][0]["scriptDomIndex"], 2);
    assert_eq!(v["scripts"][1]["scriptDomIndex"], 3);
    assert_eq!(v["scripts"][1]["kind"], "module");
}

#[test]
fn import_maps_are_captured_in_document_order() {
    let html = concat!(
        r#"<script type="importmap">{"imports":{"one":"/one.js"}}</script>"#,
        "<script type=module>import 'one'</script>",
        r#"<script type="importmap" nonce="r4nd0m">{"imports":{"two":"/two.js"}}</script>"#,
    );
    check(html);
    let v = scan_value(html);
    assert_eq!(v["importMaps"].as_array().unwrap().len(), 2);
    assert!(v["importMaps"][0]["body"].as_str().unwrap().contains("one"));
    assert_eq!(v["importMaps"][0]["nonce"], Value::Null);
    assert_eq!(v["importMaps"][1]["nonce"], "r4nd0m");
    assert_eq!(v["importMaps"][1]["scriptDomIndex"], 2);
    assert_eq!(v["scripts"][0]["scriptDomIndex"], 1);
}

#[test]
fn attributes_with_weird_quoting() {
    check(concat!(
        "<script src = ok.js defer async=async crossorigin=''></script>",
        "<script SRC=\"upper.js\" CrossOrigin=use-credentials></script>",
        "<iframe src='a.html' name=frame1></iframe>",
    ));
}

#[test]
fn uppercase_tags() {
    check(concat!(
        "<HTML><HEAD><TITLE>Shouty</TITLE><BASE HREF='/sub/'></HEAD>",
        "<BODY><SCRIPT>UP()</SCRIPT><IFRAME SRC=F.HTML></IFRAME></BODY></HTML>",
    ));
}

#[test]
fn title_with_entities_and_base_relative() {
    check("<title>a &amp; b &lt;c&gt;</title><base href=sub/dir/><script>x()</script>");
    check("<base target=_blank><base href=/late/><title>one</title><title>two</title>");
}

#[test]
fn unclosed_script_swallows_rest_of_document() {
    check("<div>before</div><script>tail = '<div>not a div</div>'");
    check("<title>never closed");
}

#[test]
fn iframe_sandbox_and_srcdoc_are_captured() {
    check(concat!(
        "<iframe src=a.html sandbox></iframe>",
        r#"<iframe srcdoc="<p>x</p>" sandbox="allow-scripts"></iframe>"#,
        "<iframe src=b.html sandbox=\"  ALLOW-FORMS  \"></iframe>",
    ));
    // An absent attribute and an empty one must stay distinguishable; the raw value is preserved.
    let v = scan_value("<iframe src=a.html></iframe><iframe src=b.html sandbox></iframe>");
    assert_eq!(v["iframes"][0]["sandbox"], Value::Null);
    assert_eq!(v["iframes"][1]["sandbox"], "");
}

#[test]
fn iframe_inside_select_and_tables() {
    // html5ever (since 0.39) follows the modern spec: no InSelect insertion
    // mode, so the iframe is a real element on both paths.
    check("<select><iframe src=inner.html name=n1></iframe></select>");
    check("<table><script>inTable()</script><tr><td><iframe src=cell.html></iframe></table>");
}

#[test]
fn svg_foreign_content_scripts() {
    check(concat!(
        "<svg><script>svgScript(1 < 2)</script></svg>",
        "<script>htmlAfterSvg()</script>",
    ));
    check("<svg><script><![CDATA[if (a < b && c > d) run();]]></script></svg>");
    check("<svg><svg><script>nested()</script></svg></svg><script>after()</script>");
}

#[test]
fn nested_template_scripts_are_skipped() {
    let html = concat!(
        "<template><script>t1()</script>",
        "<template><script>t2()</script></template></template>",
        "<script>live()</script>",
        "<template><iframe src=t.html></iframe></template>",
    );
    check(html);
    let document = parse_full(html);
    assert_eq!(document.query_selector_all("script").unwrap().len(), 3);
    let v = scan_value(html);
    assert_eq!(v["scripts"].as_array().unwrap().len(), 1);
    assert_eq!(v["scripts"][0]["body"], "live()");
    assert_eq!(v["scripts"][0]["scriptDomIndex"], 0);
    assert_eq!(v["iframes"].as_array().unwrap().len(), 0);
}

#[test]
fn noscript_content_is_inert() {
    let html = concat!(
        "<body><noscript><script>never()</script>",
        "<iframe src=fallback.html></iframe></noscript>",
        "<script>runs()</script></body>",
    );
    check(html);
    let document = parse_full(html);
    assert_eq!(document.query_selector_all("script").unwrap().len(), 1);
    assert_eq!(document.query_selector_all("iframe").unwrap().len(), 0);
    let v = scan_value(html);
    assert_eq!(v["scripts"].as_array().unwrap().len(), 1);
    assert_eq!(v["scripts"][0]["body"], "runs()");
    assert_eq!(v["scripts"][0]["scriptDomIndex"], 0);
    assert_eq!(v["iframes"].as_array().unwrap().len(), 0);
}

#[test]
fn noscript_in_head_stays_raw_text() {
    let html = "<head><noscript><script>never()</script></noscript></head>";
    check(html);
    let v = scan_value(html);
    assert_eq!(v["scripts"].as_array().unwrap().len(), 0);
    let document = parse_full(html);
    assert_eq!(document.query_selector_all("script").unwrap().len(), 0);
    let in_head = document.query_selector_all("head > noscript").unwrap();
    assert_eq!(in_head.len(), 1);
}

#[test]
fn blank_and_srcd_script_bodies() {
    let html = concat!(
        "<script>   \n\t  </script>",
        "<script src=/a.js>ignored inline text</script>",
    );
    check(html);
    let v = scan_value(html);
    assert_eq!(v["scripts"].as_array().unwrap().len(), 1);
    assert_eq!(v["scripts"][0]["scriptDomIndex"], 1);
    assert_eq!(v["scripts"][0]["body"], "");
}

#[test]
fn xhtml_cdata_script_body_matches_the_xml_parse() {
    let html = concat!(
        "<!DOCTYPE html PUBLIC \"-//W3C//DTD XHTML 1.1//EN\" ",
        "\"http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd\">\n",
        "<html xmlns=\"http://www.w3.org/1999/xhtml\"><head><title>t</title>",
        "</head><body><script type=\"text/javascript\"><![CDATA[\n",
        "  var x = 1 < 2;\n",
        "]]></script></body></html>",
    );
    check(html);
    let v = scan_value(html);
    let body = v["scripts"][0]["body"].as_str().unwrap();
    assert!(!body.contains("CDATA"), "markers survived: {body:?}");
    assert!(body.contains("var x = 1 < 2;"), "code lost: {body:?}");
}

#[test]
fn xml_prolog_document_also_strips_cdata() {
    let html = concat!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
        "<html xmlns=\"http://www.w3.org/1999/xhtml\"><head><title>t</title>",
        "</head><body><script><![CDATA[ var a = 1 < 2; ]]></script>",
        "</body></html>",
    );
    check(html);
    let v = scan_value(html);
    let body = v["scripts"][0]["body"].as_str().unwrap();
    assert!(!body.contains("CDATA"), "markers survived: {body:?}");
    assert!(body.contains("var a = 1 < 2;"), "code lost: {body:?}");
}

#[test]
fn xhtml_multi_and_empty_cdata_sections() {
    let html = concat!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
        "<html xmlns=\"http://www.w3.org/1999/xhtml\"><head><title>t</title>",
        "</head><body>",
        "<script><![CDATA[var a = 1;]]> <![CDATA[var b = 2;]]></script>",
        "<script><![CDATA[]]></script>",
        "</body></html>",
    );
    check(html);
    let v = scan_value(html);
    let scripts = v["scripts"].as_array().unwrap();
    assert_eq!(scripts.len(), 1, "empty-section script must drop out");
    let body = scripts[0]["body"].as_str().unwrap();
    assert!(body.contains("var a = 1;"), "first section lost: {body:?}");
    assert!(body.contains("var b = 2;"), "second section lost: {body:?}");
}

#[test]
fn html_document_keeps_cdata_markers_verbatim() {
    let html = concat!(
        "<!DOCTYPE html><html><head><title>t</title></head><body>",
        "<script><![CDATA[ var y = 1; ]]></script></body></html>",
    );
    check(html);
    let v = scan_value(html);
    let body = v["scripts"][0]["body"].as_str().unwrap();
    assert!(body.contains("<![CDATA["), "markers stripped: {body:?}");
}

#[test]
fn html_doctype_with_xhtml_later_on_its_line_parses_as_html() {
    let html = concat!(
        "<!DOCTYPE html><html><head><link rel=\"preconnect\" href=\"https://a/\">",
        "<link rel=\"preconnect\" href=\"https://b/\"><title>T</title>",
        "<script>var x = ct === \"application/xhtml+xml\";</script>",
        "</head><body><p>x</p></body></html>",
    );
    check(html);
    let document = parse_full(html);
    let doc: &BaseDocument = &document;
    let title = doc.query_selector_all("title").unwrap()[0];
    let parent = doc.get_node(title).and_then(|n| n.parent_id()).unwrap();
    assert_eq!(
        element_local(doc, parent),
        Some("head"),
        "title nested under a void element"
    );
    assert!(element_is_html_ns(doc, title), "parsed as XML, not HTML");
}

#[test]
fn internal_subset_doctype_with_xhtml_root_stays_xml() {
    let html = concat!(
        "<!DOCTYPE html [<!--x-->]><html xmlns=\"http://www.w3.org/1999/xhtml\">\n",
        "<head><title>t</title><script src=\"/a.js\" /><script>b();</script></head></html>",
    );
    check(html);
    let scripts = scan_value(html)["scripts"].as_array().unwrap().len();
    assert_eq!(
        scripts, 2,
        "self-closing script swallowed its sibling: parsed as HTML"
    );
}

#[test]
fn xhtml_doctype_after_prolog_misc_stays_xml() {
    let doctype = concat!(
        "<!DOCTYPE html PUBLIC \"-//W3C//DTD XHTML 1.0 Strict//EN\" ",
        "\"http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd\">\n",
    );
    let body = "<html><head><script src=\"/a.js\" /><script>b();</script></head></html>";

    for prolog_misc in [
        "<!-- comment before doctype -->\n",
        "<?xml-stylesheet href=\"theme.css\"?>\n",
    ] {
        let html = format!("{prolog_misc}{doctype}{body}");
        check(&html);
        let scripts = scan_value(&html)["scripts"].as_array().unwrap().len();
        assert_eq!(
            scripts, 2,
            "XHTML doctype after prolog misc was ignored: {html}"
        );
    }
}

#[test]
fn start_tag_text_inside_prolog_markup_keeps_the_xhtml_root() {
    for prolog in [
        "<!DOCTYPE html><!-- <svg> --><html ",
        "<!DOCTYPE html [<!ENTITY e \"<b>\">]><html ",
        "<!DOCTYPE html><html data-x=\"<b>\" ",
    ] {
        let html = format!(
            "{prolog}xmlns=\"http://www.w3.org/1999/xhtml\"><head><title>t</title>\
             <script src=\"/a.js\" /><script>b();</script></head></html>"
        );
        check(&html);
        let scripts = scan_value(&html)["scripts"].as_array().unwrap().len();
        assert_eq!(scripts, 2, "parsed as HTML: {html}");
    }
}

#[test]
fn html_doctype_sniff_ignores_xhtml_outside_the_doctype_and_root_namespace() {
    for html in [
        "<!DOCTYPE html><!-- XHTML --><html><head><script src=\"/a.js\" /><script>b();</script></head></html>",
        "<!DOCTYPE html><htmlish xmlns=\"http://www.w3.org/1999/xhtml\"><head><script src=\"/a.js\" /><script>b();</script></head></htmlish>",
        "<!DOCTYPE html><html data-note=\"xhtml\"><head><script src=\"/a.js\" /><script>b();</script></head></html>",
        "<!DOCTYPE html><html>text says xhtml<head><script src=\"/a.js\" /><script>b();</script></head></html>",
        "<htmlish xmlns=\"http://www.w3.org/1999/xhtml\"><head><script src=\"/a.js\" /><script>b();</script></head></htmlish>",
        "<!DOCTYPE html><html\u{000c}xmlns=\"http://www.w3.org/1999/xhtml\"><head><script src=\"/a.js\" /><script>b();</script></head></html>",
        "<!DOCTYPE html>\n<html xmlns=\"http://www.w3.org/1999/xhtml\"><head><script src=\"/a.js\" /><script>b();</script></head></html>",
    ] {
        check(html);
        let scripts = scan_value(html)["scripts"].as_array().unwrap().len();
        assert_eq!(scripts, 1, "misrouted as XML: {html}");
    }
}

#[test]
fn xml_stylesheet_processing_instruction_is_not_an_xml_declaration() {
    let html = concat!(
        "<?xml-stylesheet href=\"theme.css\"?><html><head>",
        "<script src=\"/a.js\" /><script>b();</script></head></html>",
    );
    check(html);
    assert_eq!(scan_value(html)["scripts"].as_array().unwrap().len(), 1);
}

#[test]
fn xhtml_self_closing_script_does_not_swallow_siblings() {
    let html = concat!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
        "<html xmlns=\"http://www.w3.org/1999/xhtml\"><head><title>t</title>",
        "<script src=\"/resources/testharness.js\" type=\"text/javascript\" />",
        "<script src=\"/resources/testharnessreport.js\" type=\"text/javascript\" />",
        "<style type=\"text/css\"><![CDATA[ div { color: red } ]]></style>",
        "</head><body><script>run();</script></body></html>",
    );
    check(html);
    let v = scan_value(html);
    let scripts = v["scripts"].as_array().unwrap();
    assert_eq!(scripts.len(), 3, "sibling scripts lost: {scripts:?}");
    assert_eq!(scripts[1]["src"], "/resources/testharnessreport.js");
    assert_eq!(scripts[2]["body"], "run();");
}

#[test]
fn xhtml_self_closing_iframe_does_not_swallow_siblings() {
    let html = concat!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
        "<html xmlns=\"http://www.w3.org/1999/xhtml\"><head><title>t</title>",
        "</head><body>",
        "<iframe id=\"subset1\" src=\"iframe1.xml\" />",
        "<iframe id=\"subset2\" src=\"iframe2.xml\" />",
        "</body></html>",
    );
    check(html);
    let v = scan_value(html);
    let iframes = v["iframes"].as_array().unwrap();
    assert_eq!(iframes.len(), 2, "second iframe swallowed: {iframes:?}");
    assert_eq!(iframes[1]["src"], "iframe2.xml");
}

#[test]
fn iframe_loading_attribute_is_scanned() {
    let html = concat!(
        "<html><body>",
        "<iframe src=\"a.html\"></iframe>",
        "<iframe src=\"b.html\" loading=\"lazy\"></iframe>",
        "<iframe src=\"c.html\" LOADING=\"LAZY\"></iframe>",
        "<iframe src=\"d.html\" loading=\"eager\"></iframe>",
        "</body></html>",
    );
    check(html);
    let v = scan_value(html);
    let iframes = v["iframes"].as_array().unwrap();
    assert_eq!(iframes.len(), 4);
    assert!(iframes[0]["loading"].is_null());
    assert_eq!(iframes[1]["loading"], "lazy");
    assert_eq!(iframes[2]["loading"], "LAZY");
    assert_eq!(iframes[3]["loading"], "eager");
}

#[test]
fn iframe_name_and_id_are_scanned() {
    let html = concat!(
        "<html><body>",
        "<iframe src=\"a.html\" name=\"named\" id=\"first\"></iframe>",
        "<iframe src=\"b.html\" id=\"second\"></iframe>",
        "<iframe src=\"c.html\"></iframe>",
        "</body></html>",
    );
    check(html);
    let v = scan_value(html);
    let iframes = v["iframes"].as_array().unwrap();
    assert_eq!(iframes.len(), 3);
    assert_eq!(iframes[0]["name"], "named");
    assert_eq!(iframes[0]["id"], "first");
    assert!(iframes[1]["name"].is_null());
    assert_eq!(iframes[1]["id"], "second");
    assert!(iframes[2]["id"].is_null());
}

#[test]
fn xhtml_script_body_expands_char_refs() {
    let html = concat!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
        "<html xmlns=\"http://www.w3.org/1999/xhtml\"><head><title>t</title>",
        "</head><body><script>if (a &lt; b &amp;&amp; c &gt; d) run(&apos;x&#41;&apos;);",
        "</script></body></html>",
    );
    check(html);
    let v = scan_value(html);
    let body = v["scripts"][0]["body"].as_str().unwrap();
    assert_eq!(body, "if (a < b && c > d) run('x)');");
}

#[test]
fn source_scan_outline_and_font_signals_match_contract() {
    // Real canvas enables full outlines (including non-Latin).
    let canvas = scan_value("<canvas width=100></canvas><p>漢字 한글 →</p>")["source"].clone();
    assert_eq!(canvas["fonts"]["outline"], true);
    assert_eq!(canvas["fonts"]["outlineNonLatin"], true);
    assert_eq!(canvas["fonts"]["cjk"], true);
    assert_eq!(canvas["fonts"]["symbols"], true);
    assert_eq!(canvas["fonts"]["scripts"], json!(["Hang"]));

    // Canvas in attribute, comment, or script does not enable outlines.
    for fake in [
        r#"<div data-tag="<canvas></canvas>"><p>漢字</p></div>"#,
        "<!-- <canvas></canvas> --><p>漢字</p>",
        r#"<script>const s = "<canvas></canvas>";</script><p>漢字</p>"#,
        r#"<div title="</x><canvas>">t</div>"#,
    ] {
        let f = &scan_value(fake)["source"]["fonts"];
        assert_eq!(f["outline"], false, "fake canvas: {fake}");
        assert_eq!(f["outlineNonLatin"], false, "fake canvas: {fake}");
    }

    // Latin-only SVG text keeps non-Latin faces lazy; non-Latin SVG text (including named
    // entities decoded by html5ever) upgrades to full outlines.
    let latin_svg = scan_value("<svg><text>Hello &mdash; café</text></svg><p>漢字</p>");
    assert_eq!(latin_svg["source"]["fonts"]["outline"], true);
    assert_eq!(latin_svg["source"]["fonts"]["outlineNonLatin"], false);
    assert_eq!(latin_svg["source"]["fonts"]["cjk"], true);

    for non_latin_svg in [
        "<svg><text>漢</text></svg>",
        "<svg><text>&#x6F22;</text></svg>",
        "<svg><text>&infin;</text></svg>",
        "<svg width=100%/><text>漢</text></svg>",
        r#"<svg data-x="a/>b"><text>漢</text></svg>"#,
        r#"<svg><rect data-x="</svg>"/><text>漢</text></svg>"#,
        "<svg><!-- </svg> --><text>漢</text></svg>",
        "<svg><!-- </svg> --!><text>漢</text></svg>",
        "<svg><![CDATA[</svg>]]><text>漢</text></svg>",
        "<svg><foreignObject><textarea></svg></textarea></foreignObject><text>漢</text></svg>",
        "<svg><foreignObject><style>/* </svg> */</style></foreignObject><text>漢</text></svg>",
        "<svg><foreignObject><title></svg></title><p>hi</p></foreignObject><text>漢</text></svg>",
        "<svg><foreignObject><span></svg></span></foreignObject><text>漢</text></svg>",
        "<svg><foreignObject><svg><p>x</p></foreignObject><text>漢</text></svg>",
        "<svg><desc><textarea></svg></textarea></desc><text>漢</text></svg>",
        "<head><title>d</title></head><svg><title><title></svg></title><p>x</p></title><text>漢</text></svg>",
        r#"<iframe srcdoc="<svg><text>Hello</text></svg>"></iframe>"#,
        r#"<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script src="a.js"/><canvas></canvas></html>"#,
    ] {
        let f = &scan_value(non_latin_svg)["source"]["fonts"];
        assert_eq!(f["outline"], true, "{non_latin_svg}");
        assert_eq!(f["outlineNonLatin"], true, "{non_latin_svg}");
    }

    // Icon-only SVG followed by HTML <text> does not request outlines.
    let icon_only = scan_value("<svg><rect/></svg><text>outside</text>");
    assert_eq!(icon_only["source"]["fonts"]["outline"], false);
    assert_eq!(icon_only["source"]["fonts"]["outlineNonLatin"], false);
}

#[test]
fn source_scan_serif_mono_lang_doctype_and_events_are_chunk_invariant() {
    let cases = [
        (
            "<!doctype html><p style='font-family:sans-serif'>plain</p>",
            false,
            false,
            false,
            Some(("<!DOCTYPE html>", 15usize)),
        ),
        (
            " \n<!-- a --><!----><!DOCTYPE html><style>body{font-family:DM%20Mono,serif}</style>",
            true,
            true,
            false,
            Some(("<!DOCTYPE html>", 34usize)),
        ),
        (
            "  <!-- a -->\n<!DOCTYPE html PUBLIC \"x\"><button onclick='go()'>Roboto   Slab</button>",
            false,
            true,
            true,
            Some(("<!DOCTYPE html PUBLIC \"x\">", 39usize)),
        ),
        (
            "<!DOCTYPE html SYSTEM \"about:legacy-compat\"><p>sans-serifserif</p>",
            false,
            true,
            false,
            Some(("<!DOCTYPE html SYSTEM \"about:legacy-compat\">", 44usize)),
        ),
        (
            "<!doctypes><p>serifsans-serif</p><p class='font-mono'>Book  Antiqua</p>",
            true,
            true,
            false,
            None,
        ),
        (
            "<!-- a --> b --><!doctype html><p>one = 1; sans-serif only</p>",
            false,
            false,
            false,
            None,
        ),
    ];

    for (html, want_mono, want_serif, want_ev, want_dt) in cases {
        let whole = scan_value(html);
        let src = &whole["source"];
        assert_eq!(src["fonts"]["mono"], want_mono, "mono: {html}");
        assert_eq!(src["fonts"]["serif"], want_serif, "serif: {html}");
        assert_eq!(src["eventHandlerAttributes"], want_ev, "ev: {html}");
        match want_dt {
            Some((markup, end)) => {
                assert_eq!(src["doctype"]["markup"], markup, "dt markup: {html}");
                assert_eq!(src["doctype"]["utf8End"], end, "dt end: {html}");
            }
            None => assert!(src["doctype"].is_null(), "dt none: {html}"),
        }
        for chunk_bytes in [1, 2, 3, 5, 7, 16, 64] {
            assert_eq!(
                scan_in_chunks(html, chunk_bytes),
                whole,
                "chunk={chunk_bytes} for {html}"
            );
        }
    }
}

#[test]
fn source_scan_cjk_regions_and_script_numeric_refs() {
    let jp = scan_value("<html lang='ja-JP'><p>x</p></html>");
    assert_eq!(jp["source"]["fonts"]["cjkRegions"], json!(["JP"]));
    let tc = scan_value("<div xml:lang='zh_Hant'>x</div>");
    assert_eq!(tc["source"]["fonts"]["cjkRegions"], json!(["TC"]));
    let neg = scan_value("<div lang='javascript'>x</div>");
    assert_eq!(neg["source"]["fonts"]["cjkRegions"], json!([]));
    let script_ref = scan_value("<script>el.innerHTML = '&#x6F22;';</script>");
    assert_eq!(script_ref["source"]["fonts"]["cjk"], true);
}

#[test]
fn xhtml_cdata_content_keeps_refs_literal() {
    let html = concat!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
        "<html xmlns=\"http://www.w3.org/1999/xhtml\"><head><title>t</title>",
        "</head><body><script>var a = &quot;x&quot;;<![CDATA[var b = \"&quot;\";]]>",
        "</script></body></html>",
    );
    check(html);
    let v = scan_value(html);
    let body = v["scripts"][0]["body"].as_str().unwrap();
    assert_eq!(body, "var a = \"x\";var b = \"&quot;\";");
}

#[test]
fn xhtml_ref_window_edge_lands_mid_character() {
    let html = concat!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
        "<html xmlns=\"http://www.w3.org/1999/xhtml\"><head><title>t</title>",
        "</head><body><script>var s = \"&京都府京都市京都区;\" + (a &amp;&amp; b);",
        "</script></body></html>",
    );
    let v = scan_value(html);
    let body = v["scripts"][0]["body"].as_str().unwrap();
    assert!(
        body.contains("\"&京都府京都市京都区;\""),
        "text mangled: {body:?}"
    );
    assert!(body.contains("(a && b)"), "refs lost: {body:?}");
}

#[test]
fn xhtml_unknown_and_bare_ampersands_survive() {
    let html = concat!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
        "<html xmlns=\"http://www.w3.org/1999/xhtml\"><head><title>t</title>",
        "</head><body><script><![CDATA[if (a && b) f(&nope; &verylongentityname;);]]>",
        "</script></body></html>",
    );
    let v = scan_value(html);
    let body = v["scripts"][0]["body"].as_str().unwrap();
    assert_eq!(body, "if (a && b) f(&nope; &verylongentityname;);");
}

#[test]
fn html_document_still_ignores_self_closing_raw_text() {
    let html = concat!(
        "<!DOCTYPE html><html><head><title>t</title>",
        "<script src=\"a.js\" />",
        "<script src=\"b.js\"></script>",
        "</head><body>&lt;kept&gt;<script>x(&lt;1);</script></body></html>",
    );
    check(html);
    let v = scan_value(html);
    let scripts = v["scripts"].as_array().unwrap();
    assert_eq!(scripts.len(), 2, "unexpected script split: {scripts:?}");
    assert_eq!(scripts[1]["body"], "x(&lt;1);", "refs must stay verbatim");
}

#[test]
fn rcdata_and_rawtext_containers_do_not_leak() {
    check(concat!(
        "<textarea><script>notAScript()</script></textarea>",
        "<style>/* <script>alsoNot()</script> */</style>",
        "<xmp><iframe src=nope.html></iframe></xmp>",
        "<noembed><script>nope()</script></noembed>",
        "<script>yes()</script>",
    ));
}

#[test]
fn crossorigin_variants() {
    let v = scan_value(concat!(
        "<script src=a.js crossorigin></script>",
        "<script src=b.js crossorigin=anonymous></script>",
        "<script src=c.js></script>",
    ));
    assert_eq!(v["scripts"][0]["crossOrigin"], "");
    assert_eq!(v["scripts"][1]["crossOrigin"], "anonymous");
    assert_eq!(v["scripts"][2]["crossOrigin"], Value::Null);
}

#[test]
fn integrity_and_nonce_are_carried() {
    let v = scan_value(concat!(
        "<script src=a.js integrity=\"sha384-AAA\" crossorigin=anonymous></script>",
        "<script src=b.js integrity=\"  \"></script>",
        "<script nonce=\"r4nd0m\">inline()</script>",
        "<script src=c.js></script>",
    ));
    assert_eq!(v["scripts"][0]["integrity"], "sha384-AAA");
    assert_eq!(v["scripts"][0]["nonce"], Value::Null);
    assert_eq!(v["scripts"][1]["integrity"], Value::Null);
    assert_eq!(v["scripts"][2]["nonce"], "r4nd0m");
    assert_eq!(v["scripts"][3]["integrity"], Value::Null);
}

#[test]
fn modulepreload_links_follow_html_tokenization() {
    let cases: &[(&str, Value)] = &[
        (
            r#"<link data-note=">" rel="modulepreload" href="/a.js?x=1&amp;y=2" integrity="sha384-test" crossorigin="use-credentials">"#,
            json!([{"href": "/a.js?x=1&y=2", "nonce": null, "integrity": "sha384-test", "crossOrigin": "use-credentials"}]),
        ),
        (
            r#"<link rel="ModulePreload" as="script" href="/case.js" nonce="n1">"#,
            json!([{"href": "/case.js", "nonce": "n1", "integrity": null, "crossOrigin": null}]),
        ),
        (
            concat!(
                r#"<script>var s = '<link rel="modulepreload" href="/script.js">';</script>"#,
                r#"<!-- <link rel="modulepreload" href="/comment.js"> -->"#,
                r#"<template><link rel="modulepreload" href="/template.js"></template>"#,
                r#"<svg><link rel="modulepreload" href="/svg.js"></svg>"#,
                r#"<link rel="preload" as="script" href="/classic.js">"#,
                r#"<link rel="modulepreload" as="style" href="/style.css">"#,
            ),
            json!([]),
        ),
    ];
    for (html, expected) in cases {
        check(html);
        assert_eq!(
            scan_value(html)["modulePreloads"],
            *expected,
            "modulePreloads for:\n{html}"
        );
    }
}

#[test]
fn meta_csp_is_captured_in_document_order() {
    let v = scan_value(concat!(
        "<meta charset=utf-8>",
        "<meta http-equiv=\"Content-Security-Policy\" content=\"script-src 'self'\">",
        "<meta http-equiv=\"Content-Security-Policy-Report-Only\" content=\"script-src 'none'\">",
        "<meta http-equiv=\"content-security-policy\" content=\"default-src https:\">",
        "<template><meta http-equiv=\"content-security-policy\" content=\"script-src 'none'\"></template>",
    ));
    let csp = v["metaCsp"].as_array().unwrap();
    assert_eq!(csp.len(), 2);
    assert_eq!(csp[0], "script-src 'self'");
    assert_eq!(csp[1], "default-src https:");
}

// html5ever's tokenizer drops a leading U+FEFF on every `feed`, and the scanner feeds it once per
// chunk, so only the document's own first character is a BOM: one that starts a later chunk is
// part of the script text.
#[test]
fn a_byte_order_mark_inside_the_document_survives_chunking() {
    let html = "<script>window.x='aaa\u{feff}'</script>";
    let whole = scan_value(html);
    assert_eq!(
        scan_in_chunks(html, html.len()),
        whole,
        "one push reads the document"
    );
    let boundary = "<script>window.x='aaa".len();
    assert_eq!(
        scan_in_chunks(html, boundary),
        whole,
        "a U+FEFF that starts the second chunk is script text"
    );
}

#[test]
fn source_scan_review_regressions() {
    // 1. <svg><style> monospace sets mono=true across chunk boundaries.
    let svg_style = "<svg><style>text{font-family:monospace}</style><text>x</text></svg>";
    assert_eq!(scan_value(svg_style)["source"]["fonts"]["mono"], true);
    for chunk in [1usize, 3, 16, 64] {
        assert_eq!(
            scan_in_chunks(svg_style, chunk)["source"]["fonts"]["mono"],
            true
        );
    }

    // 2. <svg><foreignObject> without <text> stays lazy; Latin <text> keeps non-Latin lazy.
    let fo_only = r#"<svg viewBox="0 0 24 24"><foreignObject width="24" height="24"><span>i</span></foreignObject></svg>"#;
    assert_eq!(scan_value(fo_only)["source"]["fonts"]["outline"], false);
    assert_eq!(
        scan_value(fo_only)["source"]["fonts"]["outlineNonLatin"],
        false
    );
    let fo_text = r#"<svg viewBox="0 0 24 24"><foreignObject><span>i</span></foreignObject><text>a</text></svg><p>漢</p>"#;
    assert_eq!(scan_value(fo_text)["source"]["fonts"]["outline"], true);
    assert_eq!(
        scan_value(fo_text)["source"]["fonts"]["outlineNonLatin"],
        false
    );

    // 3. `sans-serif` never false-positives when tail/chunk boundaries land inside `sans-`.
    let short_sans = format!("XXXXsans-serif{}", "-".repeat(26));
    assert_eq!(scan_value(&short_sans)["source"]["fonts"]["serif"], false);
    for chunk in [1usize, 2, 3, 5, 16, 32] {
        assert_eq!(
            scan_in_chunks(&short_sans, chunk)["source"]["fonts"]["serif"],
            false
        );
    }
    for pad in 32725..=32742 {
        let prod_sans = format!("{}sans-serif{}", "a".repeat(pad), "-".repeat(40));
        assert_eq!(
            scan_in_chunks(&prod_sans, 32768)["source"]["fonts"]["serif"],
            false,
            "prod chunk pad={pad}"
        );
    }

    // 4. Unicode JS `\s` (NBSP) between two-word serif and DM Mono tokens.
    for html in ["<p>Roboto\u{00A0}Slab</p>", "<p>Book\u{00A0}Antiqua</p>"] {
        assert_eq!(scan_value(html)["source"]["fonts"]["serif"], true);
        for chunk in [1usize, 3, 7, 16] {
            assert_eq!(
                scan_in_chunks(html, chunk)["source"]["fonts"]["serif"],
                true
            );
        }
    }
    let nbsp_mono = "<p class=\"DM\u{00A0}Mono\">x</p>";
    assert_eq!(scan_value(nbsp_mono)["source"]["fonts"]["mono"], true);

    // 5. Wide separator run in `DM   Mono` across a 64 KiB style boundary.
    let style_dm = format!(
        "<style>{}DM{}Mono{}</style>",
        "x".repeat(65527),
        " ".repeat(33),
        "y".repeat(10)
    );
    assert_eq!(scan_value(&style_dm)["source"]["fonts"]["mono"], true);
    assert_eq!(
        scan_in_chunks(&style_dm, 32768)["source"]["fonts"]["mono"],
        true
    );

    // 6. Unterminated/oversized doctype body is bounded and returns null.
    let huge_doctype = format!("<!doctype html {}", "a".repeat(8192));
    assert_eq!(scan_value(&huge_doctype)["source"]["doctype"], Value::Null);
    let sys_two = r#"<!doctype html system "x" "y"><p>x"#;
    assert_eq!(
        scan_value(sys_two)["source"]["doctype"]["markup"],
        r#"<!DOCTYPE html SYSTEM "x">"#
    );

    // 7. Leading `=` before an attribute name must not swallow a following `on*` attribute.
    let eq_before_on = "<img src=x = onerror=alert(1)>";
    assert_eq!(
        scan_value(eq_before_on)["source"]["eventHandlerAttributes"],
        true
    );
    assert_eq!(
        scan_in_chunks(eq_before_on, 2)["source"]["eventHandlerAttributes"],
        true
    );

    // 8. Duplicate attributes keep only the first occurrence per HTML5.
    for html in [
        "<div class=x class=font-mono>hi</div>",
        "<div title=\"x\" title=\"\u{4E2D}\u{6587}\">hi</div>",
        "<div lang=\"en\" lang=\"ja\">hi</div>",
    ] {
        let whole = scan_value(html);
        assert_eq!(whole["source"]["fonts"]["mono"], false, "{html}");
        assert_eq!(whole["source"]["fonts"]["cjk"], false, "{html}");
        assert_eq!(whole["source"]["fonts"]["cjkRegions"], json!([]), "{html}");
        for chunk in [1usize, 3, 16] {
            assert_eq!(scan_in_chunks(html, chunk), whole, "{html} chunk={chunk}");
        }
    }

    // 9. Long `lang` attribute value stays chunk-invariant across the prolog boundary.
    let long_lang = format!(r#"<div lang="ja{}">hi</div>"#, " ".repeat(498));
    let expected_ja = json!(["JP"]);
    assert_eq!(
        scan_value(&long_lang)["source"]["fonts"]["cjkRegions"],
        expected_ja
    );
    for chunk in [1usize, 2, 16, 512] {
        assert_eq!(
            scan_in_chunks(&long_lang, chunk)["source"]["fonts"]["cjkRegions"],
            expected_ja,
            "long_lang chunk={chunk}"
        );
    }

    // 10. Quoted attribute values normalize CR/CRLF -> LF and NUL -> U+FFFD like html5ever.
    for (html, key, field, expected) in [
        ("<iframe id=\"a\rb\"></iframe>", "iframes", "id", "a\nb"),
        ("<iframe id=\"a\r\nb\"></iframe>", "iframes", "id", "a\nb"),
        (
            "<iframe id=\"a\0b\"></iframe>",
            "iframes",
            "id",
            "a\u{FFFD}b",
        ),
        ("<iframe src=\"a\rb\"></iframe>", "iframes", "src", "a\nb"),
        (
            "<iframe src=\"a\0b\"></iframe>",
            "iframes",
            "src",
            "a\u{FFFD}b",
        ),
        (
            "<script nonce=\"a\rb\">1</script>",
            "scripts",
            "nonce",
            "a\nb",
        ),
        (
            "<script nonce=\"a\0b\">1</script>",
            "scripts",
            "nonce",
            "a\u{FFFD}b",
        ),
    ] {
        check(html);
        let whole = scan_value(html);
        assert_eq!(whole[key][0][field], expected, "{html}");
        for chunk in [1usize, 7, 64] {
            assert_eq!(scan_in_chunks(html, chunk), whole, "{html} chunk={chunk}");
        }
    }

    // 11. Single tag with >4096 unique attrs stays bounded and still flags later `on*` handlers.
    let mut wide_tag = String::from("<div ");
    for i in 0..5_000u32 {
        use std::fmt::Write;
        let _ = write!(wide_tag, "a{i}=1 ");
    }
    wide_tag.push_str("onclick=x></div>");
    assert_eq!(
        scan_value(&wide_tag)["source"]["eventHandlerAttributes"],
        true
    );

    // 12. Foreign-content HTML breakout tags restore template inertness and meta CSP.
    let breakout = concat!(
        "<svg><p>",
        "<template><script>window.pwned=1</script></template>",
        "<meta http-equiv=\"content-security-policy\" content=\"script-src 'none'\">",
    );
    check(breakout);
    let breakout_scan = scan_value(breakout);
    assert_eq!(breakout_scan["scripts"].as_array().unwrap().len(), 0);
    assert_eq!(breakout_scan["metaCsp"], json!(["script-src 'none'"]));
    // Negative control: `<p>` inside `<svg><foreignObject>` does not break out of `<svg>`.
    let fo_p = "<svg><foreignObject><p>hi</p></foreignObject><text>a</text></svg><p>漢</p>";
    assert_eq!(scan_value(fo_p)["source"]["fonts"]["outline"], true);
    assert_eq!(
        scan_value(fo_p)["source"]["fonts"]["outlineNonLatin"],
        false
    );
    let fo_p_non_latin = "<svg><foreignObject><p>hi</p></foreignObject><text>漢</text></svg>";
    assert_eq!(
        scan_value(fo_p_non_latin)["source"]["fonts"]["outline"],
        true
    );
    assert_eq!(
        scan_value(fo_p_non_latin)["source"]["fonts"]["outlineNonLatin"],
        true
    );

    // 13. Real `<canvas>` and `<iframe srcdoc>` inside `<svg><foreignObject>` / `<math><mtext>`
    // request full outlines.
    for html in [
        "<svg><foreignObject><canvas id=c></canvas></foreignObject></svg>",
        "<svg><foreignObject><div><canvas></canvas></div></foreignObject></svg>",
        "<math><mtext><canvas></canvas></mtext></math>",
        r#"<svg><foreignObject><iframe srcdoc="<canvas></canvas>"></iframe></foreignObject></svg>"#,
    ] {
        let f = &scan_value(html)["source"]["fonts"];
        assert_eq!(f["outline"], true, "{html}");
        assert_eq!(f["outlineNonLatin"], true, "{html}");
    }

    // 14. XHTML `<script>` scans unescaped markup for `on*=` handlers (xml5ever parses them as
    // elements), while `<![CDATA[...]]>`, comments, PIs, and HTML `<script>` stay false.
    let xhtml_hdr = "<!DOCTYPE html PUBLIC \"-//W3C//DTD XHTML 1.1//EN\" \"http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd\">";
    for xhtml in [
        format!("{xhtml_hdr}<html><body><script>var s=\"<div onclick=x()>\";</script></body></html>"),
        format!("{xhtml_hdr}<html><body><script type=\"text/plain\"><span onmouseover=\"f()\"></span></script></body></html>"),
        format!("{xhtml_hdr}<html><body><script src=\"a.js\"><img onerror=\"g()\"/></script></body></html>"),
        format!("{xhtml_hdr}<html><body><script type=\"text/plain\"><!-- <![CDATA[ --><div onclick=\"x()\"></div></script></body></html>"),
        format!("{xhtml_hdr}<html><body><script type=\"text/plain\"><?pi <![CDATA[ ?><div onclick=\"x()\"></div></script></body></html>"),
    ] {
        assert_eq!(
            scan_value(&xhtml)["source"]["eventHandlerAttributes"],
            true,
            "{xhtml}"
        );
    }
    for neg in [
        format!("{xhtml_hdr}<html><body><script><![CDATA[var s=\"<div onclick=x()>\";]]></script></body></html>"),
        format!("{xhtml_hdr}<html><body><script type=\"text/plain\"><!-- <div onclick=\"x()\"></div> --></script></body></html>"),
        format!("{xhtml_hdr}<html><body><script type=\"text/plain\"><?pi <div onclick=\"x()\"></div> ?></script></body></html>"),
        "<!DOCTYPE html><script>var s=\"<div onclick=x()>\";</script>".to_string(),
    ] {
        assert_eq!(
            scan_value(&neg)["source"]["eventHandlerAttributes"],
            false,
            "{neg}"
        );
    }

    // 15. Arabic/Hebrew/Armenian/Syriac 2-byte UTF-8 fast-skip keeps exact script flags.
    for (html, expected_scripts) in [
        ("<p>مرحبا بالعالم مرحبا بالعالم</p>", json!(["Arab"])),
        ("<p>שלום עולם שלום עולם</p>", json!(["Hebr"])),
        ("<p>Բարև աշխարհ Բարև աշխարհ</p>", json!(["Armn"])),
        ("<p>مرحبا שלום Բարև</p>", json!(["Arab", "Hebr", "Armn"])),
        ("<p>ܫܠܡܐ ޝުކުރިއްޔާ</p>", json!([])),
    ] {
        let whole = scan_value(html);
        assert_eq!(
            whole["source"]["fonts"]["scripts"], expected_scripts,
            "{html}"
        );
        assert_eq!(
            scan_in_chunks(html, 5)["source"]["fonts"]["scripts"],
            expected_scripts
        );
    }

    // 16. `has_mono_face` across alignment offsets 0..=32 (SIMD128 on wasm32, scalar on host).
    for offset in 0..=32usize {
        let pad = "a".repeat(offset);
        for token in [
            "monospace",
            "FONT-MONO",
            "DM Mono",
            "DM+Mono",
            "DM%20Mono",
            "dm\t  mono",
        ] {
            let html = format!("<style>{pad}/* {token} */</style>");
            assert_eq!(
                scan_value(&html)["source"]["fonts"]["mono"],
                true,
                "offset={offset} token={token}"
            );
        }
        for neg in ["monopoly", "DMMono", "font_mono", "mono"] {
            let html = format!("<style>{pad}/* {neg} */</style>");
            assert_eq!(
                scan_value(&html)["source"]["fonts"]["mono"],
                false,
                "neg offset={offset} token={neg}"
            );
        }
    }
}

#[test]
fn cdata_inside_integration_point_is_scanned_and_not_markup() {
    let script_in_cdata =
        "<svg><foreignObject><![CDATA[1 > 0 <script src=evil.js></script>]]></foreignObject></svg>";
    check(script_in_cdata);
    assert_eq!(
        scan_value(script_in_cdata)["scripts"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    assert_eq!(
        scan_value("<svg><foreignObject><![CDATA[😀]]></foreignObject></svg>")["source"]["fonts"]
            ["emoji"],
        true
    );
    assert_eq!(
        scan_value("<svg><desc><![CDATA[漢字]]></desc></svg>")["source"]["fonts"]["cjk"],
        true
    );
    assert_eq!(
        scan_value("<math><mtext><![CDATA[漢]]></mtext></math>")["source"]["fonts"]["cjk"],
        true
    );

    // Negative control: once an HTML child is open inside `<foreignObject>`, the current node
    // is HTML, so `<![CDATA[` is a bogus comment up to `>` and a trailing script executes.
    let html_child_cdata = "<svg><foreignObject><div><![CDATA[1 > 0 <script src=real.js></script>]]></div></foreignObject></svg>";
    check(html_child_cdata);
    assert_eq!(
        scan_value(html_child_cdata)["scripts"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn integration_point_close_does_not_desync_foreign_scope() {
    for html in [
        "<svg><desc></svg></desc><textarea><script>alert(1)</script></textarea>",
        "<svg><title></svg></title><title><script>alert(1)</script></title>",
        "<math><mtext></math></mtext><textarea><script>alert(1)</script></textarea>",
        "<svg><desc><p>a</svg></desc><textarea><script>alert(1)</script></textarea>",
        "<svg><foreignObject><span></foreignObject></svg><textarea><script>alert(1)</script></textarea>",
    ] {
        check(html);
        assert_eq!(
            scan_value(html)["scripts"].as_array().unwrap().len(),
            0,
            "{html}"
        );
    }
}

#[test]
fn foreign_end_tag_breakouts_and_mglyph_stay_spec_aligned() {
    for html in [
        "<svg></br><iframe src=f.html></iframe>",
        "<svg></br><title>real title</title>",
        "<svg></br><base href=/b/>",
        r#"<svg></p><script>var a = "<div>x</script>"#,
        "<math><mi><mglyph><iframe src=i.html></iframe></mglyph></mi></math>",
        r#"<math><mi><malignmark><noframes><plaintext><mo><meta http-equiv=content-security-policy content="default-src 'none'">"#,
    ] {
        check(html);
    }
    assert_eq!(
        scan_value("<svg></br><iframe src=f.html></iframe>")["iframes"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        scan_value("<math><mi><mglyph><iframe src=i.html></iframe></mglyph></mi></math>")
            ["iframes"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        scan_value(
            r#"<math><mi><malignmark><noframes><plaintext><mo><meta http-equiv=content-security-policy content="default-src 'none'">"#
        )["metaCsp"],
        json!(["default-src 'none'"])
    );

    for html in [
        "<math><mi><keygen><mglyph><iframe src=i.html></iframe></mglyph></mi></math>",
        "<math><mtext><td><malignmark><iframe src=i.html></iframe></malignmark></mtext></math>",
        "<math><mo><image><mglyph><iframe src=i.html></iframe></mglyph></mo></math>",
        "<math><mn><basefont><mglyph><iframe src=i.html></iframe></mglyph></mn></math>",
        "<math><ms><body><mglyph><iframe src=i.html></iframe></mglyph></ms></math>",
    ] {
        check(html);
        assert_eq!(
            scan_value(html)["iframes"].as_array().unwrap().len(),
            0,
            "{html}"
        );
    }

    // Negative control: a real stacking HTML child (`<span>`) leaves direct MathML text
    // integration, so `<mglyph>` is parsed as HTML and nested HTML tags stay in HTML mode.
    let stacking_csp = r#"<math><mi><span><mglyph><meta http-equiv=content-security-policy content="default-src 'none'"></mglyph></span></mi></math>"#;
    check(stacking_csp);
    assert_eq!(
        scan_value(stacking_csp)["metaCsp"],
        json!(["default-src 'none'"])
    );
    let stacking_iframe =
        "<math><mi><span><mglyph><iframe src=i.html></iframe></mglyph></span></mi></math>";
    assert_eq!(
        scan_value(stacking_iframe)["iframes"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn mismatched_foreign_end_tags_stay_linear() {
    let n = 20_000;
    let nested = format!("{}{}", "<svg>".repeat(n), "</math>".repeat(n));
    assert_eq!(scan_value(&nested)["scripts"].as_array().unwrap().len(), 0);
    let behind_style = format!(
        "<svg><desc></svg></desc><style>{}{}",
        "<svg>".repeat(n),
        "</math>".repeat(n)
    );
    assert_eq!(
        scan_value(&behind_style)["scripts"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
}

#[test]
fn uppercase_attrs_and_mixed_case_tags_match_lowercase_scan() {
    let cases = [
        (
            r#"<div ONCLICK="f()" LANG="ja" CLASS="font-mono"><p>hi</p></div>"#,
            r#"<div onclick="f()" lang="ja" class="font-mono"><p>hi</p></div>"#,
        ),
        (
            r#"<div STYLE="font-family:monospace" XML:LANG="zh-TW">x</div>"#,
            r#"<div style="font-family:monospace" xml:lang="zh-TW">x</div>"#,
        ),
        (
            r#"<LINK REL="MODULEPRELOAD" HREF="/a.js"><IFRAME SRC="x.html"></IFRAME><META HTTP-EQUIV="Content-Security-Policy" CONTENT="default-src 'self'">"#,
            r#"<link rel="MODULEPRELOAD" href="/a.js"><iframe src="x.html"></iframe><meta http-equiv="Content-Security-Policy" content="default-src 'self'">"#,
        ),
        (
            r#"<SVG><TEXT>漢</TEXT></SVG>"#,
            r#"<svg><text>漢</text></svg>"#,
        ),
    ];
    for (upper, lower) in cases {
        check(upper);
        assert_eq!(scan_value(upper), scan_value(lower), "{upper}");
    }
}

#[test]
fn deferred_formatting_element_reconstruction_and_adoption_preserve_attrs() {
    let cases = [
        // Reconstructed across `<p>` implicit close with multiple attributes.
        (
            r#"<p><b class="x" data-k="v">one</p><p>two</b></p>"#,
            r#"<p><b class="x" data-k="v">one</b></p><p><b class="x" data-k="v">two</b></p>"#,
        ),
        // Adoption agency splits `<a>` and preserves its `href` on both halves.
        (
            r#"<p><a href="1">x<a href="2">y</a></p>"#,
            r#"<p><a href="1">x</a><a href="2">y</a></p>"#,
        ),
        // Noah's Ark clause caps identical active formatting entries at 3.
        (
            r#"<p><b class="a"><b class="a"><b class="a"><b class="a">one</p><p>two</p>"#,
            r#"<p><b class="a"><b class="a"><b class="a"><b class="a">one</b></b></b></b></p><p><b class="a"><b class="a"><b class="a">two</b></b></b></p>"#,
        ),
    ];
    for (input, expected_body_inner) in cases {
        let dom = crate::DomHandle::new(input, "https://example.test/");
        let body = dom.query_selector("body").unwrap() as u32;
        assert_eq!(dom.inner_html(body), expected_body_inner, "{input}");
    }
}
