// Copyright (c) 2026 Browsish / Kitesurf contributors.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

//! Zero-C-dependency BVS v1 binary wire encoder matching `crates/bvs-proto`.
//!
//! All integers and IEEE-754 floats are little-endian. Uncompressed frames set
//! `flags = 0`, which every Browsish client (CanvasKit web, macOS Metal, iOS)
//! decodes directly.

pub const BVS_MAGIC: u16 = 0x4256;
pub const BVS_VERSION: u8 = 1;

pub const MSG_DEFINE_FONT: u8 = 0x02;
pub const MSG_DEFINE_IMAGE: u8 = 0x03;
pub const MSG_DEFINE_DISPLAY_LIST: u8 = 0x04;
pub const MSG_SCENE_FRAME: u8 = 0x06;
pub const MSG_ACCESSIBILITY_TREE: u8 = 0x0a;
pub const MSG_CURSOR_REGIONS: u8 = 0x12;

pub const AX_FLAG_FOCUSABLE: u16 = 1 << 0;
pub const AX_FLAG_FOCUSED: u16 = 1 << 1;
pub const AX_FLAG_DISABLED: u16 = 1 << 2;
pub const AX_FLAG_CHECKED: u16 = 1 << 3;
pub const AX_FLAG_CHECKED_MIXED: u16 = 1 << 4;
pub const AX_FLAG_EXPANDED: u16 = 1 << 5;
pub const AX_FLAG_HAS_EXPANDED: u16 = 1 << 6;
pub const AX_FLAG_SELECTED: u16 = 1 << 7;
pub const AX_FLAG_REQUIRED: u16 = 1 << 8;
pub const AX_FLAG_READONLY: u16 = 1 << 9;
pub const AX_FLAG_MULTILINE: u16 = 1 << 10;
pub const AX_FLAG_PRESSED: u16 = 1 << 11;
pub const AX_FLAG_MODAL: u16 = 1 << 12;

pub const OP_SAVE: u8 = 0x01;
pub const OP_RESTORE: u8 = 0x02;
pub const OP_SAVE_LAYER: u8 = 0x03;
pub const OP_TRANSLATE: u8 = 0x04;
pub const OP_SCALE: u8 = 0x05;
pub const OP_CONCAT_MATRIX: u8 = 0x06;
pub const OP_CLIP_RECT: u8 = 0x07;
pub const OP_CLIP_RRECT: u8 = 0x08;
pub const OP_CLIP_PATH: u8 = 0x09;
pub const OP_DRAW_RECT: u8 = 0x10;
pub const OP_DRAW_RRECT: u8 = 0x11;
pub const OP_DRAW_CIRCLE: u8 = 0x12;
pub const OP_DRAW_LINE: u8 = 0x13;
pub const OP_DRAW_PATH: u8 = 0x14;
pub const OP_DRAW_IMAGE_RECT: u8 = 0x15;
pub const OP_DRAW_GLYPHS: u8 = 0x16;
pub const OP_DRAW_DRRECT: u8 = 0x18;
pub const OP_DRAW_OVAL: u8 = 0x19;

pub const PAINT_FLAG_STROKE: u8 = 1 << 0;
pub const PAINT_FLAG_ANTIALIAS: u8 = 1 << 1;
pub const PAINT_FLAG_SHADER: u8 = 1 << 2;
pub const PAINT_FLAG_BLUR: u8 = 1 << 3;
pub const PAINT_FLAG_DASH: u8 = 1 << 4;

pub const SHADER_LINEAR: u8 = 0;
pub const SHADER_RADIAL: u8 = 1;
pub const SHADER_CONICAL: u8 = 2;
pub const SHADER_SWEEP: u8 = 3;
pub const SHADER_IMAGE: u8 = 4;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BvsRect {
    pub left: f32,
    pub top: f32,
    pub right: f32,
    pub bottom: f32,
}

impl BvsRect {
    pub const fn new(left: f32, top: f32, right: f32, bottom: f32) -> Self {
        Self {
            left,
            top,
            right,
            bottom,
        }
    }
}

