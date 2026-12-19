//! Re-exports canonical Supabase Realtime `postgres_changes` filter parser & matcher
//! from `supacloud-realtime-core` so gateway and embedded core share a single implementation.

pub use supacloud_realtime_core::filter::{ColumnFilter, FilterOp};

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn shared_realtime_core_filter_matches_expected_rows() {
        let f = ColumnFilter::parse("status=in.(open,pending)").expect("valid filter");
        assert!(f.matches(&json!({"status": "open"})));
        assert!(!f.matches(&json!({"status": "closed"})));
    }
}
