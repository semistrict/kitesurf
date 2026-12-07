// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

//! Tokenizes HTML to collect script, import-map, iframe, and source-font metadata before setup.

use super::source_scan::{DoctypeScanner, SerifScanner, SourceScan, SourceScanState};
use html5ever::tendril::StrTendril;
use html5ever::tokenizer::states::RawKind;
use html5ever::tokenizer::{
    BufferQueue, Tag, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
use serde::Serialize;
use std::cell::RefCell;
use wasm_bindgen::prelude::*;

/// Initial byte slice size used to settle XHTML sniffing, BOM stripping, and leading DOCTYPE
/// before feeding the rest of a chunk through the tokenizer without extra prefix copies.
const INITIAL_SNIFF_STEP_BYTES: usize = 512;
const MAX_XML_ENTITY_LOOKAHEAD_CHARS: usize = 10;
const MAX_UTF8_CONT_BACKUP_BYTES: usize = 3;
const UTF8_CONT_MASK: u8 = 0xC0;
const UTF8_CONT_TAG: u8 = 0x80;

#[derive(Serialize)]
pub(crate) struct ScanScript {
    pub src: Option<String>,
    pub kind: &'static str,
    pub defer: bool,
    #[serde(rename = "async")]
    pub is_async: bool,
    pub body: String,
    #[serde(rename = "crossOrigin")]
    pub cross_origin: Option<String>,
    pub integrity: Option<String>,
    pub nonce: Option<String>,
    #[serde(rename = "scriptDomIndex")]
    pub script_dom_index: usize,
}

#[derive(Serialize)]
pub(crate) struct ScanIframe {
    pub src: Option<String>,
    pub srcdoc: Option<String>,
    pub sandbox: Option<String>,
    pub name: Option<String>,
    pub id: Option<String>,
    pub loading: Option<String>,
    #[serde(rename = "docOrderIndex")]
    pub doc_order_index: usize,
}

#[derive(Serialize)]
pub(crate) struct ScanImportMap {
    pub body: String,
    #[serde(rename = "scriptDomIndex")]
    pub script_dom_index: usize,
    #[serde(rename = "baseHref")]
    pub base_href: Option<String>,
    pub nonce: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct ScanModulePreload {
    pub href: String,
    pub nonce: Option<String>,
    pub integrity: Option<String>,
    #[serde(rename = "crossOrigin")]
    pub cross_origin: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct ScanResult {
    pub title: String,
    #[serde(rename = "baseHref")]
    pub base_href: Option<String>,
    #[serde(rename = "metaCsp")]
    pub meta_csp: Vec<String>,
    #[serde(rename = "importMaps")]
    pub import_maps: Vec<ScanImportMap>,
    pub scripts: Vec<ScanScript>,
    pub iframes: Vec<ScanIframe>,
    #[serde(rename = "modulePreloads")]
    pub module_preloads: Vec<ScanModulePreload>,
    pub source: SourceScan,
}

enum Capture {
    Script {
        attrs: ScriptAttrs,
        body: String,
        index: Option<usize>,
        foreign: bool,
        nesting: usize,
    },
    Title {
        text: String,
    },
}

/// Script attributes `finish_script` reads, resolved in one pass over `tag.attrs`.
#[derive(Default)]
struct ScriptAttrs {
    type_: Option<String>,
    src: Option<String>,
    cross_origin: Option<String>,
    integrity: Option<String>,
    nonce: Option<String>,
    nomodule: bool,
    defer: bool,
    is_async: bool,
}

impl ScriptAttrs {
    fn new(tag: &Tag) -> Self {
        let mut attrs = ScriptAttrs::default();
        for attr in &tag.attrs {
            let name: &str = attr.name.local.as_ref();
            let value: &str = attr.value.as_ref();
            match name {
                "type" if attrs.type_.is_none() => {
                    attrs.type_ = Some(value.trim().to_ascii_lowercase());
                }
                "src" if attrs.src.is_none() => attrs.src = Some(value.trim().to_string()),
                "crossorigin" if attrs.cross_origin.is_none() => {
                    attrs.cross_origin = Some(value.to_string());
                }
                "integrity" if attrs.integrity.is_none() => {
                    let trimmed = value.trim();
                    if !trimmed.is_empty() {
                        attrs.integrity = Some(trimmed.to_string());
                    }
                }
                "nonce" if attrs.nonce.is_none() => {
                    if !value.is_empty() {
                        attrs.nonce = Some(value.to_string());
                    }
                }
                "nomodule" => attrs.nomodule = true,
                "defer" => attrs.defer = true,
                "async" => attrs.is_async = true,
                _ => {}
            }
        }
        attrs
    }
}

fn decode_xml_refs(text: &str) -> String {
    if !text.contains('&') {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let tail = &rest[amp..];
        let semi = tail[1..]
            .char_indices()
            .take(MAX_XML_ENTITY_LOOKAHEAD_CHARS)
            .find(|(_, c)| *c == ';')
            .map(|(i, _)| i + 1);
        let Some(semi) = semi else {
            out.push('&');
            rest = &tail[1..];
            continue;
        };
        let name = &tail[1..semi];
        let decoded = match name {
            "lt" => Some('<'),
            "gt" => Some('>'),
            "amp" => Some('&'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ => name
                .strip_prefix('#')
                .and_then(|n| match n.strip_prefix(['x', 'X']) {
                    Some(hex) => u32::from_str_radix(hex, 16).ok(),
                    None => n.parse::<u32>().ok(),
                })
                .and_then(char::from_u32),
        };
        match decoded {
            Some(c) => {
                out.push(c);
                rest = &tail[semi + 1..];
            }
            None => {
                out.push('&');
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn xml_script_text(body: &str) -> String {
    let mut out = String::with_capacity(body.len());
    let mut rest = body;
    while let Some(start) = rest.find("<![CDATA[") {
        out.push_str(&decode_xml_refs(&rest[..start]));
        let after = &rest[start + "<![CDATA[".len()..];
        let Some(end) = after.find("]]>") else {
            out.push_str(after);
            return out;
        };
        out.push_str(&after[..end]);
        rest = &after[end + "]]>".len()..];
    }
    out.push_str(&decode_xml_refs(rest));
    out
}

fn tag_attr<'a>(tag: &'a Tag, name: &str) -> Option<&'a str> {
    tag.attrs
        .iter()
        .find(|a| &*a.name.local == name)
        .map(|a| a.value.as_ref())
}

/// WHATWG foreign-content HTML breakout start tags (`html5ever` `rules.rs:1638-1642`).
fn is_foreign_breakout_tag(name: &[u8]) -> bool {
    matches!(
        name,
        b"b" | b"big"
            | b"blockquote"
            | b"body"
            | b"br"
            | b"center"
            | b"code"
            | b"dd"
            | b"div"
            | b"dl"
            | b"dt"
            | b"em"
            | b"embed"
            | b"h1"
            | b"h2"
            | b"h3"
            | b"h4"
            | b"h5"
            | b"h6"
            | b"head"
            | b"hr"
            | b"i"
            | b"img"
            | b"li"
            | b"listing"
            | b"menu"
            | b"meta"
            | b"nobr"
            | b"ol"
            | b"p"
            | b"pre"
            | b"ruby"
            | b"s"
            | b"small"
            | b"span"
            | b"strong"
            | b"strike"
            | b"sub"
            | b"sup"
            | b"table"
            | b"tt"
            | b"u"
            | b"ul"
            | b"var"
    )
}

fn is_foreign_breakout_start(tag: &Tag) -> bool {
    let name: &str = tag.name.as_ref();
    is_foreign_breakout_tag(name.as_bytes())
        || (name == "font"
            && tag
                .attrs
                .iter()
                .any(|a| matches!(a.name.local.as_ref(), "color" | "face" | "size")))
}

const FOREIGN_SCOPE_COUNT: usize = 12;

#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
enum ForeignScope {
    Svg = 0,
    Math = 1,
    MathMglyph = 2,
    MathMalignmark = 3,
    SvgForeignObject = 4,
    SvgDesc = 5,
    SvgTitle = 6,
    MathMi = 7,
    MathMo = 8,
    MathMn = 9,
    MathMs = 10,
    MathMtext = 11,
}

impl ForeignScope {
    #[inline]
    fn is_foreign_content(self) -> bool {
        matches!(
            self,
            Self::Svg | Self::Math | Self::MathMglyph | Self::MathMalignmark
        )
    }

    #[inline]
    fn is_mathml_content(self) -> bool {
        matches!(self, Self::Math | Self::MathMglyph | Self::MathMalignmark)
    }

    #[inline]
    fn is_mathml_text_integration(self) -> bool {
        matches!(
            self,
            Self::MathMi | Self::MathMo | Self::MathMn | Self::MathMs | Self::MathMtext
        )
    }

    /// Whether a start tag with this scope needs an SVG (rather than MathML) parent.
    #[inline]
    fn svg_parent(self) -> bool {
        matches!(
            self,
            Self::Svg | Self::SvgForeignObject | Self::SvgDesc | Self::SvgTitle
        )
    }
}

/// Scope a foreign-content element name pushes or closes, per `html5ever`'s foreign rules.
#[inline]
fn foreign_scope_of(name: &[u8]) -> Option<ForeignScope> {
    Some(match name {
        b"svg" => ForeignScope::Svg,
        b"math" => ForeignScope::Math,
        b"foreignobject" => ForeignScope::SvgForeignObject,
        b"desc" => ForeignScope::SvgDesc,
        b"title" => ForeignScope::SvgTitle,
        b"mi" => ForeignScope::MathMi,
        b"mo" => ForeignScope::MathMo,
        b"mn" => ForeignScope::MathMn,
        b"ms" => ForeignScope::MathMs,
        b"mtext" => ForeignScope::MathMtext,
        b"mglyph" => ForeignScope::MathMglyph,
        b"malignmark" => ForeignScope::MathMalignmark,
        _ => return None,
    })
}

#[derive(Clone, Copy)]
struct ForeignFrame {
    scope: ForeignScope,
    html_depth: u32,
}

fn is_non_stacking_html_tag(name: &[u8]) -> bool {
    matches!(
        name,
        b"area"
            | b"base"
            | b"basefont"
            | b"bgsound"
            | b"body"
            | b"br"
            | b"caption"
            | b"col"
            | b"colgroup"
            | b"embed"
            | b"frame"
            | b"head"
            | b"hr"
            | b"html"
            | b"image"
            | b"img"
            | b"input"
            | b"keygen"
            | b"link"
            | b"meta"
            | b"param"
            | b"source"
            | b"tbody"
            | b"td"
            | b"tfoot"
            | b"th"
            | b"thead"
            | b"tr"
            | b"track"
            | b"wbr"
    )
}

#[derive(Default)]
struct ScanState {
    title: Option<String>,
    base_href: Option<String>,
    meta_csp: Vec<String>,
    import_maps: Vec<ScanImportMap>,
    scripts: Vec<ScanScript>,
    iframes: Vec<ScanIframe>,
    module_preloads: Vec<ScanModulePreload>,
    capture: Option<Capture>,
    template_depth: usize,
    foreign_stack: Vec<ForeignFrame>,
    /// Per-scope counts in the trailing `html_depth == 0` segment, keeping mismatched closes O(1).
    segment_counts: [u32; FOREIGN_SCOPE_COUNT],
    saved_segment_counts: Vec<[u32; FOREIGN_SCOPE_COUNT]>,
    in_html_title: bool,
    script_counter: usize,
    is_xhtml: bool,
    in_style: bool,
    style_foreign_depth: Option<usize>,
    source: SourceScanState,
}

impl ScanState {
    #[inline]
    fn in_foreign_content(&self) -> bool {
        self.foreign_stack
            .last()
            .is_some_and(|frame| frame.scope.is_foreign_content())
    }

    #[inline]
    fn in_integration_html(&self) -> bool {
        self.foreign_stack
            .last()
            .is_some_and(|frame| frame.html_depth > 0)
    }

    #[inline]
    fn current_node_is_foreign(&self) -> bool {
        !self.foreign_stack.is_empty() && !self.in_integration_html()
    }

    #[inline]
    fn in_mathml_text_integration_direct(&self) -> bool {
        self.foreign_stack
            .last()
            .is_some_and(|frame| frame.html_depth == 0 && frame.scope.is_mathml_text_integration())
    }

    #[inline]
    fn push_foreign_scope(&mut self, scope: ForeignScope) {
        if self.in_integration_html() {
            self.saved_segment_counts.push(self.segment_counts);
            self.segment_counts = [0; FOREIGN_SCOPE_COUNT];
        }
        self.foreign_stack.push(ForeignFrame {
            scope,
            html_depth: 0,
        });
        self.segment_counts[scope as usize] += 1;
        if scope == ForeignScope::Svg {
            self.source.on_svg_start();
        }
    }

    #[inline]
    fn pop_foreign_frame(&mut self) {
        let Some(frame) = self.foreign_stack.pop() else {
            return;
        };
        debug_assert_eq!(frame.html_depth, 0);
        self.segment_counts[frame.scope as usize] -= 1;
        if frame.scope == ForeignScope::Svg {
            self.source.on_svg_end();
        }
        if self.in_integration_html() {
            self.segment_counts = self
                .saved_segment_counts
                .pop()
                .unwrap_or([0; FOREIGN_SCOPE_COUNT]);
        }
    }

    #[inline]
    fn end_style(&mut self) {
        self.in_style = false;
        self.style_foreign_depth = None;
        self.source.reset_style_mono();
    }

    #[inline]
    fn leave_foreign_element(&mut self) {
        if self
            .style_foreign_depth
            .is_some_and(|depth| self.foreign_stack.len() < depth)
        {
            self.end_style();
        }
    }

    #[inline]
    fn exit_foreign_content(&mut self) {
        while self.in_foreign_content() {
            self.pop_foreign_frame();
        }
        self.leave_foreign_element();
    }

    fn close_foreign_scope(&mut self, target: ForeignScope) {
        if !self.current_node_is_foreign() || self.segment_counts[target as usize] == 0 {
            return;
        }
        let idx = self
            .foreign_stack
            .iter()
            .enumerate()
            .rev()
            .take_while(|(_, frame)| frame.html_depth == 0)
            .find(|(_, frame)| frame.scope == target)
            .map(|(i, _)| i);
        let Some(idx) = idx else {
            return;
        };
        while self.foreign_stack.len() > idx {
            self.pop_foreign_frame();
        }
        self.leave_foreign_element();
    }

    /// Handles a start tag in foreign content (not inside an HTML integration point).
    /// Returns `true` if handled in foreign mode, or `false` after breaking out to HTML.
    fn on_foreign_start_tag(&mut self, tag: &Tag) -> bool {
        if !self.is_xhtml && is_foreign_breakout_start(tag) {
            self.exit_foreign_content();
            return false;
        }
        let top = self.foreign_stack.last().map(|f| f.scope);
        let in_svg = top == Some(ForeignScope::Svg);
        let in_math = top.is_some_and(ForeignScope::is_mathml_content);
        let name: &str = tag.name.as_ref();
        if name == "text" && in_svg {
            self.source.on_svg_text();
        }
        if let Some(scope) = foreign_scope_of(name.as_bytes()) {
            // `mglyph`/`malignmark` only nest inside MathML text integration points.
            let nests = !matches!(
                scope,
                ForeignScope::MathMglyph | ForeignScope::MathMalignmark
            );
            let parent_ok = if scope.svg_parent() { in_svg } else { in_math };
            if nests && parent_ok && !tag.self_closing {
                self.push_foreign_scope(scope);
            }
        }
        match name {
            "canvas" => self.source.on_full_outline(),
            "iframe" if tag_attr(tag, "srcdoc").is_some_and(|v| !v.is_empty()) => {
                self.source.on_full_outline();
            }
            "style" if !tag.self_closing && !self.in_style => {
                self.in_style = true;
                self.style_foreign_depth = Some(self.foreign_stack.len());
            }
            "script" => self.start_script(tag, true),
            _ => {}
        }
        true
    }

    #[inline(never)]
    fn on_end_tag_bytes(&mut self, name: &[u8]) {
        if self.in_integration_html() {
            match name {
                b"style" => {
                    self.end_style();
                    return;
                }
                b"title" => {
                    self.in_html_title = false;
                    return;
                }
                b"template" => {
                    self.template_depth = self.template_depth.saturating_sub(1);
                    return;
                }
                _ => {}
            }
            if foreign_scope_of(name).is_some() {
                return;
            }
            if !is_non_stacking_html_tag(name) {
                if let Some(top) = self.foreign_stack.last_mut() {
                    top.html_depth = top.html_depth.saturating_sub(1);
                }
            }
            return;
        }

        if name == b"p" && !self.is_xhtml && self.in_foreign_content() {
            self.exit_foreign_content();
            return;
        }
        if name == b"br" && !self.is_xhtml && self.in_foreign_content() {
            self.exit_foreign_content();
            return;
        }
        if name == b"style" {
            self.end_style();
            return;
        }
        if name == b"title" {
            if self.in_html_title {
                self.in_html_title = false;
            } else {
                self.close_foreign_scope(ForeignScope::SvgTitle);
            }
            return;
        }
        if let Some(scope) = foreign_scope_of(name) {
            self.close_foreign_scope(scope);
            return;
        }
        if name == b"template" {
            self.template_depth = self.template_depth.saturating_sub(1);
        }
    }

    fn finish_capture(&mut self) {
        match self.capture.take() {
            Some(Capture::Script {
                attrs, body, index, ..
            }) => {
                self.source.scan_script_numeric_refs(body.as_bytes());
                self.finish_script(attrs, body, index);
            }
            Some(Capture::Title { text }) if self.title.is_none() => {
                self.title = Some(text);
            }
            Some(Capture::Title { .. }) | None => {}
        }
    }

    fn finish_script(&mut self, attrs: ScriptAttrs, body: String, index: Option<usize>) {
        if self.is_xhtml && !body.is_empty() {
            self.source.scan_xhtml_raw_markup(&body);
        }
        let Some(index) = index else { return };
        let raw_type = attrs.type_.as_deref().unwrap_or("");
        if raw_type == "importmap" {
            if attrs.src.is_none() && !body.trim().is_empty() {
                self.import_maps.push(ScanImportMap {
                    body,
                    script_dom_index: index,
                    base_href: self.base_href.clone(),
                    nonce: attrs.nonce,
                });
            }
            return;
        }
        if !raw_type.is_empty()
            && raw_type != "text/javascript"
            && raw_type != "application/javascript"
            && raw_type != "module"
        {
            return;
        }
        // A browser that runs modules skips a classic script marked nomodule: no fetch, no events.
        if raw_type != "module" && attrs.nomodule {
            return;
        }
        let src = attrs.src.as_deref().unwrap_or("");
        let body = if src.is_empty() { body } else { String::new() };
        let body = if self.is_xhtml {
            xml_script_text(&body)
        } else {
            body
        };
        if src.is_empty() && body.trim().is_empty() {
            return;
        }
        self.scripts.push(ScanScript {
            src: if src.is_empty() {
                None
            } else {
                Some(src.to_string())
            },
            kind: if raw_type == "module" {
                "module"
            } else {
                "classic"
            },
            defer: attrs.defer,
            is_async: attrs.is_async,
            body,
            cross_origin: attrs.cross_origin,
            integrity: attrs.integrity,
            nonce: attrs.nonce,
            script_dom_index: index,
        });
    }

    fn start_script(&mut self, tag: &Tag, foreign: bool) {
        // Count non-template scripts before filtering type.
        // Indices therefore follow the document's script order.
        let index = if self.template_depth == 0 {
            let i = self.script_counter;
            self.script_counter += 1;
            Some(i)
        } else {
            None
        };
        let attrs = ScriptAttrs::new(tag);
        if (foreign || self.is_xhtml) && tag.self_closing {
            self.finish_script(attrs, String::new(), index);
            return;
        }
        self.capture = Some(Capture::Script {
            attrs,
            body: String::new(),
            index,
            foreign,
            nesting: 0,
        });
    }

    fn capture_link_preload(&mut self, tag: &Tag) {
        let is_modulepreload = tag_attr(tag, "rel")
            .unwrap_or("")
            .split_ascii_whitespace()
            .any(|rel| rel.eq_ignore_ascii_case("modulepreload"));
        let script_destination = tag_attr(tag, "as")
            .map(|value| value.is_empty() || value.eq_ignore_ascii_case("script"))
            .unwrap_or(true);
        if let Some(href) = tag_attr(tag, "href").filter(|href| !href.is_empty()) {
            if is_modulepreload && script_destination {
                self.module_preloads.push(ScanModulePreload {
                    href: href.to_string(),
                    nonce: tag_attr(tag, "nonce").map(str::to_string),
                    integrity: tag_attr(tag, "integrity").map(str::to_string),
                    cross_origin: tag_attr(tag, "crossorigin").map(str::to_string),
                });
            }
        }
    }

    fn capture_meta_csp(&mut self, tag: &Tag) {
        let equiv = tag_attr(tag, "http-equiv")
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if equiv != "content-security-policy" {
            return;
        }
        if let Some(content) = tag_attr(tag, "content") {
            let content = content.trim();
            if !content.is_empty() {
                self.meta_csp.push(content.to_string());
            }
        }
    }
    #[cold]
    #[inline(never)]
    fn on_text_slice_slow(&mut self, text: &str, known_ascii: bool) {
        self.source
            .scan_text_with_ascii(text.as_bytes(), self.in_style, known_ascii);
        if let Some(capture) = &mut self.capture {
            match capture {
                Capture::Script { body, .. } => body.push_str(text),
                Capture::Title { text: title } => title.push_str(text),
            }
        }
    }
}

#[derive(Default)]
struct ScanSink {
    state: RefCell<ScanState>,
}

impl TokenSink for ScanSink {
    type Handle = ();

    fn adjusted_current_node_present_but_not_in_html_namespace(&self) -> bool {
        self.state.borrow().current_node_is_foreign()
    }

    #[inline(always)]
    fn process_text_slice(&self, text: &str, _line_number: u64, known_ascii: bool) {
        let mut s = self.state.borrow_mut();
        if known_ascii && !s.in_style && s.capture.is_none() {
            return;
        }
        s.on_text_slice_slow(text, known_ascii);
    }

    #[inline(always)]
    fn try_pop_end_tag(&self, name_bytes: &[u8]) -> bool {
        let mut s = self.state.borrow_mut();
        if s.capture.is_some() {
            return false;
        }
        if s.foreign_stack.is_empty() && !s.in_style && !s.in_html_title && s.template_depth == 0 {
            return true;
        }
        s.on_end_tag_bytes(name_bytes);
        true
    }

    const USE_RAW_START_TAG: bool = true;

    #[inline]
    fn try_process_fast_start_tag_raw(
        &self,
        name_bytes: &[u8],
        tag_has_upper: bool,
        buf: &[u8],
        attr_spans: &[(u32, u32, u32, u32, bool, bool)],
        all_vals_ascii: bool,
        _self_closing: bool,
    ) -> bool {
        if tag_has_upper {
            return false;
        }
        let mut s = self.state.borrow_mut();
        if s.capture.is_some() {
            return false;
        }
        if !s.foreign_stack.is_empty() {
            if !s.in_foreign_content() {
                return false;
            }
            if foreign_scope_of(name_bytes).is_some()
                || matches!(
                    name_bytes,
                    b"style" | b"script" | b"text" | b"canvas" | b"iframe"
                )
                || (!s.is_xhtml && (is_foreign_breakout_tag(name_bytes) || name_bytes == b"font"))
            {
                return false;
            }
        } else {
            match name_bytes {
                b"script" | b"style" | b"title" | b"base" | b"link" | b"meta" | b"iframe"
                | b"svg" | b"math" | b"template" | b"canvas" | b"textarea" | b"xmp"
                | b"noembed" | b"noframes" | b"noscript" | b"plaintext" => return false,
                b"ul" | b"ol" | b"li" => {
                    s.source.on_list_marker();
                }
                b"code" | b"samp" | b"pre" | b"kbd" | b"tt" | b"listing" => {
                    s.source.mono = true;
                }
                _ => {}
            }
        }
        if !attr_spans.is_empty() {
            let scan_cp = !all_vals_ascii && s.source.needs_codepoint_scan();
            for &(ns, ne, vs, ve, _, _) in attr_spans {
                let attr_name = buf.get(ns as usize..ne as usize).unwrap_or(&[]);
                let val = if ve <= vs {
                    &[][..]
                } else {
                    buf.get(vs as usize..ve as usize).unwrap_or(&[])
                };
                s.source.scan_attr_bytes(attr_name, val, scan_cp);
            }
        }
        true
    }

    fn process_token(&self, token: Token, _line_number: u64) -> TokenSinkResult<()> {
        let s = &mut *self.state.borrow_mut();

        if let Token::TagToken(tag) = &token {
            if tag.kind == TagKind::StartTag {
                let scan_cp = s.source.needs_codepoint_scan();
                for a in &tag.attrs {
                    s.source
                        .scan_attr_bytes(a.name.local.as_bytes(), a.value.as_bytes(), scan_cp);
                }
            }
        }

        if s.capture.is_some() {
            let done = match (&mut s.capture, &token) {
                (Some(Capture::Script { body, .. }), Token::CharacterTokens(t)) => {
                    s.source.scan_text(t.as_bytes(), false);
                    body.push_str(t);
                    false
                }
                (Some(Capture::Script { body, .. }), Token::NullCharacterToken) => {
                    body.push('\u{FFFD}');
                    false
                }
                (
                    Some(Capture::Script {
                        foreign, nesting, ..
                    }),
                    Token::TagToken(tag),
                ) if &*tag.name == "script" => match tag.kind {
                    // Only reachable for foreign scripts: raw-text
                    // script content never tokenizes nested tags.
                    TagKind::StartTag => {
                        if *foreign && !tag.self_closing {
                            *nesting += 1;
                        }
                        false
                    }
                    TagKind::EndTag => {
                        if *nesting > 0 {
                            *nesting -= 1;
                            false
                        } else {
                            true
                        }
                    }
                },
                (Some(Capture::Title { text }), Token::CharacterTokens(t)) => {
                    s.source.scan_text(t.as_bytes(), false);
                    text.push_str(t);
                    false
                }
                (Some(Capture::Title { text }), Token::NullCharacterToken) => {
                    text.push('\u{FFFD}');
                    false
                }
                (Some(Capture::Title { .. }), Token::TagToken(tag))
                    if tag.kind == TagKind::EndTag && &*tag.name == "title" =>
                {
                    true
                }
                (Some(_), Token::EOFToken) => true,
                _ => false,
            };
            if done {
                s.finish_capture();
            }
            return TokenSinkResult::Continue;
        }

        match &token {
            Token::CharacterTokens(t) => {
                s.source.scan_text(t.as_bytes(), s.in_style);
                TokenSinkResult::Continue
            }
            Token::TagToken(tag) => {
                let name: &str = tag.name.as_ref();
                if tag.kind == TagKind::EndTag {
                    s.on_end_tag_bytes(name.as_bytes());
                    return TokenSinkResult::Continue;
                }
                if s.in_foreign_content() && s.on_foreign_start_tag(tag) {
                    return TokenSinkResult::Continue;
                }
                if s.in_mathml_text_integration_direct() {
                    match name {
                        "mglyph" => {
                            if !tag.self_closing {
                                s.push_foreign_scope(ForeignScope::MathMglyph);
                            }
                            return TokenSinkResult::Continue;
                        }
                        "malignmark" => {
                            if !tag.self_closing {
                                s.push_foreign_scope(ForeignScope::MathMalignmark);
                            }
                            return TokenSinkResult::Continue;
                        }
                        _ => {}
                    }
                }

                let xml_closed = s.is_xhtml && tag.self_closing;
                if !s.foreign_stack.is_empty()
                    && !xml_closed
                    && !is_non_stacking_html_tag(name.as_bytes())
                    && !matches!(
                        name,
                        "svg" | "math" | "script" | "title" | "style" | "template" | "plaintext"
                    )
                {
                    if let Some(top) = s.foreign_stack.last_mut() {
                        top.html_depth += 1;
                    }
                }
                match name {
                    "script" => {
                        s.start_script(tag, false);
                        if xml_closed {
                            TokenSinkResult::Continue
                        } else {
                            TokenSinkResult::RawData(RawKind::ScriptData)
                        }
                    }
                    "title" => {
                        if xml_closed {
                            return TokenSinkResult::Continue;
                        }
                        if s.title.is_none() && s.template_depth == 0 {
                            s.capture = Some(Capture::Title {
                                text: String::new(),
                            });
                        } else {
                            s.in_html_title = true;
                        }
                        TokenSinkResult::RawData(RawKind::Rcdata)
                    }
                    "style" => {
                        if xml_closed {
                            return TokenSinkResult::Continue;
                        }
                        s.in_style = true;
                        TokenSinkResult::RawData(RawKind::Rawtext)
                    }
                    "textarea" if !xml_closed => TokenSinkResult::RawData(RawKind::Rcdata),
                    "xmp" => {
                        s.source.mono = true;
                        if xml_closed {
                            TokenSinkResult::Continue
                        } else {
                            TokenSinkResult::RawData(RawKind::Rawtext)
                        }
                    }
                    "noembed" | "noframes" | "noscript" if !xml_closed => {
                        TokenSinkResult::RawData(RawKind::Rawtext)
                    }
                    "plaintext" => {
                        s.source.mono = true;
                        if xml_closed {
                            TokenSinkResult::Continue
                        } else {
                            TokenSinkResult::Plaintext
                        }
                    }
                    "iframe" => {
                        if tag_attr(tag, "srcdoc").is_some_and(|v| !v.is_empty()) {
                            s.source.on_full_outline();
                        }
                        if s.template_depth == 0 {
                            let idx = s.iframes.len();
                            s.iframes.push(ScanIframe {
                                src: tag_attr(tag, "src").map(str::to_string),
                                srcdoc: tag_attr(tag, "srcdoc").map(str::to_string),
                                sandbox: tag_attr(tag, "sandbox").map(str::to_string),
                                name: tag_attr(tag, "name").map(str::to_string),
                                id: tag_attr(tag, "id").map(str::to_string),
                                loading: tag_attr(tag, "loading").map(str::to_string),
                                doc_order_index: idx,
                            });
                        }
                        if xml_closed {
                            TokenSinkResult::Continue
                        } else {
                            TokenSinkResult::RawData(RawKind::Rawtext)
                        }
                    }
                    "template" => {
                        if !xml_closed {
                            s.template_depth += 1;
                        }
                        TokenSinkResult::Continue
                    }
                    "svg" => {
                        if !tag.self_closing {
                            s.push_foreign_scope(ForeignScope::Svg);
                        }
                        TokenSinkResult::Continue
                    }
                    "math" => {
                        if !tag.self_closing {
                            s.push_foreign_scope(ForeignScope::Math);
                        }
                        TokenSinkResult::Continue
                    }
                    "canvas" => {
                        s.source.on_full_outline();
                        TokenSinkResult::Continue
                    }
                    "ul" | "ol" | "li" => {
                        s.source.on_list_marker();
                        TokenSinkResult::Continue
                    }
                    "code" | "samp" | "pre" | "kbd" | "tt" | "listing" => {
                        s.source.mono = true;
                        TokenSinkResult::Continue
                    }
                    "base" if s.base_href.is_none() && s.template_depth == 0 => {
                        if let Some(href) = tag_attr(tag, "href") {
                            s.base_href = Some(href.to_string());
                        }
                        TokenSinkResult::Continue
                    }
                    "link" if s.template_depth == 0 => {
                        s.capture_link_preload(tag);
                        TokenSinkResult::Continue
                    }
                    "meta" if s.template_depth == 0 => {
                        s.capture_meta_csp(tag);
                        TokenSinkResult::Continue
                    }
                    _ => TokenSinkResult::Continue,
                }
            }
            _ => TokenSinkResult::Continue,
        }
    }
}

/// Splits `text` into pieces of about `chunk_bytes`, never inside a character.
#[cfg(test)]
fn str_chunks(mut text: &str, chunk_bytes: usize) -> impl Iterator<Item = &str> {
    std::iter::from_fn(move || {
        if text.is_empty() {
            return None;
        }
        let mut end = chunk_bytes.max(1).min(text.len());
        while !text.is_char_boundary(end) {
            end += 1;
        }
        let (chunk, rest) = text.split_at(end);
        text = rest;
        Some(chunk)
    })
}

#[cfg(test)]
pub(crate) fn scan_document_in_chunks(html: &str, chunk_bytes: usize) -> ScanResult {
    let mut scanner = DocScanner::new();
    for chunk in str_chunks(html, chunk_bytes) {
        scanner.push_str(chunk);
    }
    scanner.finish_scan()
}

/// Scans a page pushed in parts, so the page is never copied into wasm whole: wasm memory
/// never shrinks, and a whole copy kept the page's size in the engine for the session.
#[wasm_bindgen]
pub struct DocScanner {
    tokenizer: Tokenizer<ScanSink>,
    input: BufferQueue,
    /// The page's start, held until it settles whether the page is XHTML, which decides how
    /// its tokens are read. `None` once the tokenizer has started.
    pending: Option<String>,
    /// Pending length at which the sniff runs next; doubling keeps a long prolog linear.
    next_sniff: usize,
    /// Whether the document's own leading U+FEFF is still to be dropped.
    strip_bom: bool,
    doctype: DoctypeScanner,
    serif: SerifScanner,
}

// wasm-bindgen requires this marker for exported receivers. A panic leaves the tokenizer
// half-updated, but `scanDocument` frees a scanner whose push threw and never reads it again.
impl std::panic::RefUnwindSafe for DocScanner {}

impl Default for DocScanner {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl DocScanner {
    #[wasm_bindgen(constructor)]
    pub fn new() -> DocScanner {
        let opts = TokenizerOpts {
            exact_errors: false,
            discard_bom: false,
            ..Default::default()
        };
        DocScanner {
            tokenizer: Tokenizer::new(ScanSink::default(), opts),
            input: BufferQueue::default(),
            pending: Some(String::new()),
            next_sniff: 0,
            strip_bom: true,
            doctype: DoctypeScanner::default(),
            serif: SerifScanner::default(),
        }
    }

    /// Adds the next part of the page as UTF-8. A part must not split a character.
    pub fn push(&mut self, chunk: &[u8]) {
        // Settle XHTML sniffing, BOM stripping, and leading DOCTYPE on a small prefix first so a
        // large initial chunk avoids full-buffer `pending` copying.
        let mut offset = 0;
        let mut step = INITIAL_SNIFF_STEP_BYTES;
        while offset < chunk.len() {
            if self.pending.is_none() && self.doctype.is_done() && !self.strip_bom {
                let rest = &chunk[offset..];
                self.serif.push(rest);
                let text = crate::simd_from_utf8_lossy(rest);
                self.feed_str(&text);
                return;
            }
            let mut end = (offset + step).min(chunk.len());
            if end < chunk.len() {
                let mut back = 0;
                while back < MAX_UTF8_CONT_BACKUP_BYTES
                    && end > offset
                    && (chunk[end] & UTF8_CONT_MASK) == UTF8_CONT_TAG
                {
                    end -= 1;
                    back += 1;
                }
                if end == offset {
                    end = (offset + step).min(chunk.len());
                }
            }
            let piece = &chunk[offset..end];
            let text = crate::simd_from_utf8_lossy(piece);
            self.push_str(&text);
            offset = end;
            step = step.saturating_mul(2);
        }
    }

    /// The scan of everything pushed, as JSON.
    pub fn finish(self) -> String {
        serde_json::to_string(&self.finish_scan()).unwrap_or_else(|_| {
            "{\"title\":\"\",\"baseHref\":null,\"metaCsp\":[],\"importMaps\":[],\"scripts\":[],\"iframes\":[],\"modulePreloads\":[]}"
                .to_string()
        })
    }
}

impl DocScanner {
    #[inline]
    fn feed_str(&mut self, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        self.input.push_back(StrTendril::from_slice(chunk));
        let _ = self.tokenizer.feed(&self.input);
    }

    fn push_str(&mut self, chunk: &str) {
        self.doctype.push(chunk);
        self.serif.push(chunk.as_bytes());
        let chunk = if self.strip_bom && !chunk.is_empty() {
            self.strip_bom = false;
            chunk.strip_prefix('\u{feff}').unwrap_or(chunk)
        } else {
            chunk
        };
        let Some(pending) = &mut self.pending else {
            self.feed_str(chunk);
            return;
        };
        pending.push_str(chunk);
        if pending.len() < self.next_sniff {
            return;
        }
        match blitz_html::is_xhtml_document_prefix(pending) {
            Some(is_xhtml) => self.start(is_xhtml),
            None => self.next_sniff = pending.len() * 2,
        }
    }

    fn start(&mut self, is_xhtml: bool) {
        let pending = self.pending.take().unwrap_or_default();
        self.tokenizer.sink.state.borrow_mut().is_xhtml = is_xhtml;
        self.feed_str(&pending);
    }

    fn finish_scan(mut self) -> ScanResult {
        if let Some(pending) = &self.pending {
            let is_xhtml = blitz_html::is_xhtml_document(pending);
            self.start(is_xhtml);
        }
        self.tokenizer.end();
        let serif = self.serif.finish();
        let doctype = self.doctype.finish();
        let s = self.tokenizer.sink.state.into_inner();
        let source = s.source.finish(serif, doctype);
        ScanResult {
            title: s.title.unwrap_or_default(),
            base_href: s.base_href,
            meta_csp: s.meta_csp,
            import_maps: s.import_maps,
            scripts: s.scripts,
            iframes: s.iframes,
            module_preloads: s.module_preloads,
            source,
        }
    }
}
