use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use supacloud_realtime_core::protocol::{Frame, Vsn};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("Invalid Phoenix V2 frame format: expected a 5-element array [join_ref, ref, topic, event, payload]")]
    InvalidFrameFormat,
    #[error("Serialization error: {0}")]
    Serialization(#[from] serde_json::Error),
}

/// Decoded Phoenix v2 binary `userBroadcastPush` (`0x03`, raw binary `encoding = 0`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawBinaryBroadcastPush {
    pub join_ref: Option<String>,
    pub reference: Option<String>,
    pub topic: String,
    pub event: String,
    pub payload: Vec<u8>,
}

/// Phoenix wire message frame backed by `supacloud_realtime_core::protocol::Frame`,
/// with optional raw binary WebSocket frame pass-through (`0x04` `userBroadcast`).
#[derive(Debug, Clone, PartialEq)]
pub struct PhoenixV2Message {
    pub join_ref: Option<String>,
    pub reference: Option<String>,
    pub topic: String,
    pub event: String,
    pub payload: Value,
    pub raw_binary: Option<Vec<u8>>,
}

impl From<Frame> for PhoenixV2Message {
    fn from(frame: Frame) -> Self {
        Self {
            join_ref: frame.join_ref,
            reference: frame.reference,
            topic: frame.topic,
            event: frame.event,
            payload: frame.payload,
            raw_binary: None,
        }
    }
}

impl PhoenixV2Message {
    fn to_core_frame(&self, vsn: Vsn) -> Frame {
        Frame {
            join_ref: self.join_ref.clone(),
            reference: self.reference.clone(),
            topic: self.topic.clone(),
            event: self.event.clone(),
            payload: self.payload.clone(),
            vsn,
            emit_join_ref: true,
        }
    }

    pub fn new(
        join_ref: Option<String>,
        reference: Option<String>,
        topic: impl Into<String>,
        event: impl Into<String>,
        payload: Value,
    ) -> Self {
        Self {
            join_ref,
            reference,
            topic: topic.into(),
            event: event.into(),
            payload,
            raw_binary: None,
        }
    }

    /// Encode a Phoenix binary serializer kind-4 `userBroadcast` frame:
    /// `[4, topicLen, eventLen, 0, 0, topicBytes, eventBytes, payloadBytes]`,
    /// matching `packages/supacloud-lite/src/runtime/realtime/engine.ts`.
    pub fn binary_user_broadcast(
        topic: impl Into<String>,
        user_event: impl Into<String>,
        payload: &[u8],
    ) -> Self {
        let topic = topic.into();
        let user_event = user_event.into();
        let topic_bytes = topic.as_bytes();
        let event_bytes = user_event.as_bytes();
        let mut raw = Vec::with_capacity(5 + topic_bytes.len() + event_bytes.len() + payload.len());
        raw.push(4);
        raw.push(u8::try_from(topic_bytes.len()).unwrap_or(u8::MAX));
        raw.push(u8::try_from(event_bytes.len()).unwrap_or(u8::MAX));
        raw.push(0);
        raw.push(0);
        raw.extend_from_slice(topic_bytes);
        raw.extend_from_slice(event_bytes);
        raw.extend_from_slice(payload);
        Self {
            join_ref: None,
            reference: None,
            topic,
            event: "broadcast".to_owned(),
            payload: Value::Null,
            raw_binary: Some(raw),
        }
    }

