#![forbid(unsafe_code)]
//! Transport-agnostic SupaCloud Realtime protocol & Yrs CRDT core.
//!
//! Owns Phoenix frame codec, `postgres_changes` matching, presence bookkeeping,
//! CRDT room state, and local-first Shape ring windows linked directly by
//! `supacloud-realtime-gateway` and `supacloud-standalone`.

pub mod crdt;
pub mod filter;
pub mod presence;
pub mod protocol;
pub mod search_fusion;
pub mod session;
pub mod shape;

pub use crdt::{
    CrdtCompactResult, CrdtLwwOp, CrdtMode, CrdtRoomSnapshot, CrdtRoomState, CrdtRoomSummary,
    CrdtUpdateFrame, LwwEntry,
};
pub use filter::ColumnFilter;
pub use presence::PresenceManager;
pub use protocol::{Frame, Vsn};
pub use session::{Effect, Outcome, OutgoingFrame, Session};
pub use shape::{
    align_snapshot_with_ring, apply_key_membership, canonical_shape_key, decode_indexed_cursor,
    decode_snapshot_cursor, encode_indexed_cursor, encode_snapshot_cursor, filter_rls_deltas,
    format_pg_lsn, matches_and_project, matches_where_eq, matches_where_eq_with_coercion,
    parse_pg_lsn, project_delete_record, project_record_columns, pull_ring_window,
    record_contains_all_filter_columns, CoreShapeDefinition, ShapeChangeEvent, ShapeCoreEngine,
    ShapePullWindow, ShapeSnapshotAlignment,
};
