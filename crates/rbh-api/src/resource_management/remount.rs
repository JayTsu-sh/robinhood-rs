use super::*;

impl Registration {
    pub(super) fn claims_mount_source(&self, source: &str) -> bool {
        verified_mount_source(&self.source, source)
            || self
                .pending_mount_source
                .as_deref()
                .is_some_and(|pending| verified_mount_source(pending, source))
    }
}

impl ResourceAdministration {
    /// Commit the resolved source before invoking mount. If the final save is
    /// interrupted, the next retry can identify the kernel mount without DNS.
    pub(super) async fn remount(&self, resource: &mut Registration, mount_if_absent: bool) -> Result<bool, ApiError> {
        let path = self.mount_path(&resource.id, Some(resource.path.clone()))?;
        let mounts = read_mount_instances()?;
        if let Some(existing) = lifecycle_mount(&path, &mounts)? {
            let source = existing.source.as_deref().ok_or_else(|| bad("挂载路径已占用"))?;
            if source == resource.source {
                return Ok(true);
            }
            if !resource
                .pending_mount_source
                .as_deref()
                .is_some_and(|pending| verified_mount_source(pending, source))
            {
                return Err(bad("挂载路径已占用"));
            }
            self.require_remount_source_available(resource, source).await?;
            resource.source = source.to_owned();
            return Ok(true);
        }

        if !mount_if_absent {
            // A helper may still complete after an interrupted attempt. Keep its
            // reservation and the last error without issuing a new mount.
            return Ok(false);
        }
        let requested = resource.requested_source.as_deref().unwrap_or(&resource.source);
        let prepared = prepare_mount_source(requested).await?;
        if !verified_mount_source(&resource.source, &prepared) {
            self.require_remount_source_available(resource, &prepared).await?;
        }
        if resource.requested_source.is_none() && prepared != resource.source {
            resource.requested_source = Some(resource.source.clone());
        }
        self.mount(resource, &prepared, true).await?;
        Ok(true)
    }

    pub(super) async fn require_remount_source_available(
        &self, resource: &Registration, source: &str,
    ) -> Result<(), ApiError> {
        self.require_unreserved_mount_source(source).await?;
        let records = self.records().await.map_err(database_error)?;
        if records
            .iter()
            .any(|r| !r.removed && r.id != resource.id && r.claims_mount_source(source))
        {
            return Err(bad("挂载来源已被其他文件系统注册"));
        }
        let mounts = read_mount_instances()?;
        // A configured alias can only return a source present in this namespace.
        // Unrelated unreachable deployments cannot delay a new source.
        if !mounts.values().flat_map(MountEntry::layers).any(|entry| {
            entry
                .lustre_source
                .as_deref()
                .is_some_and(|observed| verified_mount_source(source, observed))
        }) {
            return Ok(());
        }
        let catalog = self
            .app
            .entry_store
            .list_filesystems()
            .await
            .map_err(|error| ApiError::Internal(error.to_string()))?;
        let mut unresolved = Vec::new();
        for config in catalog.iter().filter(|config| self.deployment_ids.contains(&config.id)) {
            match deployment_source_matches(&config.mount_path, &mounts, source) {
                Some(true) => return Err(bad("挂载来源已被其他文件系统注册")),
                Some(false) => {}
                None => unresolved.push(config.id.clone()),
            }
        }

        let deadline = Instant::now() + REGISTRATION_MOUNT_LOOKUP_WAIT;
        let mut probes = stream::iter(unresolved)
            .map(|id| async move {
                self.observations
                    .current_mount(
                        &id,
                        MountLookup::Registration(self.registration_mount_lookups.clone()),
                        deadline,
                    )
                    .await
            })
            .buffer_unordered(REGISTRATION_MOUNT_LOOKUP_CONCURRENCY);
        let mut uncertain = false;
        while let Some(result) = probes.next().await {
            match result {
                Ok(Some(mount)) if verified_mount_source(source, mount.source()) => {
                    return Err(bad("挂载来源已被其他文件系统注册"));
                }
                Err(_) => uncertain = true,
                _ => {}
            }
        }
        if uncertain {
            return Err(ApiError::ServiceUnavailable(
                "无法确认已部署挂载的来源，请稍后重试".into(),
            ));
        }
        Ok(())
    }
}

