use parking_lot::Mutex;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::{Arc, OnceLock};

const MAX_CRON_EXPRESSION_LENGTH: usize = 256;
const MAX_NEXT_RUN_SEARCH_MINUTES: u64 = 60 * 24 * 366 * 5;
const CRON_FIELD_BOUNDS: [(u32, u32); 5] = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 7)];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CronRange {
    start: u32,
    end: u32,
    step: u32,
}

#[derive(Debug, Clone)]
pub struct ParsedCron {
    fields: [Vec<CronRange>; 5],
    dom_wildcard: bool,
    dow_wildcard: bool,
}

fn parse_bounded_u32(input: &str, min: u32, max: u32) -> Option<u32> {
    if input.is_empty() || !input.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let val: u32 = input.parse().ok()?;
    (val >= min && val <= max).then_some(val)
}

fn parse_cron_range(part: &str, min: u32, max: u32) -> Option<CronRange> {
    let (base, step_opt) = match part.split_once('/') {
        Some((b, s)) => (b, Some(s)),
        None => (part, None),
    };
    let (start, end) = if base == "*" {
        (min, max)
    } else if let Some((s, e)) = base.split_once('-') {
        (
            parse_bounded_u32(s, min, max)?,
            parse_bounded_u32(e, min, max)?,
        )
    } else {
        let single = parse_bounded_u32(base, min, max)?;
        (single, single)
    };
    if start > end {
        return None;
    }
    let step = match step_opt {
        Some(s) => parse_bounded_u32(s, 1, max - min + 1)?,
        None => 1,
    };
    Some(CronRange { start, end, step })
}

fn parse_cron_field(field: &str, min: u32, max: u32) -> Option<Vec<CronRange>> {
    let max_parts = (max - min + 1) as usize;
    let mut out = Vec::new();
    for part in field.split(',') {
        if part.is_empty() || out.len() >= max_parts {
            return None;
        }
        out.push(parse_cron_range(part, min, max)?);
    }
    (!out.is_empty()).then_some(out)
}

pub fn parse_cron(expression: &str) -> Option<ParsedCron> {
    if expression.is_empty() || expression.len() > MAX_CRON_EXPRESSION_LENGTH {
        return None;
    }
    let raw_fields: Vec<&str> = expression.split_whitespace().collect();
    if raw_fields.len() != 5 {
        return None;
    }
    let f0 = parse_cron_field(
        raw_fields[0],
        CRON_FIELD_BOUNDS[0].0,
        CRON_FIELD_BOUNDS[0].1,
    )?;
    let f1 = parse_cron_field(
        raw_fields[1],
        CRON_FIELD_BOUNDS[1].0,
        CRON_FIELD_BOUNDS[1].1,
    )?;
    let f2 = parse_cron_field(
        raw_fields[2],
        CRON_FIELD_BOUNDS[2].0,
        CRON_FIELD_BOUNDS[2].1,
    )?;
    let f3 = parse_cron_field(
        raw_fields[3],
        CRON_FIELD_BOUNDS[3].0,
        CRON_FIELD_BOUNDS[3].1,
    )?;
    let f4 = parse_cron_field(
        raw_fields[4],
        CRON_FIELD_BOUNDS[4].0,
        CRON_FIELD_BOUNDS[4].1,
    )?;
    Some(ParsedCron {
        fields: [f0, f1, f2, f3, f4],
        dom_wildcard: raw_fields[2] == "*",
        dow_wildcard: raw_fields[4] == "*",
    })
}

