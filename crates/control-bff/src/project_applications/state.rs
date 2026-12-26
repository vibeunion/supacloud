use super::*;

#[derive(Deserialize)]
pub(super) struct HistoryQuery {
    pub(super) cursor: Option<String>,
    pub(super) limit: Option<u32>,
}

pub(super) fn decode_history_cursor(
    cursor: &str,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
) -> Result<(String, String), Response> {
    if cursor.is_empty() || cursor.len() > 1024 {
        return Err(app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_HISTORY_PAGE_INVALID",
            "Invalid history page",
        ));
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(cursor.as_bytes())
        .map_err(|_| {
            app_error(
                StatusCode::BAD_REQUEST,
                "APPLICATION_HISTORY_PAGE_INVALID",
                "Invalid history cursor",
            )
        })?;
    if base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&bytes) != cursor {
        return Err(app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_HISTORY_PAGE_INVALID",
            "Invalid history cursor",
        ));
    }
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| {
        app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_HISTORY_PAGE_INVALID",
            "Invalid history cursor",
        )
    })?;
    let completed_at = value.get("completed_at").and_then(Value::as_str);
    let activation_id = value.get("activation_id").and_then(Value::as_str);
    let valid_scope = value.get("project_ref").and_then(Value::as_str) == Some(project_ref)
        && value.get("application_id").and_then(Value::as_str) == Some(application_id)
        && value.get("environment_id").and_then(Value::as_str) == Some(environment_id);
    let (Some(completed_at), Some(activation_id)) = (completed_at, activation_id) else {
        return Err(app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_HISTORY_PAGE_INVALID",
            "Invalid history cursor",
        ));
    };
    if !valid_scope || !valid_uuid_v4(activation_id) || !valid_history_timestamp(completed_at) {
        return Err(app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_HISTORY_PAGE_INVALID",
            "Invalid history cursor",
        ));
    }
    Ok((completed_at.to_owned(), activation_id.to_owned()))
}

pub(super) fn valid_history_timestamp(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 27
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
        || bytes[19] != b'.'
        || bytes[26] != b'Z'
    {
        return false;
    }
    if !value.bytes().enumerate().all(|(index, byte)| {
        matches!(index, 4 | 7 | 10 | 13 | 16 | 19 | 26) || byte.is_ascii_digit()
    }) {
        return false;
    }
    let number =
        |start: usize, end: usize| -> u32 { value[start..end].parse::<u32>().unwrap_or(0) };
    let (year, month, day) = (number(0, 4), number(5, 7), number(8, 10));
    let (hour, minute, second) = (number(11, 13), number(14, 16), number(17, 19));
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=days).contains(&day) && hour <= 23 && minute <= 59 && second <= 59
}

pub(super) fn encode_active_for_checkpoint(active: &Value) -> Option<Value> {
    let object = active.as_object()?;
    let schema = object.get("schema")?.as_str()?;
    let configuration_digest = object.get("configurationDigest")?.as_str()?;
    let runtime = object.get("runtime")?.as_object()?;
    let release = runtime.get("release")?.clone();
    let activation_id = runtime.get("activationId")?.as_str()?;
    let environment_id = runtime.get("environmentId")?.as_str()?;
    let ports = runtime.get("ports")?.as_object()?;
    let mut port_entries: Vec<(&String, &Value)> = ports.iter().collect();
    port_entries.sort_by(|left, right| left.0.cmp(right.0));
    let port_values: Option<Vec<Value>> = port_entries
        .into_iter()
        .map(|(target, port)| {
            Some(json!({
                "target": target,
                "port": port.as_u64()?,
            }))
        })
        .collect();
    let mut encoded_runtime = Map::new();
    encoded_runtime.insert("release".to_owned(), release);
    encoded_runtime.insert("activationId".to_owned(), json!(activation_id));
    encoded_runtime.insert("environmentId".to_owned(), json!(environment_id));
    if let Some(bun_version) = runtime.get("bunVersion").and_then(Value::as_str) {
        if !bun_version.is_empty() {
            encoded_runtime.insert("bunVersion".to_owned(), json!(bun_version));
        }
    }
    encoded_runtime.insert("ports".to_owned(), Value::Array(port_values?));
    if let Some(dt_val) = runtime.get("deliveryTiers") {
        let dt_obj = dt_val.as_object()?;
        if !dt_obj.is_empty() {
            let mut tier_entries: Vec<(&String, &Value)> = dt_obj.iter().collect();
            tier_entries.sort_by(|left, right| left.0.cmp(right.0));
            let mut tier_values = Vec::with_capacity(tier_entries.len());
            for (target, tier_v) in tier_entries {
                let tier_s = tier_v.as_str()?;
                if !valid_target_name(target) || !valid_non_default_delivery_tier(tier_s) {
                    return None;
                }
                tier_values.push(json!({
                    "target": target,
                    "tier": tier_s,
                }));
            }
            encoded_runtime.insert("deliveryTiers".to_owned(), Value::Array(tier_values));
        }
    }
    let mut encoded = Map::new();
    encoded.insert("schema".to_owned(), json!(schema));
    encoded.insert(
        "configurationDigest".to_owned(),
        json!(configuration_digest),
    );
    if let Some(configuration_id) = object.get("configurationId").and_then(Value::as_str) {
        encoded.insert("configurationId".to_owned(), json!(configuration_id));
    }
    if let Some(promotion_id) = object.get("promotionMutationId").and_then(Value::as_str) {
        encoded.insert("promotionMutationId".to_owned(), json!(promotion_id));
    }
    if let Some(hosts) = object.get("hosts") {
        let hosts = hosts.as_object()?;
        let mut entries: Vec<(&String, &Value)> = hosts.iter().collect();
        entries.sort_by(|left, right| left.0.cmp(right.0));
        let values: Option<Vec<Value>> = entries
            .into_iter()
            .map(|(target, hosts)| {
                Some(json!({
                    "target": target,
                    "hosts": hosts.as_array()?,
                }))
            })
            .collect();
        encoded.insert("hosts".to_owned(), Value::Array(values?));
    }
    encoded.insert("runtime".to_owned(), Value::Object(encoded_runtime));
    Some(Value::Object(encoded))
}

