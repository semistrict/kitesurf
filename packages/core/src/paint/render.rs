// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

//! Native BVS v1 scene recording, paint damage tracking, and cursor regions.

use std::collections::HashSet;
use std::panic;
use std::sync::Arc;

use blitz_html::HtmlDocument;
use blitz_traits::NodeId;
use kurbo::Affine;
use peniko::Fill;
use wasm_bindgen::prelude::*;

use crate::layout::geometry::{bounding_rect_for_node, composed_transform_for_node, doc_position};
use crate::layout::scroll::{overflow_clips, root_scroll_excess};
use crate::paint::bvs_codec::{
    encode_accessibility_tree, encode_cursor_regions, encode_define_display_list,
    encode_scene_frame, BvsAxNode, BvsBlendMode, BvsCursorRegion, BvsLayerQuad, BvsRect,
    BvsScrollInput, BvsScrollNode, BvsWriter, AX_FLAG_CHECKED, AX_FLAG_DISABLED,
    AX_FLAG_EXPANDED, AX_FLAG_FOCUSABLE, AX_FLAG_HAS_EXPANDED, AX_FLAG_MODAL, AX_FLAG_MULTILINE,
    AX_FLAG_PRESSED, AX_FLAG_READONLY, AX_FLAG_REQUIRED, AX_FLAG_SELECTED, IDENTITY_MATRIX,
};
use crate::paint::bvs_scene::BvsScene;
use crate::{DomHandle, LayoutMode};

const SCREENCAST_DAMAGE_CAP: usize = 64;
const MARKED_DAMAGE_CAP: usize = 256;

#[derive(Default)]
pub(crate) struct DamageFanout {
    owed: Option<blitz_dom::DamageSummary>,
    marked: Option<(Vec<NodeId>, bool)>,
}

fn merge_damage_ids(into: &mut Vec<NodeId>, overflow: &mut bool, from: &[NodeId], cap: usize) {
    for &id in from {
        if into.contains(&id) {
            continue;
        }
        if into.len() >= cap {
            *overflow = true;
        } else {
            into.push(id);
        }
    }
}

fn merge_damage(into: &mut blitz_dom::DamageSummary, from: &blitz_dom::DamageSummary) {
    merge_damage_ids(
        &mut into.layout_nodes,
        &mut into.layout_overflow,
        &from.layout_nodes,
        SCREENCAST_DAMAGE_CAP,
    );
    merge_damage_ids(
        &mut into.paint_nodes,
        &mut into.paint_overflow,
        &from.paint_nodes,
        SCREENCAST_DAMAGE_CAP,
    );
    merge_damage_ids(
        &mut into.ink_nodes,
        &mut into.ink_overflow,
        &from.ink_nodes,
        SCREENCAST_DAMAGE_CAP,
    );
    into.layout_overflow |= from.layout_overflow;
    into.paint_overflow |= from.paint_overflow;
    into.ink_overflow |= from.ink_overflow;
}

impl DamageFanout {
    fn owe(&mut self, s: &blitz_dom::DamageSummary) {
        merge_damage(self.owed.get_or_insert_with(Default::default), s);
    }

    fn feed_marked(&mut self, s: &blitz_dom::DamageSummary) {
        if let Some((ids, overflow)) = self.marked.as_mut() {
            for list in [&s.layout_nodes, &s.paint_nodes, &s.ink_nodes] {
                merge_damage_ids(ids, overflow, list, MARKED_DAMAGE_CAP);
            }
            *overflow |= s.layout_overflow || s.paint_overflow || s.ink_overflow;
        }
    }
}

fn unpack_u64_set(bytes: &[u8]) -> HashSet<u64> {
    bytes
        .as_chunks::<8>()
        .0
        .iter()
        .map(|chunk| u64::from_le_bytes(*chunk))
        .collect()
}

fn ink_rect_for_node(doc: &HtmlDocument, node_id: NodeId) -> Option<kurbo::Rect> {
    use ::style::properties::generated::longhands::visibility::computed_value::T as Visibility;
    let node = doc.get_node(node_id)?;
    let visible = node.primary_styles()?.get_inherited_box().visibility == Visibility::Visible;
    if !visible {
        return None;
    }
    ink_bounds(doc, node_id)
}

const SHADOW_BLUR_REACH: f64 = 2.5;

fn paint_outset(doc: &HtmlDocument, node_id: NodeId) -> Option<f64> {
    let mut reach: f64 = 0.0;
    let mut stack = vec![node_id];
    while let Some(id) = stack.pop() {
        let Some(node) = doc.get_node(id) else {
            continue;
        };
        stack.extend(
            node.children()
                .iter()
                .chain(node.before())
                .chain(node.after()),
        );
        let Some(styles) = node.primary_styles() else {
            continue;
        };
        let effects = styles.get_effects();
        if !effects.filter.0.is_empty() {
            return None;
        }
        let shadow = |dx: f32, dy: f32, blur: f32, spread: f32| {
            (dx.hypot(dy) + spread.max(0.0)) as f64 + SHADOW_BLUR_REACH * blur as f64
        };
        let mut own: f64 = 0.0;
        for s in effects.box_shadow.0.iter().filter(|s| !s.inset) {
            let b = &s.base;
            own = own.max(shadow(
                b.horizontal.px(),
                b.vertical.px(),
                b.blur.px(),
                s.spread.px(),
            ));
        }
        for b in styles.get_inherited_text().text_shadow.0.iter() {
            own = own.max(shadow(b.horizontal.px(), b.vertical.px(), b.blur.px(), 0.0));
        }
        let outline = styles.get_outline();
        if !outline.outline_style.none_or_hidden() {
            let width = outline.outline_width.0.to_f64_px();
            let offset = match outline.outline_offset {
                ::style::values::computed::BorderSideOffset::Length(offset) => offset.to_f64_px(),
                ::style::values::computed::BorderSideOffset::Inset => 0.0,
            };
            own = own.max(width + offset);
        }
        drop(styles);
        if own > 0.0 {
            let scale =
                composed_transform_for_node(doc, id).map_or(1.0, |(t, _)| max_linear_scale(t));
            reach = reach.max(own * scale);
        }
    }
    Some(reach)
}

