// Copyright (c) 2026 Browsish / Kitesurf contributors.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

//! Native BVS v1 `anyrender::PaintScene` implementation.
//!
//! Records `blitz-paint` draw calls directly into BVS v1 `PaintOp` bytes while
//! collecting content-addressed font and image descriptors (never rasterizing
//! pixels or extracting glyph outlines on the server).

use std::collections::HashMap;
use std::sync::Arc;

use anyrender::{
    AntiAliasing, BoxShadowKind, Glyph as AnyGlyph, MaskMode, NonUniformRoundedRect,
    NormalizedCoord, Paint, PaintRef, RenderContext,
};
use kurbo::{Affine, PathEl, Shape, Stroke, Vec2};
use peniko::{
    color::Rgba8, BlendMode, Blob, Color, Compose, Extend, Fill as PenikoFill, GradientKind, Mix,
    StyleRef,
};

use crate::paint::bvs_codec::{
    BvsBlendMode, BvsFontAxis, BvsImageEncoding, BvsMatrix2d, BvsPaint, BvsPathVerb, BvsRect,
    BvsShader, BvsTileMode, BvsWriter, IDENTITY_MATRIX, OP_CLIP_PATH, OP_CLIP_RECT, OP_CLIP_RRECT,
    OP_CONCAT_MATRIX, OP_DRAW_CIRCLE, OP_DRAW_GLYPHS, OP_DRAW_IMAGE_RECT, OP_DRAW_LINE,
    OP_DRAW_OVAL, OP_DRAW_PATH, OP_DRAW_RECT, OP_DRAW_RRECT, OP_RESTORE, OP_SAVE, OP_SAVE_LAYER,
};

/// Reserve bit 63 for engine-stored resource keys; peniko Blob IDs count up from 0.
pub(crate) const ENGINE_KEY_MARKER: u64 = 1u64 << 63;

#[derive(Clone)]
pub(crate) struct BvsRecordedFont {
    pub font_id: u64,
    pub blob_hash: u64,
    pub font_data_key: u64,
    pub ttc_index: u32,
    pub axes: Vec<BvsFontAxis>,
    pub blob: Blob<u8>,
}

#[derive(Clone)]
pub(crate) struct BvsRecordedImage {
    pub image_id: u64,
    pub width: u32,
    pub height: u32,
    pub encoding: BvsImageEncoding,
    pub engine_key: Option<u64>,
    pub bytes: Blob<u8>,
}

pub struct BvsScene {
    ops: BvsWriter,
    op_count: u32,
    /// Number of `Restore` ops required for each open `push_*layer` call.
    layer_restore_counts: Vec<u8>,
    /// Tracks whether each open layer is a mask-definition layer (skipped during paint).
    layer_is_mask: Vec<bool>,
    mask_depth: u32,
    fonts: HashMap<u64, BvsRecordedFont>,
    images: HashMap<u64, BvsRecordedImage>,
    glyph_scratch: Vec<AnyGlyph>,
    viewport_w: u32,
    render_h: u32,
}

impl BvsScene {
    pub fn new(viewport_w: u32, render_h: u32) -> Self {
        Self {
            ops: BvsWriter::new(32 * 1024),
            op_count: 0,
            layer_restore_counts: Vec::with_capacity(16),
            layer_is_mask: Vec::with_capacity(16),
            mask_depth: 0,
            fonts: HashMap::new(),
            images: HashMap::new(),
            glyph_scratch: Vec::new(),
            viewport_w,
            render_h,
        }
    }

    pub fn ops_bytes(&self) -> &[u8] {
        &self.ops.buf
    }

    pub fn op_count(&self) -> u32 {
        self.op_count
    }

    pub fn content_hash(&self) -> u64 {
        fx_hash_u64(&self.ops.buf)
    }

    pub(crate) fn drain_fonts(&mut self) -> Vec<BvsRecordedFont> {
        self.fonts.drain().map(|(_, v)| v).collect()
    }

    pub(crate) fn drain_images(&mut self) -> Vec<BvsRecordedImage> {
        self.images.drain().map(|(_, v)| v).collect()
    }

    fn cull_rect(&self) -> Option<kurbo::Rect> {
        (self.viewport_w > 0 && self.render_h > 0)
            .then(|| kurbo::Rect::new(0.0, 0.0, self.viewport_w.into(), self.render_h.into()))
    }

    #[inline]
    fn emit_save(&mut self) {
        self.ops.u8(OP_SAVE);
        self.op_count += 1;
    }

    #[inline]
    fn emit_restore(&mut self) {
        self.ops.u8(OP_RESTORE);
        self.op_count += 1;
    }

    #[inline]
    fn emit_concat_if_needed(&mut self, a: Affine) {
        let m = affine_to_bvs(a);
        if !is_identity(m) {
            self.ops.u8(OP_CONCAT_MATRIX);
            self.ops.matrix(m);
            self.op_count += 1;
        }
    }

