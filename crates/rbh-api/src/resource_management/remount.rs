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

pub(super) struct RemountPlan {
    existing: Option<(u64, Option<String>)>,
    source: Option<String>,
    proof: Option<DeploymentProof>,
}

pub(super) struct DeploymentProof {
    source: String,
    snapshot: Option<BTreeMap<PathBuf, MountEntry>>,
    deadline: Option<Instant>,
}

fn contains_source(mounts: &BTreeMap<PathBuf, MountEntry>, source: &str) -> bool {
    mounts.values().flat_map(MountEntry::layers).any(|entry| {
        entry
            .lustre_source
            .as_deref()
            .is_some_and(|observed| verified_mount_source(source, observed))
    })
}

pub(super) trait DescriptorEvidence {
    fn used_descriptors(&self) -> bool;
}

impl DescriptorEvidence for DeploymentProof {
    fn used_descriptors(&self) -> bool {
        self.deadline.is_some()
    }
}

impl DescriptorEvidence for RemountPlan {
    fn used_descriptors(&self) -> bool {
        self.proof.as_ref().is_some_and(DescriptorEvidence::used_descriptors)
    }
}

impl DeploymentProof {
    pub(super) fn validate(&self, source: &str, mounts: &BTreeMap<PathBuf, MountEntry>) -> Result<(), ApiError> {
        let changed = match &self.snapshot {
            Some(previous) => previous != mounts,
            None => contains_source(mounts, source),
        };
        if self.source != source || changed || self.deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            return Err(ApiError::ServiceUnavailable(
                "部署挂载已变更或探测已过期，请重试".into(),
            ));
        }
        Ok(())
    }
}

impl ResourceAdministration {
    // DNS and descriptor probes must finish before serializing management writes.
    pub(super) async fn after_preflight<T: DescriptorEvidence>(
        &self, check: impl Future<Output = Result<T, ApiError>>,
    ) -> (tokio::sync::OwnedMutexGuard<()>, Result<T, ApiError>) {
        let result = check.await;
        if let Ok(guard) = self.changes.clone().try_lock_owned() {
            return (guard, result);
        }
        // Never carry an alias observation through a queued mutation. Paths
        // are deployment-owned and an operator can retarget an alias separately.
        let result = if result.as_ref().is_ok_and(DescriptorEvidence::used_descriptors) {
            Err(ApiError::ServiceUnavailable(
                "管理操作正在进行，部署挂载需重新核对，请重试".into(),
            ))
        } else {
            result
        };
        (self.changes.clone().lock_owned().await, result)
    }

    pub(super) async fn prepare_remount(
        &self, resource: &Registration, mount_if_absent: bool,
    ) -> Result<RemountPlan, ApiError> {
        let path = self.mount_path(&resource.id, Some(resource.path.clone()))?;
        let mounts = read_mount_instances()?;
        let existing = lifecycle_mount(&path, &mounts)?.map(|entry| (entry.id, entry.source.clone()));
        let source = match &existing {
            Some((_, Some(source)))
                if source == &resource.source
                    || resource
                        .pending_mount_source
                        .as_deref()
                        .is_some_and(|pending| verified_mount_source(pending, source)) =>
            {
                Some(source.clone())
            }
            Some(_) => return Err(bad("挂载路径已占用")),
            None if mount_if_absent => {
                Some(prepare_mount_source(resource.requested_source.as_deref().unwrap_or(&resource.source)).await?)
            }
            None => None,
        };
        let proof = match &source {
            Some(source) if !verified_mount_source(&resource.source, source) => {
                Some(self.probe_deployments(source, None).await?)
            }
            _ => None,
        };
        Ok(RemountPlan {
            existing,
            source,
            proof,
        })
    }

    pub(super) async fn remount(&self, resource: &mut Registration, plan: RemountPlan) -> Result<bool, ApiError> {
        let mounts = read_mount_instances()?;
        let existing = lifecycle_mount(&resource.path, &mounts)?.map(|entry| (entry.id, entry.source.clone()));
        if existing != plan.existing {
            return Err(ApiError::ServiceUnavailable("挂载状态已变更，请重试".into()));
        }
        let Some(source) = plan.source else {
            return Ok(false);
        };
        if let Some(proof) = plan.proof {
            self.require_remount_source_available(resource, &source).await?;
            proof.validate(&source, &read_mount_instances()?)?;
        }
        if existing.is_some() {
            resource.source = source;
        } else {
            if resource.requested_source.is_none() && source != resource.source {
                resource.requested_source = Some(resource.source.clone());
            }
            self.mount(resource, &source, true, None).await?;
        }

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
        Ok(())
    }