fn field_matches(ranges: &[CronRange], value: u32) -> bool {
    ranges
        .iter()
        .any(|r| value >= r.start && value <= r.end && (value - r.start).is_multiple_of(r.step))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ZonedDateParts {
    pub year: i64,
    pub month: u32,
    pub day_of_month: u32,
    pub hour: u32,
    pub minute: u32,
    pub weekday: u32, // 0 = Sun .. 6 = Sat
}

/// Minimal TZif (v1/v2/v3) binary transition table parsed from `/usr/share/zoneinfo/<tz>`.
#[derive(Debug, Clone)]
struct TzTransitionTable {
    transitions: Vec<(i64, i32)>,
    initial_offset_sec: i32,
}

impl TzTransitionTable {
    fn offset_at(&self, unix_sec: i64) -> i32 {
        match self
            .transitions
            .binary_search_by_key(&unix_sec, |(ts, _)| *ts)
        {
            Ok(idx) => self.transitions[idx].1,
            Err(0) => self.initial_offset_sec,
            Err(idx) => self.transitions[idx - 1].1,
        }
    }
}

fn read_be_i32(buf: &[u8], off: usize) -> Option<i32> {
    let bytes: [u8; 4] = buf.get(off..off + 4)?.try_into().ok()?;
    Some(i32::from_be_bytes(bytes))
}

fn read_be_i64(buf: &[u8], off: usize) -> Option<i64> {
    let bytes: [u8; 8] = buf.get(off..off + 8)?.try_into().ok()?;
    Some(i64::from_be_bytes(bytes))
}

fn parse_tzif_block(data: &[u8], off: usize, v2_64bit: bool) -> Option<(TzTransitionTable, usize)> {
    if data.get(off..off + 4)? != b"TZif" {
        return None;
    }
    let tzh_ttisutcnt = read_be_i32(data, off + 20)? as usize;
    let tzh_ttisstdcnt = read_be_i32(data, off + 24)? as usize;
    let tzh_leapcnt = read_be_i32(data, off + 28)? as usize;
    let tzh_timecnt = read_be_i32(data, off + 32)? as usize;
    let tzh_typecnt = read_be_i32(data, off + 36)? as usize;
    let tzh_charcnt = read_be_i32(data, off + 40)? as usize;
    if tzh_typecnt == 0 || tzh_timecnt > 16_384 || tzh_typecnt > 1_024 {
        return None;
    }

    let time_width = if v2_64bit { 8 } else { 4 };
    let leap_width = if v2_64bit { 12 } else { 8 };
    let mut cursor = off + 44;

    let times_start = cursor;
    cursor = cursor.checked_add(tzh_timecnt.checked_mul(time_width)?)?;
    let types_start = cursor;
    cursor = cursor.checked_add(tzh_timecnt)?;
    let ttinfo_start = cursor;
    cursor = cursor.checked_add(tzh_typecnt.checked_mul(6)?)?;
    cursor = cursor.checked_add(tzh_charcnt)?;
    cursor = cursor.checked_add(tzh_leapcnt.checked_mul(leap_width)?)?;
    cursor = cursor.checked_add(tzh_ttisstdcnt)?;
    cursor = cursor.checked_add(tzh_ttisutcnt)?;
    if cursor > data.len() {
        return None;
    }

    let mut type_offsets = Vec::with_capacity(tzh_typecnt);
    let mut first_non_dst: Option<i32> = None;
    for idx in 0..tzh_typecnt {
        let base = ttinfo_start + idx * 6;
        let utoff = read_be_i32(data, base)?;
        let is_dst = *data.get(base + 4)? != 0;
        if !is_dst && first_non_dst.is_none() {
            first_non_dst = Some(utoff);
        }
        type_offsets.push(utoff);
    }
    let initial_offset_sec = first_non_dst.unwrap_or(type_offsets[0]);

    let mut transitions = Vec::with_capacity(tzh_timecnt);
    for idx in 0..tzh_timecnt {
        let ts = if v2_64bit {
            read_be_i64(data, times_start + idx * 8)?
        } else {
            i64::from(read_be_i32(data, times_start + idx * 4)?)
        };
        let type_idx = *data.get(types_start + idx)? as usize;
        let utoff = *type_offsets.get(type_idx)?;
        transitions.push((ts, utoff));
    }

    Some((
        TzTransitionTable {
            transitions,
            initial_offset_sec,
        },
        cursor,
    ))
}

fn load_tzif(tz_name: &str) -> Option<TzTransitionTable> {
    if tz_name.is_empty()
        || tz_name.len() > 64
        || tz_name.starts_with('/')
        || tz_name.contains("..")
        || tz_name.contains('\\')
    {
        return None;
    }
    let path = std::path::Path::new("/usr/share/zoneinfo").join(tz_name);
    let data = std::fs::read(path).ok()?;
    let version = *data.get(4)?;
    let (v1_table, next_off) = parse_tzif_block(&data, 0, false)?;
    if (version == b'2' || version == b'3') && next_off + 44 <= data.len() {
        if let Some((v2_table, _)) = parse_tzif_block(&data, next_off, true) {
            return Some(v2_table);
        }
    }
    Some(v1_table)
}

fn fallback_fixed_offset_sec(tz_name: &str) -> Option<i32> {
    match tz_name {
        "UTC" | "Etc/UTC" | "Etc/GMT" | "GMT" => Some(0),
        "Asia/Shanghai" | "Asia/Singapore" | "Asia/Hong_Kong" | "Asia/Taipei" | "Asia/Manila"
        | "Asia/Kuala_Lumpur" | "Australia/Perth" => Some(8 * 3600),
        "Asia/Tokyo" | "Asia/Seoul" => Some(9 * 3600),
        "Asia/Bangkok" | "Asia/Jakarta" | "Asia/Ho_Chi_Minh" => Some(7 * 3600),
        "Asia/Kolkata" | "Asia/Calcutta" => Some(5 * 3600 + 1800),
        "Asia/Dubai" => Some(4 * 3600),
        "Europe/London" => Some(0),
        "Europe/Berlin" | "Europe/Paris" | "Europe/Madrid" | "Europe/Rome" => Some(3600),
        "America/New_York" => Some(-5 * 3600),
        "America/Chicago" => Some(-6 * 3600),
        "America/Denver" => Some(-7 * 3600),
        "America/Los_Angeles" => Some(-8 * 3600),
        _ => None,
    }
}

fn tz_offset_seconds(tz_name: &str, unix_sec: i64) -> i32 {
    let trimmed = tz_name.trim();
    if trimmed.is_empty() || matches!(trimmed, "UTC" | "Etc/UTC" | "GMT") {
        return 0;
    }
    static CACHE: OnceLock<Mutex<HashMap<String, Option<Arc<TzTransitionTable>>>>> =
        OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let cached = {
        let mut guard = cache.lock();
        if let Some(entry) = guard.get(trimmed) {
            entry.clone()
        } else {
            let loaded = load_tzif(trimmed).map(Arc::new);
            guard.insert(trimmed.to_owned(), loaded.clone());
            loaded
        }
    };
    if let Some(table) = cached {
        return table.offset_at(unix_sec);
    }
    fallback_fixed_offset_sec(trimmed).unwrap_or(0)
}

pub fn zoned_date_parts(epoch_ms: u64, tz_name: &str) -> ZonedDateParts {
    let unix_sec = (epoch_ms / 1_000) as i64;
    let offset_sec = i64::from(tz_offset_seconds(tz_name, unix_sec));
    let local_sec = unix_sec + offset_sec;

    let days = local_sec.div_euclid(86_400);
    let secs_of_day = local_sec.rem_euclid(86_400);
    let hour = (secs_of_day / 3_600) as u32;
    let minute = ((secs_of_day % 3_600) / 60) as u32;
    // 1970-01-01 was Thursday (4); 0 = Sunday .. 6 = Saturday.
    let weekday = (days + 4).rem_euclid(7) as u32;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = if month <= 2 { y + 1 } else { y };

    ZonedDateParts {
        year,
        month,
        day_of_month: day,
        hour,
        minute,
        weekday,
    }
}

pub fn cron_matches_at(cron: &ParsedCron, epoch_ms: u64, tz_name: &str) -> bool {
    let parts = zoned_date_parts(epoch_ms, tz_name);
    let min_ok = field_matches(&cron.fields[0], parts.minute);
    let hr_ok = field_matches(&cron.fields[1], parts.hour);
    let mon_ok = field_matches(&cron.fields[3], parts.month);
    let dom_ok = field_matches(&cron.fields[2], parts.day_of_month);
    let dow_ok = field_matches(&cron.fields[4], parts.weekday)
        || (parts.weekday == 0 && field_matches(&cron.fields[4], 7));
    let day_ok = if !cron.dom_wildcard && !cron.dow_wildcard {
        dom_ok || dow_ok
    } else {
        dom_ok && dow_ok
    };
    min_ok && hr_ok && mon_ok && day_ok
}

pub fn next_scheduled_function_run_at(
    expression: &str,
    after_epoch_ms: u64,
    tz_name: &str,
) -> Option<u64> {
    let cron = parse_cron(expression)?;
    let mut candidate = (after_epoch_ms / 60_000) * 60_000 + 60_000;
    for _ in 0..MAX_NEXT_RUN_SEARCH_MINUTES {
        if cron_matches_at(&cron, candidate, tz_name) {
            return Some(candidate);
        }
        candidate = candidate.saturating_add(60_000);
    }
    None
}

pub fn list_scheduled_runs_between(
    expression: &str,
    after_inclusive_ms: u64,
    until_inclusive_ms: u64,
    tz_name: &str,
    max_count: usize,
) -> Vec<u64> {
    let Some(cron) = parse_cron(expression) else {
        return Vec::new();
    };
    if max_count == 0 {
        return Vec::new();
    }
    let start_ms = after_inclusive_ms.div_ceil(60_000) * 60_000;
    let end_ms = (until_inclusive_ms / 60_000) * 60_000;
    if end_ms < start_ms {
        return Vec::new();
    }
    let max_steps = ((end_ms - start_ms) / 60_000 + 1).min(60 * 24 * 31);
    let mut results = Vec::new();
    for step in 0..max_steps {
        if results.len() >= max_count {
            break;
        }
        let candidate = start_ms + step * 60_000;
        if cron_matches_at(&cron, candidate, tz_name) {
            results.push(candidate);
        }
    }
    results
}

#[derive(Debug, Clone)]
pub struct MisfireResolution {
    pub enqueue: Vec<u64>,
    pub skip: Vec<u64>,
    pub misfire_delay_ms: i64,
}

pub fn resolve_misfire_occurrences(
    scheduled_for_ms: u64,
    now_ms: u64,
    cron_expr: &str,
    timezone: &str,
    misfire_policy: &str,
    grace_seconds: i64,
    max_catch_up: usize,
) -> MisfireResolution {
    let delay_ms = (now_ms as i64 - scheduled_for_ms as i64).max(0);
    let grace_ms = grace_seconds.clamp(0, 86_400) * 1_000;

    if delay_ms <= grace_ms {
        return MisfireResolution {
            enqueue: vec![scheduled_for_ms],
            skip: Vec::new(),
            misfire_delay_ms: delay_ms,
        };
    }

    match misfire_policy {
        "skip" => MisfireResolution {
            enqueue: Vec::new(),
            skip: vec![scheduled_for_ms],
            misfire_delay_ms: delay_ms,
        },
        "catch_up" => {
            let cap = max_catch_up.clamp(1, 100);
            let mut all = list_scheduled_runs_between(
                cron_expr,
                scheduled_for_ms,
                now_ms,
                timezone,
                cap.saturating_add(32),
            );
            if all.is_empty() {
                all.push(scheduled_for_ms);
            }
            if all.len() <= cap {
                MisfireResolution {
                    enqueue: all,
                    skip: Vec::new(),
                    misfire_delay_ms: delay_ms,
                }
            } else {
                let split_at = all.len() - cap;
                let skip = all[..split_at].to_vec();
                let enqueue = all[split_at..].to_vec();
                MisfireResolution {
                    enqueue,
                    skip,
                    misfire_delay_ms: delay_ms,
                }
            }
        }
        _ => MisfireResolution {
            enqueue: vec![scheduled_for_ms],
            skip: Vec::new(),
            misfire_delay_ms: delay_ms,
        },
    }
}

pub fn classify_scheduled_run_error(http_status: Option<u16>, error: &str) -> &'static str {
    if let Some(code) = http_status {
        if code == 401 || code == 403 {
            return "auth_rejected";
        }
        if code == 404 {
            return "function_not_found";
        }
        if code == 408 || code == 504 {
            return "target_timeout";
        }
        if code == 429 {
            return "rate_limited";
        }
        if code >= 500 {
            return "function_error";
        }
        if code >= 400 {
            return "payload_rejected";
        }
    }

    let lower = error.trim().to_ascii_lowercase();
    if lower.contains("lease_lost")
        || lower.contains("lease_expired")
        || lower.contains("worker_lease_expired")
        || lower.contains("claim lost")
    {
        return "lease_expired";
    }
    if lower.contains("timed out")
        || lower.contains("timedout")
        || lower.contains("timeout")
        || lower.contains("etimedout")
        || lower.contains("deadline exceeded")
        || lower.contains("aborted")
    {
        return "target_timeout";
    }
    if lower.contains("econnrefused")
        || lower.contains("enotfound")
        || lower.contains("eai_again")
        || lower.contains("econnreset")
        || lower.contains("ehostunreach")
        || lower.contains("enetunreach")
        || lower.contains("fetch failed")
        || lower.contains("egress_")
        || lower.contains("socket hang up")
        || lower.contains("network error")
        || lower.contains("connection refused")
    {
        return "target_unreachable";
    }
    if lower.contains("schedule_project_not_found")
        || lower.contains("scheduled_function_project_not_found")
        || lower.contains("schedule_config_invalid")
        || lower.contains("ledger")
        || lower.contains("project not found")
    {
        return "platform_internal";
    }
    "unknown"
}