    /// Emit a clip shape transformed into world space WITHOUT mutating the canvas CTM.
    /// In `anyrender::PaintScene`, `push_layer`/`push_clip_layer` transforms position the clip
    /// geometry only — every child draw carries its own world transform.
    fn emit_clip_shape_transformed(
        &mut self,
        shape: &impl Shape,
        transform: Affine,
        even_odd: bool,
        difference: bool,
    ) -> Option<BvsRect> {
        let c = transform.as_coeffs();
        // Fast-path for pure translation / positive axis-aligned scaling (the 99% case:
        // overflow:hidden boxes, border-radius clips, scroll containers).
        let axis_aligned = c[1].abs() < 1e-6 && c[2].abs() < 1e-6 && c[0] > 0.0 && c[3] > 0.0;
        if axis_aligned {
            if let Some(r) = shape.as_rect() {
                if r.width() <= 0.0 || r.height() <= 0.0 {
                    return None;
                }
                let wr = BvsRect::new(
                    (r.x0 * c[0] + c[4]) as f32,
                    (r.y0 * c[3] + c[5]) as f32,
                    (r.x1 * c[0] + c[4]) as f32,
                    (r.y1 * c[3] + c[5]) as f32,
                );
                self.ops.u8(OP_CLIP_RECT);
                self.ops.rect(wr);
                self.ops.u8(1u8 | (u8::from(difference) << 1));
                self.op_count += 1;
                return Some(wr);
            }
            if let Some(rr) = shape.as_rounded_rect() {
                let r = rr.rect();
                if r.width() <= 0.0 || r.height() <= 0.0 {
                    return None;
                }
                if let Some((rx, ry)) = uniform_radii(rr.radii()) {
                    let wr = BvsRect::new(
                        (r.x0 * c[0] + c[4]) as f32,
                        (r.y0 * c[3] + c[5]) as f32,
                        (r.x1 * c[0] + c[4]) as f32,
                        (r.y1 * c[3] + c[5]) as f32,
                    );
                    self.ops.u8(OP_CLIP_RRECT);
                    self.ops.rect(wr);
                    self.ops.f32(rx * c[0] as f32);
                    self.ops.f32(ry * c[3] as f32);
                    self.ops.u8(1u8 | (u8::from(difference) << 1));
                    self.op_count += 1;
                    return Some(wr);
                }
            }
        }
        let (verbs, points, bounds) = shape_to_bvs_path_transformed(shape, transform);
        if verbs.is_empty() {
            return None;
        }
        self.ops.u8(OP_CLIP_PATH);
        self.ops.u32(verbs.len() as u32);
        for v in verbs {
            self.ops.u8(v as u8);
        }
        self.ops.u32(points.len() as u32);
        for pt in points {
            self.ops.f32(pt);
        }
        self.ops.u8(
            1u8 | (u8::from(difference) << 1) | (u8::from(even_odd) << 2),
        );
        self.op_count += 1;
        bounds
    }

    fn emit_draw_shape(&mut self, shape: &impl Shape, even_odd: bool, paint: &BvsPaint<'_>) {
        if let Some(r) = shape.as_rect() {
            self.ops.u8(OP_DRAW_RECT);
            self.ops.rect(kurbo_rect_to_bvs(r));
            self.ops.paint(paint);
            self.op_count += 1;
            return;
        }
        if let Some(rr) = shape.as_rounded_rect() {
            if let Some((rx, ry)) = uniform_radii(rr.radii()) {
                self.ops.u8(OP_DRAW_RRECT);
                self.ops.rect(kurbo_rect_to_bvs(rr.rect()));
                self.ops.f32(rx);
                self.ops.f32(ry);
                self.ops.paint(paint);
                self.op_count += 1;
                return;
            }
        }
        if let Some(c) = shape.as_circle() {
            self.ops.u8(OP_DRAW_CIRCLE);
            self.ops.f32(c.center.x as f32);
            self.ops.f32(c.center.y as f32);
            self.ops.f32(c.radius as f32);
            self.ops.paint(paint);
            self.op_count += 1;
            return;
        }
        if let Some(l) = shape.as_line() {
            if paint.stroke {
                self.ops.u8(OP_DRAW_LINE);
                self.ops.f32(l.p0.x as f32);
                self.ops.f32(l.p0.y as f32);
                self.ops.f32(l.p1.x as f32);
                self.ops.f32(l.p1.y as f32);
                self.ops.paint(paint);
                self.op_count += 1;
                return;
            }
        }
        let (verbs, points) = shape_to_bvs_path(shape);
        if verbs.is_empty() {
            return;
        }
        self.ops.u8(OP_DRAW_PATH);
        self.ops.u32(verbs.len() as u32);
        for v in verbs {
            self.ops.u8(v as u8);
        }
        self.ops.u32(points.len() as u32);
        for pt in points {
            self.ops.f32(pt);
        }
        self.ops.u8(u8::from(even_odd));
        self.ops.paint(paint);
        self.op_count += 1;
    }

    fn record_font(&mut self, font: &peniko::FontData, coords: &[NormalizedCoord]) -> u64 {
        let blob_hash = blob_content_hash(font.data.data());
        let mut coord_bytes = Vec::with_capacity(coords.len() * 2);
        for c in coords {
            coord_bytes.extend_from_slice(&c.to_le_bytes());
        }
        let fdata_key = font_data_key(blob_hash, font.index);
        let font_id = if coord_bytes.is_empty() {
            fdata_key
        } else {
            mix_coord_hash(fdata_key, &coord_bytes)
        };
        if !self.fonts.contains_key(&font_id) {
            let axes = extract_font_axes(font.data.data(), font.index, coords);
            self.fonts.insert(
                font_id,
                BvsRecordedFont {
                    font_id,
                    blob_hash,
                    font_data_key: fdata_key,
                    ttc_index: font.index,
                    axes,
                    blob: font.data.clone(),
                },
            );
        }
        font_id
    }

