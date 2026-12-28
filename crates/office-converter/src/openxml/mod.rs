pub mod export_xlsx;
pub mod extract;
pub mod fill_docx;
pub mod fill_pptx;
pub mod fill_xlsx;
pub mod opc;
pub mod sanitize;
pub mod text_replace;
pub mod validate;
pub mod xml_dom;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::OnceLock;

pub const MAX_IMAGE_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_IMAGE_DIMENSION_PX: i32 = 10_000;
pub const EMUS_PER_PIXEL: i64 = 9_525;
pub const MAX_VALIDATE_ERRORS: usize = 50;
pub const DEFAULT_MAX_EXTRACT_CHARS: usize = 2_000_000;
pub const HARD_MAX_EXTRACT_CHARS: usize = 20_000_000;
pub const MAX_SPREADSHEET_ROWS_PER_SHEET: usize = 20_000;
pub const MAX_SPREADSHEET_COLS_PER_ROW: usize = 256;

const PNG_MAGIC: &[u8] = &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
const JPEG_MAGIC: &[u8] = &[0xFF, 0xD8, 0xFF];

pub const CT_DOCX_MAIN: &str =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
pub const CT_XLSX_MAIN: &str =
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
pub const CT_PPTX_MAIN: &str =
    "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml";

pub const REL_OFFICE_DOC: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument";
pub const REL_OFFICE_DOC_STRICT: &str =
    "http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument";
pub const REL_IMAGE: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image";
pub const REL_WORKSHEET: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet";
pub const REL_SHARED_STRINGS: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings";
pub const REL_STYLES: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles";
pub const REL_DRAWING: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing";
pub const REL_HEADER: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/header";
pub const REL_FOOTER: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer";
pub const REL_FOOTNOTES: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes";
pub const REL_ENDNOTES: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/endnotes";
pub const REL_SLIDE: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide";
pub const REL_SLIDE_MASTER: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster";
pub const REL_NOTES_SLIDE: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide";
pub const REL_COMMENTS: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments";
pub const REL_COMMENTS_EXTENDED: &str =
    "http://schemas.microsoft.com/office/2011/relationships/commentsExtended";
pub const REL_COMMENTS_IDS: &str =
    "http://schemas.microsoft.com/office/2016/09/relationships/commentsIds";
pub const REL_COMMENTS_EXTENSIBLE: &str =
    "http://schemas.microsoft.com/office/2018/08/relationships/commentsExtensible";
pub const REL_THREADED_COMMENT: &str =
    "http://schemas.microsoft.com/office/2017/10/relationships/threadedComment";
pub const REL_COMMENT_AUTHORS: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/commentAuthors";
pub const REL_VML_DRAWING: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/vmlDrawing";
pub const REL_VBA_PROJECT: &str =
    "http://schemas.microsoft.com/office/2006/relationships/vbaProject";
pub const REL_VBA_DATA: &str = "http://schemas.microsoft.com/office/2006/relationships/wordVbaData";
pub const REL_EXTERNAL_LINK: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLink";
pub const REL_ATTACHED_TEMPLATE: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate";
pub const REL_REVISION_HEADERS: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/revisionHeaders";
pub const REL_REVISION_LOG: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/revisionLog";
pub const REL_USERNAMES: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/usernames";
pub const REL_SETTINGS: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings";
pub const REL_THUMBNAIL: &str =
    "http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail";
pub const REL_CORE_PROPS: &str =
    "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties";
