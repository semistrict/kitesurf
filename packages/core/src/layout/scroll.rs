// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

//! Scroll containers, scroll offsets, and sticky positioning.

use blitz_dom::CopyStyleGetters as _;
use std::panic;

use blitz_dom::{BaseDocument, Node, local_name};
use blitz_traits::NodeId;
use kurbo::{Affine, Rect};
use serde::Serialize;
use wasm_bindgen::prelude::*;

use crate::DomHandle;
use crate::dom::tree::{generates_box, has_layout_data};

pub(crate) fn overflow_clips(node: &Node) -> (bool, bool) {
    use ::style::values::computed::Overflow;
    node.primary_styles().map_or((false, false), |styles| {
        (
            styles.clone_overflow_x() != Overflow::Visible,
            styles.clone_overflow_y() != Overflow::Visible,
        )
    })
}

pub(crate) fn is_scroll_container(node: &Node) -> bool {
    use ::style::values::computed::Overflow;
    node.primary_styles().is_some_and(|styles| {
        [styles.clone_overflow_x(), styles.clone_overflow_y()]
            .iter()
            .any(|o| matches!(o, Overflow::Hidden | Overflow::Scroll | Overflow::Auto))
    })
}

fn is_fixed_position(node: &Node) -> bool {
    use ::style::properties::generated::longhands::position::computed_value::T as Position;
    node.primary_styles()
        .is_some_and(|styles| *styles.get_box().get_position() == Position::Fixed)
}

fn collect_overflow_children(node: &Node, out: &mut Vec<NodeId>) {
    if let Some(children) = node.layout_children().as_ref() {
        for &child_id in children.iter() {
            if !node.with(child_id).is_out_of_flow() {
                out.push(child_id);
            }
        }
    }
    if let Some(hoisted) = node.hoisted_children().as_ref() {
        for &child_id in hoisted.iter() {
            if !is_fixed_position(node.with(child_id)) {
                out.push(child_id);
            }
        }
    }
    for pseudo in [node.before(), node.after()].into_iter().flatten() {
        if !node.with(pseudo).is_out_of_flow() {
            out.push(pseudo);
        }
    }
}

fn effective_overflow_clips(doc: &BaseDocument, node: &Node) -> (bool, bool) {
    // CSS Overflow 3 §3.3: when <body>'s overflow propagates to the viewport,
    // <body> itself does not establish a scroll container or clip document scroll.
    if doc.propagates_overflow_to_viewport(node.id()) {
        return (false, false);
    }
    // CSS Contain 2: layout or paint containment confines a box's scrollable
    // overflow to its border box, which is how Taffy scores its contribution.
    use ::style::values::computed::Contain;
    if node.primary_styles().is_some_and(|styles| {
        styles
            .clone_contain()
            .intersects(Contain::LAYOUT | Contain::PAINT)
    }) {
        return (true, true);
    }
    overflow_clips(node)
}

fn is_rtl(node: &Node) -> bool {
    use ::style::properties::generated::longhands::direction::computed_value::T as Direction;
    node.primary_styles()
        .is_some_and(|styles| styles.clone_direction() == Direction::Rtl)
}

fn subtree_has_unclipped_transform(doc: &BaseDocument, node_id: NodeId) -> bool {
    let Some(node) = doc.get_node(node_id) else {
        return false;
    };
    let mut children = Vec::new();
    collect_overflow_children(node, &mut children);
    for child_id in children {
        let Some(child) = doc.get_node(child_id) else {
            continue;
        };
        if child.transform().is_some() {
            return true;
        }
        let (clip_x, clip_y) = effective_overflow_clips(doc, child);
        if (!clip_x || !clip_y) && subtree_has_unclipped_transform(doc, child_id) {
            return true;
        }
    }
    false
}