fn max_linear_scale(t: Affine) -> f64 {
    let [a, b, c, d, _, _] = t.as_coeffs();
    let sum = a * a + b * b + c * c + d * d;
    let det = a * d - b * c;
    ((sum + (sum * sum - 4.0 * det * det).max(0.0).sqrt()) / 2.0).sqrt()
}

fn ink_bounds(doc: &HtmlDocument, node_id: NodeId) -> Option<kurbo::Rect> {
    let node = doc.get_node(node_id)?;
    if bounding_rect_for_node(doc, node).width < 0.0 {
        return None;
    }
    let scale = doc.viewport().scale_f64();
    let layout = node.final_layout();
    let (w, h) = (
        layout.size.width as f64 * scale,
        layout.size.height as f64 * scale,
    );
    let o = layout.scrollable_overflow_rect.rect();
    let b = layout.border;
    let content = kurbo::Rect::new(
        (b.left + o.left) as f64,
        (b.top + o.top) as f64,
        (b.left + o.right) as f64,
        (b.top + o.bottom) as f64,
    )
    .scale_from_origin(scale);
    let mut local = node
        .scrollable_overflow()
        .union(kurbo::Rect::new(0.0, 0.0, w, h))
        .union(content);
    let (clip_x, clip_y) = overflow_clips(node);
    if clip_x {
        (local.x0, local.x1) = (0.0, w);
    }
    if clip_y {
        (local.y0, local.y1) = (0.0, h);
    }
    let composed = match composed_transform_for_node(doc, node_id) {
        Some((composed, _)) => composed,
        None => {
            let p = doc_position(doc, node);
            Affine::translate((
                (p.x as f64 + node.scroll_offset().x) * scale,
                (p.y as f64 + node.scroll_offset().y) * scale,
            ))
        }
    };
    let r = composed.transform_rect_bbox(local);
    (r.width() > 0.0 && r.height() > 0.0).then(|| r.scale_from_origin(1.0 / scale))
}

/// Font source tags in the `renderBvsFrame` binary packet.
pub const BVS_FONT_SRC_ASSET: u8 = 0;
pub const BVS_FONT_SRC_ENGINE_KEY: u8 = 1;
pub const BVS_FONT_SRC_URL: u8 = 2;
pub const BVS_FONT_SRC_INLINE: u8 = 3;

/// Image source tags in the `renderBvsFrame` binary packet.
pub const BVS_IMAGE_SRC_ENGINE_KEY: u8 = 0;
pub const BVS_IMAGE_SRC_INLINE: u8 = 1;

