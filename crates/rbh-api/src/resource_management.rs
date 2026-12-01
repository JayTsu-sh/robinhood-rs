//! Console-managed Lustre client registrations and mount lifecycle.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use axum::{
    Extension, Json, Router,
    extract::{Path as ApiPath, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{get, post},
};
use rbh_entry_store::{
    BackendCapabilities, BackendKind, FileSystemConfig, FileSystemId, error::StoreError, store::EntryStore,
};
use rbh_lustre_resources::ResourceObservations;
use serde::{Deserialize, Serialize};
use sqlx::types::Json as Stored;
use tokio::{
    process::Command,
    sync::{Mutex, MutexGuard},
};

use crate::{
    AppState, PolicyWriters,
    handlers::{ApiError, StartScanRequest, start_scan},
    state::{ScanRecord, ScanState},
};

/// Marks requests received through the dedicated console gateway socket.
#[derive(Clone, Copy)]
pub struct ConsoleGateway;

#[derive(Clone)]
pub struct ResourceAdministration {
    app: AppState,
    observations: ResourceObservations,
    observer: Arc<str>,
    managed_root: Option<PathBuf>,
    deployment_ids: Arc<BTreeSet<FileSystemId>>,
    changes: Arc<Mutex<()>>,
}

#[derive(Debug, thiserror::Error)]
pub enum ResourceAdministrationError {
    #[error("cannot inspect RBH_LUSTRE_MANAGED_ROOT at {path:?}")]
    ManagedRootIo {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("RBH_LUSTRE_MANAGED_ROOT must be a canonical, private writable directory")]
    InvalidManagedRoot,
    #[error("could not load console Lustre registrations")]
    ReadRegistrations(#[from] sqlx::Error),
    #[error("invalid Lustre cluster name for deployment filesystem {id}")]
    InvalidDeploymentCluster { id: FileSystemId },
    #[error("could not restore registration for filesystem {id}")]
    RestoreRegistration {
        id: FileSystemId,
        #[source]
        source: StoreError,
    },
}

fn validate_managed_root(root: &Path) -> Result<(), ResourceAdministrationError> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let (canonical, metadata) = root
        .canonicalize()
        .and_then(|path| path.metadata().map(|metadata| (path, metadata)))
        .map_err(|source| ResourceAdministrationError::ManagedRootIo {
            path: root.to_path_buf(),
            source,
        })?;
    if canonical != root
        || root == Path::new("/")
        || !metadata.is_dir()
        || metadata.permissions().mode() & 0o022 != 0
        || metadata.uid() != nix::unistd::geteuid().as_raw()
    {
        return Err(ResourceAdministrationError::InvalidManagedRoot);
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Owner {
    Deployment,
    External,
    Daemon,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registration {
    id: FileSystemId,
    name: String,
    owner: Owner,
    path: PathBuf,
    source: String,
    options: Vec<String>,
    auto_mount: bool,
    desired_mounted: bool,
    #[serde(default)]
    unmount_pending: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    remove_pending: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    removal_mount: Option<MountInstance>,
    removed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_mount_error: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct MountInstance {
    boot_id: String,
    namespace: u64,
    mount_id: u64,
}

impl Registration {
    fn configuration(&self) -> FileSystemConfig {
        FileSystemConfig {
            id: self.id.clone(),
            mount_path: self.path.clone(),
            backend: BackendKind::Lustre,
            capabilities: BackendCapabilities {
                changelog: false,
                namespace: true,
                purge: false,
                hsm: true,
                stripe: true,
                ost: true,
            },
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ManagementView {
    can_create_mount: bool,
    resources: Vec<RegistrationView>,
    available_mounts: Vec<DetectedMount>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RemovalCheck {
    reasons: Vec<String>,
    has_associated_policies: bool,
}

#[derive(Serialize)]
struct Cluster {
    id: String,
    name: String,
}

#[derive(Serialize)]
struct RegistrationView {
    #[serde(flatten)]
    registration: Registration,
    #[serde(skip_serializing_if = "Option::is_none")]
    mounted: Option<bool>,
    cluster: Option<Cluster>,
}

#[derive(Clone, Serialize)]
struct DetectedMount {
    path: PathBuf,
    source: String,
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum NewMount {
    Existing {
        path: PathBuf,
    },
    Managed {
        filesystem: String,
        mgs_nids: String,
        #[serde(default)]
        options: Vec<String>,
        #[serde(default)]
        auto_mount: bool,
        #[serde(default)]
        mount_now: bool,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RegisterRequest {
    #[serde(alias = "name")]
    cluster_name: String,
    mount: NewMount,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Change {
    Rename { name: String },
    SetAutoMount { enabled: bool },
    Mount,
    Unmount,
    UnmountAndRemove,
    Remove,
}

impl ResourceAdministration {
    pub fn new(
        app: AppState, observations: ResourceObservations, observer: String, managed_root: Option<PathBuf>,
    ) -> Result<Self, ResourceAdministrationError> {
        if let Some(root) = &managed_root {
            validate_managed_root(root)?;
        }
        let deployment_ids = Arc::new(observations.registered_ids().into_iter().collect());
        Ok(Self {
            app,
            observations,
            observer: observer.into(),
            managed_root,
            deployment_ids,
            changes: Arc::default(),
        })
    }

    #[tracing::instrument(skip(self))]
    pub async fn restore(&self) -> Result<(), ResourceAdministrationError> {
        let resources = self.records().await?;
        for mut registration in resources.into_iter().filter(|r| r.owner != Owner::Deployment) {
            if self.observations.contains(&registration.id) {
                tracing::warn!(filesystem = %registration.id, "deployment registration takes precedence");
                continue;
            }
            if registration.removed {
                // The catalog survives retirement. Retain the console guard for scan admission.
                self.app
                    .policy_store
                    .set_console_mount_source(&registration.id, registration.source);
                self.app.policy_store.set_filesystem_configured(&registration.id, false);
                continue;
            }
            let config = registration.configuration();
            self.app
                .entry_store
                .register_filesystem(&config)
                .await
                .map_err(|source| ResourceAdministrationError::RestoreRegistration {
                    id: registration.id.clone(),
                    source,
                })?;
            self.enable_runtime(&registration, config);
            if registration.remove_pending {
                if let Err(error) = self.remove_registration(&mut registration).await {
                    tracing::warn!(filesystem = %registration.id, ?error, "could not finish pending Lustre removal");
                }
                continue;
            }
            if registration.owner == Owner::Daemon && registration.unmount_pending {
                if let Err(error) = self.finish_unmount(&mut registration).await {
                    tracing::warn!(filesystem = %registration.id, ?error, "could not finish pending Lustre unmount");
                }
                continue;
            }
            if registration.owner == Owner::Daemon
                && registration.auto_mount
                && registration.desired_mounted
                && let Err(error) = self.mount_and_record(&mut registration).await
            {
                tracing::warn!(filesystem = %registration.id, ?error, "could not restore Lustre mount");
            }
            if let Ok(mounts) = read_mounts()
                && mounted(&registration, &mounts)
            {
                self.start_baseline(&registration).await;
            }
        }
        Ok(())
    }

    /// Deployment membership is reconciled at startup. Keep console membership separate
    /// so deployment precedence does not overwrite a shadowed console registration.
    #[tracing::instrument(skip(self, names))]
    pub async fn configure_deployment_clusters(
        &self, names: &BTreeMap<FileSystemId, String>,
    ) -> Result<(), ResourceAdministrationError> {
        let pool = self.app.entry_store.pool();
        let mut tx = pool.begin().await?;
        sqlx::query("DELETE FROM console_lustre_cluster_members WHERE observer_id = ? AND deployment = TRUE")
            .bind(self.observer.as_bytes())
            .execute(&mut *tx)
            .await?;
        for (id, name) in names {
            if !self.deployment_ids.contains(id) {
                continue;
            }
            let name = valid_name(name, "请输入有效的集群名称")
                .map_err(|_| ResourceAdministrationError::InvalidDeploymentCluster { id: id.clone() })?;
            self.assign_cluster(id, name, true, &mut tx).await?;
        }
        sqlx::query(
            "DELETE c FROM console_lustre_clusters c
             LEFT JOIN console_lustre_cluster_members m USING (observer_id, cluster_id)
             WHERE c.observer_id = ? AND m.cluster_id IS NULL",
        )
        .bind(self.observer.as_bytes())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    async fn assign_cluster(
        &self, filesystem: &FileSystemId, name: String, deployment: bool, tx: &mut sqlx::MySqlTransaction<'_>,
    ) -> Result<Cluster, sqlx::Error> {
        let observer = self.observer.as_bytes();
        sqlx::query(
            "INSERT INTO console_lustre_clusters (observer_id, cluster_id, name) VALUES (?, ?, ?)
             ON DUPLICATE KEY UPDATE name = name",
        )
        .bind(observer)
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(&name)
        .execute(&mut **tx)
        .await?;
        let id: String = sqlx::query_scalar(
            "SELECT CAST(cluster_id AS CHAR) FROM console_lustre_clusters WHERE observer_id = ? AND name = ? FOR UPDATE",
        )
        .bind(observer)
        .bind(&name)
        .fetch_one(&mut **tx)
        .await?;
        sqlx::query(
            "INSERT INTO console_lustre_cluster_members (observer_id, filesystem_id, deployment, cluster_id)
             VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE cluster_id = VALUES(cluster_id)",
        )
        .bind(observer)
        .bind(filesystem.as_str())
        .bind(deployment)
        .bind(&id)
        .execute(&mut **tx)
        .await?;
        Ok(Cluster { id, name })
    }

    async fn cluster_memberships(&self) -> Result<BTreeMap<(String, bool), Cluster>, sqlx::Error> {
        let rows: Vec<(String, bool, String, String)> = sqlx::query_as(
            "SELECT CAST(m.filesystem_id AS CHAR), m.deployment, CAST(c.cluster_id AS CHAR), CAST(c.name AS CHAR)
             FROM console_lustre_cluster_members m JOIN console_lustre_clusters c USING (observer_id, cluster_id)
             WHERE m.observer_id = ?",
        )
        .bind(self.observer.as_bytes())
        .fetch_all(self.app.entry_store.pool())
        .await?;
        Ok(rows
            .into_iter()
            .map(|(filesystem, deployment, id, name)| ((filesystem, deployment), Cluster { id, name }))
            .collect())
    }

    async fn mount_and_record(&self, resource: &mut Registration) -> Result<(), ApiError> {
        let result = self.mount(resource).await;
        resource.last_mount_error = result.as_ref().err().map(|error| match error {
            ApiError::BadRequest(message) | ApiError::ServiceUnavailable(message) => message.clone(),
            _ => "无法挂载文件系统".into(),
        });
        self.save_and_notify(resource).await?;
        result
    }

    pub fn routes(self, writers: PolicyWriters) -> Router {
        Router::new()
            .route("/api/filesystems/management", get(list).post(register))
            .route("/api/filesystems/management/check", post(check))
            .route("/api/filesystems/management/{id}", get(removal_check).post(change))
            .layer(Extension(writers))
            .with_state(self)
    }

    async fn records(&self) -> Result<Vec<Registration>, sqlx::Error> {
        Ok(sqlx::query_scalar::<_, Stored<Registration>>(
            "SELECT metadata FROM console_lustre_resources WHERE observer_id = ? ORDER BY filesystem_id",
        )
        .bind(self.observer.as_bytes())
        .fetch_all(self.app.entry_store.pool())
        .await?
        .into_iter()
        .map(|row| row.0)
        .collect())
    }

    async fn save(&self, registration: &Registration) -> Result<(), ApiError> {
        self.write_registration(registration, self.app.entry_store.pool()).await
    }

    async fn save_and_notify(&self, registration: &Registration) -> Result<(), ApiError> {
        self.save(registration).await?;
        self.observations.management_changed(Some(registration.id.clone()));
        Ok(())
    }

    async fn write_registration<'e>(
        &self, registration: &Registration, executor: impl sqlx::Executor<'e, Database = sqlx::MySql>,
    ) -> Result<(), ApiError> {
        sqlx::query(
            "INSERT INTO console_lustre_resources (observer_id, filesystem_id, metadata) VALUES (?, ?, ?)
             ON DUPLICATE KEY UPDATE metadata = VALUES(metadata)",
        )
        .bind(self.observer.as_bytes())
        .bind(registration.id.as_str())
        .bind(Stored(registration))
        .execute(executor)
        .await
        .map_err(database_error)?;
        Ok(())
    }

    fn enable_runtime(&self, registration: &Registration, config: FileSystemConfig) {
        self.app
            .policy_store
            .set_console_mount_source(&registration.id, registration.source.clone());
        self.observations.register(config);
        self.app
            .policy_store
            .set_filesystem_configured(&registration.id, !registration.remove_pending);
    }

    async fn start_baseline(&self, registration: &Registration) {
        let id = &registration.id;
        if !self
            .app
            .entry_store
            .scoped_entry_count(id)
            .await
            .is_ok_and(|count| count == 0)
            || self
                .app
                .scans
                .lock()
                .await
                .values()
                .any(|scan| scan.filesystem == *id && scan.state == ScanState::Running)
        {
            return;
        }
        if let Err(error) = start_scan(
            State(self.app.clone()),
            Json(StartScanRequest {
                filesystem: id.clone(),
                root: None,
                since_mtime: None,
                ignore_globs: Vec::new(),
                concurrency: None,
                max_depth: None,
            }),
        )
        .await
        {
            tracing::warn!(filesystem = %id, ?error, "could not start Lustre baseline scan");
        }
    }

    async fn claim_filesystem_id(
        &self, resource: &mut Registration, tx: &mut sqlx::Transaction<'_, sqlx::MySql>,
    ) -> Result<FileSystemConfig, ApiError> {
        loop {
            let seq = sqlx::query("INSERT INTO console_lustre_resource_ids () VALUES ()")
                .execute(&mut **tx)
                .await
                .map_err(database_error)?
                .last_insert_id();
            let candidate =
                FileSystemId::new(seq.to_string()).map_err(|error| ApiError::Internal(error.to_string()))?;
            if self.observations.contains(&candidate) {
                continue;
            }
            let registered: bool =
                sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM console_lustre_resources WHERE filesystem_id = ?)")
                    .bind(candidate.as_str())
                    .fetch_one(&mut **tx)
                    .await
                    .map_err(database_error)?;
            if registered {
                continue;
            }
            resource.id = candidate;
            let config = resource.configuration();
            let claimed = EntryStore::try_insert_filesystem_in_transaction(&config, tx)
                .await
                .map_err(|error| ApiError::Internal(error.to_string()))?;
            if claimed {
                return Ok(config);
            }
        }
    }

    fn default_mount_path(&self) -> Result<PathBuf, ApiError> {
        let root = self
            .managed_root
            .as_deref()
            .ok_or_else(|| bad("部署未配置 daemon 挂载目录"))?;
        Ok(root.join(format!("lustre-{}", uuid::Uuid::new_v4())))
    }

    fn mount_path(&self, id: &FileSystemId, path: Option<PathBuf>) -> Result<PathBuf, ApiError> {
        let root = self
            .managed_root
            .as_deref()
            .ok_or_else(|| bad("部署未配置 daemon 挂载目录"))?;
        let path = path.unwrap_or_else(|| root.join(format!("lustre-{}", uuid::Uuid::new_v4())));
        validate_mount_path(root, id, &path)?;
        Ok(path)
    }

    async fn mount(&self, registration: &Registration) -> Result<(), ApiError> {
        let path = self.mount_path(&registration.id, Some(registration.path.clone()))?;
        let mounts = read_mounts()?;
        if let Some(existing) = mounts.get(&path) {
            return if existing.as_deref() == Some(&registration.source) {
                Ok(())
            } else {
                Err(bad("挂载路径已占用"))
            };
        }
        match std::fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.is_dir() && !metadata.is_symlink() => {
                if std::fs::read_dir(&path).map_err(system_error)?.next().is_some() {
                    return Err(bad("挂载目录必须为空"));
                }
            }
            Ok(_) => return Err(bad("挂载路径必须是普通目录")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&path).map_err(system_error)?;
            }
            Err(error) => return Err(system_error(error)),
        }
        let options = ["nosuid", "nodev"]
            .into_iter()
            .chain(registration.options.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(",");
        let mut command = Command::new("/usr/bin/mount");
        command
            .args([
                "--no-canonicalize",
                "-t",
                "lustre",
                "-o",
                &options,
                "--",
                &registration.source,
            ])
            .arg(&path);
        execute(command).await?;
        if !mounted(registration, &read_mounts()?) {
            return Err(bad("实际挂载来源与注册配置不符"));
        }
        Ok(())
    }

    async fn finish_unmount(&self, resource: &mut Registration) -> Result<(), ApiError> {
        let path = self.mount_path(&resource.id, Some(resource.path.clone()))?;
        let mut tx = self.app.entry_store.pool().begin().await.map_err(database_error)?;
        let scans = self.require_idle(&resource.id, false, &mut tx).await?;
        let mounts = read_mounts()?;
        let is_mounted = mounted(resource, &mounts);
        if !is_mounted && mounts.contains_key(&path) {
            return Err(bad("挂载点来源已变化"));
        }
        if is_mounted {
            let previous = resource.clone();
            if !resource.unmount_pending {
                // Commit intent independently of the guard transaction so startup can finish it.
                resource.desired_mounted = false;
                resource.unmount_pending = true;
                self.save(resource).await?;
            }
            let mut command = Command::new("/usr/bin/umount");
            command.args(["--no-canonicalize", "--"]).arg(path);
            if let Err(error) = execute(command).await
                && mounted(resource, &read_mounts()?)
            {
                // A definitive failure, such as a busy mount, leaves the previous intent in place.
                // A timeout may still be completing in the kernel. Keep that intent recoverable.
                if !previous.unmount_pending && matches!(error, ApiError::BadRequest(_)) {
                    self.save(&previous).await?;
                    *resource = previous;
                }
                return Err(error);
            }
        }
        resource.desired_mounted = false;
        resource.unmount_pending = false;
        resource.last_mount_error = None;
        self.write_registration(resource, &mut *tx).await?;
        tx.commit().await.map_err(database_error)?;
        drop(scans);
        self.observations.management_changed(Some(resource.id.clone()));
        Ok(())
    }

    fn removal_mount(&self, resource: &Registration) -> Result<Option<MountInstance>, ApiError> {
        let mounts = read_mount_instances()?;
        let Some(mount) = mounts.get(&resource.path) else {
            return Ok(None);
        };
        if mount.source.as_deref() != Some(&resource.source) {
            return Err(bad("挂载点来源已变化，请核对实际挂载后重试"));
        }
        self.mount_path(&resource.id, Some(resource.path.clone()))?;
        let identity = MountInstance {
            boot_id: std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
                .map_err(system_error)?
                .trim()
                .to_owned(),
            namespace: std::fs::metadata("/proc/self/ns/mnt").map_err(system_error)?.ino(),
            mount_id: mount.id,
        };
        if resource.remove_pending && resource.removal_mount.as_ref() != Some(&identity) {
            return Err(bad("待移除的挂载已被替换，请核对实际挂载后重试"));
        }
        Ok(Some(identity))
    }

    async fn remove_registration(&self, resource: &mut Registration) -> Result<(), ApiError> {
        let was_pending = resource.remove_pending;
        if !was_pending {
            let mut tx = self.app.entry_store.pool().begin().await.map_err(database_error)?;
            let _scans = self.require_idle(&resource.id, true, &mut tx).await?;
            resource.removal_mount = if resource.owner == Owner::Daemon {
                self.removal_mount(resource)?
            } else {
                None
            };
            // Commit intent before the kernel operation. A new guard transaction
            // can then update the registration from the committed version.
            resource.remove_pending = true;
            self.write_registration(resource, &mut *tx).await?;
            self.app.policy_store.set_filesystem_configured(&resource.id, false);
            if let Err(error) = tx.commit().await {
                self.app.policy_store.set_filesystem_configured(&resource.id, true);
                return Err(database_error(error));
            }
            self.observations.management_changed(Some(resource.id.clone()));
        }

        let mut tx = self.app.entry_store.pool().begin().await.map_err(database_error)?;
        let _scans = self.require_idle(&resource.id, true, &mut tx).await?;

        if resource.owner == Owner::Daemon && self.removal_mount(resource)?.is_some() {
            let mut command = Command::new("/usr/bin/umount");
            command.args(["--no-canonicalize", "--"]).arg(&resource.path);
            let result = execute(command).await;
            if self.removal_mount(resource)?.is_some() {
                if !was_pending && matches!(result, Err(ApiError::BadRequest(_))) {
                    // The command exited with a failure and the original mount is still present.
                    resource.remove_pending = false;
                    resource.removal_mount = None;
                    self.write_registration(resource, &mut *tx).await?;
                    tx.commit().await.map_err(database_error)?;
                    self.app.policy_store.set_filesystem_configured(&resource.id, true);
                    self.observations.management_changed(Some(resource.id.clone()));
                }
                result?;
                return Err(ApiError::ServiceUnavailable("无法确认卸载结果，请重试".into()));
            }
        }

        resource.removed = true;
        resource.remove_pending = false;
        resource.removal_mount = None;
        resource.unmount_pending = false;
        resource.desired_mounted = false;
        self.write_registration(resource, &mut *tx).await?;
        self.remove_cluster_membership(&resource.id, &mut tx).await?;
        tx.commit().await.map_err(database_error)?;
        self.observations.unregister(&resource.id);
        self.observations.management_changed(Some(resource.id.clone()));
        Ok(())
    }

    async fn remove_cluster_membership(
        &self, id: &FileSystemId, tx: &mut sqlx::MySqlTransaction<'_>,
    ) -> Result<(), ApiError> {
        let observer = self.observer.as_bytes();
        let cluster: Option<String> = sqlx::query_scalar(
            "SELECT CAST(cluster_id AS CHAR) FROM console_lustre_cluster_members
             WHERE observer_id = ? AND filesystem_id = ? AND deployment = FALSE",
        )
        .bind(observer)
        .bind(id.as_str())
        .fetch_optional(&mut **tx)
        .await
        .map_err(database_error)?;
        let Some(cluster) = cluster else {
            return Ok(());
        };
        // Cluster admission also locks this row before writing a member.
        sqlx::query(
            "SELECT cluster_id FROM console_lustre_clusters WHERE observer_id = ? AND cluster_id = ? FOR UPDATE",
        )
        .bind(observer)
        .bind(&cluster)
        .fetch_one(&mut **tx)
        .await
        .map_err(database_error)?;
        sqlx::query(
            "DELETE FROM console_lustre_cluster_members
             WHERE observer_id = ? AND filesystem_id = ? AND deployment = FALSE",
        )
        .bind(observer)
        .bind(id.as_str())
        .execute(&mut **tx)
        .await
        .map_err(database_error)?;
        let remaining = sqlx::query(
            "SELECT 1 FROM console_lustre_cluster_members
             WHERE observer_id = ? AND cluster_id = ? LIMIT 1 FOR UPDATE",
        )
        .bind(observer)
        .bind(&cluster)
        .fetch_optional(&mut **tx)
        .await
        .map_err(database_error)?;
        if remaining.is_none() {
            sqlx::query("DELETE FROM console_lustre_clusters WHERE observer_id = ? AND cluster_id = ?")
                .bind(observer)
                .bind(&cluster)
                .execute(&mut **tx)
                .await
                .map_err(database_error)?;
        }
        Ok(())
    }

    async fn idle_check(
        &self, id: &FileSystemId, removing: bool, tx: &mut sqlx::MySqlTransaction<'_>,
    ) -> Result<(MutexGuard<'_, HashMap<String, ScanRecord>>, RemovalCheck), ApiError> {
        // Both migration pools are scoped by the stored target filesystem.
        let policies: Vec<String> = sqlx::query_scalar(
            "SELECT name FROM policies WHERE name IS NOT NULL AND (enabled OR ?)
             AND BINARY JSON_VALUE(definition, '$.spec.target.filesystem') = ? ORDER BY name",
        )
        .bind(removing)
        .bind(id.as_str())
        .fetch_all(&mut **tx)
        .await
        .map_err(database_error)?;
        let operations: Vec<(u64, String)> = sqlx::query_as(
            "SELECT id, action FROM policy_operations
             WHERE filesystem = ? AND BINARY filesystem = ? AND pending_fid IS NOT NULL ORDER BY id",
        )
        .bind(id.as_str())
        .bind(id.as_str())
        .fetch_all(&mut **tx)
        .await
        .map_err(database_error)?;
        let scans = self.app.scans.lock().await;
        let mut running: Vec<_> = scans
            .values()
            .filter(|scan| scan.filesystem == *id && scan.state == ScanState::Running)
            .map(|scan| scan.id.as_str())
            .collect();
        running.sort_unstable();

        let mut reasons = Vec::new();
        let has_associated_policies = !policies.is_empty();
        if has_associated_policies {
            reasons.push(format!("关联策略：{}", policies.join("、")));
        }
        if !running.is_empty() {
            reasons.push(format!("正在运行的扫描：{}", running.join("、")));
        }
        if !operations.is_empty() {
            let operations: Vec<_> = operations
                .iter()
                .map(|(id, action)| format!("#{id} ({action})"))
                .collect();
            reasons.push(format!("待核对操作：{}", operations.join("、")));
        }
        Ok((
            scans,
            RemovalCheck {
                reasons,
                has_associated_policies,
            },
        ))
    }

    async fn require_idle(
        &self, id: &FileSystemId, removing: bool, tx: &mut sqlx::MySqlTransaction<'_>,
    ) -> Result<MutexGuard<'_, HashMap<String, ScanRecord>>, ApiError> {
        // Use the worker's lock order to exclude new policy writes and dispatches.
        for table in ["policy_worker_lock", "policy_configuration_lock"] {
            sqlx::query(&format!("SELECT id FROM {table} WHERE id = 1 FOR UPDATE"))
                .fetch_one(&mut **tx)
                .await
                .map_err(database_error)?;
        }
        let (scans, check) = self.idle_check(id, removing, tx).await?;
        if check.reasons.is_empty() {
            Ok(scans)
        } else {
            Err(bad(&check.reasons.join("；")))
        }
    }
}

#[tracing::instrument(skip_all)]
async fn removal_check(
    State(admin): State<ResourceAdministration>, ApiPath(id): ApiPath<FileSystemId>,
) -> Result<impl IntoResponse, ApiError> {
    let resource = admin
        .records()
        .await
        .map_err(database_error)?
        .into_iter()
        .find(|r| r.id == id && !r.removed && r.owner == Owner::Daemon && !admin.deployment_ids.contains(&id))
        .ok_or_else(|| ApiError::NotFound(format!("未知应用管理文件系统 {id}")))?;
    let mut tx = admin.app.entry_store.pool().begin().await.map_err(database_error)?;
    let (_scans, mut check) = admin.idle_check(&id, true, &mut tx).await?;
    match admin.removal_mount(&resource) {
        Ok(_) => {}
        Err(ApiError::BadRequest(reason)) => check.reasons.push(reason),
        Err(error) => return Err(error),
    }
    tx.rollback().await.map_err(database_error)?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(check)))
}

#[tracing::instrument(skip_all)]
async fn list(State(admin): State<ResourceAdministration>) -> Result<impl IntoResponse, ApiError> {
    let mut resources: Vec<_> = admin
        .records()
        .await
        .map_err(database_error)?
        .into_iter()
        .filter(|r| !r.removed && ((r.owner == Owner::Deployment) == admin.deployment_ids.contains(&r.id)))
        .collect();
    for config in admin
        .app
        .entry_store
        .list_filesystems()
        .await
        .map_err(|error| ApiError::Internal(error.to_string()))?
    {
        if admin.observations.contains(&config.id) {
            if let Some(resource) = resources.iter_mut().find(|resource| resource.id == config.id) {
                if resource.owner == Owner::Deployment {
                    resource.path = config.mount_path;
                }
                continue;
            }
            resources.push(Registration {
                name: config.id.to_string(),
                id: config.id,
                path: config.mount_path,
                owner: Owner::Deployment,
                source: String::new(),
                options: Vec::new(),
                auto_mount: false,
                desired_mounted: false,
                unmount_pending: false,
                remove_pending: false,
                removal_mount: None,
                removed: false,
                last_mount_error: None,
            });
        }
    }
    let mounts = read_mounts()?;
    let available_mounts = mounts
        .iter()
        .filter_map(|(path, source)| {
            if resources.iter().any(|r| &r.path == path) {
                return None;
            }
            Some(DetectedMount {
                path: path.clone(),
                source: source.as_ref()?.clone(),
            })
        })
        .collect();
    let mut clusters = admin.cluster_memberships().await.map_err(database_error)?;
    let resources = resources
        .into_iter()
        .map(|registration| {
            let mounted = match registration.owner {
                // A configured path can also refer to a subtree or alias, whose
                // status comes from the filesystem probe.
                Owner::Deployment => mounts
                    .get(&registration.path)
                    .is_some_and(Option::is_some)
                    .then_some(true),
                Owner::Daemon | Owner::External => Some(mounted(&registration, &mounts)),
            };
            let cluster = clusters.remove(&(registration.id.to_string(), registration.owner == Owner::Deployment));
            RegistrationView {
                registration,
                mounted,
                cluster,
            }
        })
        .collect();
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(ManagementView {
            can_create_mount: admin.managed_root.is_some(),
            resources,
            available_mounts,
        }),
    ))
}

#[tracing::instrument(skip_all)]
async fn check(
    State(admin): State<ResourceAdministration>, Extension(writers): Extension<PolicyWriters>, headers: HeaderMap,
    gateway: Option<Extension<ConsoleGateway>>, Json(request): Json<RegisterRequest>,
) -> Result<StatusCode, ApiError> {
    writers.authorize(&headers)?;
    if gateway.is_some() && matches!(request.mount, NewMount::Existing { .. }) {
        return Err(bad("外部挂载由部署管理"));
    }
    let placeholder = FileSystemId::new("check-pending").expect("valid placeholder filesystem id");
    let (registration, _, _) = registration(&admin, placeholder, request)?;
    if registration.owner == Owner::Daemon {
        let (nids, _) = registration.source.split_once(":/").expect("validated Lustre source");
        let (host, networks) = nids.split_once('@').ok_or_else(|| bad("无法从 MGS 配置提取 NID"))?;
        let network = networks.split([',', ':']).next().unwrap_or_default();
        let nid = format!("{host}@{network}");
        let mut command = Command::new("/usr/sbin/lctl");
        command.args(["ping", &nid]);
        execute(command).await?;
    }
    Ok(StatusCode::NO_CONTENT)
}

#[tracing::instrument(skip_all)]
async fn register(
    State(admin): State<ResourceAdministration>, Extension(writers): Extension<PolicyWriters>, headers: HeaderMap,
    gateway: Option<Extension<ConsoleGateway>>, Json(request): Json<RegisterRequest>,
) -> Result<(StatusCode, Json<RegistrationView>), ApiError> {
    let actor = writers.authorize(&headers)?.to_owned();
    if gateway.is_some() && matches!(request.mount, NewMount::Existing { .. }) {
        return Err(bad("外部挂载由部署管理"));
    }
    let change_guard = admin.changes.clone().lock_owned().await;
    let initial_id = FileSystemId::new("pending").expect("valid placeholder filesystem id");
    let (mut resource, cluster_name, mount_now) = registration(&admin, initial_id, request)?;
    let records = admin.records().await.map_err(database_error)?;
    let catalog = admin
        .app
        .entry_store
        .list_filesystems()
        .await
        .map_err(|error| ApiError::Internal(error.to_string()))?;
    let mounts = read_mounts()?;
    let retired_external = |fs_id: &FileSystemId| {
        resource.owner == Owner::External
            && records
                .iter()
                .any(|r| r.removed && r.id == *fs_id && r.source == resource.source && r.path == resource.path)
    };
    if records
        .iter()
        .any(|r| !r.removed && (r.path == resource.path || r.source == resource.source))
        || catalog.iter().any(|r| {
            (r.mount_path == resource.path && !retired_external(&r.id))
                || (admin.observations.contains(&r.id)
                    && mounts.get(&r.mount_path).and_then(Option::as_deref) == Some(resource.source.as_str()))
        })
    {
        return Err(bad("挂载路径或挂载来源已注册"));
    }
    // Complete activation even if the caller disconnects during the registration commit.
    let view = tokio::spawn(async move {
        let _change = change_guard;
        let mut tx = admin.app.entry_store.pool().begin().await.map_err(database_error)?;
        let config = admin.claim_filesystem_id(&mut resource, &mut tx).await?;
        let cluster = admin
            .assign_cluster(&resource.id, cluster_name, false, &mut tx)
            .await
            .map_err(database_error)?;
        admin.write_registration(&resource, &mut *tx).await?;
        tx.commit().await.map_err(database_error)?;
        admin.enable_runtime(&resource, config);
        admin.observations.management_changed(Some(resource.id.clone()));
        if mount_now && let Err(error) = admin.mount_and_record(&mut resource).await {
            tracing::warn!(filesystem = %resource.id, ?error, "registered Lustre mount is pending");
        }
        if let Err(error) = admin.start_baseline_if_mounted(&resource).await {
            tracing::warn!(filesystem = %resource.id, ?error, "could not refresh new Lustre registration");
        }
        let mounted = read_mounts().ok().map(|mounts| mounted(&resource, &mounts));
        tracing::info!(%actor, filesystem = %resource.id, "console registered Lustre filesystem");
        Ok::<_, ApiError>(RegistrationView {
            registration: resource,
            mounted,
            cluster: Some(cluster),
        })
    })
    .await
    .map_err(|error| ApiError::Internal(format!("register Lustre filesystem: {error}")))??;
    Ok((StatusCode::CREATED, Json(view)))
}

impl ResourceAdministration {
    async fn start_baseline_if_mounted(&self, registration: &Registration) -> Result<(), ApiError> {
        if mounted(registration, &read_mounts()?) {
            self.start_baseline(registration).await;
        }
        self.observations
            .refresh(Some(&registration.id))
            .await
            .map_err(ApiError::ServiceUnavailable)
    }
}

#[tracing::instrument(skip_all)]
async fn change(
    State(admin): State<ResourceAdministration>, Extension(writers): Extension<PolicyWriters>,
    ApiPath(id): ApiPath<FileSystemId>, headers: HeaderMap, gateway: Option<Extension<ConsoleGateway>>,
    Json(change): Json<Change>,
) -> Result<StatusCode, ApiError> {
    let actor = writers.authorize(&headers)?;
    if gateway.is_some() && matches!(change, Change::Remove) {
        return Err(bad("请通过 daemon REST API 管理外部接入"));
    }
    let change_guard = admin.changes.clone().lock_owned().await;
    let mut resource =
        match admin.records().await.map_err(database_error)?.into_iter().find(|r| {
            r.id == id && !r.removed && (r.owner == Owner::Deployment || !admin.deployment_ids.contains(&r.id))
        }) {
            Some(resource) => resource,
            None if admin.observations.contains(&id) => {
                let config = admin
                    .app
                    .entry_store
                    .get_filesystem(&id)
                    .await
                    .map_err(|error| ApiError::Internal(error.to_string()))?
                    .ok_or_else(|| bad("未知文件系统"))?;
                Registration {
                    id: id.clone(),
                    name: id.to_string(),
                    owner: Owner::Deployment,
                    path: config.mount_path,
                    source: String::new(),
                    options: Vec::new(),
                    auto_mount: false,
                    desired_mounted: false,
                    unmount_pending: false,
                    remove_pending: false,
                    removal_mount: None,
                    removed: false,
                    last_mount_error: None,
                }
            }
            None => return Err(ApiError::NotFound(format!("未知文件系统 {id}"))),
        };
    if resource.remove_pending
        && !matches!(
            (&change, resource.owner),
            (Change::UnmountAndRemove, Owner::Daemon) | (Change::Remove, Owner::External)
        )
    {
        return Err(bad("文件系统有待完成的卸载并移除操作"));
    }
    match change {
        Change::Rename { name } => {
            resource.name = valid_name(&name, "请输入有效的文件系统名称")?;
            admin.save_and_notify(&resource).await?;
        }
        Change::SetAutoMount { enabled } if resource.owner == Owner::Daemon => {
            resource.auto_mount = enabled;
            admin.save_and_notify(&resource).await?;
        }
        Change::Mount if resource.owner == Owner::Daemon => {
            resource.desired_mounted = true;
            resource.unmount_pending = false;
            admin.save(&resource).await?;
            admin.mount_and_record(&mut resource).await?;
            admin.start_baseline_if_mounted(&resource).await?;
        }
        Change::Unmount if resource.owner == Owner::Daemon => {
            tokio::spawn(async move {
                let _change = change_guard;
                admin.finish_unmount(&mut resource).await?;
                admin
                    .observations
                    .refresh(Some(&resource.id))
                    .await
                    .map_err(ApiError::ServiceUnavailable)
            })
            .await
            .map_err(|error| ApiError::Internal(format!("unmount Lustre registration: {error}")))??;
        }
        Change::Remove if resource.owner == Owner::External => {
            remove_with_guard(admin, resource, change_guard).await?;
        }
        Change::UnmountAndRemove if resource.owner == Owner::Daemon => {
            remove_with_guard(admin, resource, change_guard).await?;
        }
        Change::Remove if resource.owner == Owner::Daemon => return Err(bad("应用管理挂载请使用卸载并移除")),
        _ => return Err(bad("当前挂载由部署或外部运维管理")),
    }
    tracing::info!(%actor, filesystem = %id, "console updated Lustre filesystem");
    Ok(StatusCode::NO_CONTENT)
}

async fn remove_with_guard(
    admin: ResourceAdministration, mut resource: Registration, change_guard: tokio::sync::OwnedMutexGuard<()>,
) -> Result<(), ApiError> {
    // Finish the state transition even if the HTTP request goes away during commit.
    tokio::spawn(async move {
        let _change = change_guard;
        admin.remove_registration(&mut resource).await
    })
    .await
    .map_err(|error| ApiError::Internal(format!("remove Lustre registration: {error}")))?
}

fn valid_name(name: &str, error: &str) -> Result<String, ApiError> {
    let name = name.trim();
    if name.is_empty() || name.len() > 255 || name.chars().any(char::is_control) {
        return Err(bad(error));
    }
    Ok(name.to_owned())
}

fn validate_mount_path(root: &Path, id: &FileSystemId, path: &Path) -> Result<(), ApiError> {
    if matches!(id.as_str(), "." | "..") {
        return Err(bad("无效的文件系统 ID"));
    }
    if path.parent() != Some(root)
        || !path.file_name().is_some_and(|name| {
            name.to_str().is_some_and(|name| {
                !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            })
        })
    {
        return Err(bad("挂载路径须为部署挂载目录的直接子目录"));
    }
    Ok(())
}

fn registration(
    admin: &ResourceAdministration, id: FileSystemId, request: RegisterRequest,
) -> Result<(Registration, String, bool), ApiError> {
    let cluster_name = valid_name(&request.cluster_name, "请输入有效的集群名称")?;
    let (path, source, owner, options, auto_mount, desired_mounted, mount_now) = match request.mount {
        NewMount::Existing { path } => {
            let source = read_mounts()?
                .remove(&path)
                .flatten()
                .ok_or_else(|| bad("该路径没有已挂载的 Lustre 文件系统"))?;
            (path, source, Owner::External, Vec::new(), false, false, false)
        }
        NewMount::Managed {
            filesystem,
            mgs_nids,
            options,
            auto_mount,
            mount_now,
        } => {
            if filesystem.is_empty()
                || filesystem.len() > 8
                || !filesystem
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
                || mgs_nids.len() > 1024
                || !mgs_nids.contains('@')
                || mgs_nids.starts_with('-')
                || !mgs_nids
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._:@,[]-".contains(&byte))
            {
                return Err(bad("无效的 Lustre 文件系统名称或 MGS NID"));
            }
            if options.len() > 8
                || options.iter().any(|option| {
                    !matches!(
                        option.as_str(),
                        "flock" | "localflock" | "noflock" | "noatime" | "relatime" | "lazystatfs" | "verbose"
                    )
                })
            {
                return Err(bad(
                    "挂载参数仅支持 flock、localflock、noflock、noatime、relatime、lazystatfs、verbose",
                ));
            }
            let source = format!("{mgs_nids}:/{filesystem}");
            let path = admin.default_mount_path()?;
            let mounts = read_mounts()?;
            if mounts.contains_key(&path) {
                return Err(bad("挂载路径已占用，请从已有挂载接入"));
            }
            (path, source, Owner::Daemon, options, auto_mount, mount_now, mount_now)
        }
    };
    let name = source
        .rsplit_once(":/")
        .map(|(_, filesystem)| filesystem.split('/').next().unwrap_or(filesystem))
        .filter(|name| !name.is_empty())
        .unwrap_or(id.as_str())
        .to_owned();
    Ok((
        Registration {
            id,
            name,
            owner,
            path,
            source,
            options,
            auto_mount,
            desired_mounted,
            unmount_pending: false,
            remove_pending: false,
            removal_mount: None,
            removed: false,
            last_mount_error: None,
        },
        cluster_name,
        mount_now,
    ))
}

fn decode_mount_field(value: &str) -> Option<String> {
    let mut result = Vec::with_capacity(value.len());
    let mut bytes = value.bytes();
    while let Some(byte) = bytes.next() {
        if byte != b'\\' {
            result.push(byte);
            continue;
        }
        let a = bytes.next()?.checked_sub(b'0').filter(|digit| *digit < 4)?;
        let b = bytes.next()?.checked_sub(b'0').filter(|digit| *digit < 8)?;
        let c = bytes.next()?.checked_sub(b'0').filter(|digit| *digit < 8)?;
        result.push(a * 64 + b * 8 + c);
    }
    String::from_utf8(result).ok()
}

fn read_mounts() -> Result<BTreeMap<PathBuf, Option<String>>, ApiError> {
    Ok(read_mount_instances()?
        .into_iter()
        .map(|(path, mount)| (path, mount.source))
        .collect())
}

struct MountEntry {
    id: u64,
    source: Option<String>,
}

fn read_mount_instances() -> Result<BTreeMap<PathBuf, MountEntry>, ApiError> {
    let input = std::fs::read_to_string("/proc/self/mountinfo").map_err(system_error)?;
    Ok(input
        .lines()
        .filter_map(|line| {
            let (left, right) = line.split_once(" - ")?;
            let mut fields = left.split_ascii_whitespace();
            let id = fields.next()?.parse().ok()?;
            let root = fields.nth(2)?;
            let path = decode_mount_field(fields.next()?)?;
            let mut parts = right.split_ascii_whitespace();
            let fs = parts.next()?;
            let source = if fs == "lustre" {
                // A subtree bind can share the same source; register full roots only.
                if root == "/" {
                    parts.next().and_then(decode_mount_field)
                } else {
                    None
                }
            } else {
                None
            };
            Some((PathBuf::from(path), MountEntry { id, source }))
        })
        .collect())
}

pub(crate) fn registered_mount_present(path: &Path, source: &str) -> Result<bool, ApiError> {
    Ok(read_mounts()?.get(path).and_then(Option::as_deref) == Some(source))
}

fn mounted(resource: &Registration, mounts: &BTreeMap<PathBuf, Option<String>>) -> bool {
    mounts.get(&resource.path).and_then(Option::as_deref) == Some(resource.source.as_str())
}

async fn execute(mut command: Command) -> Result<(), ApiError> {
    let output = tokio::time::timeout(Duration::from_secs(30), command.kill_on_drop(true).output())
        .await
        .map_err(|_| ApiError::ServiceUnavailable("挂载命令超时".into()))?
        .map_err(system_error)?;
    if output.status.code().is_none() {
        return Err(ApiError::ServiceUnavailable("Lustre 挂载命令异常终止".into()));
    }
    if !output.status.success() {
        let message = String::from_utf8_lossy(&output.stderr);
        let last = message.lines().rev().find(|line| !line.trim().is_empty());
        return Err(bad(&format!(
            "Lustre 命令失败：{}",
            last.unwrap_or("命令返回非零状态")
                .trim()
                .chars()
                .take(300)
                .collect::<String>()
        )));
    }
    Ok(())
}

fn bad(message: &str) -> ApiError {
    ApiError::BadRequest(message.into())
}

fn database_error(error: sqlx::Error) -> ApiError {
    ApiError::Internal(error.to_string())
}

fn system_error(error: std::io::Error) -> ApiError {
    ApiError::ServiceUnavailable(format!("本机挂载服务失败：{error}"))
}
