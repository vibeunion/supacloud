use std::env;
use std::path::PathBuf;
use std::process::ExitCode;
use supacloud_office_converter::convert_legacy_office_to_ooxml;

fn usage() -> &'static str {
    "usage: supacloud-office-converter --input PATH --output PATH"
}

fn argument(args: &[String], name: &str) -> Result<PathBuf, String> {
    let index = args
        .iter()
        .position(|arg| arg == name)
        .ok_or_else(|| usage().to_string())?;
    args.get(index + 1)
        .filter(|value| !value.is_empty() && !value.starts_with('-'))
        .map(PathBuf::from)
        .ok_or_else(|| usage().to_string())
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        println!("{}", usage());
        return ExitCode::SUCCESS;
    }

    let input = match argument(&args, "--input") {
        Ok(path) => path,
        Err(error) => {
            eprintln!("{error}");
            return ExitCode::from(2);
        }
    };
    let output = match argument(&args, "--output") {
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
