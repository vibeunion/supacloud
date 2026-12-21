#![forbid(unsafe_code)]

use std::path::Path;

fn main() {
    let all_args: Vec<String> = std::env::args().collect();
    let argv0 = all_args
        .first()
        .and_then(|s| Path::new(s).file_name())
        .and_then(|s| s.to_str())
        .unwrap_or("supacloud-db-governance");
    let rest = &all_args[all_args.len().min(1)..];

    let code = match argv0 {
        "supacloud-sql-impact" => supacloud_db_governance::run_sql_impact_cli(rest),
        "supacloud-db" => supacloud_db_governance::run_supacloud_db_cli(rest),
        _ => match rest.first().map(String::as_str) {
            Some("sql-impact") => supacloud_db_governance::run_sql_impact_cli(&rest[1..]),
            Some("db") => supacloud_db_governance::run_supacloud_db_cli(&rest[1..]),
            _ => supacloud_db_governance::run_supacloud_db_cli(rest),
        },
    };
    if code != 0 {
        std::process::exit(code);
    }
}