fn is_forbidden_ipv4(v4: Ipv4Addr) -> bool {
    let octets = v4.octets();
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_broadcast()
        || v4.is_documentation()
        || v4.is_unspecified()
        || v4.is_multicast()
        // RFC 6598 Shared Address Space (100.64.0.0/10)
        || (octets[0] == 100 && (64..=127).contains(&octets[1]))
        // IETF Protocol Assignments (192.0.0.0/24) & Benchmark (198.18.0.0/15)
        || (octets[0] == 192 && octets[1] == 0 && octets[2] == 0)
        || (octets[0] == 198 && (octets[1] == 18 || octets[1] == 19))
}

pub fn is_webhook_target_ip_safe(ip: IpAddr, allow_private: bool) -> bool {
    if allow_private {
        return !ip.is_unspecified() && !ip.is_multicast();
    }
    match ip {
        IpAddr::V4(v4) => !is_forbidden_ipv4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped_v4) = v6.to_ipv4_mapped() {
                return !is_forbidden_ipv4(mapped_v4);
            }
            let seg0 = v6.segments()[0];
            !v6.is_loopback()
                && !v6.is_unspecified()
                && !v6.is_multicast()
                // Unique Local (fc00::/7) and Link-Local (fe80::/10)
                && (seg0 & 0xfe00) != 0xfc00
                && (seg0 & 0xffc0) != 0xfe80
        }
    }
}