    fn record_image(&mut self, brush: &peniko::ImageBrushRef<'_>) -> Option<(u64, u32, u32)> {
        let img = brush.image;
        if img.width == 0 || img.height == 0 {
            return None;
        }
        let data = img.data.data();
        let rgba_len = (img.width as usize)
            .checked_mul(img.height as usize)
            .and_then(|px| px.checked_mul(4));
        let encoded_payload = rgba_len != Some(data.len());
        let engine_key = if encoded_payload && img.data.id() & ENGINE_KEY_MARKER != 0 {
            Some(img.data.id())
        } else {
            None
        };
        let image_id = match engine_key {
            Some(key) => key,
            None => {
                let h = if encoded_payload {
                    blob_content_hash(data)
                } else {
                    image_hash_u64(data)
                };
                mix64(h ^ ((img.width as u64) << 32), img.height)
            }
        };
        if !self.images.contains_key(&image_id) {
            let encoding = if encoded_payload {
                BvsImageEncoding::sniff(data)
            } else {
                BvsImageEncoding::Rgba8888
            };
            self.images.insert(
                image_id,
                BvsRecordedImage {
                    image_id,
                    width: img.width,
                    height: img.height,
                    encoding,
                    engine_key,
                    bytes: img.data.clone(),
                },
            );
        }
        Some((image_id, img.width, img.height))
    }

    fn paint_with_brush(
        &mut self,
        paint_ref: &PaintRef<'_>,
        brush_transform: Option<Affine>,
        stroke: bool,
        stroke_width: f32,
        antialias: bool,
        dash: Option<(f32, &[f32])>,
        alpha_mul: f32,
        draw: impl FnOnce(&mut Self, &BvsPaint<'_>),
    ) {
        let mat = brush_transform.map(affine_to_bvs).unwrap_or(IDENTITY_MATRIX);
        match paint_ref {
            Paint::Solid(c) => {
                let color = rgba8_to_argb_alpha(c.to_rgba8(), alpha_mul);
                let p = BvsPaint {
                    color,
                    stroke,
                    stroke_width,
                    antialias,
                    blend_mode: BvsBlendMode::SrcOver,
                    shader: None,
                    blur_sigma: None,
                    dash,
                };
                draw(self, &p);
            }
            Paint::Gradient(g) => {
                let tile_mode = extend_to_tile_mode(g.extend);
                let mut colors = Vec::with_capacity(g.stops.0.len());
                let mut positions = Vec::with_capacity(g.stops.0.len());
                for stop in &g.stops.0 {
                    let srgb = stop.color.to_alpha_color::<peniko::color::Srgb>();
                    colors.push(rgba8_to_argb_alpha(srgb.to_rgba8(), alpha_mul));
                    positions.push(stop.offset);
                }
                if colors.is_empty() {
                    return;
                }
                if colors.len() == 1 {
                    let p = BvsPaint {
                        color: colors[0],
                        stroke,
                        stroke_width,
                        antialias,
                        blend_mode: BvsBlendMode::SrcOver,
                        shader: None,
                        blur_sigma: None,
                        dash,
                    };
                    draw(self, &p);
                    return;
                }
                let shader = match &g.kind {
                    GradientKind::Linear(pos) => BvsShader::Linear {
                        x0: pos.start.x as f32,
                        y0: pos.start.y as f32,
                        x1: pos.end.x as f32,
                        y1: pos.end.y as f32,
                        tile_mode,
                        matrix: mat,
                        colors: &colors,
                        positions: &positions,
                    },
                    GradientKind::Radial(pos) => {
                        if (pos.start_center.x - pos.end_center.x).abs() < 1e-4
                            && (pos.start_center.y - pos.end_center.y).abs() < 1e-4
                            && pos.start_radius.abs() < 1e-4
                        {
                            BvsShader::Radial {
                                cx: pos.end_center.x as f32,
                                cy: pos.end_center.y as f32,
                                radius: pos.end_radius.max(1e-4),
                                tile_mode,
                                matrix: mat,
                                colors: &colors,
                                positions: &positions,
                            }
                        } else {
                            BvsShader::Conical {
                                start_x: pos.start_center.x as f32,
                                start_y: pos.start_center.y as f32,
                                start_r: pos.start_radius.max(0.0),
                                end_x: pos.end_center.x as f32,
                                end_y: pos.end_center.y as f32,
                                end_r: pos.end_radius.max(1e-4),
                                tile_mode,
                                matrix: mat,
                                colors: &colors,
                                positions: &positions,
                            }
                        }
                    }
                    GradientKind::Sweep(pos) => BvsShader::Sweep {
                        cx: pos.center.x as f32,
                        cy: pos.center.y as f32,
                        start_angle: pos.start_angle.to_degrees(),
                        end_angle: pos.end_angle.to_degrees(),
                        tile_mode,
                        matrix: mat,
                        colors: &colors,
                        positions: &positions,
                    },
                };
                let p = BvsPaint {
                    color: 0xffff_ffff,
                    stroke,
                    stroke_width,
                    antialias,
                    blend_mode: BvsBlendMode::SrcOver,
                    shader: Some(shader),
                    blur_sigma: None,
                    dash,
                };
                draw(self, &p);
            }
            Paint::Image(img_ref) => {
                let Some((image_id, _w, _h)) = self.record_image(img_ref) else {
                    return;
                };
                let tmx = extend_to_tile_mode(img_ref.sampler.x_extend);
                let tmy = extend_to_tile_mode(img_ref.sampler.y_extend);
                let a = (img_ref.sampler.alpha * alpha_mul).clamp(0.0, 1.0);
                let color = ((a * 255.0).round() as u32) << 24 | 0x00ff_ffff;
                let p = BvsPaint {
                    color,
                    stroke,
                    stroke_width,
                    antialias,
                    blend_mode: BvsBlendMode::SrcOver,
                    shader: Some(BvsShader::Image {
                        image_id,
                        tmx,
                        tmy,
                        matrix: mat,
                    }),
                    blur_sigma: None,
                    dash,
                };
                draw(self, &p);
            }
            _ => {}
        }
    }
}

impl RenderContext for BvsScene {}

impl anyrender::PaintScene for BvsScene {
    fn reset(&mut self) {
        self.ops.buf.clear();
        self.op_count = 0;
        self.layer_restore_counts.clear();
        self.layer_is_mask.clear();
        self.mask_depth = 0;
    }

