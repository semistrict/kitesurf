// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

//! Stripped Canvas 2D support: CSS color serialization (Stylo) and text
//! measurement (Parley). Server-side pixel rasterization is omitted because
//! Browsish clients rasterize vector streams locally.

use std::borrow::Cow;
use std::fmt::Write as _;

use peniko::color::{parse_color, Srgb};
use style::color::{
    AbsoluteColor as StyleAbsoluteColor, ColorFlags as StyleColorFlags,
};
use style::context::QuirksMode;
use style::parser::ParserContext;
use style::stylesheets::{Origin, UrlExtraData};
use style::values::computed::color::Color as ComputedColor;
use style::values::specified::color::Color as SpecifiedColor;
use style_traits::{CssWriter, ParsingMode, ToCss as StyleToCss};

pub const MAX_CANVAS_DIM: u32 = 4096;

#[derive(Default)]
pub struct CanvasRegistry;

impl CanvasRegistry {
    pub fn apply_ops(&mut self, _node_id: u32, _ops_json: &str) -> i32 {
        0
    }

    pub fn release(&mut self, _node_id: u32) {}

    pub fn is_origin_clean(&self, _node_id: u32) -> bool {
        true
    }
}

#[derive(Clone)]
struct FontSpec {
    size_px: f32,
    families: String,
    weight: f32,
    italic: bool,
    small_caps: bool,
}

impl Default for FontSpec {
    fn default() -> Self {
        FontSpec {
            size_px: 10.0,
            families: "sans-serif".to_string(),
            weight: 400.0,
            italic: false,
            small_caps: false,
        }
    }
}

const SYSTEM_COLORS: &[(&str, &str)] = &[
    ("AccentColor", "#0075ff"),
    ("AccentColorText", "#ffffff"),
    ("ActiveBorder", "#ffffff"),
    ("ActiveCaption", "#cccccc"),
    ("ActiveText", "#ff0000"),
    ("AppWorkspace", "#ffffff"),
    ("Background", "#6363ce"),
    ("ButtonBorder", "#767676"),
    ("ButtonFace", "#efefef"),
    ("ButtonHighlight", "#ffffff"),
    ("ButtonShadow", "#a0a0a0"),
    ("ButtonText", "#000000"),
    ("Canvas", "#ffffff"),
    ("CanvasText", "#000000"),
    ("CaptionText", "#000000"),
    ("Field", "#ffffff"),
    ("FieldText", "#000000"),
    ("GrayText", "#808080"),
    ("Highlight", "#b5d5ff"),
    ("HighlightText", "#000000"),
    ("InactiveBorder", "#ffffff"),
    ("InactiveCaption", "#cccccc"),
    ("InactiveCaptionText", "#7f7f7f"),
    ("InfoBackground", "#ffffe1"),
    ("InfoText", "#000000"),
    ("LinkText", "#0000ee"),
    ("Mark", "#ffff00"),
    ("MarkText", "#000000"),
    ("Menu", "#f7f7f7"),
    ("MenuText", "#000000"),
    ("Scrollbar", "#c8c8c8"),
    ("SelectedItem", "#b5d5ff"),
    ("SelectedItemText", "#000000"),
    ("ThreeDDarkShadow", "#696969"),
    ("ThreeDFace", "#efefef"),
    ("ThreeDHighlight", "#ffffff"),
    ("ThreeDLightShadow", "#e3e3e3"),
    ("ThreeDShadow", "#a0a0a0"),
    ("VisitedText", "#551a8b"),
    ("Window", "#ffffff"),
    ("WindowFrame", "#cccccc"),
    ("WindowText", "#000000"),
];

fn system_color(css: &str) -> Option<&'static str> {
    SYSTEM_COLORS
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(css))
        .map(|(_, value)| *value)
}

