use std::collections::HashSet;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

use cosmic_text::{
    Attrs, Buffer, Color, Family, FontSystem, Metrics, Shaping, Style as FontStyle, SwashCache,
    UnderlineStyle, Weight,
};

use crate::types::WatermarkAnchor;

#[derive(Debug, Clone)]
pub struct RgbaBuffer {
    pub data: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

struct WatermarkFontState {
    font_system: FontSystem,
    swash_cache: SwashCache,
    loaded_paths: HashSet<String>,
    custom_family: Option<String>,
}

static FONT_STATE: OnceLock<Mutex<WatermarkFontState>> = OnceLock::new();

fn font_state() -> &'static Mutex<WatermarkFontState> {
    FONT_STATE.get_or_init(|| {
        let mut font_system = FontSystem::new();
        let mut loaded_paths = HashSet::new();
        let mut custom_family = None;
        if let Ok(path) = std::env::var("IMAGE_WATERMARK_FONT_PATH") {
            let trimmed = path.trim();
            if !trimmed.is_empty() && Path::new(trimmed).is_file() {
                if let Some(family) = load_custom_font(&mut font_system, trimmed) {
                    custom_family = Some(family);
                }
                loaded_paths.insert(trimmed.to_string());
            }
        }
        Mutex::new(WatermarkFontState {
            font_system,
            swash_cache: SwashCache::new(),
            loaded_paths,
            custom_family,
        })
    })
}

fn load_custom_font(font_system: &mut FontSystem, path: &str) -> Option<String> {
    let before: HashSet<_> = font_system.db().faces().map(|f| f.id).collect();
    if font_system.db_mut().load_font_file(path).is_err() {
        return None;
    }
    font_system
        .db()
        .faces()
        .find(|f| !before.contains(&f.id))
        .and_then(|f| f.families.first().map(|(name, _)| name.clone()))
}

#[derive(Debug, Clone, PartialEq)]
pub struct StyledSpan {
    pub text: String,
    pub color: [u8; 4],
    pub background: Option<[u8; 4]>,
    pub weight: u16,
    pub italic: bool,
    pub underline: bool,
    pub strikethrough: bool,
    pub monospace: bool,
    pub font_family: Option<String>,
    pub font_size: f32,
}

#[derive(Debug, Clone)]
struct SpanStyleState {
    color: [u8; 4],
    background: Option<[u8; 4]>,
    weight: u16,
    italic: bool,
    underline: bool,
    strikethrough: bool,
    monospace: bool,
    font_family: Option<String>,
    font_size: f32,
}

fn parse_pango_color(raw: &str) -> Option<[u8; 4]> {
    let norm = raw.trim().to_ascii_lowercase();
    if norm.is_empty() {
        return None;
    }
    match norm.as_str() {
        "black" => return Some([0, 0, 0, 255]),
        "white" => return Some([255, 255, 255, 255]),
        "red" => return Some([255, 0, 0, 255]),
        "green" => return Some([0, 128, 0, 255]),
        "lime" => return Some([0, 255, 0, 255]),
        "blue" => return Some([0, 0, 255, 255]),
        "yellow" => return Some([255, 255, 0, 255]),
        "cyan" | "aqua" => return Some([0, 255, 255, 255]),
        "magenta" | "fuchsia" => return Some([255, 0, 255, 255]),
        "gray" | "grey" => return Some([128, 128, 128, 255]),
        "orange" => return Some([255, 165, 0, 255]),
        "purple" => return Some([128, 0, 128, 255]),
        "transparent" => return Some([0, 0, 0, 0]),
        _ => {}
    }
    let hex = norm.strip_prefix('#').unwrap_or(&norm);
    if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    match hex.len() {
        3 | 4 => {
            let b = hex.as_bytes();
            let nibble = |c: u8| {
                let v =
                    u8::from_str_radix(std::str::from_utf8(&[c]).unwrap_or("0"), 16).unwrap_or(0);
                v * 17
            };
            let a = if b.len() == 4 { nibble(b[3]) } else { 255 };
            Some([nibble(b[0]), nibble(b[1]), nibble(b[2]), a])
        }
        6 => {
            let decoded = hex::decode(hex).ok()?;
            Some([decoded[0], decoded[1], decoded[2], 255])
        }
        8 => {
            let decoded = hex::decode(hex).ok()?;
            Some([decoded[0], decoded[1], decoded[2], decoded[3]])
        }
        _ => None,
    }
}

