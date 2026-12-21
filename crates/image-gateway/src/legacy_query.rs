use std::sync::Arc;

use axum::extract::State;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};

use crate::imgproxy::handler::{handle_imgproxy_request, GatewayState};
use crate::imgproxy::signature::sign_path;

const PATH_SEGMENT_ENCODE: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'/')
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct LegacyTransform {
    pub options: Vec<String>,
    pub output_format: Option<String>,
    pub recognized: bool,
}

impl LegacyTransform {
    fn mark(&mut self) {
        self.recognized = true;
    }

    fn set_format(&mut self, value: &str) {
        let fmt = match value.trim().to_ascii_lowercase().as_str() {
            "jpg" | "jpeg" => "jpg",
            "png" => "png",
            "webp" => "webp",
            "avif" => "avif",
            "gif" => "gif",
            _ => return,
        };
        self.output_format = Some(fmt.to_string());
        self.mark();
    }

    fn push_unique(&mut self, option: String) {
        if !option.is_empty() && !self.options.contains(&option) {
            self.options.push(option);
        }
        self.mark();
    }
}

pub async fn legacy_query_handler(
    State(state): State<Arc<GatewayState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return (StatusCode::METHOD_NOT_ALLOWED, "Method not allowed").into_response();
    }

    let prefix = state.config.legacy_compat_prefix.trim_end_matches('/');
    let Some(raw_key_path) = uri
        .path()
        .strip_prefix(prefix)
        .and_then(|rest| rest.strip_prefix('/'))
    else {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    };
    if raw_key_path.is_empty() {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }

    let Ok(decoded_key) = percent_decode_str(raw_key_path).decode_utf8() else {
        return (StatusCode::BAD_REQUEST, "Invalid object key encoding").into_response();
    };
    if decoded_key.is_empty() || !is_safe_object_key(&decoded_key) {
        return (StatusCode::BAD_REQUEST, "Invalid object key").into_response();
    }

    let base = state.config.legacy_compat_source.trim_end_matches('/');
    if base.is_empty() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Legacy compatibility source is not configured",
        )
            .into_response();
    }

    let parsed = uri.query().map(parse_legacy_query).unwrap_or_default();

    let encoded_key = utf8_percent_encode(&decoded_key, PATH_SEGMENT_ENCODE);
    let source = if parsed.recognized {
        match parsed.output_format {
            Some(ref fmt) => format!("{base}/{encoded_key}@{fmt}"),
            None => format!("{base}/{encoded_key}"),
        }
    } else {
        format!("{base}/{encoded_key}")
    };

    let mut parts = if parsed.recognized {
        parsed.options.clone()
    } else {
        vec!["raw:1".to_string()]
    };
    parts.push("plain".to_string());
    parts.push(source);
    let signed_path = format!("/{}", parts.join("/"));
    let signature = match (state.config.keys.first(), state.config.salts.first()) {
        (Some(key), Some(salt)) => sign_path(&signed_path, key, salt, state.config.signature_size),
        _ => "insecure".to_string(),
    };
    let internal_path = format!("/{signature}{signed_path}");
    let Ok(internal_uri) = internal_path.parse::<Uri>() else {
        return (
            StatusCode::BAD_REQUEST,
            "Failed to build internal image request",
        )
            .into_response();
    };

    handle_imgproxy_request(state, method, internal_uri, headers).await
}

fn is_safe_object_key(key: &str) -> bool {
    !key.contains('\0')
        && !key.contains('\\')
        && !key
            .split('/')
            .any(|segment| segment == "." || segment == "..")
}