#[wasm_bindgen]
impl DomHandle {
    /// Record the current document directly into BVS v1 frames (`DefineDisplayList`
    /// + `SceneFrame`) and list any fonts/images not already in `known_*_ids`.
    ///
    /// Binary response format (all little-endian):
    /// - `display_list_id: u64`
    /// - `content_w: f32, content_h: f32, scroll_x: f32, scroll_y: f32`
    /// - `op_count: u32`
    /// - `display_list_frame_len: u32`, `[u8; display_list_frame_len]` (0 if unchanged)
    /// - `scene_frame_len: u32`, `[u8; scene_frame_len]`
    /// - `new_fonts_count: u32`, repeated:
    ///   `font_id: u64, ttc_index: u32, axes_count: u16, (tag: u32, value: f32)*, src_kind: u8, src_len: u32, src_bytes`
    /// - `new_images_count: u32`, repeated:
    ///   `image_id: u64, encoding: u8, width: u32, height: u32, src_kind: u8, src_len: u32, src_bytes`
    #[wasm_bindgen(js_name = "renderBvsFrame")]
    #[allow(clippy::too_many_arguments)]
    pub fn render_bvs_frame(
        &self,
        scroll_x: i32,
        scroll_y: i32,
        dpr: f32,
        frame_seq_lo: u32,
        frame_seq_hi: u32,
        ack_seq_lo: u32,
        ack_seq_hi: u32,
        prev_dl_lo: u32,
        prev_dl_hi: u32,
        known_font_ids: &[u8],
        known_image_ids: &[u8],
    ) -> Vec<u8> {
        use anyrender::PaintScene as _;

        if self.layout_mode.get() == LayoutMode::Off {
            return Vec::new();
        }
        self.resolve_until_images_settle();

        let mut doc = match self.doc.try_borrow_mut() {
            Ok(d) => d,
            Err(_) => return Vec::new(),
        };
        let viewport = doc.viewport();
        let (w, h) = viewport.window_size;
        if w == 0 || h == 0 {
            return Vec::new();
        }

        let scale = viewport.scale_f64();
        let root_layout = doc.root_element().final_layout();
        let root_client_w =
            (root_layout.size.width - root_layout.border.left - root_layout.border.right).max(0.0);
        let root_client_h =
            (root_layout.size.height - root_layout.border.top - root_layout.border.bottom).max(0.0);
        let (excess_w, excess_h) = root_scroll_excess(&doc, scale);
        let content_w = (root_client_w + excess_w.max(0.0)).max(w as f32);
        let content_h = (root_client_h + excess_h.max(0.0)).max(h as f32);

        let max_sx = (content_w - w as f32).max(0.0);
        let max_sy = (content_h - h as f32).max(0.0);
        let sx = (scroll_x.max(0) as f32).min(max_sx);
        let sy = (scroll_y.max(0) as f32).min(max_sy);

        // Paint a vertical band around `sy` (with overdraw when the document is taller than
        // the viewport) so Browsish clients can scroll smoothly at 120fps between server updates.
        let overdraw = h.min(1024);
        let sy_u32 = sy.round().max(0.0) as u32;
        let render_top_y = sy_u32.saturating_sub(overdraw);
        let max_bottom = content_h.ceil().max(h as f32) as u32;
        let render_bottom = (sy_u32.saturating_add(h).saturating_add(overdraw)).min(max_bottom);
        let render_h = render_bottom.saturating_sub(render_top_y).max(h);

        let entry_scroll = doc.viewport_scroll();
        let render_origin = blitz_dom::Point {
            x: sx as f64,
            y: render_top_y as f64,
        };
        let fixed_anchor = blitz_dom::Point {
            x: sx as f64,
            y: sy as f64,
        };
        doc.set_viewport_scroll_with_fixed_anchor(render_origin, fixed_anchor);

        let frame_seq = (u64::from(frame_seq_hi) << 32) | u64::from(frame_seq_lo);
        let ack_input_seq = (u64::from(ack_seq_hi) << 32) | u64::from(ack_seq_lo);
        let prev_dl_id = (u64::from(prev_dl_hi) << 32) | u64::from(prev_dl_lo);
        let known_fonts = unpack_u64_set(known_font_ids);
        let known_images = unpack_u64_set(known_image_ids);

        let result = panic::catch_unwind(panic::AssertUnwindSafe(|| {
            let base: &mut blitz_dom::BaseDocument = &mut doc;
            let mut scene = BvsScene::new(w, render_h);
            {
                use blitz_dom::util::Color;
                use peniko::kurbo::Rect;
                scene.fill(
                    Fill::NonZero,
                    Affine::IDENTITY,
                    Color::WHITE,
                    None,
                    &Rect::new(0.0, 0.0, w as f64, render_h as f64),
                    anyrender::AntiAliasing::Enabled,
                );
            }
            blitz_paint::paint_scene(&mut scene, base, 1.0, w, render_h, 0, 0);

            let dl_id = scene.content_hash();
            let op_count = scene.op_count();
            let dl_frame = if dl_id != prev_dl_id {
                encode_define_display_list(
                    dl_id,
                    BvsRect::new(0.0, 0.0, w as f32, render_h as f32),
                    op_count,
                    scene.ops_bytes(),
                )
            } else {
                Vec::new()
            };

            let scroll_node = BvsScrollNode {
                scroll_id: 1,
                parent_scroll_id: 0,
                viewport_rect: BvsRect::new(0.0, 0.0, w as f32, h as f32),
                content_w,
                content_h,
                scroll_x: sx,
                scroll_y: sy,
                input: BvsScrollInput {
                    user_scrollable_x: content_w > w as f32 + 0.5,
                    user_scrollable_y: content_h > h as f32 + 0.5,
                    inner_viewport: false,
                    outer_viewport: true,
                    overscroll_x: 0,
                    overscroll_y: 0,
                },
            };

            // Layer sits at `(sx, render_top_y)` in scroll-content space so when the client
            // applies `-scroll_x, -scroll_y`, the painted band lines up at `(0, render_top_y - sy)`.
            let mut transform = IDENTITY_MATRIX;
            transform[2] = sx;
            transform[5] = render_top_y as f32;

            let layer = BvsLayerQuad {
                layer_id: 1,
                scroll_id: 1,
                clip_scroll_id: 0,
                opacity: 1.0,
                transform,
                clip_rect: None,
                display_list_id: dl_id,
                blend_mode: BvsBlendMode::SrcOver,
                filter_blur_sigma: 0.0,
                backdrop_blur_sigma: 0.0,
            };

            let scene_frame = encode_scene_frame(
                frame_seq,
                ack_input_seq,
                w as f32,
                h as f32,
                if dpr.is_finite() && dpr > 0.0 {
                    dpr
                } else {
                    1.0
                },
                0xffff_ffff,
                &[scroll_node],
                &[layer],
            );

            let new_fonts: Vec<_> = scene
                .drain_fonts()
                .into_iter()
                .filter(|f| !known_fonts.contains(&f.font_id))
                .collect();
            let new_images: Vec<_> = scene
                .drain_images()
                .into_iter()
                .filter(|img| !known_images.contains(&img.image_id))
                .collect();

            let mut out = BvsWriter::new(64 + dl_frame.len() + scene_frame.len());
            out.u64(dl_id);
            out.f32(content_w);
            out.f32(content_h);
            out.f32(sx);
            out.f32(sy);
            out.u32(op_count);
            out.u32(dl_frame.len() as u32);
            out.bytes(&dl_frame);
            out.u32(scene_frame.len() as u32);
            out.bytes(&scene_frame);

            out.u32(new_fonts.len() as u32);
            for f in &new_fonts {
                out.u64(f.font_id);
                out.u32(f.ttc_index);
                let axes_n = f.axes.len().min(u16::MAX as usize);
                out.u16(axes_n as u16);
                for a in &f.axes[..axes_n] {
                    out.u32(a.tag);
                    out.f32(a.value);
                }
                if let Some(name) =
                    crate::resources::fonts::font_asset_name_for_hash(f.font_data_key)
                {
                    out.u8(BVS_FONT_SRC_ASSET);
                    out.u32(name.len() as u32);
                    out.bytes(name.as_bytes());
                } else if let Some(key) =
                    crate::resources::fonts::font_engine_key_for_hash(f.font_data_key)
                {
                    out.u8(BVS_FONT_SRC_ENGINE_KEY);
                    out.u32(key.len() as u32);
                    out.bytes(key.as_bytes());
                } else if let Some(url) =
                    crate::resources::fonts::font_url_for_hash(f.font_data_key)
                {
                    out.u8(BVS_FONT_SRC_URL);
                    out.u32(url.len() as u32);
                    out.bytes(url.as_bytes());
                } else {
                    let bytes = f.blob.data();
                    out.u8(BVS_FONT_SRC_INLINE);
                    out.u32(bytes.len() as u32);
                    out.bytes(bytes);
                }
            }

            out.u32(new_images.len() as u32);
            for img in &new_images {
                out.u64(img.image_id);
                out.u8(img.encoding as u8);
                out.u32(img.width);
                out.u32(img.height);
                if let Some(key) = img.engine_key {
                    out.u8(BVS_IMAGE_SRC_ENGINE_KEY);
                    out.u32(8);
                    out.u64(key);
                } else {
                    let bytes = img.bytes.data();
                    out.u8(BVS_IMAGE_SRC_INLINE);
                    out.u32(bytes.len() as u32);
                    out.bytes(bytes);
                }
            }

            base.evict_offscreen_inline_layouts();
            out.buf
        }));

        doc.set_viewport_scroll(entry_scroll);
        result.unwrap_or_default()
    }