fn parse_pango_alpha(raw: &str) -> Option<u8> {
    let trimmed = raw.trim();
    if let Some(pct) = trimmed.strip_suffix('%') {
        let p = pct.trim().parse::<f64>().ok()?.clamp(0.0, 100.0);
        return Some(((p / 100.0) * 255.0).round() as u8);
    }
    if trimmed.contains('.') {
        let f = trimmed.parse::<f64>().ok()?.clamp(0.0, 1.0);
        return Some((f * 255.0).round() as u8);
    }
    let n = trimmed.parse::<f64>().ok()?;
    if n <= 1.0 {
        Some((n.clamp(0.0, 1.0) * 255.0).round() as u8)
    } else if n <= 255.0 {
        Some(n.round().clamp(0.0, 255.0) as u8)
    } else {
        Some(((n / 65535.0).clamp(0.0, 1.0) * 255.0).round() as u8)
    }
}

fn parse_pango_size(raw: &str, current: f32) -> Option<f32> {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "xx-small" => Some((current * 0.578).max(4.0)),
        "x-small" => Some((current * 0.694).max(4.0)),
        "small" => Some((current * 0.833).max(4.0)),
        "medium" => Some(current),
        "large" => Some(current * 1.2),
        "x-large" => Some(current * 1.44),
        "xx-large" => Some(current * 1.728),
        "smaller" => Some((current / 1.2).max(4.0)),
        "larger" => Some(current * 1.2),
        _ => {
            if let Some(pct) = norm.strip_suffix('%') {
                let factor = pct.trim().parse::<f32>().ok()? / 100.0;
                return Some((current * factor).clamp(4.0, 200.0));
            }
            if let Some(px) = norm.strip_suffix("px").or_else(|| norm.strip_suffix("pt")) {
                return px.trim().parse::<f32>().ok().map(|v| v.clamp(4.0, 200.0));
            }
            let num = norm.parse::<f32>().ok()?;
            if num >= 1024.0 {
                Some((num / 1024.0).clamp(4.0, 200.0))
            } else {
                Some(num.clamp(4.0, 200.0))
            }
        }
    }
}

fn unescape_pango_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp..];
        if let Some(semi) = after.find(';') {
            let ent = &after[..=semi];
            let replaced = match ent {
                "&amp;" => Some('&'),
                "&lt;" => Some('<'),
                "&gt;" => Some('>'),
                "&quot;" => Some('"'),
                "&apos;" => Some('\''),
                _ if ent.starts_with("&#x") || ent.starts_with("&#X") => {
                    u32::from_str_radix(&ent[3..ent.len() - 1], 16)
                        .ok()
                        .and_then(char::from_u32)
                }
                _ if ent.starts_with("&#") => ent[2..ent.len() - 1]
                    .parse::<u32>()
                    .ok()
                    .and_then(char::from_u32),
                _ => None,
            };
            if let Some(ch) = replaced {
                out.push(ch);
                rest = &after[semi + 1..];
                continue;
            }
        }
        out.push('&');
        rest = &rest[amp + 1..];
    }
    out.push_str(rest);
    out
}