pub fn parse_legacy_query(query: &str) -> LegacyTransform {
    let query = query.trim().trim_start_matches('?');
    if query.is_empty() {
        return LegacyTransform::default();
    }

    if query.starts_with("image/") {
        return parse_oss_pipeline(query).unwrap_or_default();
    }
    if query.starts_with("imageView2") || query.starts_with("imageMogr2") {
        return parse_qiniu_token(query).unwrap_or_default();
    }

    let pairs: Vec<(String, String)> = url::form_urlencoded::parse(query.as_bytes())
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    let normalized: Vec<(String, String)> = pairs
        .iter()
        .map(|(k, v)| (k.to_ascii_lowercase(), v.clone()))
        .collect();

    for (key, value) in &normalized {
        if key == "x-oss-process" {
            return parse_oss_pipeline(value).unwrap_or_default();
        }
    }
    for (raw_key, value) in &pairs {
        let key_lower = raw_key.to_ascii_lowercase();
        if key_lower == "imageview2" || key_lower == "imagemogr2" {
            let token = if value.is_empty() {
                raw_key.clone()
            } else {
                format!("{raw_key}/{value}")
            };
            return parse_qiniu_token(&token).unwrap_or_default();
        }
    }

    let has_supabase_key = normalized.iter().any(|(k, _)| {
        matches!(
            k.as_str(),
            "width" | "w" | "height" | "h" | "resize" | "format" | "fm" | "quality" | "q"
        )
    });
    if has_supabase_key {
        return finalize_supabase_options(&normalized);
    }

    LegacyTransform::default()
}

fn finalize_supabase_options(params: &[(String, String)]) -> LegacyTransform {
    let mut width: Option<u32> = None;
    let mut height: Option<u32> = None;
    let mut resize_mode: Option<String> = None;
    let mut quality: Option<u32> = None;
    let mut out = LegacyTransform::default();
    for (k, v) in params {
        match k.as_str() {
            "width" | "w" => width = parse_positive_u32(v),
            "height" | "h" => height = parse_positive_u32(v),
            "resize" => resize_mode = Some(v.trim().to_ascii_lowercase()),
            "quality" | "q" => quality = parse_positive_u32(v).map(|q| q.min(100)),
            "format" | "fm" => out.set_format(v),
            _ => {}
        }
    }
    if width.is_some() || height.is_some() || resize_mode.is_some() || quality.is_some() {
        out.mark();
    }
    let mode = resize_mode.as_deref().unwrap_or("fit");
    match (width, height) {
        (Some(w), Some(h)) => {
            let prefix = if matches!(mode, "fill" | "cover" | "force") {
                "rs:fill"
            } else {
                "rs:fit"
            };
            out.push_unique(format!("{prefix}:{w}:{h}"));
        }
        (Some(w), None) => out.push_unique(format!("w:{w}")),
        (None, Some(h)) => out.push_unique(format!("h:{h}")),
        _ => {}
    }
    if let Some(q) = quality {
        out.push_unique(format!("q:{q}"));
    }
    out
}

