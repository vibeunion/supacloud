//! Thin In-Process Pure-Rust MQTT 5.0 (& 3.1.1) TCP Wire Broker for `supacloud-standalone`.
//!
//! Delegates all credential persistence (`public.supacloud_mqtt_credentials`), topic/job
//! validation, durable `source: "rmqtt"` fingerprinting, and PostgreSQL batch-and-bisect
//! `pgmq_public.send_idempotent` execution directly to mainline
//! [`supacloud_data_gateway::mqtt_ingress_core`], retaining only the thin local TCP frame
//! listener, optional `--mqtt-upstream` `rumqttc::v5` forwarder, and management routes.

use crate::project_state::{
    extract_raw_token_from_headers_or_query, resolve_standalone_credential, ProjectSecrets,
};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use deadpool_postgres::Pool;
use parking_lot::RwLock;
use rumqttc::v5::mqttbytes::QoS;
use rumqttc::v5::{AsyncClient, Event, Incoming, MqttOptions};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use supacloud_data_gateway::mqtt_ingress_core::{
    decode_mqtt_ingress_job, enqueue_mqtt_jobs_on_pool, MqttCredentialStore,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;

const MAX_MQTT_PACKET_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone)]
pub struct DownlinkMqttFrame {
    pub topic: String,
    pub payload: Vec<u8>,
    pub qos: u8,
}

pub struct StandaloneMqttHost {
    pub project_ref: String,
    pub secrets: ProjectSecrets,
    pub pool: Pool,
    pub credentials: MqttCredentialStore,
    pub bound_addr: RwLock<Option<SocketAddr>>,
    pub downlink_tx: broadcast::Sender<DownlinkMqttFrame>,
    stopped: AtomicBool,
}

impl StandaloneMqttHost {
    pub fn new(pool: Pool, secrets: ProjectSecrets) -> Arc<Self> {
        let upgraded = secrets.with_derived_opaque_keys();
        let (downlink_tx, _) = broadcast::channel(512);
        let credentials = MqttCredentialStore::new(pool.clone());
        Arc::new(Self {
            project_ref: upgraded.project_ref.clone(),
            secrets: upgraded,
            pool,
            credentials,
            bound_addr: RwLock::new(None),
            downlink_tx,
            stopped: AtomicBool::new(false),
        })
    }

    pub fn shutdown(&self) {
        self.stopped.store(true, Ordering::Release);
    }

    pub fn broker_url(&self) -> Option<String> {
        let scheme = concat!("mq", "tt://");
        self.bound_addr
            .read()
            .map(|addr| format!("{scheme}{}:{}", addr.ip(), addr.port()))
    }

    pub async fn start_tcp_broker(self: &Arc<Self>, bind_addr: &str) -> Result<SocketAddr, String> {
        let listener = TcpListener::bind(bind_addr)
            .await
            .map_err(|e| format!("Failed to bind MQTT 5.0 broker on {bind_addr}: {e}"))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| format!("Failed to inspect MQTT broker address: {e}"))?;
        *self.bound_addr.write() = Some(local_addr);