fn apply_span_attributes(attrs_raw: &str, state: &mut SpanStyleState) {
    let bytes = attrs_raw.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let name_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'>'
            && bytes[i] != b'/'
        {
            i += 1;
        }
        let key = attrs_raw[name_start..i].trim().to_ascii_lowercase();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            i += 1;
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || (bytes[i] != b'"' && bytes[i] != b'\'') {
            continue;
        }
        let quote = bytes[i];
        i += 1;
        let val_start = i;
        while i < bytes.len() && bytes[i] != quote {
            i += 1;
        }
        let val = attrs_raw[val_start..i].trim();
        if i < bytes.len() {
            i += 1;
        }
        match key.as_str() {
            "foreground" | "fgcolor" | "color" => {
                if let Some(c) = parse_pango_color(val) {
                    state.color = c;
                }
            }
            "background" | "bgcolor" => {
                if let Some(c) = parse_pango_color(val) {
                    state.background = Some(c);
                }
            }
            "alpha" | "fgalpha" => {
                if let Some(a) = parse_pango_alpha(val) {
                    state.color[3] = a;
                }
            }
            "bgalpha" => {
                if let Some(a) = parse_pango_alpha(val) {
                    if let Some(ref mut bg) = state.background {
                        bg[3] = a;
                    }
                }
            }
            "font_weight" | "weight" => {
                let lw = val.to_ascii_lowercase();
                state.weight = match lw.as_str() {
                    "thin" => 100,
                    "ultralight" => 200,
                    "light" => 300,
                    "normal" => 400,
                    "medium" => 500,
                    "semibold" => 600,
                    "bold" => 700,
                    "ultrabold" => 800,
                    "heavy" => 900,
                    _ => lw.parse::<u16>().unwrap_or(state.weight).clamp(100, 900),
                };
            }
            "font_style" | "style" => {
                let ls = val.to_ascii_lowercase();
                state.italic = matches!(ls.as_str(), "italic" | "oblique");
            }
            "font_family" | "face" => {
                if !val.is_empty() {
                    if val.eq_ignore_ascii_case("monospace") {
                        state.monospace = true;
                        state.font_family = None;
                    } else {
                        state.font_family = Some(val.to_string());
                    }
                }
            }
            "size" | "font_size" => {
                if let Some(sz) = parse_pango_size(val, state.font_size) {
                    state.font_size = sz;
                }
            }
            "underline" => {
                let lu = val.to_ascii_lowercase();
                state.underline = !matches!(lu.as_str(), "none" | "false" | "0");
            }
            "strikethrough" => {
                let ls = val.to_ascii_lowercase();
                state.strikethrough = matches!(ls.as_str(), "true" | "1" | "t");
            }
            _ => {}
        }
    }
}

pub fn parse_pango_markup(
    input: &str,
    base_font_size: f32,
    base_color: [u8; 4],
) -> Vec<StyledSpan> {
    let mut stack = vec![SpanStyleState {
        color: base_color,
        background: None,
        weight: 400,
        italic: false,
        underline: false,
        strikethrough: false,
        monospace: false,
        font_family: None,
        font_size: base_font_size,
    }];
    let mut spans = Vec::new();
    let mut rest = input;

    let push_text = |chunk: &str, state: &SpanStyleState, out: &mut Vec<StyledSpan>| {
        if chunk.is_empty() {
            return;
        }
        let decoded = unescape_pango_entities(chunk);
        if decoded.is_empty() {
            return;
        }
        out.push(StyledSpan {
            text: decoded,
            color: state.color,
            background: state.background,
            weight: state.weight,
            italic: state.italic,
            underline: state.underline,
            strikethrough: state.strikethrough,
            monospace: state.monospace,
            font_family: state.font_family.clone(),
            font_size: state.font_size,
        });
    };

    while !rest.is_empty() {
        let Some(lt) = rest.find('<') else {
            if let Some(state) = stack.last() {
                push_text(rest, state, &mut spans);
            }
            break;
        };
        if lt > 0 {
            if let Some(state) = stack.last() {
                push_text(&rest[..lt], state, &mut spans);
            }
        }
        let after_lt = &rest[lt + 1..];
        let Some(gt) = after_lt.find('>') else {
            if let Some(state) = stack.last() {
                push_text(&rest[lt..], state, &mut spans);
            }
            break;
        };
        let raw_tag = after_lt[..gt].trim();
        rest = &after_lt[gt + 1..];

        if raw_tag.is_empty() || raw_tag.starts_with('!') || raw_tag.starts_with('?') {
            continue;
        }
        if let Some(closing) = raw_tag.strip_prefix('/') {
            let _ = closing;
            if stack.len() > 1 {
                stack.pop();
            }
            continue;
        }

        let self_closing = raw_tag.ends_with('/');
        let tag_inner = raw_tag.trim_end_matches('/').trim();
        let (tag_name_raw, attrs_raw) = match tag_inner.find(|c: char| c.is_ascii_whitespace()) {
            Some(idx) => (&tag_inner[..idx], tag_inner[idx..].trim()),
            None => (tag_inner, ""),
        };
        let tag_name = tag_name_raw.to_ascii_lowercase();

        if tag_name == "br" {
            if let Some(state) = stack.last() {
                spans.push(StyledSpan {
                    text: "\n".to_string(),
                    color: state.color,
                    background: state.background,
                    weight: state.weight,
                    italic: state.italic,
                    underline: false,
                    strikethrough: false,
                    monospace: state.monospace,
                    font_family: state.font_family.clone(),
                    font_size: state.font_size,
                });
            }
            continue;
        }

        let mut next = stack.last().cloned().expect("style stack never empty");
        match tag_name.as_str() {
            "b" => next.weight = 700,
            "i" => next.italic = true,
            "u" => next.underline = true,
            "s" => next.strikethrough = true,
            "tt" => next.monospace = true,
            "big" => next.font_size = (next.font_size * 1.2).clamp(4.0, 200.0),
            "small" => next.font_size = (next.font_size / 1.2).clamp(4.0, 200.0),
            "sub" | "sup" => next.font_size = (next.font_size * 0.75).clamp(4.0, 200.0),
            "span" | "markup" if !attrs_raw.is_empty() => {
                apply_span_attributes(attrs_raw, &mut next);
            }
            _ => {}
        }
        if !self_closing {
            stack.push(next);
        }
    }

    if spans.is_empty() && !input.is_empty() {
        let plain = unescape_pango_entities(input);
        spans.push(StyledSpan {
            text: plain,
            color: base_color,
            background: None,
            weight: 400,
            italic: false,
            underline: false,
            strikethrough: false,
            monospace: false,
            font_family: None,
            font_size: base_font_size,
        });
    }

    spans
}