fn normalize_css_color_input(css: &str) -> Option<String> {
    let trimmed = css.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(value) = system_color(trimmed) {
        return Some(value.to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.chars().all(|c| c.is_ascii_alphabetic()) && lower.ends_with("grey") {
        return Some(format!("{}gray", &lower[..lower.len() - 4]));
    }
    let is_function = [
        "rgb(", "rgba(", "hsl(", "hsla(", "hwb(", "lab(", "lch(", "oklab(", "oklch(", "color(",
    ]
    .iter()
    .any(|prefix| lower.starts_with(prefix));
    if !is_function {
        return Some(lower);
    }
    let mut out = lower;
    let opens = out.matches('(').count();
    let closes = out.matches(')').count();
    if opens > closes {
        out.push_str(&")".repeat(opens - closes));
    }
    if (out.starts_with("rgb(") || out.starts_with("rgba(")) && mixed_rgb_percentages(&out) {
        return None;
    }
    if out.starts_with("hsl(") || out.starts_with("hsla(") {
        return normalize_legacy_hsl(&out);
    }
    Some(out)
}

fn normalize_legacy_hsl(css: &str) -> Option<String> {
    let (Some(open), Some(close)) = (css.find('('), css.rfind(')')) else {
        return None;
    };
    if close <= open {
        return None;
    }
    let inner = &css[open + 1..close];
    if !inner.contains(',') {
        return Some(css.to_string());
    }
    let args: Vec<&str> = inner.split(',').map(str::trim).collect();
    if args.len() != 3 && args.len() != 4 {
        return None;
    }
    if !args[1].ends_with('%') || !args[2].ends_with('%') {
        return None;
    }
    Some(format!("{}({})", &css[..open], args.join(", ")))
}

fn mixed_rgb_percentages(s: &str) -> bool {
    let (Some(open), Some(close)) = (s.find('('), s.rfind(')')) else {
        return false;
    };
    if close <= open {
        return false;
    }
    let inner = &s[open + 1..close];
    let color_part = inner.split('/').next().unwrap_or(inner);
    let mut seen_percent = false;
    let mut seen_number = false;
    for part in color_part
        .split([',', ' '])
        .filter(|p| !p.is_empty())
        .take(3)
    {
        if part.ends_with('%') {
            seen_percent = true;
        } else if part
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_digit() || matches!(c, '.' | '-' | '+'))
        {
            seen_number = true;
        }
    }
    seen_percent && seen_number
}

fn is_modern_color_syntax(css: &str) -> bool {
    let lower = css.trim().to_ascii_lowercase();
    const MODERN_PREFIXES: &[&str] = &[
        "color(",
        "color-mix(",
        "lab(",
        "lch(",
        "oklab(",
        "oklch(",
        "light-dark(",
        "contrast-color(",
    ];
    if MODERN_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
    {
        return true;
    }
    lower.contains("from ") || lower.contains("from(")
}

fn parse_computed_css_color(css: &str) -> Option<ComputedColor> {
    crate::style::cssom::init_style_prefs();
    let url = url::Url::parse("about:kitesurf-canvas-color").ok()?;
    let url_data = UrlExtraData::from(url);
    let context = ParserContext::new(
        Origin::Author,
        &url_data,
        None,
        ParsingMode::DEFAULT,
        QuirksMode::NoQuirks,
        Default::default(),
        None,
        None,
        Default::default(),
    );
    let mut input = cssparser::Parser::new(css);
    SpecifiedColor::parse_and_compute(&context, &mut input, None).ok()
}

fn parse_modern_css_color(css: &str) -> Option<StyleAbsoluteColor> {
    let computed = parse_computed_css_color(css)?;
    Some(computed.resolve_to_absolute(&StyleAbsoluteColor::BLACK))
}

fn serialize_legacy_color([r, g, b, a]: [f32; 4]) -> String {
    let to8 = |v: f32| (v.clamp(0.0, 1.0) * 255.0).round() as u8;
    if a >= 1.0 {
        format!("#{:02x}{:02x}{:02x}", to8(r), to8(g), to8(b))
    } else {
        let mut alpha = format!("{:.3}", a.clamp(0.0, 1.0));
        while alpha.ends_with('0') {
            alpha.pop();
        }
        if alpha.ends_with('.') {
            alpha.pop();
        }
        format!("rgba({}, {}, {}, {})", to8(r), to8(g), to8(b), alpha)
    }
}

fn serialize_modern_css_color(css: &str) -> Option<String> {
    let color = parse_modern_css_color(css)?;
    if color.flags.contains(StyleColorFlags::IS_LEGACY_SRGB) {
        let srgb = color.into_srgb_legacy();
        return Some(serialize_legacy_color(*srgb.raw_components()));
    }
    let mut out = String::new();
    color
        .to_css(&mut CssWriter::new(&mut out))
        .ok()
        .map(|_| out)
}

pub fn serialize_css_color(css: &str) -> Option<String> {
    let normalized = normalize_css_color_input(css)?;
    if is_modern_color_syntax(&normalized) {
        return serialize_modern_css_color(&normalized);
    }
    match parse_color(&normalized) {
        Ok(color) => Some(serialize_legacy_color(
            color.to_alpha_color::<Srgb>().components,
        )),
        Err(_) => serialize_modern_css_color(&normalized),
    }
}

fn parse_font_shorthand(s: &str) -> Option<FontSpec> {
    let mut weight = 400.0f32;
    let mut italic = false;
    let mut small_caps = false;
    let mut size_px: Option<f32> = None;
    let mut family = String::new();
    let tokens: Vec<&str> = s.split_whitespace().collect();
    let mut i = 0;
    while i < tokens.len() {
        let tok = tokens[i];
        if size_px.is_none() {
            match tok {
                "italic" | "oblique" => {
                    italic = true;
                    i += 1;
                    continue;
                }
                "bold" | "bolder" => {
                    weight = 700.0;
                    i += 1;
                    continue;
                }
                "lighter" => {
                    weight = 300.0;
                    i += 1;
                    continue;
                }
                "small-caps" => {
                    small_caps = true;
                    i += 1;
                    continue;
                }
                "normal" => {
                    i += 1;
                    continue;
                }
                _ => {}
            }
            if let Ok(w) = tok.parse::<f32>() {
                if (1.0..=1000.0).contains(&w) {
                    weight = w;
                    i += 1;
                    continue;
                }
            }
            let size_part = tok.split('/').next().unwrap_or(tok);
            if let Some(px) = parse_css_length(size_part) {
                size_px = Some(px);
                i += 1;
                continue;
            }
            return None;
        }
        family = tokens[i..].join(" ");
        break;
    }
    let size_px = size_px?;
    if family.is_empty() {
        return None;
    }
    Some(FontSpec {
        size_px,
        families: strip_unquoted_generic_families(&family),
        weight,
        italic,
        small_caps,
    })
}

fn strip_unquoted_generic_families(family: &str) -> String {
    let kept: Vec<&str> = family
        .split(',')
        .map(str::trim)
        .filter(|item| {
            let quoted = item.starts_with('"') || item.starts_with('\'');
            !(!quoted && item.starts_with("generic(") && item.ends_with(')'))
        })
        .collect();
    if kept.is_empty() {
        "sans-serif".to_string()
    } else {
        kept.join(", ")
    }
}

fn parse_css_length(s: &str) -> Option<f32> {
    let units: &[(&str, f32)] = &[
        ("px", 1.0),
        ("pt", 4.0 / 3.0),
        ("rem", 16.0),
        ("em", 16.0),
        ("%", 0.16),
    ];
    for (suffix, factor) in units {
        if let Some(num) = s.strip_suffix(suffix) {
            let v: f32 = num.parse().ok()?;
            if v.is_finite() && v >= 0.0 {
                return Some(v * factor);
            }
        }
    }
    None
}

type Brush = u32;

fn normalize_text(text: &str) -> Cow<'_, str> {
    if !text
        .bytes()
        .any(|b| matches!(b, b'\t' | b'\n' | b'\r' | 0x0c | 0))
    {
        return Cow::Borrowed(text);
    }
    Cow::Owned(
        text.chars()
            .filter(|ch| *ch != '\0')
            .map(|ch| match ch {
                '\t' | '\n' | '\r' | '\u{000C}' => ' ',
                _ => ch,
            })
            .collect(),
    )
}