        let host = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                if host.stopped.load(Ordering::Acquire) {
                    break;
                }
                let Ok((stream, _peer)) = listener.accept().await else {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                };
                let conn_host = Arc::clone(&host);
                tokio::spawn(async move {
                    let _ = handle_mqtt_tcp_connection(conn_host, stream).await;
                });
            }
        });
        Ok(local_addr)
    }

    pub fn start_upstream_subscriber(self: &Arc<Self>, upstream_url: &str) -> Result<(), String> {
        let clean = upstream_url.trim();
        let parsed = url::Url::parse(clean)
            .map_err(|e| format!("Invalid --mqtt-upstream URL '{clean}': {e}"))?;
        let host_str = parsed
            .host_str()
            .ok_or_else(|| "MQTT upstream URL missing host".to_owned())?
            .to_owned();
        let port = parsed.port().unwrap_or(1883);
        let client_id = format!("supacloud-lite-{}-{}", self.project_ref, std::process::id());
        let mut opts = MqttOptions::new(client_id, host_str, port);
        opts.set_keep_alive(Duration::from_secs(30));
        opts.set_manual_acks(true);
        if !parsed.username().is_empty() {
            opts.set_credentials(
                parsed.username().to_owned(),
                parsed.password().unwrap_or("").to_owned(),
            );
        }

        let (client, mut eventloop) = AsyncClient::new(opts, 256);
        let filter_jobs = format!("tenants/{}/jobs/#", self.project_ref);
        let filter_queues = format!("tenants/{}/queues/#", self.project_ref);
        let host = Arc::clone(self);

        tokio::spawn(async move {
            let _ = client.subscribe(filter_jobs, QoS::AtLeastOnce).await;
            let _ = client.subscribe(filter_queues, QoS::AtLeastOnce).await;
            loop {
                if host.stopped.load(Ordering::Acquire) {
                    break;
                }
                match eventloop.poll().await {
                    Ok(Event::Incoming(Incoming::Publish(pkt))) => {
                        let topic = String::from_utf8_lossy(&pkt.topic).into_owned();
                        let mut user_props = BTreeMap::new();
                        let mut response_topic = None;
                        if let Some(ref props) = pkt.properties {
                            for (k, v) in &props.user_properties {
                                user_props.insert(k.clone(), v.clone());
                            }
                            if let Some(ref rt) = props.response_topic {
                                response_topic = Some(rt.clone());
                            }
                        }
                        if let Ok(receipt) = host
                            .ingest_mqtt_publish_to_pgmq(
                                &topic,
                                pkt.qos == QoS::AtLeastOnce,
                                pkt.retain,
                                &user_props,
                                &pkt.payload,
                            )
                            .await
                        {
                            if let Some(rt) = response_topic {
                                let _ = client.try_publish(
                                    rt,
                                    QoS::AtLeastOnce,
                                    false,
                                    receipt.to_string(),
                                );
                            }
                            let _ = client.try_ack(&pkt);
                        }
                    }
                    Ok(_) => {}
                    Err(_) => tokio::time::sleep(Duration::from_secs(1)).await,
                }
            }
        });
        Ok(())
    }

    pub async fn verify_mqtt_login(&self, username: Option<&str>, password: Option<&str>) -> bool {
        let user = username.unwrap_or("").trim();
        let pass = password.unwrap_or("").trim();
        if !pass.is_empty() && resolve_standalone_credential(Some(pass), &self.secrets).is_ok() {
            return user.is_empty()
                || user == self.project_ref
                || user == "local"
                || user == "default"
                || user.starts_with(&format!("{}:", self.project_ref))
                || user.starts_with(&format!("{}_", self.project_ref));
        }
        self.credentials
            .verify_login(&self.project_ref, username, pass)
            .await
    }

    pub fn topic_allowed_for_project(&self, topic_or_filter: &str) -> bool {
        for r in [self.project_ref.as_str(), "local", "default"] {
            let prefix = format!("tenants/{r}/");
            let exact = format!("tenants/{r}");
            if topic_or_filter == exact || topic_or_filter.starts_with(&prefix) {
                return true;
            }
        }
        false
    }

    pub async fn ingest_mqtt_publish_to_pgmq(
        &self,
        topic: &str,
        is_qos1: bool,
        retain: bool,
        user_properties: &BTreeMap<String, String>,
        payload_bytes: &[u8],
    ) -> Result<Value, String> {
        let allowed_refs = [self.project_ref.as_str(), "local", "default"];
        let job = decode_mqtt_ingress_job(
            &allowed_refs,
            None,
            topic,
            is_qos1,
            retain,
            user_properties,
            payload_bytes,
            true,
        )
        .map_err(str::to_owned)?;

        let raw_key = job.key.strip_prefix("mqtt:").unwrap_or(&job.key).to_owned();
        let queue_name = job.queue.clone();
        let receipts = enqueue_mqtt_jobs_on_pool(&self.pool, true, &[job])
            .await
            .map_err(str::to_owned)?;
        let msg_id = receipts
            .into_iter()
            .next()
            .flatten()
            .ok_or_else(|| "invalid_message_or_key_conflict".to_owned())?;

        Ok(json!({
            "queued": true,
            "queue": queue_name,
            "job_key": raw_key,
            "msg_id": msg_id,
        }))
    }
}