// Compute a child's transformed scrollable overflow end in its parent's
// padding-box logical space (inline mirrored for RTL, block), matching Taffy's
// scrollable overflow rectangle.
// https://drafts.csswg.org/css-overflow-3/#scrollable
fn transformed_child_overflow_end(
    doc: &BaseDocument,
    parent: &Node,
    child: &Node,
    scale: f64,
) -> (f32, f32) {
    let layout = child.final_layout();
    let (clip_x, clip_y) = effective_overflow_clips(doc, child);
    // Taffy ends a contribution at `max(border-box size, scrollable overflow)`;
    // a clipped axis contributes only the border box.
    let (mut own_right, mut own_bottom) = (layout.size.width, layout.size.height);
    if !(clip_x && clip_y) {
        let (overflow_right, overflow_bottom) = if subtree_has_unclipped_transform(doc, child.id())
        {
            transformed_overflow_extent(doc, child.id(), scale)
        } else {
            (
                layout.scrollable_overflow_rect.right(),
                layout.scrollable_overflow_rect.bottom(),
            )
        };
        if !clip_x {
            own_right = own_right.max(overflow_right);
        }
        if !clip_y {
            own_bottom = own_bottom.max(overflow_bottom);
        }
    }
    // The extent runs from the child's inline-start border edge: physically the
    // left edge for RTL.
    let local_left = if is_rtl(child) {
        layout.size.width - own_right
    } else {
        0.0
    };
    let local = Rect::new(
        local_left as f64 * scale,
        0.0,
        (local_left + own_right) as f64 * scale,
        own_bottom as f64 * scale,
    );
    let translate = Affine::translate((
        layout.location.x as f64 * scale,
        layout.location.y as f64 * scale,
    ));
    let full = match child.transform() {
        Some(t) => translate * t,
        None => translate,
    };
    let bbox = full.transform_rect_bbox(local);
    let parent_layout = parent.final_layout();
    let (right, bottom) = if is_rtl(parent) {
        (
            parent_layout.size.width as f64 * scale
                - bbox.x0
                - parent_layout.border.right as f64 * scale,
            bbox.y1 - parent_layout.border.top as f64 * scale,
        )
    } else {
        (
            bbox.x1 - parent_layout.border.left as f64 * scale,
            bbox.y1 - parent_layout.border.top as f64 * scale,
        )
    };
    ((right / scale) as f32, (bottom / scale) as f32)
}

fn transformed_overflow_extent(doc: &BaseDocument, node_id: NodeId, scale: f64) -> (f32, f32) {
    let Some(node) = doc.get_node(node_id) else {
        return (0.0, 0.0);
    };
    let layout = node.final_layout();
    let scroll_container = is_scroll_container(node);
    // An inline root's text extent is absent from `layout_children` (which holds
    // only atomic inline boxes), so seed from Taffy's unclipped extent for inline
    // roots. Block containers rebuild from their transformed children because a
    // transform can move a child back inside the scroll origin.
    let (mut max_right, mut max_bottom) = if node.flags.is_inline_root() {
        (
            layout.scrollable_overflow_rect.right(),
            layout.scrollable_overflow_rect.bottom(),
        )
    } else {
        (0.0, 0.0)
    };
    let mut children = Vec::new();
    collect_overflow_children(node, &mut children);
    for child_id in children {
        let Some(child) = doc.get_node(child_id) else {
            continue;
        };
        let (right, bottom) = transformed_child_overflow_end(doc, node, child, scale);
        max_right = max_right.max(right);
        max_bottom = max_bottom.max(bottom);
    }
    // A scroll container's own end padding is part of its scrollable overflow
    // region; an inline root's extent already includes its padding.
    if scroll_container && !node.flags.is_inline_root() {
        max_right += if is_rtl(node) {
            layout.padding.left
        } else {
            layout.padding.right
        };
        max_bottom += layout.padding.bottom;
    }
    (max_right, max_bottom)
}

