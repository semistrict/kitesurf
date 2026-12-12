// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

//! Stripped `<canvas>` 2D API on `DomHandle` (no server-side pixel rasterization).

use std::panic;
use std::sync::Arc;

use blitz_dom::local_name;
use wasm_bindgen::prelude::*;

use crate::DomHandle;

#[wasm_bindgen]
impl DomHandle {
    #[wasm_bindgen(js_name = "setCanvasPixels")]
    pub fn set_canvas_pixels(&self, node_id: u32, width: u32, height: u32, rgba: &[u8]) -> i32 {
        if width == 0
            || height == 0
            || width > crate::paint::canvas2d::MAX_CANVAS_DIM
            || height > crate::paint::canvas2d::MAX_CANVAS_DIM
        {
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
        let rc = doc.kitesurf_set_canvas_image(internal_id, width, height, Arc::new(rgba.to_vec()));
        drop(doc);
        if rc == 1 {
            self.layout_dirty.set(true);
        }
        rc
    }

    #[wasm_bindgen(js_name = "clearCanvasPixels")]
    pub fn clear_canvas_pixels(&self, node_id: u32) {
        let internal_id = self.resolve_node_id(node_id);
        if let Ok(mut d) = self.doc.try_borrow_mut() {
            if let Some(internal_id) = internal_id {
                d.kitesurf_clear_canvas_image(internal_id);
                drop(d);
                self.layout_dirty.set(true);
            }
        }
        if let Ok(mut reg) = self.canvas2d.try_borrow_mut() {
            reg.release(node_id);
        }
    }

    #[wasm_bindgen(
        js_name = "canvasSourceInfo",
        unchecked_return_type = "{ kind: \"canvas\" | \"img\"; src: string } | null"
    )]
    pub fn canvas_source_info(&self, node_id: u32) -> Result<JsValue, JsError> {
        let Some(internal_id) = self.resolve_node_id(node_id) else {
            return Ok(JsValue::NULL);
        };
        let doc = match self.doc.try_borrow() {
            Ok(doc) => doc,
            Err(_) => return Ok(JsValue::NULL),
        };
        let Some(element) = doc
            .get_node(internal_id)
            .and_then(|node| node.element_data())
        else {
            return Ok(JsValue::NULL);
        };
        let kind = if element
            .name
            .local
            .eq_ignore_ascii_case(&local_name!("canvas"))
        {
            "canvas"
        } else if element.name.local.eq_ignore_ascii_case(&local_name!("img")) {
            "img"
        } else {
            return Ok(JsValue::NULL);
        };
        #[derive(serde::Serialize)]
        struct SourceInfo<'a> {
            kind: &'static str,
            src: &'a str,
        }
        let src = element
            .attrs
            .iter()
            .find(|attribute| {
                attribute
                    .name
                    .local
                    .eq_ignore_ascii_case(&local_name!("src"))
            })
            .map(|attribute| attribute.value.as_str())
            .unwrap_or("");
        let result = serde_wasm_bindgen::to_value(&SourceInfo { kind, src })
            .map_err(|error| JsError::new(&error.to_string()));
        drop(doc);
        result
    }

    #[wasm_bindgen(js_name = "canvasApplyOps")]
    pub fn canvas_apply_ops(&self, node_id: u32, ops_json: &str) -> i32 {
        let mut reg = match self.canvas2d.try_borrow_mut() {
            Ok(r) => r,
            Err(_) => return -2,
        };
        reg.apply_ops(node_id, ops_json)
    }

    #[wasm_bindgen(js_name = "canvasFlush")]
    pub fn canvas_flush(&self, _node_id: u32) -> i32 {
        2
    }

    #[wasm_bindgen(js_name = "canvasPutImageData")]
    pub fn canvas_put_image_data(
        &self,
        _node_id: u32,
        _dx: f64,
        _dy: f64,
        _width: u32,
        _height: u32,
        _rgba: Vec<u8>,
    ) -> i32 {
        0
    }

    #[wasm_bindgen(js_name = "canvasGetImageData")]
    pub fn canvas_get_image_data(
        &self,
        _node_id: u32,
        _sx: i32,
        _sy: i32,
        sw: u32,
        sh: u32,
    ) -> Vec<u8> {
        if sw == 0 || sh == 0 || sw > 4096 || sh > 4096 {
            return Vec::new();
        }
        vec![0u8; (sw as usize) * (sh as usize) * 4]
    }

    #[wasm_bindgen(js_name = "canvasEncodePng")]
    pub fn canvas_encode_png(&self, _node_id: u32) -> Vec<u8> {
        Vec::new()
    }

    #[wasm_bindgen(js_name = "canvasIsOriginClean")]
    pub fn canvas_is_origin_clean(&self, node_id: u32) -> bool {
        self.canvas2d
            .try_borrow()
            .is_ok_and(|reg| reg.is_origin_clean(node_id))
    }

    #[wasm_bindgen(js_name = "canvasIsPointInPath")]
    pub fn canvas_is_point_in_path(&self, _node_id: u32, _x: f64, _y: f64, _even_odd: bool) -> bool {
        false
    }

    #[wasm_bindgen(js_name = "canvasIsPointInStroke")]
    pub fn canvas_is_point_in_stroke(&self, _node_id: u32, _x: f64, _y: f64) -> bool {
        false
    }

    #[wasm_bindgen(js_name = "canvasSerializeColor")]
    pub fn canvas_serialize_color(&self, css: &str) -> String {
        crate::paint::canvas2d::serialize_css_color(css).unwrap_or_default()
    }

    #[wasm_bindgen(js_name = "canvasMeasureText")]
    #[allow(
        clippy::too_many_arguments,
        reason = "The wasm ABI exposes the text metrics options as flat arguments."
    )]
    pub fn canvas_measure_text(
        &self,
        text: &str,
        font: &str,
        letter_spacing: Option<String>,
        word_spacing: Option<String>,
        align: Option<String>,
        lang: Option<String>,
        kerning: Option<String>,
    ) -> String {
        panic::catch_unwind(panic::AssertUnwindSafe(|| {
            crate::paint::canvas2d::measure_text_styled(
                text,
                font,
                letter_spacing,
                word_spacing,
                align,
                lang,
                kerning,
            )
        }))
        .unwrap_or_else(|_| "{\"width\":0}".to_string())
    }
}