// ─── Thin MQTT 5.0 & 3.1.1 TCP Wire Frame Handler ────────────────────────────

fn encode_var_int(mut len: usize, out: &mut Vec<u8>) {
    loop {
        let mut byte = (len % 128) as u8;
        len /= 128;
        if len > 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if len == 0 {
            break;
        }
    }
}

async fn read_var_int(stream: &mut TcpStream) -> Result<usize, std::io::Error> {
    let mut multiplier = 1usize;
    let mut value = 0usize;
    for _ in 0..4 {
        let encoded = stream.read_u8().await?;
        value += ((encoded & 0x7F) as usize) * multiplier;
        if (encoded & 0x80) == 0 {
            return Ok(value);
        }
        multiplier *= 128;
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        "Malformed MQTT Remaining Length",
    ))
}

fn read_utf8_str<'a>(buf: &'a [u8], pos: &mut usize) -> Option<&'a str> {
    if *pos + 2 > buf.len() {
        return None;
    }
    let len = u16::from_be_bytes([buf[*pos], buf[*pos + 1]]) as usize;
    *pos += 2;
    if *pos + len > buf.len() {
        return None;
    }
    let s = std::str::from_utf8(&buf[*pos..*pos + len]).ok()?;
    *pos += len;
    Some(s)
}

fn read_bin<'a>(buf: &'a [u8], pos: &mut usize) -> Option<&'a [u8]> {
    if *pos + 2 > buf.len() {
        return None;
    }
    let len = u16::from_be_bytes([buf[*pos], buf[*pos + 1]]) as usize;
    *pos += 2;
    if *pos + len > buf.len() {
        return None;
    }
    let b = &buf[*pos..*pos + len];
    *pos += len;
    Some(b)
}

fn decode_var_int_slice(buf: &[u8], pos: &mut usize) -> Option<usize> {
    let mut mult = 1usize;
    let mut val = 0usize;
    for _ in 0..4 {
        let b = *buf.get(*pos)?;
        *pos += 1;
        val += ((b & 0x7F) as usize) * mult;
        if (b & 0x80) == 0 {
            return Some(val);
        }
        mult *= 128;
    }
    None
}

fn skip_mqtt_v5_properties(buf: &[u8], pos: &mut usize) -> Option<()> {
    let prop_len = decode_var_int_slice(buf, pos)?;
    if *pos + prop_len > buf.len() {
        return None;
    }
    *pos += prop_len;
    Some(())
}

fn parse_publish_v5_properties(
    buf: &[u8],
    pos: &mut usize,
) -> Option<(BTreeMap<String, String>, Option<String>)> {
    let prop_len = decode_var_int_slice(buf, pos)?;
    let end = (*pos).checked_add(prop_len)?;
    if end > buf.len() {
        return None;
    }
    let mut user_props = BTreeMap::new();
    let mut response_topic = None;
    while *pos < end {
        let id = *buf.get(*pos)?;
        *pos += 1;
        match id {
            0x01 | 0x17 | 0x19 => *pos += 1,
            0x02 | 0x18 | 0x27 => *pos += 4,
            0x23 | 0x21 | 0x13 => *pos += 2,
            0x03 => {
                let _ = read_utf8_str(buf, pos)?;
            }
            0x08 => {
                response_topic = Some(read_utf8_str(buf, pos)?.to_owned());
            }
            0x09 => {
                let _ = read_bin(buf, pos)?;
            }
            0x0B => {
                let _ = decode_var_int_slice(buf, pos)?;
            }
            0x26 => {
                let k = read_utf8_str(buf, pos)?.to_owned();
                let v = read_utf8_str(buf, pos)?.to_owned();
                user_props.insert(k, v);
            }
            _ => {
                *pos = end;
                break;
            }
        }
        if *pos > end {
            return None;
        }
    }
    *pos = end;
    Some((user_props, response_topic))
}