pub const REL_EXTENDED_PROPS: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties";
pub const REL_CUSTOM_PROPS: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FillSpec {
    #[serde(default)]
    pub text_replacements: Option<BTreeMap<String, Option<String>>>,
    #[serde(default)]
    pub tables: Option<Vec<TableSpec>>,
    #[serde(default)]
    pub cells: Option<Vec<CellSpec>>,
    #[serde(default)]
    pub docx_cells: Option<Vec<DocxCellSpec>>,
    #[serde(default)]
    pub images: Option<Vec<ImageSpec>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableSpec {
    #[serde(default)]
    pub anchor: String,
    #[serde(default)]
    pub rows: Vec<BTreeMap<String, Option<String>>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CellSpec {
    #[serde(default)]
    pub sheet: Option<String>,
    #[serde(default)]
    pub cell: String,
    #[serde(default)]
    pub value: String,
    #[serde(default, rename = "type")]
    pub cell_type: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocxCellSpec {
    #[serde(default)]
    pub table_index: Option<i32>,
    #[serde(default)]
    pub row_index: i32,
    #[serde(default)]
    pub cell_index: i32,
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub mode: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageSpec {
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub anchor: Option<String>,
    #[serde(default)]
    pub sheet: Option<String>,
    #[serde(default)]
    pub cell: Option<String>,
    #[serde(default)]
    pub to_cell: Option<String>,
    #[serde(default)]
    pub table_index: Option<i32>,
    #[serde(default)]
    pub row_index: Option<i32>,
    #[serde(default)]
    pub cell_index: Option<i32>,
    #[serde(default)]
    pub data_base64: String,
    #[serde(default)]
    pub mime_type: String,
    #[serde(default)]
    pub width_px: i32,
    #[serde(default)]
    pub height_px: i32,
    #[serde(default)]
    pub alt_text: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ValidatedImage {
    pub bytes: Vec<u8>,
    pub mime_type: &'static str,
    pub extension: &'static str,
    pub width_emu: i64,
    pub height_emu: i64,
    pub alt_text: String,
    pub spec: ImageSpec,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationErrorItem {
    pub path: String,
    pub part: String,
    pub description: String,
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidateOutput {
    pub valid: bool,
    pub format: String,
    pub error_count: usize,
    pub errors: Vec<ValidationErrorItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SanitizeSpec {
    #[serde(default = "default_true")]
    pub remove_comments: bool,
    #[serde(default = "default_true")]
    pub accept_revisions: bool,
    #[serde(default = "default_true")]
    pub remove_hidden_sheets: bool,
    #[serde(default)]
    pub remove_hidden_rows_and_columns: bool,
    #[serde(default = "default_true")]
    pub scrub_metadata: bool,
    #[serde(default = "default_true")]
    pub remove_macros: bool,
    #[serde(default)]
    pub remove_external_links: bool,
}

fn default_true() -> bool {
    true
}

impl Default for SanitizeSpec {
    fn default() -> Self {
        Self {
            remove_comments: true,
            accept_revisions: true,
            remove_hidden_sheets: true,
            remove_hidden_rows_and_columns: false,
            scrub_metadata: true,
            remove_macros: true,
            remove_external_links: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SanitizeOutput {
    pub format: String,
    pub comments_removed: usize,
    pub revisions_accepted: usize,
    pub hidden_sheets_found: Vec<String>,
    pub hidden_sheets_removed: Vec<String>,
    pub hidden_rows_removed: usize,
    pub hidden_columns_removed: usize,
    pub metadata_scrubbed: bool,
    pub macros_found: bool,
    pub macros_removed: bool,
    pub external_links_found: Vec<String>,
    pub external_links_removed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractOutput {
    pub format: String,
    pub truncated: bool,
    pub text: String,
    pub tables: Vec<ExtractedTable>,
    pub sheets: Vec<ExtractedSheet>,
    pub slides: Vec<ExtractedSlide>,
    pub metadata: MetadataSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedTable {
    pub name: String,
    pub rows: Vec<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedSheet {
    pub name: String,
    pub hidden: bool,
    pub rows: Vec<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedSlide {
    pub index: usize,
    pub text: String,
    pub notes: String,
    pub tables: Vec<ExtractedTable>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataSummary {
    pub creator: String,
    pub last_modified_by: String,
    pub title: String,
    pub subject: String,
    pub has_macros: bool,
    pub external_links: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportXlsxSpec {
    #[serde(default)]
    pub sheets: Vec<ExportSheetSpec>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSheetSpec {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub freeze_header: bool,
    #[serde(default)]
    pub columns: Option<Vec<ExportColumnSpec>>,
    #[serde(default)]
    pub rows: Option<Vec<Vec<ExportCellSpec>>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportColumnSpec {
    #[serde(default)]
    pub header: Option<String>,
    #[serde(default)]
    pub width: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportCellSpec {
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default, rename = "type")]
    pub cell_type: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportXlsxOutput {
    pub sheet_count: usize,
    pub row_count: usize,
}

pub fn file_ext_lower(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|s| format!(".{}", s.to_ascii_lowercase()))
        .unwrap_or_default()
}

pub fn clean_format_ext(ext: &str) -> Option<(&'static str, &'static str)> {
    match ext {
        ".docx" | ".docm" => Some((".docx", "docx")),
        ".xlsx" | ".xlsm" => Some((".xlsx", "xlsx")),
        ".pptx" | ".pptm" => Some((".pptx", "pptx")),
        _ => None,
    }
}

pub fn validate_cell_ref(cell_ref: &str) -> Option<(String, u32, u32)> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^([A-Z]{1,3})([1-9][0-9]{0,6})$").expect("cell regex"));
    let caps = re.captures(cell_ref)?;
    let col_letters = caps.get(1)?.as_str().to_owned();
    let row: u32 = caps.get(2)?.as_str().parse().ok()?;
    let col = col_letters_to_index(&col_letters)?;
    Some((col_letters, col, row))
}

pub fn col_letters_to_index(letters: &str) -> Option<u32> {
    if letters.is_empty() || letters.len() > 3 {
        return None;
    }
    let mut index = 0u32;
    for b in letters.bytes() {
        if !b.is_ascii_uppercase() {
            return None;
        }
        index = index.checked_mul(26)?.checked_add((b - b'A' + 1) as u32)?;
    }
    Some(index)
}

pub fn col_index_to_letters(mut col: u32) -> String {
    let mut chars = Vec::new();
    while col > 0 {
        let rem = (col - 1) % 26;
        chars.push((b'A' + rem as u8) as char);
        col = (col - 1) / 26;
    }
    chars.into_iter().rev().collect()
}

pub fn parse_range_ref(range: &str) -> Option<(String, u32, String, u32)> {
    let (a, b) = range.split_once(':')?;
    let (c1, _, r1) = validate_cell_ref(a.trim())?;
    let (c2, _, r2) = validate_cell_ref(b.trim())?;
    Some((c1, r1, c2, r2))
}

/// Shifts non-`$`-locked row numbers inside an Excel formula, skipping quoted literals and
/// identifier prefixes ending with digits or function names followed by `(`.
pub fn shift_formula_rows(
    formula: &str,
    threshold_row: u32,
    delta: i64,
    include_eq: bool,
) -> String {
    let bytes = formula.as_bytes();
    let mut out = String::with_capacity(formula.len() + 8);
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\'' || b == b'"' {
            let quote = b;
            out.push(b as char);
            i += 1;
            while i < bytes.len() {
                let c = bytes[i];
                out.push(c as char);
                i += 1;
                if c == quote {
                    if i < bytes.len() && bytes[i] == quote {
                        out.push(quote as char);
                        i += 1;
                    } else {
                        break;
                    }
                }
            }
            continue;
        }
        // Attempt cell ref match starting at optional '$', 1..=3 ASCII letters, optional '$', digits
        let prev_ok = i == 0
            || !(bytes[i - 1].is_ascii_alphanumeric()
                || bytes[i - 1] == b'_'
                || bytes[i - 1] == b'.'
                || bytes[i - 1] == b'$');
        if prev_ok && (b == b'$' || b.is_ascii_uppercase() || b.is_ascii_lowercase()) {
            let start = i;
            let mut j = i;
            if bytes[j] == b'$' {
                j += 1;
            }
            let col_start = j;
            while j < bytes.len() && bytes[j].is_ascii_alphabetic() {
                j += 1;
            }
            let col_len = j - col_start;
            if (1..=3).contains(&col_len) && j < bytes.len() {
                let row_locked = bytes[j] == b'$';
                if row_locked {
                    j += 1;
                }
                let row_start = j;
                while j < bytes.len() && bytes[j].is_ascii_digit() {
                    j += 1;
                }
                let row_len = j - row_start;
                let after = bytes.get(j).copied();
                let next_ok = !matches!(after, Some(b'(') | Some(b'_') | Some(b'.') | Some(b'!'))
                    && !after.is_some_and(|c| c.is_ascii_alphanumeric());
                if (1..=7).contains(&row_len) && bytes[row_start] != b'0' && next_ok {
                    if let Ok(row_num) = formula[row_start..j].parse::<u32>() {
                        let should_shift = if include_eq {
                            row_num >= threshold_row
                        } else {
                            row_num > threshold_row
                        };
                        if !row_locked && should_shift {
                            let new_row = (row_num as i64 + delta).max(1);
                            out.push_str(&formula[start..row_start]);
                            out.push_str(&new_row.to_string());
                            i = j;
                            continue;
                        }
                    }
                    out.push_str(&formula[start..j]);
                    i = j;
                    continue;
                }
            }
        }
        let ch = formula[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub fn shift_print_area_formula(text: &str, threshold_row: u32, delta: i64) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(\$?[A-Z]{1,3})(\$?)([1-9][0-9]{0,6}):(\$?[A-Z]{1,3})(\$?)([1-9][0-9]{0,6})")
            .expect("print area regex")
    });
    re.replace_all(text, |caps: &regex::Captures<'_>| {
        let c1 = &caps[1];
        let d1 = &caps[2];
        let r1: i64 = caps[3].parse().unwrap_or(1);
        let c2 = &caps[4];
        let d2 = &caps[5];
        let r2: i64 = caps[6].parse().unwrap_or(1);
        let t = threshold_row as i64;
        let nr1 = if r1 > t { (r1 + delta).max(1) } else { r1 };
        let nr2 = if r2 >= t { (r2 + delta).max(nr1) } else { r2 };
        format!("{c1}{d1}{nr1}:{c2}{d2}{nr2}")
    })
    .into_owned()
}

pub fn validate_fill_spec(spec: &FillSpec, ext: &str) -> Result<Vec<ValidatedImage>, String> {
    if let Some(reps) = &spec.text_replacements {
        for (k, v) in reps {
            if k.is_empty() {
                return Err("textReplacements keys must be non-empty".to_owned());
            }
            if v.is_none() {
                return Err(format!("textReplacements value for '{k}' must not be null"));
            }
        }
    }
    if let Some(tables) = &spec.tables {
        for table in tables {
            if table.anchor.is_empty() {
                return Err("table anchor must be non-empty".to_owned());
            }
        }
    }
    if let Some(cells) = &spec.cells {
        for cell in cells {
            if validate_cell_ref(&cell.cell).is_none() {
                return Err(format!("invalid cell reference '{}'", cell.cell));
            }
            if let Some(t) = cell.cell_type.as_deref() {
                if !matches!(t, "string" | "number" | "boolean") {
                    return Err(format!("unsupported cell type '{t}'"));
                }
            }
        }
    }
    if let Some(dcells) = &spec.docx_cells {
        for dc in dcells {
            if dc.table_index.unwrap_or(0) < 0 || dc.row_index < 0 || dc.cell_index < 0 {
                return Err("docxCells indices must be non-negative".to_owned());
            }
            if let Some(m) = dc.mode.as_deref() {
                if !matches!(m, "replace" | "append") {
                    return Err(format!("unsupported docxCells mode '{m}'"));
                }
            }
        }
    }
    let mut validated_images = Vec::new();
    if let Some(images) = &spec.images {
        for img in images {
            if !(1..=MAX_IMAGE_DIMENSION_PX).contains(&img.width_px)
                || !(1..=MAX_IMAGE_DIMENSION_PX).contains(&img.height_px)
            {
                return Err("image dimensions must be between 1 and 10000 pixels".to_owned());
            }
            let (mime_static, ext_static, magic): (&'static str, &'static str, &[u8]) =
                match img.mime_type.as_str() {
                    "image/png" => ("image/png", "png", PNG_MAGIC),
                    "image/jpeg" => ("image/jpeg", "jpeg", JPEG_MAGIC),
                    other => return Err(format!("unsupported image mimeType '{other}'")),
                };
            let cleaned: String = img
                .data_base64
                .chars()
                .filter(|c| !c.is_ascii_whitespace())
                .collect();
            let bytes = BASE64_STANDARD
                .decode(&cleaned)
                .map_err(|e| format!("invalid image base64: {e}"))?;
            if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
                return Err("decoded image size must be 1..=16MiB".to_owned());
            }
            if !bytes.starts_with(magic) {
                return Err(format!("image bytes do not match {mime_static} signature"));
            }
            match img.target.as_str() {
                "docx-anchor" => {
                    if ext != ".docx" {
                        return Err("docx-anchor image target requires .docx input".to_owned());
                    }
                    if img.anchor.as_deref().unwrap_or("").is_empty() {
                        return Err("docx-anchor image requires non-empty anchor".to_owned());
                    }
                }
                "docx-cell" => {
                    if ext != ".docx" {
                        return Err("docx-cell image target requires .docx input".to_owned());
                    }
                    if img.table_index.unwrap_or(0) < 0
                        || img.row_index.unwrap_or(-1) < 0
                        || img.cell_index.unwrap_or(-1) < 0
                    {
                        return Err("docx-cell image indices must be non-negative".to_owned());
                    }
                }
                "xlsx-cell" => {
                    if ext != ".xlsx" {
                        return Err("xlsx-cell image target requires .xlsx input".to_owned());
                    }
                    let c = img.cell.as_deref().unwrap_or("");
                    if validate_cell_ref(c).is_none() {
                        return Err(format!("invalid xlsx-cell image cell '{c}'"));
                    }
                    if let Some(tc) = img.to_cell.as_deref().filter(|s| !s.is_empty()) {
                        if validate_cell_ref(tc).is_none() {
                            return Err(format!("invalid xlsx-cell image toCell '{tc}'"));
                        }
                    }
                }
                other => return Err(format!("unsupported image target '{other}'")),
            }
            validated_images.push(ValidatedImage {
                bytes,
                mime_type: mime_static,
                extension: ext_static,
                width_emu: img.width_px as i64 * EMUS_PER_PIXEL,
                height_emu: img.height_px as i64 * EMUS_PER_PIXEL,
                alt_text: img.alt_text.clone().unwrap_or_default(),
                spec: img.clone(),
            });
        }
    }
    Ok(validated_images)
}

pub fn build_global_replacements(spec: &FillSpec) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    if let Some(reps) = &spec.text_replacements {
        for (k, v) in reps {
            if !k.is_empty() {
                if let Some(val) = v {
                    out.insert(k.clone(), val.clone());
                }
            }
        }
    }
    out
}

pub fn fill_document(input: &Path, spec: &FillSpec, output: &Path) -> Result<(), String> {
    if !input.is_file() {
        return Err("input file does not exist".to_owned());
    }
    let in_ext = file_ext_lower(input);
    let out_ext = file_ext_lower(output);
    if !matches!(in_ext.as_str(), ".docx" | ".xlsx" | ".pptx") {
        return Err("only .docx, .xlsx and .pptx inputs are supported".to_owned());
    }
    if out_ext != in_ext {
        return Err(format!("output extension must be {in_ext}"));
    }
    let images = validate_fill_spec(spec, &in_ext)?;
    let mut pkg = opc::OpcPackage::open(input)?;
    let globals = build_global_replacements(spec);
    let tables = spec.tables.as_deref().unwrap_or(&[]);
    match in_ext.as_str() {
        ".docx" => {
            fill_docx::fill_docx(
                &mut pkg,
                &globals,
                tables,
                spec.docx_cells.as_deref().unwrap_or(&[]),
                &images,
            )?;
        }
        ".xlsx" => {
            fill_xlsx::fill_xlsx(
                &mut pkg,
                &globals,
                tables,
                spec.cells.as_deref().unwrap_or(&[]),
                &images,
            )?;
        }
        ".pptx" => {
            fill_pptx::fill_pptx(&mut pkg, &globals, tables)?;
        }
        _ => return Err("unsupported format".to_owned()),
    }
    pkg.save(output)
}