pub(super) fn decode_active_from_checkpoint(
    candidate: &Value,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
) -> Option<Value> {
    let obj = candidate.as_object()?;
    let schema = obj.get("schema")?.as_str()?;
    if schema != "supacloud.application-active.v1" {
        return None;
    }
    let cfg_digest = obj.get("configurationDigest")?.as_str()?;
    if !valid_sha256(cfg_digest) {
        return None;
    }
    let rt = obj.get("runtime")?.as_object()?;
    let release = rt.get("release")?.clone();
    if release.get("project_ref").and_then(Value::as_str) != Some(project_ref)
        || release.get("application_id").and_then(Value::as_str) != Some(application_id)
    {
        return None;
    }
    let act_id = rt.get("activationId")?.as_str()?;
    let env_id = rt.get("environmentId")?.as_str()?;
    if env_id != environment_id || !valid_uuid_v4(act_id) {
        return None;
    }
    let port_arr = rt.get("ports")?.as_array()?;
    if port_arr.len() > 32 {
        return None;
    }
    let mut ports_map = Map::new();
    for item in port_arr {
        let t = item.get("target")?.as_str()?;
        let p = item.get("port")?.as_u64()?;
        if !valid_target_name(t) || !(1024..=65535).contains(&p) {
            return None;
        }
        if ports_map.insert(t.to_owned(), json!(p)).is_some() {
            return None;
        }
    }
    let mut decoded_rt = Map::new();
    decoded_rt.insert("release".to_owned(), release);
    decoded_rt.insert("activationId".to_owned(), json!(act_id));
    decoded_rt.insert("environmentId".to_owned(), json!(env_id));
    if let Some(bun) = rt.get("bunVersion").and_then(Value::as_str) {
        if !bun.is_empty() {
            decoded_rt.insert("bunVersion".to_owned(), json!(bun));
        }
    }
    decoded_rt.insert("ports".to_owned(), Value::Object(ports_map));
    if let Some(dt_val) = rt.get("deliveryTiers") {
        let dt_arr = dt_val.as_array()?;
        if dt_arr.is_empty() || dt_arr.len() > 32 {
            return None;
        }
        let mut dt_map = Map::new();
        for item in dt_arr {
            let t = item.get("target")?.as_str()?;
            let tier_s = item.get("tier")?.as_str()?;
            if !valid_target_name(t) || !valid_non_default_delivery_tier(tier_s) {
                return None;
            }
            if dt_map.insert(t.to_owned(), json!(tier_s)).is_some() {
                return None;
            }
        }
        decoded_rt.insert("deliveryTiers".to_owned(), Value::Object(dt_map));
    }

    let mut decoded = Map::new();
    decoded.insert("schema".to_owned(), json!(schema));
    decoded.insert("configurationDigest".to_owned(), json!(cfg_digest));
    if let Some(cid) = obj.get("configurationId").and_then(Value::as_str) {
        if !valid_uuid_v4(cid) {
            return None;
        }
        decoded.insert("configurationId".to_owned(), json!(cid));
    }
    if let Some(pid) = obj.get("promotionMutationId").and_then(Value::as_str) {
        if !valid_uuid_v4(pid) {
            return None;
        }
        decoded.insert("promotionMutationId".to_owned(), json!(pid));
    }
    if let Some(hosts_val) = obj.get("hosts") {
        let hosts_arr = hosts_val.as_array()?;
        if hosts_arr.len() > 32 {
            return None;
        }
        let mut hosts_map = Map::new();
        for entry in hosts_arr {
            let t = entry.get("target")?.as_str()?;
            let h_list = entry.get("hosts")?.as_array()?;
            if !valid_target_name(t)
                || h_list
                    .iter()
                    .any(|h| h.as_str().is_none_or(|s| !valid_host(s)))
            {
                return None;
            }
            if hosts_map
                .insert(t.to_owned(), Value::Array(h_list.clone()))
                .is_some()
            {
                return None;
            }
        }
        decoded.insert("hosts".to_owned(), Value::Object(hosts_map));
    }
    decoded.insert("runtime".to_owned(), Value::Object(decoded_rt));
    Some(Value::Object(decoded))
}

pub(super) fn encode_history_cursor(
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
    completed_at: &str,
    activation_id: &str,
) -> String {
    let value = json!({
        "project_ref": project_ref,
        "application_id": application_id,
        "environment_id": environment_id,
        "completed_at": completed_at,
        "activation_id": activation_id,
    });
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value.to_string())
}

#[derive(Clone)]
struct ActivationJournalRow {
    mutation_id: String,
    completed_at: String,
    desired_release_id: String,
    configuration_id: Option<String>,
    previous_activation_id: Option<String>,
    desired: Value,
    previous: Value,
}