    fn push_layer(
        &mut self,
        fill: PenikoFill,
        blend: impl Into<BlendMode>,
        alpha: f32,
        transform: Affine,
        clip: &impl Shape,
        filter: Option<Arc<anyrender::Filter>>,
        _backdrop_filter: Option<Arc<anyrender::Filter>>,
    ) {
        if self.mask_depth > 0 {
            self.layer_restore_counts.push(0);
            self.layer_is_mask.push(false);
            return;
        }
        let bm = blend_mode_to_bvs(blend.into());
        let alpha_u8 = (alpha.clamp(0.0, 1.0) * 255.0).round() as u8;
        let blur_sigma = filter.as_deref().and_then(extract_gaussian_blur).unwrap_or(0.0);

        self.emit_save();
        let clip_bounds =
            self.emit_clip_shape_transformed(clip, transform, matches!(fill, PenikoFill::EvenOdd), false);

        let needs_layer = alpha_u8 < 255 || bm != BvsBlendMode::SrcOver || blur_sigma > 0.0;
        if needs_layer {
            self.ops.u8(OP_SAVE_LAYER);
            self.ops.opt_rect(clip_bounds);
            self.ops.u8(alpha_u8);
            self.ops.u8(bm as u8);
            self.ops.f32(blur_sigma);
            self.op_count += 1;
            self.layer_restore_counts.push(2);
        } else {
            self.layer_restore_counts.push(1);
        }
        self.layer_is_mask.push(false);
    }

    fn push_clip_layer(&mut self, fill: PenikoFill, transform: Affine, clip: &impl Shape) {
        if self.mask_depth > 0 {
            self.layer_restore_counts.push(0);
            self.layer_is_mask.push(false);
            return;
        }
        self.emit_save();
        self.emit_clip_shape_transformed(clip, transform, matches!(fill, PenikoFill::EvenOdd), false);
        self.layer_restore_counts.push(1);
        self.layer_is_mask.push(false);
    }

    fn push_mask_layer(
        &mut self,
        _fill: PenikoFill,
        _mode: MaskMode,
        _transform: Affine,
        _clip: &impl Shape,
    ) {
        // Mask-definition geometry is skipped so it never paints solid black over page content.
        self.layer_restore_counts.push(0);
        self.layer_is_mask.push(true);
        self.mask_depth += 1;
    }

    fn pop_layer(&mut self) {
        if self.layer_is_mask.pop() == Some(true) {
            self.mask_depth = self.mask_depth.saturating_sub(1);
        }
        let count = self.layer_restore_counts.pop().unwrap_or(0);
        for _ in 0..count {
            self.emit_restore();
        }
    }

    fn stroke<'p>(
        &mut self,
        style: &Stroke,
        transform: Affine,
        brush: impl Into<PaintRef<'p>>,
        brush_transform: Option<Affine>,
        shape: &impl Shape,
        anti_aliasing: AntiAliasing,
    ) {
        if self.mask_depth > 0 {
            return;
        }
        let paint_ref: PaintRef<'p> = brush.into();
        if let Paint::Pattern(pattern) = paint_ref {
            let cull_rect = self.cull_rect();
            anyrender::stroke_pattern_tiles(
                self,
                pattern,
                style,
                transform,
                brush_transform,
                shape,
                cull_rect,
            );
            return;
        }
        let dashes: Vec<f32> = style
            .dash_pattern
            .iter()
            .take(255)
            .map(|d| *d as f32)
            .collect();
        let dash = if dashes.len() >= 2 {
            Some((style.dash_offset as f32, dashes.as_slice()))
        } else {
            None
        };
        let has_xform = !is_identity(affine_to_bvs(transform));
        if has_xform {
            self.emit_save();
            self.emit_concat_if_needed(transform);
        }
        self.paint_with_brush(
            &paint_ref,
            brush_transform,
            true,
            style.width as f32,
            anti_aliasing.is_enabled(),
            dash,
            1.0,
            |scene, paint| scene.emit_draw_shape(shape, false, paint),
        );
        if has_xform {
            self.emit_restore();
        }
    }

