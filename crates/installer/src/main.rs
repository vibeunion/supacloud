#![forbid(unsafe_code)]

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match supacloud_installer::run_installer_cli(&args) {
        Ok(code) => {
            if code != 0 {
                std::process::exit(code);
            }
        }
        Err(err) => {
            eprintln!("supacloud-installer error: {err}");
            std::process::exit(1);
        }
    }
}
