//! Optional MQTT 5 subscriber. Only the subscriber's ACK is under our control;
//! devices retry the original job_key until they receive an enqueue receipt.

mod store;

use futures_util::future::join_all;
use rumqttc::v5::{
    mqttbytes::{
        v5::{Publish, SubscribeReasonCode},
        QoS,
    },
    AsyncClient, Event, Incoming, MqttOptions,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, env, time::Duration};
use store::{Binding, Project};
use tokio::{
    sync::{mpsc, Semaphore},
    time::{sleep, timeout_at, Instant},
};

const BATCH: usize = 500;
const PACKET_BYTES: usize = 1024 * 1024;
const QOS: QoS = QoS::AtLeastOnce;
static WRITERS: Semaphore = Semaphore::const_new(16);

struct Job {
    packet: Publish,
    queue: String,
    key: String,
    body: Value,
}

fn decode(project: &Project, packet: &Publish) -> Option<Job> {
    if packet.qos != QOS || packet.retain {
        return None;
    }
    let topic = std::str::from_utf8(&packet.topic).ok()?;
    let mut parts = topic.splitn(5, '/');
    if parts.next()? != "tenants"
        || parts.next()? != project.id
        || !matches!(parts.next()?, "jobs" | "queues")
    {
        return None;
    }
    let queue = parts.next()?;
    if !project.queues.contains(queue) {
        return None;
    }
    let props = &packet.properties.as_ref()?.user_properties;
    let mut properties = BTreeMap::new();
    for (name, value) in props {
        if properties.insert(name.as_str(), value.as_str()).is_some() {
            return None;
        }
    }
    let key = *properties.get("job_key")?;
    if key.is_empty()
        || key.len() > 195
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:@-".contains(&b))
    {
        return None;
    }
    let raw = std::str::from_utf8(&packet.payload).ok()?;
    let data = serde_json::from_str::<Value>(raw).unwrap_or_else(|_| Value::String(raw.into()));
    // No packet IDs, DUP, timestamps or unverified publisher identities in the durable fingerprint.
    let body = json!({
        "source": "rmqtt", "topic": topic, "subtopic": parts.next(),
        "qos": 1, "retain": false, "user_properties": properties, "data": data
    });
    Some(Job {
        packet: packet.clone(),
        queue: queue.into(),
        key: format!("mqtt:{key}"),
        body,
    })
}

fn respond(
    client: &AsyncClient,
    packet: &Publish,
    topic: String,
    receipt: Value,
) -> Result<(), &'static str> {
    // Never await a saturated client channel while the network loop is
    // backpressured by the bounded input channel. Reconnect and replay instead.
    client
        .try_publish(topic, QOS, false, receipt.to_string())
        .map_err(|_| "receipt backlog")?;
    client.try_ack(packet).map_err(|_| "ACK backlog")
}

async fn consume(
    project: &Project,
    client: &AsyncClient,
    mut rx: mpsc::Receiver<Publish>,
) -> Result<(), &'static str> {
    while let Some(first) = rx.recv().await {
        let deadline = Instant::now() + Duration::from_millis(5);
        let mut by_cell = BTreeMap::<usize, Vec<Job>>::new();
        let mut packet = first;
        let mut bytes = 0;
        for count in 1..=BATCH {
            bytes += packet.size();
            if let Some(job) = decode(project, &packet) {
                by_cell
                    .entry(project.cell_index(&job.key))
                    .or_default()
                    .push(job);
            } else {
                respond(
                    client,
                    &packet,
                    format!("tenants/{}/receipts/rejected", project.id),
                    json!({"queued":false, "error":"invalid_job"}),
                )?;
            }
            if count == BATCH || bytes >= PACKET_BYTES || Instant::now() >= deadline {
                break;
            }
            match timeout_at(deadline, rx.recv()).await {
                Ok(Some(next)) => packet = next,
                _ => break,
            }
        }
        let writes = by_cell.into_iter().map(|(index, jobs)| async move {
            let cell = &project.cells[index];
            let results = store::enqueue(cell, &jobs).await?;
            for (job, result) in jobs.iter().zip(results) {
                let key = &job.key["mqtt:".len()..];
                let topic = format!("tenants/{}/receipts/{}/{key}", project.id, job.queue);
                let receipt = match result {
                    Some(id) => json!({"queued":true, "job_key":key, "cell":cell.id, "msg_id":id}),
                    None => json!({"queued":false, "job_key":key, "error":"invalid_message_or_key_conflict"}),
                };
                respond(client, &job.packet, topic, receipt)?;
            }
            Ok::<_, &'static str>(())
        });
        for result in join_all(writes).await {
            result?;
        }
    }
    Err("subscriber closed")
}