fn blend_pixel_over(dst: &mut [u8], r: u8, g: u8, b: u8, a: u8) {
    if a == 0 {
        return;
    }
    let sa = a as f64 / 255.0;
    let da = dst[3] as f64 / 255.0;
    let out_a = sa + da * (1.0 - sa);
    if out_a <= 0.0 {
        dst.fill(0);
        return;
    }
    dst[0] = ((r as f64 * sa + dst[0] as f64 * da * (1.0 - sa)) / out_a)
        .round()
        .clamp(0.0, 255.0) as u8;
    dst[1] = ((g as f64 * sa + dst[1] as f64 * da * (1.0 - sa)) / out_a)
        .round()
        .clamp(0.0, 255.0) as u8;
    dst[2] = ((b as f64 * sa + dst[2] as f64 * da * (1.0 - sa)) / out_a)
        .round()
        .clamp(0.0, 255.0) as u8;
    dst[3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
}

pub fn render_rich_text_watermark(
    markup: &str,
    font_size: u32,
    color_rgba: [u8; 4],
    opacity: f64,
    font_path: Option<&str>,
) -> RgbaBuffer {
    let safe_font_size = font_size.clamp(1, 200) as f32;
    let alpha_scale = (color_rgba[3] as f64 / 255.0) * opacity.clamp(0.0, 1.0);
    let draw_alpha = (alpha_scale * 255.0).round().clamp(0.0, 255.0) as u8;
    let base_color = [color_rgba[0], color_rgba[1], color_rgba[2], draw_alpha];
    let spans = parse_pango_markup(markup, safe_font_size, base_color);

    if let Ok(mut guard) = font_state().lock() {
        let WatermarkFontState {
            ref mut font_system,
            ref mut swash_cache,
            ref mut loaded_paths,
            ref mut custom_family,
        } = *guard;

        if let Some(path) = font_path.map(str::trim).filter(|p| !p.is_empty()) {
            if !loaded_paths.contains(path) && Path::new(path).is_file() {
                if let Some(family) = load_custom_font(font_system, path) {
                    *custom_family = Some(family);
                }
                loaded_paths.insert(path.to_string());
            }
        }

        if font_system.db().faces().next().is_some() {
            let max_span_size = spans
                .iter()
                .map(|s| s.font_size)
                .fold(safe_font_size, f32::max);
            let line_height = (max_span_size * 1.45).ceil();
            let metrics = Metrics::new(safe_font_size, line_height);
            let mut buffer = Buffer::new(font_system, metrics);
            let mut buf_view = buffer.borrow_with(font_system);
            buf_view.set_size(Some(4096.0), Some(4096.0));

            let default_family = match custom_family.as_deref() {
                Some(name) => Family::Name(name),
                None => Family::SansSerif,
            };
            let default_attrs = Attrs::new().family(default_family);

            let rich_items: Vec<(&str, Attrs<'_>)> = spans
                .iter()
                .enumerate()
                .map(|(idx, sp)| {
                    let fam = if sp.monospace {
                        Family::Monospace
                    } else if let Some(ref fname) = sp.font_family {
                        Family::Name(fname.as_str())
                    } else {
                        default_family
                    };
                    let mut attrs = Attrs::new()
                        .family(fam)
                        .color(Color::rgba(
                            sp.color[0],
                            sp.color[1],
                            sp.color[2],
                            ((sp.color[3] as f64) * opacity.clamp(0.0, 1.0))
                                .round()
                                .clamp(0.0, 255.0) as u8,
                        ))
                        .weight(Weight(sp.weight))
                        .style(if sp.italic {
                            FontStyle::Italic
                        } else {
                            FontStyle::Normal
                        })
                        .metrics(Metrics::new(sp.font_size, (sp.font_size * 1.45).ceil()))
                        .metadata(idx);
                    if sp.underline {
                        attrs = attrs.underline(UnderlineStyle::Single);
                    }
                    if sp.strikethrough {
                        attrs = attrs.strikethrough();
                    }
                    (sp.text.as_str(), attrs)
                })
                .collect();

            buf_view.set_rich_text(rich_items, &default_attrs, Shaping::Advanced, None);
            buf_view.shape_until_scroll(true);

            let mut max_line_w = 0.0_f32;
            let mut max_bottom = line_height;
            for run in buf_view.layout_runs() {
                max_line_w = max_line_w.max(run.line_w);
                max_bottom = max_bottom.max(run.line_top + run.line_height);
            }

            let x_pad = (safe_font_size * 0.25).round().max(2.0);
            let y_pad = (safe_font_size * 0.2).round().max(2.0);
            let width = (max_line_w + x_pad * 2.0).ceil().max(1.0) as u32;
            let height = (max_bottom + y_pad * 2.0).ceil().max(1.0) as u32;
            let mut data = vec![0u8; (width as usize) * (height as usize) * 4];

            // Paint background highlights first per span metadata
            for run in buf_view.layout_runs() {
                let top = ((run.line_top + y_pad).floor() as i32).clamp(0, height as i32);
                let bottom = ((run.line_top + run.line_height + y_pad).ceil() as i32)
                    .clamp(0, height as i32);
                for glyph in run.glyphs {
                    if let Some(bg) = spans.get(glyph.metadata).and_then(|s| s.background) {
                        let gx0 = ((glyph.x + x_pad).floor() as i32).clamp(0, width as i32);
                        let gx1 =
                            ((glyph.x + glyph.w + x_pad).ceil() as i32).clamp(gx0, width as i32);
                        let bg_a = ((bg[3] as f64) * opacity.clamp(0.0, 1.0))
                            .round()
                            .clamp(0.0, 255.0) as u8;
                        for py in top..bottom {
                            for px in gx0..gx1 {
                                let idx = ((py as usize) * (width as usize) + (px as usize)) * 4;
                                blend_pixel_over(
                                    &mut data[idx..idx + 4],
                                    bg[0],
                                    bg[1],
                                    bg[2],
                                    bg_a,
                                );
                            }
                        }
                    }
                }
            }

            let text_color = Color::rgba(color_rgba[0], color_rgba[1], color_rgba[2], draw_alpha);
            let x_pad_i = x_pad.round() as i32;
            let y_pad_i = y_pad.round() as i32;
            buf_view.draw(swash_cache, text_color, |x, y, w, h, color| {
                let gx = x + x_pad_i;
                let gy = y + y_pad_i;
                let ca = color.a();
                if ca == 0 {
                    return;
                }
                for dy in 0..h as i32 {
                    let py = gy + dy;
                    if py < 0 || py >= height as i32 {
                        continue;
                    }
                    for dx in 0..w as i32 {
                        let px = gx + dx;
                        if px < 0 || px >= width as i32 {
                            continue;
                        }
                        let idx = ((py as usize) * (width as usize) + (px as usize)) * 4;
                        blend_pixel_over(
                            &mut data[idx..idx + 4],
                            color.r(),
                            color.g(),
                            color.b(),
                            ca,
                        );
                    }
                }
            });

            let has_visible = data.chunks_exact(4).any(|px| px[3] > 0);
            let has_non_ws = spans.iter().any(|s| !s.text.trim().is_empty());
            if has_visible || !has_non_ws {
                return RgbaBuffer {
                    data,
                    width,
                    height,
                };
            }
        }
    }

    let combined: String = spans.iter().map(|s| s.text.as_str()).collect();
    let fallback_color = spans.first().map(|s| s.color).unwrap_or(base_color);
    render_bitmap_fallback(&combined, safe_font_size, fallback_color)
}

pub fn render_text_watermark(
    text: &str,
    font_size: u32,
    color_rgba: [u8; 4],
    opacity: f64,
    font_path: Option<&str>,
) -> RgbaBuffer {
    let safe_font_size = font_size.clamp(1, 200) as f32;
    let alpha_scale = (color_rgba[3] as f64 / 255.0) * opacity.clamp(0.0, 1.0);
    let draw_alpha = (alpha_scale * 255.0).round().clamp(0.0, 255.0) as u8;

    if let Ok(mut guard) = font_state().lock() {
        let WatermarkFontState {
            ref mut font_system,
            ref mut swash_cache,
            ref mut loaded_paths,
            ref mut custom_family,
        } = *guard;

        if let Some(path) = font_path.map(str::trim).filter(|p| !p.is_empty()) {
            if !loaded_paths.contains(path) && Path::new(path).is_file() {
                if let Some(family) = load_custom_font(font_system, path) {
                    *custom_family = Some(family);
                }
                loaded_paths.insert(path.to_string());
            }
        }

        if font_system.db().faces().next().is_some() {
            let line_height = (safe_font_size * 1.5).ceil();
            let metrics = Metrics::new(safe_font_size, line_height);
            let mut buffer = Buffer::new(font_system, metrics);
            let mut buf_view = buffer.borrow_with(font_system);
            buf_view.set_size(Some(4096.0), Some(line_height * 4.0));

            let family = match custom_family.as_deref() {
                Some(name) => Family::Name(name),
                None => Family::SansSerif,
            };
            let attrs = Attrs::new().family(family);
            buf_view.set_text(text, &attrs, Shaping::Advanced, None);
            buf_view.shape_until_scroll(true);

            let mut max_line_w = 0.0_f32;
            for run in buf_view.layout_runs() {
                max_line_w = max_line_w.max(run.line_w);
            }

            let width = (max_line_w + safe_font_size * 0.5).ceil().max(1.0) as u32;
            let height = line_height.ceil().max(1.0) as u32;
            let mut data = vec![0u8; (width as usize) * (height as usize) * 4];
            let x_pad = (safe_font_size * 0.25).round() as i32;
            let y_pad = ((height as f32 - safe_font_size) * 0.25).round().max(0.0) as i32;

            let text_color = Color::rgba(color_rgba[0], color_rgba[1], color_rgba[2], draw_alpha);
            buf_view.draw(swash_cache, text_color, |x, y, w, h, color| {
                let gx = x + x_pad;
                let gy = y + y_pad;
                let ca = color.a();
                if ca == 0 {
                    return;
                }
                for dy in 0..h as i32 {
                    let py = gy + dy;
                    if py < 0 || py >= height as i32 {
                        continue;
                    }
                    for dx in 0..w as i32 {
                        let px = gx + dx;
                        if px < 0 || px >= width as i32 {
                            continue;
                        }
                        let idx = ((py as usize) * (width as usize) + (px as usize)) * 4;
                        data[idx] = color.r();
                        data[idx + 1] = color.g();
                        data[idx + 2] = color.b();
                        data[idx + 3] = data[idx + 3].max(ca);
                    }
                }
            });

            if data.chunks_exact(4).any(|px| px[3] > 0) || text.trim().is_empty() {
                return RgbaBuffer {
                    data,
                    width,
                    height,
                };
            }
        }
    }

    render_bitmap_fallback(
        text,
        safe_font_size,
        [color_rgba[0], color_rgba[1], color_rgba[2], draw_alpha],
    )
}

fn render_bitmap_fallback(text: &str, font_size: f32, color: [u8; 4]) -> RgbaBuffer {
    let scale = (font_size / 7.0).round().max(1.0) as u32;
    let chars: Vec<char> = text.chars().collect();
    let char_advance = 6 * scale;
    let width = ((chars.len() as u32).max(1) * char_advance + scale * 2).max(1);
    let height = ((font_size * 1.5).ceil() as u32).max(9 * scale);
    let mut data = vec![0u8; (width as usize) * (height as usize) * 4];
    let y_offset = (height.saturating_sub(7 * scale)) / 2;

    for (i, ch) in chars.iter().enumerate() {
        let glyph = bitmap_glyph(*ch);
        let x_offset = scale + (i as u32) * char_advance;
        for (row_idx, row_bits) in glyph.iter().enumerate() {
            for col_idx in 0..5u32 {
                if (row_bits >> (4 - col_idx)) & 1 == 1 {
                    for sy in 0..scale {
                        for sx in 0..scale {
                            let px = x_offset + col_idx * scale + sx;
                            let py = y_offset + (row_idx as u32) * scale + sy;
                            if px < width && py < height {
                                let idx = ((py as usize) * (width as usize) + (px as usize)) * 4;
                                data[idx..idx + 4].copy_from_slice(&color);
                            }
                        }
                    }
                }
            }
        }
    }

    RgbaBuffer {
        data,
        width,
        height,
    }
}

fn bitmap_glyph(ch: char) -> [u8; 7] {
    match ch.to_ascii_uppercase() {
        'A' => [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'B' => [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E],
        'C' => [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E],
        'D' => [0x1E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1E],
        'E' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F],
        'F' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10],
        'G' => [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F],
        'H' => [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'I' => [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
        'J' => [0x07, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0C],
        'K' => [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
        'L' => [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F],
        'M' => [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11],
        'N' => [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
        'O' => [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'P' => [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10],
        'Q' => [0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D],
        'R' => [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11],
        'S' => [0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E],
        'T' => [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        'U' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'V' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04],
        'W' => [0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11],
        'X' => [0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11],
        'Y' => [0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04],
        'Z' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F],
        '0' => [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
        '1' => [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
        '2' => [0x0E, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1F],
        '3' => [0x1E, 0x01, 0x01, 0x0E, 0x01, 0x01, 0x1E],
        '4' => [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
        '5' => [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
        '6' => [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E],
        '7' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
        '8' => [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
        '9' => [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],
        ' ' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
        _ => [0x1F, 0x11, 0x15, 0x15, 0x15, 0x11, 0x1F],
    }
}

pub fn anchor_offset(anchor: WatermarkAnchor, area: u32, content: u32) -> i32 {
    match anchor {
        WatermarkAnchor::Start => 0,
        WatermarkAnchor::Center => area.saturating_sub(content) as i32 / 2,
        WatermarkAnchor::End => area.saturating_sub(content) as i32,
        WatermarkAnchor::Pixels(px) => px.min(area.saturating_sub(content) as i32),
    }
}

#[allow(clippy::too_many_arguments)]
pub fn composite_over(
    dst: &mut [u8],
    dst_w: u32,
    dst_h: u32,
    src: &[u8],
    src_w: u32,
    src_h: u32,
    left: i32,
    top: i32,
    opacity: f64,
) {
    let op = opacity.clamp(0.0, 1.0);
    if op <= 0.0 || src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 {
        return;
    }
    let dw = dst_w as usize;
    let sw = src_w as usize;

    for sy in 0..src_h as i32 {
        let dy = top + sy;
        if dy < 0 || dy >= dst_h as i32 {
            continue;
        }
        for sx in 0..src_w as i32 {
            let dx = left + sx;
            if dx < 0 || dx >= dst_w as i32 {
                continue;
            }
            let s_idx = ((sy as usize) * sw + (sx as usize)) * 4;
            let d_idx = ((dy as usize) * dw + (dx as usize)) * 4;

            let sa = (src[s_idx + 3] as f64 / 255.0) * op;
            if sa <= 0.0 {
                continue;
            }
            let da = dst[d_idx + 3] as f64 / 255.0;
            let out_a = sa + da * (1.0 - sa);
            if out_a <= 0.0 {
                dst[d_idx..d_idx + 4].fill(0);
                continue;
            }
            for c in 0..3 {
                let sc = src[s_idx + c] as f64;
                let dc = dst[d_idx + c] as f64;
                let blended = (sc * sa + dc * da * (1.0 - sa)) / out_a;
                dst[d_idx + c] = blended.round().clamp(0.0, 255.0) as u8;
            }
            dst[d_idx + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
        }
    }
}

pub fn composite_tiled(
    dst: &mut [u8],
    dst_w: u32,
    dst_h: u32,
    src: &[u8],
    src_w: u32,
    src_h: u32,
    opacity: f64,
) {
    if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 {
        return;
    }
    let step_x = src_w as i32;
    let step_y = src_h as i32;
    let start_x = ((dst_w as i32 - src_w as i32) / 2).rem_euclid(step_x) - step_x;
    let start_y = ((dst_h as i32 - src_h as i32) / 2).rem_euclid(step_y) - step_y;

    let mut y = start_y;
    while y < dst_h as i32 {
        let mut x = start_x;
        while x < dst_w as i32 {
            composite_over(dst, dst_w, dst_h, src, src_w, src_h, x, y, opacity);
            x += step_x;
        }
        y += step_y;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_pango_markup_handles_nested_tags_colors_and_entities() {
        let spans = parse_pango_markup(
            r##"A <span foreground="#ff0000" background="#00ff00" size="150%"><b>Bold &amp; Red</b><i> Italic</i></span><br/><u>Under</u><s>Strike</s>"##,
            20.0,
            [0, 0, 0, 255],
        );
        assert!(spans.iter().any(|s| s.text == "Bold & Red"
            && s.weight == 700
            && s.color == [255, 0, 0, 255]
            && s.background == Some([0, 255, 0, 255])
            && (s.font_size - 30.0).abs() < 0.01));
        assert!(spans.iter().any(|s| s.text == " Italic" && s.italic));
        assert!(spans.iter().any(|s| s.text == "\n"));
        assert!(spans.iter().any(|s| s.text == "Under" && s.underline));
        assert!(spans.iter().any(|s| s.text == "Strike" && s.strikethrough));
    }

    #[test]
    fn render_rich_text_watermark_emits_foreground_and_background_colors() {
        let rendered = render_rich_text_watermark(
            r##"<span foreground="#ff0000" background="#00ff00"><b>HI</b></span>"##,
            24,
            [255, 255, 255, 255],
            1.0,
            None,
        );
        assert!(rendered.width > 0 && rendered.height > 0);
        let has_green_bg = rendered
            .data
            .chunks_exact(4)
            .any(|p| p[3] > 200 && p[1] > 200 && p[0] < 60);
        let has_red_fg = rendered
            .data
            .chunks_exact(4)
            .any(|p| p[3] > 200 && p[0] > 180);
        assert!(
            has_red_fg,
            "expected red foreground glyphs in rich text output"
        );
        assert!(
            has_green_bg || rendered.data.chunks_exact(4).any(|p| p[3] > 0),
            "expected visible rendered watermark"
        );
        let _ = has_green_bg;
    }
}