    /// Decode a Phoenix binary kind-3 `userBroadcastPush` frame carrying raw binary
    /// bytes (`encoding == 0`, used for Yjs v1 CRDT binary updates).
    pub fn decode_raw_binary_broadcast_push(
        bytes: &[u8],
    ) -> Result<RawBinaryBroadcastPush, ProtocolError> {
        if bytes.len() < 7 || bytes[0] != 3 || bytes[6] != 0 {
            return Err(ProtocolError::InvalidFrameFormat);
        }
        let join_len = bytes[1] as usize;
        let ref_len = bytes[2] as usize;
        let topic_len = bytes[3] as usize;
        let event_len = bytes[4] as usize;
        let meta_len = bytes[5] as usize;
        let header_end = 7_usize
            .checked_add(join_len)
            .and_then(|n| n.checked_add(ref_len))
            .and_then(|n| n.checked_add(topic_len))
            .and_then(|n| n.checked_add(event_len))
            .and_then(|n| n.checked_add(meta_len))
            .ok_or(ProtocolError::InvalidFrameFormat)?;
        if bytes.len() < header_end {
            return Err(ProtocolError::InvalidFrameFormat);
        }
        let mut offset = 7;
        let mut read_str = |len: usize| -> Result<String, ProtocolError> {
            let s = std::str::from_utf8(&bytes[offset..offset + len])
                .map_err(|_| ProtocolError::InvalidFrameFormat)?;
            offset += len;
            Ok(s.to_owned())
        };
        let join_ref_raw = read_str(join_len)?;
        let ref_raw = read_str(ref_len)?;
        let topic = read_str(topic_len)?;
        let event = read_str(event_len)?;
        if topic.is_empty() || event.is_empty() {
            return Err(ProtocolError::InvalidFrameFormat);
        }
        offset += meta_len;
        Ok(RawBinaryBroadcastPush {
            join_ref: (!join_ref_raw.is_empty()).then_some(join_ref_raw),
            reference: (!ref_raw.is_empty()).then_some(ref_raw),
            topic,
            event,
            payload: bytes[offset..].to_vec(),
        })
    }

    pub fn reply(
        join_ref: Option<String>,
        reference: Option<String>,
        topic: impl Into<String>,
        status: &str,
        response: Value,
    ) -> Self {
        Frame::reply(Vsn::V2, join_ref, reference, topic, status, response).into()
    }

    pub fn error_reply(
        join_ref: Option<String>,
        reference: Option<String>,
        topic: impl Into<String>,
        reason: &str,
    ) -> Self {
        Frame::error(Vsn::V2, join_ref, reference, topic, reason).into()
    }

    pub fn broadcast(topic: impl Into<String>, payload: Value) -> Self {
        Frame::event(topic, "broadcast", payload).into()
    }

    pub fn postgres_changes(topic: impl Into<String>, payload: Value) -> Self {
        Frame::event(topic, "postgres_changes", payload).into()
    }

    pub fn presence_diff(topic: impl Into<String>, joins: Value, leaves: Value) -> Self {
        Frame::event(
            topic,
            "presence_diff",
            serde_json::json!({ "joins": joins, "leaves": leaves }),
        )
        .into()
    }

    pub fn presence_state(topic: impl Into<String>, state: Value) -> Self {
        Frame::event(topic, "presence_state", state).into()
    }

    pub fn encode(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string(&self.to_core_frame(Vsn::V2).encode(Vsn::V2))
    }

    pub fn decode(raw: &str) -> Result<Self, ProtocolError> {
        let frame = Frame::decode(raw).map_err(|_| ProtocolError::InvalidFrameFormat)?;
        if frame.vsn != Vsn::V2 {
            return Err(ProtocolError::InvalidFrameFormat);
        }
        Ok(frame.into())
    }

    pub fn decode_client_frame(raw: &str) -> Result<Self, ProtocolError> {
        Frame::decode(raw)
            .map(Into::into)
            .map_err(|_| ProtocolError::InvalidFrameFormat)
    }

    pub fn encode_for_client(&self, vsn: &str) -> Result<String, serde_json::Error> {
        let target_vsn = if vsn.split('.').next() == Some("2") {
            Vsn::V2
        } else {
            Vsn::V1
        };
        serde_json::to_string(&self.to_core_frame(target_vsn).encode(target_vsn))
    }

    pub fn decode_user_broadcast_push(bytes: &[u8]) -> Result<Self, ProtocolError> {
        Frame::decode_user_broadcast_push(bytes)
            .map(Into::into)
            .map_err(|_| ProtocolError::InvalidFrameFormat)
    }
}