/// 2D affine transform `[scale_x, skew_x, trans_x, skew_y, scale_y, trans_y]`.
pub type BvsMatrix2d = [f32; 6];

pub const IDENTITY_MATRIX: BvsMatrix2d = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum BvsBlendMode {
    SrcOver = 0,
    Multiply = 1,
    Screen = 2,
    Overlay = 3,
    Src = 4,
    Clear = 5,
    Dst = 6,
    SrcIn = 7,
    DstIn = 8,
    SrcOut = 9,
    DstOut = 10,
    SrcATop = 11,
    DstATop = 12,
    Xor = 13,
    Plus = 14,
    Darken = 16,
    Lighten = 17,
    ColorDodge = 18,
    ColorBurn = 19,
    HardLight = 20,
    SoftLight = 21,
    Difference = 22,
    Exclusion = 23,
    Hue = 24,
    Saturation = 25,
    Color = 26,
    Luminosity = 27,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum BvsTileMode {
    Clamp = 0,
    Repeat = 1,
    Mirror = 2,
    Decal = 3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum BvsPathVerb {
    Move = 0,
    Line = 1,
    Quad = 2,
    Cubic = 3,
    Close = 4,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum BvsImageEncoding {
    Png = 0,
    Jpeg = 1,
    Webp = 2,
    Avif = 3,
    Rgba8888 = 4,
}

impl BvsImageEncoding {
    pub fn sniff(bytes: &[u8]) -> Self {
        if bytes.len() >= 8 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
            Self::Png
        } else if bytes.len() >= 2 && bytes[0] == 0xff && bytes[1] == 0xd8 {
            Self::Jpeg
        } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
            Self::Webp
        } else if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
            Self::Avif
        } else {
            Self::Rgba8888
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BvsFontAxis {
    pub tag: u32,
    pub value: f32,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BvsScrollInput {
    pub user_scrollable_x: bool,
    pub user_scrollable_y: bool,
    pub inner_viewport: bool,
    pub outer_viewport: bool,
    pub overscroll_x: u8,
    pub overscroll_y: u8,
}

impl BvsScrollInput {
    pub fn to_bits(self) -> u8 {
        u8::from(self.user_scrollable_x)
            | (u8::from(self.user_scrollable_y) << 1)
            | (u8::from(self.inner_viewport) << 2)
            | (u8::from(self.outer_viewport) << 3)
            | ((self.overscroll_x & 3) << 4)
            | ((self.overscroll_y & 3) << 6)
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BvsScrollNode {
    pub scroll_id: u32,
    pub parent_scroll_id: u32,
    pub viewport_rect: BvsRect,
    pub content_w: f32,
    pub content_h: f32,
    pub scroll_x: f32,
    pub scroll_y: f32,
    pub input: BvsScrollInput,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BvsLayerQuad {
    pub layer_id: u32,
    pub scroll_id: u32,
    pub clip_scroll_id: u32,
    pub opacity: f32,
    pub transform: BvsMatrix2d,
    pub clip_rect: Option<BvsRect>,
    pub display_list_id: u64,
    pub blend_mode: BvsBlendMode,
    pub filter_blur_sigma: f32,
    pub backdrop_blur_sigma: f32,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BvsCursorRegion {
    pub rect: BvsRect,
    pub cursor: u8,
    pub flags: u8,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BvsAxNode {
    pub node_id: u32,
    pub parent_id: u32,
    pub backend_dom_node_id: u32,
    pub role: String,
    pub name: String,
    pub description: String,
    pub value: String,
    pub bounds: Option<BvsRect>,
    pub flags: u16,
    pub heading_level: u8,
    pub live: u8,
    pub href: String,
}

pub enum BvsShader<'a> {
    Linear {
        x0: f32,
        y0: f32,
        x1: f32,
        y1: f32,
        tile_mode: BvsTileMode,
        matrix: BvsMatrix2d,
        colors: &'a [u32],
        positions: &'a [f32],
    },
    Radial {
        cx: f32,
        cy: f32,
        radius: f32,
        tile_mode: BvsTileMode,
        matrix: BvsMatrix2d,
        colors: &'a [u32],
        positions: &'a [f32],
    },
    Conical {
        start_x: f32,
        start_y: f32,
        start_r: f32,
        end_x: f32,
        end_y: f32,
        end_r: f32,
        tile_mode: BvsTileMode,
        matrix: BvsMatrix2d,
        colors: &'a [u32],
        positions: &'a [f32],
    },
    Sweep {
        cx: f32,
        cy: f32,
        start_angle: f32,
        end_angle: f32,
        tile_mode: BvsTileMode,
        matrix: BvsMatrix2d,
        colors: &'a [u32],
        positions: &'a [f32],
    },
    Image {
        image_id: u64,
        tmx: BvsTileMode,
        tmy: BvsTileMode,
        matrix: BvsMatrix2d,
    },
}

pub struct BvsPaint<'a> {
    pub color: u32,
    pub stroke: bool,
    pub stroke_width: f32,
    pub antialias: bool,
    pub blend_mode: BvsBlendMode,
    pub shader: Option<BvsShader<'a>>,
    pub blur_sigma: Option<f32>,
    pub dash: Option<(f32, &'a [f32])>,
}

pub struct BvsWriter {
    pub buf: Vec<u8>,
}

impl BvsWriter {
    pub fn new(cap: usize) -> Self {
        Self {
            buf: Vec::with_capacity(cap),
        }
    }

    #[inline]
    pub fn u8(&mut self, v: u8) {
        self.buf.push(v);
    }

    #[inline]
    pub fn u16(&mut self, v: u16) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    #[inline]
    pub fn u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    #[inline]
    pub fn u64(&mut self, v: u64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    #[inline]
    pub fn f32(&mut self, v: f32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    #[inline]
    pub fn bytes(&mut self, data: &[u8]) {
        self.buf.extend_from_slice(data);
    }

    pub fn str(&mut self, s: &str) {
        let mut bytes = s.as_bytes();
        if bytes.len() > u16::MAX as usize {
            let mut end = u16::MAX as usize;
            while end > 0 && (bytes[end] & 0xc0) == 0x80 {
                end -= 1;
            }
            bytes = &bytes[..end];
        }
        self.u16(bytes.len() as u16);
        self.bytes(bytes);
    }

    pub fn rect(&mut self, r: BvsRect) {
        self.f32(r.left);
        self.f32(r.top);
        self.f32(r.right);
        self.f32(r.bottom);
    }

    pub fn opt_rect(&mut self, r: Option<BvsRect>) {
        match r {
            Some(r) => self.rect(r),
            None => {
                self.f32(f32::NAN);
                self.f32(0.0);
                self.f32(0.0);
                self.f32(0.0);
            }
        }
    }

    pub fn matrix(&mut self, m: BvsMatrix2d) {
        for v in m {
            self.f32(v);
        }
    }

    fn gradient_stops(
        &mut self,
        tile_mode: BvsTileMode,
        matrix: BvsMatrix2d,
        colors: &[u32],
        positions: &[f32],
    ) {
        self.u8(tile_mode as u8);
        self.matrix(matrix);
        let n = colors.len().min(positions.len()).min(u8::MAX as usize);
        self.u8(n as u8);
        for &c in &colors[..n] {
            self.u32(c);
        }
        for &pos in &positions[..n] {
            self.f32(pos);
        }
    }

    pub fn paint(&mut self, p: &BvsPaint<'_>) {
        let mut flags = 0u8;
        if p.stroke {
            flags |= PAINT_FLAG_STROKE;
        }
        if p.antialias {
            flags |= PAINT_FLAG_ANTIALIAS;
        }
        if p.shader.is_some() {
            flags |= PAINT_FLAG_SHADER;
        }
        if p.blur_sigma.is_some() {
            flags |= PAINT_FLAG_BLUR;
        }
        if p.dash.is_some() {
            flags |= PAINT_FLAG_DASH;
        }
        self.u8(flags);
        self.u32(p.color);
        if p.stroke {
            self.f32(p.stroke_width);
        }
        self.u8(p.blend_mode as u8);
        if let Some(shader) = &p.shader {
            match shader {
                BvsShader::Linear {
                    x0,
                    y0,
                    x1,
                    y1,
                    tile_mode,
                    matrix,
                    colors,
                    positions,
                } => {
                    self.u8(SHADER_LINEAR);
                    self.f32(*x0);
                    self.f32(*y0);
                    self.f32(*x1);
                    self.f32(*y1);
                    self.gradient_stops(*tile_mode, *matrix, colors, positions);
                }
                BvsShader::Radial {
                    cx,
                    cy,
                    radius,
                    tile_mode,
                    matrix,
                    colors,
                    positions,
                } => {
                    self.u8(SHADER_RADIAL);
                    self.f32(*cx);
                    self.f32(*cy);
                    self.f32(*radius);
                    self.gradient_stops(*tile_mode, *matrix, colors, positions);
                }
                BvsShader::Conical {
                    start_x,
                    start_y,
                    start_r,
                    end_x,
                    end_y,
                    end_r,
                    tile_mode,
                    matrix,
                    colors,
                    positions,
                } => {
                    self.u8(SHADER_CONICAL);
                    self.f32(*start_x);
                    self.f32(*start_y);
                    self.f32(*start_r);
                    self.f32(*end_x);
                    self.f32(*end_y);
                    self.f32(*end_r);
                    self.gradient_stops(*tile_mode, *matrix, colors, positions);
                }
                BvsShader::Sweep {
                    cx,
                    cy,
                    start_angle,
                    end_angle,
                    tile_mode,
                    matrix,
                    colors,
                    positions,
                } => {
                    self.u8(SHADER_SWEEP);
                    self.f32(*cx);
                    self.f32(*cy);
                    self.f32(*start_angle);
                    self.f32(*end_angle);
                    self.gradient_stops(*tile_mode, *matrix, colors, positions);
                }
                BvsShader::Image {
                    image_id,
                    tmx,
                    tmy,
                    matrix,
                } => {
                    self.u8(SHADER_IMAGE);
                    self.u64(*image_id);
                    self.u8(*tmx as u8);
                    self.u8(*tmy as u8);
                    self.matrix(*matrix);
                }
            }
        }
        if let Some(sigma) = p.blur_sigma {
            self.f32(sigma);
        }
        if let Some((phase, intervals)) = p.dash {
            self.f32(phase);
            let n = intervals.len().min(u8::MAX as usize);
            self.u8(n as u8);
            for &v in &intervals[..n] {
                self.f32(v);
            }
        }
    }

    pub fn wrap_envelope(msg_type: u8, payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(10 + payload.len());
        out.extend_from_slice(&BVS_MAGIC.to_le_bytes());
        out.push(BVS_VERSION);
        out.push(msg_type);
        out.push(0); // flags: uncompressed
        out.push(0); // reserved
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(payload);
        out
    }
}

pub fn encode_define_display_list(
    display_list_id: u64,
    bounds: BvsRect,
    op_count: u32,
    ops_bytes: &[u8],
) -> Vec<u8> {
    let mut w = BvsWriter::new(32 + ops_bytes.len());
    w.u64(display_list_id);
    w.rect(bounds);
    w.u32(op_count);
    w.u32(ops_bytes.len() as u32);
    w.bytes(ops_bytes);
    BvsWriter::wrap_envelope(MSG_DEFINE_DISPLAY_LIST, &w.buf)
}

pub fn encode_define_font(
    font_id: u64,
    ttc_index: u32,
    family_hint: &str,
    axes: &[BvsFontAxis],
    data: &[u8],
) -> Vec<u8> {
    let mut w = BvsWriter::new(32 + family_hint.len() + axes.len() * 8 + data.len());
    w.u64(font_id);
    w.u32(ttc_index);
    w.str(family_hint);
    let n = axes.len().min(u16::MAX as usize);
    w.u16(n as u16);
    for a in &axes[..n] {
        w.u32(a.tag);
        w.f32(a.value);
    }
    w.u32(data.len() as u32);
    w.bytes(data);
    BvsWriter::wrap_envelope(MSG_DEFINE_FONT, &w.buf)
}

pub fn encode_define_image(
    image_id: u64,
    encoding: BvsImageEncoding,
    width: u32,
    height: u32,
    data: &[u8],
) -> Vec<u8> {
    let mut w = BvsWriter::new(24 + data.len());
    w.u64(image_id);
    w.u8(encoding as u8);
    w.u32(width);
    w.u32(height);
    w.u32(data.len() as u32);
    w.bytes(data);
    BvsWriter::wrap_envelope(MSG_DEFINE_IMAGE, &w.buf)
}

#[allow(clippy::too_many_arguments)]
pub fn encode_scene_frame(
    frame_seq: u64,
    ack_input_seq: u64,
    viewport_w: f32,
    viewport_h: f32,
    dpr: f32,
    clear_color: u32,
    scroll_nodes: &[BvsScrollNode],
    layers: &[BvsLayerQuad],
) -> Vec<u8> {
    let mut w = BvsWriter::new(64 + scroll_nodes.len() * 48 + layers.len() * 80);
    w.u64(frame_seq);
    w.u64(ack_input_seq);
    w.f32(viewport_w);
    w.f32(viewport_h);
    w.f32(dpr);
    w.u32(clear_color);

    w.u16(scroll_nodes.len() as u16);
    for s in scroll_nodes {
        w.u32(s.scroll_id);
        w.u32(s.parent_scroll_id);
        w.rect(s.viewport_rect);
        w.f32(s.content_w);
        w.f32(s.content_h);
        w.f32(s.scroll_x);
        w.f32(s.scroll_y);
    }

    w.u16(layers.len() as u16);
    for l in layers {
        w.u32(l.layer_id);
        w.u32(l.scroll_id);
        w.u32(l.clip_scroll_id);
        w.u8(0); // LayerQuadKind::DisplayList
        w.f32(l.opacity);
        w.matrix(l.transform);
        w.opt_rect(l.clip_rect);
        w.u64(l.display_list_id);
        w.u8(l.blend_mode as u8);
        w.f32(l.filter_blur_sigma);
        w.f32(l.backdrop_blur_sigma);
    }

    // Trailing sticky table (0 entries) followed by scroll input table.
    if !scroll_nodes.is_empty() {
        w.u16(0); // sticky_count = 0
        w.u16(scroll_nodes.len() as u16);
        for s in scroll_nodes {
            w.u8(s.input.to_bits());
        }
    }

    BvsWriter::wrap_envelope(MSG_SCENE_FRAME, &w.buf)
}

pub fn encode_cursor_regions(scroll_x: f32, scroll_y: f32, regions: &[BvsCursorRegion]) -> Vec<u8> {
    let n = regions.len().min(u16::MAX as usize);
    let mut w = BvsWriter::new(10 + n * 18);
    w.f32(scroll_x);
    w.f32(scroll_y);
    w.u16(n as u16);
    for r in &regions[..n] {
        w.rect(r.rect);
        w.u8(r.cursor);
        w.u8(r.flags);
    }
    BvsWriter::wrap_envelope(MSG_CURSOR_REGIONS, &w.buf)
}

pub fn encode_accessibility_tree(
    tree_seq: u64,
    focused_node_id: u32,
    nodes: &[BvsAxNode],
) -> Vec<u8> {
    let mut w = BvsWriter::new(64 + nodes.len() * 64);
    w.u64(tree_seq);
    w.u32(focused_node_id);
    w.u32(nodes.len() as u32);
    for n in nodes {
        w.u32(n.node_id);
        w.u32(n.parent_id);
        w.u32(n.backend_dom_node_id);
        w.str(&n.role);
        w.str(&n.name);
        w.str(&n.description);
        w.str(&n.value);
        w.opt_rect(n.bounds);
        w.u16(n.flags);
        w.u8(n.heading_level);
        w.u8(n.live);
        w.str(&n.href);
    }
    BvsWriter::wrap_envelope(MSG_ACCESSIBILITY_TREE, &w.buf)
}
