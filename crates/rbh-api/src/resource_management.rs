//! Console-managed Lustre client registrations and mount lifecycle.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    io,
    net::{IpAddr, SocketAddr},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Stdio,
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
use futures_util::{StreamExt, future::BoxFuture, stream};
use rbh_entry_store::{
    BackendCapabilities, BackendKind, FileSystemConfig, FileSystemId, error::StoreError, store::EntryStore,
};
use rbh_lustre_resources::{MountLookup, ResourceObservations, ResourceView};
use serde::{Deserialize, Serialize};
use sqlx::types::Json as Stored;
use tokio::{
    io::AsyncReadExt,
    process::Command,
    sync::{Mutex, MutexGuard, Semaphore},
    time::Instant,
};

use crate::{
    AppState, PolicyWriters,
    handlers::{ApiError, StartScanRequest, start_scan},
    state::{ScanRecord, ScanState},
};

mod pending_registration;
mod remount;
#[cfg(test)]
#[path = "resource_removal_tests.rs"]
mod resource_removal_tests;
use remount::RemountPlan;

const MOUNT_WAIT: Duration = Duration::from_secs(30);
const NID_DIAGNOSTIC_WAIT: Duration = Duration::from_secs(5);
const NID_PROBE_CONCURRENCY: usize = 4;
const REGISTRATION_MOUNT_LOOKUP_CONCURRENCY: usize = 8;
const INVENTORY_MOUNT_LOOKUP_CONCURRENCY: usize = 8;
const INVENTORY_MOUNT_LOOKUP_WAIT: Duration = Duration::from_millis(500);
const REGISTRATION_MOUNT_LOOKUP_WAIT: Duration = Duration::from_secs(5);
const MAX_COMMAND_DIAGNOSTIC_BYTES: usize = 4096;

type RemovalUnmount<'f> = dyn for<'a> FnMut(&'a ResourceAdministration, &'a Registration, bool) -> BoxFuture<'a, Result<Option<String>, ApiError>>
    + Send
    + 'f;

/// Marks requests received through the dedicated console gateway socket.
#[derive(Clone, Copy)]
pub struct ConsoleGateway;

#[derive(Clone)]
pub struct ResourceAdministration {
    app: AppState,
    observations: ResourceObservations,
    observer: Arc<str>,
    managed_root: Option<PathBuf>,
    deployment_paths: Arc<BTreeMap<FileSystemId, PathBuf>>,
    changes: Arc<Mutex<()>>,
    registration_mount_lookups: Arc<Semaphore>,
    inventory_mount_lookups: Arc<Semaphore>,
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

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registration {
    id: FileSystemId,
    name: String,
    owner: Owner,
    path: PathBuf,
    source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    requested_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_mount_source: Option<String>,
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

#[derive(Clone, Copy)]
struct NewMountAttempt {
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
        #[serde(default = "default_mount_now")]
        mount_now: bool,
    },
}

fn default_mount_now() -> bool {
    true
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
    Rename {
        name: String,
    },
    SetAutoMount {
        enabled: bool,
    },
    Mount,
    #[serde(alias = "unmount")]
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
        let deployment_paths = Arc::new(observations.registered_mount_paths());
        Ok(Self {
            app,
            observations,
            observer: observer.into(),
            managed_root,
            deployment_paths,
            changes: Arc::default(),
            registration_mount_lookups: Arc::new(Semaphore::new(REGISTRATION_MOUNT_LOOKUP_CONCURRENCY)),
            inventory_mount_lookups: Arc::new(Semaphore::new(INVENTORY_MOUNT_LOOKUP_CONCURRENCY)),
        })
    }

