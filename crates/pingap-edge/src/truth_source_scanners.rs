use super::*;

pub(super) fn scan_frontend_deployments(
    frontends_dir: &Path,
    base_domain: &str,
    project_delivery: &BTreeMap<String, DeliveryOptimizationSpec>,
) -> Vec<FrontendSiteSpec> {
    let Ok(meta) = std::fs::symlink_metadata(frontends_dir) else {
        return Vec::new();
    };
    if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
        return Vec::new();
    }
    let authority = FrontendAuthorityStore::new(frontends_dir);
    let mut sites = Vec::new();

    let Ok(proj_entries) = std::fs::read_dir(frontends_dir) else {
        return Vec::new();
    };
    for proj_entry in proj_entries.flatten() {
        if proj_entry
            .file_type()
            .map_or(true, |ft| !ft.is_dir() || ft.is_symlink())
        {
            continue;
        }
        let Some(project_ref) = proj_entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Ok(dep_entries) = std::fs::read_dir(proj_entry.path()) else {
            continue;
        }
        ;
        for dep_entry in dep_entries.flatten() {
            if dep_entry
                .file_type()
                .map_or(true, |ft| !ft.is_dir() || ft.is_symlink())
            {
                continue;
            }
            let Some(deployment_id) = dep_entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let dep_json_path = dep_entry.path().join("deployment.json");
            let Ok(dep_meta) = std::fs::symlink_metadata(&dep_json_path) else {
                continue;
            };
            if !dep_meta.file_type().is_file() || dep_meta.file_type().is_symlink() {
                continue;
            }
            let Ok(raw_bytes) = std::fs::read(&dep_json_path) else {
                continue;
            };
            let Ok(dep_val) = serde_json::from_slice::<Value>(&raw_bytes) else {
                continue;
            };
            let Some(dep_obj) = dep_val.as_object() else {
                continue;
            };

            let active_auth = authority
                .read_active(&project_ref, &deployment_id)
                .ok()
                .flatten();
            let status = dep_obj.get("status").and_then(Value::as_str).unwrap_or("");
            if active_auth.is_none() && status != "success" {
                continue;
            }

            let primary_domain = dep_obj
                .get("domain")
                .and_then(Value::as_str)
                .map(normalize_host)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("{deployment_id}.{project_ref}.{base_domain}"));
            let mut hosts = vec![primary_domain];
            if let Some(arr) = dep_obj.get("custom_domains").and_then(Value::as_array) {
                for item in arr.iter().filter_map(Value::as_str) {
                    let nh = normalize_host(item);
                    if !nh.is_empty() && !hosts.contains(&nh) {
                        hosts.push(nh);
                    }
                }
            }

            let framework = dep_obj
                .get("framework")
                .and_then(Value::as_str)
                .unwrap_or("static");
            let is_ssr = matches!(
                framework,
                "sveltekit" | "nextjs" | "nuxt" | "remix" | "astro-ssr" | "node"
            );

            let (mode, static_root, proxy_port, release_id) = if let Some(active) = active_auth {
                let rel_build = dep_entry
                    .path()
                    .join("releases")
                    .join(&active.release_id)
                    .join("build");
                if !rel_build.is_dir() {
                    continue;
                }
                (
                    "static".to_owned(),
                    Some(rel_build.display().to_string()),
                    None,
                    Some(active.release_id),
                )
            } else if is_ssr {
                let hash_num = u32::from_str_radix(&deployment_id, 16).unwrap_or(0);
                let port = (30_000 + (hash_num % 10_000)) as u16;
                ("proxy".to_owned(), None, Some(port), None)
            } else {
                let legacy_build = dep_entry.path().join("build");
                if !legacy_build.is_dir() {
                    continue;
                }
                (
                    "static".to_owned(),
                    Some(legacy_build.display().to_string()),
                    None,
                    None,
                )
            };

            let mut response_headers = BTreeMap::new();
            if let Some(rh) = dep_obj.get("response_headers").and_then(Value::as_object) {
                for (k, v) in rh {
                    if let Some(vs) = v.as_str() {
                        response_headers.insert(k.clone(), vs.to_owned());
                    }
                }
            }
            let mut cache_rules = Vec::new();
            if let Some(cr) = dep_obj.get("cache_rules").and_then(Value::as_array) {
                for item in cr {
                    if let Some(ro) = item.as_object()
                        && let (Some(p), Some(cc)) = (
                            ro.get("path").and_then(Value::as_str),
                            ro.get("cache_control")
                                .or_else(|| ro.get("cacheControl"))
                                .and_then(Value::as_str),
                        )
                    {
                        cache_rules.push(FrontendCacheRuleSpec {
                            path: p.to_owned(),
                            cache_control: cc.to_owned(),
                        });
                    }
                }
            }

            let deliv = project_delivery
                .get(&project_ref)
                .cloned()
                .unwrap_or_default();
            let https_redirect = dep_obj
                .get("https_redirect")
                .and_then(Value::as_bool)
                .unwrap_or(true);

            sites.push(FrontendSiteSpec {
                project_ref: project_ref.clone(),
                deployment_id,
                hosts,
                mode,
                static_root,
                proxy_port,
                release_id,
                https_redirect,
                response_headers,
                cache_rules,
                cache_mode: deliv.cache_mode.clone(),
                cache_ttl_seconds: deliv.cache_ttl_seconds,
                cache_static_assets: !is_ssr && deliv.cache_mode != "disabled",
            });
        }
    }
    sites.sort_by(|a, b| {
        (&a.project_ref, &a.deployment_id).cmp(&(&b.project_ref, &b.deployment_id))
    });
    sites
}

