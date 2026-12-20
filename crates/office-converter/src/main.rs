use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::ExitCode;
use supacloud_office_converter::convert_legacy_office_to_ooxml;
use supacloud_office_converter::template::{
    extract_placeholders, render_xml_template, MissingPlaceholderPolicy,
};

fn usage() -> &'static str {
    "usage:\n  \
     supacloud-office-converter --input PATH --output PATH\n  \
     supacloud-office-converter extract-placeholders --input PATH\n  \
     supacloud-office-converter render-xml --input PATH --output PATH (--values-json JSON | --values-file PATH) [--missing keep|empty]"
}

fn opt_value<'a>(args: &'a [String], name: &str) -> Result<&'a str, String> {
    let index = args
        .iter()
        .position(|arg| arg == name)
        .ok_or_else(|| usage().to_string())?;
    args.get(index + 1)
        .map(String::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| usage().to_string())
}

fn opt_path(args: &[String], name: &str) -> Result<PathBuf, String> {
    opt_value(args, name).map(PathBuf::from)
}

fn load_values(args: &[String]) -> Result<BTreeMap<String, String>, String> {
    let raw = if args.iter().any(|a| a == "--values-json") {
        opt_value(args, "--values-json")?.to_owned()
    } else if args.iter().any(|a| a == "--values-file") {
        let path = opt_path(args, "--values-file")?;
        fs::read_to_string(&path).map_err(|e| format!("failed to read values file: {e}"))?
    } else {
        return Err(usage().to_string());
    };
    let parsed: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("invalid values JSON: {e}"))?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| "values JSON must be an object".to_string())?;
    let mut map = BTreeMap::new();
    for (k, v) in obj {
        let text = match v {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Null => String::new(),
            other => other.to_string(),
        };
        map.insert(k.clone(), text);
    }
    Ok(map)
}

fn run_extract_placeholders(args: &[String]) -> ExitCode {
    let input = match opt_path(args, "--input") {
        Ok(path) => path,
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::from(2);
        }
    };
    let xml = match fs::read_to_string(&input) {
        Ok(content) => content,
        Err(err) => {
            eprintln!("failed to read input XML: {err}");
            return ExitCode::from(1);
        }
    };
    let tokens = extract_placeholders(&xml);
    match serde_json::to_string(&tokens) {
        Ok(out) => {
            println!("{out}");
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("failed to serialize placeholders: {err}");
            ExitCode::from(1)
        }
    }
}

fn run_render_xml(args: &[String]) -> ExitCode {
    let input = match opt_path(args, "--input") {
        Ok(path) => path,
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::from(2);
        }
    };
    let output = match opt_path(args, "--output") {
        Ok(path) => path,
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::from(2);
        }
    };
    let values = match load_values(args) {
        Ok(v) => v,
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::from(2);
        }
    };
    let policy = if args.iter().any(|a| a == "--missing") {
        match opt_value(args, "--missing") {
            Ok("keep") => MissingPlaceholderPolicy::KeepToken,
            Ok("empty") => MissingPlaceholderPolicy::ReplaceEmpty,
            _ => {
                eprintln!("{}", usage());
                return ExitCode::from(2);
            }
        }
    } else {
        MissingPlaceholderPolicy::KeepToken
    };

    let xml = match fs::read_to_string(&input) {
        Ok(content) => content,
        Err(err) => {
            eprintln!("failed to read input XML: {err}");
            return ExitCode::from(1);
        }
    };
    let rendered = render_xml_template(&xml, &values, policy);
    if let Err(err) = fs::write(&output, rendered) {
        eprintln!("failed to write rendered XML: {err}");
        return ExitCode::from(1);
    }
    ExitCode::SUCCESS
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() || args.iter().any(|arg| arg == "--help" || arg == "-h") {
        println!("{}", usage());
        return ExitCode::SUCCESS;
    }

    match args[0].as_str() {
        "extract-placeholders" => return run_extract_placeholders(&args[1..]),
        "render-xml" => return run_render_xml(&args[1..]),
        _ => {}
    }

    let input = match opt_path(&args, "--input") {
        Ok(path) => path,
        Err(error) => {
            eprintln!("{error}");
            return ExitCode::from(2);
        }
    };
    let output = match opt_path(&args, "--output") {
        Ok(path) => path,
        Err(error) => {
            eprintln!("{error}");
            return ExitCode::from(2);
        }
    };
    if args.iter().any(|arg| {
        arg != "--input"
            && arg != "--output"
            && arg != input.to_string_lossy().as_ref()
            && arg != output.to_string_lossy().as_ref()
    }) {
        eprintln!("{}", usage());
        return ExitCode::from(2);
    }

    match convert_legacy_office_to_ooxml(&input, &output) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::from(1)
        }
    }
}
