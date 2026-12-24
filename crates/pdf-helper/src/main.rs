#[cfg(all(target_os = "linux", target_env = "musl"))]
#[global_allocator]
static GLOBAL_ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

use std::env;
use std::path::PathBuf;
use std::process::ExitCode;

use serde::Serialize;

use supacloud_pdf_helper::ops::{run_extract, run_info, run_merge, run_scrub, run_split};
use supacloud_pdf_helper::render::run_thumbnail;
use supacloud_pdf_helper::watermark::{run_watermark, WatermarkOptions};

const USAGE: &str = "\
usage: supacloud-pdf-helper <command> [options]

commands:
  info       --input PATH
  merge      --input PATH --input PATH [--input PATH ...] --output PATH
  split      --input PATH --pages RANGE --output PATH
  watermark  --input PATH --output PATH --text TEXT [--opacity 0.18] [--angle 45] [--font-size 36] [--tile] [--font PATH]
  scrub      --input PATH --output PATH [--remove-annotations]
  extract    --input PATH [--pages RANGE] [--max-chars 2000000]
  thumbnail  --input PATH --output PATH [--page 1] [--dpi 150] [--max-width 800]";

fn next_value(args: &[String], index: &mut usize, flag: &str) -> Result<String, String> {
    let val = args
        .get(*index + 1)
        .filter(|v| !v.is_empty() && !v.starts_with('-'))
        .cloned()
        .ok_or_else(|| format!("missing or invalid value for {flag}"))?;
    *index += 2;
    Ok(val)
}

fn next_raw_value(args: &[String], index: &mut usize, flag: &str) -> Result<String, String> {
    let val = args
        .get(*index + 1)
        .filter(|v| !v.is_empty())
        .cloned()
        .ok_or_else(|| format!("missing or invalid value for {flag}"))?;
    *index += 2;
    Ok(val)
}

fn print_json<T: Serialize>(value: &T) -> Result<(), String> {
    let json = serde_json::to_string(value)
        .map_err(|e| format!("failed to serialize output JSON: {e}"))?;
    println!("{json}");
    Ok(())
}