fn parse_oss_pipeline(value: &str) -> Option<LegacyTransform> {
    let trimmed = value.trim();
    let segments: Vec<&str> = trimmed.split('/').filter(|s| !s.is_empty()).collect();
    let first = *segments.first()?;

    if first == "video" {
        let mut out = LegacyTransform::default();
        out.mark();
        let mut seconds = 0.0_f64;
        for seg in segments.get(1..).unwrap_or(&[]) {
            let mut parts = seg.split(',');
            let op = parts.next().unwrap_or("");
            if op != "snapshot" {
                continue;
            }
            let mut width: Option<u32> = None;
            let mut height: Option<u32> = None;
            for arg in parts {
                let arg = arg.trim();
                if let Some(v) = arg.strip_prefix("t_") {
                    if let Ok(ms) = v.parse::<f64>() {
                        seconds = (ms / 1000.0).max(0.0);
                    }
                } else if let Some(v) = arg.strip_prefix("f_") {
                    out.set_format(v);
                } else if let Some(v) = arg.strip_prefix("w_") {
                    width = parse_positive_u32(v);
                } else if let Some(v) = arg.strip_prefix("h_") {
                    height = parse_positive_u32(v);
                }
            }
            if let (Some(w), Some(h)) = (width, height) {
                out.push_unique(format!("rs:fit:{w}:{h}"));
            } else if let Some(w) = width {
                out.push_unique(format!("w:{w}"));
            } else if let Some(h) = height {
                out.push_unique(format!("h:{h}"));
            }
        }
        if out.output_format.is_none() {
            out.set_format("jpg");
        }
        out.push_unique(format!("vts:{}", format_seconds(seconds)));
        return Some(out);
    }

    if first != "image" {
        return None;
    }

    let mut out = LegacyTransform::default();
    for seg in segments.iter().skip(1) {
        let parts: Vec<&str> = seg.split(',').collect();
        let op = parts.first().copied().unwrap_or("");
        match op {
            "resize" => {
                let mut width: Option<u32> = None;
                let mut height: Option<u32> = None;
                let mut mode = "fit";
                for token in parts.iter().skip(1) {
                    let token = token.trim();
                    if let Some(v) = token.strip_prefix("w_") {
                        width = parse_positive_u32(v);
                    } else if let Some(v) = token.strip_prefix("h_") {
                        height = parse_positive_u32(v);
                    } else if token == "m_fill" || token == "m_pad" {
                        mode = "fill";
                    } else if token == "m_lfit" || token == "m_mfit" {
                        mode = "fit";
                    }
                }
                match (width, height) {
                    (Some(w), Some(h)) => {
                        out.push_unique(format!("rs:{mode}:{w}:{h}"));
                    }
                    (Some(w), None) => out.push_unique(format!("w:{w}")),
                    (None, Some(h)) => out.push_unique(format!("h:{h}")),
                    _ => {}
                }
            }
            "quality" => {
                if let Some(v) = parts.get(1) {
                    if let Some(q) = parse_quality_token(v) {
                        out.push_unique(format!("q:{q}"));
                    }
                }
            }
            "format" => {
                if let Some(v) = parts.get(1) {
                    out.set_format(v.trim_start_matches("f_"));
                }
            }
            "auto-orient" | "interlace" => {}
            _ => {}
        }
    }

    out.recognized.then_some(out)
}

fn parse_qiniu_token(token: &str) -> Option<LegacyTransform> {
    let tokens: Vec<&str> = token
        .trim()
        .trim_start_matches('?')
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    let prefix = *tokens.first()?;
    let rest = &tokens[1..];
    let mut out = LegacyTransform::default();
    let mut width: Option<u32> = None;
    let mut height: Option<u32> = None;
    let mut mode: Option<u32> = None;

    if prefix.eq_ignore_ascii_case("imageView2") {
        let mut idx = 0usize;
        if let Some(first) = rest.first().and_then(|v| parse_positive_u32(v)) {
            mode = Some(first);
            idx = 1;
        }
        while idx < rest.len() {
            let key = rest[idx];
            let value = rest.get(idx + 1).copied();
            match key {
                "w" | "width" => {
                    width = value.and_then(parse_positive_u32);
                    idx += 2;
                }
                "h" | "height" => {
                    height = value.and_then(parse_positive_u32);
                    idx += 2;
                }
                "format" => {
                    if let Some(v) = value {
                        out.set_format(v);
                    }
                    idx += 2;
                }
                "q" => {
                    if let Some(q) = value.and_then(parse_positive_u32) {
                        out.push_unique(format!("q:{}", q.min(100)));
                    }
                    idx += 2;
                }
                _ => idx += 1,
            }
        }
    } else if prefix.eq_ignore_ascii_case("imageMogr2") {
        let mut idx = 0usize;
        while idx < rest.len() {
            let key = rest[idx];
            let value = rest.get(idx + 1).copied();
            match key {
                "thumbnail" => {
                    if let Some(spec) = value {
                        let spec = spec.trim_start_matches('!');
                        let mut dims = spec.split('x');
                        width = dims.next().and_then(parse_positive_u32);
                        height = dims.next().and_then(parse_positive_u32);
                    }
                    idx += 2;
                }
                "format" => {
                    if let Some(v) = value {
                        out.set_format(v);
                    }
                    idx += 2;
                }
                "quality" => {
                    if let Some(q) = value.and_then(parse_positive_u32) {
                        out.push_unique(format!("q:{}", q.min(100)));
                    }
                    idx += 2;
                }
                "blur" => idx += 2,
                "auto-orient" | "strip" => idx += 1,
                _ => idx += 1,
            }
        }
    } else {
        return None;
    }

    match (width, height) {
        (Some(w), Some(h)) => {
            let prefix_op = if mode == Some(5) { "rs:fill" } else { "rs:fit" };
            out.push_unique(format!("{prefix_op}:{w}:{h}"));
        }
        (Some(w), None) => out.push_unique(format!("w:{w}")),
        (None, Some(h)) => out.push_unique(format!("h:{h}")),
        _ => {}
    }

    out.recognized.then_some(out)
}

