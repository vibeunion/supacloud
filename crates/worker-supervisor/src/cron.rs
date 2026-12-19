use croner::parser::{CronParser, Seconds};
use croner::Cron;
use jiff::tz::TimeZone;
use jiff::{Timestamp, ZonedDateTime};
use std::net::IpAddr;
use supacloud_runtime_core::ssrf::{is_egress_ip_safe, resolve_and_validate_outbound_url};

const MAX_CRON_EXPRESSION_LENGTH: usize = 256;

#[derive(Debug, Clone)]
pub struct ParsedCron {
    inner: Cron,
}

fn resolve_timezone(tz_name: &str) -> TimeZone {
    let trimmed = tz_name.trim();
    if trimmed.is_empty() || matches!(trimmed, "UTC" | "Etc/UTC" | "Etc/GMT" | "GMT") {
        return TimeZone::UTC;
    }
    TimeZone::get(trimmed).unwrap_or(TimeZone::UTC)
}

fn zoned_at_ms(epoch_ms: u64, tz_name: &str) -> Option<ZonedDateTime> {
    let ms = i64::try_from(epoch_ms).ok()?;
    let ts = Timestamp::from_millisecond(ms).ok()?;
    Some(ZonedDateTime::new(ts, resolve_timezone(tz_name)))
}

/// Parses a standard 5-field Vixie-cron expression (`min hour dom mon dow`) via `croner`.
pub fn parse_cron(expression: &str) -> Option<ParsedCron> {
    let trimmed = expression.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_CRON_EXPRESSION_LENGTH {
        return None;
    }
    let fields: Vec<&str> = trimmed.split_whitespace().collect();
    if fields.len() != 5 {
        return None;
    }
    let normalized = fields.join(" ");
    let cron = CronParser::builder()
        .seconds(Seconds::Disallowed)
        .dom_and_dow(false)
        .build()
        .parse(&normalized)
        .ok()?;
    Some(ParsedCron { inner: cron })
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

/// Computes IANA timezone-resolved civil calendar fields (including full DST & historical TZDB rules) via `jiff`.
pub fn zoned_date_parts(epoch_ms: u64, tz_name: &str) -> ZonedDateParts {
    let zdt = zoned_at_ms(epoch_ms, tz_name)
        .unwrap_or_else(|| ZonedDateTime::new(Timestamp::UNIX_EPOCH, TimeZone::UTC));
    let weekday = zdt.weekday().to_sunday_zero_offset() as u32;
    ZonedDateParts {
        year: i64::from(zdt.year()),
        month: zdt.month() as u32,
        day_of_month: zdt.day() as u32,
        hour: zdt.hour() as u32,
        minute: zdt.minute() as u32,
        weekday,
    }
}

pub fn cron_matches_at(cron: &ParsedCron, epoch_ms: u64, tz_name: &str) -> bool {
    let minute_aligned_ms = (epoch_ms / 60_000) * 60_000;
    let Some(zdt) = zoned_at_ms(minute_aligned_ms, tz_name) else {
        return false;
    };
    cron.inner.is_time_matching(&zdt).unwrap_or(false)
}

/// Jumps directly in O(1) field leaps to the next scheduled instant strictly after `after_epoch_ms`
/// in the target IANA timezone via `croner` + `jiff` (eliminating multi-million-step minute scans).
pub fn next_scheduled_function_run_at(
    expression: &str,
    after_epoch_ms: u64,
    tz_name: &str,
) -> Option<u64> {
    let cron = parse_cron(expression)?;
    let base_minute_ms = (after_epoch_ms / 60_000) * 60_000;
    let zdt = zoned_at_ms(base_minute_ms, tz_name)?;
    let next_zdt = cron.inner.find_next_occurrence(&zdt, false).ok()?;
    u64::try_from(next_zdt.timestamp().as_millisecond()).ok()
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
    let Some(start_zdt) = zoned_at_ms(start_ms, tz_name) else {
        return Vec::new();
    };

    let mut results = Vec::with_capacity(max_count.min(64));
    let mut cursor = start_zdt;
    let mut inclusive = true;
    while results.len() < max_count {
        let Ok(next_zdt) = cron.inner.find_next_occurrence(&cursor, inclusive) else {
            break;
        };
        let Ok(next_ms) = u64::try_from(next_zdt.timestamp().as_millisecond()) else {
            break;
        };
        if next_ms > end_ms {
            break;
        }
        results.push(next_ms);
        cursor = next_zdt;
        inclusive = false;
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

pub fn is_webhook_target_ip_safe(ip: IpAddr, allow_private: bool) -> bool {
    is_egress_ip_safe(ip, allow_private)
}

pub async fn validate_outbound_webhook_url(
    raw_url: &str,
    allow_insecure_http: bool,
    allow_private_ip: bool,
) -> Result<reqwest::Url, String> {
    let validated =
        resolve_and_validate_outbound_url(raw_url, allow_insecure_http, allow_private_ip).await?;
    reqwest::Url::parse(validated.as_str()).map_err(|_| "webhook url is malformed".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jiff_and_croner_handle_dst_spring_forward_and_far_future_leaps() {
        // US Eastern DST spring-forward: 2026-03-08 02:30 local time does not exist!
        // 2026-03-08T06:00:00Z is 01:00 EST; next "30 2 * * *" must skip non-existent 02:30 on Mar 8 -> Mar 9 02:30 EDT (06:30Z).
        let before_spring_ms = 1_772_949_600_000_u64; // 2026-03-08T06:00:00Z
        let next_ms =
            next_scheduled_function_run_at("30 2 * * *", before_spring_ms, "America/New_York")
                .expect("next DST occurrence");
        let parts = zoned_date_parts(next_ms, "America/New_York");
        assert_eq!(parts.year, 2026);
        assert_eq!(parts.month, 3);
        assert_eq!(parts.day_of_month, 8);
        assert_eq!(parts.hour, 3);
        assert_eq!(parts.minute, 0);

        // Leap-year Feb 29 schedule jumps multi-year in O(1) without scanning millions of minutes
        let dec_2026_ms = 1_797_640_200_000_u64;
        let leap_next =
            next_scheduled_function_run_at("0 0 29 2 *", dec_2026_ms, "UTC").expect("2028-02-29");
        let leap_parts = zoned_date_parts(leap_next, "UTC");
        assert_eq!(leap_parts.year, 2028);
        assert_eq!(leap_parts.month, 2);
        assert_eq!(leap_parts.day_of_month, 29);
    }
}