async fn session(project: &Project, options: MqttOptions) -> Result<(), &'static str> {
    let (client, mut network) = AsyncClient::new(options, BATCH * 2 + 8);
    let (tx, rx) = mpsc::channel(8);
    let poll = async {
        loop {
            match network.poll().await.map_err(|_| "MQTT connection")? {
                Event::Incoming(Incoming::ConnAck(_)) => {
                    for lane in ["jobs", "queues"] {
                        client
                            .subscribe(format!("tenants/{}/{lane}/#", project.id), QOS)
                            .await
                            .map_err(|_| "subscribe")?;
                    }
                }
                Event::Incoming(Incoming::SubAck(ack)) => {
                    if ack.return_codes != [SubscribeReasonCode::Success(QOS)] {
                        return Err("QoS 1 subscription refused");
                    }
                }
                Event::Incoming(Incoming::Publish(packet)) => {
                    tx.send(packet).await.map_err(|_| "writer closed")?;
                }
                Event::Incoming(Incoming::Disconnect(_)) => return Err("MQTT disconnect"),
                _ => {}
            }
        }
    };
    // Both halves are dropped on error. No ACK from a failed session can
    // accidentally settle a packet ID on a later connection.
    tokio::select! {
        result = poll => result,
        result = consume(project, &client, rx) => result,
    }
}

#[tokio::main]
async fn main() -> Result<(), &'static str> {
    let file =
        env::var("MQTT_INGRESS_FILE").unwrap_or_else(|_| "/run/secrets/mqtt-ingress.json".into());
    let bindings: Vec<Binding> =
        serde_json::from_slice(&std::fs::read(file).map_err(|_| "cannot read MQTT_INGRESS_FILE")?)
            .map_err(|_| "invalid MQTT_INGRESS_FILE")?;
    let projects = store::projects(bindings)?;
    let host = env::var("MQTT_BROKER_HOST").unwrap_or_else(|_| "rmqtt".into());
    let port = env::var("MQTT_BROKER_PORT")
        .unwrap_or_else(|_| "1883".into())
        .parse::<u16>()
        .map_err(|_| "invalid broker port")?;
    let user = env::var("MQTT_BROKER_USERNAME").unwrap_or_else(|_| "supacloud".into());
    let password = env::var("MQTT_BROKER_PASSWORD").unwrap_or_default();
    if user.trim().is_empty()
        || user.starts_with("proj:")
        || matches!(password.trim(), "" | "change-me")
    {
        return Err("configure dedicated MQTT operator credentials");
    }
    let mut tasks = tokio::task::JoinSet::new();
    for project in projects {
        let mut options = MqttOptions::new(format!("sc-ingress-{}", project.id), &host, port);
        options
            .set_credentials(&user, &password)
            .set_manual_acks(true)
            .set_keep_alive(Duration::from_secs(30))
            .set_clean_start(false)
            .set_session_expiry_interval(Some(86_400))
            .set_receive_maximum(Some(BATCH as u16))
            .set_outgoing_inflight_upper_limit(BATCH as u16)
            .set_max_packet_size(Some(PACKET_BYTES as u32));
        tasks.spawn(async move {
            loop {
                if let Err(reason) = session(&project, options.clone()).await {
                    eprintln!("MQTT ingress {}: {reason}; reconnecting", project.id);
                }
                sleep(Duration::from_secs(2)).await;
            }
        });
    }
    tasks.join_next().await;
    Err("MQTT ingress task stopped")
}

#[cfg(test)]
mod tests {
    use super::*;
    use rumqttc::v5::mqttbytes::v5::PublishProperties;

    fn binding(dsn: &str) -> Binding {
        serde_json::from_value(json!({
            "project_ref": "alpha", "queues": ["orders"],
            "cells": [{"id":"a","database_url":dsn}]
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn rejects_cross_tenant_bindings_and_non_idempotent_messages() {
        for dsn in [
            "postgres://role_other@db/supa_alpha",
            "postgres://role_alpha@db/supa_other",
            "postgres://postgres@db/supa_alpha",
        ] {
            assert!(store::projects(vec![binding(dsn)]).is_err());
        }
        let projects =
            store::projects(vec![binding("postgres://role_alpha@db/supa_alpha")]).unwrap();
        let project = &projects[0];
        let mut packet = Publish::new("tenants/alpha/jobs/orders/v1", QOS, "{\"n\":1}", None);
        assert!(decode(project, &packet).is_none());
        packet.properties = Some(PublishProperties {
            user_properties: vec![("job_key".into(), "event-1".into())],
            ..Default::default()
        });
        let job = decode(project, &packet).unwrap();
        assert_eq!(job.key, "mqtt:event-1");
        assert_eq!(job.body["subtopic"], "v1");
        packet.pkid = 17;
        packet.dup = true;
        assert_eq!(decode(project, &packet).unwrap().body, job.body);
        for topic in [
            "tenants/beta/jobs/orders",
            "tenants/alpha/receipts/orders",
            "tenants/alpha/queues/undeclared",
            "tenants/alpha/jobs/supacloud_internal_queue",
        ] {
            packet.topic = topic.into();
            assert!(decode(project, &packet).is_none());
        }
    }
}