    fn fill<'p>(
        &mut self,
        style: PenikoFill,
        transform: Affine,
        brush: impl Into<PaintRef<'p>>,
        brush_transform: Option<Affine>,
        shape: &impl Shape,
        anti_aliasing: AntiAliasing,
    ) {
        if self.mask_depth > 0 {
            return;
        }
        let paint_ref: PaintRef<'p> = brush.into();
        if let Paint::Pattern(pattern) = paint_ref {
            let cull_rect = self.cull_rect();
            anyrender::fill_pattern_tiles(
                self,
                pattern,
                style,
                transform,
                brush_transform,
                shape,
                cull_rect,
            );
            return;
        }

        // Fast-path: axis-aligned rect filled with a non-repeating image -> DrawImageRect.
        if let Paint::Image(img_ref) = &paint_ref {
            if img_ref.sampler.x_extend == Extend::Pad
                && img_ref.sampler.y_extend == Extend::Pad
            {
                if let Some(rect) = shape.as_rect() {
                    if let Some((image_id, img_w, img_h)) = self.record_image(img_ref) {
                        let bt = brush_transform.unwrap_or(Affine::IDENTITY);
                        let c = bt.as_coeffs();
                        // Axis-aligned scale + translate: [sx, 0, 0, sy, tx, ty]
                        if c[1].abs() < 1e-5
                            && c[2].abs() < 1e-5
                            && c[0] > 1e-5
                            && c[3] > 1e-5
                        {
                            let sx = c[0];
                            let sy = c[3];
                            let tx = c[4];
                            let ty = c[5];
                            let src = BvsRect::new(
                                ((rect.x0 - tx) / sx) as f32,
                                ((rect.y0 - ty) / sy) as f32,
                                ((rect.x1 - tx) / sx) as f32,
                                ((rect.y1 - ty) / sy) as f32,
                            );
                            let in_bounds = src.left >= -0.5
                                && src.top >= -0.5
                                && src.right <= img_w as f32 + 0.5
                                && src.bottom <= img_h as f32 + 0.5;
                            if in_bounds {
                                let has_xform = !is_identity(affine_to_bvs(transform));
                                if has_xform {
                                    self.emit_save();
                                    self.emit_concat_if_needed(transform);
                                }
                                let alpha = (img_ref.sampler.alpha.clamp(0.0, 1.0) * 255.0).round() as u8;
                                self.ops.u8(OP_DRAW_IMAGE_RECT);
                                self.ops.u64(image_id);
                                self.ops.rect(BvsRect::new(
                                    src.left.clamp(0.0, img_w as f32),
                                    src.top.clamp(0.0, img_h as f32),
                                    src.right.clamp(0.0, img_w as f32),
                                    src.bottom.clamp(0.0, img_h as f32),
                                ));
                                self.ops.rect(kurbo_rect_to_bvs(rect));
                                self.ops.u8(1); // linear sampling
                                self.ops.u8(alpha);
                                self.op_count += 1;
                                if has_xform {
                                    self.emit_restore();
                                }
                                return;
                            }
                        }
                    }
                }
            }
        }

        let has_xform = !is_identity(affine_to_bvs(transform));
        if has_xform {
            self.emit_save();
            self.emit_concat_if_needed(transform);
        }
        let even_odd = matches!(style, PenikoFill::EvenOdd);
        self.paint_with_brush(
            &paint_ref,
            brush_transform,
            false,
            0.0,
            anti_aliasing.is_enabled(),
            None,
            1.0,
            |scene, paint| scene.emit_draw_shape(shape, even_odd, paint),
        );
        if has_xform {
            self.emit_restore();
        }
    }

    fn draw_glyphs<'p, 's: 'p>(
        &'s mut self,
        font: &'p peniko::FontData,
        font_size: f32,
        hint: bool,
        normalized_coords: &'p [NormalizedCoord],
        embolden: kurbo::Vec2,
        style: impl Into<StyleRef<'p>>,
        brush: impl Into<PaintRef<'p>>,
        brush_alpha: f32,
        transform: Affine,
        glyph_transform: Option<Affine>,
        glyphs: impl Iterator<Item = AnyGlyph> + Clone,
        _anti_aliasing: AntiAliasing,
    ) {
        if self.mask_depth > 0 {
            return;
        }
        let paint_ref: PaintRef<'p> = brush.into();
        if let Paint::Pattern(pattern) = paint_ref {
            let cull_rect = self.cull_rect();
            anyrender::draw_glyphs_pattern_tiles(
                self,
                pattern,
                font,
                font_size,
                hint,
                normalized_coords,
                embolden,
                style,
                brush_alpha,
                transform,
                glyph_transform,
                glyphs,
                cull_rect,
            );
            return;
        }
        let font_id = self.record_font(font, normalized_coords);
        let mut collected = std::mem::take(&mut self.glyph_scratch);
        collected.clear();
        collected.extend(glyphs);
        if collected.is_empty() {
            self.glyph_scratch = collected;
            return;
        }

        let combined = if let Some(gt) = glyph_transform {
            let c = gt.as_coeffs();
            let uniform_y = collected
                .first()
                .map(|g| g.y)
                .filter(|y| collected.iter().all(|g| (g.y - *y).abs() < 1e-6));
            match (is_pure_skew(gt), uniform_y) {
                (true, Some(y)) => transform * Affine::translate((-(c[2] * y as f64), 0.0)) * gt,
                _ => transform * gt,
            }
        } else {
            transform
        };

        let has_xform = !is_identity(affine_to_bvs(combined));
        if has_xform {
            self.emit_save();
            self.emit_concat_if_needed(combined);
        }

        let (is_stroke, stroke_width) = match style.into() {
            StyleRef::Fill(_) => (false, 0.0),
            StyleRef::Stroke(s) => (true, s.width as f32),
        };

        // Chunk runs > u16::MAX (practically never happens, safe guard).
        for chunk in collected.chunks(u16::MAX as usize) {
            self.paint_with_brush(
                &paint_ref,
                None,
                is_stroke,
                stroke_width,
                true,
                None,
                brush_alpha.clamp(0.0, 1.0),
                |scene, paint| {
                    scene.ops.u8(OP_DRAW_GLYPHS);
                    scene.ops.u64(font_id);
                    scene.ops.f32(font_size);
                    scene.ops.f32(0.0); // origin_x
                    scene.ops.f32(0.0); // origin_y
                    scene.ops.paint(paint);
                    scene.ops.u16(chunk.len() as u16);
                    for g in chunk {
                        scene.ops.u16(g.id as u16);
                    }
                    for g in chunk {
                        scene.ops.f32(g.x);
                        scene.ops.f32(g.y);
                    }
                    scene.op_count += 1;
                },
            );
        }

        if has_xform {
            self.emit_restore();
        }
        self.glyph_scratch = collected;
    }

    fn draw_box_shadow(
        &mut self,
        transform: Affine,
        box_shape: &NonUniformRoundedRect,
        offset: Vec2,
        spread: f64,
        std_dev: f64,
        color: Color,
        kind: BoxShadowKind,
    ) {
        if self.mask_depth > 0 {
            return;
        }
        let argb = rgba8_to_argb_alpha(color.to_rgba8(), 1.0);
        if (argb >> 24) == 0 {
            return;
        }
        self.emit_save();
        self.emit_concat_if_needed(transform);

        let r = box_shape.rect;
        let rx = box_shape.radii.top_left.x as f32;
        let ry = box_shape.radii.top_left.y as f32;
        let blur_sigma = (std_dev > 0.0).then_some(std_dev as f32);

        match kind {
            BoxShadowKind::Outset | BoxShadowKind::OutsetUnclipped => {
                if matches!(kind, BoxShadowKind::Outset) {
                    if rx > 0.0 || ry > 0.0 {
                        self.ops.u8(OP_CLIP_RRECT);
                        self.ops.rect(kurbo_rect_to_bvs(r));
                        self.ops.f32(rx);
                        self.ops.f32(ry);
                        self.ops.u8(1u8 | (1u8 << 1)); // antialias + difference
                    } else {
                        self.ops.u8(OP_CLIP_RECT);
                        self.ops.rect(kurbo_rect_to_bvs(r));
                        self.ops.u8(1u8 | (1u8 << 1)); // antialias + difference
                    }
                    self.op_count += 1;
                }
                let sr = BvsRect::new(
                    (r.x0 + offset.x - spread) as f32,
                    (r.y0 + offset.y - spread) as f32,
                    (r.x1 + offset.x + spread) as f32,
                    (r.y1 + offset.y + spread) as f32,
                );
                let srx = (rx + spread as f32).max(0.0);
                let sry = (ry + spread as f32).max(0.0);
                let paint = BvsPaint {
                    color: argb,
                    stroke: false,
                    stroke_width: 0.0,
                    antialias: true,
                    blend_mode: BvsBlendMode::SrcOver,
                    shader: None,
                    blur_sigma,
                    dash: None,
                };
                if srx > 0.0 || sry > 0.0 {
                    self.ops.u8(OP_DRAW_RRECT);
                    self.ops.rect(sr);
                    self.ops.f32(srx);
                    self.ops.f32(sry);
                    self.ops.paint(&paint);
                } else {
                    self.ops.u8(OP_DRAW_RECT);
                    self.ops.rect(sr);
                    self.ops.paint(&paint);
                }
                self.op_count += 1;
            }
            BoxShadowKind::Inset => {
                // Clip inside the element box, then draw an inverse rounded ring blurred inward.
                if rx > 0.0 || ry > 0.0 {
                    self.ops.u8(OP_CLIP_RRECT);
                    self.ops.rect(kurbo_rect_to_bvs(r));
                    self.ops.f32(rx);
                    self.ops.f32(ry);
                    self.ops.u8(1u8);
                } else {
                    self.ops.u8(OP_CLIP_RECT);
                    self.ops.rect(kurbo_rect_to_bvs(r));
                    self.ops.u8(1u8);
                }
                self.op_count += 1;
                let pad = (std_dev * 3.0 + offset.x.abs().max(offset.y.abs()) + spread.abs() + 4.0)
                    as f32;
                let outer = BvsRect::new(
                    r.x0 as f32 - pad,
                    r.y0 as f32 - pad,
                    r.x1 as f32 + pad,
                    r.y1 as f32 + pad,
                );
                let inner = BvsRect::new(
                    (r.x0 + offset.x + spread) as f32,
                    (r.y0 + offset.y + spread) as f32,
                    (r.x1 + offset.x - spread) as f32,
                    (r.y1 + offset.y - spread) as f32,
                );
                let irx = (rx - spread as f32).max(0.0);
                let iry = (ry - spread as f32).max(0.0);
                let paint = BvsPaint {
                    color: argb,
                    stroke: false,
                    stroke_width: 0.0,
                    antialias: true,
                    blend_mode: BvsBlendMode::SrcOver,
                    shader: None,
                    blur_sigma,
                    dash: None,
                };
                self.ops.u8(crate::paint::bvs_codec::OP_DRAW_DRRECT);
                self.ops.rect(outer);
                self.ops.f32(0.0);
                self.ops.f32(0.0);
                self.ops.rect(inner);
                self.ops.f32(irx);
                self.ops.f32(iry);
                self.ops.paint(&paint);
                self.op_count += 1;
            }
        }

        self.emit_restore();
    }
}

