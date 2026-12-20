//! C ABI for embedding the Realtime core.
//!
//! The contract is deliberately byte-oriented: callers pass UTF-8 JSON and get
//! back UTF-8 JSON. No Rust type, allocator, thread or async runtime crosses the
//! boundary, so the same `.so` / `.dylib` / `.dll` can be loaded with `bun:ffi`
//! or any other C FFI consumer.
//!
//! ```text
//! ScSession *session = sc_realtime_core_new(NULL, 0);
//! ScBuffer  *reply   = sc_realtime_core_handle(session, req_ptr, req_len);
//! const uint8_t *out = sc_realtime_core_buffer_data(reply);
//! size_t          n  = sc_realtime_core_buffer_len(reply);
//! sc_realtime_core_buffer_free(reply);
//! sc_realtime_core_free(session);
//! ```
//!
//! Every function validates pointers and never unwinds across the boundary.

use crate::session::Session;
use crate::shape::ShapeCoreEngine;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;
use std::slice;
use std::sync::Mutex;

/// Bumped whenever the ABI or the JSON command/response schema changes.
///
/// Optional request fields an older core simply ignores (and that only affect
/// performance, not behaviour) do not need a bump; `record_ref` is one, so a
/// staged core from before it still produces correct frames, just slower.
pub const ABI_VERSION: u32 = 1;

/// Owned byte buffer returned to the host. Must be released with
/// [`sc_realtime_core_buffer_free`].
#[repr(C)]
pub struct ScBuffer {
    data: *mut u8,
    len: usize,
    cap: usize,
}

impl ScBuffer {
    fn from_vec(bytes: Vec<u8>) -> *mut ScBuffer {
        let mut bytes = bytes;
        let buffer = ScBuffer {
            data: bytes.as_mut_ptr(),
            len: bytes.len(),
            cap: bytes.capacity(),
        };
        std::mem::forget(bytes);
        Box::into_raw(Box::new(buffer))
    }

    fn into_vec(self) -> Vec<u8> {
        if self.data.is_null() || self.cap == 0 {
            return Vec::new();
        }
        // SAFETY: `data`/`len`/`cap` came from `Vec::into_raw_parts`-equivalent
        // bookkeeping in `from_vec`, and the buffer is freed exactly once.
        unsafe { Vec::from_raw_parts(self.data, self.len, self.cap) }
    }
}

static LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);

fn set_last_error(message: impl Into<String>) {
    if let Ok(mut slot) = LAST_ERROR.lock() {
        *slot = Some(message.into());
    }
}

fn take_last_error() -> Option<String> {
    LAST_ERROR.lock().ok().and_then(|mut slot| slot.take())
}

unsafe fn request_bytes<'a>(data: *const u8, len: usize) -> Result<&'a [u8], String> {
    if len == 0 {
        return Ok(&[]);
    }
    if data.is_null() {
        return Err("request pointer is null".into());
    }
    Ok(slice::from_raw_parts(data, len))
}

unsafe fn request_str<'a>(data: *const u8, len: usize) -> Result<&'a str, String> {
    let bytes = request_bytes(data, len)?;
    std::str::from_utf8(bytes).map_err(|e| format!("request is not UTF-8: {e}"))
}

/// Returns the ABI version the loaded library was built with.
#[no_mangle]
pub extern "C" fn sc_realtime_core_abi_version() -> u32 {
    ABI_VERSION
}

/// Create an isolated core session.
///
/// `config` is reserved for forward-compatible limits and is currently parsed
/// only to reject malformed JSON. Returns null on failure; consult
/// [`sc_realtime_core_last_error`].
///
/// # Safety
/// `config` must point to `config_len` readable bytes or be null with length 0.
#[no_mangle]
pub unsafe extern "C" fn sc_realtime_core_new(
    config: *const u8,
    config_len: usize,
) -> *mut Session {
    let result = catch_unwind(AssertUnwindSafe(|| {
        if config_len > 0 {
            let raw = request_str(config, config_len)?;
            if !raw.trim().is_empty() {
                serde_json::from_str::<serde_json::Value>(raw)
                    .map_err(|e| format!("invalid core config: {e}"))?;
            }
        }
        Ok::<_, String>(Box::into_raw(Box::new(Session::new())))
    }));

    match result {
        Ok(Ok(session)) => session,
        Ok(Err(message)) => {
            set_last_error(message);
            ptr::null_mut()
        }
        Err(_) => {
            set_last_error("panic while creating realtime core session");
            ptr::null_mut()
        }
    }
}