impl Serialize for PhoenixV2Message {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        self.to_core_frame(Vsn::V2)
            .encode(Vsn::V2)
            .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for PhoenixV2Message {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let val = Value::deserialize(deserializer)?;
        if !val.is_array() {
            return Err(serde::de::Error::custom(
                "expected array of 5 elements: [join_ref, ref, topic, event, payload]",
            ));
        }
        Frame::from_value(val)
            .map(Into::into)
            .map_err(|e| serde::de::Error::custom(e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_phoenix_v2_encode_decode() {
        let msg = PhoenixV2Message::new(
            Some("1".to_string()),
            Some("2".to_string()),
            "realtime:room-1",
            "phx_join",
            json!({"config": {"broadcast": {"ack": true}}}),
        );

        let encoded = msg.encode().unwrap();
        assert_eq!(
            encoded,
            r#"["1","2","realtime:room-1","phx_join",{"config":{"broadcast":{"ack":true}}}]"#
        );

        let decoded = PhoenixV2Message::decode(&encoded).unwrap();
        assert_eq!(decoded, msg);
    }

    #[test]
    fn test_phoenix_v2_null_refs() {
        let raw = r#"[null,null,"phoenix","heartbeat",{}]"#;
        let decoded = PhoenixV2Message::decode(raw).unwrap();
        assert_eq!(decoded.join_ref, None);
        assert_eq!(decoded.reference, None);
        assert_eq!(decoded.topic, "phoenix");
        assert_eq!(decoded.event, "heartbeat");
    }

    #[test]
    fn test_phoenix_v1_object_round_trip() {
        let raw = r#"{"join_ref":"1","ref":"8","topic":"realtime:room","event":"broadcast","payload":{"event":"test-event","payload":{"message":"test"}}}"#;
        let decoded = PhoenixV2Message::decode_client_frame(raw).unwrap();
        assert_eq!(decoded.join_ref.as_deref(), Some("1"));
        assert_eq!(decoded.reference.as_deref(), Some("8"));
        assert_eq!(decoded.topic, "realtime:room");
        assert_eq!(decoded.event, "broadcast");

        let encoded = decoded.encode_for_client("1.0.0").unwrap();
        let echoed: Value = serde_json::from_str(&encoded).unwrap();
        assert!(echoed.is_object());
        assert_eq!(echoed["event"], "broadcast");
        assert_eq!(echoed["ref"], "8");
        assert!(PhoenixV2Message::decode_client_frame(&encoded).is_ok());
    }

    #[test]
    fn test_v2_binary_broadcast_push_decodes_to_a_broadcast_message() {
        let join_ref = "3";
        let reference = "9";
        let topic = "realtime:room";
        let user_event = "test-event";
        let user_payload = br#"{"message":"test"}"#;
        let mut frame = vec![
            3,
            join_ref.len() as u8,
            reference.len() as u8,
            topic.len() as u8,
            user_event.len() as u8,
            0,
            1,
        ];
        frame.extend_from_slice(join_ref.as_bytes());
        frame.extend_from_slice(reference.as_bytes());
        frame.extend_from_slice(topic.as_bytes());
        frame.extend_from_slice(user_event.as_bytes());
        frame.extend_from_slice(user_payload);

        let decoded = PhoenixV2Message::decode_user_broadcast_push(&frame).unwrap();
        assert_eq!(decoded.join_ref.as_deref(), Some(join_ref));
        assert_eq!(decoded.reference.as_deref(), Some(reference));
        assert_eq!(decoded.topic, topic);
        assert_eq!(decoded.event, "broadcast");
        assert_eq!(
            decoded.payload,
            json!({"event": user_event, "payload": {"message": "test"}})
        );
        assert!(PhoenixV2Message::decode_user_broadcast_push(&[4, 0, 0, 0, 0, 0, 1]).is_err());
    }

    #[test]
    fn test_raw_binary_broadcast_push_and_kind4_user_broadcast_frame() {
        let topic = "realtime:doc-1";
        let event = "yjs_update";
        let payload = [1_u8, 2, 3, 4];
        let mut push = vec![3, 1, 2, topic.len() as u8, event.len() as u8, 0, 0];
        push.extend_from_slice(b"1");
        push.extend_from_slice(b"42");
        push.extend_from_slice(topic.as_bytes());
        push.extend_from_slice(event.as_bytes());
        push.extend_from_slice(&payload);

        let decoded = PhoenixV2Message::decode_raw_binary_broadcast_push(&push).unwrap();
        assert_eq!(decoded.join_ref.as_deref(), Some("1"));
        assert_eq!(decoded.reference.as_deref(), Some("42"));
        assert_eq!(decoded.topic, topic);
        assert_eq!(decoded.event, event);
        assert_eq!(decoded.payload, payload);

        let outbound = PhoenixV2Message::binary_user_broadcast(topic, "crdt_state", &payload);
        let raw = outbound.raw_binary.unwrap();
        assert_eq!(raw[0], 4);
        assert_eq!(raw[1] as usize, topic.len());
        assert_eq!(raw[2] as usize, "crdt_state".len());
        assert!(raw.ends_with(&payload));
    }
}