    /// Encode interactive cursor regions (links, buttons, text inputs) as a
    /// BVS v1 `CursorRegions` message so the client updates the cursor at 0 RTT.
    ///
    /// Region coordinates are in **viewport space at `(scroll_x, scroll_y)`** (matching
    /// Chromium's `getBoundingClientRect()` output and the BVS client's `hitTestLocalCursor`).
    #[wasm_bindgen(js_name = "bvsCursorRegions")]
    pub fn bvs_cursor_regions(&self, scroll_x: f32, scroll_y: f32) -> Vec<u8> {
        use ::style::properties::generated::longhands::position::computed_value::T as Position;
        use ::style::properties::generated::longhands::visibility::computed_value::T as Visibility;
        use ::style::values::computed::ui::CursorKind as CssCursor;
        if self.layout_mode.get() == LayoutMode::Off {
            return Vec::new();
        }
        self.ensure_layout();
        let Ok(doc) = self.doc.try_borrow() else {
            return Vec::new();
        };
        let (vw_u32, vh_u32) = doc.viewport().window_size;
        let vw = vw_u32.max(1) as f32;
        let vh = vh_u32.max(1) as f32;
        let min_x = -100.0_f32;
        let min_y = -400.0_f32;
        let max_x = vw + 100.0_f32;
        let max_y = vh + 400.0_f32;

        let mut flow_regions = Vec::new();
        let mut fixed_regions = Vec::new();
        for (_id, node) in doc.tree().iter() {
            let Some(el) = node.element_data() else {
                continue;
            };
            let Some(styles) = node.primary_styles() else {
                continue;
            };
            if styles.get_inherited_box().visibility != Visibility::Visible {
                continue;
            }
            let tag: &str = &el.name.local;
            if matches!(
                tag,
                "script" | "style" | "noscript" | "template" | "head" | "meta" | "link" | "title"
            ) {
                continue;
            }
            let input_type = if tag == "input" {
                el.attrs
                    .iter()
                    .find(|a| &*a.name.local == "type")
                    .map(|a| a.value.to_ascii_lowercase())
                    .unwrap_or_else(|| "text".to_string())
            } else {
                String::new()
            };
            let is_non_text_input = tag == "input"
                && matches!(
                    input_type.as_str(),
                    "button"
                        | "submit"
                        | "reset"
                        | "checkbox"
                        | "radio"
                        | "range"
                        | "color"
                        | "file"
                        | "image"
                        | "hidden"
                );
            let is_editable = tag == "textarea"
                || (tag == "input" && !is_non_text_input)
                || el
                    .attrs
                    .iter()
                    .any(|a| &*a.name.local == "contenteditable" && a.value != "false");
            let role = el
                .attrs
                .iter()
                .find(|a| &*a.name.local == "role")
                .map(|a| a.value.to_ascii_lowercase());
            let cursor = match styles.get_inherited_ui().cursor.keyword {
                CssCursor::Pointer => 1u8,
                CssCursor::Text => 2u8,
                CssCursor::Grab => 3u8,
                CssCursor::Grabbing => 4u8,
                CssCursor::NotAllowed => 5u8,
                CssCursor::EwResize | CssCursor::ColResize => 6u8,
                CssCursor::NsResize | CssCursor::RowResize => 7u8,
                CssCursor::NeswResize => 8u8,
                CssCursor::NwseResize => 9u8,
                CssCursor::Move => 10u8,
                CssCursor::Crosshair => 11u8,
                CssCursor::Wait => 12u8,
                CssCursor::Progress => 13u8,
                CssCursor::Help => 14u8,
                CssCursor::ZoomIn => 15u8,
                CssCursor::ZoomOut => 16u8,
                CssCursor::Copy => 17u8,
                CssCursor::Alias => 18u8,
                CssCursor::Cell => 19u8,
                CssCursor::VerticalText => 20u8,
                CssCursor::ContextMenu => 21u8,
                CssCursor::None => 22u8,
                CssCursor::Auto => {
                    if is_editable {
                        2u8
                    } else if (tag == "a" && el.attrs.iter().any(|a| &*a.name.local == "href"))
                        || matches!(tag, "button" | "select" | "summary" | "label")
                        || (is_non_text_input && input_type != "hidden")
                        || matches!(
                            role.as_deref(),
                            Some("button" | "link" | "tab" | "menuitem" | "checkbox" | "radio" | "switch")
                        )
                    {
                        1u8
                    } else {
                        continue;
                    }
                }
                _ => continue,
            };
            let fixed = *styles.get_box().get_position() == Position::Fixed;
            drop(styles);
            let rect = bounding_rect_for_node(&doc, node);
            if rect.width < 1.0 || rect.height < 1.0 {
                continue;
            }
            let left = rect.x as f32 - if fixed { 0.0 } else { scroll_x };
            let top = rect.y as f32 - if fixed { 0.0 } else { scroll_y };
            let right = left + rect.width as f32;
            let bottom = top + rect.height as f32;
            if right < min_x || left > max_x || bottom < min_y || top > max_y {
                continue;
            }
            let flags = u8::from(fixed) | (u8::from(is_editable) << 2);
            let region = BvsCursorRegion {
                rect: BvsRect::new(left, top, right, bottom),
                cursor,
                flags,
            };
            if fixed {
                fixed_regions.push(region);
            } else {
                flow_regions.push(region);
            }
            if flow_regions.len() + fixed_regions.len() >= 1024 {
                break;
            }
        }
        flow_regions.extend(fixed_regions);
        encode_cursor_regions(scroll_x, scroll_y, &flow_regions)
    }