fn node_scroll_excess(doc: &BaseDocument, node: &Node, scale: f64) -> (f32, f32) {
    let layout = node.final_layout();
    if !subtree_has_unclipped_transform(doc, node.id()) {
        return (layout.scroll_width(), layout.scroll_height());
    }
    // The same reachable extent Taffy derives from `scrollable_overflow_rect`,
    // over the transform-aware overflow rectangle.
    let (right, bottom) = transformed_overflow_extent(doc, node.id(), scale);
    let scrollbar = layout.scrollbar_size;
    (
        (right + scrollbar.width.min(layout.size.width) - layout.size.width
            + layout.border.left
            + layout.border.right)
            .max(0.0),
        (bottom + scrollbar.height.min(layout.size.height) - layout.size.height
            + layout.border.top
            + layout.border.bottom)
            .max(0.0),
    )
}

/// Root viewport scrolling overflow past its client box. The body and
/// root-hoisted abspos children contribute; fixed boxes do not.
pub(crate) fn root_scroll_excess(doc: &BaseDocument, scale: f64) -> (f32, f32) {
    use ::style::properties::generated::longhands::position::computed_value::T as Position;
    let root = doc.root_element();
    let layout = root.final_layout();
    let client_width = (layout.size.width - layout.border.left - layout.border.right).max(0.0);
    let client_height = (layout.size.height - layout.border.top - layout.border.bottom).max(0.0);
    let mut scroll_width = 0.0;
    let mut scroll_height = 0.0;
    let body_node = root.children().iter().find_map(|child_id| {
        let child = doc.get_node(child_id)?;
        (child
            .element_data()
            .is_some_and(|element| element.name.local == local_name!("body"))
            && child
                .primary_styles()
                .is_none_or(|styles| *styles.get_box().get_position() != Position::Fixed))
        .then_some(child)
    });
    if let Some(body) = body_node {
        let (body_right, body_bottom) = transformed_child_overflow_end(doc, root, body, scale);
        scroll_width = (body_right - client_width).max(0.0);
        scroll_height = (body_bottom - client_height).max(0.0);
    }
    let layout_children = root.layout_children();
    let hoisted_children = root.hoisted_children();
    let root_children = layout_children
        .iter()
        .chain(hoisted_children.iter())
        .flat_map(|children| children.iter());
    for child in root_children.filter_map(|id| doc.get_node(*id)) {
        if child
            .primary_styles()
            .is_some_and(|styles| *styles.get_box().get_position() == Position::Fixed)
        {
            continue;
        }
        let (child_right, child_bottom) = transformed_child_overflow_end(doc, root, child, scale);
        scroll_width = scroll_width.max(child_right - client_width);
        scroll_height = scroll_height.max(child_bottom - client_height);
    }
    (scroll_width, scroll_height)
}

// The TypeScript shapes of ScrollInfo and ScrollOffset.
#[wasm_bindgen(typescript_custom_section)]
const TS_SCROLL: &str = r#"
export interface KsScrollInfo {
    scrollTop: number;
    scrollLeft: number;
    scrollWidth: number;
    scrollHeight: number;
    clientWidth: number;
    clientHeight: number;
    clientTop: number;
    clientLeft: number;
    contentWidth: number;
    contentHeight: number;
    hasBox: boolean;
    overflowsX: boolean;
    overflowsY: boolean;
    userScrollableX: boolean;
    userScrollableY: boolean;
    stopScrollChainX: boolean;
    stopScrollChainY: boolean;
}
export interface KsScrollOffset {
    x: number;
    y: number;
}
"#;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScrollInfo {
    scroll_top: f64,
    scroll_left: f64,
    pub(crate) scroll_width: f64,
    pub(crate) scroll_height: f64,
    pub(crate) client_width: f64,
    pub(crate) client_height: f64,
    pub(crate) client_top: f64,
    pub(crate) client_left: f64,
    content_width: f64,
    content_height: f64,
    has_box: bool,
    overflows_x: bool,
    overflows_y: bool,
    user_scrollable_x: bool,
    user_scrollable_y: bool,
    stop_scroll_chain_x: bool,
    stop_scroll_chain_y: bool,
}