pub(super) fn scan_application_activations(
    applications_dir: &Path,
) -> Vec<ApplicationActivationSpec> {
    let Ok(meta) = std::fs::symlink_metadata(applications_dir) else {
        return Vec::new();
    };
    if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let Ok(projects) = std::fs::read_dir(applications_dir) else {
        return Vec::new();
    };
    for p_ent in projects.flatten() {
        if p_ent
            .file_type()
            .map_or(true, |ft| !ft.is_dir() || ft.is_symlink())
        {
            continue;
        }
        let Ok(apps) = std::fs::read_dir(p_ent.path()) else {
            continue;
        };
        for a_ent in apps.flatten() {
            if a_ent
                .file_type()
                .map_or(true, |ft| !ft.is_dir() || ft.is_symlink())
            {
                continue;
            }
            let Ok(envs) = std::fs::read_dir(a_ent.path()) else {
                continue;
            };
            for e_ent in envs.flatten() {
                if e_ent
                    .file_type()
                    .map_or(true, |ft| !ft.is_dir() || ft.is_symlink())
                {
                    continue;
                }
                let active_file = e_ent.path().join("active.json");
                let Ok(f_meta) = std::fs::symlink_metadata(&active_file) else {
                    continue;
                };
                if !f_meta.file_type().is_file() || f_meta.file_type().is_symlink() {
                    continue;
                }
                let Ok(bytes) = std::fs::read(&active_file) else {
                    continue;
                };
                if let Ok(val) = serde_json::from_slice::<Value>(&bytes)
                    && let Some(spec) = parse_application_active_json(&val)
                {
                    out.push(spec);
                }
            }
        }
    }
    out.sort_by(|a, b| {
        (
            &a.project_ref,
            &a.application_id,
            &a.environment_id,
            &a.activation_id,
        )
            .cmp(&(
                &b.project_ref,
                &b.application_id,
                &b.environment_id,
                &b.activation_id,
            ))
    });
    out
}

pub fn parse_application_active_json(val: &Value) -> Option<ApplicationActivationSpec> {
    let root = val.as_object()?;
    let runtime = root.get("runtime")?.as_object()?;
    let release = runtime.get("release")?.as_object()?;
    let project_ref = release.get("project_ref")?.as_str()?.to_owned();
    let application_id = release.get("application_id")?.as_str()?.to_owned();
    let release_id = release.get("release_id")?.as_str()?.to_owned();
    let environment_id = runtime.get("environmentId")?.as_str()?.to_owned();
    let activation_id = runtime.get("activationId")?.as_str()?.to_owned();
    let ports = runtime.get("ports")?.as_object()?;
    let hosts_map = root.get("hosts")?.as_object()?;
    let targets_arr = release.get("targets")?.as_array()?;

    let mut targets = Vec::new();
    let mut target_ports = BTreeMap::new();
    for t in targets_arr {
        let tobj = t.as_object()?;
        let kind = tobj.get("kind").and_then(Value::as_str).unwrap_or("");
        if kind != "http" {
            continue;
        }
        let name = tobj.get("name")?.as_str()?;
        let port = ports
            .get(name)?
            .as_u64()
            .and_then(|p| u16::try_from(p).ok())?;
        target_ports.insert(name.to_owned(), port);
        let Some(host_arr) = hosts_map.get(name).and_then(Value::as_array) else {
            continue;
        };
        if host_arr.is_empty() {
            continue;
        }
        let hosts: Vec<String> = host_arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        targets.push(ApplicationTargetRouteSpec {
            target: name.to_owned(),
            hosts,
            port,
        });
    }

    Some(ApplicationActivationSpec {
        project_ref,
        application_id,
        environment_id,
        release_id,
        activation_id,
        targets,
        target_ports,
        target_extra_dials: BTreeMap::new(),
    })
}

