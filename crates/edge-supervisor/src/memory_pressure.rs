//! 1:1 Rust port of `packages/edge-runtime/memory-pressure.ts`.
//!
//! Resolves Linux cgroup v2 ancestor hierarchies (`/proc/self/cgroup` + `/proc/self/mountinfo`
//! with octal escape decoding) and enforces hysteresis admission control (`0.85` block ratio,
//! `0.75` resume ratio after `3` consecutive stable samples, `90%` `memory.max` fallback).

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const ADMISSION_BLOCK_RATIO: f64 = 0.85;
pub const ADMISSION_RESUME_RATIO: f64 = 0.75;
pub const ADMISSION_STABLE_SAMPLES: usize = 3;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryPressureSnapshot {
    pub cgroup: String,
    pub source: String,
    pub current_bytes: u64,
    pub high_bytes: u64,
    pub high_events: u64,
}

impl MemoryPressureSnapshot {
    pub fn usage_ratio(&self) -> f64 {
        if self.high_bytes == 0 {
            0.0
        } else {
            (self.current_bytes as f64) / (self.high_bytes as f64)
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryPressureAdmissionState {
    pub blocked: bool,
    pub recovering: bool,
    pub stable_samples: usize,
    pub snapshot: Option<MemoryPressureSnapshot>,
}

pub fn unescape_mount_path(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = String::with_capacity(value.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\'
            && i + 3 < bytes.len()
            && (b'0'..=b'7').contains(&bytes[i + 1])
            && (b'0'..=b'7').contains(&bytes[i + 2])
            && (b'0'..=b'7').contains(&bytes[i + 3])
        {
            if let Ok(oct_str) = std::str::from_utf8(&bytes[i + 1..i + 4]) {
                if let Ok(code) = u8::from_str_radix(oct_str, 8) {
                    out.push(code as char);
                    i += 4;
                    continue;
                }
            }
        }
        out.push(bytes[i] as char);
        i += 1;
    }
    out
}

pub fn resolve_cgroup_v2_directories(
    cgroup_content: &str,
    mountinfo_content: &str,
) -> Vec<PathBuf> {
    let Some(group) = cgroup_content
        .lines()
        .find_map(|line| line.strip_prefix("0::"))
        .map(str::trim)
    else {
        return Vec::new();
    };
    if !group.starts_with('/') || group.split('/').any(|seg| seg == "..") {
        return Vec::new();
    }

    for line in mountinfo_content.lines() {
        let Some((mount_part, fs_part)) = line.split_once(" - ") else {
            continue;
        };
        if !fs_part.starts_with("cgroup2 ") {
            continue;
        }
        let fields: Vec<&str> = mount_part.split(' ').collect();
        if fields.len() < 5 {
            continue;
        }
        let root = PathBuf::from(unescape_mount_path(fields[3]));
        let mount_point = PathBuf::from(unescape_mount_path(fields[4]));
        let group_path = Path::new(group);
        let Ok(rel) = group_path.strip_prefix(&root) else {
            continue;
        };
        let mut current = if rel.as_os_str().is_empty() {
            mount_point.clone()
        } else {
            mount_point.join(rel)
        };
        let mut dirs = Vec::new();
        while current.starts_with(&mount_point) {
            dirs.push(current.clone());
            if current == mount_point {
                break;
            }
            let Some(parent) = current.parent() else {
                break;
            };
            current = parent.to_path_buf();
        }
        return dirs;
    }
    Vec::new()
}

fn parse_counter(raw: &str) -> Option<u64> {
    let t = raw.trim();
    if t.is_empty() || !t.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    t.parse::<u64>().ok()
}

fn parse_high_events(events_text: &str) -> u64 {
    for line in events_text.lines() {
        if let Some(rest) = line.trim().strip_prefix("high ") {
            if let Some(v) = parse_counter(rest) {
                return v;
            }
        }
    }
    0
}

pub fn parse_cgroup_directory_snapshot(dir: &Path) -> Option<MemoryPressureSnapshot> {
    let current = std::fs::read_to_string(dir.join("memory.current")).ok()?;
    let high =
        std::fs::read_to_string(dir.join("memory.high")).unwrap_or_else(|_| "max".to_owned());
    let maximum =
        std::fs::read_to_string(dir.join("memory.max")).unwrap_or_else(|_| "max".to_owned());
    let events =
        std::fs::read_to_string(dir.join("memory.events")).unwrap_or_else(|_| "high 0".to_owned());

    let current_bytes = parse_counter(&current)?;
    let (high_bytes, source) = if let Some(h) = parse_counter(&high).filter(|&v| v > 0) {
        (h, "high")
    } else {
        let m = parse_counter(&maximum).filter(|&v| v > 0)?;
        // Reserve 10% headroom before hard OOM boundary when memory.high is "max".
        (((m as u128) * 9 / 10) as u64, "max")
    };

    Some(MemoryPressureSnapshot {
        cgroup: dir.display().to_string(),
        source: source.to_owned(),
        current_bytes,
        high_bytes,
        high_events: parse_high_events(&events),
    })
}

pub fn read_highest_pressure_snapshot(dirs: &[PathBuf]) -> Option<MemoryPressureSnapshot> {
    let mut highest: Option<MemoryPressureSnapshot> = None;
    for dir in dirs {
        if let Some(snap) = parse_cgroup_directory_snapshot(dir) {
            let replace = match &highest {
                None => true,
                Some(prev) => snap.usage_ratio() > prev.usage_ratio(),
            };
            if replace {
                highest = Some(snap);
            }
        }
    }
    highest
}

#[derive(Debug, Default)]
pub struct MemoryAdmissionController {
    blocked: bool,
    stable_samples: usize,
    last_high_events: Option<u64>,
}

impl MemoryAdmissionController {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn observe(
        &mut self,
        snapshot: Option<MemoryPressureSnapshot>,
    ) -> MemoryPressureAdmissionState {
        let Some(snap) = snapshot else {
            self.blocked = false;
            self.stable_samples = 0;
            return MemoryPressureAdmissionState {
                blocked: false,
                recovering: false,
                stable_samples: 0,
                snapshot: None,
            };
        };

        let ratio = snap.usage_ratio();
        let high_event_spike = self
            .last_high_events
            .map(|prev| snap.high_events > prev)
            .unwrap_or(false);
        self.last_high_events = Some(snap.high_events);

        if ratio >= ADMISSION_BLOCK_RATIO || high_event_spike {
            self.blocked = true;
            self.stable_samples = 0;
        } else if self.blocked {
            if ratio <= ADMISSION_RESUME_RATIO {
                self.stable_samples += 1;
                if self.stable_samples >= ADMISSION_STABLE_SAMPLES {
                    self.blocked = false;
                    self.stable_samples = 0;
                }
            } else {
                self.stable_samples = 0;
            }
        }

        MemoryPressureAdmissionState {
            blocked: self.blocked,
            recovering: self.blocked && self.stable_samples > 0,
            stable_samples: self.stable_samples,
            snapshot: Some(snap),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_cgroup_v2_ancestors_and_enforces_3_sample_hysteresis_recovery() {
        let cg = "0::/system.slice/supacloud-edge.service\n";
        let mi =
            "36 25 0:31 / /sys/fs/cgroup rw,nosuid,nodev,noexec,relatime - cgroup2 cgroup2 rw\n";
        let dirs = resolve_cgroup_v2_directories(cg, mi);
        assert_eq!(
            dirs,
            vec![
                PathBuf::from("/sys/fs/cgroup/system.slice/supacloud-edge.service"),
                PathBuf::from("/sys/fs/cgroup/system.slice"),
                PathBuf::from("/sys/fs/cgroup"),
            ]
        );

        let mut ctrl = MemoryAdmissionController::new();
        let mk = |cur: u64, ev: u64| {
            Some(MemoryPressureSnapshot {
                cgroup: "/sys/fs/cgroup".to_owned(),
                source: "high".to_owned(),
                current_bytes: cur,
                high_bytes: 1000,
                high_events: ev,
            })
        };

        assert!(!ctrl.observe(mk(800, 0)).blocked);
        // 86% >= 85% -> blocks immediately
        assert!(ctrl.observe(mk(860, 0)).blocked);
        // 78% is < 85% but > 75% resume threshold -> still blocked, not recovering
        let mid = ctrl.observe(mk(780, 0));
        assert!(mid.blocked && !mid.recovering);
        // 3 consecutive samples <= 75% required to unblock
        assert!(ctrl.observe(mk(740, 0)).blocked);
        assert!(ctrl.observe(mk(720, 0)).blocked);
        assert!(!ctrl.observe(mk(700, 0)).blocked);
    }
}