/// Release a session created by [`sc_realtime_core_new`].
///
/// # Safety
/// `session` must be null or a pointer returned by `sc_realtime_core_new` that
/// has not already been freed.
#[no_mangle]
pub unsafe extern "C" fn sc_realtime_core_free(session: *mut Session) {
    if session.is_null() {
        return;
    }
    let _ = catch_unwind(AssertUnwindSafe(|| drop(Box::from_raw(session))));
}

/// Execute one JSON command.
///
/// Returns an owned JSON response buffer, or null on failure. The response
/// always contains `frames`, `effects` and `errors` arrays.
///
/// # Safety
/// `session` must be valid for the duration of the call. `request` must point
/// to `request_len` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn sc_realtime_core_handle(
    session: *mut Session,
    request: *const u8,
    request_len: usize,
) -> *mut ScBuffer {
    if session.is_null() {
        set_last_error("session pointer is null");
        return ptr::null_mut();
    }
    let result = catch_unwind(AssertUnwindSafe(|| {
        let raw = request_str(request, request_len)?;
        let session = &mut *session;
        Ok::<_, String>(session.handle_json(raw).into_bytes())
    }));

    match result {
        Ok(Ok(bytes)) => ScBuffer::from_vec(bytes),
        Ok(Err(message)) => {
            set_last_error(message);
            ptr::null_mut()
        }
        Err(_) => {
            set_last_error("panic while handling realtime core request");
            ptr::null_mut()
        }
    }
}

/// # Safety
/// `buffer` must be null or a pointer returned by this library.
#[no_mangle]
pub unsafe extern "C" fn sc_realtime_core_buffer_data(buffer: *const ScBuffer) -> *const u8 {
    if buffer.is_null() {
        return ptr::null();
    }
    (*buffer).data
}

/// # Safety
/// `buffer` must be null or a pointer returned by this library.
#[no_mangle]
pub unsafe extern "C" fn sc_realtime_core_buffer_len(buffer: *const ScBuffer) -> usize {
    if buffer.is_null() {
        return 0;
    }
    (*buffer).len
}

/// # Safety
/// `buffer` must be null or a pointer returned by this library and must not be
/// freed twice.
#[no_mangle]
pub unsafe extern "C" fn sc_realtime_core_buffer_free(buffer: *mut ScBuffer) {
    if buffer.is_null() {
        return;
    }
    let boxed = Box::from_raw(buffer);
    let _ = boxed.into_vec();
}

/// Returns and clears the last error as an owned JSON string buffer.
#[no_mangle]
pub extern "C" fn sc_realtime_core_last_error() -> *mut ScBuffer {
    let message = take_last_error().unwrap_or_default();
    ScBuffer::from_vec(serde_json::to_vec(&message).unwrap_or_else(|_| b"\"\"".to_vec()))
}

/// ABI v2 fast-path: processes a raw Realtime v2 binary broadcast push frame (`[0x03, ...]`)
/// directly without caller-side JSON stringification.
///
/// # Safety
/// `session` must be valid; `conn_id` and `frame` must point to `conn_id_len` / `frame_len` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn sc_realtime_core_handle_binary_v2(
    session: *mut Session,
    conn_id: *const u8,
    conn_id_len: usize,
    frame: *const u8,
    frame_len: usize,
) -> *mut ScBuffer {
    if session.is_null() {
        set_last_error("session pointer is null");
        return ptr::null_mut();
    }
    let result = catch_unwind(AssertUnwindSafe(|| {
        let cid = request_str(conn_id, conn_id_len)?;
        let raw_frame = request_bytes(frame, frame_len)?;
        let session = &mut *session;
        Ok::<_, String>(
            session
                .handle_binary_broadcast_v2(cid, raw_frame)?
                .into_bytes(),
        )
    }));

    match result {
        Ok(Ok(bytes)) => ScBuffer::from_vec(bytes),
        Ok(Err(message)) => {
            set_last_error(message);
            ptr::null_mut()
        }
        Err(_) => {
            set_last_error("panic while handling binary v2 realtime frame");
            ptr::null_mut()
        }
    }
}

