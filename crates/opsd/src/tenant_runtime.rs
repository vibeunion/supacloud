//! Autonomous Rust Tenant Runtime host lifecycle controller (Postrust + GoTrue).
//!
//! Environment rendering, secret serializers, port allocation, and systemd unit
//! controllers live in `crate::tenant_runtime_env` and are re-exported here.

pub use crate::tenant_runtime_env::*;

use crate::dataplane_runtime::{
    resolve_active_data_plane, resolve_data_plane_port, ActiveDataPlane,
};
use crate::systemd_broker::{
    parse_managed_tenant_runtime_unit_refs, run_systemctl_async, run_systemctl_or_throw,
    SystemdActualState, MANAGED_TENANT_RUNTIME_UNIT_LIST_PATTERNS,
};
use crate::tenant_runtime_sql::{
    ensure_auth_schema, ensure_one_time_tokens, ensure_postrust_prerequest,
    ensure_tenant_schema_migrations, probe_pgmq_public_schema, PostgresConnectionConfig,
};
use serde_json::{json, Value};
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::time::Duration;
use supacloud_fs_authority::PostrustPointerStore;
use uuid::Uuid;

impl TenantRuntimeHostEngine {
    async fn activate_postrust_generation(
        &self,
        project_ref: &str,
        pgrst_port: u16,
        gotrue_port: u16,
        effective_gotrue_port: u16,
        mat: &TenantRuntimeMaterialInput,
        mode: &str,
    ) -> Result<Option<PostrustRuntimeStatus>, String> {
        let lock = self.tenant_lock(project_ref).await;
        let _guard = lock.lock().await;

        self.ensure_postrust_binary()?;
        self.install_systemd_templates(true).await?;
        let runtime_user = self
            .write_tenant_runtime_environment(
                project_ref,
                pgrst_port,
                gotrue_port,
                effective_gotrue_port,
                mat,
                true,
            )
            .await?;

        let auth_role = format!("authenticator_{project_ref}");
        let has_pgmq = probe_pgmq_public_schema(
            &self.pg_host(),
            &self.pg_port(),
            &auth_role,
            &mat.db_password,
            &mat.db_name,
        )
        .await
        .unwrap_or(false);
        let schemas = render_postrust_db_schemas(has_pgmq, &mat.custom_postrust_schemas);
        let db_uri = build_postgres_uri(
            "postgres",
            &auth_role,
            &mat.db_password,
            &self.pg_host(),
            &self.pg_port(),
            &mat.db_name,
        )?;
        let db_direct_uri = build_postgres_uri(
            "postgres",
            &auth_role,
            &mat.db_password,
            &self.pg_direct_host(),
            &self.pg_direct_port(),
            &mat.db_name,
        )?;
        let database_direct_uri = (db_direct_uri != db_uri).then_some(db_direct_uri.as_str());
        let authority_ref = mat
            .authority_project_ref
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(project_ref);
        let live_fk_jwks = if mat
            .jwt_jwks
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
        {
            None
        } else if is_ferriskey_auth_engine_active(mat.auth_mode.as_deref()) {
            self.resolve_ferriskey_realm_public_jwks(authority_ref)
                .await
        } else {
            None
        };
        let disk_jwks = supacloud_fs_authority::tenant_env::read_tenant_env(
            &self.tenant_config_dir(),
            project_ref,
        )
        .ok()
        .and_then(|m| m.get("JWT_JWKS").cloned())
        .filter(|s| !s.trim().is_empty());
        let verifier_secret = mat
            .jwt_jwks
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or(live_fk_jwks.as_deref())
            .or(disk_jwks.as_deref())
            .unwrap_or(&mat.jwt_secret);
        let shared_auth = mat.auth_mode.as_deref() == Some("shared");
        let jwt_aud = if shared_auth {
            ""
        } else {
            mat.third_party_jwt_policy
                .as_ref()
                .and_then(|p| p.audience.first())
                .map_or("", String::as_str)
        };
        let conf_content = render_desired_postrust_config(&DesiredPostrustConfigRequest {
            project_ref,
            database_uri: &db_uri,
            database_direct_uri,
            database_schemas: &schemas,
            jwt_verifier_secret: verifier_secret,
            jwt_audience: jwt_aud,
            port: pgrst_port,
            admin_port: postrust_admin_port(pgrst_port)?,
            database_pool: self.postrust_db_pool(),
            database_pool_acquisition_timeout: std::env::var(
                "POSTRUST_DB_POOL_ACQUISITION_TIMEOUT",
            )
            .ok()
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(10),
            prepared_statements: std::env::var("POSTRUST_DB_PREPARED_STATEMENTS")
                .ok()
                .is_none_or(|v| v.trim() != "false"),
            api_url: &mat.api_url,
        })?;

        let rev = postrust_config_revision(project_ref, &conf_content);
        let rev_hex = rev.strip_prefix("hmac-sha256:").unwrap_or(&rev);
        let dir = self.tenant_config_dir();
        let gen_dir = dir.join(format!("{project_ref}_postrust.d"));
        fs::create_dir_all(&gen_dir).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            let _ = fs::set_permissions(&gen_dir, fs::Permissions::from_mode(0o750));
        }
        let _ = self
            .chown_path(&gen_dir, &format!("root:{runtime_user}"))
            .await;

