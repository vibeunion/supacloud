//! Shared logical replication feed configuration and identifier escaping helpers.
//!
//! Runtime CDC streaming is implemented in `crate::pgoutput` using PostgreSQL's
//! built-in `pgoutput` logical replication protocol over `CopyBoth`.

use std::time::Duration;

pub(crate) const DEFAULT_PUBLICATION: &str = "supabase_realtime";
pub(crate) const DEFAULT_POLL_INTERVAL_MS: u64 = 100;
pub(crate) const DEFAULT_POLL_MAX_CHANGES: i32 = 100;
pub(crate) const DEFAULT_POLL_MAX_RECORD_BYTES: usize = 1_048_576;

#[derive(Debug, Clone)]
pub(crate) struct ChangeFeed {
    pub publication: String,
    pub slot: String,
    #[cfg_attr(not(test), allow(dead_code))]
    pub interval: Duration,
    #[cfg_attr(not(test), allow(dead_code))]
    pub max_changes: i32,
    #[cfg_attr(not(test), allow(dead_code))]
    pub max_record_bytes: usize,
}

impl ChangeFeed {
    pub(crate) fn new(
        publication: String,
        slot: String,
        poll_interval_ms: u64,
        max_changes: i32,
        max_record_bytes: i32,
    ) -> Self {
        Self {
            publication,
            slot,
            interval: Duration::from_millis(poll_interval_ms.max(10)),
            max_changes: max_changes.max(1),
            max_record_bytes: usize::try_from(max_record_bytes)
                .ok()
                .filter(|bytes| *bytes > 0)
                .unwrap_or(DEFAULT_POLL_MAX_RECORD_BYTES),
        }
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct PublicationFilter {
    pub actions: String,
    pub tables: String,
}

impl PublicationFilter {
    #[allow(dead_code)]
    pub(crate) fn is_empty(&self) -> bool {
        self.actions.is_empty() || self.tables.is_empty()
    }
}

#[allow(dead_code)]
pub(crate) fn escape_identifier(name: &str) -> String {
    let mut escaped = String::with_capacity(name.len());
    for character in name.chars() {
        if character == '\\' || character == ',' || character == '.' || character.is_whitespace() {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    escaped
}

#[allow(dead_code)]
pub(crate) fn add_tables<'a>(tables: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    tables
        .into_iter()
        .map(|(schema, table)| {
            format!("{}.{}", escape_identifier(schema), escape_identifier(table))
        })
        .collect::<Vec<_>>()
        .join(",")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escape_identifier_matches_the_sql_rule() {
        assert_eq!(escape_identifier("public"), "public");
        assert_eq!(escape_identifier("my_table"), "my_table");
        assert_eq!(escape_identifier("with space"), "with\\ space");
        assert_eq!(escape_identifier("a,b"), "a\\,b");
        assert_eq!(escape_identifier("a.b"), "a\\.b");
        assert_eq!(escape_identifier("a\\b"), "a\\\\b");
        assert_eq!(escape_identifier("tab\there"), "tab\\\there");
    }

    #[test]
    fn add_tables_joins_escaped_pairs() {
        assert_eq!(
            add_tables([("public", "todos"), ("odd schema", "a,b")]),
            "public.todos,odd\\ schema.a\\,b"
        );
        assert_eq!(add_tables(Vec::<(&str, &str)>::new()), "");
    }

    #[test]
    fn the_feed_clamps_its_poll_parameters() {
        let feed = ChangeFeed::new("pub".into(), "slot".into(), 0, 0, -5);
        assert_eq!(feed.interval, Duration::from_millis(10));
        assert_eq!(feed.max_changes, 1);
        assert_eq!(feed.max_record_bytes, DEFAULT_POLL_MAX_RECORD_BYTES);
    }
}
