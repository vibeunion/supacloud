#![forbid(unsafe_code)]

pub mod authorize;
pub mod broadcast;
pub mod cluster_cdc;
#[cfg(test)]
mod contract;
pub mod crdt;
pub mod crdt_retention;
pub mod crdt_store;
pub mod embedded;
pub mod filter;
pub mod pgoutput;
pub mod postgres;
pub mod presence;
pub mod protocol;
pub mod server;
pub mod shape_cdc;
pub mod shape_replica_snapshot;
pub mod shape_retention;
pub mod shape_snapshot;
pub mod shape_snapshot_handlers;
pub mod shape_store;
pub mod shape_stream;
pub mod tenant;
pub mod wal;

pub use broadcast::{ChannelHub, TableInvalidationTick};
pub use cluster_cdc::{
    InMemorySlotLeaseStore, PostgresSlotLeaseStore, RealtimeCdcMeshPayload,
    RealtimeClusterCoordinator, RealtimeCrdtMeshPayload, SlotLeaseRecord, SlotLeaseStore,
    DEFAULT_SLOT_LEASE_TTL_MS,
};
pub use crdt::{CrdtPersistenceConfig, CrdtRoomHub, CrdtSubscriberLease};
pub use crdt_retention::{
    CrdtRetentionConfig, CrdtRetentionHandle, CrdtSweepReport, CrdtTenantSweepReport,
};
pub use crdt_store::{
    canonical_crdt_topic, canonical_room_id, CrdtSnapshotStore, MemoryCrdtSnapshotStore,
    PersistedCrdtRecord, PostgresCrdtSnapshotStore, ENSURE_CRDT_SNAPSHOTS_SQL,
};
pub use filter::{ColumnFilter, FilterOp};
pub use pgoutput::{
    build_table_invalidation_ticks, CommittedWalTransaction, DbBroadcastRecord, PgOutputDecoder,
    PgOutputStream, ReplicationFrame,
};
pub use postgres::PostgresListenerManager;
pub use presence::{PresenceDiff, PresenceManager, PresenceMeta};
pub use protocol::{PhoenixV2Message, ProtocolError, RawBinaryBroadcastPush};
pub use embedded::{api_public_broadcast, EmbeddedRealtimeConfig, EmbeddedRealtimeRuntime, PublicBroadcastMessageItem, PublicBroadcastRequest};
pub use server::{create_embedded_router, create_router, AppState};
pub use shape_cdc::{parse_wal2json_v2_mutation, WalMutationKind, WalTableMutation};
pub use shape_retention::{
    ShapeRetentionConfig, ShapeRetentionHandle, ShapeSweepReport, ShapeTenantSweepReport,
};
pub use shape_snapshot::{
    decode_snapshot_cursor, encode_snapshot_cursor, format_pg_lsn, parse_pg_lsn, quote_pg_ident,
    MemoryShapeSnapshotProvider, PostgresShapeSnapshotProvider, RawTableSnapshot,
    ShapeSnapshotPayload, ShapeSnapshotProvider, ShapeSnapshotRow, SnapshotPageRequest,
    SnapshotPreference, SnapshotRlsContext, DEFAULT_MAX_SNAPSHOT_ROWS,
};
pub use shape_store::{
    canonical_shape_key, MemoryShapeStreamStore, PersistedShapeStream, PersistedShapeSummary,
    PostgresShapeStreamStore, ShapeStreamStore, ENSURE_SHAPE_STREAMS_SQL,
};
pub use shape_stream::{
    ShapeChangeEvent, ShapeDefinition, ShapeIngestRow, ShapePersistenceConfig, ShapePullResponse,
    ShapeStreamHub, ShapeSubscriberLease,
};
pub use tenant::{TenantConfig, TenantRegistry};

pub use shape_replica_snapshot::{
    resolve_shape_read_replica_endpoint_from_env, CausalReplicaShapeSnapshotProvider,
};
