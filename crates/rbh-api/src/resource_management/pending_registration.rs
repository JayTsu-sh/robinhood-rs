use super::*;

#[derive(Serialize, Deserialize)]
pub(super) struct PendingRegistration {
    pub(super) id: String,
    path: PathBuf,
    cluster_name: String,
    requested_source: String,
    pub(super) prepared_source: String,
    boot_id: String,
    mount_namespace: u64,
    // None is a committed allocation intent. The path alone never proves ownership.
    directory: Option<DirectoryIdentity>,
    verified: Option<(MountInstance, String)>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct DirectoryIdentity {
    device: u64,
    inode: u64,
}

impl DirectoryIdentity {
    fn matches(&self, metadata: &std::fs::Metadata) -> bool {
        metadata.is_dir() && self.device == metadata.dev() && self.inode == metadata.ino()
    }

    pub(super) fn check_path(&self, path: &Path) -> Result<(), ApiError> {
        match std::fs::symlink_metadata(path) {
            Ok(metadata) if self.matches(&metadata) => Ok(()),
            Ok(_) => Err(bad("待核对的挂载目录已被替换")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Err(bad("待核对的挂载目录已不存在")),
            Err(error) => Err(system_error(error)),
        }
    }
}

impl PendingRegistration {
    pub(super) fn directory_identity(&self) -> Result<&DirectoryIdentity, ApiError> {
        self.directory
            .as_ref()
            .ok_or_else(|| bad("挂载目录归属尚未确认，请人工核对"))
    }

    fn claims_source(&self, source: &str) -> bool {
        verified_mount_source(&self.prepared_source, source)
            || self
                .verified
                .as_ref()
                .is_some_and(|(_, observed)| verified_mount_source(observed, source))
    }

    fn conflicts(&self, cluster: &str, resource: &Registration, prepared: &str) -> bool {
        self.path == resource.path
            || self.requested_source == resource.source
            || self.claims_source(prepared)
            || (self.cluster_name == cluster
                && lustre_filesystem_name(&self.requested_source) == lustre_filesystem_name(&resource.source))
    }
}

impl ResourceAdministration {
    pub(super) async fn begin_mount_attempt(
        &self, resource: &Registration, cluster_name: &str, prepared_source: String,
    ) -> Result<PendingRegistration, ApiError> {
        let mut pending = self
            .reserve_mount_directory(resource, cluster_name, prepared_source)
            .await?;
        let allocation = async {
            pending.create_directory()?;
            self.update_mount_attempt(&pending).await
        }
        .await;
        if let Err(error) = allocation {
            // A failed write may have committed. Recovery reloads the durable
            // identity before deciding whether it can remove the directory.
            self.recover_failed_attempt(&pending).await;
            return Err(error);
        }
        Ok(pending)
    }

    pub(super) async fn reserve_mount_directory(
        &self, resource: &Registration, cluster_name: &str, prepared_source: String,
    ) -> Result<PendingRegistration, ApiError> {
        let path = self.mount_path(&resource.id, Some(resource.path.clone()))?;
        if self
            .recover_mount_attempts(Some((cluster_name, resource, &prepared_source)))
            .await
            .map_err(database_error)?
        {
            return Err(ApiError::ServiceUnavailable(
                "上一次挂载尚待核对，请检查守护进程日志".into(),
            ));
        }
        // A fresh, private child is our ownership boundary. Never adopt an existing directory.
        let (boot_id, mount_namespace) = current_namespace()?;
        if lifecycle_mount(&path, &read_mount_instances()?)?.is_some() {
            return Err(bad("挂载路径已占用"));
        }
        let pending = PendingRegistration {
            id: uuid::Uuid::new_v4().to_string(),
            path,
            cluster_name: cluster_name.to_owned(),
            requested_source: resource.source.clone(),
            prepared_source,
            boot_id,
            mount_namespace,
            directory: None,
            verified: None,
        };
        sqlx::query("INSERT INTO console_lustre_mount_attempts (observer_id, attempt_id, metadata) VALUES (?, ?, ?)")
            .bind(self.observer.as_bytes())
            .bind(&pending.id)
            .bind(Stored(&pending))
            .execute(self.app.entry_store.pool())
            .await
            .map_err(database_error)?;
        Ok(pending)
    }

    pub(super) async fn record_mount_instance(
        &self, pending: &mut PendingRegistration, resource: &Registration, attempt: NewMountAttempt,
    ) -> Result<(), ApiError> {
        pending.verified = Some((mount_instance(attempt.mount_id)?, resource.source.clone()));
        self.update_mount_attempt(pending).await
    }

    async fn update_mount_attempt(&self, pending: &PendingRegistration) -> Result<(), ApiError> {
        let result = sqlx::query(
            "UPDATE console_lustre_mount_attempts SET metadata = ? WHERE observer_id = ? AND attempt_id = ?",
        )
        .bind(Stored(pending))
        .bind(self.observer.as_bytes())
        .bind(&pending.id)
        .execute(self.app.entry_store.pool())
        .await
        .map_err(database_error)?;
        if result.rows_affected() != 1 {
            return Err(ApiError::Internal("挂载恢复记录已丢失".into()));
        }
        Ok(())
    }

    pub(super) async fn finish_mount_attempt(
        &self, id: &str, tx: &mut sqlx::MySqlTransaction<'_>,
    ) -> Result<(), sqlx::Error> {
        let result = sqlx::query("DELETE FROM console_lustre_mount_attempts WHERE observer_id = ? AND attempt_id = ?")
            .bind(self.observer.as_bytes())
            .bind(id)
            .execute(&mut **tx)
            .await?;
        if result.rows_affected() != 1 {
            return Err(sqlx::Error::RowNotFound);
        }
        Ok(())
    }