fn dispatch(args: &[String]) -> Result<(), (u8, String)> {
    let Some(cmd) = args.first().map(String::as_str) else {
        return Err((2, USAGE.to_string()));
    };
    let rest = &args[1..];

    match cmd {
        "info" => {
            let mut input: Option<PathBuf> = None;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--input" if input.is_none() => {
                        input = Some(PathBuf::from(
                            next_value(rest, &mut i, "--input").map_err(|e| (2, e))?,
                        ));
                    }
                    other => return Err((2, format!("unexpected argument '{other}'\n{USAGE}"))),
                }
            }
            let input = input.ok_or_else(|| (2, USAGE.to_string()))?;
            let out = run_info(&input).map_err(|e| (1, e))?;
            print_json(&out).map_err(|e| (1, e))
        }
        "merge" => {
            let mut inputs: Vec<PathBuf> = Vec::new();
            let mut output: Option<PathBuf> = None;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--input" => {
                        inputs.push(PathBuf::from(
                            next_value(rest, &mut i, "--input").map_err(|e| (2, e))?,
                        ));
                    }
                    "--output" if output.is_none() => {
                        output = Some(PathBuf::from(
                            next_value(rest, &mut i, "--output").map_err(|e| (2, e))?,
                        ));
                    }
                    other => return Err((2, format!("unexpected argument '{other}'\n{USAGE}"))),
                }
            }
            let output = output.ok_or_else(|| (2, USAGE.to_string()))?;
            if inputs.len() < 2 {
                return Err((2, "merge requires at least two --input files".to_string()));
            }
            let out = run_merge(&inputs, &output).map_err(|e| (1, e))?;
            print_json(&out).map_err(|e| (1, e))
        }
        "split" => {
            let mut input: Option<PathBuf> = None;
            let mut pages: Option<String> = None;
            let mut output: Option<PathBuf> = None;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--input" if input.is_none() => {
                        input = Some(PathBuf::from(
                            next_value(rest, &mut i, "--input").map_err(|e| (2, e))?,
                        ));
                    }
                    "--pages" if pages.is_none() => {
                        pages = Some(next_value(rest, &mut i, "--pages").map_err(|e| (2, e))?);
                    }
                    "--output" if output.is_none() => {
                        output = Some(PathBuf::from(
                            next_value(rest, &mut i, "--output").map_err(|e| (2, e))?,
                        ));
                    }
                    other => return Err((2, format!("unexpected argument '{other}'\n{USAGE}"))),
                }
            }
            let input = input.ok_or_else(|| (2, USAGE.to_string()))?;
            let pages = pages.ok_or_else(|| (2, USAGE.to_string()))?;
            let output = output.ok_or_else(|| (2, USAGE.to_string()))?;
            let out = run_split(&input, &pages, &output).map_err(|e| (1, e))?;
            print_json(&out).map_err(|e| (1, e))
        }
        "watermark" => {
            let mut input: Option<PathBuf> = None;
            let mut output: Option<PathBuf> = None;
            let mut text: Option<String> = None;
            let mut opacity: f32 = 0.18;
            let mut angle: f32 = 45.0;
            let mut font_size: f32 = 36.0;
            let mut tile = false;
            let mut font_path: Option<PathBuf> = None;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--input" if input.is_none() => {
                        input = Some(PathBuf::from(
                            next_value(rest, &mut i, "--input").map_err(|e| (2, e))?,
                        ));
                    }
                    "--output" if output.is_none() => {
                        output = Some(PathBuf::from(
                            next_value(rest, &mut i, "--output").map_err(|e| (2, e))?,
                        ));
                    }
                    "--text" if text.is_none() => {
                        text = Some(next_raw_value(rest, &mut i, "--text").map_err(|e| (2, e))?);
                    }
                    "--opacity" => {
                        let raw = next_value(rest, &mut i, "--opacity").map_err(|e| (2, e))?;
                        opacity = raw
                            .parse::<f32>()
                            .map_err(|_| (2, "invalid --opacity".to_string()))?;
                    }
                    "--angle" => {
                        let raw = next_raw_value(rest, &mut i, "--angle").map_err(|e| (2, e))?;
                        angle = raw
                            .parse::<f32>()
                            .map_err(|_| (2, "invalid --angle".to_string()))?;
                    }
                    "--font-size" => {
                        let raw = next_value(rest, &mut i, "--font-size").map_err(|e| (2, e))?;
                        font_size = raw
                            .parse::<f32>()
                            .map_err(|_| (2, "invalid --font-size".to_string()))?;
                    }
                    "--tile" => {
                        tile = true;
                        i += 1;
                    }
                    "--font" if font_path.is_none() => {
                        font_path = Some(PathBuf::from(
                            next_value(rest, &mut i, "--font").map_err(|e| (2, e))?,
                        ));
                    }
                    other => return Err((2, format!("unexpected argument '{other}'\n{USAGE}"))),
                }
            }
            let input = input.ok_or_else(|| (2, USAGE.to_string()))?;
            let output = output.ok_or_else(|| (2, USAGE.to_string()))?;
            let text = text.ok_or_else(|| (2, USAGE.to_string()))?;
            let options = WatermarkOptions {
                text,
                opacity,
                angle,
                font_size,
                tile,
                font_path,
            };
            let out = run_watermark(&input, &output, &options).map_err(|e| (1, e))?;
            print_json(&out).map_err(|e| (1, e))
        }
        "scrub" => {
            let mut input: Option<PathBuf> = None;
            let mut output: Option<PathBuf> = None;
            let mut remove_annotations = false;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--input" if input.is_none() => {
                        input = Some(PathBuf::from(
                            next_value(rest, &mut i, "--input").map_err(|e| (2, e))?,
                        ));
                    }
                    "--output" if output.is_none() => {
                        output = Some(PathBuf::from(
                            next_value(rest, &mut i, "--output").map_err(|e| (2, e))?,
                        ));
                    }
                    "--remove-annotations" => {
                        remove_annotations = true;
                        i += 1;
                    }
                    other => return Err((2, format!("unexpected argument '{other}'\n{USAGE}"))),
                }
            }
            let input = input.ok_or_else(|| (2, USAGE.to_string()))?;
            let output = output.ok_or_else(|| (2, USAGE.to_string()))?;
            let out = run_scrub(&input, &output, remove_annotations).map_err(|e| (1, e))?;
            print_json(&out).map_err(|e| (1, e))
        }
        "extract" => {
            let mut input: Option<PathBuf> = None;
            let mut pages: Option<String> = None;
            let mut max_chars: Option<usize> = None;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--input" if input.is_none() => {
                        input = Some(PathBuf::from(
                            next_value(rest, &mut i, "--input").map_err(|e| (2, e))?,
                        ));
                    }
                    "--pages" if pages.is_none() => {
                        pages = Some(next_value(rest, &mut i, "--pages").map_err(|e| (2, e))?);
                    }
                    "--max-chars" if max_chars.is_none() => {
                        let raw = next_value(rest, &mut i, "--max-chars").map_err(|e| (2, e))?;
                        max_chars = Some(
                            raw.parse::<usize>()
                                .map_err(|_| (2, "invalid --max-chars".to_string()))?,
                        );
                    }
                    other => return Err((2, format!("unexpected argument '{other}'\n{USAGE}"))),
                }
            }
            let input = input.ok_or_else(|| (2, USAGE.to_string()))?;
            let out = run_extract(&input, pages.as_deref(), max_chars).map_err(|e| (1, e))?;
            print_json(&out).map_err(|e| (1, e))
        }
        "thumbnail" => {
            let mut input: Option<PathBuf> = None;
            let mut output: Option<PathBuf> = None;
            let mut page: usize = 1;
            let mut dpi: u32 = 150;
            let mut max_width: u32 = 800;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--input" if input.is_none() => {
                        input = Some(PathBuf::from(
                            next_value(rest, &mut i, "--input").map_err(|e| (2, e))?,
                        ));
                    }
                    "--output" if output.is_none() => {
                        output = Some(PathBuf::from(
                            next_value(rest, &mut i, "--output").map_err(|e| (2, e))?,
                        ));
                    }
                    "--page" => {
                        let raw = next_value(rest, &mut i, "--page").map_err(|e| (2, e))?;
                        page = raw
                            .parse::<usize>()
                            .map_err(|_| (2, "invalid --page".to_string()))?;
                    }
                    "--dpi" => {
                        let raw = next_value(rest, &mut i, "--dpi").map_err(|e| (2, e))?;
                        dpi = raw
                            .parse::<u32>()
                            .map_err(|_| (2, "invalid --dpi".to_string()))?;
                    }
                    "--max-width" => {
                        let raw = next_value(rest, &mut i, "--max-width").map_err(|e| (2, e))?;
                        max_width = raw
                            .parse::<u32>()
                            .map_err(|_| (2, "invalid --max-width".to_string()))?;
                    }
                    other => return Err((2, format!("unexpected argument '{other}'\n{USAGE}"))),
                }
            }
            let input = input.ok_or_else(|| (2, USAGE.to_string()))?;
            let output = output.ok_or_else(|| (2, USAGE.to_string()))?;
            let out = run_thumbnail(&input, &output, page, dpi, max_width).map_err(|e| (1, e))?;
            print_json(&out).map_err(|e| (1, e))
        }
        _ => Err((2, format!("unknown command '{cmd}'\n{USAGE}"))),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        println!("{USAGE}");
        return ExitCode::SUCCESS;
    }

    match dispatch(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err((code, message)) => {
            eprintln!("{message}");
            ExitCode::from(code)
        }
    }
}