#[derive(Serialize)]
pub(crate) struct ScrollOffset {
    x: f64,
    pub(crate) y: f64,
}

#[wasm_bindgen]
impl DomHandle {
    pub(crate) fn apply_sticky(&self, after_layout: bool) {
        let mut nodes = match self.sticky_nodes.try_borrow_mut() {
            Ok(n) => n,
            Err(_) => return,
        };
        let mut doc = match self.doc.try_borrow_mut() {
            Ok(d) => d,
            Err(_) => return,
        };
        let mut insets = match self.sticky_insets.try_borrow_mut() {
            Ok(i) => i,
            Err(_) => return,
        };
        let _ = panic::catch_unwind(panic::AssertUnwindSafe(|| {
            if after_layout {
                *nodes = crate::layout::sticky::collect_sticky_nodes(doc.as_ref());
                if let Ok(mut previous) = self.pinned_nodes.try_borrow_mut() {
                    crate::layout::sticky::reset_departed_pins(doc.as_mut(), &mut previous, &nodes);
                }
                insets.retain(|id, _| nodes.contains(id));
            }
            if nodes.is_empty() {
                return;
            }
            crate::layout::sticky::apply_sticky_offsets(
                doc.as_mut(),
                &nodes,
                self.page_scroll.get(),
                &mut insets,
            );
        }));
    }

    pub(crate) fn sticky_resolved_insets(&self, id: NodeId) -> Option<[Option<f32>; 4]> {
        self.sticky_insets.try_borrow().ok()?.get(&id).copied()
    }

    #[wasm_bindgen(js_name = "stickyShift")]
    pub fn sticky_shift(&self, node_id: u32) -> Vec<f32> {
        let Some(node_id) = self.resolve_node_id(node_id) else {
            return vec![0.0, 0.0];
        };
        let Ok(doc) = self.doc.try_borrow() else {
            return vec![0.0, 0.0];
        };
        let Some(node) = doc.as_ref().get_node(node_id) else {
            return vec![0.0, 0.0];
        };
        // scrollIntoView subtracts sticky shifts only. Fixed boxes keep
        // no pin_offset: paint cancels the viewport scroll for them.
        use ::style::properties::generated::longhands::position::computed_value::T as Position;
        let sticky = node
            .primary_styles()
            .is_some_and(|s| *s.get_box().get_position() == Position::Sticky);
        if !sticky {
            return vec![0.0, 0.0];
        }
        vec![node.pin_offset().x, node.pin_offset().y]
    }

    #[wasm_bindgen(js_name = "setPageScroll")]
    pub fn set_page_scroll(&self, x: f64, y: f64) {
        let next = crate::layout::sticky::PageScroll {
            x: x as f32,
            y: y as f32,
        };
        let cur = self.page_scroll.get();
        if (cur.x - next.x).abs() < 0.01 && (cur.y - next.y).abs() < 0.01 {
            return;
        }
        self.page_scroll.set(next);
        if let Ok(mut doc) = self.doc.try_borrow_mut() {
            doc.as_mut().set_viewport_scroll(blitz_dom::Point { x, y });
        }
        if !self.layout_dirty.get() {
            self.apply_sticky(false);
        }
    }