    // A mount helper can outlive the process that launched it. Removing its private
    // destination before releasing the reservation prevents a late attachment there.
    pub(super) async fn recover_failed_attempt(&self, pending: &PendingRegistration) -> bool {
        match self.cleanup_mount_attempt(pending).await {
            Ok(()) => true,
            Err(error) => {
                tracing::warn!(attempt = %pending.id, path = %pending.path.display(),
                    source = %pending.requested_source, ?error, "pending Lustre mount needs reconciliation");
                false
            }
        }
    }

    async fn cleanup_mount_attempt(&self, pending: &PendingRegistration) -> Result<(), ApiError> {
        let mut tx = self.app.entry_store.pool().begin().await.map_err(database_error)?;
        // A registration transaction that has deleted this journal row may still be
        // committing on a disconnected socket. Wait for its outcome before touching the mount.
        let pending = sqlx::query_scalar::<_, Stored<PendingRegistration>>(
            "SELECT metadata FROM console_lustre_mount_attempts WHERE observer_id = ? AND attempt_id = ? FOR UPDATE",
        )
        .bind(self.observer.as_bytes())
        .bind(&pending.id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(database_error)?;
        let Some(Stored(pending)) = pending else {
            return Ok(());
        };
        if pending.path.parent() != self.managed_root.as_deref() {
            return Err(bad("待核对的挂载目录已变更"));
        }
        let (boot, namespace) = current_namespace()?;
        if boot == pending.boot_id && namespace != pending.mount_namespace {
            return Err(bad("上次挂载所在的命名空间已变更，请人工核对"));
        }
        let mounts = read_mount_instances()?;
        if let Some(entry) = lifecycle_mount(&pending.path, &mounts)? {
            let Some((instance, source)) = &pending.verified else {
                return Err(bad("挂载实例尚未确认，请人工核对"));
            };
            if entry.id != instance.mount_id || entry.source.as_ref() != Some(source) {
                return Err(bad("待核对的挂载实例已变更"));
            }
            if mount_instance(entry.id)? != *instance {
                return Err(bad("待核对的挂载命名空间已变更"));
            }
            discard_new_mount(&pending.path, Some((entry.id, source)), false).await;
            if lifecycle_mount(&pending.path, &read_mount_instances()?)?.is_some() {
                return Err(bad("未能确认待核对的挂载已卸载"));
            }
        }
        pending.remove_directory()?;
        self.finish_mount_attempt(&pending.id, &mut tx)
            .await
            .map_err(database_error)?;
        tx.commit().await.map_err(database_error)?;
        Ok(())
    }

    async fn pending_attempts(&self) -> Result<Vec<Stored<PendingRegistration>>, sqlx::Error> {
        sqlx::query_scalar::<_, Stored<PendingRegistration>>(
            "SELECT metadata FROM console_lustre_mount_attempts WHERE observer_id = ?",
        )
        .bind(self.observer.as_bytes())
        .fetch_all(self.app.entry_store.pool())
        .await
    }

    pub(super) async fn require_unreserved_mount_source(&self, source: &str) -> Result<(), ApiError> {
        if self
            .pending_attempts()
            .await
            .map_err(database_error)?
            .iter()
            .any(|row| row.0.claims_source(source))
        {
            return Err(ApiError::ServiceUnavailable(
                "该挂载来源有待核对的登记，请检查守护进程日志".into(),
            ));
        }
        Ok(())
    }

    // The observer ID identifies a single daemon. The in-process change guard serializes
    // admission retries. Startup reconciliation runs before the HTTP listener opens.
    pub(super) async fn recover_mount_attempts(
        &self, request: Option<(&str, &Registration, &str)>,
    ) -> Result<bool, sqlx::Error> {
        let attempts = self.pending_attempts().await?;
        let mut blocked = false;
        for Stored(pending) in attempts {
            if request.is_some_and(|(cluster, resource, prepared)| !pending.conflicts(cluster, resource, prepared)) {
                continue;
            }
            if !self.recover_failed_attempt(&pending).await {
                blocked = true;
            }
        }
        Ok(blocked)
    }
}

impl PendingRegistration {
    pub(super) fn create_directory(&mut self) -> Result<(), ApiError> {
        std::fs::create_dir(&self.path).map_err(system_error)?;
        let metadata = std::fs::symlink_metadata(&self.path).map_err(system_error)?;
        if !metadata.is_dir() {
            return Err(bad("待核对的挂载目录已被替换"));
        }
        self.directory = Some(DirectoryIdentity {
            device: metadata.dev(),
            inode: metadata.ino(),
        });
        Ok(())
    }

    fn remove_directory(&self) -> Result<(), ApiError> {
        match std::fs::symlink_metadata(&self.path) {
            Ok(meta) => {
                if !self.directory_identity()?.matches(&meta) {
                    return Err(bad("待核对的挂载目录已被替换"));
                }
                std::fs::remove_dir(&self.path).map_err(system_error)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(system_error(error)),
        }
    }
}

fn current_namespace() -> Result<(String, u64), ApiError> {
    let boot_id = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").map_err(system_error)?;
    let namespace = std::fs::metadata("/proc/self/ns/mnt").map_err(system_error)?.ino();
    Ok((boot_id.trim().to_owned(), namespace))
}

fn mount_instance(mount_id: u64) -> Result<MountInstance, ApiError> {
    let (boot_id, namespace) = current_namespace()?;
    Ok(MountInstance {
        boot_id,
        namespace,
        mount_id,
    })
}