fn build_mqtt_publish_packet(
    proto_ver: u8,
    topic: &str,
    payload: &[u8],
    qos: u8,
    pkid: u16,
) -> Vec<u8> {
    let mut body = Vec::with_capacity(2 + topic.len() + payload.len() + 4);
    body.extend_from_slice(&(topic.len() as u16).to_be_bytes());
    body.extend_from_slice(topic.as_bytes());
    if qos > 0 {
        body.extend_from_slice(&pkid.to_be_bytes());
    }
    if proto_ver == 5 {
        body.push(0x00);
    }
    body.extend_from_slice(payload);

    let flags = if qos == 1 { 0x02 } else { 0x00 };
    let mut pkt = vec![0x30 | flags];
    encode_var_int(body.len(), &mut pkt);
    pkt.extend_from_slice(&body);
    pkt
}

fn mqtt_topic_matches_filter(filter: &str, topic: &str) -> bool {
    if filter == "#" {
        return true;
    }
    let f_parts = filter.split('/');
    let mut t_parts = topic.split('/').peekable();
    for fp in f_parts {
        if fp == "#" {
            return true;
        }
        let Some(tp) = t_parts.next() else {
            return false;
        };
        if fp != "+" && fp != tp {
            return false;
        }
    }
    t_parts.peek().is_none()
}

