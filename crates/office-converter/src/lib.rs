#![forbid(unsafe_code)]

pub mod openxml;
pub mod template;

use office_oxide::Document;
use std::path::Path;

pub fn expected_ooxml_extension(input_ext: &str) -> Option<&'static str> {
    match input_ext {
        "doc" => Some("docx"),
        "xls" => Some("xlsx"),
        "ppt" => Some("pptx"),
        _ => None,
    }
}

pub fn convert_legacy_office_to_ooxml(input: &Path, output: &Path) -> Result<(), String> {
    let input_ext = input
        .extension()
        .and_then(|v| v.to_str())
        .map(|v| v.to_ascii_lowercase())
        .ok_or_else(|| "missing file extension".to_string())?;
    let output_ext = output
        .extension()
        .and_then(|v| v.to_str())
        .map(|v| v.to_ascii_lowercase())
        .ok_or_else(|| "missing file extension".to_string())?;
    let expected = expected_ooxml_extension(&input_ext)
        .ok_or_else(|| "only .doc, .xls and .ppt inputs are supported".to_string())?;
    if output_ext != expected {
        return Err(format!("output extension must be .{expected}"));
    }
    if !input.is_file() {
        return Err("input is not a regular file".to_string());
    }
    let document = Document::open(input).map_err(|error| format!("open failed: {error}"))?;
    document
        .save_as(output)
        .map_err(|error| format!("conversion failed: {error}"))?;
    if !output.is_file() {
        return Err("converter did not produce an output file".to_string());
    }
    Ok(())
}