async fn read_activation_journal(
    client: &Object,
    project_ref: &str,
    mutation_id: &str,
) -> Result<Option<ActivationJournalRow>, Response> {
    let Ok(mutation_uuid) = Uuid::parse_str(mutation_id) else {
        return Ok(None);
    };
    let row = client
        .query_opt(
            "SELECT mutation_id::text, status,
                    to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'),
                    checkpoint
             FROM project_mutations
             WHERE project_ref = $1 AND mutation_id = $2
               AND operation = 'application.release.activate'",
            &[&project_ref, &mutation_uuid],
        )
        .await
        .map_err(|err| {
            app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_HISTORY_UNVERIFIED",
                format!("Activation journal query failed: {err}"),
            )
        })?;
    let Some(row) = row else {
        return Ok(None);
    };
    let status: String = row.get(1);
    let completed_at: Option<String> = row.get::<_, Option<String>>(2);
    let checkpoint: Value = row.get(3);
    if status != "succeeded" || completed_at.is_none() {
        return Ok(None);
    }
    let desired_release_id = checkpoint
        .pointer("/desired/runtime/release/release_id")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let configuration_id = checkpoint
        .pointer("/desired/configurationId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let previous_activation_id = checkpoint
        .pointer("/previous/runtime/activationId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let phase = checkpoint
        .get("phase")
        .and_then(Value::as_str)
        .unwrap_or("");
    let schema = checkpoint
        .get("schema")
        .and_then(Value::as_str)
        .unwrap_or("");
    if schema != "supacloud.application-activation.v1"
        || !matches!(phase, "routed" | "committed")
        || desired_release_id.is_none()
    {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_HISTORY_UNVERIFIED",
            "Activation journal checkpoint is invalid",
        ));
    }
    let desired = checkpoint.get("desired").cloned().unwrap_or(Value::Null);
    let previous = checkpoint.get("previous").cloned().unwrap_or(Value::Null);
    if !desired.is_object() {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_HISTORY_UNVERIFIED",
            "Activation journal checkpoint is invalid",
        ));
    }
    Ok(Some(ActivationJournalRow {
        mutation_id: row.get(0),
        completed_at: completed_at.unwrap_or_default(),
        desired_release_id: desired_release_id.unwrap_or_default(),
        configuration_id,
        previous_activation_id,
        desired,
        previous,
    }))
}

pub(super) async fn history_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    query: HistoryQuery,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    let limit = query.limit.unwrap_or(20);
    if limit == 0 || limit > 100 {
        return app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_HISTORY_PAGE_INVALID",
            "Invalid history page size",
        );
    }
    let before = match query.cursor.as_deref() {
        Some(cursor) => {
            match decode_history_cursor(cursor, &project_ref, &application_id, &environment_id) {
                Ok(position) => Some(position),
                Err(resp) => return resp,
            }
        }
        None => None,
    };
    let client = match meta_client(state).await {
        Ok(client) => client,
        Err(resp) => return resp,
    };
    let active =
        match read_active_record(state, &project_ref, &application_id, &environment_id).await {
            Ok(active) => active,
            Err(resp) => return resp,
        };
    let active_activation_id = active
        .as_ref()
        .and_then(|record| record.pointer("/runtime/activationId"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let resource_key = application_resource_key(&application_id, &environment_id);
    let rows = if let Some((before_time, before_id)) = before.as_ref() {
        let before_uuid = match Uuid::parse_str(before_id) {
            Ok(id) => id,
            Err(_) => {
                return app_error(
                    StatusCode::BAD_REQUEST,
                    "APPLICATION_HISTORY_PAGE_INVALID",
                    "Invalid history cursor",
                )
            }
        };
        client
            .query(
                "SELECT mutation_id::text,
                        to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')
                 FROM project_mutations
                 WHERE project_ref = $1 AND resource_key = $2
                   AND operation = 'application.release.activate' AND status = 'succeeded'
                   AND completed_at IS NOT NULL
                   AND (completed_at, mutation_id) < ($3::text::timestamptz, $4)
                 ORDER BY completed_at DESC, mutation_id DESC
                 LIMIT $5",
                &[
                    &project_ref,
                    &resource_key,
                    before_time,
                    &before_uuid,
                    &((limit + 1) as i64),
                ],
            )
            .await
    } else {
        client
            .query(
                "SELECT mutation_id::text,
                        to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')
                 FROM project_mutations
                 WHERE project_ref = $1 AND resource_key = $2
                   AND operation = 'application.release.activate' AND status = 'succeeded'
                   AND completed_at IS NOT NULL
                 ORDER BY completed_at DESC, mutation_id DESC
                 LIMIT $3",
                &[&project_ref, &resource_key, &((limit + 1) as i64)],
            )
            .await
    };
    let rows = match rows {
        Ok(rows) => rows,
        Err(err) => {
            return app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_HISTORY_UNVERIFIED",
                format!("Activation history query failed: {err}"),
            )
        }
    };
    let mut activations = Vec::new();
    let mut next_cursor: Option<String> = None;
    let mut last_entry: Option<(String, String)> = None;
    for row in rows.iter().take(limit as usize) {
        let activation_id: String = row.get(0);
        let completed_at: String = row.get(1);
        if let Some((last_time, last_id)) = last_entry.as_ref() {
            if !(completed_at.as_str() < last_time.as_str()
                || (completed_at == *last_time && activation_id < *last_id))
            {
                return app_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "APPLICATION_HISTORY_UNVERIFIED",
                    "Activation history ordering is invalid",
                );
            }
        }
        let Some(journal) =
            (match read_activation_journal(&client, &project_ref, &activation_id).await {
                Ok(journal) => journal,
                Err(resp) => return resp,
            })
        else {
            return app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_HISTORY_UNVERIFIED",
                "Activation journal completion is invalid",
            );
        };
        if journal.mutation_id != activation_id || journal.completed_at != completed_at {
            return app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_HISTORY_UNVERIFIED",
                "Activation journal identity is invalid",
            );
        }
        if active_activation_id.as_deref() == Some(activation_id.as_str()) {
            let desired_matches = active
                .as_ref()
                .and_then(encode_active_for_checkpoint)
                .is_some_and(|encoded| {
                    canonical_json(&encoded) == canonical_json(&journal.desired)
                });
            if !desired_matches {
                return app_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "APPLICATION_HISTORY_UNVERIFIED",
                    "Active activation journal is invalid",
                );
            }
        }
        last_entry = Some((completed_at.clone(), activation_id.clone()));
        activations.push(json!({
            "completed_at": completed_at,
            "activation_id": activation_id,
            "release_id": journal.desired_release_id,
            "configuration_id": journal.configuration_id,
            "previous_activation_id": journal.previous_activation_id,
            "is_active": active_activation_id.as_deref() == Some(activation_id.as_str()),
        }));
    }
    if rows.len() > limit as usize {
        if let Some((completed_at, activation_id)) = last_entry.as_ref() {
            next_cursor = Some(encode_history_cursor(
                &project_ref,
                &application_id,
                &environment_id,
                completed_at,
                activation_id,
            ));
        }
    }
    let after_active =
        match read_active_record(state, &project_ref, &application_id, &environment_id).await {
            Ok(after) => after,
            Err(resp) => return resp,
        };
    if canonical_json(&active.unwrap_or(Value::Null))
        != canonical_json(&after_active.unwrap_or(Value::Null))
    {
        return app_error(
            StatusCode::CONFLICT,
            "APPLICATION_HISTORY_CHANGED",
            "Application activation history changed during observation",
        );
    }
    Json(json!({
        "schema": "supacloud.application-activation-history.v1",
        "project_ref": project_ref,
        "application_id": application_id,
        "environment_id": environment_id,
        "active_activation_id": active_activation_id,
        "activations": activations,
        "next_cursor": next_cursor,
    }))
    .into_response()
}