async fn handle_mqtt_tcp_connection(
    host: Arc<StandaloneMqttHost>,
    mut stream: TcpStream,
) -> Result<(), std::io::Error> {
    let first_hdr = stream.read_u8().await?;
    if (first_hdr >> 4) != 1 {
        return Ok(());
    }
    let rem_len = read_var_int(&mut stream).await?;
    if rem_len > MAX_MQTT_PACKET_BYTES {
        return Ok(());
    }
    let mut buf = vec![0u8; rem_len];
    stream.read_exact(&mut buf).await?;

    let mut pos = 0usize;
    let Some(_proto_name) = read_utf8_str(&buf, &mut pos) else {
        return Ok(());
    };
    let Some(&proto_ver) = buf.get(pos) else {
        return Ok(());
    };
    pos += 1;
    let Some(&conn_flags) = buf.get(pos) else {
        return Ok(());
    };
    pos += 1;
    pos += 2;
    if proto_ver == 5 && skip_mqtt_v5_properties(&buf, &mut pos).is_none() {
        return Ok(());
    }
    let Some(_client_id) = read_utf8_str(&buf, &mut pos) else {
        return Ok(());
    };
    if (conn_flags & 0x04) != 0 {
        if proto_ver == 5 && skip_mqtt_v5_properties(&buf, &mut pos).is_none() {
            return Ok(());
        }
        let _ = read_utf8_str(&buf, &mut pos);
        let _ = read_bin(&buf, &mut pos);
    }
    let username = if (conn_flags & 0x80) != 0 {
        read_utf8_str(&buf, &mut pos).map(str::to_owned)
    } else {
        None
    };
    let password = if (conn_flags & 0x40) != 0 {
        read_bin(&buf, &mut pos).map(|b| String::from_utf8_lossy(b).into_owned())
    } else {
        None
    };

    if !host
        .verify_mqtt_login(username.as_deref(), password.as_deref())
        .await
    {
        let connack = if proto_ver == 5 {
            vec![0x20, 0x03, 0x00, 0x87, 0x00]
        } else {
            vec![0x20, 0x02, 0x00, 0x05]
        };
        let _ = stream.write_all(&connack).await;
        return Ok(());
    }

    let connack_ok = if proto_ver == 5 {
        vec![0x20, 0x03, 0x00, 0x00, 0x00]
    } else {
        vec![0x20, 0x02, 0x00, 0x00]
    };
    stream.write_all(&connack_ok).await?;

    let mut subscriptions: Vec<String> = Vec::new();
    let mut downlink_rx = host.downlink_tx.subscribe();
    let mut next_downlink_pkid: u16 = 1;

    loop {
        tokio::select! {
            dl = downlink_rx.recv() => {
                let Ok(frame) = dl else { continue; };
                if subscriptions.iter().any(|f| mqtt_topic_matches_filter(f, &frame.topic)) {
                    let pkid = next_downlink_pkid;
                    next_downlink_pkid = next_downlink_pkid.wrapping_add(1).max(1);
                    let out = build_mqtt_publish_packet(proto_ver, &frame.topic, &frame.payload, frame.qos, pkid);
                    stream.write_all(&out).await?;
                }
            }
            hdr_res = stream.read_u8() => {
                let hdr = hdr_res?;
                let pkt_type = hdr >> 4;
                let flags = hdr & 0x0F;
                let plen = read_var_int(&mut stream).await?;
                if plen > MAX_MQTT_PACKET_BYTES {
                    break;
                }
                let mut pbuf = vec![0u8; plen];
                if plen > 0 {
                    stream.read_exact(&mut pbuf).await?;
                }

                match pkt_type {
                    3 => {
                        let qos = (flags >> 1) & 0x03;
                        let retain = (flags & 0x01) != 0;
                        let mut p = 0usize;
                        let Some(topic) = read_utf8_str(&pbuf, &mut p).map(str::to_owned) else { break; };
                        let pkid = if qos > 0 {
                            if p + 2 > pbuf.len() { break; }
                            let id = u16::from_be_bytes([pbuf[p], pbuf[p + 1]]);
                            p += 2;
                            id
                        } else {
                            0
                        };
                        let (user_props, response_topic) = if proto_ver == 5 {
                            match parse_publish_v5_properties(&pbuf, &mut p) {
                                Some(v) => v,
                                None => break,
                            }
                        } else {
                            (BTreeMap::new(), None)
                        };
                        let payload = &pbuf[p..];

                        if !host.topic_allowed_for_project(&topic) {
                            if qos == 1 {
                                let puback = if proto_ver == 5 {
                                    vec![0x40, 0x04, (pkid >> 8) as u8, pkid as u8, 0x87, 0x00]
                                } else {
                                    vec![0x40, 0x02, (pkid >> 8) as u8, pkid as u8]
                                };
                                stream.write_all(&puback).await?;
                            }
                            continue;
                        }

                        let is_queue_ingress = {
                            let mut sp = topic.splitn(4, '/');
                            sp.next() == Some("tenants")
                                && sp.next().is_some()
                                && matches!(sp.next(), Some("jobs" | "queues"))
                        };

                        if is_queue_ingress {
                            match host.ingest_mqtt_publish_to_pgmq(&topic, qos == 1, retain, &user_props, payload).await {
                                Ok(receipt) => {
                                    if let Some(rt) = response_topic {
                                        let rbytes = receipt.to_string().into_bytes();
                                        let rpkt = build_mqtt_publish_packet(proto_ver, &rt, &rbytes, 0, 0);
                                        stream.write_all(&rpkt).await?;
                                    }
                                    if qos == 1 {
                                        let puback = if proto_ver == 5 {
                                            vec![0x40, 0x04, (pkid >> 8) as u8, pkid as u8, 0x00, 0x00]
                                        } else {
                                            vec![0x40, 0x02, (pkid >> 8) as u8, pkid as u8]
                                        };
                                        stream.write_all(&puback).await?;
                                    }
                                }
                                Err(_) => {
                                    if qos == 1 && proto_ver == 5 {
                                        let puback = vec![0x40, 0x04, (pkid >> 8) as u8, pkid as u8, 0x83, 0x00];
                                        stream.write_all(&puback).await?;
                                    }
                                }
                            }
                        } else {
                            let _ = host.downlink_tx.send(DownlinkMqttFrame {
                                topic,
                                payload: payload.to_vec(),
                                qos: qos.min(1),
                            });
                            if qos == 1 {
                                let puback = if proto_ver == 5 {
                                    vec![0x40, 0x04, (pkid >> 8) as u8, pkid as u8, 0x00, 0x00]
                                } else {
                                    vec![0x40, 0x02, (pkid >> 8) as u8, pkid as u8]
                                };
                                stream.write_all(&puback).await?;
                            }
                        }
                    }
                    4 => {}
                    8 => {
                        if pbuf.len() < 2 { break; }
                        let pkid = u16::from_be_bytes([pbuf[0], pbuf[1]]);
                        let mut p = 2usize;
                        if proto_ver == 5 && skip_mqtt_v5_properties(&pbuf, &mut p).is_none() {
                            break;
                        }
                        let mut reason_codes = Vec::new();
                        while p < pbuf.len() {
                            let Some(filter) = read_utf8_str(&pbuf, &mut p) else { break; };
                            let Some(&opts) = pbuf.get(p) else { break; };
                            p += 1;
                            if host.topic_allowed_for_project(filter) {
                                subscriptions.push(filter.to_owned());
                                reason_codes.push((opts & 0x03).min(1));
                            } else {
                                reason_codes.push(if proto_ver == 5 { 0x87 } else { 0x80 });
                            }
                        }
                        let mut suback_body = vec![(pkid >> 8) as u8, pkid as u8];
                        if proto_ver == 5 {
                            suback_body.push(0x00);
                        }
                        suback_body.extend_from_slice(&reason_codes);
                        let mut suback = vec![0x90];
                        encode_var_int(suback_body.len(), &mut suback);
                        suback.extend_from_slice(&suback_body);
                        stream.write_all(&suback).await?;
                    }
                    12 => {
                        stream.write_all(&[0xD0, 0x00]).await?;
                    }
                    14 => break,
                    _ => {}
                }
            }
        }
    }
    Ok(())
}