fn parse_quality_token(value: &str) -> Option<u32> {
    let digits = value
        .trim()
        .trim_start_matches("q_")
        .trim_start_matches('q');
    parse_positive_u32(digits).map(|q| q.min(100))
}

fn parse_positive_u32(value: &str) -> Option<u32> {
    let parsed = value.trim().parse::<u32>().ok()?;
    (parsed > 0).then_some(parsed)
}

fn format_seconds(seconds: f64) -> String {
    if seconds.fract().abs() < f64::EPSILON {
        format!("{}", seconds as u64)
    } else {
        let s = format!("{seconds:.3}");
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_oss_image_params() {
        let parsed = parse_legacy_query(
            "image/auto-orient,1/interlace,1/resize,m_fill,w_200,h_200/quality,q_70",
        );
        assert!(parsed.recognized);
        assert_eq!(parsed.options, vec!["rs:fill:200:200", "q:70"]);
        assert_eq!(parsed.output_format, None);
    }

    #[test]
    fn maps_x_oss_process_image_resize() {
        let parsed = parse_legacy_query("x-oss-process=image/resize,w_200/quality,q_70");
        assert!(parsed.recognized);
        assert_eq!(parsed.options, vec!["w:200", "q:70"]);
    }

    #[test]
    fn maps_qiniu_image_view() {
        let parsed = parse_legacy_query("imageView2/5/w/200/h/200/format/jpg/q/75");
        assert!(parsed.recognized);
        assert!(parsed.options.contains(&"rs:fill:200:200".to_string()));
        assert!(parsed.options.contains(&"q:75".to_string()));
        assert_eq!(parsed.output_format.as_deref(), Some("jpg"));
    }

    #[test]
    fn maps_qiniu_image_mogr() {
        let parsed = parse_legacy_query(
            "imageMogr2/auto-orient/thumbnail/750x/format/jpg/blur/1x0/quality/75",
        );
        assert!(parsed.recognized);
        assert!(parsed.options.contains(&"w:750".to_string()));
        assert!(parsed.options.contains(&"q:75".to_string()));
        assert_eq!(parsed.output_format.as_deref(), Some("jpg"));
    }

    #[test]
    fn maps_video_snapshot() {
        let parsed = parse_legacy_query("x-oss-process=video/snapshot,t_1000,f_jpg,w_1024,m_fast");
        assert!(parsed.recognized);
        assert!(parsed.options.contains(&"vts:1".to_string()));
        assert!(parsed.options.contains(&"w:1024".to_string()));
        assert_eq!(parsed.output_format.as_deref(), Some("jpg"));
    }

    #[test]
    fn maps_supabase_style() {
        let parsed = parse_legacy_query("width=200&height=100&resize=fill&format=webp&quality=80");
        assert!(parsed.recognized);
        assert_eq!(parsed.options, vec!["rs:fill:200:100", "q:80"]);
        assert_eq!(parsed.output_format.as_deref(), Some("webp"));
    }

    #[test]
    fn ignores_unknown_query_as_raw() {
        let parsed = parse_legacy_query("timestamp=123&v=1");
        assert!(!parsed.recognized);
        assert!(parsed.options.is_empty());
        assert_eq!(parsed.output_format, None);
    }
}