pub(super) fn scan_manual_certificates(state_dir: &Path) -> Vec<ManualCertificateSpec> {
    let certs_root = state_dir.join("manual-certs");
    let Ok(meta) = std::fs::symlink_metadata(&certs_root) else {
        return Vec::new();
    };
    if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let Ok(projects) = std::fs::read_dir(&certs_root) else {
        return Vec::new();
    };
    for p_ent in projects.flatten() {
        if p_ent
            .file_type()
            .map_or(true, |ft| !ft.is_dir() || ft.is_symlink())
        {
            continue;
        }
        let Some(project_ref) = p_ent.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Ok(files) = std::fs::read_dir(p_ent.path()) else {
            continue;
        };
        for f_ent in files.flatten() {
            if f_ent
                .file_type()
                .map_or(true, |ft| !ft.is_file() || ft.is_symlink())
            {
                continue;
            }
            let path = f_ent.path();
            if path.extension().and_then(|s| s.to_str()) != Some("crt") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let key_path = path.with_extension("key");
            let meta_path = path.with_extension("json");
            let Ok(cert_pem) = std::fs::read_to_string(&path) else {
                continue;
            };
            let Ok(key_pem) = std::fs::read_to_string(&key_path) else {
                continue;
            };
            let domains = std::fs::read(&meta_path)
                .ok()
                .and_then(|b| serde_json::from_slice::<StoredManualCertMeta>(&b).ok())
                .map(|m| m.domains)
                .unwrap_or_else(|| {
                    pingap_certificate::parse_leaf_chain_certificates(&cert_pem, &key_pem)
                        .map(|(info, _)| info.domains)
                        .unwrap_or_default()
                });
            if pingap_certificate::parse_leaf_chain_certificates(&cert_pem, &key_pem).is_err() {
                warn!(cert = %path.display(), "Skipping invalid manual TLS certificate");
                continue;
            }
            out.push(ManualCertificateSpec {
                id: stem.to_owned(),
                project_ref: project_ref.clone(),
                domains,
                cert_pem,
                key_pem,
            });
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

pub(super) fn parse_allowed_ips(obj: &serde_json::Map<String, Value>) -> Vec<String> {
    if let Some(arr) = obj.get("allowed_ips").and_then(Value::as_array) {
        let vals: Vec<String> = arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        if !vals.is_empty() {
            return vals;
        }
    }
    if let Some(nr) = obj.get("network_restrictions").and_then(Value::as_object) {
        for key in ["allowed_address_ranges", "dbAllowedCidrs"] {
            if let Some(arr) = nr.get(key).and_then(Value::as_array) {
                let vals: Vec<String> = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect();
                if !vals.is_empty() {
                    return vals;
                }
            }
        }
        if let Some(cfg) = nr.get("config").and_then(Value::as_object)
            && let Some(arr) = cfg.get("dbAllowedCidrs").and_then(Value::as_array)
        {
            return arr
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect();
        }
    }
    Vec::new()
}

pub(super) fn parse_read_replica_dials(
    obj: &serde_json::Map<String, Value>,
    postrust_port: u16,
) -> Vec<String> {
    let Some(arr) = obj.get("read_replicas").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut dials = Vec::new();
    for item in arr {
        let Some(m) = item.as_object() else {
            continue;
        };
        if m.get("status").and_then(Value::as_str) != Some("active") {
            continue;
        }
        let Some(ip) = m.get("ip").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if ip.is_empty() {
            continue;
        }
        let dial = if ip.contains(':') {
            ip.to_owned()
        } else {
            format!("{ip}:{postrust_port}")
        };
        if !dials.contains(&dial) {
            dials.push(dial);
        }
    }
    dials
}

pub(super) fn resolve_application_activations(
    applications_dir: &Path,
    state_dir: &Path,
) -> Vec<ApplicationActivationSpec> {
    let disk_specs = scan_application_activations(applications_dir);
    let mut staged = read_staged_applications(state_dir);
    if staged.is_empty() {
        return disk_specs;
    }

    let mut by_scope: BTreeMap<String, ApplicationActivationSpec> = disk_specs
        .into_iter()
        .map(|s| {
            (
                format!(
                    "{}/{}/{}",
                    s.project_ref, s.application_id, s.environment_id
                ),
                s,
            )
        })
        .collect();

    let mut pruned = false;
    let keys: Vec<String> = staged.keys().cloned().collect();
    for key in keys {
        let Some(entry) = staged.get(&key).cloned() else {
            continue;
        };
        match entry {
            StagedApplicationState::Routed { spec } => {
                if by_scope
                    .get(&key)
                    .is_some_and(|disk| disk.activation_id == spec.activation_id)
                {
                    staged.remove(&key);
                    pruned = true;
                } else {
                    by_scope.insert(key, spec);
                }
            }
            StagedApplicationState::Unrouted { activation_id } => match by_scope.get(&key) {
                None => {
                    staged.remove(&key);
                    pruned = true;
                }
                Some(disk) if disk.activation_id == activation_id => {
                    by_scope.remove(&key);
                }
                Some(_) => {
                    staged.remove(&key);
                    pruned = true;
                }
            },
        }
    }

    if pruned {
        let _ = write_staged_applications(state_dir, &staged);
    }

    by_scope.into_values().collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_http_application_targets_from_active_record() {
        let release_id = "a".repeat(64);
        let value = json!({
            "runtime": {
                "environmentId": "prod",
                "activationId": "11111111-1111-4111-8111-111111111111",
                "ports": { "api": 39123 },
                "release": {
                    "project_ref": "demo",
                    "application_id": "portal",
                    "release_id": release_id,
                    "targets": [
                        { "name": "api", "kind": "http" },
                        { "name": "jobs", "kind": "worker" }
                    ]
                }
            },
            "hosts": { "api": ["app.example.test"] }
        });
        let spec = parse_application_active_json(&value).expect("active record");
        assert_eq!(spec.targets.len(), 1);
        assert_eq!(spec.targets[0].target, "api");
        assert_eq!(spec.targets[0].port, 39123);
        assert_eq!(spec.targets[0].hosts, vec!["app.example.test".to_owned()]);
    }

    #[test]
    fn parses_grace_publishable_hash_and_tenant_level_shared_auth_from_config_and_disk() {
        let prev_sha = "b".repeat(64);
        let cfg = json!({
            "postrust_port": 3101,
            "gotrue_port": 4101,
            "previous_publishable_key_sha256": prev_sha,
            "previous_publishable_key_expires_at_ms": 1_900_000_000_000_u64,
            "auth_runtime_mode": "shared",
            "auth_authority_ref": "ownerproj12345678901"
        });
        let mut spec = parse_project_row_with_keys(
            "subtenant12345678901",
            Some(3101),
            None,
            Some("sb_publishable_active_key_1"),
            &cfg,
            "supacloud.local",
        )
        .expect("tenant spec");
        assert_eq!(spec.shared_auth_mode, Some(true));
        assert_eq!(
            spec.shared_auth_authority_ref.as_deref(),
            Some("ownerproj12345678901")
        );
        assert_eq!(
            spec.previous_publishable_key_sha256.as_deref(),
            Some(prev_sha.as_str())
        );
        assert_eq!(
            spec.previous_publishable_key_expires_at_ms,
            Some(1_900_000_000_000_u64)
        );

        // Disk marker & `.env` overlay also promote a local DB spec into tenant-level shared mode
        spec.shared_auth_mode = None;
        spec.shared_auth_authority_ref = None;
        let tmp = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            tmp.path().join("subtenant12345678901_gotrue.shared"),
            "ownerproj12345678901\n",
        )
        .unwrap();
        std::fs::write(
            tmp.path().join("subtenant12345678901.env"),
            "SUPACLOUD_LEGACY_API_KEYS_ENABLED=false\n",
        )
        .unwrap();
        let mut list = vec![spec];
        apply_tenant_disk_runtime_markers(tmp.path(), &mut list);
        assert_eq!(list[0].shared_auth_mode, Some(true));
        assert_eq!(
            list[0].shared_auth_authority_ref.as_deref(),
            Some("ownerproj12345678901")
        );
        assert_eq!(list[0].legacy_api_keys_enabled, Some(false));
    }
}