fn shape_text(
    font: &FontSpec,
    text: &str,
    lang: &str,
    kerning: bool,
) -> Option<parley::Layout<Brush>> {
    let text = normalize_text(text);
    if text.is_empty() {
        return None;
    }
    let mut fcx = crate::resources::fonts::get_or_init_font_context();
    let mut lcx: parley::LayoutContext<Brush> = parley::LayoutContext::new();
    let mut style = parley::style::TextStyle::<'_, '_, Brush>::default();
    style.font_family = parley::style::FontFamily::Source(Cow::Owned(font.families.clone()));
    style.font_size = font.size_px;
    style.font_weight = parley::style::FontWeight::new(font.weight);
    style.locale = parley::Language::parse(lang).ok();
    if font.italic {
        style.font_style = parley::style::FontStyle::Italic;
    }
    let mut features = Vec::with_capacity(2);
    if font.small_caps {
        features.push(parley::style::FontFeature::new(
            parley::setting::Tag::from_bytes(*b"smcp"),
            1,
        ));
    }
    if !kerning {
        features.push(parley::style::FontFeature::new(
            parley::setting::Tag::from_bytes(*b"kern"),
            0,
        ));
    }
    if !features.is_empty() {
        style.font_features = parley::style::FontFeatures::List(Cow::Owned(features));
    }
    let mut tb = lcx.tree_builder(&mut fcx, 1.0, true, &style);
    tb.push_text(&text);
    let (mut layout, _text) = tb.build();
    layout.break_all_lines(None);
    Some(layout)
}