pub async fn validate_outbound_webhook_url(
    raw_url: &str,
    allow_insecure_http: bool,
    allow_private_ip: bool,
) -> Result<reqwest::Url, String> {
    let parsed =
        reqwest::Url::parse(raw_url.trim()).map_err(|_| "webhook url is malformed".to_owned())?;
    match parsed.scheme() {
        "https" => {}
        "http" if allow_insecure_http => {}
        _ => return Err("webhook url must use https".to_owned()),
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("webhook url must not embed credentials".to_owned());
    }
    let host = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| "webhook url is missing host".to_owned())?;
    let lower_host = host.trim_matches(['[', ']']).to_ascii_lowercase();
    if !allow_private_ip
        && (lower_host == "localhost"
            || lower_host.ends_with(".localhost")
            || lower_host.ends_with(".internal")
            || lower_host == "metadata.google.internal")
    {
        return Err("webhook url host is not allowed".to_owned());
    }
    if let Ok(literal_ip) = lower_host.parse::<IpAddr>() {
        if !is_webhook_target_ip_safe(literal_ip, allow_private_ip) {
            return Err("webhook url target IP is not allowed".to_owned());
        }
        return Ok(parsed);
    }

    let port = parsed.port_or_known_default().unwrap_or(443);
    let resolved = tokio::net::lookup_host((host, port))
        .await
        .map_err(|e| format!("webhook url DNS lookup failed: {e}"))?;
    let mut count = 0usize;
    for sock_addr in resolved {
        count += 1;
        if !is_webhook_target_ip_safe(sock_addr.ip(), allow_private_ip) {
            return Err("webhook url resolves to a disallowed private or loopback IP".to_owned());
        }
    }
    if count == 0 {
        return Err("webhook url DNS returned no addresses".to_owned());
    }
    Ok(parsed)
}