pub(super) async fn inspect_verified_rollback_target(
    state: &ControlBffState,
    project_ref: &str,
    current: &Value,
) -> Result<(Value, Option<Value>), Response> {
    let Some(activation_id) = current
        .pointer("/runtime/activationId")
        .and_then(Value::as_str)
    else {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ROLLBACK_UNVERIFIED",
            "Active application runtime is invalid",
        ));
    };
    let client = meta_client(state).await?;
    let journal = match read_activation_journal(&client, project_ref, activation_id).await {
        Ok(Some(journal)) => journal,
        Ok(None) => {
            return Err(app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_ROLLBACK_UNVERIFIED",
                "Active activation journal is unavailable",
            ))
        }
        Err(resp) => return Err(resp),
    };
    let active_release = current
        .pointer("/runtime/release/release_id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if journal.desired_release_id != active_release
        || encode_active_for_checkpoint(current)
            .is_none_or(|encoded| canonical_json(&encoded) != canonical_json(&journal.desired))
    {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ROLLBACK_UNVERIFIED",
            "Active activation journal does not match runtime",
        ));
    }
    let Some(configuration_id) = current
        .get("configurationId")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ROLLBACK_UNVERIFIED",
            "Active application configuration is missing",
        ));
    };
    let active = json!({
        "release_id": active_release,
        "configuration_id": configuration_id,
        "activation_id": activation_id,
    });
    let previous = if let Some(previous_id) = journal.previous_activation_id {
        if previous_id == activation_id {
            return Err(app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_ROLLBACK_UNVERIFIED",
                "Previous activation identity is invalid",
            ));
        }
        match read_activation_journal(&client, project_ref, &previous_id).await {
            Ok(Some(previous)) => {
                if previous.configuration_id.is_none()
                    || canonical_json(&previous.desired) != canonical_json(&journal.previous)
                {
                    return Err(app_error(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "APPLICATION_ROLLBACK_UNVERIFIED",
                        "Previous activation journal does not match runtime",
                    ));
                }
                Some(json!({
                    "release_id": previous.desired_release_id,
                    "configuration_id": previous.configuration_id,
                    "activation_id": previous_id,
                }))
            }
            Ok(None) => {
                return Err(app_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "APPLICATION_ROLLBACK_UNVERIFIED",
                    "Previous activation journal is unavailable",
                ))
            }
            Err(resp) => return Err(resp),
        }
    } else {
        None
    };
    Ok((active, previous))
}

pub(super) async fn rollback_snapshot_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    let current =
        match read_active_record(state, &project_ref, &application_id, &environment_id).await {
            Ok(current) => current,
            Err(resp) => return resp,
        };
    let mut snapshot = json!({
        "schema": "supacloud.application-rollback-snapshot.v1",
        "project_ref": project_ref,
        "application_id": application_id,
        "environment_id": environment_id,
        "active": Value::Null,
        "previous": Value::Null,
    });
    if let Some(current) = current {
        match inspect_verified_rollback_target(state, &project_ref, &current).await {
            Ok((active, previous)) => {
                snapshot["active"] = active;
                snapshot["previous"] = previous.unwrap_or(Value::Null);
            }
            Err(resp) => return resp,
        }
    }
    Json(snapshot).into_response()
}

pub(super) fn version_cmp(left: &str, right: &str) -> std::cmp::Ordering {
    let left = left.parse::<u128>().unwrap_or(0);
    let right = right.parse::<u128>().unwrap_or(0);
    left.cmp(&right)
}

#[derive(Clone)]
pub(super) struct MigrationArchiveEntry {
    version: String,
    name: String,
    executor: String,
    sha256: String,
    sql: String,
}

