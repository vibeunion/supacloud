use crate::types::BlurArea;
use crate::watermark::{composite_over, render_text_watermark, RgbaBuffer};

#[derive(Debug, Clone, PartialEq)]
pub struct DetectionBox {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub score: f32,
    pub class_id: i64,
}

const BOX_COLORS: [[u8; 4]; 8] = [
    [239, 68, 68, 255],
    [16, 185, 129, 255],
    [59, 130, 246, 255],
    [245, 158, 11, 255],
    [168, 85, 247, 255],
    [236, 72, 153, 255],
    [20, 184, 166, 255],
    [249, 115, 22, 255],
];

pub fn class_label(class_id: i64) -> Option<&'static str> {
    match class_id {
        0 => Some("person"),
        1 => Some("bicycle"),
        2 => Some("car"),
        3 => Some("motorcycle"),
        4 => Some("airplane"),
        5 => Some("bus"),
        6 => Some("train"),
        7 => Some("truck"),
        8 => Some("boat"),
        14 => Some("bird"),
        15 => Some("cat"),
        16 => Some("dog"),
        17 => Some("horse"),
        56 => Some("chair"),
        62 => Some("tv"),
        63 => Some("laptop"),
        67 => Some("cell phone"),
        _ => None,
    }
}

pub fn matches_class_filter(class_id: i64, classes: &[String]) -> bool {
    if classes.is_empty() {
        return true;
    }
    let id_str = class_id.to_string();
    let named = class_label(class_id);
    classes.iter().any(|entry| {
        let trimmed = entry.trim();
        !trimmed.is_empty()
            && (trimmed == id_str || named.is_some_and(|n| n.eq_ignore_ascii_case(trimmed)))
    })
}

pub fn class_name_for(class_id: i64, names: &[String]) -> Option<String> {
    let idx = usize::try_from(class_id).ok()?;
    if let Some(name) = names.get(idx).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        return Some(name.to_string());
    }
    class_label(class_id).map(str::to_string)
}

fn class_matches_entry(class_id: i64, entry: &str, names: &[String]) -> bool {
    let trimmed = entry.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.eq_ignore_ascii_case("all") || trimmed == class_id.to_string() {
        return true;
    }
    class_name_for(class_id, names).is_some_and(|name| name.eq_ignore_ascii_case(trimmed))
}

pub fn matches_class_filter_with(class_id: i64, classes: &[String], names: &[String]) -> bool {
    if classes.is_empty() {
        return true;
    }
    classes
        .iter()
        .any(|entry| class_matches_entry(class_id, entry, names))
}

pub fn class_weight_for_gravity_with(
    class_id: i64,
    classes: &[String],
    weights: &[f64],
    names: &[String],
    default_weights: &[f64],
) -> Option<f64> {
    let default_weight = usize::try_from(class_id)
        .ok()
        .and_then(|idx| default_weights.get(idx).copied())
        .filter(|w| w.is_finite() && *w > 0.0)
        .unwrap_or(1.0);
    if classes.is_empty() {
        return Some(default_weight);
    }
    let mut explicit_match: Option<f64> = None;
    let mut all_match: Option<f64> = None;
    for (idx, entry) in classes.iter().enumerate() {
        if class_matches_entry(class_id, entry, names) {
            let weight = weights.get(idx).copied().unwrap_or(1.0).max(0.01);
            if entry.trim().eq_ignore_ascii_case("all") {
                all_match.get_or_insert(weight);
            } else {
                explicit_match.get_or_insert(weight);
            }
        }
    }
    explicit_match.or(all_match)
}

pub fn class_weight_for_gravity(class_id: i64, classes: &[String], weights: &[f64]) -> Option<f64> {
    if classes.is_empty() {
        return Some(1.0);
    }
    let id_str = class_id.to_string();
    let named = class_label(class_id);
    for (idx, entry) in classes.iter().enumerate() {
        let trimmed = entry.trim();
        if !trimmed.is_empty()
            && (trimmed == id_str || named.is_some_and(|n| n.eq_ignore_ascii_case(trimmed)))
        {
            return Some(weights.get(idx).copied().unwrap_or(1.0).max(0.01));
        }
    }
    None
}

pub fn detections_to_blur_areas(boxes: &[DetectionBox], width: u32, height: u32) -> Vec<BlurArea> {
    let wf = width.max(1) as f64;
    let hf = height.max(1) as f64;
    boxes
        .iter()
        .filter(|b| b.width > 0.0 && b.height > 0.0)
        .map(|b| BlurArea {
            left: (b.x as f64 / wf).clamp(0.0, 1.0),
            top: (b.y as f64 / hf).clamp(0.0, 1.0),
            width: (b.width as f64 / wf).clamp(0.0, 1.0),
            height: (b.height as f64 / hf).clamp(0.0, 1.0),
        })
        .collect()
}