/// ABI v2 zero-JSON Yrs CRDT merger: accepts packed `[u32_le_len][yjs_v1_update_bytes]...`
/// directly from `Uint8Array` across `bun:ffi` and returns the compacted Yjs v1 state update bytes.
///
/// # Safety
/// `packed` must point to `packed_len` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn sc_realtime_core_yrs_merge_v2(
    packed: *const u8,
    packed_len: usize,
) -> *mut ScBuffer {
    use yrs::updates::decoder::Decode;
    use yrs::{Doc, ReadTxn, StateVector, Transact, Update};

    let result = catch_unwind(AssertUnwindSafe(|| {
        let buf = request_bytes(packed, packed_len)?;
        let doc = Doc::new();
        let mut offset = 0usize;
        {
            let mut txn = doc.transact_mut();
            while offset + 4 <= buf.len() {
                let len = u32::from_le_bytes([
                    buf[offset],
                    buf[offset + 1],
                    buf[offset + 2],
                    buf[offset + 3],
                ]) as usize;
                offset += 4;
                if offset + len > buf.len() {
                    return Err("truncated packed Yjs update frame".to_owned());
                }
                let slice = &buf[offset..offset + len];
                offset += len;
                let update =
                    Update::decode_v1(slice).map_err(|e| format!("invalid Yjs v1 update: {e}"))?;
                txn.apply_update(update)
                    .map_err(|e| format!("failed to apply Yjs v1 update: {e}"))?;
            }
            if offset != buf.len() {
                return Err("trailing bytes in packed Yjs update stream".to_owned());
            }
        }
        let compacted = doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        Ok::<_, String>(compacted)
    }));

    match result {
        Ok(Ok(bytes)) => ScBuffer::from_vec(bytes),
        Ok(Err(message)) => {
            set_last_error(message);
            ptr::null_mut()
        }
        Err(_) => {
            set_last_error("panic while merging Yrs updates over binary ABI v2");
            ptr::null_mut()
        }
    }
}

/// Create an isolated synchronous Shape state-machine engine for `bun:ffi` hosts.
#[no_mangle]
pub extern "C" fn sc_realtime_core_shape_new() -> *mut ShapeCoreEngine {
    match catch_unwind(|| Box::into_raw(Box::new(ShapeCoreEngine::new()))) {
        Ok(engine) => engine,
        Err(_) => {
            set_last_error("panic while creating realtime core shape engine");
            ptr::null_mut()
        }
    }
}

/// Release a Shape engine created by [`sc_realtime_core_shape_new`].
///
/// # Safety
/// `engine` must be null or a pointer returned by `sc_realtime_core_shape_new`
/// that has not already been freed.
#[no_mangle]
pub unsafe extern "C" fn sc_realtime_core_shape_free(engine: *mut ShapeCoreEngine) {
    if engine.is_null() {
        return;
    }
    let _ = catch_unwind(AssertUnwindSafe(|| drop(Box::from_raw(engine))));
}