fn layout_font_metrics(layout: &parley::Layout<Brush>, size_px: f32) -> (f32, f32, Option<f32>) {
    for line in layout.lines() {
        for item in line.items() {
            if let parley::layout::PositionedLayoutItem::GlyphRun(gr) = item {
                let m = gr.run().font_metrics();
                return (m.ascent, m.descent, m.x_height);
            }
        }
    }
    (size_px * 0.8, size_px * 0.2, None)
}

fn em_height_split(ascent: f32, descent: f32, size_px: f32) -> (f32, f32) {
    let total = ascent + descent;
    if total > 0.0 && total.is_finite() {
        let scale = size_px / total;
        (
            finite_metric(ascent * scale),
            finite_metric(descent * scale),
        )
    } else {
        (finite_metric(size_px * 0.8), finite_metric(size_px * 0.2))
    }
}

struct TextCluster {
    start: usize,
    end: usize,
    x: f32,
    width: f32,
    advance_right: f32,
    ink_left: f32,
    ink_right: f32,
    ink_ascent: f32,
    ink_descent: f32,
    has_glyph: bool,
    has_ink: bool,
    rtl: bool,
    spacing: f32,
}

fn text_clusters(
    layout: &parley::Layout<Brush>,
    text: &str,
    letter_spacing_px: f32,
    word_spacing_px: f32,
) -> Vec<TextCluster> {
    use unicode_segmentation::UnicodeSegmentation;

    let graphemes: Vec<(usize, usize)> = text
        .grapheme_indices(true)
        .map(|(start, grapheme)| (start, start + grapheme.len()))
        .collect();
    let mut clusters: Vec<TextCluster> = graphemes
        .iter()
        .map(|&(start, end)| TextCluster {
            start,
            end,
            x: f32::INFINITY,
            width: 0.0,
            advance_right: f32::NEG_INFINITY,
            ink_left: f32::INFINITY,
            ink_right: f32::NEG_INFINITY,
            ink_ascent: 0.0,
            ink_descent: 0.0,
            has_glyph: false,
            has_ink: false,
            rtl: false,
            spacing: 0.0,
        })
        .collect();
    let mut ranges: Vec<std::ops::Range<usize>> = Vec::new();
    for line in layout.lines() {
        for item in line.items() {
            let parley::layout::PositionedLayoutItem::GlyphRun(glyph_run) = item else {
                continue;
            };
            let run = glyph_run.run();
            let font = run.font();
            let Ok(font_ref) = skrifa::FontRef::from_index(font.data.as_ref(), font.index) else {
                continue;
            };
            let metrics = skrifa::metrics::GlyphMetrics::new(
                &font_ref,
                skrifa::prelude::Size::new(run.font_size()),
                skrifa::prelude::LocationRef::default(),
            );
            let rtl = run.is_rtl();
            ranges.clear();
            glyph_run.glyph_text_ranges(&mut ranges);
            for (glyph, range) in glyph_run.positioned_glyphs().zip(ranges.iter()) {
                let index = graphemes
                    .partition_point(|&(start, _)| start <= range.start)
                    .saturating_sub(1);
                let Some(cluster) = clusters.get_mut(index) else {
                    continue;
                };
                cluster.x = cluster.x.min(glyph.x);
                cluster.has_glyph = true;
                cluster.rtl = rtl;
                let advance = metrics
                    .advance_width(skrifa::GlyphId::new(glyph.id))
                    .unwrap_or(0.0);
                cluster.advance_right = cluster.advance_right.max(glyph.x + advance);
                let whitespace = text
                    .get(range.clone())
                    .is_some_and(|s| !s.is_empty() && s.chars().all(char::is_whitespace));
                if whitespace {
                    continue;
                }
                let Some(bounds) = metrics.bounds(skrifa::GlyphId::new(glyph.id)) else {
                    continue;
                };
                cluster.ink_left = cluster.ink_left.min(glyph.x + bounds.x_min);
                cluster.ink_right = cluster.ink_right.max(glyph.x + bounds.x_max);
                cluster.ink_ascent = cluster.ink_ascent.max(bounds.y_max);
                cluster.ink_descent = cluster.ink_descent.max(-bounds.y_min);
                cluster.has_ink = true;
            }
        }
    }
    let mut pen = 0.0;
    for cluster in &mut clusters {
        if cluster.has_glyph {
            pen = cluster.advance_right;
        } else {
            cluster.x = pen;
        }
    }
    clusters.sort_by(|a, b| a.x.partial_cmp(&b.x).unwrap_or(core::cmp::Ordering::Equal));
    for i in 0..clusters.len() {
        let base_width = match clusters.get(i + 1) {
            Some(next) => next.x - clusters[i].x,
            None => layout.full_width() - clusters[i].x,
        };
        let chars = text
            .get(clusters[i].start..clusters[i].end)
            .map_or(0, |s| s.chars().count());
        let separators = text
            .get(clusters[i].start..clusters[i].end)
            .map_or(0, word_separator_count);
        let spacing = letter_spacing_px * chars as f32 + word_spacing_px * separators as f32;
        clusters[i].width = base_width.max(0.0) + spacing;
        clusters[i].spacing = spacing;
    }
    let rtl = clusters.first().is_some_and(|cluster| cluster.rtl);
    if rtl {
        let mut spacing_after = 0.0;
        for cluster in clusters.iter_mut().rev() {
            cluster.x -= spacing_after;
            spacing_after += cluster.spacing;
        }
    } else {
        let mut spacing_before = 0.0;
        for cluster in &mut clusters {
            cluster.x += spacing_before;
            spacing_before += cluster.spacing;
        }
    }
    clusters.sort_by_key(|cluster| cluster.start);
    clusters
}

