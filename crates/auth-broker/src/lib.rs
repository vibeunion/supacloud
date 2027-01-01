//! Auth broker crate: Zero-Fork FerrisKey multi-realm OIDC integration,
//! domestic OIDC federation bridge (WeChat Open/MP, Alipay, DingTalk, WeCom, Feishu),
//! native WeChat Mini-Program `code2Session`, Tencent Cloud SMS OTP challenge/verify,
//! signed FerrisKey webhook -> `auth.users` read-only projection sync, and
//! zero-password-reset GoTrue `bcrypt` user migration.

#![forbid(unsafe_code)]

pub mod ferriskey;
pub mod tencent_sms;
pub mod wechat;
