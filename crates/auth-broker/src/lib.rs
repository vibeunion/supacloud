//! Auth broker crate: pluggable auth-provider operations extracted from
//! `supacloud-control-bff` while preserving its public `tencent_sms` surface
//! through zero-cost re-exports.

#![forbid(unsafe_code)]

pub mod tencent_sms;