fn text_ink_bounds(
    clusters: &[TextCluster],
    align: Option<&str>,
    advance: f32,
    ink_delta: f32,
) -> Option<(f32, f32, f32, f32)> {
    let mut min_x = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_ascent: f32 = 0.0;
    let mut max_descent: f32 = 0.0;
    let mut found = false;
    for cluster in clusters {
        if !cluster.has_ink {
            continue;
        }
        min_x = min_x.min(cluster.ink_left);
        max_x = max_x.max(cluster.ink_right);
        max_ascent = max_ascent.max(cluster.ink_ascent);
        max_descent = max_descent.max(cluster.ink_descent);
        found = true;
    }
    found.then(|| {
        let shift = align_shift(align, advance);
        (
            -min_x - shift,
            max_x + ink_delta + shift,
            max_ascent,
            max_descent,
        )
    })
}

fn align_shift(align: Option<&str>, advance: f32) -> f32 {
    match align {
        Some("right") => -advance,
        Some("center") => -advance / 2.0,
        _ => 0.0,
    }
}

fn parse_css_spacing(value: &str, em_px: f32) -> f32 {
    let value = value.trim().to_ascii_lowercase();
    if value.is_empty() || value == "0" {
        return 0.0;
    }
    let units: &[(&str, f64)] = &[
        ("px", 1.0),
        ("in", 96.0),
        ("cm", 96.0 / 2.54),
        ("mm", 96.0 / 25.4),
        ("pt", 96.0 / 72.0),
        ("pc", 16.0),
        ("q", 96.0 / 101.6),
        ("em", f64::from(em_px)),
    ];
    for (suffix, factor) in units {
        let Some(number) = value.strip_suffix(suffix) else {
            continue;
        };
        let Ok(number) = number.parse::<f64>() else {
            continue;
        };
        let px = (number * factor) as f32;
        if number.is_finite() && px.is_finite() {
            return px;
        }
    }
    0.0
}

fn word_separator_count(text: &str) -> usize {
    text.chars()
        .filter(|ch| matches!(ch, ' ' | '\u{0009}' | '\u{00A0}'))
        .count()
}

fn finite_metric(v: f32) -> f32 {
    if v.is_finite() && v != 0.0 {
        v
    } else {
        0.0
    }
}