    pub(super) async fn probe_deployments(
        &self, source: &str, cluster: Option<&str>,
    ) -> Result<DeploymentProof, ApiError> {
        let members: BTreeSet<_> = match cluster {
            Some(name) => self
                .cluster_memberships()
                .await
                .map_err(database_error)?
                .into_iter()
                .filter_map(|((id, deployment), cluster)| (deployment && cluster.name == name).then_some(id))
                .collect(),
            None => BTreeSet::new(),
        };
        let mounts = read_mount_instances()?;
        self.probe_deployment_mounts(source, mounts, &members, |id, deadline| async move {
            self.observations
                .current_mount(
                    &id,
                    MountLookup::Registration(self.registration_mount_lookups.clone()),
                    deadline,
                )
                .await
                .map(|mount| mount.map(|mount| mount.source().to_owned()))
        })
        .await
    }

    async fn probe_deployment_mounts<F: Future<Output = Result<Option<String>, String>>>(
        &self, source: &str, mounts: BTreeMap<PathBuf, MountEntry>, members: &BTreeSet<String>,
        mut lookup: impl FnMut(FileSystemId, Instant) -> F,
    ) -> Result<DeploymentProof, ApiError> {
        let candidate_visible = contains_source(&mounts, source);
        let deadline = Instant::now() + REGISTRATION_MOUNT_LOOKUP_WAIT;
        let mut unresolved = Vec::new();
        let check = |observed: Option<&str>, member: bool| {
            if member {
                let name = observed.and_then(lustre_filesystem_name).ok_or_else(|| {
                    ApiError::ServiceUnavailable("无法确认集群内已部署的 Lustre 文件系统，请待挂载恢复后重试".into())
                })?;
                if Some(name) == lustre_filesystem_name(source) {
                    return Err(bad(&format!("该集群下的 Lustre 文件系统 {name} 已登记")));
                }
            }
            if observed.is_some_and(|observed| verified_mount_source(source, observed)) {
                return Err(bad("挂载来源已被其他文件系统注册"));
            }
            Ok(())
        };
        for (id, path) in self.deployment_paths.iter() {
            let member = members.contains(id.as_str());
            if !member && !candidate_visible {
                continue;
            }
            match deployment_source(path, &mounts) {
                Some(observed) => check(observed, member)?,
                None => unresolved.push((id.clone(), member)),
            }
        }
        let used_descriptors = !unresolved.is_empty();
        // Recheck earlier aliases after the last lookup: a symlink can change
        // while another path stalls without altering mountinfo. The last path
        // is already fresh. Both passes share one deadline and one worker slot.
        for (id, member) in unresolved.iter().chain(unresolved.iter().rev().skip(1)) {
            let result = lookup(id.clone(), deadline).await;
            let observed = result.map_err(|_| {
                ApiError::ServiceUnavailable(if *member {
                    "无法确认集群内已部署的 Lustre 文件系统，请待挂载恢复后重试".into()
                } else {
                    "无法确认已部署挂载的来源，请稍后重试".into()
                })
            })?;
            check(observed.as_deref(), *member)?;
        }
        Ok(DeploymentProof {
            source: source.to_owned(),
            snapshot: (candidate_visible || !members.is_empty()).then_some(mounts),
            deadline: used_descriptors.then_some(deadline),
        })
    }
}