    #[wasm_bindgen(
        js_name = "nodeScrollInfo",
        unchecked_return_type = "KsScrollInfo | null"
    )]
    pub fn node_scroll_info(&self, node_id: u32) -> Result<JsValue, JsError> {
        match self.read_scroll_info(node_id) {
            Some(i) => serde_wasm_bindgen::to_value(&i).map_err(|e| JsError::new(&e.to_string())),
            None => Ok(JsValue::NULL),
        }
    }

    pub(crate) fn read_scroll_info(&self, node_id: u32) -> Option<ScrollInfo> {
        use ::style::values::computed::{Overflow, OverscrollBehavior};
        self.ensure_layout();
        let internal_id = self.resolve_node_id(node_id);
        let doc = self.doc.try_borrow().ok()?;
        let info_result = panic::catch_unwind(panic::AssertUnwindSafe(|| {
            let node = internal_id.and_then(|id| doc.get_node(id))?;
            let table_box = crate::layout::geometry::table_part_box_rect(doc.as_ref(), node);
            if !has_layout_data(node) && table_box.is_none() {
                return None;
            }
            let layout = node.final_layout();
            let (
                mut overflows_x,
                overflows_y,
                user_scrollable_x,
                user_scrollable_y,
                stop_scroll_chain_x,
                stop_scroll_chain_y,
            ) = node
                .primary_styles()
                .map(|styles| {
                    let ox = styles.clone_overflow_x();
                    let oy = styles.clone_overflow_y();
                    let overscroll_x = *styles.get_overscroll_behavior_x();
                    let overscroll_y = *styles.get_overscroll_behavior_y();
                    (
                        matches!(ox, Overflow::Scroll | Overflow::Auto | Overflow::Hidden),
                        matches!(oy, Overflow::Scroll | Overflow::Auto | Overflow::Hidden),
                        matches!(ox, Overflow::Scroll | Overflow::Auto),
                        matches!(oy, Overflow::Scroll | Overflow::Auto),
                        matches!(
                            overscroll_x,
                            OverscrollBehavior::Contain | OverscrollBehavior::None
                        ),
                        matches!(
                            overscroll_y,
                            OverscrollBehavior::Contain | OverscrollBehavior::None
                        ),
                    )
                })
                .unwrap_or((false, false, false, false, false, false));
            let has_box = generates_box(&doc, node);
            let scale = doc.viewport().scale_f64();
            let root = doc.root_element();
            let (mut scroll_width, mut scroll_height) = if node.id() == root.id() {
                root_scroll_excess(&doc, scale)
            } else {
                node_scroll_excess(&doc, node, scale)
            };
            let single_line_input = node
                .element_data()
                .and_then(|element| element.text_input_data())
                .is_some_and(|input| !input.is_multiline);
            let (client_width, client_height, client_top, client_left) = match table_box {
                Some(rect) => {
                    use ::style::values::specified::box_::DisplayInside;
                    let is_table = node
                        .primary_styles()
                        .is_some_and(|s| s.clone_display().inside() == DisplayInside::Table);
                    // A table root's client box is its wrapper box: the grid's border box
                    // plus the captions and outer border-spacing CSS places outside it. CSSOM
                    // View includes the table's own border there and reports clientLeft and
                    // clientTop as zero, collapsed or separated.
                    let (width, height, left, top) = if is_table {
                        (rect.width, rect.height, 0.0, 0.0)
                    } else {
                        (
                            (rect.width - layout.border.left - layout.border.right).max(0.0),
                            (rect.height - layout.border.top - layout.border.bottom).max(0.0),
                            layout.border.left,
                            layout.border.top,
                        )
                    };
                    if is_table {
                        // `scroll_width`/`scroll_height` are the excess over the client box,
                        // which `Element.scrollWidth` adds to `clientWidth`. The wrapper already
                        // contains the grid's border box and captions, so only overflow past the
                        // grid box can exceed it.

                        // Blitz's grid box also carries outer `border-spacing` and caption rows
                        // that CSS puts outside the wrapper; that is spacing, not scrollable
                        // overflow, so a table that fits its wrapper has no excess.
                        // https://drafts.csswg.org/cssom-view/#dom-element-scrollwidth
                        let grid_width = layout.size.width;
                        let grid_height = layout.size.height;
                        scroll_width = (grid_width + scroll_width - width.max(grid_width)).max(0.0);
                        scroll_height =
                            (grid_height + scroll_height - height.max(grid_height)).max(0.0);
                    } else {
                        // `scroll_width`/`scroll_height` are excess over the client box,
                        // so a row, cell, or caption that fits reports no overflow.
                        scroll_width = scroll_width.max(0.0);
                        scroll_height = scroll_height.max(0.0);
                    }
                    (width, height, top, left)
                }
                None => {
                    // A single-line text input clips its inline content at the
                    // content box, so clientWidth and clientLeft include padding.
                    if single_line_input {
                        (
                            layout.content_box_width().max(0.0),
                            (layout.size.height - layout.border.top - layout.border.bottom)
                                .max(0.0),
                            layout.border.top,
                            layout.border.left + layout.padding.left,
                        )
                    } else {
                        (
                            (layout.size.width - layout.border.left - layout.border.right).max(0.0),
                            (layout.size.height - layout.border.top - layout.border.bottom)
                                .max(0.0),
                            layout.border.top,
                            layout.border.left,
                        )
                    }
                }
            };
            // A text input scrolls its own text independently of any block scroller:
            // `scrollLeft` reads the editor's offset, and the text's overflow past the
            // content box is what `scrollLeft` clamps against.
            let mut scroll_left = node.scroll_offset().x;
            if let Some(input) = node
                .element_data()
                .and_then(|element| element.text_input_data())
                .filter(|input| !input.is_multiline)
            {
                let max_x = input
                    .max_scroll_offset(layout.content_box_width(), layout.content_box_height());
                scroll_left = f64::from(input.scroll_offset);
                scroll_width = max_x;
                // Only real overflow may fire a `scroll` event for a `scrollLeft` write.
                overflows_x = max_x > 0.0;
            }
            Some(ScrollInfo {
                scroll_top: node.scroll_offset().y,
                scroll_left,
                scroll_width: scroll_width as f64,
                scroll_height: scroll_height as f64,
                client_width: client_width as f64,
                client_height: client_height as f64,
                client_top: client_top as f64,
                client_left: client_left as f64,
                content_width: (layout.size.width
                    - layout.border.left
                    - layout.border.right
                    - layout.padding.left
                    - layout.padding.right)
                    .max(0.0) as f64,
                content_height: (layout.size.height
                    - layout.border.top
                    - layout.border.bottom
                    - layout.padding.top
                    - layout.padding.bottom)
                    .max(0.0) as f64,
                has_box,
                overflows_x,
                overflows_y,
                user_scrollable_x,
                user_scrollable_y,
                stop_scroll_chain_x,
                stop_scroll_chain_y,
            })
        }));
        info_result.unwrap_or(None)
    }

    #[wasm_bindgen(
        js_name = "setNodeScrollOffset",
        unchecked_return_type = "KsScrollOffset | null"
    )]
    pub fn set_node_scroll_offset(&self, node_id: u32, x: f64, y: f64) -> Result<JsValue, JsError> {
        match self.write_scroll_offset(node_id, x, y) {
            Some(o) => serde_wasm_bindgen::to_value(&o).map_err(|e| JsError::new(&e.to_string())),
            None => Ok(JsValue::NULL),
        }
    }

    pub(crate) fn write_scroll_offset(&self, node_id: u32, x: f64, y: f64) -> Option<ScrollOffset> {
        let node_id = self.resolve_node_id(node_id)?;
        let mut doc = self.doc.try_borrow_mut().ok()?;
        let result = panic::catch_unwind(panic::AssertUnwindSafe(|| {
            let node = doc.get_node_mut(node_id)?;
            if !has_layout_data(node) {
                return None;
            }
            let layout = node.final_layout();
            let scroll_width = layout.scroll_width() as f64;
            let scroll_height = layout.scroll_height() as f64;
            let clamped_y = y.clamp(0.0, scroll_height.max(0.0));
            // A text input's `scrollLeft` is the offset of its own text, clamped to the
            // text's overflow past the content box, not to the element's block scroll range.
            let text_max_x =
                node.element_data()
                    .and_then(|element| element.text_input_data())
                    .filter(|input| !input.is_multiline)
                    .map(|input| {
                        f64::from(input.max_scroll_offset(
                            layout.content_box_width(),
                            layout.content_box_height(),
                        ))
                    });
            let clamped_x = match text_max_x {
                Some(max_x) => {
                    if x.is_finite() {
                        x.clamp(0.0, max_x)
                    } else {
                        0.0
                    }
                }
                None => x.clamp(0.0, scroll_width.max(0.0)),
            };
            let previous_y = node.scroll_offset().y;
            if let Some(input) = node
                .element_data_mut()
                .and_then(|element| element.text_input_data_mut())
            {
                // Only a single-line input's horizontal offset lives in the editor;
                // a `<textarea>`'s `scrollLeft` must not overwrite its vertical scroll.
                if !input.is_multiline {
                    input.scroll_offset = clamped_x as f32;
                }
            }
            node.scroll_offset_mut().x = clamped_x;
            node.scroll_offset_mut().y = clamped_y;
            doc.note_boxes_moved(&[node_id]);
            doc.note_inner_scroll(clamped_y - previous_y);
            Some(ScrollOffset {
                x: clamped_x,
                y: clamped_y,
            })
        }));
        let offset = result.unwrap_or(None);
        drop(doc);
        if offset.is_some() {
            self.apply_sticky(false);
        }
        offset
    }

    #[wasm_bindgen(js_name = "scrollNodeBy")]
    pub fn scroll_node_by(&self, node_id: u32, dx: f64, dy: f64) -> bool {
        self.ensure_layout();
        let Some(node_id) = self.resolve_node_id(node_id) else {
            return false;
        };
        let mut doc = match self.doc.try_borrow_mut() {
            Ok(d) => d,
            Err(_) => return false,
        };
        let res = panic::catch_unwind(panic::AssertUnwindSafe(|| {
            doc.scroll_node_by_has_changed(node_id, -dx, -dy)
        }));
        drop(doc);
        let scrolled = res.unwrap_or(false);
        if scrolled {
            self.apply_sticky(false);
        }
        scrolled
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::query_selector_id;

    fn document(html: &str) -> DomHandle {
        let dom = DomHandle::new(html, "https://test.example/");
        dom.set_viewport(800, 600);
        dom.resolve_layout();
        dom
    }

    fn scroll_info(dom: &DomHandle, selector: &str) -> ScrollInfo {
        dom.read_scroll_info(query_selector_id(dom, selector))
            .unwrap_or_else(|| panic!("{selector} has scroll info"))
    }

    #[test]
    fn a_single_line_input_reports_its_content_box_as_the_client_box() {
        let dom = document(
            r#"<!DOCTYPE html><body style="margin:0">
            <input id="i" style="appearance:none;height:200px;width:300px;
                   border-width:10px 20px;border-style:solid;padding:2px;
                   box-sizing:content-box"></body>"#,
        );
        let info = scroll_info(&dom, "#i");
        assert_eq!((info.client_width, info.client_height), (300.0, 204.0));
        assert_eq!((info.client_left, info.client_top), (22.0, 10.0));
    }

    #[test]
    fn a_textarea_keeps_its_padding_box_as_the_client_box() {
        let dom = document(
            r#"<!DOCTYPE html><body style="margin:0">
            <textarea id="t" style="appearance:none;height:200px;width:300px;
                   border-width:10px 20px;border-style:solid;padding:2px;
                   box-sizing:content-box"></textarea></body>"#,
        );
        let info = scroll_info(&dom, "#t");
        assert_eq!((info.client_width, info.client_height), (304.0, 204.0));
        assert_eq!((info.client_left, info.client_top), (20.0, 10.0));
    }
}