pub(super) struct MigrationArchiveView {
    target: String,
    object_id: String,
    artifact_verified: bool,
    entries: Vec<MigrationArchiveEntry>,
}

pub(super) async fn read_verified_migration_archives(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    release_id: &str,
) -> Result<(Value, Vec<MigrationArchiveView>), Response> {
    let response = opsd_rpc(
        state,
        "application.read_migrations",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "releaseId": release_id,
        }),
    )
    .await?;
    let record = response.get("record").cloned().unwrap_or(Value::Null);
    let archive_values = response
        .get("archives")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let record_ok = record.get("project_ref").and_then(Value::as_str) == Some(project_ref)
        && record.get("application_id").and_then(Value::as_str) == Some(application_id)
        && record.get("release_id").and_then(Value::as_str) == Some(release_id);
    if !record_ok {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_MIGRATION_RELEASE_MISMATCH",
            "Application release identity mismatch",
        ));
    }
    let invalid_archive = || {
        app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_MIGRATION_UNVERIFIED",
            "Application migration archive is invalid",
        )
    };
    let mut archives = Vec::new();
    for archive in &archive_values {
        let target = archive
            .get("target")
            .and_then(Value::as_str)
            .ok_or_else(invalid_archive)?
            .to_owned();
        let object_id = archive
            .get("objectId")
            .and_then(Value::as_str)
            .ok_or_else(invalid_archive)?
            .to_owned();
        let artifact_verified = archive
            .get("artifactVerified")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let entries = archive
            .get("migrations")
            .and_then(Value::as_array)
            .ok_or_else(invalid_archive)?;
        let mut parsed = Vec::new();
        for entry in entries {
            let version = entry
                .get("version")
                .and_then(Value::as_str)
                .ok_or_else(invalid_archive)?
                .to_owned();
            let name = entry
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(invalid_archive)?
                .to_owned();
            let executor = entry
                .get("executor")
                .and_then(Value::as_str)
                .ok_or_else(invalid_archive)?
                .to_owned();
            let sha256 = entry
                .get("sha256")
                .and_then(Value::as_str)
                .ok_or_else(invalid_archive)?
                .to_owned();
            let sql = entry
                .get("sql")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            parsed.push(MigrationArchiveEntry {
                version,
                name,
                executor,
                sha256,
                sql,
            });
        }
        archives.push(MigrationArchiveView {
            target,
            object_id,
            artifact_verified,
            entries: parsed,
        });
    }
    Ok((record, archives))
}

pub(super) async fn inspect_migrations(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    release_id: &str,
) -> Result<Value, Response> {
    let (record, archives) =
        read_verified_migration_archives(state, project_ref, application_id, release_id).await?;
    let tenant = resolve_tenant_client(state, project_ref).await?;
    let ledger = read_migration_ledger(&tenant).await.map_err(|err| {
        app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_MIGRATION_UNVERIFIED",
            format!("Project migration ledger is unavailable: {err}"),
        )
    })?;
    let mut digest_entries: Vec<Value> = ledger
        .iter()
        .map(|row: &LedgerRow| {
            json!({
                "version": row.version,
                "name": row.name,
                "checksum": row.checksum,
            })
        })
        .collect();
    digest_entries.sort_by(|left, right| {
        let lv = left.get("version").and_then(Value::as_str).unwrap_or("");
        let rv = right.get("version").and_then(Value::as_str).unwrap_or("");
        version_cmp(lv, rv)
    });
    let ledger_digest = stable_sha256(&Value::Array(digest_entries));
    let latest_version = ledger
        .iter()
        .map(|row| row.version.parse::<u128>().unwrap_or(0))
        .max()
        .unwrap_or(0);

    let mut declarations: BTreeMap<String, Vec<(String, String, String)>> = BTreeMap::new();
    let mut versions_by_name: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for archive in &archives {
        for entry in &archive.entries {
            declarations
                .entry(entry.version.clone())
                .or_default()
                .push((
                    entry.name.clone(),
                    entry.sha256.clone(),
                    entry.executor.clone(),
                ));
            versions_by_name
                .entry(entry.name.clone())
                .or_default()
                .insert(entry.version.clone());
        }
    }
    let mut conflicts: BTreeSet<String> = BTreeSet::new();
    for (version, entries) in &declarations {
        let Some(first) = entries.first() else {
            continue;
        };
        if entries
            .iter()
            .any(|entry| entry.0 != first.0 || entry.1 != first.1 || entry.2 != first.2)
        {
            conflicts.insert(version.clone());
        }
    }
    for versions in versions_by_name.values() {
        if versions.len() > 1 {
            conflicts.extend(versions.iter().cloned());
        }
    }
    let mut declaration_conflicts: Vec<String> = conflicts.into_iter().collect();
    declaration_conflicts.sort_by(|left, right| version_cmp(left, right));

    let mut targets = Vec::new();
    let mut ledger_compatible = declaration_conflicts.is_empty();
    let mut project_migrations_applied = true;
    let mut operator_provisioning = false;
    for archive in &archives {
        let project_entries: Vec<&MigrationArchiveEntry> = archive
            .entries
            .iter()
            .filter(|entry| entry.executor == "project-migration")
            .collect();
        let mut migrations = Vec::new();
        for entry in &project_entries {
            let ledger_checksum = calculate_migration_checksum(
                &entry.version,
                Some(&entry.name),
                std::slice::from_ref(&entry.sql),
            );
            let duplicate_name = project_entries
                .iter()
                .filter(|candidate| candidate.name == entry.name)
                .count()
                > 1;
            let same_name_conflict = ledger.iter().any(|remote| {
                remote.name.as_deref() == Some(entry.name.as_str())
                    && remote.version != entry.version
            });
            let same_version = ledger.iter().find(|remote| remote.version == entry.version);
            let mut status = "pending";
            if duplicate_name
                || same_name_conflict
                || same_version
                    .is_some_and(|remote| remote.name.as_deref() != Some(entry.name.as_str()))
            {
                status = "name-conflict";
            } else if let Some(remote) = same_version {
                status = if remote.checksum == ledger_checksum {
                    "ledger-match"
                } else {
                    "checksum-mismatch"
                };
            } else if entry.version.parse::<u128>().unwrap_or(0) <= latest_version {
                status = "out-of-order";
            }
            migrations.push(json!({
                "version": entry.version,
                "name": entry.name,
                "rawSha256": entry.sha256,
                "ledgerChecksum": ledger_checksum,
                "status": status,
            }));
        }
        let operator: Vec<Value> = archive
            .entries
            .iter()
            .filter(|entry| entry.executor == "operator-provisioning")
            .map(|entry| {
                json!({
                    "version": entry.version,
                    "name": entry.name,
                    "rawSha256": entry.sha256,
                    "status": "separate-verification-required",
                })
            })
            .collect();
        if !operator.is_empty() {
            operator_provisioning = true;
        }
        let archive_compatible = migrations.iter().all(|migration| {
            !matches!(
                migration.get("status").and_then(Value::as_str),
                Some("name-conflict") | Some("checksum-mismatch") | Some("out-of-order")
            )
        });
        ledger_compatible = ledger_compatible && archive_compatible;
        project_migrations_applied = project_migrations_applied
            && archive_compatible
            && migrations.iter().all(|migration| {
                migration.get("status").and_then(Value::as_str) == Some("ledger-match")
            });
        targets.push(json!({
            "version": 1,
            "operation": "database.delivery_migration_plan",
            "projectRef": project_ref,
            "delivery": {
                "target": archive.target,
                "objectId": archive.object_id,
                "artifactVerified": archive.artifact_verified,
            },
            "ledgerCompatible": archive_compatible,
            "migrations": migrations,
            "operatorProvisioning": operator,
            "compatibility": "not-proven",
            "executionPerformed": false,
            "deploymentVerified": false,
            "dataRecovery": "separate-required",
        }));
    }
    Ok(json!({
        "schema": "supacloud.application-migrations.v1",
        "project_ref": project_ref,
        "application_id": application_id,
        "release_id": release_id,
        "manifest_sha256": record.get("manifest_sha256").cloned().unwrap_or(Value::Null),
        "ledger_digest": ledger_digest,
        "ledger_compatible": ledger_compatible,
        "project_migrations_applied": project_migrations_applied,
        "declaration_conflicts": declaration_conflicts,
        "targets": targets,
        "operator_provisioning": if operator_provisioning {
            "separate-verification-required"
        } else {
            "not-declared"
        },
        "compatibility": "not-proven",
        "execution_performed": false,
        "data_recovery": "separate-required",
    }))
}

