#![forbid(unsafe_code)]

#[cfg(all(target_os = "linux", target_env = "musl"))]
#[global_allocator]
static GLOBAL_ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::ExitCode;
use supacloud_office_converter::openxml::{
    export_xlsx::export_xlsx, extract::extract_document, fill_document,
    sanitize::sanitize_document, validate::validate_document, ExportXlsxSpec, FillSpec,
    SanitizeSpec, DEFAULT_MAX_EXTRACT_CHARS, HARD_MAX_EXTRACT_CHARS,
};

const USAGE_TEXT: &str = "usage: supacloud-openxml-helper <fill --input PATH --spec PATH --output PATH | validate --input PATH | sanitize --input PATH --output PATH [--spec PATH] | extract --input PATH [--max-chars N] | export-xlsx --spec PATH --output PATH>";

fn parse_flags(args: &[String], allowed: &[&str]) -> Result<BTreeMap<String, String>, ()> {
    if !args.len().is_multiple_of(2) {
        return Err(());
    }
    let mut map = BTreeMap::new();
    let mut i = 0;
    while i < args.len() {
        let key = args[i].as_str();
        let val = args[i + 1].as_str();
        if !allowed.contains(&key)
            || val.is_empty()
            || val.starts_with('-')
            || map.contains_key(key)
        {
            return Err(());
        }
        map.insert(key.to_owned(), val.to_owned());
        i += 2;
    }
    Ok(map)
}

fn bad_usage() -> ExitCode {
    eprintln!("{USAGE_TEXT}");
    ExitCode::from(2)
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!("{USAGE_TEXT}");
        return ExitCode::SUCCESS;
    }
    let Some(cmd) = args.first().map(String::as_str) else {
        return bad_usage();
    };
    let rest = &args[1..];

    match cmd {
        "fill" => {
            if rest.len() != 6 {
                return bad_usage();
            }
            let Ok(flags) = parse_flags(rest, &["--input", "--spec", "--output"]) else {
                return bad_usage();
            };
            let (Some(input), Some(spec_path), Some(output)) = (
                flags.get("--input"),
                flags.get("--spec"),
                flags.get("--output"),
            ) else {
                return bad_usage();
            };
            let spec_raw = match fs::read_to_string(spec_path) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("fill failed: failed to read spec: {e}");
                    return ExitCode::from(1);
                }
            };
            let spec: FillSpec = match serde_json::from_str(&spec_raw) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("fill failed: invalid spec JSON: {e}");
                    return ExitCode::from(1);
                }
            };
            match fill_document(&PathBuf::from(input), &spec, &PathBuf::from(output)) {
                Ok(()) => ExitCode::SUCCESS,
                Err(msg) => {
                    eprintln!("fill failed: {msg}");
                    ExitCode::from(1)
                }
            }
        }
        "validate" => {
            if rest.len() != 2
                || rest[0] != "--input"
                || rest[1].is_empty()
                || rest[1].starts_with('-')
            {
                return bad_usage();
            }
            match validate_document(&PathBuf::from(&rest[1])) {
                Ok(out) => {
                    println!("{}", serde_json::to_string(&out).unwrap_or_default());
                    if out.valid {
                        ExitCode::SUCCESS
                    } else {
                        ExitCode::from(1)
                    }
                }
                Err(msg) => {
                    eprintln!("{msg}");
                    ExitCode::from(1)
                }
            }
        }
        "sanitize" => {
            if rest.len() != 4 && rest.len() != 6 {
                return bad_usage();
            }
            let Ok(flags) = parse_flags(rest, &["--input", "--output", "--spec"]) else {
                return bad_usage();
            };
            let (Some(input), Some(output)) = (flags.get("--input"), flags.get("--output")) else {
                return bad_usage();
            };
            let spec = match flags.get("--spec") {
                None => SanitizeSpec::default(),
                Some(path) => {
                    let raw = match fs::read_to_string(path) {
                        Ok(s) => s,
                        Err(e) => {
                            eprintln!("sanitize failed: failed to read spec: {e}");
                            return ExitCode::from(1);
                        }
                    };
                    match serde_json::from_str(&raw) {
                        Ok(s) => s,
                        Err(e) => {
                            eprintln!("sanitize failed: invalid spec JSON: {e}");
                            return ExitCode::from(1);
                        }
                    }
                }
            };
            match sanitize_document(&PathBuf::from(input), &PathBuf::from(output), &spec) {
                Ok(out) => {
                    println!("{}", serde_json::to_string(&out).unwrap_or_default());
                    ExitCode::SUCCESS
                }
                Err(msg) => {
                    eprintln!("sanitize failed: {msg}");
                    ExitCode::from(1)
                }
            }
        }
        "extract" => {
            if rest.len() != 2 && rest.len() != 4 {
                return bad_usage();
            }
            let Ok(flags) = parse_flags(rest, &["--input", "--max-chars"]) else {
                return bad_usage();
            };
            let Some(input) = flags.get("--input") else {
                return bad_usage();
            };
            let max_chars = match flags.get("--max-chars") {
                None => DEFAULT_MAX_EXTRACT_CHARS,
                Some(raw) => match raw.parse::<usize>() {
                    Ok(n) if (1..=HARD_MAX_EXTRACT_CHARS).contains(&n) => n,
                    _ => return bad_usage(),
                },
            };
            match extract_document(&PathBuf::from(input), max_chars) {
                Ok(out) => {
                    println!("{}", serde_json::to_string(&out).unwrap_or_default());
                    ExitCode::SUCCESS
                }
                Err(msg) => {
                    eprintln!("extract failed: {msg}");
                    ExitCode::from(1)
                }
            }
        }
        "export-xlsx" => {
            if rest.len() != 4 {
                return bad_usage();
            }
            let Ok(flags) = parse_flags(rest, &["--spec", "--output"]) else {
                return bad_usage();
            };
            let (Some(spec_path), Some(output)) = (flags.get("--spec"), flags.get("--output"))
            else {
                return bad_usage();
            };
            let raw = match fs::read_to_string(spec_path) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("export-xlsx failed: failed to read spec: {e}");
                    return ExitCode::from(1);
                }
            };
            let spec: ExportXlsxSpec = match serde_json::from_str(&raw) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("export-xlsx failed: invalid spec JSON: {e}");
                    return ExitCode::from(1);
                }
            };
            match export_xlsx(&spec, &PathBuf::from(output)) {
                Ok(out) => {
                    println!("{}", serde_json::to_string(&out).unwrap_or_default());
                    ExitCode::SUCCESS
                }
                Err(msg) => {
                    eprintln!("export-xlsx failed: {msg}");
                    ExitCode::from(1)
                }
            }
        }
        _ => bad_usage(),
    }
}