fn fill_rect(img: &mut RgbaBuffer, x0: u32, y0: u32, x1: u32, y1: u32, rgba: [u8; 4]) {
    let rx0 = x0.min(img.width);
    let rx1 = x1.min(img.width);
    let ry0 = y0.min(img.height);
    let ry1 = y1.min(img.height);
    for py in ry0..ry1 {
        for px in rx0..rx1 {
            let idx = ((py as usize) * (img.width as usize) + (px as usize)) * 4;
            img.data[idx..idx + 4].copy_from_slice(&rgba);
        }
    }
}

pub fn draw_detection_boxes(img: &mut RgbaBuffer, boxes: &[DetectionBox], font_path: Option<&str>) {
    draw_detection_boxes_with_names(img, boxes, font_path, &[]);
}

pub fn draw_detection_boxes_with_names(
    img: &mut RgbaBuffer,
    boxes: &[DetectionBox],
    font_path: Option<&str>,
    names: &[String],
) {
    if img.width == 0 || img.height == 0 {
        return;
    }
    let thickness = 2u32;
    for b in boxes {
        if b.width < 2.0 || b.height < 2.0 {
            continue;
        }
        let x0 = (b.x.round().max(0.0) as u32).min(img.width.saturating_sub(1));
        let y0 = (b.y.round().max(0.0) as u32).min(img.height.saturating_sub(1));
        let x1 = ((b.x + b.width).round().max(0.0) as u32).min(img.width);
        let y1 = ((b.y + b.height).round().max(0.0) as u32).min(img.height);
        if x1 <= x0 || y1 <= y0 {
            continue;
        }

        let color = BOX_COLORS[(b.class_id.unsigned_abs() as usize) % BOX_COLORS.len()];
        // Top, bottom, left, right border strips
        fill_rect(img, x0, y0, x1, (y0 + thickness).min(y1), color);
        fill_rect(img, x0, y1.saturating_sub(thickness).max(y0), x1, y1, color);
        fill_rect(img, x0, y0, (x0 + thickness).min(x1), y1, color);
        fill_rect(img, x1.saturating_sub(thickness).max(x0), y0, x1, y1, color);

        let name = class_name_for(b.class_id, names).unwrap_or_else(|| format!("#{}", b.class_id));
        let pct = (b.score.clamp(0.0, 1.0) * 100.0).round() as i32;
        let label_text = format!("{name} {pct}%");
        let badge = render_text_watermark(&label_text, 12, [255, 255, 255, 255], 1.0, font_path);
        if badge.width > 0
            && badge.height > 0
            && badge.width <= img.width
            && badge.height <= img.height
        {
            let badge_y = if y0 >= badge.height {
                y0 - badge.height
            } else {
                y0
            };
            let bg_x1 = (x0 + badge.width).min(img.width);
            let bg_y1 = (badge_y + badge.height).min(img.height);
            fill_rect(img, x0, badge_y, bg_x1, bg_y1, color);
            composite_over(
                &mut img.data,
                img.width,
                img.height,
                &badge.data,
                badge.width,
                badge.height,
                x0 as i32,
                badge_y as i32,
                1.0,
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn class_filter_matches_names_and_numeric_ids() {
        let person = vec!["Person".to_string()];
        assert!(matches_class_filter(0, &person));
        assert!(!matches_class_filter(2, &person));

        let id_filter = vec!["2".to_string()];
        assert!(matches_class_filter(2, &id_filter));
        assert!(!matches_class_filter(0, &id_filter));
    }

    #[test]
    fn draw_and_blur_areas_handle_bounding_boxes() {
        let mut img = RgbaBuffer {
            data: vec![0u8; 64 * 64 * 4],
            width: 64,
            height: 64,
        };
        let boxes = vec![DetectionBox {
            x: 10.0,
            y: 20.0,
            width: 24.0,
            height: 20.0,
            score: 0.92,
            class_id: 0,
        }];
        let areas = detections_to_blur_areas(&boxes, 64, 64);
        assert_eq!(areas.len(), 1);
        assert!((areas[0].left - 10.0 / 64.0).abs() < 1e-6);

        draw_detection_boxes(&mut img, &boxes, None);
        let top_edge_idx = (20 * 64 + 15) * 4;
        assert_eq!(img.data[top_edge_idx + 3], 255);
        assert!(img.data[top_edge_idx] > 200);
    }
}