async fn assert_application_idle(
    client: &Object,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
) -> Result<bool, Response> {
    let resource_key = application_resource_key(application_id, environment_id);
    let row = client
        .query_opt(
            "SELECT mutation_id::text FROM project_mutations
             WHERE project_ref = $1 AND resource_key = $2
               AND status IN ('pending', 'running', 'failed_retryable', 'outcome_unknown')
             LIMIT 1",
            &[&project_ref, &resource_key],
        )
        .await
        .map_err(|err| {
            app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_DEPLOY_PLAN_UNVERIFIED",
                format!("Application mutation query failed: {err}"),
            )
        })?;
    Ok(row.is_some())
}

fn plan_unverified() -> Response {
    app_error(
        StatusCode::SERVICE_UNAVAILABLE,
        "APPLICATION_DEPLOY_PLAN_UNVERIFIED",
        "Application deploy plan could not be verified",
    )
}

async fn verify_active_state(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
    active: &Value,
) -> Result<(), Response> {
    let Some(activation_id) = active
        .pointer("/runtime/activationId")
        .and_then(Value::as_str)
    else {
        return Err(plan_unverified());
    };
    let Some(configuration_id) = active.get("configurationId").and_then(Value::as_str) else {
        return Err(plan_unverified());
    };
    let Some(active_hosts) = active.get("hosts") else {
        return Err(plan_unverified());
    };
    let Some(release_id) = active
        .pointer("/runtime/release/release_id")
        .and_then(Value::as_str)
    else {
        return Err(plan_unverified());
    };
    let Some(active_runtime) = active.get("runtime") else {
        return Err(plan_unverified());
    };
    let client = meta_client(state).await.map_err(|_| plan_unverified())?;
    let journal = read_activation_journal(&client, project_ref, activation_id)
        .await
        .map_err(|_| plan_unverified())?
        .ok_or_else(plan_unverified)?;
    let encoded_active = encode_active_for_checkpoint(active).ok_or_else(plan_unverified)?;
    if journal.desired_release_id != release_id
        || journal.configuration_id.as_deref() != Some(configuration_id)
        || canonical_json(&encoded_active) != canonical_json(&journal.desired)
    {
        return Err(plan_unverified());
    }
    let active_release = opsd_rpc(
        state,
        "application.read_release",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "releaseId": release_id,
        }),
    )
    .await
    .map_err(|_| plan_unverified())?;
    if canonical_json(&active_release)
        != canonical_json(active_runtime.get("release").unwrap_or(&Value::Null))
    {
        return Err(plan_unverified());
    }
    let configuration = resolve_configuration(
        state,
        project_ref,
        application_id,
        environment_id,
        configuration_id,
        &active_release,
    )
    .await
    .map_err(|_| plan_unverified())?;
    let environment_digest = stable_sha256(&Value::Object(configuration.environment.clone()));
    let active_digest = active
        .get("configurationDigest")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let active_bun_version = active_runtime
        .get("bunVersion")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let active_delivery_tiers: BTreeMap<String, String> = match active_runtime.get("deliveryTiers")
    {
        None => BTreeMap::new(),
        Some(Value::Object(map)) if !map.is_empty() => {
            let mut out = BTreeMap::new();
            for (k, v) in map {
                let Some(tier_s) = v.as_str() else {
                    return Err(plan_unverified());
                };
                if !valid_target_name(k) || !valid_non_default_delivery_tier(tier_s) {
                    return Err(plan_unverified());
                }
                out.insert(k.clone(), tier_s.to_owned());
            }
            out
        }
        Some(_) => return Err(plan_unverified()),
    };
    if environment_digest != active_digest
        || active_bun_version != configuration.bun_version
        || active_delivery_tiers != configuration.delivery_tiers
        || canonical_json(active_hosts)
            != canonical_json(&Value::Object(configuration.hosts.clone()))
    {
        return Err(plan_unverified());
    }
    let runtime_plan = opsd_rpc(
        state,
        "application.runtime_plan",
        json!({ "input": active_runtime }),
    )
    .await
    .map_err(|_| plan_unverified())?;
    let readiness = opsd_rpc(
        state,
        "application.readiness_inspect",
        json!({ "input": active_runtime }),
    )
    .await
    .map_err(|_| plan_unverified())?;
    let expected_inventory: Vec<(String, String, String)> = runtime_plan
        .get("targets")
        .and_then(Value::as_array)
        .map(|targets| {
            let mut inventory: Vec<(String, String, String)> = targets
                .iter()
                .filter_map(|target| {
                    Some((
                        target.get("name")?.as_str()?.to_owned(),
                        target.get("kind")?.as_str()?.to_owned(),
                        target.get("unit")?.as_str()?.to_owned(),
                    ))
                })
                .collect();
            inventory.sort();
            inventory
        })
        .unwrap_or_default();
    let observed_inventory: Vec<(String, String, String)> = readiness
        .get("targets")
        .and_then(Value::as_array)
        .map(|targets| {
            let mut inventory: Vec<(String, String, String)> = targets
                .iter()
                .filter_map(|target| {
                    Some((
                        target.get("target")?.as_str()?.to_owned(),
                        target.get("kind")?.as_str()?.to_owned(),
                        target.get("unit")?.as_str()?.to_owned(),
                    ))
                })
                .collect();
            inventory.sort();
            inventory
        })
        .unwrap_or_default();
    let ready = readiness.get("ready").and_then(Value::as_bool) == Some(true)
        && readiness.get("project_ref").and_then(Value::as_str) == Some(project_ref)
        && readiness.get("application_id").and_then(Value::as_str) == Some(application_id)
        && readiness.get("environment_id").and_then(Value::as_str) == Some(environment_id)
        && readiness.get("release_id").and_then(Value::as_str) == Some(release_id)
        && readiness.get("activation_id").and_then(Value::as_str) == Some(activation_id)
        && !expected_inventory.is_empty()
        && expected_inventory == observed_inventory;
    if !ready {
        return Err(plan_unverified());
    }
    Ok(())
}