pub fn measure_text_styled(
    text: &str,
    font_shorthand: &str,
    letter_spacing: Option<String>,
    word_spacing: Option<String>,
    align: Option<String>,
    lang: Option<String>,
    kerning: Option<String>,
) -> String {
    let font = parse_font_shorthand(font_shorthand).unwrap_or_default();
    let normalized = normalize_text(text);
    let kerning = kerning.as_deref() != Some("none");
    let Some(layout) = shape_text(
        &font,
        &normalized,
        lang.as_deref().unwrap_or_default(),
        kerning,
    ) else {
        return "{\"width\":0,\"actualBoundingBoxLeft\":0,\"actualBoundingBoxRight\":0,\
                \"actualBoundingBoxAscent\":0,\"actualBoundingBoxDescent\":0,\
                \"fontBoundingBoxAscent\":0,\"fontBoundingBoxDescent\":0,\
                \"emHeightAscent\":0,\"emHeightDescent\":0,\"hangingBaseline\":0,\
                \"ideographicBaseline\":0,\"alphabeticBaseline\":0,\
                \"clusters\":[],\"inkDelta\":0}"
            .to_string();
    };
    let letter_spacing_px = letter_spacing
        .as_deref()
        .map_or(0.0, |value| parse_css_spacing(value, font.size_px));
    let word_spacing_px = word_spacing
        .as_deref()
        .map_or(0.0, |value| parse_css_spacing(value, font.size_px));
    let spacing_delta = letter_spacing_px * text.chars().count() as f32
        + word_spacing_px * word_separator_count(text) as f32;
    let width = finite_metric(layout.full_width() + spacing_delta);
    let ink_delta = letter_spacing_px * text.chars().count().saturating_sub(1) as f32
        + word_spacing_px * word_separator_count(text) as f32;
    let (ascent, descent, x_height) = layout_font_metrics(&layout, font.size_px);
    let (ascent, descent) = (finite_metric(ascent), finite_metric(descent));
    let x_height = x_height.map(finite_metric);
    let (em_ascent, em_descent) = em_height_split(ascent, descent, font.size_px);
    let clusters = text_clusters(
        &layout,
        normalized.as_ref(),
        letter_spacing_px,
        word_spacing_px,
    );
    let (actual_left, actual_right, actual_ascent, actual_descent) =
        text_ink_bounds(&clusters, align.as_deref(), width, ink_delta).unwrap_or_else(|| {
            let shift = align_shift(align.as_deref(), width);
            (-shift, width + shift, ascent, descent)
        });
    let actual_left = finite_metric(actual_left);
    let actual_right = finite_metric(actual_right);
    let actual_ascent = finite_metric(actual_ascent);
    let actual_descent = finite_metric(actual_descent);
    let hanging = finite_metric(x_height.unwrap_or(ascent * 0.5));
    let ideographic = finite_metric(em_descent * 0.5);
    let mut byte_to_utf16 = vec![0usize; normalized.len() + 1];
    let mut norm_byte = 0;
    let mut units = 0;
    for ch in text.chars() {
        if ch == '\0' {
            units += 1;
            continue;
        }
        byte_to_utf16[norm_byte] = units;
        norm_byte += ch.len_utf8();
        units += ch.len_utf16();
    }
    byte_to_utf16[normalized.len()] = units;
    let mut clusters_json = String::new();
    for (i, cluster) in clusters.iter().enumerate() {
        if i > 0 {
            clusters_json.push(',');
        }
        let start = byte_to_utf16[cluster.start];
        let end = byte_to_utf16[cluster.end];
        let _ = write!(
            clusters_json,
            "{{\"start\":{start},\"end\":{end},\"x\":{x},\"width\":{w},\
             \"inkLeft\":{ink_left},\"inkRight\":{ink_right},\
             \"inkAscent\":{ink_ascent},\"inkDescent\":{ink_descent},\
             \"ink\":{ink},\"rtl\":{rtl}}}",
            x = finite_metric(cluster.x),
            w = finite_metric(cluster.width),
            ink_left = finite_metric(cluster.ink_left),
            ink_right = finite_metric(cluster.ink_right),
            ink_ascent = finite_metric(cluster.ink_ascent),
            ink_descent = finite_metric(cluster.ink_descent),
            ink = cluster.has_ink,
            rtl = cluster.rtl,
        );
    }
    format!(
        "{{\"width\":{width},\"actualBoundingBoxLeft\":{actual_left},\
         \"actualBoundingBoxRight\":{actual_right},\
         \"actualBoundingBoxAscent\":{actual_ascent},\
         \"actualBoundingBoxDescent\":{actual_descent},\
         \"fontBoundingBoxAscent\":{ascent},\"fontBoundingBoxDescent\":{descent},\
         \"emHeightAscent\":{em_ascent},\"emHeightDescent\":{em_descent},\
         \"hangingBaseline\":{hanging},\"ideographicBaseline\":{ideographic},\
         \"alphabeticBaseline\":0,\"clusters\":[{clusters_json}],\
         \"inkDelta\":{ink_delta}}}",
        ink_delta = finite_metric(ink_delta),
    )
}
