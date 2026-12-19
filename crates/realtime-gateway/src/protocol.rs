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

/// Phoenix wire message frame backed by `supacloud_realtime_core::protocol::Frame`.
#[derive(Debug, Clone, PartialEq)]
pub struct PhoenixV2Message {
    pub join_ref: Option<String>,
    pub reference: Option<String>,
    pub topic: String,
    pub event: String,
    pub payload: Value,
}

impl From<Frame> for PhoenixV2Message {
    fn from(frame: Frame) -> Self {
        Self {
            join_ref: frame.join_ref,
            reference: frame.reference,
            topic: frame.topic,
            event: frame.event,
            payload: frame.payload,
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
        }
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
}