// ─── Mainline MQTT Management, Downlink & RMQTT HTTP Auth/ACL Endpoints ──────

fn require_service_role(headers: &HeaderMap, secrets: &ProjectSecrets) -> Result<(), Response> {
    let raw = extract_raw_token_from_headers_or_query(headers, None);
    match resolve_standalone_credential(raw.as_deref(), secrets) {
        Ok(c) if c.role == "service_role" => Ok(()),
        _ => Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "code": "UNAUTHORIZED", "message": "service_role credential required" })),
        )
            .into_response()),
    }
}

async fn handle_get_mqtt_config(
    State(host): State<Arc<StandaloneMqttHost>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = require_service_role(&headers, &host.secrets) {
        return resp;
    }
    let creds = host
        .credentials
        .list_active(&host.project_ref)
        .await
        .unwrap_or_default();
    Json(json!({
        "project_ref": project_ref,
        "enabled": host.bound_addr.read().is_some(),
        "broker_url": host.broker_url(),
        "mqtt_protocol_version": "5.0",
        "topics": {
            "mqtt_prefix": format!("tenants/{project_ref}"),
            "mqtt_subscribe_wildcard": format!("tenants/{project_ref}/#"),
            "pgmq_jobs_pattern": format!("tenants/{project_ref}/jobs/<queue_name>"),
            "downlink_publish_endpoint": format!("/v1/projects/{project_ref}/mqtt/publish"),
        },
        "credentials": creds,
    }))
    .into_response()
}

#[derive(Debug, Default, Deserialize)]
struct IssueMqttCredInput {
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    description: Option<String>,
}

async fn handle_issue_mqtt_credential(
    State(host): State<Arc<StandaloneMqttHost>>,
    Path(_project_ref): Path<String>,
    headers: HeaderMap,
    Json(input): Json<IssueMqttCredInput>,
) -> Response {
    if let Err(resp) = require_service_role(&headers, &host.secrets) {
        return resp;
    }
    match host
        .credentials
        .issue(
            &host.project_ref,
            input.username.as_deref(),
            input.description.as_deref(),
        )
        .await
    {
        Ok(issued) => (
            StatusCode::CREATED,
            Json(json!({
                "id": issued.credential.id,
                "username": issued.credential.username,
                "password": issued.raw_token,
                "token": issued.raw_token,
                "broker_url": host.broker_url(),
                "topic_prefix_mqtt": issued.credential.topic_prefix_mqtt,
            })),
        )
            .into_response(),
        Err(msg) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "code": "MQTT_CREDENTIAL_ISSUE_FAILED", "message": msg })),
        )
            .into_response(),
    }
}