fn affine_to_bvs(a: Affine) -> BvsMatrix2d {
    let c = a.as_coeffs();
    // kurbo Affine: [a, b, c, d, e, f] where x' = a*x + c*y + e, y' = b*x + d*y + f
    // BVS Matrix2d: [scale_x, skew_x, trans_x, skew_y, scale_y, trans_y]
    [
        c[0] as f32,
        c[2] as f32,
        c[4] as f32,
        c[1] as f32,
        c[3] as f32,
        c[5] as f32,
    ]
}

fn is_identity(m: BvsMatrix2d) -> bool {
    (m[0] - 1.0).abs() < 1e-6
        && m[1].abs() < 1e-6
        && m[2].abs() < 1e-6
        && m[3].abs() < 1e-6
        && (m[4] - 1.0).abs() < 1e-6
        && m[5].abs() < 1e-6
}

fn kurbo_rect_to_bvs(r: kurbo::Rect) -> BvsRect {
    BvsRect::new(r.x0 as f32, r.y0 as f32, r.x1 as f32, r.y1 as f32)
}

fn uniform_radii(r: kurbo::RoundedRectRadii) -> Option<(f32, f32)> {
    let tl = r.top_left as f32;
    let tr = r.top_right as f32;
    let br = r.bottom_right as f32;
    let bl = r.bottom_left as f32;
    if (tl - tr).abs() < 0.01 && (tl - br).abs() < 0.01 && (tl - bl).abs() < 0.01 {
        Some((tl, tl))
    } else {
        None
    }
}