// None requires resolving the configured directory through its descriptor.
fn deployment_source_matches(path: &Path, mounts: &BTreeMap<PathBuf, MountEntry>, source: &str) -> Option<bool> {
    let entry = visible_exact_mount(path, mounts)?;
    if entry.lustre_source.is_some() && entry.source.is_none() {
        return None;
    }
    Some(
        entry
            .source
            .as_deref()
            .is_some_and(|observed| verified_mount_source(source, observed)),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn disabled_auto_mount_only_reconciles_an_existing_mount() {
        let app = crate::handlers::scoped_api_tests::state_without_database_connection();
        let observations = ResourceObservations::new(app.entry_store.pool().clone(), "test".into(), vec![]);
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let admin = ResourceAdministration::new(app, observations, "test".into(), Some(root.clone())).unwrap();
        let path = root.join("missing");
        let mut resource: Registration = serde_json::from_value(serde_json::json!({
            "id": "1", "name": "testfs", "owner": "daemon", "path": path, "source": "192.0.2.1@tcp:/testfs",
            "pendingMountSource": "192.0.2.2@tcp:/testfs", "autoMount": false, "desiredMounted": true,
            "options": [], "removed": false, "lastMountError": "prior failure"
        }))
        .unwrap();
        admin.mount_and_record(&mut resource, false).await.unwrap();
        assert!(!path.exists());
        assert_eq!(resource.last_mount_error.as_deref(), Some("prior failure"));
        assert_eq!(resource.pending_mount_source.as_deref(), Some("192.0.2.2@tcp:/testfs"));
    }

    #[test]
    fn aliases_and_subtrees_require_a_deployment_descriptor() {
        let mounts = parse_mount_instances(concat!(
            "1 0 0:1 / / rw - ext4 /dev/root rw\n",
            "2 1 0:2 / /srv/data rw - lustre 192.0.2.2@tcp:/testfs rw\n",
            "3 1 0:2 /subdir /bound rw - lustre 192.0.2.2@tcp:/testfs rw\n"
        ));
        let source = "192.0.2.2@tcp0:/testfs";
        assert_eq!(
            deployment_source_matches(Path::new("/srv/data"), &mounts, source),
            Some(true)
        );
        for path in ["/some/alias", "/srv/data/subdir", "/bound"] {
            assert_eq!(deployment_source_matches(Path::new(path), &mounts, source), None);
        }
    }

    #[test]
    fn interrupted_dns_remount_reserves_both_sources_across_restart() {
        let metadata = serde_json::json!({
            "id": "1", "name": "testfs", "owner": "daemon", "path": "/mnt/managed/testfs",
            "source": "192.0.2.1@tcp:/testfs", "requestedSource": "mgs@tcp:/testfs",
            "options": [], "autoMount": true, "desiredMounted": true, "removed": false
        });
        let mut resource: Registration = serde_json::from_value(metadata).unwrap();
        let next = "192.0.2.2@tcp:/testfs";
        assert!(!resource.claims_mount_source(next));
        resource.pending_mount_source = Some(next.to_owned());
        let restored: Registration = serde_json::from_slice(&serde_json::to_vec(&resource).unwrap()).unwrap();
        assert!(restored.claims_mount_source("192.0.2.1@tcp:/testfs"));
        assert!(restored.claims_mount_source("192.0.2.2@tcp0:/testfs"));
        assert!(!restored.claims_mount_source("192.0.2.3@tcp:/testfs"));
        assert!(!restored.claims_mount_source("192.0.2.2@tcp:/other"));
    }
}