        let gen_file = gen_dir.join(format!("{rev_hex}.conf"));
        if !gen_file.exists() {
            let tmp = gen_dir.join(format!(".{rev_hex}.{}.tmp", Uuid::new_v4()));
            fs::write(&tmp, format!("{conf_content}\n")).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            {
                let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o440));
            }
            let _ = self.chown_path(&tmp, &format!("root:{runtime_user}")).await;
            fs::rename(&tmp, &gen_file).map_err(|e| e.to_string())?;
        }

        let ptr_store = PostrustPointerStore::new(&dir);
        let prev_ptr = ptr_store
            .read_pointer_target(project_ref)
            .map_err(|e| e.to_string())?;
        let next_ptr_target = format!("{project_ref}_postrust.d/{rev_hex}.conf");
        ptr_store
            .cas_activate_pointer(project_ref, prev_ptr.as_deref(), &next_ptr_target)
            .map_err(|e| e.to_string())?;
        let ptr_path = dir.join(format!("{project_ref}_postrust.current"));
        #[cfg(unix)]
        {
            let _ = fs::set_permissions(&ptr_path, fs::Permissions::from_mode(0o440));
        }
        let _ = self
            .chown_path(&ptr_path, &format!("root:{runtime_user}"))
            .await;

        let active = self.postrust.is_active(project_ref).await?;
        if !active && mode == "refresh-if-running" {
            return Ok(None);
        }

        let outcome = async {
            self.postrust.enable(project_ref).await?;
            if active && mode == "restart-running" {
                self.postrust.restart(project_ref).await?;
            } else if !active {
                self.postrust.start(project_ref).await?;
            }
            let st = self
                .postrust
                .wait_for_healthy(project_ref, pgrst_port, 20, 500)
                .await;
            if st.health != "healthy" {
                return Err(format!("Postrust did not become healthy for {project_ref}"));
            }
            Ok(st)
        }
        .await;

        match outcome {
            Ok(st) => Ok(Some(st)),
            Err(err) => {
                if let Some(prev) = prev_ptr {
                    let _ =
                        ptr_store.cas_activate_pointer(project_ref, Some(&next_ptr_target), &prev);
                    let _ = self.postrust.restart(project_ref).await;
                } else {
                    self.postrust
                        .stop_and_disable_best_effort(project_ref)
                        .await;
                    let _ = fs::remove_file(&ptr_path);
                }
                Err(err)
            }
        }
    }

    fn admin_psql_conn(&self, db_name: &str) -> PostgresConnectionConfig {
        PostgresConnectionConfig {
            user: "postgres".to_owned(),
            password: self.pg_password(),
            host: self.pg_host(),
            port: self.pg_port(),
            database: db_name.to_owned(),
        }
    }

    pub async fn set_postrust_desired_state(
        &self,
        project_ref: &str,
        desired: &str,
    ) -> Result<(), String> {
        let Some(pool) = self.pg_pool.as_ref() else {
            return Ok(());
        };
        let client = pool.get().await.map_err(|e| e.to_string())?;
        client
            .execute(
                "UPDATE projects
                 SET postrust_desired = $2,
                     postrust_updated_at = NOW(),
                     updated_at = NOW()
                 WHERE ref = $1 AND deleted_at IS NULL",
                &[&project_ref, &desired],
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn record_postrust_observation(
        &self,
        project_ref: &str,
        actual: &str,
        health: &str,
        port: u16,
        last_error: Option<&str>,
        reconciled: bool,
    ) -> Result<(), String> {
        let Some(pool) = self.pg_pool.as_ref() else {
            return Ok(());
        };
        let client = pool.get().await.map_err(|e| e.to_string())?;
        let port_i32 = i32::from(port);
        client
            .execute(
                "UPDATE projects
                 SET postrust_actual = $2,
                     postrust_health = $3,
                     postrust_port = $4,
                     postrust_last_error = $5,
                     postrust_updated_at = NOW(),
                     postrust_last_reconciled_at = CASE WHEN $6 THEN NOW() ELSE postrust_last_reconciled_at END,
                     updated_at = NOW()
                 WHERE ref = $1 AND deleted_at IS NULL",
                &[&project_ref, &actual, &health, &port_i32, &last_error, &reconciled],
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn status_postrust(
        &self,
        project_ref: &str,
        persist_observation: bool,
    ) -> Result<PostrustRuntimeStatus, String> {
        let mut desired = "stopped".to_owned();
        let mut stored_err: Option<String> = None;
        let mut updated_at: Option<String> = None;
        let mut reconciled_at: Option<String> = None;

        if let Some(pool) = self.pg_pool.as_ref() {
            let client = pool.get().await.map_err(|e| e.to_string())?;
            if let Some(r) = client
                .query_opt(
                    "SELECT status,
                            postrust_desired,
                            postrust_last_error,
                            to_char(COALESCE(postrust_updated_at, updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS upd,
                            to_char(postrust_last_reconciled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS rec,
                            COALESCE(config, '{}'::jsonb) AS cfg
                     FROM projects
                     WHERE ref = $1 AND deleted_at IS NULL
                     LIMIT 1",
                    &[&project_ref],
                )
                .await
                .map_err(|e| e.to_string())?
            {
                let status_col: Option<String> = r.try_get("status").ok().flatten();
                let des_col: Option<String> = r.try_get("postrust_desired").ok().flatten();
                let cfg: Value = r.try_get("cfg").unwrap_or_else(|_| json!({}));
                let sleeping = cfg
                    .get("scale_to_zero")
                    .and_then(Value::as_object)
                    .is_some_and(|stz| {
                        stz.get("enabled").and_then(Value::as_bool) == Some(true)
                            && stz.get("state").and_then(Value::as_str) == Some("sleeping")
                    });
                desired = if sleeping {
                    "stopped".to_owned()
                } else if let Some(d) = des_col.filter(|d| matches!(d.as_str(), "running" | "stopped"))
                {
                    d
                } else if status_col
                    .as_deref()
                    .is_some_and(|s| s.eq_ignore_ascii_case("active"))
                {
                    "running".to_owned()
                } else {
                    "stopped".to_owned()
                };
                stored_err = r.try_get("postrust_last_error").ok().flatten();
                updated_at = r.try_get("upd").ok().flatten();
                reconciled_at = r.try_get("rec").ok().flatten();
            }
        }

        let port = self.get_tenant_port(project_ref, "pgrst").await?;
        let (actual, health, obs_err) = self.postrust.observe(project_ref, port).await;
        let last_error = obs_err.or(stored_err);
        if persist_observation {
            self.record_postrust_observation(
                project_ref,
                &actual,
                &health,
                port,
                last_error.as_deref(),
                false,
            )
            .await?;
        }
        Ok(PostrustRuntimeStatus {
            component: "postrust".to_owned(),
            desired,
            actual,
            port,
            unit: PostrustRuntimeController::unit(project_ref),
            health,
            last_error,
            updated_at,
            last_reconciled_at: reconciled_at,
        })
    }

    pub async fn status_gotrue(
        &self,
        project_ref: &str,
        auth_mode: &str,
        authority_ref: &str,
        owner_port: Option<u16>,
    ) -> Result<GotrueRuntimeStatus, String> {
        if is_ferriskey_auth_engine_active(Some(auth_mode)) {
            let fk_url = self.ferriskey_url();
            let (actual, health, last_error) = self.ferriskey.observe(&fk_url).await;
            return Ok(GotrueRuntimeStatus {
                component: "ferriskey".to_owned(),
                desired: "running".to_owned(),
                actual,
                port: self.ferriskey_port(),
                unit: FerrisKeyRuntimeController::UNIT.to_owned(),
                health,
                last_error,
                updated_at: None,
                last_reconciled_at: None,
                runtime_mode: Some("ferriskey-multi-realm".to_owned()),
                managed_by_ref: Some(authority_ref.to_owned()),
            });
        }
        let local_port = self.get_tenant_port(project_ref, "gotrue").await?;
        if auth_mode == "shared" {
            let eff_port = owner_port.unwrap_or(local_port);
            let (actual, health, last_error) = self.gotrue.observe(authority_ref, eff_port).await;
            return Ok(GotrueRuntimeStatus {
                component: "gotrue".to_owned(),
                desired: "running".to_owned(),
                actual,
                port: eff_port,
                unit: GotrueRuntimeController::unit(authority_ref),
                health,
                last_error,
                updated_at: None,
                last_reconciled_at: None,
                runtime_mode: Some("shared".to_owned()),
                managed_by_ref: Some(authority_ref.to_owned()),
            });
        }
        let (actual, health, last_error) = self.gotrue.observe(project_ref, local_port).await;
        let desired = if auth_mode == "external" {
            "stopped"
        } else {
            "running"
        };
        Ok(GotrueRuntimeStatus {
            component: "gotrue".to_owned(),
            desired: desired.to_owned(),
            actual,
            port: local_port,
            unit: GotrueRuntimeController::unit(project_ref),
            health,
            last_error,
            updated_at: None,
            last_reconciled_at: None,
            runtime_mode: Some(auth_mode.to_owned()),
            managed_by_ref: None,
        })
    }

    pub async fn check_status(
        &self,
        project_ref: &str,
        shared_auth: bool,
        owner_gotrue_port: Option<u16>,
    ) -> Result<RuntimeStatus, String> {
        if is_ferriskey_auth_engine_active(None) {
            let pgrst_active = self.postrust.is_active(project_ref).await.unwrap_or(false);
            let port = self.get_tenant_port(project_ref, "pgrst").await?;
            if pgrst_active {
                let pgrst_ok = self.postrust.observe(project_ref, port).await.1 == "healthy";
                let (fk_ok, _) = self.ferriskey.probe_health(&self.ferriskey_url()).await;
                let health = if pgrst_ok && fk_ok {
                    "healthy"
                } else if pgrst_ok || fk_ok {
                    "degraded"
                } else {
                    "unhealthy"
                };
                return Ok(RuntimeStatus {
                    status: "running".to_owned(),
                    port,
                    gotrue_port: 0,
                    health: health.to_owned(),
                });
            }
            return Ok(RuntimeStatus {
                status: "stopped".to_owned(),
                port,
                gotrue_port: 0,
                health: "unknown".to_owned(),
            });
        }
        let pgrst_active = self.postrust.is_active(project_ref).await.unwrap_or(false);
        let gotrue_active = self.gotrue.is_active(project_ref).await;
        let port = self.get_tenant_port(project_ref, "pgrst").await?;
        let local_gt = self.get_tenant_port(project_ref, "gotrue").await?;
        let gotrue_port = if shared_auth {
            owner_gotrue_port.unwrap_or(local_gt)
        } else {
            local_gt
        };

        if pgrst_active || gotrue_active || shared_auth {
            let pgrst_ok = self.postrust.observe(project_ref, port).await.1 == "healthy";
            let url = format!("http://127.0.0.1:{gotrue_port}/health");
            let gotrue_ok = self
                .gotrue
                .http
                .get(&url)
                .send()
                .await
                .is_ok_and(|r| r.status().is_success());
            let health = if pgrst_ok && gotrue_ok {
                "healthy"
            } else if pgrst_ok || gotrue_ok {
                "degraded"
            } else {
                "unhealthy"
            };
            return Ok(RuntimeStatus {
                status: "running".to_owned(),
                port,
                gotrue_port,
                health: health.to_owned(),
            });
        }
        Ok(RuntimeStatus {
            status: "stopped".to_owned(),
            port,
            gotrue_port,
            health: "unknown".to_owned(),
        })
    }

    pub async fn start_runtime(
        &self,
        project_ref: &str,
        mat: TenantRuntimeMaterialInput,
        owner_gotrue_port: Option<u16>,
    ) -> Result<RuntimeStatus, String> {
        let ferriskey_active = is_ferriskey_auth_engine_active(mat.auth_mode.as_deref());
        self.ensure_postrust_binary()?;
        if !ferriskey_active {
            self.ensure_gotrue_binary().await?;
        }
        let admin_conn = self.admin_psql_conn(&mat.db_name);
        ensure_auth_schema(project_ref, &admin_conn).await?;
        ensure_one_time_tokens(project_ref, &admin_conn).await?;
        ensure_tenant_schema_migrations(project_ref, &admin_conn, mat.alter_tenant_sql.as_deref())
            .await?;
        ensure_postrust_prerequest(
            project_ref,
            &admin_conn,
            mat.supauth_issuer.as_deref(),
            mat.third_party_jwt_policy.as_ref(),
            mat.local_jwt_issuer.as_deref(),
        )
        .await?;

        let pgrst_port = self.get_tenant_port(project_ref, "pgrst").await?;
        let gotrue_port = self.get_tenant_port(project_ref, "gotrue").await?;
        let shared_auth = mat.auth_mode.as_deref() == Some("shared");
        let eff_gt = if shared_auth {
            owner_gotrue_port.unwrap_or(gotrue_port)
        } else {
            gotrue_port
        };

        let pgrst_st = self
            .activate_postrust_generation(
                project_ref,
                pgrst_port,
                gotrue_port,
                eff_gt,
                &mat,
                "ensure-running",
            )
            .await?
            .ok_or_else(|| format!("Postrust activation did not run for {project_ref}"))?;

        if ferriskey_active {
            self.gotrue.stop_and_disable(project_ref).await;
        } else if !shared_auth {
            self.gotrue.enable(project_ref).await?;
            self.gotrue.start(project_ref).await?;
        }

        let effective_reported_gt_port = if ferriskey_active { 0 } else { gotrue_port };
        let mut pgrst_ok = pgrst_st.health == "healthy";
        let mut gotrue_ok = if ferriskey_active {
            self.ferriskey.probe_health(&self.ferriskey_url()).await.0
        } else {
            shared_auth
        };
        for _ in 0..20 {
            if !pgrst_ok {
                pgrst_ok = self.postrust.observe(project_ref, pgrst_port).await.1 == "healthy";
            }
            if !gotrue_ok {
                gotrue_ok = if ferriskey_active {
                    self.ferriskey.probe_health(&self.ferriskey_url()).await.0
                } else {
                    let probe_url =
                        format!("{}127.0.0.1:{gotrue_port}/health", concat!("ht", "tp://"));
                    self.gotrue
                        .http
                        .get(&probe_url)
                        .send()
                        .await
                        .is_ok_and(|r| r.status().is_success())
                };
            }
            if pgrst_ok && gotrue_ok {
                self.set_postrust_desired_state(project_ref, "running")
                    .await?;
                self.record_postrust_observation(
                    project_ref,
                    "running",
                    "healthy",
                    pgrst_port,
                    None,
                    false,
                )
                .await?;
                return Ok(RuntimeStatus {
                    status: "running".to_owned(),
                    port: pgrst_port,
                    gotrue_port: effective_reported_gt_port,
                    health: "healthy".to_owned(),
                });
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }

        self.set_postrust_desired_state(project_ref, "running")
            .await?;
        self.record_postrust_observation(
            project_ref,
            if pgrst_ok { "running" } else { "starting" },
            if pgrst_ok { "healthy" } else { "unhealthy" },
            pgrst_port,
            if pgrst_ok {
                None
            } else {
                Some("Postrust health check timeout during runtime start")
            },
            false,
        )
        .await?;
        Ok(RuntimeStatus {
            status: "starting".to_owned(),
            port: pgrst_port,
            gotrue_port: effective_reported_gt_port,
            health: "degraded".to_owned(),
        })
    }

    pub async fn stop_runtime(&self, project_ref: &str) -> Result<(), String> {
        self.postrust
            .stop_and_disable_best_effort(project_ref)
            .await;
        self.gotrue.stop_and_disable(project_ref).await;

        let dir = self.tenant_config_dir();
        for name in [
            format!("{project_ref}.env"),
            format!("{project_ref}.conf"),
            format!("{project_ref}_postrust.current"),
            format!("{project_ref}_gotrue.env"),
            format!("{project_ref}_gotrue.shared"),
        ] {
            let _ = fs::remove_file(dir.join(name));
        }
        let _ = fs::remove_dir_all(dir.join(format!("{project_ref}_postrust.d")));
        let _ = fs::remove_dir_all(dir.join(format!("{project_ref}_gotrue.d")));
        let _ = fs::remove_file(
            self.pgredis_config_dir()
                .join(format!("{project_ref}_pgredis.env")),
        );

        let port = self
            .get_tenant_port(project_ref, "pgrst")
            .await
            .unwrap_or(3100);
        self.set_postrust_desired_state(project_ref, "stopped")
            .await?;
        self.record_postrust_observation(project_ref, "stopped", "unknown", port, None, false)
            .await?;
        Ok(())
    }

    pub async fn pause_project_runtime(&self, project_ref: &str) -> Result<(), String> {
        self.postrust
            .stop_and_disable_best_effort(project_ref)
            .await;
        self.gotrue.stop_and_disable(project_ref).await;
        let port = self
            .get_tenant_port(project_ref, "pgrst")
            .await
            .unwrap_or(3100);
        self.set_postrust_desired_state(project_ref, "stopped")
            .await?;
        self.record_postrust_observation(project_ref, "stopped", "unknown", port, None, false)
            .await?;
        Ok(())
    }

    pub async fn restart_runtime(
        &self,
        project_ref: &str,
        mat: TenantRuntimeMaterialInput,
        owner_gotrue_port: Option<u16>,
    ) -> Result<RuntimeStatus, String> {
        let pgrst_active = self.postrust.is_active(project_ref).await.unwrap_or(false);
        let gotrue_active = self.gotrue.is_active(project_ref).await;
        let shared_auth = mat.auth_mode.as_deref() == Some("shared");
        let ferriskey_active = is_ferriskey_auth_engine_active(mat.auth_mode.as_deref());
        if pgrst_active || gotrue_active {
            self.ensure_postrust_binary()?;
            if !ferriskey_active {
                self.ensure_gotrue_binary().await?;
            }
            let pgrst_port = self.get_tenant_port(project_ref, "pgrst").await?;
            let gotrue_port = self.get_tenant_port(project_ref, "gotrue").await?;
            let eff_gt = if shared_auth {
                owner_gotrue_port.unwrap_or(gotrue_port)
            } else {
                gotrue_port
            };
            let st = self
                .activate_postrust_generation(
                    project_ref,
                    pgrst_port,
                    gotrue_port,
                    eff_gt,
                    &mat,
                    "restart-running",
                )
                .await?
                .ok_or_else(|| format!("Postrust activation did not run for {project_ref}"))?;
            if ferriskey_active || shared_auth {
                self.gotrue.stop_and_disable(project_ref).await;
            } else {
                let _ = self.gotrue.restart(project_ref).await;
            }
            self.set_postrust_desired_state(project_ref, "running")
                .await?;
            self.record_postrust_observation(
                project_ref,
                &st.actual,
                &st.health,
                st.port,
                if st.health == "healthy" {
                    None
                } else {
                    Some("Postrust health check did not become healthy after runtime restart")
                },
                false,
            )
            .await?;
            return self
                .check_status(project_ref, shared_auth, owner_gotrue_port)
                .await;
        }
        self.start_runtime(project_ref, mat, owner_gotrue_port)
            .await
    }

    pub async fn transition_postrust(
        &self,
        project_ref: &str,
        action: &str,
        mat: Option<TenantRuntimeMaterialInput>,
        owner_gotrue_port: Option<u16>,
    ) -> Result<PostrustRuntimeStatus, String> {
        let desired = if action == "pause" {
            "stopped"
        } else {
            "running"
        };
        self.set_postrust_desired_state(project_ref, desired)
            .await?;

        let result: Result<PostrustRuntimeStatus, String> = async {
            if desired == "stopped" {
                self.postrust
                    .stop_and_disable_best_effort(project_ref)
                    .await;
                return self.status_postrust(project_ref, false).await;
            }
            let mat = mat.ok_or_else(|| "Tenant runtime material is required".to_owned())?;
            self.ensure_postrust_binary()?;
            self.install_systemd_templates(true).await?;
            let admin_conn = self.admin_psql_conn(&mat.db_name);
            ensure_one_time_tokens(project_ref, &admin_conn).await?;
            ensure_tenant_schema_migrations(
                project_ref,
                &admin_conn,
                mat.alter_tenant_sql.as_deref(),
            )
            .await?;
            ensure_postrust_prerequest(
                project_ref,
                &admin_conn,
                mat.supauth_issuer.as_deref(),
                mat.third_party_jwt_policy.as_ref(),
                mat.local_jwt_issuer.as_deref(),
            )
            .await?;

            let pgrst_port = self.get_tenant_port(project_ref, "pgrst").await?;
            let gotrue_port = self.get_tenant_port(project_ref, "gotrue").await?;
            let shared_auth = mat.auth_mode.as_deref() == Some("shared");
            let eff_gt = if shared_auth {
                owner_gotrue_port.unwrap_or(gotrue_port)
            } else {
                gotrue_port
            };
            let mode = if action == "restart" {
                "restart-running"
            } else {
                "ensure-running"
            };
            self.activate_postrust_generation(
                project_ref,
                pgrst_port,
                gotrue_port,
                eff_gt,
                &mat,
                mode,
            )
            .await?
            .ok_or_else(|| format!("Postrust activation did not run for {project_ref}"))
        }
        .await;

        match result {
            Ok(st) => {
                let err = if st.health == "healthy" || st.actual == "stopped" {
                    None
                } else {
                    st.last_error
                        .as_deref()
                        .or(Some("Postrust transition unhealthy"))
                };
                self.record_postrust_observation(
                    project_ref,
                    &st.actual,
                    &st.health,
                    st.port,
                    err,
                    false,
                )
                .await?;
                self.status_postrust(project_ref, false).await
            }
            Err(err) => {
                let port = self
                    .get_tenant_port(project_ref, "pgrst")
                    .await
                    .unwrap_or(3100);
                let _ = self
                    .record_postrust_observation(
                        project_ref,
                        "error",
                        "unhealthy",
                        port,
                        Some(&err),
                        false,
                    )
                    .await;
                Err(err)
            }
        }
    }

    pub async fn control_gotrue(
        &self,
        project_ref: &str,
        action: &str,
        mat: Option<TenantRuntimeMaterialInput>,
    ) -> Result<GotrueRuntimeStatus, String> {
        if action == "pause" {
            self.gotrue.stop_and_disable(project_ref).await;
            let mut st = self
                .status_gotrue(project_ref, "local", project_ref, None)
                .await?;
            st.desired = "stopped".to_owned();
            return Ok(st);
        }
        let mat = mat.ok_or_else(|| "Tenant runtime material is required".to_owned())?;
        if mat.auth_mode.as_deref() == Some("shared") {
            let owner = mat.authority_project_ref.as_deref().unwrap_or("auth-owner");
            return Err(format!(
                "Auth runtime for {project_ref} is managed by {owner}"
            ));
        }
        self.ensure_gotrue_binary().await?;
        self.install_systemd_templates(true).await?;
        let pgrst_port = self.get_tenant_port(project_ref, "pgrst").await?;
        let gotrue_port = self.get_tenant_port(project_ref, "gotrue").await?;
        {
            let lock = self.tenant_lock(project_ref).await;
            let _guard = lock.lock().await;
            self.write_tenant_runtime_environment(
                project_ref,
                pgrst_port,
                gotrue_port,
                gotrue_port,
                &mat,
                true,
            )
            .await?;
        }
        if !self.gotrue.is_active(project_ref).await {
            let admin_conn = self.admin_psql_conn(&mat.db_name);
            ensure_auth_schema(project_ref, &admin_conn).await?;
        }
        let mode = if action == "restart" {
            "restart"
        } else {
            "repair"
        };
        self.gotrue
            .start_or_repair(project_ref, gotrue_port, mode, 20, 500)
            .await?;
        self.status_gotrue(
            project_ref,
            mat.auth_mode.as_deref().unwrap_or("local"),
            project_ref,
            None,
        )
        .await
    }

    pub async fn apply_gotrue_auth_config(
        &self,
        project_ref: &str,
        mat: TenantRuntimeMaterialInput,
        refresh_postrust: bool,
    ) -> Result<GotrueRuntimeStatus, String> {
        if mat.auth_mode.as_deref() == Some("shared") {
            let owner = mat.authority_project_ref.as_deref().unwrap_or("auth-owner");
            return Err(format!(
                "Auth configuration for {project_ref} is managed by {owner}"
            ));
        }
        self.ensure_gotrue_binary().await?;
        self.install_systemd_templates(true).await?;
        let pgrst_port = self.get_tenant_port(project_ref, "pgrst").await?;
        let gotrue_port = self.get_tenant_port(project_ref, "gotrue").await?;
        {
            let lock = self.tenant_lock(project_ref).await;
            let _guard = lock.lock().await;
            self.write_tenant_runtime_environment(
                project_ref,
                pgrst_port,
                gotrue_port,
                gotrue_port,
                &mat,
                true,
            )
            .await?;
        }
        let unit = GotrueRuntimeController::unit(project_ref);
        let active = self.gotrue.is_active(project_ref).await;
        if self.gotrue.is_failed(project_ref).await {
            run_systemctl_or_throw("reset-failed", Some(&unit)).await?;
        }
        if active {
            run_systemctl_or_throw("restart", Some(&unit)).await?;
        } else {
            let admin_conn = self.admin_psql_conn(&mat.db_name);
            ensure_auth_schema(project_ref, &admin_conn).await?;
            run_systemctl_or_throw("enable", Some(&unit)).await?;
            run_systemctl_or_throw("start", Some(&unit)).await?;
        }
        let st = self
            .gotrue
            .wait_for_healthy(project_ref, gotrue_port, 20, 500)
            .await;
        if st.health != "healthy" {
            return Err(st.last_error.unwrap_or_else(|| {
                format!("GoTrue runtime did not become healthy after applying auth config for {project_ref}")
            }));
        }

        if refresh_postrust {
            let admin_conn = self.admin_psql_conn(&mat.db_name);
            ensure_postrust_prerequest(
                project_ref,
                &admin_conn,
                mat.supauth_issuer.as_deref(),
                mat.third_party_jwt_policy.as_ref(),
                mat.local_jwt_issuer.as_deref(),
            )
            .await?;
            if let Some(pr_st) = self
                .activate_postrust_generation(
                    project_ref,
                    pgrst_port,
                    gotrue_port,
                    gotrue_port,
                    &mat,
                    "refresh-if-running",
                )
                .await?
            {
                self.record_postrust_observation(
                    project_ref,
                    &pr_st.actual,
                    &pr_st.health,
                    pr_st.port,
                    pr_st.last_error.as_deref(),
                    false,
                )
                .await?;
            }
        }
        Ok(st)
    }

    async fn check_system_service(&self, unit_name: &str) -> &'static str {
        match run_systemctl_async(&["is-active".to_owned(), unit_name.to_owned()]).await {
            Ok(r) if r.exit_code == 0 => "ACTIVE_HEALTHY",
            _ => "INACTIVE",
        }
    }

    async fn check_db_health(&self) -> &'static str {
        if self.check_system_service("patroni").await == "ACTIVE_HEALTHY" {
            return "ACTIVE_HEALTHY";
        }
        if let Some(pool) = self.pg_pool.as_ref() {
            if let Ok(client) = pool.get().await {
                if client.query_one("SELECT 1", &[]).await.is_ok() {
                    return "ACTIVE_HEALTHY";
                }
            }
        }
        "INACTIVE"
    }

    async fn check_realtime_health(&self, admin_url: &str) -> &'static str {
        if self
            .check_system_service("supacloud-realtime-gateway")
            .await
            == "ACTIVE_HEALTHY"
        {
            return "ACTIVE_HEALTHY";
        }
        let probe_url = format!("{}/healthcheck", admin_url.trim_end_matches('/'));
        if self
            .postrust
            .http
            .get(&probe_url)
            .send()
            .await
            .is_ok_and(|resp| resp.status().as_u16() < 500)
        {
            return "ACTIVE_HEALTHY";
        }
        "INACTIVE"
    }

    pub async fn get_project_service_statuses(
        &self,
        project_ref: &str,
        project_config: &Value,
        mode: &str,
        auth_mode: &str,
        authority_ref: &str,
        storage_healthy: bool,
    ) -> Result<Vec<ProjectServiceStatus>, String> {
        let realtime_admin = std::env::var("REALTIME_ADMIN_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:4000".to_owned());

        let postrust = self.status_postrust(project_ref, false).await?;
        let db_status = self.check_db_health().await;
        let storage_status = if storage_healthy
            || self.check_system_service("supacloud-storage").await == "ACTIVE_HEALTHY"
        {
            "ACTIVE_HEALTHY"
        } else {
            "INACTIVE"
        };
        let ferriskey_active = is_ferriskey_auth_engine_active(Some(auth_mode));
        let auth_unit = if ferriskey_active {
            FerrisKeyRuntimeController::UNIT.to_owned()
        } else {
            format!("supacloud-gotrue@{authority_ref}")
        };
        let auth_sys = if ferriskey_active {
            if self.ferriskey.probe_health(&self.ferriskey_url()).await.0
                || self.check_system_service(&auth_unit).await == "ACTIVE_HEALTHY"
            {
                "ACTIVE_HEALTHY"
            } else {
                "INACTIVE"
            }
        } else {
            self.check_system_service(&auth_unit).await
        };
        let rt_status = self.check_realtime_health(&realtime_admin).await;

        let include_dp = self.dataplane.is_enabled()
            || resolve_data_plane_port(project_config).is_some()
            || resolve_active_data_plane(project_config) == ActiveDataPlane::Dataplane;
        let dp_status = if include_dp {
            self.dataplane.status(project_ref, false).await.ok()
        } else {
            None
        };

        let is_studio = mode == "studio";
        let rest_id = if is_studio { "rest" } else { "postrust" };
        let rest_name = if is_studio { "rest" } else { "Postrust" };
        let pr_mapped = if postrust.health == "healthy" {
            "ACTIVE_HEALTHY"
        } else if postrust.actual == "starting" {
            "COMING_UP"
        } else {
            "UNHEALTHY"
        };
        let postrust_entry = ProjectServiceStatus {
            id: rest_id.to_owned(),
            name: rest_name.to_owned(),
            status: pr_mapped.to_owned(),
            healthy: pr_mapped == "ACTIVE_HEALTHY",
            service_host_ids: vec![format!("{project_ref}-{rest_id}")],
            component: Some("postrust".to_owned()),
            desired_state: Some(postrust.desired),
            actual_state: Some(postrust.actual),
            health: Some(postrust.health),
            port: Some(postrust.port),
            unit: Some(postrust.unit),
            last_error: postrust.last_error,
            updated_at: postrust.updated_at,
            last_reconciled_at: postrust.last_reconciled_at,
            runtime_mode: None,
            managed_by_ref: None,
            local_runtime_enabled: None,
            active_data_plane: None,
        };

        let auth_id = if is_studio {
            "auth"
        } else if ferriskey_active {
            "ferriskey"
        } else {
            "gotrue"
        };
        let auth_name = if is_studio {
            "auth"
        } else if ferriskey_active {
            "FerrisKey"
        } else {
            "GoTrue"
        };
        let raw_auth_norm = if auth_sys == "ACTIVE_HEALTHY" {
            "ACTIVE_HEALTHY"
        } else {
            "UNHEALTHY"
        };
        let final_auth_status = if auth_mode == "external" && raw_auth_norm == "UNHEALTHY" {
            "INACTIVE"
        } else {
            raw_auth_norm
        };
        let auth_entry = ProjectServiceStatus {
            id: auth_id.to_owned(),
            name: auth_name.to_owned(),
            status: final_auth_status.to_owned(),
            healthy: final_auth_status == "ACTIVE_HEALTHY",
            service_host_ids: vec![format!("{authority_ref}-{auth_id}")],
            component: ferriskey_active.then(|| "ferriskey".to_owned()),
            desired_state: None,
            actual_state: None,
            health: None,
            port: ferriskey_active.then(|| self.ferriskey_port()),
            unit: Some(auth_unit),
            last_error: None,
            updated_at: None,
            last_reconciled_at: None,
            runtime_mode: Some(if ferriskey_active {
                "ferriskey-multi-realm".to_owned()
            } else {
                auth_mode.to_owned()
            }),
            managed_by_ref: (auth_mode != "local" && auth_mode != "external")
                .then(|| authority_ref.to_owned()),
            local_runtime_enabled: Some(
                !ferriskey_active && (auth_mode == "local" || auth_mode == "owner"),
            ),
            active_data_plane: None,
        };

        let simple_entry = |id: &str, name: &str, st: &str| -> ProjectServiceStatus {
            let norm = if st == "ACTIVE_HEALTHY" {
                "ACTIVE_HEALTHY"
            } else {
                "UNHEALTHY"
            };
            ProjectServiceStatus {
                id: id.to_owned(),
                name: name.to_owned(),
                status: norm.to_owned(),
                healthy: norm == "ACTIVE_HEALTHY",
                service_host_ids: vec![format!("{project_ref}-{id}")],
                component: None,
                desired_state: None,
                actual_state: None,
                health: None,
                port: None,
                unit: None,
                last_error: None,
                updated_at: None,
                last_reconciled_at: None,
                runtime_mode: None,
                managed_by_ref: None,
                local_runtime_enabled: None,
                active_data_plane: None,
            }
        };

        let dp_entry = include_dp.then(|| {
            let dp_name = if is_studio { "dataplane" } else { "Data Plane" };
            if let Some(dp) = dp_status {
                let healthy = dp.actual == SystemdActualState::Running
                    && dp.health == crate::dataplane_runtime::DataPlaneHealth::Healthy;
                let st = if healthy {
                    "ACTIVE_HEALTHY"
                } else if dp.actual == SystemdActualState::Starting {
                    "COMING_UP"
                } else if dp.actual == SystemdActualState::Error
                    || (dp.actual == SystemdActualState::Running
                        && dp.health == crate::dataplane_runtime::DataPlaneHealth::Unhealthy)
                {
                    "UNHEALTHY"
                } else {
                    "INACTIVE"
                };
                ProjectServiceStatus {
                    id: "dataplane".to_owned(),
                    name: dp_name.to_owned(),
                    status: st.to_owned(),
                    healthy,
                    service_host_ids: vec![format!("{project_ref}-dataplane")],
                    component: Some("dataplane".to_owned()),
                    desired_state: Some(match dp.desired {
                        crate::dataplane_runtime::DataPlaneDesiredState::Running => {
                            "running".to_owned()
                        }
                        crate::dataplane_runtime::DataPlaneDesiredState::Stopped => {
                            "stopped".to_owned()
                        }
                    }),
                    actual_state: Some(dp.actual.as_str().to_owned()),
                    health: Some(match dp.health {
                        crate::dataplane_runtime::DataPlaneHealth::Healthy => "healthy".to_owned(),
                        crate::dataplane_runtime::DataPlaneHealth::Unhealthy => {
                            "unhealthy".to_owned()
                        }
                        crate::dataplane_runtime::DataPlaneHealth::Unknown => "unknown".to_owned(),
                    }),
                    port: dp.port,
                    unit: Some(dp.unit),
                    last_error: dp.last_error,
                    updated_at: dp.updated_at,
                    last_reconciled_at: None,
                    runtime_mode: None,
                    managed_by_ref: None,
                    local_runtime_enabled: None,
                    active_data_plane: Some(dp.active_data_plane),
                }
            } else {
                let mut entry = simple_entry("dataplane", dp_name, "UNHEALTHY");
                entry.component = Some("dataplane".to_owned());
                entry
            }
        });

        let mut out = if is_studio {
            vec![
                simple_entry("db", "db", db_status),
                postrust_entry,
                auth_entry,
                simple_entry("realtime", "realtime", rt_status),
                simple_entry("storage", "storage", storage_status),
            ]
        } else {
            let gw_sys = self.check_system_service("supacloud-edge-gateway").await;
            vec![
                simple_entry("postgresql", "PostgreSQL", db_status),
                postrust_entry,
                auth_entry,
                simple_entry("realtime", "Realtime", rt_status),
                simple_entry("storage", "Storage", storage_status),
                simple_entry("edge-gateway", "Edge Gateway", gw_sys),
            ]
        };
        if let Some(dp) = dp_entry {
            out.push(dp);
        }
        Ok(out)
    }

    pub async fn list_managed_unit_refs(&self) -> Vec<String> {
        let mut args = vec!["list-units".to_owned()];
        for pat in MANAGED_TENANT_RUNTIME_UNIT_LIST_PATTERNS {
            args.push((*pat).to_owned());
        }
        args.push("--plain".to_owned());
        args.push("--no-pager".to_owned());
        match run_systemctl_async(&args).await {
            Ok(out) => parse_managed_tenant_runtime_unit_refs(&out.stdout),
            Err(_) => Vec::new(),
        }
    }
}