fn shape_to_bvs_path(shape: &impl Shape) -> (Vec<BvsPathVerb>, Vec<f32>) {
    let mut verbs = Vec::new();
    let mut points = Vec::new();
    for el in shape.path_elements(0.25) {
        match el {
            PathEl::MoveTo(p) => {
                verbs.push(BvsPathVerb::Move);
                points.push(p.x as f32);
                points.push(p.y as f32);
            }
            PathEl::LineTo(p) => {
                verbs.push(BvsPathVerb::Line);
                points.push(p.x as f32);
                points.push(p.y as f32);
            }
            PathEl::QuadTo(c, p) => {
                verbs.push(BvsPathVerb::Quad);
                points.push(c.x as f32);
                points.push(c.y as f32);
                points.push(p.x as f32);
                points.push(p.y as f32);
            }
            PathEl::CurveTo(c1, c2, p) => {
                verbs.push(BvsPathVerb::Cubic);
                points.push(c1.x as f32);
                points.push(c1.y as f32);
                points.push(c2.x as f32);
                points.push(c2.y as f32);
                points.push(p.x as f32);
                points.push(p.y as f32);
            }
            PathEl::ClosePath => {
                verbs.push(BvsPathVerb::Close);
            }
        }
    }
    (verbs, points)
}

fn shape_to_bvs_path_transformed(
    shape: &impl Shape,
    transform: Affine,
) -> (Vec<BvsPathVerb>, Vec<f32>, Option<BvsRect>) {
    let mut verbs = Vec::new();
    let mut points = Vec::new();
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    let mut push_pt = |p: kurbo::Point, pts: &mut Vec<f32>| {
        let tp = transform * p;
        let x = tp.x as f32;
        let y = tp.y as f32;
        if x < min_x { min_x = x; }
        if y < min_y { min_y = y; }
        if x > max_x { max_x = x; }
        if y > max_y { max_y = y; }
        pts.push(x);
        pts.push(y);
    };
    for el in shape.path_elements(0.25) {
        match el {
            PathEl::MoveTo(p) => {
                verbs.push(BvsPathVerb::Move);
                push_pt(p, &mut points);
            }
            PathEl::LineTo(p) => {
                verbs.push(BvsPathVerb::Line);
                push_pt(p, &mut points);
            }
            PathEl::QuadTo(c, p) => {
                verbs.push(BvsPathVerb::Quad);
                push_pt(c, &mut points);
                push_pt(p, &mut points);
            }
            PathEl::CurveTo(c1, c2, p) => {
                verbs.push(BvsPathVerb::Cubic);
                push_pt(c1, &mut points);
                push_pt(c2, &mut points);
                push_pt(p, &mut points);
            }
            PathEl::ClosePath => {
                verbs.push(BvsPathVerb::Close);
            }
        }
    }
    let bounds = (min_x.is_finite() && max_x > min_x && max_y > min_y)
        .then(|| BvsRect::new(min_x, min_y, max_x, max_y));
    (verbs, points, bounds)
}

fn rgba8_to_argb_alpha(c: Rgba8, alpha_mul: f32) -> u32 {
    let a = ((c.a as f32) * alpha_mul.clamp(0.0, 1.0)).round() as u32;
    (a << 24) | ((c.r as u32) << 16) | ((c.g as u32) << 8) | (c.b as u32)
}

fn extend_to_tile_mode(e: Extend) -> BvsTileMode {
    match e {
        Extend::Pad => BvsTileMode::Clamp,
        Extend::Repeat => BvsTileMode::Repeat,
        Extend::Reflect => BvsTileMode::Mirror,
    }
}

fn blend_mode_to_bvs(bm: BlendMode) -> BvsBlendMode {
    if bm.mix != Mix::Normal {
        return match bm.mix {
            Mix::Normal => BvsBlendMode::SrcOver,
            Mix::Multiply => BvsBlendMode::Multiply,
            Mix::Screen => BvsBlendMode::Screen,
            Mix::Overlay => BvsBlendMode::Overlay,
            Mix::Darken => BvsBlendMode::Darken,
            Mix::Lighten => BvsBlendMode::Lighten,
            Mix::ColorDodge => BvsBlendMode::ColorDodge,
            Mix::ColorBurn => BvsBlendMode::ColorBurn,
            Mix::HardLight => BvsBlendMode::HardLight,
            Mix::SoftLight => BvsBlendMode::SoftLight,
            Mix::Difference => BvsBlendMode::Difference,
            Mix::Exclusion => BvsBlendMode::Exclusion,
            Mix::Hue => BvsBlendMode::Hue,
            Mix::Saturation => BvsBlendMode::Saturation,
            Mix::Color => BvsBlendMode::Color,
            Mix::Luminosity => BvsBlendMode::Luminosity,
        };
    }
    match bm.compose {
        Compose::Clear => BvsBlendMode::Clear,
        Compose::Copy => BvsBlendMode::Src,
        Compose::Dest => BvsBlendMode::Dst,
        Compose::SrcOver => BvsBlendMode::SrcOver,
        Compose::DestOver => BvsBlendMode::SrcOver,
        Compose::SrcIn => BvsBlendMode::SrcIn,
        Compose::DestIn => BvsBlendMode::DstIn,
        Compose::SrcOut => BvsBlendMode::SrcOut,
        Compose::DestOut => BvsBlendMode::DstOut,
        Compose::SrcAtop => BvsBlendMode::SrcATop,
        Compose::DestAtop => BvsBlendMode::DstATop,
        Compose::Xor => BvsBlendMode::Xor,
        Compose::Plus | Compose::PlusLighter => BvsBlendMode::Plus,
    }
}