/// Execute one UTF-8 JSON Shape command against [`ShapeCoreEngine`] and return an
/// owned UTF-8 JSON [`ScBuffer`].
///
/// # Safety
/// `engine` must be valid for the duration of the call; `request` must point to
/// `request_len` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn sc_realtime_core_shape_handle(
    engine: *mut ShapeCoreEngine,
    request: *const u8,
    request_len: usize,
) -> *mut ScBuffer {
    if engine.is_null() {
        set_last_error("shape engine pointer is null");
        return ptr::null_mut();
    }
    let result = catch_unwind(AssertUnwindSafe(|| {
        let raw = request_str(request, request_len)?;
        let engine = &mut *engine;
        Ok::<_, String>(engine.handle_json(raw).into_bytes())
    }));

    match result {
        Ok(Ok(bytes)) => ScBuffer::from_vec(bytes),
        Ok(Err(message)) => {
            set_last_error(message);
            ptr::null_mut()
        }
        Err(_) => {
            set_last_error("panic while handling realtime core shape command");
            ptr::null_mut()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CString;

    fn handle(session: *mut Session, request: &str) -> serde_json::Value {
        let c = CString::new(request).unwrap();
        unsafe {
            let buffer = sc_realtime_core_handle(session, c.as_ptr() as *const u8, request.len());
            assert!(!buffer.is_null());
            let data = sc_realtime_core_buffer_data(buffer);
            let len = sc_realtime_core_buffer_len(buffer);
            let bytes = slice::from_raw_parts(data, len).to_vec();
            sc_realtime_core_buffer_free(buffer);
            serde_json::from_slice(&bytes).unwrap()
        }
    }

    #[test]
    fn abi_roundtrip() {
        assert_eq!(sc_realtime_core_abi_version(), 1);
        let session = unsafe { sc_realtime_core_new(ptr::null(), 0) };
        assert!(!session.is_null());

        let out = handle(
            session,
            r#"{"op":"frame","connection_id":"c1","frame":["1","1","phoenix","heartbeat",{}]}"#,
        );
        assert_eq!(out["frames"][0]["frame"][3], serde_json::json!("phx_reply"));

        unsafe { sc_realtime_core_free(session) };
    }

    #[test]
    fn errors_do_not_unwind() {
        let session = unsafe { sc_realtime_core_new(ptr::null(), 0) };
        let out = handle(session, r#"{"op":"nope"}"#);
        assert_eq!(out["frames"].as_array().unwrap().len(), 0);
        assert_eq!(out["errors"].as_array().unwrap().len(), 1);
        unsafe { sc_realtime_core_free(session) };
    }

    #[test]
    fn binary_v2_yrs_merge_compacts_without_json_or_base64() {
        use yrs::{Doc, GetString, ReadTxn, StateVector, Text, Transact};
        let d1 = Doc::with_client_id(11);
        let u1 = {
            let txt = d1.get_or_insert_text("body");
            let mut txn = d1.transact_mut();
            txt.insert(&mut txn, 0, "Rust");
            txn.encode_state_as_update_v1(&StateVector::default())
        };
        let d2 = Doc::with_client_id(22);
        let u2 = {
            let txt = d2.get_or_insert_text("body");
            let mut txn = d2.transact_mut();
            txt.insert(&mut txn, 0, "FFI");
            txn.encode_state_as_update_v1(&StateVector::default())
        };
        let mut packed = Vec::new();
        for u in [&u1, &u2] {
            packed.extend_from_slice(&(u.len() as u32).to_le_bytes());
            packed.extend_from_slice(u);
        }
        let merged_bytes = unsafe {
            let buf = sc_realtime_core_yrs_merge_v2(packed.as_ptr(), packed.len());
            assert!(!buf.is_null());
            let slice = slice::from_raw_parts(
                sc_realtime_core_buffer_data(buf),
                sc_realtime_core_buffer_len(buf),
            )
            .to_vec();
            sc_realtime_core_buffer_free(buf);
            slice
        };
        let verify_doc = Doc::new();
        let txt = verify_doc.get_or_insert_text("body");
        {
            use yrs::updates::decoder::Decode;
            let mut txn = verify_doc.transact_mut();
            txn.apply_update(yrs::Update::decode_v1(&merged_bytes).unwrap())
                .unwrap();
        }
        let final_str = txt.get_string(&verify_doc.transact());
        assert!(final_str.contains("Rust") && final_str.contains("FFI"));
    }

    #[test]
    fn binary_v2_broadcast_preserves_sender_v1_and_subscriber_v2_serializers() {
        let session = unsafe { sc_realtime_core_new(ptr::null(), 0) };
        assert!(!session.is_null());

        // c1 joins with V1 object serializer (self=true, ack=true)
        let _ = handle(
            session,
            r#"{"op":"frame","connection_id":"c1","frame":{"join_ref":"1","ref":"1","topic":"realtime:bin","event":"phx_join","payload":{"config":{"broadcast":{"self":true,"ack":true}}}}}"#,
        );
        // c2 joins with V2 array serializer
        let _ = handle(
            session,
            r#"{"op":"frame","connection_id":"c2","frame":["1","1","realtime:bin","phx_join",{"config":{}}]}"#,
        );

        let topic = b"realtime:bin";
        let event = b"cursor";
        let reference = b"9";
        let payload = br#"{"x":42}"#;
        let mut raw =
            Vec::with_capacity(7 + reference.len() + topic.len() + event.len() + payload.len());
        raw.extend_from_slice(&[
            3,
            0,
            reference.len() as u8,
            topic.len() as u8,
            event.len() as u8,
            0,
            1,
        ]);
        raw.extend_from_slice(reference);
        raw.extend_from_slice(topic);
        raw.extend_from_slice(event);
        raw.extend_from_slice(payload);

        let out: serde_json::Value = unsafe {
            let buf = sc_realtime_core_handle_binary_v2(
                session,
                b"c1".as_ptr(),
                2,
                raw.as_ptr(),
                raw.len(),
            );
            assert!(!buf.is_null());
            let slice = slice::from_raw_parts(
                sc_realtime_core_buffer_data(buf),
                sc_realtime_core_buffer_len(buf),
            )
            .to_vec();
            sc_realtime_core_buffer_free(buf);
            serde_json::from_slice(&slice).unwrap()
        };

        let frames = out["frames"].as_array().unwrap();
        assert_eq!(frames.len(), 3);
        let c1_broadcast = frames
            .iter()
            .find(|f| {
                f["connection_id"] == "c1"
                    && f["frame"].is_object()
                    && f["frame"]["event"] == "broadcast"
            })
            .expect("c1 should receive V1 object broadcast");
        assert_eq!(c1_broadcast["frame"]["payload"]["payload"]["x"], 42);

        let c1_ack = frames
            .iter()
            .find(|f| {
                f["connection_id"] == "c1"
                    && f["frame"].is_object()
                    && f["frame"]["event"] == "phx_reply"
            })
            .expect("c1 should receive V1 object phx_reply ack");
        assert_eq!(c1_ack["frame"]["ref"], "9");

        let c2_broadcast = frames
            .iter()
            .find(|f| f["connection_id"] == "c2" && f["frame"].is_array())
            .expect("c2 should receive V2 array broadcast");
        assert_eq!(c2_broadcast["frame"][4]["payload"]["x"], 42);

        unsafe { sc_realtime_core_free(session) };
    }

    #[test]
    fn shape_ffi_roundtrip_handles_cdc_and_rls_eviction() {
        let engine = sc_realtime_core_shape_new();
        assert!(!engine.is_null());

        let call_shape = |req: &str| -> serde_json::Value {
            unsafe {
                let buf = sc_realtime_core_shape_handle(engine, req.as_ptr(), req.len());
                assert!(!buf.is_null());
                let slice = slice::from_raw_parts(
                    sc_realtime_core_buffer_data(buf),
                    sc_realtime_core_buffer_len(buf),
                )
                .to_vec();
                sc_realtime_core_buffer_free(buf);
                serde_json::from_slice(&slice).unwrap()
            }
        };

        let reg = call_shape(
            r#"{"op":"register_shape","tenant_id":"t1","shape_key":"tasks","schema":"public","table":"tasks","where_eq":{"org_id":"org-1"},"columns":["id","title","org_id"],"max_buffer":32}"#,
        );
        assert_eq!(reg["ok"], true);

        let cdc = call_shape(
            r#"{"op":"ingest_cdc","tenant_id":"t1","schema":"public","table":"tasks","cdc_type":"INSERT","new_key":"k1","new_record":{"id":"k1","title":"One","org_id":"org-1","secret":"hide"},"ts_ms":500}"#,
        );
        assert_eq!(cdc["emitted"][0]["event"]["offset"], 1);
        assert!(cdc["emitted"][0]["event"]["record"].get("secret").is_none());

        let rls = call_shape(
            r#"{"op":"filter_rls_deltas","events":[{"offset":2,"op":"update","key":"k1","record":{"id":"k1","title":"Moved"},"ts_ms":600}],"allowed_keys":[],"visible_keys":["k1"],"seeded_from_snapshot":true}"#,
        );
        assert_eq!(rls["events"][0]["op"], "delete");
        assert_eq!(rls["events"][0]["record"], serde_json::json!({}));

        unsafe { sc_realtime_core_shape_free(engine) };
    }

    #[test]
    fn rrf_fusion_ffi_roundtrip() {
        let req = r#"{
            "lexical_hits": [{"doc_id": "d1", "score": 12.0}, {"doc_id": "d2", "score": 10.0}],
            "vector_hits": [{"doc_id": "d2", "score": 0.91}, {"doc_id": "d3", "score": 0.88}],
            "rrf_k": 60.0,
            "lexical_weight": 1.0,
            "vector_weight": 1.0,
            "limit": 5
        }"#;
        let out = unsafe {
            let buf = sc_realtime_core_rrf_fuse(req.as_ptr(), req.len());
            assert!(!buf.is_null());
            let slice = slice::from_raw_parts(
                sc_realtime_core_buffer_data(buf),
                sc_realtime_core_buffer_len(buf),
            )
            .to_vec();
            sc_realtime_core_buffer_free(buf);
            serde_json::from_slice::<serde_json::Value>(&slice).expect("valid JSON")
        };
        assert_eq!(out["hits"][0]["doc_id"], "d2");
        assert_eq!(out["hits"][0]["lexical_rank"], 2);
        assert_eq!(out["hits"][0]["vector_rank"], 1);
        assert_eq!(out["hits"][1]["doc_id"], "d1");
        assert_eq!(out["hits"][2]["doc_id"], "d3");
    }
}

#[derive(serde::Deserialize)]
struct RrfFuseRequest {
    lexical_hits: Vec<crate::search_fusion::RankedHit>,
    vector_hits: Vec<crate::search_fusion::RankedHit>,
    #[serde(default = "default_rrf_k")]
    rrf_k: f64,
    #[serde(default = "default_weight")]
    lexical_weight: f64,
    #[serde(default = "default_weight")]
    vector_weight: f64,
    #[serde(default = "default_limit")]
    limit: usize,
}

fn default_rrf_k() -> f64 {
    60.0
}

fn default_weight() -> f64 {
    1.0
}

fn default_limit() -> usize {
    20
}

/// Stateless weighted Reciprocal Rank Fusion (RRF) over the C ABI.
///
/// Accepts UTF-8 JSON `{ lexical_hits, vector_hits, rrf_k?, lexical_weight?, vector_weight?, limit? }`
/// and returns UTF-8 JSON `{ ok: true, hits: [...] }` or `{ ok: false, error: "..." }`.
///
/// # Safety
/// `req_ptr` must be valid for reads of `req_len` bytes when `req_len > 0`.
/// The returned buffer must be released with [`sc_realtime_core_buffer_free`].
#[no_mangle]
pub unsafe extern "C" fn sc_realtime_core_rrf_fuse(
    req_ptr: *const u8,
    req_len: usize,
) -> *mut ScBuffer {
    let result = catch_unwind(AssertUnwindSafe(|| {
        if req_ptr.is_null() || req_len == 0 {
            return serde_json::json!({ "ok": false, "error": "empty_request" });
        }
        let bytes = slice::from_raw_parts(req_ptr, req_len);
        let parsed: RrfFuseRequest = match serde_json::from_slice(bytes) {
            Ok(p) => p,
            Err(err) => {
                return serde_json::json!({ "ok": false, "error": format!("invalid_json: {err}") });
            }
        };
        let hits = crate::search_fusion::reciprocal_rank_fusion(
            &parsed.lexical_hits,
            &parsed.vector_hits,
            parsed.rrf_k,
            parsed.lexical_weight,
            parsed.vector_weight,
            parsed.limit,
        );
        serde_json::json!({ "ok": true, "hits": hits })
    }));
    let payload = match result {
        Ok(val) => serde_json::to_vec(&val).unwrap_or_else(|_| br#"{"ok":false}"#.to_vec()),
        Err(_) => br#"{"ok":false,"error":"panic"}"#.to_vec(),
    };
    ScBuffer::from_vec(payload)
}