// An unresolved alias/subtree needs the mounted directory's descriptor.
fn deployment_source<'a>(path: &Path, mounts: &'a BTreeMap<PathBuf, MountEntry>) -> Option<Option<&'a str>> {
    let entry = visible_exact_mount(path, mounts)?;
    if entry.lustre_source.is_some() && entry.source.is_none() {
        return None;
    }
    Some(entry.source.as_deref())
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
        let plan = admin.prepare_remount(&resource, false).await;
        admin.mount_and_record(&mut resource, plan).await.unwrap();
        assert!(!path.exists());
        assert_eq!(resource.last_mount_error.as_deref(), Some("prior failure"));
        assert_eq!(resource.pending_mount_source.as_deref(), Some("192.0.2.2@tcp:/testfs"));
    }

    #[tokio::test]
    async fn stalled_deployment_lookup_allows_unrelated_registration_to_enter() {
        let app = crate::handlers::scoped_api_tests::state_without_database_connection();
        let config = FileSystemConfig {
            id: FileSystemId::new("deployed").unwrap(),
            backend: BackendKind::Lustre,
            mount_path: "/alias".into(),
            capabilities: BackendCapabilities::default(),
        };
        let observations = ResourceObservations::new(app.entry_store.pool().clone(), "test".into(), vec![config]);
        let admin = ResourceAdministration::new(app, observations, "test".into(), None).unwrap();
        let namespace = "1 0 0:1 / / rw - tmpfs tmpfs rw\n2 1 0:2 / /mnt/data rw - lustre mgs@tcp:/testfs rw";
        let members = BTreeSet::new();
        let (started, ready) = tokio::sync::oneshot::channel();
        let (release, paused) = tokio::sync::oneshot::channel();
        let mut barrier = Some((started, paused));
        let blocked = admin.after_preflight(admin.probe_deployment_mounts(
            "mgs@tcp:/testfs",
            parse_mount_instances(namespace),
            &members,
            |_, _| {
                let (started, paused) = barrier.take().unwrap();
                async move {
                    started.send(()).unwrap();
                    paused.await.unwrap();
                    Err("probe_timed_out".to_owned())
                }
            },
        ));
        let unrelated = async {
            ready.await.unwrap();
            let (guard, result) = admin
                .after_preflight(admin.probe_deployment_mounts(
                    "other@tcp:/fs",
                    parse_mount_instances(namespace),
                    &members,
                    |_, _| async { panic!("unexpected lookup") },
                ))
                .await;
            result
                .unwrap()
                .validate("other@tcp:/fs", &parse_mount_instances(namespace))
                .unwrap();
            drop(guard);
            release.send(()).unwrap();
        };
        let ((_, result), ()) =
            tokio::time::timeout(Duration::from_secs(2), async { tokio::join!(blocked, unrelated) })
                .await
                .expect("unrelated registration must finish before a stalled lookup is released");
        assert!(matches!(result, Err(ApiError::ServiceUnavailable(_))));
    }

    #[tokio::test]
    async fn rejects_alias_retargeted_during_a_later_descriptor_lookup() {
        use std::{fs, os::unix::fs::symlink};

        let tmp = tempfile::tempdir().unwrap();
        let alias = tmp.path().join("alias");
        let original = tmp.path().join("original");
        let replacement = tmp.path().join("replacement");
        fs::write(&original, "other@tcp:/otherfs").unwrap();
        fs::write(&replacement, "mgs@tcp:/testfs").unwrap();
        symlink(&original, &alias).unwrap();
        let app = crate::handlers::scoped_api_tests::state_without_database_connection();
        let configs = ["a", "b"].map(|id| FileSystemConfig {
            id: FileSystemId::new(id).unwrap(),
            backend: BackendKind::Lustre,
            mount_path: tmp.path().join(id),
            capabilities: BackendCapabilities::default(),
        });
        let observations = ResourceObservations::new(app.entry_store.pool().clone(), "test".into(), configs.into());
        let admin = ResourceAdministration::new(app, observations, "test".into(), None).unwrap();
        let namespace = "1 0 0:1 / / rw - tmpfs tmpfs rw\n2 1 0:2 / /mnt/data rw - lustre mgs@tcp:/testfs rw";
        let members = BTreeSet::new();
        let (started, ready) = tokio::sync::oneshot::channel();
        let (resume, paused) = tokio::sync::oneshot::channel();
        let mut barrier = Some((started, paused));
        let proof = admin.probe_deployment_mounts(
            "mgs@tcp:/testfs",
            parse_mount_instances(namespace),
            &members,
            |id, _| {
                let second = (id.as_str() == "b").then(|| barrier.take().unwrap());
                let alias = &alias;
                async move {
                    if let Some((started, paused)) = second {
                        started.send(()).unwrap();
                        paused.await.unwrap();
                        Ok(Some("other@tcp:/otherfs".into()))
                    } else {
                        Ok(Some(fs::read_to_string(alias).unwrap()))
                    }
                }
            },
        );
        let retarget = async {
            ready.await.unwrap();
            let next = tmp.path().join("next");
            symlink(&replacement, &next).unwrap();
            fs::rename(next, &alias).unwrap();
            resume.send(()).unwrap();
        };
        let (result, ()) = tokio::join!(proof, retarget);
        assert!(matches!(result, Err(ApiError::BadRequest(_))));
    }

    #[test]
    fn changed_mount_topology_rejects_previous_source_proof() {
        let source = "mgs@tcp:/testfs";
        let before = "1 0 0:1 / / rw - tmpfs tmpfs rw";
        let after = format!("{before}\n2 1 0:2 / /alias rw - lustre {source} rw");
        let proof = DeploymentProof {
            source: source.into(),
            snapshot: None,
            deadline: None,
        };
        assert!(proof.validate(source, &parse_mount_instances(before)).is_ok());
        assert!(proof.validate(source, &parse_mount_instances(&after)).is_err());
    }

    #[test]
    fn aliases_and_subtrees_require_a_deployment_descriptor() {
        let mounts = parse_mount_instances(concat!(
            "1 0 0:1 / / rw - ext4 /dev/root rw\n",
            "2 1 0:2 / /srv/data rw - lustre 192.0.2.2@tcp:/testfs rw\n",
            "3 1 0:2 /subdir /bound rw - lustre 192.0.2.2@tcp:/testfs rw\n"
        ));
        let source = "192.0.2.2@tcp:/testfs";
        assert_eq!(deployment_source(Path::new("/srv/data"), &mounts), Some(Some(source)));
        for path in ["/some/alias", "/srv/data/subdir", "/bound"] {
            assert_eq!(deployment_source(Path::new(path), &mounts), None);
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
