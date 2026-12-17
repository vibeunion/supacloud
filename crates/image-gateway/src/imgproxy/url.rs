use percent_encoding::percent_decode_str;

use crate::error::GatewayError;
use crate::types::{SourceKind, SourceRef};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedImgproxyUrl {
    pub signature: String,
    pub signed_path: String,
    pub options: Vec<String>,
    pub source: SourceRef,
    pub info: bool,
}

pub fn parse_imgproxy_path(pathname: &str) -> Result<ParsedImgproxyUrl, GatewayError> {
    let raw_path = if pathname.starts_with('/') {
        pathname
    } else {
        return Err(GatewayError::bad_request(
            "Invalid imgproxy URL: missing leading slash",
        ));
    };

    let parts: Vec<&str> = raw_path[1..].split('/').collect();
    if parts.len() < 2 {
        return Err(GatewayError::bad_request(
            "Invalid imgproxy URL: missing signature or source",
        ));
    }

    let info = parts[0] == "info";
    let signature_index = if info { 1 } else { 0 };
    let signature = parts.get(signature_index).copied().unwrap_or("");
    if signature.is_empty() {
        return Err(GatewayError::bad_request(
            "Invalid imgproxy URL: missing signature",
        ));
    }

    let rest = &parts[signature_index + 1..];
    if rest.is_empty() {
        return Err(GatewayError::bad_request(
            "Invalid imgproxy URL: missing source URL",
        ));
    }

    let mut options = Vec::new();
    let mut index = 0usize;
    while index < rest.len() && (rest[index].contains(':') || (!info && rest[index] == "-")) {
        options.push(rest[index].to_string());
        index += 1;
    }
    if index >= rest.len() {
        return Err(GatewayError::bad_request(
            "Invalid imgproxy URL: missing source URL",
        ));
    }

    let source = if rest[index] == "plain" {
        let raw_source = rest[index + 1..].join("/");
        SourceRef {
            kind: SourceKind::Plain,
            value: decode_plain_source(&raw_source)?,
            extension: extract_plain_extension(&raw_source),
        }
    } else if rest[index] == "enc" {
        let encoded = rest[index + 1..].concat();
        SourceRef {
            kind: SourceKind::Enc,
            value: strip_dot_extension(&encoded).to_string(),
            extension: extract_dot_extension(&encoded),
        }
    } else {
        let encoded = rest[index..].concat();
        SourceRef {
            kind: SourceKind::Base64,
            value: strip_dot_extension(&encoded).to_string(),
            extension: extract_dot_extension(&encoded),
        }
    };

    if source.value.is_empty() {
        return Err(GatewayError::bad_request(
            "Invalid imgproxy URL: empty source URL",
        ));
    }

    Ok(ParsedImgproxyUrl {
        signature: signature.to_string(),
        signed_path: format!("/{}", rest.join("/")),
        options,
        source,
        info,
    })
}

fn decode_plain_source(value: &str) -> Result<String, GatewayError> {
    let without_ext = match extract_plain_extension_span(value) {
        Some(start) => &value[..start],
        None => value,
    };
    percent_decode_str(without_ext)
        .decode_utf8()
        .map(|s| s.into_owned())
        .map_err(|_| GatewayError::bad_request("Invalid source URL encoding"))
}

fn extract_plain_extension_span(value: &str) -> Option<usize> {
    let at_pos = value.rfind('@')?;
    let ext = &value[at_pos + 1..];
    if !ext.is_empty() && ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
        Some(at_pos)
    } else {
        None
    }
}

fn extract_plain_extension(value: &str) -> Option<String> {
    let start = extract_plain_extension_span(value)?;
    Some(value[start + 1..].to_ascii_lowercase())
}

fn extract_dot_extension_span(value: &str) -> Option<usize> {
    let dot_pos = value.rfind('.')?;
    let ext = &value[dot_pos + 1..];
    if !ext.is_empty() && ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
        Some(dot_pos)
    } else {
        None
    }
}

fn strip_dot_extension(value: &str) -> &str {
    match extract_dot_extension_span(value) {
        Some(pos) => &value[..pos],
        None => value,
    }
}

fn extract_dot_extension(value: &str) -> Option<String> {
    let start = extract_dot_extension_span(value)?;
    Some(value[start + 1..].to_ascii_lowercase())
}