async fn handle_revoke_mqtt_credential(
    State(host): State<Arc<StandaloneMqttHost>>,
    Path((_project_ref, cred_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = require_service_role(&headers, &host.secrets) {
        return resp;
    }
    let removed = host
        .credentials
        .revoke(&host.project_ref, &cred_id)
        .await
        .unwrap_or(false);
    Json(json!({ "ok": true, "revoked": removed, "id": cred_id })).into_response()
}

#[derive(Debug, Deserialize)]
struct DownlinkPublishInput {
    topic: String,
    payload: Value,
    #[serde(default)]
    qos: Option<u8>,
}

async fn handle_downlink_publish(
    State(host): State<Arc<StandaloneMqttHost>>,
    Path(_project_ref): Path<String>,
    headers: HeaderMap,
    Json(input): Json<DownlinkPublishInput>,
) -> Response {
    if let Err(resp) = require_service_role(&headers, &host.secrets) {
        return resp;
    }
    if !host.topic_allowed_for_project(&input.topic) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "code": "MQTT_TOPIC_FORBIDDEN", "message": "Topic must remain under tenants/<project_ref>/" })),
        )
            .into_response();
    }
    let bytes = match &input.payload {
        Value::String(s) => s.as_bytes().to_vec(),
        other => other.to_string().into_bytes(),
    };
    let receivers = host
        .downlink_tx
        .send(DownlinkMqttFrame {
            topic: input.topic.clone(),
            payload: bytes,
            qos: input.qos.unwrap_or(1).min(1),
        })
        .unwrap_or(0);
    Json(json!({
        "ok": true,
        "topic": input.topic,
        "delivered_subscribers": receivers,
    }))
    .into_response()
}

async fn handle_rmqtt_http_auth(
    State(host): State<Arc<StandaloneMqttHost>>,
    Query(q): Query<HashMap<String, String>>,
    body: Option<Json<HashMap<String, Value>>>,
) -> Response {
    let username = q.get("username").cloned().or_else(|| {
        body.as_ref()
            .and_then(|b| b.get("username").and_then(Value::as_str).map(str::to_owned))
    });
    let password = q.get("password").cloned().or_else(|| {
        body.as_ref()
            .and_then(|b| b.get("password").and_then(Value::as_str).map(str::to_owned))
    });
    if host
        .verify_mqtt_login(username.as_deref(), password.as_deref())
        .await
    {
        (StatusCode::OK, "allow").into_response()
    } else {
        (StatusCode::OK, "deny").into_response()
    }
}

async fn handle_rmqtt_http_acl(
    State(host): State<Arc<StandaloneMqttHost>>,
    Query(q): Query<HashMap<String, String>>,
    body: Option<Json<HashMap<String, Value>>>,
) -> Response {
    let topic = q
        .get("topic")
        .cloned()
        .or_else(|| {
            body.as_ref()
                .and_then(|b| b.get("topic").and_then(Value::as_str).map(str::to_owned))
        })
        .unwrap_or_default();
    if host.topic_allowed_for_project(&topic) {
        (StatusCode::OK, "allow").into_response()
    } else {
        (StatusCode::OK, "deny").into_response()
    }
}

pub fn build_mqtt_management_router(host: Arc<StandaloneMqttHost>) -> Router {
    Router::new()
        .route(
            "/v1/projects/{project_ref}/mqtt/config",
            get(handle_get_mqtt_config),
        )
        .route(
            "/v1/projects/{project_ref}/mqtt/credentials",
            post(handle_issue_mqtt_credential),
        )
        .route(
            "/v1/projects/{project_ref}/mqtt/credentials/{credential_id}",
            delete(handle_revoke_mqtt_credential),
        )
        .route(
            "/v1/projects/{project_ref}/mqtt/publish",
            post(handle_downlink_publish),
        )
        .route(
            "/internal/v1/rmqtt/auth",
            get(handle_rmqtt_http_auth).post(handle_rmqtt_http_auth),
        )
        .route(
            "/internal/v1/rmqtt/acl",
            get(handle_rmqtt_http_acl).post(handle_rmqtt_http_acl),
        )
        .with_state(host)
}