    /// Encode the current document's accessibility tree directly as a BVS v1
    /// `AccessibilityTree` (0x0a) message with viewport-relative bounding rects.
    #[wasm_bindgen(js_name = "bvsAccessibilityTree")]
    pub fn bvs_accessibility_tree(
        &self,
        tree_seq_lo: u32,
        tree_seq_hi: u32,
        scroll_x: f32,
        scroll_y: f32,
    ) -> Vec<u8> {
        use ::style::properties::generated::longhands::position::computed_value::T as Position;
        use ::style::properties::generated::longhands::visibility::computed_value::T as Visibility;
        use blitz_dom::NodeData;
        const MAX_AX_NODES: usize = 2048;

        if self.layout_mode.get() == LayoutMode::Off {
            return Vec::new();
        }
        self.ensure_layout();
        let Ok(doc) = self.doc.try_borrow() else {
            return Vec::new();
        };

        let tree_seq = (u64::from(tree_seq_hi) << 32) | u64::from(tree_seq_lo);

        fn collapse_ws(input: &str) -> String {
            let mut out = String::new();
            let mut in_ws = false;
            for ch in input.chars() {
                if ch.is_whitespace() {
                    if !out.is_empty() {
                        in_ws = true;
                    }
                } else {
                    if in_ws {
                        out.push(' ');
                        in_ws = false;
                    }
                    out.push(ch);
                }
            }
            out
        }

        fn attr_val<'a>(el: &'a blitz_dom::node::ElementData, name: &str) -> Option<&'a str> {
            el.attrs
                .iter()
                .find(|a| &*a.name.local == name)
                .map(|a| a.value.as_str())
        }

        fn subtree_text(doc: &HtmlDocument, id: NodeId, out: &mut String, budget: usize) {
            if out.len() >= budget {
                return;
            }
            let Some(node) = doc.get_node(id) else {
                return;
            };
            match &node.data {
                NodeData::Text(t) => {
                    if !out.is_empty() && !out.ends_with(' ') {
                        out.push(' ');
                    }
                    out.push_str(&t.content);
                }
                NodeData::Element(el) => {
                    let tag: &str = &el.name.local;
                    if matches!(
                        tag,
                        "script" | "style" | "noscript" | "template" | "head" | "meta" | "link"
                    ) {
                        return;
                    }
                    if attr_val(el, "aria-hidden") == Some("true") {
                        return;
                    }
                    if let Some(alt) = attr_val(el, "alt").filter(|s| !s.trim().is_empty()) {
                        if !out.is_empty() && !out.ends_with(' ') {
                            out.push(' ');
                        }
                        out.push_str(alt);
                        return;
                    }
                    for child in node.children() {
                        subtree_text(doc, child, out, budget);
                        if out.len() >= budget {
                            break;
                        }
                    }
                }
                _ => {}
            }
        }

        // Extract <title> text for RootWebArea accessible name.
        let mut page_title = String::new();
        for (id, node) in doc.tree().iter() {
            if node
                .element_data()
                .is_some_and(|el| &*el.name.local == "title")
            {
                let mut raw = String::new();
                subtree_text(&doc, id, &mut raw, 256);
                page_title = collapse_ws(&raw);
                break;
            }
        }

        let mut nodes = Vec::with_capacity(128);
        nodes.push(BvsAxNode {
            node_id: 1,
            parent_id: 0,
            backend_dom_node_id: 0,
            role: "RootWebArea".to_string(),
            name: page_title,
            description: String::new(),
            value: String::new(),
            bounds: None,
            flags: 0,
            heading_level: 0,
            live: 0,
            href: String::new(),
        });

        let mut next_ax_id: u32 = 2;

        #[allow(clippy::too_many_arguments)]
        fn walk(
            handle: &DomHandle,
            doc: &HtmlDocument,
            id: NodeId,
            parent_ax_id: u32,
            scroll_x: f32,
            scroll_y: f32,
            nodes: &mut Vec<BvsAxNode>,
            next_ax_id: &mut u32,
        ) {
            if nodes.len() >= MAX_AX_NODES {
                return;
            }
            let Some(node) = doc.get_node(id) else {
                return;
            };
            match &node.data {
                NodeData::Text(t) => {
                    let text = collapse_ws(&t.content);
                    if text.is_empty() {
                        return;
                    }
                    let rect = bounding_rect_for_node(doc, node);
                    let bounds = (rect.width > 0.0 && rect.height > 0.0).then(|| {
                        let l = rect.x as f32 - scroll_x;
                        let top = rect.y as f32 - scroll_y;
                        BvsRect::new(l, top, l + rect.width as f32, top + rect.height as f32)
                    });
                    let ax_id = *next_ax_id;
                    *next_ax_id += 1;
                    nodes.push(BvsAxNode {
                        node_id: ax_id,
                        parent_id: parent_ax_id,
                        backend_dom_node_id: 0,
                        role: "StaticText".to_string(),
                        name: text,
                        description: String::new(),
                        value: String::new(),
                        bounds,
                        flags: 0,
                        heading_level: 0,
                        live: 0,
                        href: String::new(),
                    });
                }
                NodeData::Element(el) => {
                    let tag: &str = &el.name.local;
                    if matches!(
                        tag,
                        "script" | "style" | "noscript" | "template" | "head" | "meta" | "link" | "title"
                    ) {
                        return;
                    }
                    if attr_val(el, "aria-hidden") == Some("true")
                        || attr_val(el, "hidden").is_some()
                    {
                        return;
                    }
                    let mut fixed = false;
                    if let Some(styles) = node.primary_styles() {
                        if styles.get_inherited_box().visibility != Visibility::Visible {
                            return;
                        }
                        fixed = *styles.get_box().get_position() == Position::Fixed;
                    }
                    let rect = bounding_rect_for_node(doc, node);
                    if rect.width < 0.0 {
                        // display: none
                        return;
                    }

                    let explicit_role = attr_val(el, "role")
                        .map(|r| r.trim().to_ascii_lowercase())
                        .filter(|r| !r.is_empty());
                    if matches!(explicit_role.as_deref(), Some("presentation" | "none")) {
                        for child in node.children() {
                            walk(handle, doc, child, parent_ax_id, scroll_x, scroll_y, nodes, next_ax_id);
                        }
                        return;
                    }

                    let input_type = if tag == "input" {
                        attr_val(el, "type")
                            .map(|s| s.to_ascii_lowercase())
                            .unwrap_or_else(|| "text".to_string())
                    } else {
                        String::new()
                    };
                    if tag == "input" && input_type == "hidden" {
                        return;
                    }

                    let mut heading_level: u8 = 0;
                    let mut role: Option<&str> = explicit_role.as_deref();
                    if role.is_none() {
                        role = match tag {
                            "h1" => {
                                heading_level = 1;
                                Some("heading")
                            }
                            "h2" => {
                                heading_level = 2;
                                Some("heading")
                            }
                            "h3" => {
                                heading_level = 3;
                                Some("heading")
                            }
                            "h4" => {
                                heading_level = 4;
                                Some("heading")
                            }
                            "h5" => {
                                heading_level = 5;
                                Some("heading")
                            }
                            "h6" => {
                                heading_level = 6;
                                Some("heading")
                            }
                            "a" if attr_val(el, "href").is_some() => Some("link"),
                            "button" | "summary" => Some("button"),
                            "textarea" => Some("textbox"),
                            "select" => Some("combobox"),
                            "input" => match input_type.as_str() {
                                "button" | "submit" | "reset" | "image" => Some("button"),
                                "checkbox" => Some("checkbox"),
                                "radio" => Some("radio"),
                                "search" => Some("searchbox"),
                                "range" => Some("slider"),
                                _ => Some("textbox"),
                            },
                            "nav" => Some("navigation"),
                            "main" => Some("main"),
                            "header" => Some("banner"),
                            "footer" => Some("contentinfo"),
                            "article" => Some("article"),
                            "form" => Some("form"),
                            "ul" | "ol" => Some("list"),
                            "li" => Some("listitem"),
                            "p" => Some("paragraph"),
                            "img" => Some("img"),
                            "dialog" => Some("dialog"),
                            _ => None,
                        };
                    } else if role == Some("heading") {
                        heading_level = attr_val(el, "aria-level")
                            .and_then(|v| v.parse::<u8>().ok())
                            .unwrap_or(2);
                    }

                    let Some(role_str) = role else {
                        // Collapse generic wrappers cleanly by re-parenting children.
                        for child in node.children() {
                            walk(handle, doc, child, parent_ax_id, scroll_x, scroll_y, nodes, next_ax_id);
                        }
                        return;
                    };

                    let mut flags: u16 = 0;
                    if matches!(
                        role_str,
                        "link" | "button" | "textbox" | "searchbox" | "checkbox" | "radio" | "combobox" | "slider"
                    ) || attr_val(el, "tabindex").is_some_and(|v| v != "-1")
                    {
                        flags |= AX_FLAG_FOCUSABLE;
                    }
                    if attr_val(el, "disabled").is_some() || attr_val(el, "aria-disabled") == Some("true") {
                        flags |= AX_FLAG_DISABLED;
                    }
                    if attr_val(el, "checked").is_some() || attr_val(el, "aria-checked") == Some("true") {
                        flags |= AX_FLAG_CHECKED;
                    }
                    if let Some(exp) = attr_val(el, "aria-expanded") {
                        flags |= AX_FLAG_HAS_EXPANDED;
                        if exp == "true" {
                            flags |= AX_FLAG_EXPANDED;
                        }
                    }
                    if attr_val(el, "aria-selected") == Some("true") {
                        flags |= AX_FLAG_SELECTED;
                    }
                    if attr_val(el, "required").is_some() || attr_val(el, "aria-required") == Some("true") {
                        flags |= AX_FLAG_REQUIRED;
                    }
                    if attr_val(el, "readonly").is_some() || attr_val(el, "aria-readonly") == Some("true") {
                        flags |= AX_FLAG_READONLY;
                    }
                    if tag == "textarea" {
                        flags |= AX_FLAG_MULTILINE;
                    }
                    if attr_val(el, "aria-pressed") == Some("true") {
                        flags |= AX_FLAG_PRESSED;
                    }
                    if attr_val(el, "aria-modal") == Some("true") {
                        flags |= AX_FLAG_MODAL;
                    }

                    let live = match attr_val(el, "aria-live") {
                        Some("polite") => 1u8,
                        Some("assertive") => 2u8,
                        _ => 0u8,
                    };

                    let is_self_named = matches!(
                        role_str,
                        "link"
                            | "button"
                            | "heading"
                            | "img"
                            | "checkbox"
                            | "radio"
                            | "textbox"
                            | "searchbox"
                            | "combobox"
                            | "slider"
                    );

                    let mut name = attr_val(el, "aria-label")
                        .or_else(|| attr_val(el, "alt"))
                        .or_else(|| attr_val(el, "placeholder"))
                        .or_else(|| attr_val(el, "title"))
                        .map(collapse_ws)
                        .unwrap_or_default();
                    if name.is_empty() && is_self_named {
                        if matches!(tag, "input")
                            && matches!(input_type.as_str(), "button" | "submit" | "reset")
                        {
                            name = attr_val(el, "value").map(collapse_ws).unwrap_or_default();
                        } else if !matches!(tag, "input" | "textarea" | "img") {
                            let mut raw = String::new();
                            subtree_text(doc, id, &mut raw, 512);
                            name = collapse_ws(&raw);
                        }
                    }
                    let href = if role_str == "link" {
                        attr_val(el, "href").unwrap_or("").to_string()
                    } else {
                        String::new()
                    };
                    let value = if matches!(role_str, "textbox" | "searchbox" | "combobox" | "slider") {
                        attr_val(el, "value").unwrap_or("").to_string()
                    } else {
                        String::new()
                    };
                    let description = attr_val(el, "aria-description")
                        .map(collapse_ws)
                        .unwrap_or_default();

                    let bounds = (rect.width > 0.0 && rect.height > 0.0).then(|| {
                        let l = rect.x as f32 - if fixed { 0.0 } else { scroll_x };
                        let top = rect.y as f32 - if fixed { 0.0 } else { scroll_y };
                        BvsRect::new(l, top, l + rect.width as f32, top + rect.height as f32)
                    });

                    let ax_id = *next_ax_id;
                    *next_ax_id += 1;
                    let backend_dom_node_id = handle.external_node_id(id);
                    nodes.push(BvsAxNode {
                        node_id: ax_id,
                        parent_id: parent_ax_id,
                        backend_dom_node_id,
                        role: role_str.to_string(),
                        name,
                        description,
                        value,
                        bounds,
                        flags,
                        heading_level,
                        live,
                        href,
                    });

                    if !is_self_named {
                        for child in node.children() {
                            walk(handle, doc, child, ax_id, scroll_x, scroll_y, nodes, next_ax_id);
                        }
                    }
                }
                _ => {
                    for child in node.children() {
                        walk(handle, doc, child, parent_ax_id, scroll_x, scroll_y, nodes, next_ax_id);
                    }
                }
            }
        }

        let root_id = doc.root_element().id();
        walk(self, &doc, root_id, 1, scroll_x, scroll_y, &mut nodes, &mut next_ax_id);
        encode_accessibility_tree(tree_seq, 0, &nodes)
    }

    #[wasm_bindgen(js_name = "setMediaType")]
    pub fn set_media_type(&self, media: &str) {
        use ::style::media_queries::MediaType;
        let mt = match media {
            "print" => MediaType::print(),
            "" | "screen" => MediaType::screen(),
            _ => return,
        };
        let mut doc = match self.doc.try_borrow_mut() {
            Ok(d) => d,
            Err(_) => return,
        };
        if doc.media_type() == &mt {
            return;
        }
        doc.set_media_type(mt);
        self.layout_dirty.set(true);
    }

    #[wasm_bindgen(js_name = "setColorScheme")]
    pub fn set_color_scheme(&self, dark: bool) {
        use blitz_traits::shell::{ColorScheme, Viewport};
        let scheme = if dark {
            ColorScheme::Dark
        } else {
            ColorScheme::Light
        };
        let mut doc = match self.doc.try_borrow_mut() {
            Ok(d) => d,
            Err(_) => return,
        };
        let current = doc.viewport();
        if current.color_scheme == scheme {
            return;
        }
        let next = Viewport::new(
            current.window_size.0,
            current.window_size.1,
            current.hidpi_scale,
            scheme,
        );
        doc.set_viewport(next);
        self.layout_dirty.set(true);
    }

    #[wasm_bindgen(js_name = "setIframeImage")]
    pub fn set_iframe_image(&self, node_id: u32, width: u32, height: u32, rgba: &[u8]) -> i32 {
        const MAX_IFRAME_DIM: u32 = 4096;
        if width == 0 || height == 0 || width > MAX_IFRAME_DIM || height > MAX_IFRAME_DIM {
            return -1;
        }
        let expected = (width as usize) * (height as usize) * 4;
        if rgba.len() != expected {
            return -1;
        }
        let Some(internal_id) = self.resolve_node_id(node_id) else {
            return -1;
        };
        let mut doc = match self.doc.try_borrow_mut() {
            Ok(d) => d,
            Err(_) => return -2,
        };
        let rc = doc.kitesurf_set_iframe_image(internal_id, width, height, Arc::new(rgba.to_vec()));
        drop(doc);
        if rc == 1 {
            self.layout_dirty.set(true);
        }
        rc
    }

    #[wasm_bindgen(js_name = "clearIframeImage")]
    pub fn clear_iframe_image(&self, node_id: u32) {
        let Some(node_id) = self.resolve_node_id(node_id) else {
            return;
        };
        if let Ok(mut d) = self.doc.try_borrow_mut() {
            d.kitesurf_clear_iframe_image(node_id);
            drop(d);
            self.layout_dirty.set(true);
        }
    }

    #[wasm_bindgen(js_name = "takeDamageSummary")]
    pub fn take_damage_summary(&self) -> String {
        let mut doc = match self.doc.try_borrow_mut() {
            Ok(d) => d,
            Err(_) => return String::new(),
        };
        let base: &mut blitz_dom::BaseDocument = &mut doc;
        let mut s = base.take_damage_summary();
        let mut fan = self.damage_fanout.borrow_mut();
        fan.feed_marked(&s);
        if let Some(mut owed) = fan.owed.take() {
            merge_damage(&mut owed, &s);
            s = owed;
        }
        drop(fan);
        let mut node_handles = self.node_handles.borrow_mut();
        let mut ids = |v: &[NodeId]| {
            let mut out = String::from("[");
            for (i, id) in v.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&node_handles.external_for(*id).to_string());
            }
            out.push(']');
            out
        };
        format!(
            "{{\"layout\":{},\"paint\":{},\"ink\":{},\"layoutOverflow\":{},\"paintOverflow\":{}}}",
            ids(&s.layout_nodes),
            ids(&s.paint_nodes),
            ids(&s.ink_nodes),
            s.layout_overflow || s.ink_overflow,
            s.paint_overflow,
        )
    }

    #[wasm_bindgen(js_name = "paintDamageMark")]
    pub fn paint_damage_mark(&self) {
        self.ensure_layout();
        let mut doc = match self.doc.try_borrow_mut() {
            Ok(d) => d,
            Err(_) => return,
        };
        let base: &mut blitz_dom::BaseDocument = &mut doc;
        let s = base.take_damage_summary();
        drop(doc);
        let mut fan = self.damage_fanout.borrow_mut();
        fan.owe(&s);
        fan.marked = Some((Vec::new(), false));
    }

    #[wasm_bindgen(js_name = "paintDamageSince")]
    pub fn paint_damage_since(&self, exclude: u32) -> String {
        self.ensure_layout();
        let mut doc = match self.doc.try_borrow_mut() {
            Ok(d) => d,
            Err(_) => return String::new(),
        };
        let base: &mut blitz_dom::BaseDocument = &mut doc;
        let s = base.take_damage_summary();
        let mut fan = self.damage_fanout.borrow_mut();
        fan.owe(&s);
        fan.feed_marked(&s);
        let Some((ids, overflow)) = fan.marked.replace((Vec::new(), false)) else {
            return String::new();
        };
        drop(fan);
        let target = self.resolve_node_id(exclude);
        let parent = |id: NodeId| base.get_node(id).and_then(|n| n.parent_id());
        let mut lineage = HashSet::new();
        let mut cur = target;
        while let Some(id) = cur {
            lineage.insert(id);
            cur = parent(id);
        }
        let inside = |id: NodeId| {
            let mut cur = Some(id);
            while let Some(c) = cur {
                if Some(c) == target {
                    return true;
                }
                cur = parent(c);
            }
            false
        };
        let kept: Vec<NodeId> = ids
            .into_iter()
            .filter(|&id| base.get_node(id).is_some() && !lineage.contains(&id) && !inside(id))
            .collect();
        drop(doc);
        let external: Vec<u32> = kept.iter().map(|&id| self.external_node_id(id)).collect();
        format!("{{\"ids\":{:?},\"overflow\":{}}}", external, overflow)
    }

    #[wasm_bindgen(js_name = "inkRect")]
    pub fn ink_rect(&self, node_id: u32) -> Option<Vec<f64>> {
        if self.layout_mode.get() == LayoutMode::Off {
            return None;
        }
        self.ensure_layout();
        let internal_id = self.resolve_node_id(node_id)?;
        let doc = self.doc.try_borrow().ok()?;
        panic::catch_unwind(panic::AssertUnwindSafe(|| {
            ink_rect_for_node(&doc, internal_id)
        }))
        .ok()
        .flatten()
        .map(|r| vec![r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0])
    }

    #[wasm_bindgen(js_name = "pinnedRects")]
    pub fn pinned_rects(&self) -> Option<Vec<f64>> {
        use ::style::properties::generated::longhands::background_attachment::single_value::computed_value::T as Attachment;
        use ::style::properties::generated::longhands::position::computed_value::T as Position;
        if self.layout_mode.get() == LayoutMode::Off {
            return None;
        }
        self.ensure_layout();
        let doc = self.doc.try_borrow().ok()?;
        panic::catch_unwind(panic::AssertUnwindSafe(|| {
            let mut out = Vec::new();
            for (id, node) in doc.tree().iter() {
                let Some(styles) = node.primary_styles() else {
                    continue;
                };
                if styles
                    .get_background()
                    .background_attachment
                    .0
                    .contains(&Attachment::Fixed)
                {
                    return None;
                }
                let pinned = matches!(
                    *styles.get_box().get_position(),
                    Position::Fixed | Position::Sticky
                );
                drop(styles);
                if let Some(r) = pinned.then(|| ink_bounds(&doc, id)).flatten() {
                    let reach = paint_outset(&doc, id)?;
                    let r = r.inflate(reach, reach);
                    out.extend([
                        self.external_node_id(id) as f64,
                        r.x0,
                        r.y0,
                        r.x1 - r.x0,
                        r.y1 - r.y0,
                    ]);
                }
            }
            Some(out)
        }))
        .ok()
        .flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn render_bvs_frame_emits_valid_bvs_v1_envelopes_and_cursor_regions() {
        let html = r#"<!doctype html>
        <html><head><style>
          body { margin: 0; background: #102030; color: #fff; font-family: sans-serif; }
          .card { width: 200px; height: 80px; border-radius: 8px;
                  background: linear-gradient(90deg, #ff0000, #0000ff);
                  box-shadow: 0 4px 12px rgba(0,0,0,0.4); }
          a { display: inline-block; width: 120px; height: 30px; }
        </style></head>
        <body>
          <div class="card">Hello Browsish DO!</div>
          <a href="https://example.com">Click me</a>
        </body></html>"#;

        let dom = DomHandle::new(html, "https://example.com/");
        dom.set_viewport(800, 600);
        let packet = dom.render_bvs_frame(0, 0, 1.0, 1, 0, 0, 0, 0, 0, &[], &[]);
        assert!(packet.len() > 40, "expected non-empty BVS frame packet");

        let dl_id = u64::from_le_bytes(packet[0..8].try_into().unwrap());
        let op_count = u32::from_le_bytes(packet[24..28].try_into().unwrap());
        let dl_len = u32::from_le_bytes(packet[28..32].try_into().unwrap()) as usize;
        assert_ne!(dl_id, 0);
        assert!(op_count >= 3, "expected multiple paint ops, got {op_count}");

        let dl_frame = &packet[32..32 + dl_len];
        assert_eq!(u16::from_le_bytes([dl_frame[0], dl_frame[1]]), 0x4256);
        assert_eq!(dl_frame[2], 1); // BVS v1
        assert_eq!(dl_frame[3], 0x04); // DefineDisplayList

        let sf_off = 32 + dl_len;
        let sf_len = u32::from_le_bytes(packet[sf_off..sf_off + 4].try_into().unwrap()) as usize;
        let sf_frame = &packet[sf_off + 4..sf_off + 4 + sf_len];
        assert_eq!(u16::from_le_bytes([sf_frame[0], sf_frame[1]]), 0x4256);
        assert_eq!(sf_frame[2], 1);
        assert_eq!(sf_frame[3], 0x06); // SceneFrame

        let cursors = dom.bvs_cursor_regions(0.0, 0.0);
        assert!(cursors.len() >= 20, "expected CursorRegions envelope");
        assert_eq!(u16::from_le_bytes([cursors[0], cursors[1]]), 0x4256);
        assert_eq!(cursors[3], 0x12); // CursorRegions
        let region_count = u16::from_le_bytes([cursors[18], cursors[19]]);
        assert!(region_count >= 1, "expected at least 1 pointer region for <a href>");
    }

    #[test]
    fn tall_document_reports_scrollable_height_viewport_cursors_and_a11y() {
        let html = r#"<!doctype html>
        <html><head><title>Tall Test</title><style>
          body { margin: 0; font-family: sans-serif; }
          .spacer { height: 2200px; }
          a.target { display: block; margin-top: 300px; width: 140px; height: 30px; }
        </style></head>
        <body>
          <h1>Top Heading</h1>
          <a class="target" href="https://example.com/next">Next Page</a>
          <input type="text" placeholder="Search" />
          <div class="spacer"></div>
        </body></html>"#;

        let dom = DomHandle::new(html, "https://example.com/");
        dom.set_viewport(800, 600);

        let pkt0 = dom.render_bvs_frame(0, 0, 1.0, 1, 0, 0, 0, 0, 0, &[], &[]);
        let content_h = f32::from_le_bytes(pkt0[12..16].try_into().unwrap());
        let sy0 = f32::from_le_bytes(pkt0[20..24].try_into().unwrap());
        assert!(content_h >= 2200.0, "expected content_h >= 2200, got {content_h}");
        assert_eq!(sy0, 0.0);

        let pkt_scrolled = dom.render_bvs_frame(0, 500, 1.0, 2, 0, 1, 0, 0, 0, &[], &[]);
        let sy1 = f32::from_le_bytes(pkt_scrolled[20..24].try_into().unwrap());
        assert_eq!(sy1, 500.0, "scroll_y must not be clamped to 0 on tall docs");

        let cur0 = dom.bvs_cursor_regions(0.0, 0.0);
        let cur300 = dom.bvs_cursor_regions(0.0, 300.0);
        let top0 = f32::from_le_bytes(cur0[24..28].try_into().unwrap());
        let top300 = f32::from_le_bytes(cur300[24..28].try_into().unwrap());
        assert!(
            ((top0 - 300.0) - top300).abs() < 1.0,
            "cursor regions must be in viewport space: top0={top0}, top300={top300}"
        );

        let ax = dom.bvs_accessibility_tree(1, 0, 0.0, 0.0);
        assert!(ax.len() > 30, "expected non-empty AccessibilityTree frame");
        assert_eq!(u16::from_le_bytes([ax[0], ax[1]]), 0x4256);
        assert_eq!(ax[3], 0x0a);
        let node_count = u32::from_le_bytes(ax[22..26].try_into().unwrap());
        assert!(node_count >= 4, "expected RootWebArea + heading + link + textbox, got {node_count}");
    }
}