fn extract_gaussian_blur(filter: &anyrender::Filter) -> Option<f32> {
    use anyrender::filters::FilterEffect;
    for node in filter.nodes() {
        if let FilterEffect::GaussianBlur(b) = &node.effect {
            if b.std_deviation_x > 0.0 {
                return Some(b.std_deviation_x);
            }
        }
    }
    None
}

fn extract_font_axes(
    font_bytes: &[u8],
    face_index: u32,
    coords: &[NormalizedCoord],
) -> Vec<BvsFontAxis> {
    if coords.is_empty() {
        return Vec::new();
    }
    use skrifa::raw::FontRef;
    use skrifa::MetadataProvider;
    let Ok(font_ref) = FontRef::from_index(font_bytes, face_index) else {
        return Vec::new();
    };
    let axes = font_ref.axes();
    let mut out = Vec::with_capacity(coords.len());
    for (axis, &coord) in axes.iter().zip(coords.iter()) {
        let norm = (coord as f32) / 16384.0;
        let value = if norm >= 0.0 {
            axis.default_value() + norm * (axis.max_value() - axis.default_value())
        } else {
            axis.default_value() + norm * (axis.default_value() - axis.min_value())
        };
        if (value - axis.default_value()).abs() > 1e-3 {
            let tag_bytes = axis.tag().to_be_bytes();
            out.push(BvsFontAxis {
                tag: u32::from_be_bytes(tag_bytes),
                value,
            });
        }
    }
    out
}

pub(crate) fn is_pure_skew(t: Affine) -> bool {
    let c = t.as_coeffs();
    const EPS: f64 = 1e-6;
    (c[0] - 1.0).abs() < EPS
        && c[1].abs() < EPS
        && (c[3] - 1.0).abs() < EPS
        && c[4].abs() < EPS
        && c[5].abs() < EPS
        && c[2].abs() > EPS
}

pub(crate) fn blob_content_hash(blob_bytes: &[u8]) -> u64 {
    thread_local! {
        static BLOB_HASH_CACHE: std::cell::RefCell<HashMap<usize, u64>> =
            std::cell::RefCell::new(HashMap::new());
    }
    let ptr = blob_bytes.as_ptr() as usize;
    BLOB_HASH_CACHE.with(|c| {
        let mut cache = c.borrow_mut();
        if let Some(h) = cache.get(&ptr) {
            return *h;
        }
        let h = fx_hash_u64(blob_bytes);
        cache.insert(ptr, h);
        h
    })
}

fn mix_coord_hash(blob_h: u64, coord_bytes: &[u8]) -> u64 {
    let coord_h = if coord_bytes.is_empty() {
        0
    } else {
        fx_hash_u64(coord_bytes)
    };
    let mut h = blob_h ^ coord_h.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    h = h.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    h ^= h >> 27;
    h.wrapping_mul(0x94D0_49BB_1331_11EB)
}

pub fn mix64(a: u64, b: u32) -> u64 {
    let mut h = a ^ (b as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    h = h.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    h ^= h >> 27;
    h.wrapping_mul(0x94D0_49BB_1331_11EB)
}

pub(crate) fn font_data_key(blob_hash: u64, face_index: u32) -> u64 {
    mix64(blob_hash, face_index)
}

pub(crate) fn fx_hash_u64(bytes: &[u8]) -> u64 {
    const SEED: u64 = 0xcbf29ce484222325;
    const K: u64 = 0x100000001b3;
    let mut h: u64 = SEED;
    let mut i = 0;
    while i + 8 <= bytes.len() {
        let mut buf = [0u8; 8];
        buf.copy_from_slice(&bytes[i..i + 8]);
        let w = u64::from_le_bytes(buf);
        h = h.rotate_left(5) ^ w;
        h = h.wrapping_mul(K);
        i += 8;
    }
    for &b in &bytes[i..] {
        h = (h ^ b as u64).wrapping_mul(K);
    }
    h ^ (bytes.len() as u64)
}

pub(crate) fn image_hash_u64(bytes: &[u8]) -> u64 {
    const SEED: u64 = 0xcbf29ce484222325;
    const K: u64 = 0x100000001b3;
    let step = |h: u64, w: u64| (h.rotate_left(5) ^ w).wrapping_mul(K);
    let word = |c: &[u8]| u64::from_le_bytes(std::array::from_fn(|i| c[i]));
    let mut lanes = [SEED, SEED ^ 1, SEED ^ 2, SEED ^ 3];
    let (blocks, tail) = bytes.as_chunks::<32>();
    for block in blocks {
        for (lane, w) in lanes.iter_mut().zip(block.as_chunks::<8>().0) {
            *lane = step(*lane, word(w));
        }
    }
    let mut h = lanes[1..].iter().fold(lanes[0], |h, &l| step(h, l));
    let (words, tail) = tail.as_chunks::<8>();
    for w in words {
        h = step(h, word(w));
    }
    for &b in tail {
        h = (h ^ b as u64).wrapping_mul(K);
    }
    h ^ (bytes.len() as u64)
}

// Keep unused constant imported for future oval fast-path without dead_code warnings.
const _: u8 = OP_DRAW_OVAL;