    #[tracing::instrument(skip(self))]
    pub async fn restore(&self) -> Result<(), ResourceAdministrationError> {
        self.recover_mount_attempts(None).await?;
        let resources = self.records().await?;
        for mut registration in resources.into_iter().filter(|r| r.owner != Owner::Deployment) {
            let config = self
                .app
                .entry_store
                .get_console_filesystem(&registration.id)
                .await
                .map_err(|source| ResourceAdministrationError::RestoreRegistration {
                    id: registration.id.clone(),
                    source,
                })?;
            if self.observations.contains(&registration.id) {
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
            let auto_mount = registration.auto_mount;
            if registration.owner == Owner::Daemon
                && (registration.auto_mount || registration.pending_mount_source.is_some())
                && registration.desired_mounted
            {
                let plan = self.prepare_remount(&registration, auto_mount).await;
                if let Err(error) = self.mount_and_record(&mut registration, plan).await {
                    tracing::warn!(filesystem = %registration.id, ?error, "could not restore Lustre mount");
                }
            }
            if let Ok(mounts) = read_mounts()
                && mounted(&registration, &mounts)
            {
                self.start_baseline(&registration).await;
            }
        }
        Ok(())
    }

    /// Reconcile this observer's deployment cluster memberships at startup.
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
            if !self.deployment_paths.contains_key(id) {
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

    async fn mount_and_record(
        &self, resource: &mut Registration, plan: Result<RemountPlan, ApiError>,
    ) -> Result<(), ApiError> {
        let result = match async { self.remount(resource, plan?).await }.await {
            Ok(false) => return Ok(()),
            other => other.map(|_| ()),
        };
        if result.is_ok() {
            resource.pending_mount_source = None;
        }
        resource.last_mount_error = result.as_ref().err().map(|error| match error {
            ApiError::BadRequest(message) | ApiError::ServiceUnavailable(message) => message.clone(),
            _ => "无法挂载文件系统".into(),
        });
        self.save(resource).await?;
        if result.is_ok() {
            self.app
                .policy_store
                .set_console_mount_source(&resource.id, resource.source.clone());
        }
        self.observations.management_changed(Some(resource.id.clone()));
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

    /// Verify that each configured path still belongs to the reported mount.
    #[tracing::instrument(skip_all)]
    pub(crate) async fn apply_live_mounts(&self, views: &mut [ResourceView]) {
        if views.is_empty() {
            return;
        }
        let mounts = match read_mount_instances() {
            Ok(mounts) => mounts,
            Err(error) => {
                tracing::warn!(?error, "could not read live Lustre mounts");
                for view in views {
                    view.mark_mount_abnormal("mount_info_unavailable");
                }
                return;
            }
        };
        self.apply_mount_instances(views, &mounts).await;
    }

    async fn apply_mount_instances(&self, views: &mut [ResourceView], mounts: &BTreeMap<PathBuf, MountEntry>) {
        let mut unverified = Vec::new();
        for view in views {
            let Some(entry) = visible_exact_mount(Path::new(view.mount_path()), mounts) else {
                unverified.push(view);
                continue;
            };
            // A Lustre subtree bind can be a file. Verify directory bindings
            // through a descriptor before treating them as deployed paths.
            if entry.source.is_none() && entry.lustre_source.is_some() {
                unverified.push(view);
                continue;
            }

            let expected = self.app.policy_store.console_mount_source(view.id());
            match (expected.as_deref(), entry.source.as_deref()) {
                (Some(expected), Some(source)) if expected == source => {
                    view.confirm_mount_table_entry(source, entry.read_only, entry.id);
                }
                (Some(_), _) => view.mark_mount_abnormal("mount_source_mismatch"),
                (None, Some(source)) => view.confirm_mount_table_entry(source, entry.read_only, entry.id),
                (None, None) => view.mark_mount_abnormal("not_a_lustre_mount"),
            }
        }

        let deadline = Instant::now() + INVENTORY_MOUNT_LOOKUP_WAIT;
        let live = futures_util::future::join_all(unverified.iter().map(|view| {
            self.observations.current_mount(
                view.id(),
                MountLookup::Inventory(self.inventory_mount_lookups.clone()),
                deadline,
            )
        }))
        .await;
        for (view, result) in unverified.into_iter().zip(live) {
            let expected = self.app.policy_store.console_mount_source(view.id());
            let exact = mounts.get(Path::new(view.mount_path()));
            if let Some(expected) = expected {
                match (exact, result) {
                    (Some(entry), Ok(Some(mount)))
                        if !entry.is_stacked()
                            && entry.source.as_deref() == Some(expected.as_str())
                            && mount.mount_info_id() == Some(entry.id)
                            && mount.source() == expected =>
                    {
                        view.confirm_live_mount(&expected, mount.read_only(), entry.id);
                    }
                    (_, Err(reason)) => view.mark_mount_abnormal(&reason),
                    (Some(_), _) | (None, Ok(Some(_))) => view.mark_mount_abnormal("mount_source_mismatch"),
                    (None, Ok(None)) => view.mark_mount_abnormal("not_a_lustre_mount"),
                }
            } else {
                match result {
                    Ok(Some(mount)) => match mount.mount_info_id() {
                        Some(id) => view.confirm_live_mount(mount.source(), mount.read_only(), id),
                        None => view.mark_mount_abnormal("mount_info_unavailable"),
                    },
                    Ok(None) => view.mark_mount_abnormal("not_a_lustre_mount"),
                    Err(reason) => view.mark_mount_abnormal(&reason),
                }
            }
        }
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
            resource.id = candidate;
            let config = resource.configuration();
            let claimed = EntryStore::try_claim_console_filesystem(&config, tx)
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

    // None means the mount was already present before the call.
    async fn mount(
        &self, registration: &mut Registration, prepared_source: &str, persist_retry: bool,
        expected_directory: Option<&pending_registration::DirectoryIdentity>,
    ) -> Result<Option<NewMountAttempt>, ApiError> {
        let path = self.mount_path(&registration.id, Some(registration.path.clone()))?;
        let mounts = read_mount_instances()?;
        if let Some(existing) = lifecycle_mount(&path, &mounts)? {
            return if existing.source.as_deref() == Some(&registration.source) {
                Ok(None)
            } else {
                Err(bad("挂载路径已占用"))
            };
        }
        // Resolve DNS before creating the mount. Verification after mount then
        // uses the same numeric sources without a second DNS lookup.
        let deadline = Instant::now() + MOUNT_WAIT;
        let requested_source = registration
            .requested_source
            .clone()
            .unwrap_or_else(|| registration.source.clone());
        let created_directory = match std::fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.is_dir() && !metadata.is_symlink() => {
                if std::fs::read_dir(&path).map_err(system_error)?.next().is_some() {
                    return Err(bad("挂载目录必须为空"));
                }
                false
            }
            Ok(_) => return Err(bad("挂载路径必须是普通目录")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if expected_directory.is_some() {
                    return Err(bad("待核对的挂载目录已不存在"));
                }
                std::fs::create_dir(&path).map_err(system_error)?;
                true
            }
            Err(error) => return Err(system_error(error)),
        };
        if lifecycle_mount(&path, &read_mount_instances()?)?.is_some() {
            return Err(bad("挂载路径已占用"));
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
                prepared_source,
            ])
            .arg(&path);
        if persist_retry {
            registration.pending_mount_source = Some(prepared_source.to_owned());
            self.save(registration).await?;
        }
        if let Some(directory) = expected_directory {
            directory.check_path(&path)?;
        }
        let attempt = run_mount_diagnostic_command(
            command,
            "mount",
            prepared_source,
            deadline.saturating_duration_since(Instant::now()),
        )
        .await;
        let observed = read_mount_instances();
        let matching_mount = observed
            .as_ref()
            .ok()
            .and_then(|mounts| verified_new_mount(&path, prepared_source, mounts).ok().flatten());
        if let Err(failure) = attempt {
            discard_new_mount(&path, matching_mount, created_directory).await;
            if persist_retry
                && observed.as_ref().is_ok_and(|mounts| {
                    matches!(failure, MountCommandFailure::Exit(_))
                        && matches!(lifecycle_mount(&path, mounts), Ok(None))
                })
            {
                registration.pending_mount_source = None;
            }
            return Err(diagnose_mount_failure(prepared_source, failure).await);
        }

        if let Some((mount_id, source)) = matching_mount {
            // Keep the verified kernel source for exact checks and retain the
            // original request for retries and startup restoration.
            if source != requested_source && registration.requested_source.is_none() {
                registration.requested_source = Some(requested_source);
            }
            registration.source = source.to_owned();
            Ok(Some(NewMountAttempt { mount_id }))
        } else {
            if let Ok(mounts) = &observed
                && let Some(mount) = mounts.get(&path)
            {
                tracing::warn!(path = %path.display(), mount_id = mount.id,
                    actual = ?mount.lustre_source, expected = %prepared_source, stacked = mount.is_stacked(),
                    "could not identify the mount created by the Lustre command");
            }
            discard_new_mount(&path, None, created_directory).await;
            observed?;
            Err(bad("实际挂载来源与注册配置不符"))
        }
    }

    async fn finish_unmount(&self, resource: &mut Registration) -> Result<(), ApiError> {
        let path = self.mount_path(&resource.id, Some(resource.path.clone()))?;
        let mut tx = self.app.entry_store.pool().begin().await.map_err(database_error)?;
        let scans = self.require_idle(&resource.id, false, &mut tx).await?;
        if let Some(original) = self.removal_mount(resource)? {
            let previous = resource.clone();
            if !resource.unmount_pending {
                // Commit intent independently of the guard transaction so startup can finish it.
                resource.desired_mounted = false;
                resource.unmount_pending = true;
                self.save(resource).await?;
            }
            if self.removal_mount(resource)?.as_ref() != Some(&original) {
                return Err(bad("待卸载的挂载已变化，请核对后重试"));
            }
            let result = unmount(&path).await;
            if self.removal_mount(resource)?.is_some() {
                let error = result
                    .err()
                    .unwrap_or_else(|| ApiError::ServiceUnavailable("无法确认卸载结果，请重试".into()));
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
        let Some(mount) = lifecycle_mount(&resource.path, &mounts)? else {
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
        self.remove_registration_with(resource, &mut |admin, resource, was_pending| {
            Box::pin(admin.unmount_for_removal(resource, was_pending))
        })
        .await
    }

    async fn unmount_for_removal(
        &self, resource: &Registration, was_pending: bool,
    ) -> Result<Option<String>, ApiError> {
        if resource.owner != Owner::Daemon || self.removal_mount(resource)?.is_none() {
            return Ok(None);
        }
        let result = unmount(&resource.path).await;
        if self.removal_mount(resource)?.is_none() {
            return Ok(None);
        }
        match result {
            // A definitive failure with the original mount still present
            // is the only outcome that can reverse a newly committed intent.
            Err(ApiError::BadRequest(message)) if !was_pending => Ok(Some(message)),
            Err(error) => Err(error),
            Ok(()) => Err(ApiError::ServiceUnavailable("无法确认卸载结果，请重试".into())),
        }
    }

    async fn remove_registration_with(
        &self, resource: &mut Registration, unmount: &mut RemovalUnmount<'_>,
    ) -> Result<(), ApiError> {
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

        let mut retries = 0;
        let mut unmount_failure = None;
        loop {
            let result = self
                .finish_remove_registration(resource, was_pending, &mut unmount_failure, unmount)
                .await;
            let snapshot_conflict = matches!(
                &result,
                Err(ApiError::Database(sqlx::Error::Database(error)))
                    if error.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>()
                        .is_some_and(|error| error.number() == 1020)
            );
            if !snapshot_conflict || retries == 2 {
                return result;
            }
            retries += 1;
            tracing::warn!(filesystem = %resource.id, retries, "retrying resource removal after snapshot conflict");
            tokio::time::sleep(Duration::from_millis(10 * retries)).await;
        }
    }

    async fn finish_remove_registration(
        &self, resource: &mut Registration, was_pending: bool, unmount_failure: &mut Option<String>,
        unmount: &mut RemovalUnmount<'_>,
    ) -> Result<(), ApiError> {
        let mut tx = self.app.entry_store.pool().begin().await.map_err(database_error)?;
        let _scans = self.require_idle(&resource.id, true, &mut tx).await?;

        // Keep a definitive unmount failure across transaction retries.
        if unmount_failure.is_none() {
            *unmount_failure = unmount(self, resource, was_pending).await?;
        } else {
            // An external mount change can occur while the transaction backs off.
            self.removal_mount(resource)?;
        }

        if let Some(message) = unmount_failure {
            let mut restored = resource.clone();
            restored.remove_pending = false;
            restored.removal_mount = None;
            self.write_registration(&restored, &mut *tx).await?;
            tx.commit().await.map_err(database_error)?;
            self.app.policy_store.set_filesystem_configured(&resource.id, true);
            self.observations.management_changed(Some(resource.id.clone()));
            *resource = restored;
            return Err(bad(message));
        }

        self.remove_cluster_membership(&resource.id, &mut tx).await?;
        if resource.owner == Owner::External {
            let mut retired = resource.clone();
            retired.removed = true;
            retired.remove_pending = false;
            retired.removal_mount = None;
            retired.unmount_pending = false;
            retired.desired_mounted = false;
            self.write_registration(&retired, &mut *tx).await?;
            tx.commit().await.map_err(database_error)?;
            self.observations.unregister(&resource.id);
            self.observations.management_changed(Some(resource.id.clone()));
            *resource = retired;
            return Ok(());
        }

        self.observations.set_snapshot_writes(&resource.id, false).await;
        if let Err(error) = self.delete_managed_registration(resource, &mut tx).await {
            self.observations.set_snapshot_writes(&resource.id, true).await;
            return Err(error);
        }
        if let Err(error) = tx.commit().await {
            let catalog_exists = async {
                let mut tx = self.app.entry_store.pool().begin().await?;
                // A locking read waits for the original transaction to finish
                // even if its connection failed while committing.
                let row: Option<String> =
                    sqlx::query_scalar("SELECT CAST(id AS CHAR) FROM filesystems WHERE id = ? FOR UPDATE")
                        .bind(resource.id.as_str())
                        .fetch_optional(&mut *tx)
                        .await?;
                tx.commit().await?;
                Ok::<_, sqlx::Error>(row.is_some())
            }
            .await;
            match catalog_exists {
                Ok(false) => {}
                Ok(true) => {
                    self.observations.set_snapshot_writes(&resource.id, true).await;
                    return Err(database_error(error));
                }
                Err(check_error) => {
                    tracing::error!(filesystem = %resource.id, %check_error, "could not confirm Lustre removal commit");
                    return Err(database_error(error));
                }
            }
        }
        self.observations.unregister(&resource.id);
        self.app.policy_store.clear_console_mount_source(&resource.id);
        self.observations.management_changed(Some(resource.id.clone()));
        Ok(())
    }

    async fn delete_managed_registration(
        &self, resource: &Registration, tx: &mut sqlx::MySqlTransaction<'_>,
    ) -> Result<(), ApiError> {
        sqlx::query("DELETE FROM console_lustre_resources WHERE observer_id = ? AND filesystem_id = ?")
            .bind(self.observer.as_bytes())
            .bind(resource.id.as_str())
            .execute(&mut **tx)
            .await
            .map_err(database_error)?;
        sqlx::query("DELETE FROM filesystem_resource_snapshots WHERE filesystem_id = ?")
            .bind(resource.id.as_str())
            .execute(&mut **tx)
            .await
            .map_err(database_error)?;
        sqlx::query("DELETE FROM changelog_cursor WHERE filesystem_id = ?")
            .bind(resource.id.as_str())
            .execute(&mut **tx)
            .await
            .map_err(database_error)?;
        let deleted = sqlx::query("DELETE FROM filesystems WHERE id = ? AND registration_origin = 'console'")
            .bind(resource.id.as_str())
            .execute(&mut **tx)
            .await
            .map_err(database_error)?;
        if deleted.rows_affected() != 1 {
            return Err(ApiError::Internal(format!(
                "console catalog record missing for {}",
                resource.id
            )));
        }
        sqlx::query("INSERT INTO retired_console_filesystem_ids (filesystem_id) VALUES (?)")
            .bind(resource.id.as_str())
            .execute(&mut **tx)
            .await
            .map_err(database_error)?;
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
        let active_runs = rbh_policy::PolicyStore::active_run_ids_for_filesystem(id, tx)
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
        if !active_runs.is_empty() {
            let ids = active_runs.iter().map(|id| format!("#{id}")).collect::<Vec<_>>();
            reasons.push(format!("进行中的策略运行：{}", ids.join("、")));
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
        .find(|r| r.id == id && !r.removed && r.owner == Owner::Daemon && !admin.deployment_paths.contains_key(&id))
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
        .filter(|r| !r.removed && ((r.owner == Owner::Deployment) == admin.deployment_paths.contains_key(&r.id)))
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
                requested_source: None,
                pending_mount_source: None,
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
        let (probes, complete) = probe_configured_nids(&registration.source, MOUNT_WAIT, ping_nid).await;
        if !probes.iter().any(Result::is_ok) {
            let (configured, _) = registration.source.rsplit_once(":/").expect("managed Lustre source");
            if !complete {
                return Err(nid_error(configured, &MountCommandFailure::Timeout));
            }
            let failures = || probes.iter().filter_map(|result| result.as_ref().err());
            let failure = failures()
                .find(|failure| matches!(failure, MountCommandFailure::Timeout))
                .or_else(|| {
                    failures()
                        .find(|failure| matches!(failure, MountCommandFailure::Io(_) | MountCommandFailure::Signaled))
                })
                .or_else(|| failures().next())
                .ok_or_else(|| bad("无法从 MGS 配置提取 NID"))?;
            return Err(nid_error(configured, failure));
        }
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
    let initial_id = FileSystemId::new("pending").expect("valid placeholder filesystem id");
    let (mut resource, cluster_name, mount_now) = registration(&admin, initial_id, request)?;
    let prepared = if mount_now {
        Some(prepare_mount_source(&resource.source).await?)
    } else {
        None
    };
    let source = prepared.as_deref().unwrap_or(&resource.source);
    let (change_guard, proof) = admin
        .after_preflight(admin.probe_deployments(source, Some(&cluster_name)))
        .await;
    let proof = proof?;
    if admin
        .recover_mount_attempts(Some((
            &cluster_name,
            &resource,
            prepared.as_deref().unwrap_or(&resource.source),
        )))
        .await
        .map_err(database_error)?
    {
        return Err(ApiError::ServiceUnavailable(
            "上一次挂载尚待核对，请检查守护进程日志".into(),
        ));
    }
    let records = admin.records().await.map_err(database_error)?;
    let catalog = admin
        .app
        .entry_store
        .list_filesystems()
        .await
        .map_err(|error| ApiError::Internal(error.to_string()))?;
    let mounts = read_mounts()?;
    if let Some(filesystem) = lustre_filesystem_name(&resource.source) {
        let clusters = admin.cluster_memberships().await.map_err(database_error)?;
        let already_registered = records.iter().any(|r| {
            !r.removed
                && r.owner != Owner::Deployment
                && lustre_filesystem_name(&r.source) == Some(filesystem)
                && clusters
                    .get(&(r.id.to_string(), false))
                    .is_some_and(|cluster| cluster.name == cluster_name)
        });
        if already_registered {
            return Err(bad(&format!("该集群下的 Lustre 文件系统 {filesystem} 已登记")));
        }
    }
    let retired_external = |fs_id: &FileSystemId| {
        resource.owner == Owner::External
            && records
                .iter()
                .any(|r| r.removed && r.id == *fs_id && r.source == resource.source && r.path == resource.path)
    };
    admin.require_remount_source_available(&resource, source).await?;
    proof.validate(source, &read_mount_instances()?)?;
    if records
        .iter()
        .any(|r| !r.removed && (r.path == resource.path || r.claims_mount_source(source)))
        || catalog.iter().any(|r| {
            (r.mount_path == resource.path && !retired_external(&r.id))
                || (admin.observations.contains(&r.id)
                    && mounts
                        .get(&r.mount_path)
                        .and_then(Option::as_deref)
                        .is_some_and(|observed| verified_mount_source(source, observed)))
        })
    {
        return Err(bad("挂载路径或挂载来源已注册"));
    }
    // Finish mount, registration and cleanup even if the caller disconnects.
    let view = tokio::spawn(async move {
        let _change = change_guard;
        let mut journal = if let Some(prepared) = prepared {
            Some(admin.begin_mount_attempt(&resource, &cluster_name, prepared).await?)
        } else {
            None
        };
        let mounted_now = if let Some(pending) = &mut journal {
            match admin
                .mount(
                    &mut resource,
                    &pending.prepared_source,
                    false,
                    Some(pending.directory_identity()?),
                )
                .await
            {
                Ok(Some(attempt)) => {
                    if let Err(error) = admin.record_mount_instance(pending, &resource, attempt).await {
                        discard_new_mount(&resource.path, Some((attempt.mount_id, &resource.source)), false).await;
                        admin.recover_failed_attempt(pending).await;
                        return Err(error);
                    }
                    Some(attempt)
                }
                Ok(None) => return Err(bad("挂载路径已占用")),
                Err(error) => {
                    admin.recover_failed_attempt(pending).await;
                    return Err(error);
                }
            }
        } else {
            None
        };
        let committed = admin
            .persist_new_registration(
                &mut resource,
                cluster_name,
                mounted_now,
                journal.as_ref().map(|j| j.id.as_str()),
            )
            .await;
        let (config, cluster) = match committed {
            Ok(saved) => saved,
            Err(error) => {
                if let Some(pending) = &journal {
                    admin.recover_failed_attempt(pending).await;
                }
                return Err(error);
            }
        };
        admin.enable_runtime(&resource, config);
        admin.observations.management_changed(Some(resource.id.clone()));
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
    async fn persist_new_registration(
        &self, resource: &mut Registration, cluster_name: String, mounted_now: Option<NewMountAttempt>,
        attempt_id: Option<&str>,
    ) -> Result<(FileSystemConfig, Cluster), ApiError> {
        let pool = self.app.entry_store.pool();
        let staged = async {
            let mut tx = pool.begin().await.map_err(database_error)?;
            let config = self.claim_filesystem_id(resource, &mut tx).await?;
            let cluster = self
                .assign_cluster(&resource.id, cluster_name, false, &mut tx)
                .await
                .map_err(database_error)?;
            self.write_registration(resource, &mut *tx).await?;
            if let Some(id) = attempt_id {
                self.finish_mount_attempt(id, &mut tx).await.map_err(database_error)?;
            }
            verify_registration_mount(resource, mounted_now)?;
            Ok((tx, config, cluster))
        }
        .await;
        match staged {
            Ok((tx, config, cluster)) => match tx.commit().await {
                Ok(()) => Ok((config, cluster)),
                Err(error) => {
                    // The connection can fail after the commit reached MariaDB.
                    // Confirm the outcome before unmounting a possible live registration.
                    let saved = confirm_registration_commit(pool, self.observer.as_bytes(), &resource.id).await;
                    match saved {
                        Ok(true) => Ok((config, cluster)),
                        Ok(false) => Err(database_error(error)),
                        Err(check_error) => {
                            tracing::error!(filesystem = %resource.id, path = %resource.path.display(), %check_error, "could not confirm Lustre registration commit");
                            Err(database_error(error))
                        }
                    }
                }
            },
            Err(error) => Err(error),
        }
    }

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

async fn confirm_registration_commit(
    pool: &sqlx::MySqlPool, observer: &[u8], id: &FileSystemId,
) -> Result<bool, sqlx::Error> {
    let mut tx = pool.begin().await?;
    // The unique-key lock also covers an INSERT whose COMMIT is still in flight.
    let row: Option<String> = sqlx::query_scalar(
        "SELECT CAST(filesystem_id AS CHAR) FROM console_lustre_resources WHERE observer_id = ? AND filesystem_id = ? FOR UPDATE",
    )
    .bind(observer)
    .bind(id.as_str())
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(row.is_some())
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
    let mut resource = match admin.records().await.map_err(database_error)?.into_iter().find(|r| {
        r.id == id && !r.removed && (r.owner == Owner::Deployment || !admin.deployment_paths.contains_key(&r.id))
    }) {
        Some(resource) => resource,
        None if admin.deployment_paths.contains_key(&id) => {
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
                requested_source: None,
                pending_mount_source: None,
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
            tokio::spawn(async move {
                drop(change_guard);
                let (_change, plan) = admin.after_preflight(admin.prepare_remount(&resource, true)).await;
                // Rename, retire, or another retry may have completed while the
                // deployment probe was waiting. Never overwrite that decision.
                if !admin
                    .records()
                    .await
                    .map_err(database_error)?
                    .iter()
                    .any(|saved| saved == &resource)
                {
                    return Err(ApiError::ServiceUnavailable("登记配置已变更，请重试".into()));
                }
                resource.desired_mounted = true;
                resource.unmount_pending = false;
                admin.save(&resource).await?;
                admin.mount_and_record(&mut resource, plan).await?;
                admin.start_baseline_if_mounted(&resource).await
            })
            .await
            .map_err(|error| ApiError::Internal(format!("remount Lustre filesystem: {error}")))??;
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
            if !mount_now {
                return Err(bad("新增文件系统必须立即挂载"));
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
    let name = lustre_filesystem_name(&source).unwrap_or(id.as_str()).to_owned();
    Ok((
        Registration {
            id,
            name,
            owner,
            path,
            source,
            requested_source: None,
            pending_mount_source: None,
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
    let mounts = read_mount_instances()?;
    Ok(mounts
        .keys()
        .map(|path| {
            // Keep occupied paths in the map even when no safe source can be used.
            let source = lifecycle_mount(path, &mounts)
                .ok()
                .flatten()
                .and_then(|entry| entry.source.clone());
            (path.clone(), source)
        })
        .collect())
}

#[derive(PartialEq, Eq)]
struct MountEntry {
    id: u64,
    parent_id: u64,
    stack: Vec<MountEntry>,
    read_only: bool,
    source: Option<String>,
    lustre_source: Option<String>,
}

impl MountEntry {
    fn is_stacked(&self) -> bool {
        !self.stack.is_empty()
    }

    fn layers(&self) -> impl Iterator<Item = &Self> {
        std::iter::once(self).chain(&self.stack)
    }

    fn visible_layer(&self, parent_id: Option<u64>) -> Option<&Self> {
        let mut roots = self.layers().filter(|entry| match parent_id {
            Some(parent) => entry.parent_id == parent,
            None => !self
                .layers()
                .any(|other| other.id == entry.parent_id && other.id != entry.id),
        });
        let mut current = roots.next()?;
        if roots.next().is_some() {
            return None;
        }
        for _ in 0..=self.stack.len() {
            let mut above = self
                .layers()
                .filter(|entry| entry.parent_id == current.id && entry.id != current.id);
            let Some(next) = above.next() else {
                return Some(current);
            };
            if above.next().is_some() {
                return None;
            }
            current = next;
        }
        None
    }
}

fn visible_exact_mount<'a>(path: &Path, mounts: &'a BTreeMap<PathBuf, MountEntry>) -> Option<&'a MountEntry> {
    if !path.is_absolute() {
        return None;
    }
    let target = mounts.get(path)?;
    let root_path = Path::new("/");
    let mut current = mounts.get(root_path)?.visible_layer(None)?;
    if path == root_path {
        return Some(current);
    }
    let ancestors: Vec<_> = path
        .ancestors()
        .skip(1)
        .filter_map(|ancestor| mounts.get(ancestor))
        .collect();
    for entry in ancestors.into_iter().rev().skip(1) {
        // A mount under a covered parent does not affect path traversal.
        // Follow only stacks attached to the currently visible mount.
        if entry.layers().any(|layer| layer.parent_id == current.id) {
            current = entry.visible_layer(Some(current.id))?;
        }
    }
    target.visible_layer(Some(current.id))
}

// Lifecycle operations require an unambiguous path all the way to the
// namespace root. An invisible record is unsafe, not an absent mount.
fn lifecycle_mount<'a>(
    path: &Path, mounts: &'a BTreeMap<PathBuf, MountEntry>,
) -> Result<Option<&'a MountEntry>, ApiError> {
    if path
        .ancestors()
        .filter_map(|ancestor| mounts.get(ancestor))
        .any(MountEntry::is_stacked)
    {
        return Err(bad("挂载路径存在叠挂，请核对实际挂载后重试"));
    }
    if !mounts.contains_key(path) {
        return Ok(None);
    }
    visible_exact_mount(path, mounts)
        .map(Some)
        .ok_or_else(|| bad("挂载路径已被覆盖，请核对实际挂载后重试"))
}

fn verified_new_mount<'a>(
    path: &Path, source: &str, mounts: &'a BTreeMap<PathBuf, MountEntry>,
) -> Result<Option<(u64, &'a str)>, ApiError> {
    let Some(entry) = lifecycle_mount(path, mounts)? else {
        return Ok(None);
    };
    let actual = entry
        .source
        .as_deref()
        .filter(|actual| verified_mount_source(source, actual))
        .ok_or_else(|| bad("实际挂载来源与注册配置不符"))?;
    Ok(Some((entry.id, actual)))
}

fn verify_registration_mount(resource: &Registration, attempt: Option<NewMountAttempt>) -> Result<(), ApiError> {
    let mounts = read_mount_instances()?;
    let current = verified_new_mount(&resource.path, &resource.source, &mounts)?;
    if current.is_some_and(|(id, _)| attempt.is_none_or(|attempt| attempt.mount_id == id)) {
        Ok(())
    } else {
        Err(bad("挂载在登记完成前已变化，请核对后重试"))
    }
}

fn rollback_mount_present(
    path: &Path, expected: Option<(u64, &str)>, mounts: &BTreeMap<PathBuf, MountEntry>,
) -> Result<bool, ApiError> {
    let Some(current) = lifecycle_mount(path, mounts)? else {
        return Ok(false);
    };
    if expected.is_some_and(|(id, source)| current.id == id && current.source.as_deref() == Some(source)) {
        Ok(true)
    } else {
        Err(bad("待清理的挂载已变化"))
    }
}

fn read_mount_instances() -> Result<BTreeMap<PathBuf, MountEntry>, ApiError> {
    let input = std::fs::read_to_string("/proc/self/mountinfo").map_err(system_error)?;
    Ok(parse_mount_instances(&input))
}

fn parse_mount_instances(input: &str) -> BTreeMap<PathBuf, MountEntry> {
    input
        .lines()
        .filter_map(|line| {
            let (left, right) = line.split_once(" - ")?;
            let mut fields = left.split_ascii_whitespace();
            let id = fields.next()?.parse().ok()?;
            let parent_id = fields.next()?.parse().ok()?;
            let root = fields.nth(1)?;
            let path = decode_mount_field(fields.next()?)?;
            let mount_flags = fields.next()?;
            let mut parts = right.split_ascii_whitespace();
            let is_lustre = parts.next()? == "lustre";
            let source = parts.next()?;
            let superblock_flags = parts.next()?;
            let read_only = |flags: &str| flags.split(',').any(|flag| flag == "ro");
            // A subtree bind can share the same source; register full roots only.
            let lustre_source = is_lustre.then(|| decode_mount_field(source)).flatten();
            let source = if root == "/" { lustre_source.clone() } else { None };
            Some((
                PathBuf::from(path),
                MountEntry {
                    id,
                    parent_id,
                    stack: Vec::new(),
                    read_only: read_only(mount_flags) || read_only(superblock_flags),
                    source,
                    lustre_source,
                },
            ))
        })
        .fold(
            BTreeMap::<PathBuf, MountEntry>::new(),
            |mut mounts, (path, mut mount)| {
                if let Some(mut previous) = mounts.remove(&path) {
                    mount.stack = std::mem::take(&mut previous.stack);
                    mount.stack.push(previous);
                }
                mounts.insert(path, mount);
                mounts
            },
        )
}

pub(crate) fn registered_mount_present(path: &Path, source: &str) -> Result<bool, ApiError> {
    Ok(lifecycle_mount(path, &read_mount_instances()?)?.and_then(|mount| mount.source.as_deref()) == Some(source))
}

fn mounted(resource: &Registration, mounts: &BTreeMap<PathBuf, Option<String>>) -> bool {
    mounts.get(&resource.path).and_then(Option::as_deref) == Some(resource.source.as_str())
}

async fn discard_new_mount(path: &Path, mount: Option<(u64, &str)>, created_directory: bool) {
    let cleanup = async {
        if rollback_mount_present(path, mount, &read_mount_instances()?)? {
            unmount(path).await?;
            if rollback_mount_present(path, mount, &read_mount_instances()?)? {
                return Err(bad("无法确认挂载清理结果，请重试"));
            }
        }
        if !created_directory {
            return Ok(());
        }
        match std::fs::remove_dir(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(system_error(error)),
        }
    }
    .await;
    if let Err(error) = cleanup {
        tracing::warn!(path = %path.display(), ?error, "could not clean up newly created Lustre mount");
    }
}

async fn prepare_mount_source(source: &str) -> Result<String, ApiError> {
    let nids: Vec<_> = configured_nids(source).collect();
    let resolved = tokio::time::timeout(
        NID_DIAGNOSTIC_WAIT,
        futures_util::future::try_join_all(nids.iter().map(|nid| resolve_mount_nid(nid))),
    )
    .await;
    let resolved = match resolved {
        Ok(Ok(nids)) => nids,
        Ok(Err(error)) => {
            tracing::warn!(%source, %error, "could not resolve a Lustre mount NID");
            return Err(bad("无法解析 MGS NID 中的主机名，请核对 NID 配置"));
        }
        Err(_) => return Err(ApiError::ServiceUnavailable("解析 MGS NID 中的主机名超时".into())),
    };

    let mut prepared = String::with_capacity(source.len());
    let mut tail = source;
    for (original, replacement) in nids.into_iter().zip(resolved) {
        let index = tail.find(original).expect("NID from the mount source");
        prepared.push_str(&tail[..index]);
        prepared.push_str(&replacement);
        tail = &tail[index + original.len()..];
    }
    prepared.push_str(tail);
    Ok(prepared)
}

async fn resolve_mount_nid(nid: &str) -> io::Result<String> {
    let (address, network) = nid.rsplit_once('@').expect("parsed NID");
    if let Some(ip) = parse_nid_ip(address) {
        return Ok(format!("{ip}@{network}"));
    }
    if parse_numeric_nid(address).is_some() {
        return Ok(nid.to_owned());
    }
    mount_nid_from_addresses(network, tokio::net::lookup_host((address, 0)).await?)
}

fn mount_nid_from_addresses(network: &str, mut addresses: impl Iterator<Item = SocketAddr>) -> io::Result<String> {
    let first = addresses
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "NID hostname has no IP address"))?;
    let ip = if first.is_ipv4() {
        first.ip()
    } else {
        addresses.find(|address| address.is_ipv4()).unwrap_or(first).ip()
    };
    Ok(format!("{ip}@{network}"))
}

fn verified_mount_source(expected: &str, actual: &str) -> bool {
    if expected == actual {
        return true;
    }
    if expected.rsplit_once(":/").map(|(_, path)| path) != actual.rsplit_once(":/").map(|(_, path)| path) {
        return false;
    }
    let expected: Vec<_> = configured_nids(expected).collect();
    let actual: Vec<_> = configured_nids(actual).collect();
    !expected.is_empty()
        && expected.len() == actual.len()
        && expected
            .into_iter()
            .zip(actual)
            .all(|(expected, observed)| matching_nid(expected, observed))
}

fn matching_nid(expected: &str, observed: &str) -> bool {
    if expected == observed {
        return true;
    }
    let (expected_address, expected_network) = expected.rsplit_once('@').expect("parsed NID");
    let (actual_address, actual_network) = observed.rsplit_once('@').expect("parsed NID");
    if normalized_network(expected_network) != normalized_network(actual_network) {
        return false;
    }
    expected_address == actual_address
        || parse_nid_ip(expected_address).is_some_and(|ip| parse_nid_ip(actual_address) == Some(ip))
        || parse_numeric_nid(expected_address).is_some_and(|number| parse_numeric_nid(actual_address) == Some(number))
}

fn parse_nid_ip(address: &str) -> Option<IpAddr> {
    address
        .strip_prefix('[')
        .and_then(|address| address.strip_suffix(']'))
        .unwrap_or(address)
        .parse()
        .ok()
}

fn parse_numeric_nid(address: &str) -> Option<u64> {
    address
        .strip_prefix("0x")
        .or_else(|| address.strip_prefix("0X"))
        .and_then(|hex| u64::from_str_radix(hex, 16).ok())
        .or_else(|| address.parse().ok())
}

fn normalized_network(network: &str) -> (&str, Option<u32>) {
    let kind = network.trim_end_matches(|character: char| character.is_ascii_digit());
    let number = &network[kind.len()..];
    (
        kind,
        if number.is_empty() {
            Some(0)
        } else {
            number.parse().ok()
        },
    )
}

fn lustre_filesystem_name(source: &str) -> Option<&str> {
    source
        .rsplit_once(":/")?
        .1
        .split('/')
        .next()
        .filter(|name| !name.is_empty())
}

fn configured_nids(source: &str) -> impl Iterator<Item = &str> {
    let mut remaining = source.rsplit_once(":/").map_or("", |(nids, _)| nids);
    std::iter::from_fn(move || {
        let at = remaining.find('@')?;
        // A separator follows the network name. The address can itself contain
        // colons, including in a non-bracketed IPv6 NID.
        let separator = remaining[at + 1..].find([',', ':']).map(|index| at + 1 + index);
        let (nid, next) = separator.map_or((remaining, ""), |index| (&remaining[..index], &remaining[index + 1..]));
        remaining = next;
        Some(nid)
    })
}

#[derive(Debug, thiserror::Error)]
enum MountCommandFailure {
    #[error("command timed out")]
    Timeout,
    #[error("command exited with status {0}")]
    Exit(i32),
    #[error("command was terminated by a signal")]
    Signaled,
    #[error("command I/O failed: {0}")]
    Io(#[source] io::Error),
}

async fn read_mount_diagnostic(
    mut stream: impl tokio::io::AsyncRead + Unpin, diagnostic: &mut Vec<u8>,
) -> io::Result<()> {
    let mut buffer = [0; 1024];
    loop {
        let count = stream.read(&mut buffer).await?;
        if count == 0 {
            return Ok(());
        }
        let retained = count.min(MAX_COMMAND_DIAGNOSTIC_BYTES - diagnostic.len());
        diagnostic.extend_from_slice(&buffer[..retained]);
    }
}

async fn run_mount_diagnostic_command(
    mut command: Command, operation: &'static str, target: &str, wait: Duration,
) -> Result<(), MountCommandFailure> {
    use nix::{
        errno::Errno,
        sys::signal::{Signal, killpg},
        unistd::Pid,
    };

    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .process_group(0)
        .spawn()
        .map_err(|error| {
            tracing::warn!(operation, target, %error, "could not start Lustre command");
            MountCommandFailure::Io(error)
        })?;
    let group = child.id().map(|pid| Pid::from_raw(pid as i32));
    let stdout = child.stdout.take().expect("stdout was piped");
    let stderr = child.stderr.take().expect("stderr was piped");
    let mut stdout_diagnostic = Vec::new();
    let mut stderr_diagnostic = Vec::new();
    let output = tokio::time::timeout(wait, async {
        tokio::try_join!(
            child.wait(),
            read_mount_diagnostic(stdout, &mut stdout_diagnostic),
            read_mount_diagnostic(stderr, &mut stderr_diagnostic),
        )
    })
    .await;
    if !matches!(output, Ok(Ok(_)))
        && let Some(group) = group
        && let Err(error) = killpg(group, Signal::SIGKILL)
        && error != Errno::ESRCH
    {
        tracing::warn!(operation, target, %error, "could not stop Lustre command group");
    }
    let failure = match output {
        Ok(Ok((status, (), ()))) if status.success() => return Ok(()),
        Ok(Ok((status, (), ()))) => status
            .code()
            .map_or(MountCommandFailure::Signaled, MountCommandFailure::Exit),
        Ok(Err(error)) => MountCommandFailure::Io(error),
        Err(_) => MountCommandFailure::Timeout,
    };
    let exit_code = match &failure {
        MountCommandFailure::Exit(code) => Some(*code),
        _ => None,
    };
    let io_error = match &failure {
        MountCommandFailure::Io(error) => Some(error),
        _ => None,
    };
    tracing::warn!(operation, target, ?failure, ?exit_code, ?io_error,
        stdout = %String::from_utf8_lossy(&stdout_diagnostic),
        stderr = %String::from_utf8_lossy(&stderr_diagnostic), "Lustre command failed");
    Err(failure)
}

async fn ping_nid(nid: String, wait: Duration) -> Result<(), MountCommandFailure> {
    let deadline = Instant::now() + wait;
    let source = match tokio::time::timeout_at(deadline, resolve_mount_nid(&nid)).await {
        Ok(Ok(source)) => source,
        Ok(Err(error)) => {
            tracing::warn!(%nid, %error, "could not resolve a Lustre probe NID");
            return Err(MountCommandFailure::Io(error));
        }
        Err(_) => return Err(MountCommandFailure::Timeout),
    };
    let mut command = Command::new("/usr/sbin/lctl");
    command.arg("ping").arg(&source);
    match run_mount_diagnostic_command(
        command,
        "ping",
        &source,
        deadline.saturating_duration_since(Instant::now()),
    )
    .await
    {
        Err(MountCommandFailure::Exit(code)) if code == nix::errno::Errno::ETIMEDOUT as i32 => {
            Err(MountCommandFailure::Timeout)
        }
        result => result,
    }
}

fn nid_error(nid: &str, failure: &MountCommandFailure) -> ApiError {
    match failure {
        MountCommandFailure::Timeout => ApiError::ServiceUnavailable(format!("连接文件系统 NID 超时：{nid}")),
        MountCommandFailure::Exit(_) => bad(&format!("连接文件系统 NID 失败：{nid}，未能确认 LNet 可达")),
        MountCommandFailure::Signaled | MountCommandFailure::Io(_) => {
            ApiError::ServiceUnavailable(format!("无法完成文件系统 NID 探测：{nid}"))
        }
    }
}

async fn diagnose_mount_failure(source: &str, failure: MountCommandFailure) -> ApiError {
    let filesystem = lustre_filesystem_name(source).unwrap_or(source);
    // Local execution failures cannot be diagnosed with network reachability.
    if matches!(failure, MountCommandFailure::Io(_) | MountCommandFailure::Signaled) {
        return ApiError::ServiceUnavailable(format!(
            "Lustre 文件系统 {filesystem} 挂载失败。请检查本机 Lustre 客户端服务。"
        ));
    }
    let (probes, complete) = probe_configured_nids(source, NID_DIAGNOSTIC_WAIT, ping_nid).await;
    mount_failure_message(filesystem, &failure, &probes, complete)
}

async fn probe_configured_nids<Probe>(
    source: &str, budget: Duration, mut ping: impl FnMut(String, Duration) -> Probe,
) -> (Vec<Result<(), MountCommandFailure>>, bool)
where
    Probe: std::future::Future<Output = Result<(), MountCommandFailure>>,
{
    let nids: Vec<_> = configured_nids(source).map(str::to_owned).collect();
    let batches = nids.len().div_ceil(NID_PROBE_CONCURRENCY);
    let deadline = Instant::now() + budget;
    let mut results = Vec::new();
    let complete = tokio::time::timeout_at(deadline, async {
        for (index, batch) in nids.chunks(NID_PROBE_CONCURRENCY).enumerate() {
            // Reserve time for later batches, and pass any time an earlier
            // batch did not use to the remaining NIDs.
            let wait = deadline.saturating_duration_since(Instant::now()) / (batches - index) as u32;
            let mut probes =
                stream::iter(batch.iter().cloned().map(|nid| ping(nid, wait))).buffer_unordered(NID_PROBE_CONCURRENCY);
            while let Some(result) = probes.next().await {
                let reachable = result.is_ok();
                results.push(result);
                if reachable {
                    return;
                }
            }
        }
    })
    .await
    .is_ok();
    (results, complete)
}

fn mount_failure_message(
    filesystem: &str, failure: &MountCommandFailure, probes: &[Result<(), MountCommandFailure>], checked_all: bool,
) -> ApiError {
    if probes.iter().any(Result::is_ok) {
        let message = format!("Lustre 文件系统 {filesystem} 挂载失败。请核对文件系统名称，并确认 MGS 服务状态。");
        return if matches!(failure, MountCommandFailure::Timeout) {
            ApiError::ServiceUnavailable(message)
        } else {
            bad(&message)
        };
    }

    if checked_all
        && !probes.is_empty()
        && probes.iter().all(|result| match result {
            Err(MountCommandFailure::Timeout) => true,
            Err(MountCommandFailure::Exit(code)) => matches!(
                nix::errno::Errno::from_raw(*code),
                nix::errno::Errno::EHOSTUNREACH | nix::errno::Errno::ENETUNREACH | nix::errno::Errno::EHOSTDOWN
            ),
            _ => false,
        })
    {
        let message = format!("Lustre 文件系统 {filesystem} 挂载失败，MGS NID 不可达。");
        if probes
            .iter()
            .any(|result| matches!(result, Err(MountCommandFailure::Timeout)))
        {
            return ApiError::ServiceUnavailable(message);
        }
        return bad(&message);
    }

    ApiError::ServiceUnavailable(format!(
        "Lustre 文件系统 {filesystem} 挂载失败。无法确认 MGS NID 是否可达。"
    ))
}

async fn unmount(path: &Path) -> Result<(), ApiError> {
    let mut command = Command::new("/usr/bin/umount");
    command.args(["--no-canonicalize", "--"]).arg(path);
    run_mount_diagnostic_command(command, "umount", &path.to_string_lossy(), MOUNT_WAIT)
        .await
        .map_err(|failure| match failure {
            MountCommandFailure::Exit(_) => bad("卸载失败，请检查挂载点是否仍在使用"),
            MountCommandFailure::Timeout => ApiError::ServiceUnavailable("卸载超时，请核对挂载状态后重试".into()),
            MountCommandFailure::Io(_) | MountCommandFailure::Signaled => {
                ApiError::ServiceUnavailable("无法完成卸载，请检查本机卸载服务后重试".into())
            }
        })
}

fn bad(message: &str) -> ApiError {
    ApiError::BadRequest(message.into())
}

fn database_error(error: sqlx::Error) -> ApiError {
    ApiError::Database(error)
}

fn system_error(error: std::io::Error) -> ApiError {
    ApiError::ServiceUnavailable(format!("本机挂载服务失败：{error}"))
}

#[cfg(test)]
impl ResourceAdministration {
    // Seed an existing managed registration for tests that do not require a live Lustre server.
    pub(crate) async fn seed_managed_registration(&self, request: serde_json::Value) -> serde_json::Value {
        let request = serde_json::from_value(request).unwrap();
        let id = FileSystemId::new("pending").unwrap();
        let (mut resource, cluster_name, _) = registration(self, id, request).unwrap();
        resource.desired_mounted = false;
        let mut tx = self.app.entry_store.pool().begin().await.unwrap();
        let config = self.claim_filesystem_id(&mut resource, &mut tx).await.unwrap();
        let cluster = self
            .assign_cluster(&resource.id, cluster_name, false, &mut tx)
            .await
            .unwrap();
        self.write_registration(&resource, &mut *tx).await.unwrap();
        tx.commit().await.unwrap();
        self.enable_runtime(&resource, config);
        self.observations.management_changed(Some(resource.id.clone()));
        self.observations.refresh(Some(&resource.id)).await.unwrap();
        serde_json::to_value(RegistrationView {
            registration: resource,
            mounted: Some(false),
            cluster: Some(cluster),
        })
        .unwrap()
    }
}

#[cfg(test)]
mod mount_diagnostic_tests {
    use super::*;

    #[test]
    fn exact_mount_visibility_requires_the_current_parent_chain() {
        let mounts = parse_mount_instances(concat!(
            "1 0 0:1 / / rw - tmpfs tmpfs rw\n",
            "2 1 0:2 / /srv/top rw - ext4 /dev/data rw\n",
            "3 2 0:3 / /srv/top/healthy rw - lustre mgs@tcp:/test ro,flock\n",
            "4 1 0:4 / /srv/top/hidden rw - lustre mgs@tcp:/test rw\n",
            "5 4 0:5 / /srv/top/hidden/child ro - lustre mgs@tcp:/test rw\n",
            "6 1 0:6 / /stacked rw - tmpfs tmpfs rw\n",
            "7 6 0:7 / /stacked rw - tmpfs tmpfs rw\n",
            "8 7 0:8 / /stacked/data rw - lustre mgs@tcp:/test rw\n",
            "9 1 0:9 / /mnt/ro ro - lustre mgs@tcp:/test rw\n",
            "10 6 0:10 / /stacked/data rw - lustre hidden@tcp:/test rw\n",
            "11 6 0:11 / /stacked/hidden rw - lustre hidden@tcp:/test rw\n",
            "12 1 0:12 / /ambiguous rw - tmpfs tmpfs rw\n",
            "13 1 0:13 / /ambiguous rw - tmpfs tmpfs rw\n",
            "14 6 0:14 / /stacked/gap rw - tmpfs tmpfs rw\n",
            "15 7 0:15 / /stacked/gap/child rw - lustre mgs@tcp:/test rw\n",
        ));
        let visible = visible_exact_mount(Path::new("/srv/top/healthy"), &mounts).unwrap();
        assert_eq!(visible.id, 3);
        assert!(visible.read_only);
        assert!(visible_exact_mount(Path::new("/mnt/ro"), &mounts).unwrap().read_only);
        assert_eq!(visible_exact_mount(Path::new("/stacked"), &mounts).unwrap().id, 7);
        assert_eq!(visible_exact_mount(Path::new("/stacked/data"), &mounts).unwrap().id, 8);
        assert_eq!(
            visible_exact_mount(Path::new("/stacked/gap/child"), &mounts)
                .unwrap()
                .id,
            15
        );
        for path in [
            "/srv/top/hidden",
            "/srv/top/hidden/child",
            "/stacked/hidden",
            "/ambiguous",
            "/srv/top/healthy/alias",
        ] {
            assert!(visible_exact_mount(Path::new(path), &mounts).is_none(), "{path}");
        }
    }

    #[test]
    fn lifecycle_checks_reject_both_stack_orders_and_covered_children() {
        let root = "1 0 0:1 / / rw - tmpfs tmpfs rw\n";
        let a = "2 1 0:2 / /managed/fs rw - lustre a@tcp:/test rw\n";
        let b = "3 2 0:3 / /managed/fs rw - lustre b@tcp:/test rw\n";
        let path = Path::new("/managed/fs");
        for table in [
            format!("{root}{a}{b}"),
            format!("{root}{b}{a}"),
            format!("{root}{a}4 1 0:4 / /managed rw - tmpfs tmpfs rw\n"),
        ] {
            let mounts = parse_mount_instances(&table);
            assert!(lifecycle_mount(path, &mounts).is_err());
            assert!(verified_new_mount(path, "a@tcp:/test", &mounts).is_err());
            assert!(rollback_mount_present(path, Some((2, "a@tcp:/test")), &mounts).is_err());
        }
        assert_eq!(
            lifecycle_mount(path, &parse_mount_instances(&format!("{root}{a}")))
                .unwrap()
                .unwrap()
                .id,
            2
        );
        let visible = parse_mount_instances(&format!("{root}{a}"));
        assert_eq!(
            verified_new_mount(path, "a@tcp:/test", &visible).unwrap(),
            Some((2, "a@tcp:/test"))
        );
        assert!(rollback_mount_present(path, Some((2, "a@tcp:/test")), &visible).unwrap());
        assert!(rollback_mount_present(path, Some((9, "a@tcp:/test")), &visible).is_err());
        assert!(rollback_mount_present(path, None, &visible).is_err());
        let absent = parse_mount_instances(root);
        assert!(lifecycle_mount(path, &absent).unwrap().is_none());
        assert!(!rollback_mount_present(path, Some((2, "a@tcp:/test")), &absent).unwrap());
    }

    #[test]
    fn identifies_mount_targets_with_multiple_instances() {
        let mounts = parse_mount_instances(concat!(
            "10 1 0:1 / /mnt/a rw - lustre mgs@tcp:/test rw,flock\n",
            "11 10 0:2 / /mnt/a rw - lustre other@tcp:/test rw,flock\n",
            "12 1 0:3 / /mnt/b rw - lustre mgs@tcp:/test rw,flock",
        ));
        assert!(mounts[Path::new("/mnt/a")].is_stacked());
        assert!(!mounts[Path::new("/mnt/b")].is_stacked());
    }

    #[tokio::test]
    async fn prepares_hostnames_before_mount_and_verifies_the_numeric_source() {
        let source = "localhost@tcp0,192.0.2.2@tcp:[2001:0db8::1]@tcp:/testfs";
        let prepared = prepare_mount_source(source).await.unwrap();
        assert_eq!(prepared, "127.0.0.1@tcp0,192.0.2.2@tcp:2001:db8::1@tcp:/testfs");
        assert!(verified_mount_source(
            &prepared,
            "127.0.0.1@tcp,192.0.2.2@tcp:2001:db8::1@tcp:/testfs"
        ));
        assert!(!verified_mount_source(
            &prepared,
            "192.0.2.9@tcp,192.0.2.2@tcp:2001:db8::1@tcp:/testfs"
        ));
        assert!(!verified_mount_source(
            &prepared,
            "127.0.0.1@tcp,192.0.2.2@tcp:2001:db8::1@tcp:/otherfs"
        ));
    }

    #[test]
    fn aaaa_only_resolution_produces_a_bare_ipv6_mount_nid() {
        let addresses = ["[2001:db8::8]:0".parse().unwrap()];
        assert_eq!(
            mount_nid_from_addresses("tcp", addresses.into_iter()).unwrap(),
            "2001:db8::8@tcp"
        );
    }

    #[tokio::test]
    #[ignore = "requires isolated MariaDB"]
    async fn unavailable_deployment_mount_blocks_same_cluster_add_and_hides_old_capacity() {
        use axum_test::TestServer;
        use serde_json::{Value, json};

        let entries = EntryStore::connect(&std::env::var("RBH_TEST_DATABASE_URL").unwrap())
            .await
            .unwrap();
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("deployment-link");
        let id = FileSystemId::new("changed-deployment-link").unwrap();
        let config = FileSystemConfig {
            id: id.clone(),
            backend: BackendKind::Lustre,
            mount_path: path.clone(),
            capabilities: BackendCapabilities::default(),
        };
        let observer = uuid::Uuid::new_v4().simple().to_string();
        let observations = ResourceObservations::new(entries.pool().clone(), observer.clone(), vec![config.clone()]);
        let mut app = crate::handlers::scoped_api_tests::state_without_database_connection();
        app.entry_store = entries.clone();
        let admin = ResourceAdministration::new(
            app,
            observations.clone(),
            observer.clone(),
            Some(root.path().canonicalize().unwrap()),
        )
        .unwrap();
        entries.register_filesystem(&config).await.unwrap();
        admin
            .configure_deployment_clusters(&[(id.clone(), "test-cluster".to_owned())].into())
            .await
            .unwrap();

        let server = TestServer::new(
            admin
                .clone()
                .routes(PolicyWriters::trusted_gateway())
                .layer(Extension(ConsoleGateway)),
        )
        .unwrap();
        let add = server
            .post("/api/filesystems/management")
            .json(&json!({
                "clusterName": "test-cluster",
                "mount": { "type": "managed", "filesystem": "testfs", "mgsNids": "192.0.2.2@tcp" },
            }))
            .await;
        add.assert_status(StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            add.json::<Value>()["error"],
            "无法确认集群内已部署的 Lustre 文件系统，请待挂载恢复后重试"
        );
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);

        // The new symlink points at a local directory, while the previous
        // Lustre mount is still visible in the fixture mount table.
        std::os::unix::fs::symlink(root.path(), &path).unwrap();
        let mut resource = serde_json::to_value(observations.get(&id).await.unwrap().unwrap()).unwrap();
        resource["mountStatus"] = json!("mounted");
        resource["collectionStatus"] = json!("collected");
        resource["mount"] = json!({"source": "192.0.2.1@tcp:/testfs", "mountInfoId": 601, "readOnly": false});
        resource["capacity"] = json!({
            "status": "collected", "attemptedAt": 123, "sample": {
                "observedAt": 123, "totalBytes": 100, "usedBytes": 40, "availableBytes": 60, "usedRatio": 0.4
            }
        });
        sqlx::query("INSERT INTO filesystem_resource_snapshots (observer_id, filesystem_id, observed_at, observation) VALUES (?, ?, 123, ?)")
            .bind(observer.as_bytes())
            .bind(id.as_str())
            .bind(Stored(json!({
                "config": config,
                "resource": resource,
                "boot_id": null,
                "history": {"mount_id": null, "filesystem": null, "pools": {}}
            })))
            .execute(entries.pool()).await.unwrap();
        let view = observations.get(&id).await.unwrap().unwrap();
        assert_eq!(
            serde_json::to_value(&view).unwrap()["capacity"]["sample"]["totalBytes"],
            100
        );
        // Depending on the hidden mount, mountinfo can contain even an
        // exact path that is not visible through the current parent mount.
        for previous_path in [Path::new("/mnt/previous-lustre"), path.as_path()] {
            let mut view = observations.get(&id).await.unwrap().unwrap();
            let mounts = parse_mount_instances(&format!(
                "601 1 0:1 / {} rw - lustre 192.0.2.1@tcp:/testfs rw",
                previous_path.display()
            ));
            admin
                .apply_mount_instances(std::slice::from_mut(&mut view), &mounts)
                .await;
            let view = serde_json::to_value(view).unwrap();
            assert_eq!(view["mountStatus"], "abnormal");
            assert_eq!(view["reason"], "not_a_lustre_mount");
            assert!(view["capacity"]["sample"].is_null());
        }

        // In a namespace with an exact, visible Lustre root at this path,
        // prove that capacity survives even when every lookup slot is busy.
        let _saturated = admin
            .inventory_mount_lookups
            .clone()
            .acquire_many_owned(INVENTORY_MOUNT_LOOKUP_CONCURRENCY as u32)
            .await
            .unwrap();
        let visible = parse_mount_instances(&format!(
            concat!(
                "1 0 0:1 / / rw - tmpfs tmpfs rw\n",
                "2 1 0:2 / {parent} rw - tmpfs tmpfs rw\n",
                "3 2 0:3 / {parent} rw - tmpfs tmpfs rw\n",
                "601 3 0:4 / {path} rw - lustre 192.0.2.1@tcp:/testfs rw\n",
                "602 2 0:5 / {path} rw - lustre 192.0.2.9@tcp:/unrelated rw"
            ),
            parent = path.parent().unwrap().display(),
            path = path.display(),
        ));
        let mut view = observations.get(&id).await.unwrap().unwrap();
        admin
            .apply_mount_instances(std::slice::from_mut(&mut view), &visible)
            .await;
        let view = serde_json::to_value(view).unwrap();
        assert_eq!(view["mountStatus"], "mounted");
        assert_eq!(view["capacity"]["sample"]["totalBytes"], 100);
    }

    #[test]
    fn recognizes_multiple_nids_and_ipv6() {
        let source = "192.0.2.1@tcp,192.0.2.2@tcp:[2001:db8::1]@tcp:2001:db8::2@tcp:/testfs";
        assert_eq!(lustre_filesystem_name(source), Some("testfs"));
        assert_eq!(
            configured_nids(source).collect::<Vec<_>>(),
            ["192.0.2.1@tcp", "192.0.2.2@tcp", "[2001:db8::1]@tcp", "2001:db8::2@tcp"]
        );
    }

    #[test]
    fn distinguishes_mount_failures_by_nid_reachability() {
        let responsive = mount_failure_message(
            "testfs",
            &MountCommandFailure::Timeout,
            &[Err(MountCommandFailure::Timeout), Ok(())],
            true,
        );
        assert!(matches!(responsive, ApiError::ServiceUnavailable(message)
            if message == "Lustre 文件系统 testfs 挂载失败。请核对文件系统名称，并确认 MGS 服务状态。"));
        let unreachable = mount_failure_message(
            "testfs",
            &MountCommandFailure::Exit(32),
            &[Err(MountCommandFailure::Timeout), Err(MountCommandFailure::Exit(113))],
            true,
        );
        assert!(matches!(unreachable, ApiError::ServiceUnavailable(message)
            if message == "Lustre 文件系统 testfs 挂载失败，MGS NID 不可达。"));
        let inconclusive = mount_failure_message(
            "testfs",
            &MountCommandFailure::Timeout,
            &[Err(MountCommandFailure::Exit(nix::errno::Errno::EINVAL as i32))],
            true,
        );
        assert!(matches!(inconclusive, ApiError::ServiceUnavailable(message)
            if message == "Lustre 文件系统 testfs 挂载失败。无法确认 MGS NID 是否可达。"));
    }

    #[tokio::test]
    async fn connection_probe_checks_nids_after_the_first_batch() {
        use std::cell::Cell;

        let in_flight = Cell::new(0);
        let high_water = Cell::new(0);
        let (probes, complete) = probe_configured_nids(
            "a@tcp,b@tcp,c@tcp,d@tcp,e@tcp:/testfs",
            Duration::from_secs(10),
            |nid, wait| {
                let in_flight = &in_flight;
                let high_water = &high_water;
                async move {
                    if nid == "e@tcp" {
                        assert!(wait > Duration::from_secs(5));
                    }
                    in_flight.set(in_flight.get() + 1);
                    high_water.set(high_water.get().max(in_flight.get()));
                    tokio::task::yield_now().await;
                    in_flight.set(in_flight.get() - 1);
                    if nid == "e@tcp" {
                        Ok(())
                    } else {
                        Err(MountCommandFailure::Timeout)
                    }
                }
            },
        )
        .await;
        assert!(complete);
        assert_eq!(high_water.get(), 4);
        assert!(probes.last().unwrap().is_ok());
    }

    #[tokio::test]
    #[ignore = "requires isolated MariaDB"]
    async fn interrupted_registration_reconciles_its_private_directory_before_retry() {
        let entries = EntryStore::connect(&std::env::var("RBH_TEST_DATABASE_URL").unwrap())
            .await
            .unwrap();
        let root = tempfile::tempdir().unwrap();
        let observer = uuid::Uuid::new_v4().to_string();
        let make_admin = || {
            let mut app = crate::handlers::scoped_api_tests::state_without_database_connection();
            app.entry_store = entries.clone();
            let observations = ResourceObservations::new(entries.pool().clone(), observer.clone(), vec![]);
            ResourceAdministration::new(
                app,
                observations,
                observer.clone(),
                Some(root.path().canonicalize().unwrap()),
            )
            .unwrap()
        };
        let admin = make_admin();
        let request = serde_json::from_value(serde_json::json!({
            "clusterName":"test","mount":{"type":"managed","filesystem":"testfs","mgsNids":"192.0.2.1@tcp"}
        }))
        .unwrap();
        let (resource, cluster, _) = registration(&admin, FileSystemId::new("pending").unwrap(), request).unwrap();
        // Crash after mkdir but before publishing its device/inode. Only the
        // allocating row survives. Recovery cannot infer ownership from the UUID path.
        let mut allocating = admin
            .reserve_mount_directory(&resource, &cluster, resource.source.clone())
            .await
            .unwrap();
        assert!(!resource.path.exists());
        assert!(admin.require_unreserved_mount_source(&resource.source).await.is_err());
        allocating.create_directory().unwrap();
        drop(allocating);
        drop(admin);
        let admin = make_admin();
        admin.restore().await.unwrap();
        assert!(resource.path.is_dir());
        assert!(admin.require_unreserved_mount_source(&resource.source).await.is_err());

        // After the operator confirms and removes the directory, the next
        // startup releases the row. A later successful attempt records ownership.
        std::fs::remove_dir(&resource.path).unwrap();
        admin.restore().await.unwrap();
        admin.require_unreserved_mount_source(&resource.source).await.unwrap();
        let owned = admin
            .begin_mount_attempt(&resource, &cluster, resource.source.clone())
            .await
            .unwrap();
        drop(admin);
        let restarted = make_admin();

        // A replacement at the path is outside this attempt's ownership. Keep it and
        // reserve the cluster/filesystem even if a retry supplies another HA NID.
        let original = root.path().join("original");
        std::fs::rename(&resource.path, &original).unwrap();
        let mut initial = resource.clone();
        let identity = Some(owned.directory_identity().unwrap());
        let missing = restarted
            .mount(&mut initial, &owned.prepared_source, false, identity)
            .await;
        assert!(matches!(missing, Err(ApiError::BadRequest(message)) if message == "待核对的挂载目录已不存在"));
        assert!(!resource.path.exists());
        std::fs::create_dir(&resource.path).unwrap();
        let replaced = restarted
            .mount(&mut initial, &owned.prepared_source, false, identity)
            .await;
        assert!(matches!(replaced, Err(ApiError::BadRequest(message)) if message == "待核对的挂载目录已被替换"));
        restarted.restore().await.unwrap();
        let mut retry = resource.clone();
        retry.path = root.path().join("new");
        retry.source = "192.0.2.2@tcp:/testfs".to_owned();
        assert!(
            restarted
                .recover_mount_attempts(Some((&cluster, &retry, &retry.source)))
                .await
                .unwrap()
        );
        assert!(
            restarted
                .recover_mount_attempts(Some(("different-cluster", &retry, "192.0.2.1@tcp0:/testfs")))
                .await
                .unwrap()
        );
        assert!(
            restarted
                .require_unreserved_mount_source("192.0.2.1@tcp0:/testfs")
                .await
                .is_err()
        );
        assert!(resource.path.is_dir());

        std::fs::remove_dir(&resource.path).unwrap();
        std::fs::rename(original, &resource.path).unwrap();
        restarted.restore().await.unwrap();
        assert!(!resource.path.exists());
        assert!(
            !restarted
                .recover_mount_attempts(Some((&cluster, &retry, &retry.source)))
                .await
                .unwrap()
        );
        assert!(restarted.records().await.unwrap().is_empty());
    }

    #[tokio::test]
    #[ignore = "requires isolated MariaDB"]
    async fn registration_confirmation_waits_for_the_original_transaction() {
        let pool = sqlx::MySqlPool::connect(&std::env::var("RBH_TEST_DATABASE_URL").unwrap())
            .await
            .unwrap();
        let observer = uuid::Uuid::new_v4();
        let id = FileSystemId::new("commit-confirmation").unwrap();

        for commit in [false, true] {
            let mut tx = pool.begin().await.unwrap();
            sqlx::query(
                "INSERT INTO console_lustre_resources (observer_id, filesystem_id, metadata) VALUES (?, ?, '{}')",
            )
            .bind(observer.as_bytes().as_slice())
            .bind(id.as_str())
            .execute(&mut *tx)
            .await
            .unwrap();

            let confirming = confirm_registration_commit(&pool, observer.as_bytes(), &id);
            tokio::pin!(confirming);
            assert!(
                tokio::time::timeout(Duration::from_millis(100), &mut confirming)
                    .await
                    .is_err()
            );
            if commit {
                tx.commit().await.unwrap();
            } else {
                tx.rollback().await.unwrap();
            }
            assert_eq!(confirming.await.unwrap(), commit);
        }

        sqlx::query("DELETE FROM console_lustre_resources WHERE observer_id = ? AND filesystem_id = ?")
            .bind(observer.as_bytes().as_slice())
            .bind(id.as_str())
            .execute(&pool)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn bounds_a_hung_command_and_reports_a_plain_exit_separately() {
        let mut stalled = Command::new("/bin/sh");
        stalled.args(["-c", "printf 'internal diagnostic' >&2; sleep 60"]);
        assert!(matches!(
            run_mount_diagnostic_command(stalled, "test", "fixture", Duration::from_millis(200)).await,
            Err(MountCommandFailure::Timeout)
        ));
        let mut exited = Command::new("/bin/sh");
        exited.args(["-c", "printf 'internal diagnostic' >&2; exit 32"]);
        assert!(matches!(
            run_mount_diagnostic_command(exited, "test", "fixture", Duration::from_secs(2)).await,
            Err(MountCommandFailure::Exit(32))
        ));
    }
}