fn target_changes(candidate: &Value, current: Option<&Value>) -> Value {
    let extract = |release: Option<&Value>| -> BTreeMap<String, Value> {
        release
            .and_then(|release| release.get("targets"))
            .and_then(Value::as_array)
            .map(|targets| {
                targets
                    .iter()
                    .filter_map(|target| {
                        target
                            .get("name")
                            .and_then(Value::as_str)
                            .map(|name| (name.to_owned(), target.clone()))
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    let before = extract(current);
    let after = extract(Some(candidate));
    let added: Vec<String> = after
        .keys()
        .filter(|name| !before.contains_key(*name))
        .cloned()
        .collect();
    let removed: Vec<String> = before
        .keys()
        .filter(|name| !after.contains_key(*name))
        .cloned()
        .collect();
    let changed: Vec<String> = after
        .keys()
        .filter(|name| {
            before
                .get(*name)
                .is_some_and(|previous| canonical_json(previous) != canonical_json(&after[*name]))
        })
        .cloned()
        .collect();
    json!({ "added": added, "removed": removed, "changed": changed })
}

pub(super) async fn deploy_plan_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    release_id: String,
    configuration_id: String,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    if !valid_sha256(&release_id) || !valid_uuid_v4(&configuration_id) {
        return app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_DEPLOY_PLAN_IDENTITY_INVALID",
            "Invalid deployment plan identity",
        );
    }
    match build_deploy_plan(
        state,
        &project_ref,
        &application_id,
        &environment_id,
        &release_id,
        &configuration_id,
    )
    .await
    {
        Ok(plan) => Json(plan).into_response(),
        Err(resp) => resp,
    }
}

pub(super) async fn build_deploy_plan(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
    release_id: &str,
    configuration_id: &str,
) -> Result<Value, Response> {
    let client = meta_client(state).await.map_err(|_| plan_unverified())?;
    if assert_application_idle(&client, project_ref, application_id, environment_id)
        .await
        .map_err(|_| plan_unverified())?
    {
        return Err(app_error(
            StatusCode::CONFLICT,
            "APPLICATION_DEPLOY_PLAN_BUSY",
            "Application deployment is in progress",
        ));
    }
    let release = opsd_rpc(
        state,
        "application.read_release",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "releaseId": release_id,
        }),
    )
    .await
    .map_err(|_| plan_unverified())?;
    if release.get("project_ref").and_then(Value::as_str) != Some(project_ref)
        || release.get("application_id").and_then(Value::as_str) != Some(application_id)
        || release.get("release_id").and_then(Value::as_str) != Some(release_id)
    {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_DEPLOY_PLAN_UNVERIFIED",
            "Candidate release identity mismatch",
        ));
    }
    let configuration = resolve_configuration(
        state,
        project_ref,
        application_id,
        environment_id,
        configuration_id,
        &release,
    )
    .await
    .map_err(|_| plan_unverified())?;
    let _ = configuration;
    let migration = inspect_migrations(state, project_ref, application_id, release_id)
        .await
        .map_err(|_| plan_unverified())?;
    let migration_ok = migration.get("schema").and_then(Value::as_str)
        == Some("supacloud.application-migrations.v1")
        && migration.get("project_ref").and_then(Value::as_str) == Some(project_ref)
        && migration.get("application_id").and_then(Value::as_str) == Some(application_id)
        && migration.get("release_id").and_then(Value::as_str) == Some(release_id)
        && migration.get("manifest_sha256").and_then(Value::as_str)
            == release.get("manifest_sha256").and_then(Value::as_str)
        && migration
            .get("execution_performed")
            .and_then(Value::as_bool)
            == Some(false)
        && migration
            .get("ledger_digest")
            .and_then(Value::as_str)
            .is_some_and(valid_sha256);
    if !migration_ok {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_DEPLOY_PLAN_UNVERIFIED",
            "Migration identity mismatch",
        ));
    }
    let current = read_active_record(state, project_ref, application_id, environment_id)
        .await
        .map_err(|_| plan_unverified())?;
    if let Some(active) = current.as_ref() {
        verify_active_state(state, project_ref, application_id, environment_id, active).await?;
    }
    let current_release = current
        .as_ref()
        .and_then(|active| active.pointer("/runtime/release"))
        .cloned();
    let current_release_id = current_release
        .as_ref()
        .and_then(|release| release.get("release_id"))
        .and_then(Value::as_str);
    let current_configuration_id = current
        .as_ref()
        .and_then(|active| active.get("configurationId"))
        .and_then(Value::as_str);
    let changes = json!({
        "release": current_release_id != Some(release_id),
        "configuration": current_configuration_id != Some(configuration_id),
        "targets": target_changes(&release, current_release.as_ref()),
    });
    let no_op = current.is_some()
        && changes.get("release").and_then(Value::as_bool) == Some(false)
        && changes.get("configuration").and_then(Value::as_bool) == Some(false)
        && changes
            .pointer("/targets")
            .and_then(Value::as_object)
            .is_some_and(|targets| {
                targets
                    .values()
                    .all(|names| names.as_array().is_some_and(Vec::is_empty))
            })
        && migration.get("ledger_compatible").and_then(Value::as_bool) == Some(true)
        && migration
            .get("project_migrations_applied")
            .and_then(Value::as_bool)
            == Some(true)
        && migration
            .get("operator_provisioning")
            .and_then(Value::as_str)
            == Some("not-declared");
    let plan = json!({
        "schema": "supacloud.application-deploy-plan.v1",
        "project_ref": project_ref,
        "application_id": application_id,
        "environment_id": environment_id,
        "candidate": {
            "release_id": release_id,
            "configuration_id": configuration_id,
        },
        "current": current.as_ref().map(|active| json!({
            "release_id": current_release_id,
            "configuration_id": current_configuration_id,
            "activation_id": active.pointer("/runtime/activationId").cloned().unwrap_or(Value::Null),
        })),
        "expected_activation_id": current
            .as_ref()
            .and_then(|active| active.pointer("/runtime/activationId"))
            .cloned()
            .unwrap_or(Value::Null),
        "action": if no_op { "no-op" } else { "activate" },
        "changes": changes,
        "migrations": {
            "ledger_digest": migration.get("ledger_digest").cloned().unwrap_or(Value::Null),
            "ledger_compatible": migration.get("ledger_compatible").cloned().unwrap_or(Value::Null),
            "project_migrations_applied": migration.get("project_migrations_applied").cloned().unwrap_or(Value::Null),
            "operator_provisioning": migration.get("operator_provisioning").cloned().unwrap_or(Value::Null),
        },
        "compatibility": "not-proven",
        "execution_performed": false,
    });
    let readback_migration =
        inspect_migrations(state, project_ref, application_id, release_id).await?;
    if canonical_json(&readback_migration) != canonical_json(&migration) {
        return Err(app_error(
            StatusCode::CONFLICT,
            "APPLICATION_DEPLOY_PLAN_CHANGED",
            "Deployment plan inputs changed during observation",
        ));
    }
    let readback_active = read_active_record(state, project_ref, application_id, environment_id)
        .await
        .map_err(|_| plan_unverified())?;
    if canonical_json(&readback_active.unwrap_or(Value::Null))
        != canonical_json(&current.unwrap_or(Value::Null))
    {
        return Err(app_error(
            StatusCode::CONFLICT,
            "APPLICATION_DEPLOY_PLAN_CHANGED",
            "Application activation changed during observation",
        ));
    }
    if assert_application_idle(&client, project_ref, application_id, environment_id)
        .await
        .map_err(|_| plan_unverified())?
    {
        return Err(app_error(
            StatusCode::CONFLICT,
            "APPLICATION_DEPLOY_PLAN_BUSY",
            "Application deployment is in progress",
        ));
    }
    Ok(plan)
}
