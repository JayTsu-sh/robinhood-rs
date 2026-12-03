use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex as SyncMutex, Weak},
    time::Duration,
};

use futures_util::{StreamExt, stream};
use lustre_api::{
    LustreApiError,
    mdt::MdtUsage,
    migration::valid_pool_name,
    pools::{MountIdentity, OstCapacity, OstPool, OstSpaceReader, PoolMount},
};
use rbh_entry_store::FileSystemConfig;
use tokio::{
    sync::{Mutex, Semaphore, oneshot},
    time::{Instant, timeout_at},
};

use crate::{
    capacity::{self, Capacity, CapacityHistory, CapacityProgress, CapacityStatus, ProbeFailure},
    observation::{
        CollectionStatus, FilesystemInventory, InodeObservation, InodeSample, MdtResource, MountResource, MountStatus,
        PoolResource, ResourceSnapshot,
    },
    unix_now,
};

impl From<OstPool> for PoolResource {
    fn from(pool: OstPool) -> Self {
        let (ost_indices, eligible, reason, capacity) = match pool.members {
            Ok(members) => {
                let reason = if !valid_pool_name(&pool.name) {
                    Some("unsupported_pool_name")
                } else if members.is_empty() {
                    Some("pool_has_no_osts")
                } else {
                    None
                };
                (
                    Some(members),
                    reason.is_none(),
                    reason.map(str::to_owned),
                    Capacity::pending(),
                )
            }
            Err(error) => {
                let reason = lustre_error_message(&error);
                let capacity = Capacity::unavailable(CapacityStatus::Error, reason.clone());
                (None, false, Some(reason), capacity)
            }
        };
        Self {
            name: pool.name,
            ost_indices,
            eligible,
            capacity,
            reason,
        }
    }
}

const PROBE_LIMIT: Duration = Duration::from_secs(5);
const OST_CONCURRENCY: usize = 8;

/// Admission to descriptor lookups initiated by console requests.
#[derive(Debug)]
pub enum MountLookup {
    Inventory(Arc<Semaphore>),
    Registration(Arc<Semaphore>),
}

pub(crate) struct FilesystemProbe {
    mount_slot: Arc<Mutex<()>>,
    inventory_slot: Arc<Mutex<()>>,
    capacity_slot: Arc<Mutex<()>>,
    mdt_slot: Arc<Mutex<()>>,
    ost_slots: Mutex<BTreeMap<u32, Weak<Mutex<()>>>>,
    ost_concurrency: Arc<Semaphore>,
}

impl Default for FilesystemProbe {
    fn default() -> Self {
        Self {
            mount_slot: Arc::default(),
            inventory_slot: Arc::default(),
            capacity_slot: Arc::default(),
            mdt_slot: Arc::default(),
            ost_slots: Mutex::default(),
            ost_concurrency: Arc::new(Semaphore::new(OST_CONCURRENCY)),
        }
    }
}

pub(crate) struct ResourceCollection {
    snapshot: ResourceSnapshot,
    mount_id: Option<MountIdentity>,
    targets: Option<BTreeSet<u32>>,
}

impl ResourceCollection {
    pub(crate) fn snapshot(&self, history: &mut CapacityHistory) -> ResourceSnapshot {
        let mut result = self.snapshot.clone();
        history.apply(
            self.mount_id.clone(),
            self.targets.clone(),
            &mut result.inventory.capacity,
            result.inventory.pools.as_deref_mut(),
            result.inventory.osts.as_deref_mut(),
        );
        if self.mount_id.is_some()
            && let Some(observed_at) = result.observed_at
        {
            history.apply_mdt_names(&mut result.inventory, observed_at);
        }
        if matches!(result.inventory.collection_status, CollectionStatus::Collected) {
            history.record_success(result.observed_at);
        }
        result
    }
}

impl FilesystemProbe {
    pub(crate) async fn open_mount(
        &self, config: Arc<FileSystemConfig>, lookup: Option<MountLookup>, deadline: Instant,
    ) -> Result<Result<PoolMount, LustreApiError>, ProbeFailure> {
        self.run_mount_probe(lookup, deadline, move || PoolMount::open(&config.mount_path))
            .await
    }

    async fn run_mount_probe<T: Send + 'static>(
        &self, lookup: Option<MountLookup>, deadline: Instant, probe: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, ProbeFailure> {
        timeout_at(deadline, async {
            let (slot, permit) = match lookup {
                Some(MountLookup::Inventory(pool)) => loop {
                    // Wait on only one resource at a time. A slow path must not
                    // reserve global capacity; queueing for capacity must not
                    // prevent collection or registration on a healthy path.
                    let permit = pool.clone().acquire_owned().await.map_err(|_| ProbeFailure::Failed)?;
                    if let Ok(slot) = self.mount_slot.clone().try_lock_owned() {
                        break (slot, Some(permit));
                    }
                    drop(permit);
                    let slot = self.mount_slot.clone().lock_owned().await;
                    if let Ok(permit) = pool.clone().try_acquire_owned() {
                        break (slot, Some(permit));
                    }
                },
                Some(MountLookup::Registration(pool)) => {
                    let slot = self.mount_slot.clone().lock_owned().await;
                    let permit = pool.try_acquire_owned().map_err(|_| ProbeFailure::Failed)?;
                    (slot, Some(permit))
                }
                None => (self.mount_slot.clone().lock_owned().await, None),
            };
            if Instant::now() >= deadline {
                return Err(ProbeFailure::TimedOut);
            }
            blocking_probe("rbh-lustre-mount", move || {
                let (_slot, _permit) = (slot, permit);
                probe()
            })
            .await
        })
        .await
        .map_err(|_| ProbeFailure::TimedOut)?
    }

    pub(crate) async fn observe(&self, config: Arc<FileSystemConfig>) -> ResourceCollection {
        let mut mount_identity = None;
        let mut observed_targets = None;
        let (mut inventory, mounted) = match self
            .open_mount(config.clone(), None, Instant::now() + PROBE_LIMIT)
            .await
        {
            Ok(Ok(mount)) => {
                let mount = Arc::new(mount);
                let inventory_mount = mount.clone();
                let result = run_probe(self.inventory_slot.clone(), "rbh-lustre-inventory", move || {
                    // Pool inventory and fallback identity can block after the mount is verified.
                    (inventory_mount.ost_pools(), inventory_mount.identity())
                })
                .await;
                let pools = match result {
                    Ok((pools, identity)) => {
                        mount_identity = identity;
                        pools.map_err(|error| lustre_error_message(&error))
                    }
                    Err(reason) => Err(reason.code().to_owned()),
                };
                (filesystem_inventory(&config, &mount, pools), Some(mount))
            }
            Ok(Err(LustreApiError::NotALustreMount(_))) => (
                FilesystemInventory::unavailable(CollectionStatus::Unavailable, "not_a_lustre_mount".to_owned()),
                None,
            ),
            Ok(Err(error)) => (
                FilesystemInventory::unavailable(CollectionStatus::Error, lustre_error_message(&error)),
                None,
            ),
            Err(reason) => (
                FilesystemInventory::unavailable(CollectionStatus::Error, reason.code().to_owned()),
                None,
            ),
        };
        let observed_at = unix_now();
        if let Some(mount) = mounted {
            let indices = inventory
                .pools
                .iter()
                .flatten()
                .filter_map(|pool| pool.ost_indices.as_ref())
                .flatten()
                .copied()
                .collect();
            let mdt_mount = mount.clone();
            let (measurements, (mdts, mdt_reason)) = tokio::join!(
                self.measure_capacity(mount, indices),
                collect_mdt_usage(
                    self.mdt_slot.clone(),
                    Instant::now() + PROBE_LIMIT,
                    observed_at,
                    move |deadline, report| mdt_mount.visit_mdt_usage(deadline, report),
                ),
            );
            let (measurements, probe_error) = measurements;
            let summary = capacity::summarize(
                measurements,
                inventory.pools.as_deref_mut().unwrap_or_default(),
                probe_error.as_ref(),
                observed_at,
            );
            inventory.capacity = summary.filesystem;
            inventory.ost_indices = summary.registered.clone();
            inventory.osts = summary.osts;
            inventory.mdt_names = mdts
                .as_ref()
                .map(|targets| targets.iter().map(|target| target.name.clone()).collect());
            inventory.mdts = mdts;
            inventory.mdt_reason = mdt_reason;
            observed_targets = summary.registered;
            if matches!(inventory.collection_status, CollectionStatus::Collected)
                && (!inventory.capacity.is_collected()
                    || inventory.mdt_reason.is_some()
                    || inventory
                        .mdts
                        .iter()
                        .flatten()
                        .any(|target| target.inodes.sample.is_none())
                    || inventory
                        .pools
                        .iter()
                        .flatten()
                        .any(|pool| !pool.capacity.is_collected()))
            {
                inventory.collection_status = CollectionStatus::Partial;
            }
        }
        ResourceCollection {
            snapshot: ResourceSnapshot {
                id: config.id.clone(),
                mount_path: config.mount_path.display().to_string(),
                observed_at: Some(observed_at),
                inventory,
            },
            mount_id: mount_identity,
            targets: observed_targets,
        }
    }
    async fn measure_capacity(
        &self, mount: Arc<PoolMount>, mut indices: BTreeSet<u32>,
    ) -> (Vec<CapacityProgress>, Option<ProbeFailure>) {
        let deadline = Instant::now() + PROBE_LIMIT;
        let setup = run_probe(self.capacity_slot.clone(), "rbh-lustre-targets", move || {
            (mount.ost_targets(), mount.ost_space_reader())
        })
        .await;
        let (targets, reader) = match setup {
            Ok(result) => result,
            Err(error) => return (Vec::new(), Some(error)),
        };
        if let Ok(targets) = &targets {
            indices.extend(targets.known.iter().chain(&targets.unverified).copied());
        }
        let mut measured = vec![CapacityProgress::Targets(
            targets.map_err(|error| lustre_error_message(&error)),
        )];
        let reader = match reader {
            Ok(reader) => Arc::new(reader),
            Err(error) => return (measured, Some(ProbeFailure::Lustre(lustre_error_message(&error)))),
        };
        self.ost_slots
            .lock()
            .await
            .retain(|_, reference| reference.strong_count() > 0);
        let operations = stream::iter(indices)
            .map(|index| {
                let reader = reader.clone();
                async move { CapacityProgress::Ost(index, self.read_ost(reader, index).await) }
            })
            .buffer_unordered(OST_CONCURRENCY);
        tokio::pin!(operations);
        loop {
            match timeout_at(deadline, operations.next()).await {
                Ok(Some(result)) => measured.push(result),
                Ok(None) => return (measured, None),
                Err(_) => return (measured, Some(ProbeFailure::TimedOut)),
            }
        }
    }

    async fn read_ost(&self, reader: Arc<OstSpaceReader>, index: u32) -> Result<OstCapacity, String> {
        let slot = {
            let mut slots = self.ost_slots.lock().await;
            let reference = slots.entry(index).or_default();
            reference.upgrade().unwrap_or_else(|| {
                let slot = Arc::new(Mutex::new(()));
                *reference = Arc::downgrade(&slot);
                slot
            })
        };
        let target = slot
            .try_lock_owned()
            .map_err(|_| "上一次 OST 查询仍在运行".to_owned())?;
        let concurrent = self
            .ost_concurrency
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| ProbeFailure::Failed.code().to_owned())?;
        blocking_probe("rbh-lustre-ost", move || {
            let _permits = (target, concurrent);
            reader.usage(index)
        })
        .await
        .map_err(|error| error.code().to_owned())?
        .map_err(|error| lustre_error_message(&error))
    }
}

async fn collect_mdt_usage(
    slot: Arc<Mutex<()>>, deadline: Instant, observed_at: u64,
    probe: impl FnOnce(std::time::Instant, &mut dyn FnMut(MdtUsage)) -> lustre_api::Result<()> + Send + 'static,
) -> (Option<Vec<MdtResource>>, Option<String>) {
    // Preserve results published before the deadline even if a later ioctl
    // outlives the observation. The probe holds its slot until that ioctl exits.
    let progress = Arc::new(SyncMutex::new(Vec::new()));
    let publish = progress.clone();
    let result = timeout_at(deadline, async move {
        let permit = slot.lock_owned().await;
        blocking_probe("rbh-lustre-mdt", move || {
            let _permit = permit;
            let result = probe(deadline.into_std(), &mut |target| {
                let mut rows = publish.lock().expect("MDT progress lock");
                if Instant::now() < deadline {
                    rows.push(target);
                }
            });
            (result, Instant::now())
        })
        .await
    })
    .await;
    let reason = match result {
        Err(_) => Some("MDT inode 查询超时".to_owned()),
        Ok(Err(_)) => Some("MDT inode 查询失败".to_owned()),
        Ok(Ok((_, completed_at))) if completed_at >= deadline => Some("MDT inode 查询超时".to_owned()),
        Ok(Ok((result, _))) => result.err().as_ref().map(lustre_error_message),
    };
    let targets = std::mem::take(&mut *progress.lock().expect("MDT progress lock"));
    let mdts = (reason.is_none() || !targets.is_empty()).then(|| {
        targets
            .into_iter()
            .map(|target| mdt_observation(target, observed_at))
            .collect()
    });
    (mdts, reason)
}

fn mdt_observation(target: MdtUsage, observed_at: u64) -> MdtResource {
    let result = target
        .inodes
        .map_err(|error| lustre_error_message(&error))
        .and_then(|usage| {
            let used_inodes = usage
                .total_inodes
                .checked_sub(usage.available_inodes)
                .ok_or_else(|| "无效的 MDT inode 计数".to_owned())?;
            Ok(InodeSample {
                observed_at,
                total_inodes: usage.total_inodes,
                used_inodes,
                available_inodes: usage.available_inodes,
                used_ratio: if usage.total_inodes == 0 {
                    0.0
                } else {
                    used_inodes as f64 / usage.total_inodes as f64
                },
            })
        });
    let (status, sample, reason) = match result {
        Ok(sample) => (CapacityStatus::Collected, Some(sample), None),
        Err(reason) => (CapacityStatus::Error, None, Some(reason)),
    };
    MdtResource {
        name: target.name,
        inodes: InodeObservation {
            status,
            attempted_at: observed_at,
            sample,
            reason,
        },
    }
}

async fn run_probe<T: Send + 'static>(
    slot: Arc<Mutex<()>>, task: &'static str, probe: impl FnOnce() -> T + Send + 'static,
) -> Result<T, ProbeFailure> {
    tokio::time::timeout(PROBE_LIMIT, async move {
        let permit = slot.lock_owned().await;
        blocking_probe(task, move || {
            let _permit = permit;
            probe()
        })
        .await
    })
    .await
    .map_err(|_| ProbeFailure::TimedOut)?
}

async fn blocking_probe<T: Send + 'static>(
    task: &'static str, probe: impl FnOnce() -> T + Send + 'static,
) -> Result<T, ProbeFailure> {
    let (send, receive) = oneshot::channel();
    // A kernel ioctl can outlive the request. The thread retains its permits
    // and readers until the call returns without blocking Tokio shutdown.
    std::thread::Builder::new()
        .name(task.into())
        .spawn(move || {
            let _ = send.send(probe());
        })
        .map_err(|error| {
            tracing::warn!(task, %error, "could not start Lustre probe");
            ProbeFailure::Failed
        })?;
    receive.await.map_err(|_| ProbeFailure::Failed)
}

fn filesystem_inventory(
    config: &FileSystemConfig, mounted: &PoolMount, pools: Result<Vec<OstPool>, String>,
) -> FilesystemInventory {
    let mount = MountResource {
        source: mounted.source().to_owned(),
        read_only: mounted.read_only(),
        mount_info_id: mounted.mount_info_id(),
    };
    let mut pools: Vec<_> = match pools {
        Ok(pools) => pools.into_iter().map(PoolResource::from).collect(),
        Err(reason) => {
            return FilesystemInventory {
                mount_status: MountStatus::Mounted,
                mount: Some(mount),
                capacity: Capacity::pending(),
                collection_status: CollectionStatus::Error,
                pools: None,
                ost_indices: None,
                osts: None,
                mdt_names: None,
                mdts: None,
                mdt_reason: None,
                tiering_available: false,
                reason: Some(reason),
            };
        }
    };
    pools.sort_by(|a, b| a.name.cmp(&b.name));
    let collection_status = if pools.iter().any(|pool| pool.ost_indices.is_none()) {
        CollectionStatus::Partial
    } else {
        CollectionStatus::Collected
    };
    let reason = if mounted.read_only() {
        Some("read_only_mount")
    } else {
        crate::observation::writable_tiering_issue(config, &pools)
    };
    FilesystemInventory {
        mount_status: MountStatus::Mounted,
        mount: Some(mount),
        capacity: Capacity::pending(),
        collection_status,
        pools: Some(pools),
        ost_indices: None,
        osts: None,
        mdt_names: None,
        mdts: None,
        mdt_reason: None,
        tiering_available: reason.is_none(),
        reason: reason.map(str::to_owned),
    }
}

fn lustre_error_message(error: &LustreApiError) -> String {
    match error {
        LustreApiError::Io(error) => error.to_string(),
        error => error.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lustre_api::mdt::InodeUsage;

    #[tokio::test]
    async fn concurrent_mount_requests_do_not_exceed_the_worker_limit_after_timeout() {
        let permits = Arc::new(Semaphore::new(3));
        let (release, waiting) = std::sync::mpsc::channel::<()>();
        let waiting = Arc::new(SyncMutex::new(waiting));
        let requests = (0..12).map(|_| {
            let permits = permits.clone();
            let waiting = waiting.clone();
            async move {
                FilesystemProbe::default()
                    .run_mount_probe(
                        Some(MountLookup::Registration(permits)),
                        Instant::now() + Duration::from_millis(100),
                        move || {
                            let _ = waiting.lock().unwrap().recv();
                        },
                    )
                    .await
            }
        });
        let results = futures_util::future::join_all(requests).await;
        assert_eq!(
            results
                .iter()
                .filter(|result| matches!(result, Err(ProbeFailure::TimedOut)))
                .count(),
            3
        );
        assert_eq!(
            results
                .iter()
                .filter(|result| matches!(result, Err(ProbeFailure::Failed)))
                .count(),
            9
        );
        assert_eq!(permits.available_permits(), 0);
        drop(release);
    }

    #[tokio::test]
    async fn inventory_waits_for_healthy_workers_until_the_list_deadline() {
        let permits = Arc::new(Semaphore::new(2));
        let held = permits.clone().acquire_many_owned(2).await.unwrap();
        let deadline = Instant::now() + PROBE_LIMIT;
        let lookups = (0..12).map(|_| {
            let permits = permits.clone();
            async move {
                FilesystemProbe::default()
                    .run_mount_probe(Some(MountLookup::Inventory(permits)), deadline, || ())
                    .await
            }
        });
        let requests = futures_util::future::join_all(lookups);
        tokio::pin!(requests);
        assert!(futures_util::poll!(&mut requests).is_pending());
        drop(held);
        assert!(requests.await.into_iter().all(|result| result.is_ok()));
    }

    #[tokio::test]
    async fn waiting_for_inventory_budget_does_not_block_registration_on_the_same_path() {
        let probe = FilesystemProbe::default();
        let inventory = Arc::new(Semaphore::new(1));
        let held = inventory.clone().acquire_owned().await.unwrap();
        let deadline = Instant::now() + PROBE_LIMIT;
        let queued = probe.run_mount_probe(Some(MountLookup::Inventory(inventory)), deadline, || ());
        tokio::pin!(queued);
        assert!(futures_util::poll!(&mut queued).is_pending());
        let registration = MountLookup::Registration(Arc::new(Semaphore::new(1)));
        assert!(probe.run_mount_probe(Some(registration), deadline, || ()).await.is_ok());
        drop(held);
        assert!(queued.await.is_ok());
    }

    #[tokio::test]
    async fn inventory_waiting_on_a_busy_path_releases_global_budget() {
        let busy = FilesystemProbe::default();
        let healthy = FilesystemProbe::default();
        let held = busy.mount_slot.clone().lock_owned().await;
        let pool = Arc::new(Semaphore::new(1));
        let deadline = Instant::now() + PROBE_LIMIT;
        let queued = busy.run_mount_probe(Some(MountLookup::Inventory(pool.clone())), deadline, || ());
        tokio::pin!(queued);
        assert!(futures_util::poll!(&mut queued).is_pending());
        assert!(
            healthy
                .run_mount_probe(Some(MountLookup::Inventory(pool)), deadline, || ())
                .await
                .is_ok()
        );
        drop(held);
        assert!(queued.await.is_ok());
    }

    #[tokio::test]
    async fn expired_deadline_does_not_start_a_mount_worker() {
        let (started, mut received) = oneshot::channel();
        let result = FilesystemProbe::default()
            .run_mount_probe(None, Instant::now(), move || started.send(()))
            .await;
        assert!(matches!(result, Err(ProbeFailure::TimedOut)));
        assert!(matches!(received.try_recv(), Err(oneshot::error::TryRecvError::Closed)));
    }

    #[tokio::test]
    async fn a_stuck_mount_keeps_its_slot_without_consuming_another_filesystems_slot() {
        let blocked = Arc::new(FilesystemProbe::default());
        let healthy = FilesystemProbe::default();
        let permits = Arc::new(Semaphore::new(2));
        let (started, ready) = oneshot::channel();
        let (release, waiting) = std::sync::mpsc::channel();
        let blocked_task = tokio::spawn({
            let blocked = blocked.clone();
            let permits = permits.clone();
            async move {
                blocked
                    .run_mount_probe(
                        Some(MountLookup::Registration(permits)),
                        Instant::now() + PROBE_LIMIT,
                        move || {
                            let _ = started.send(());
                            let _ = waiting.recv();
                        },
                    )
                    .await
            }
        });
        ready.await.unwrap();
        blocked_task.abort();
        assert!(blocked_task.await.is_err());
        assert_eq!(permits.available_permits(), 1);
        let same_mount = tokio::time::timeout(
            Duration::from_millis(30),
            blocked.run_mount_probe(
                Some(MountLookup::Registration(permits.clone())),
                Instant::now() + PROBE_LIMIT,
                || (),
            ),
        )
        .await;
        assert!(same_mount.is_err());
        assert_eq!(permits.available_permits(), 1);
        assert!(matches!(
            healthy
                .run_mount_probe(
                    Some(MountLookup::Registration(permits.clone())),
                    Instant::now() + PROBE_LIMIT,
                    || 42
                )
                .await,
            Ok(42)
        ));
        let last_permit = permits.acquire().await.unwrap();
        let saturated = tokio::time::timeout(
            Duration::from_millis(100),
            healthy.run_mount_probe(
                Some(MountLookup::Registration(permits.clone())),
                Instant::now() + PROBE_LIMIT,
                || 43,
            ),
        )
        .await;
        assert!(matches!(saturated, Ok(Err(ProbeFailure::Failed))));
        assert!(matches!(
            healthy.run_mount_probe(None, Instant::now() + PROBE_LIMIT, || 43).await,
            Ok(43)
        ));
        drop(last_permit);
        release.send(()).unwrap();
    }

    #[test]
    fn successful_collection_time_survives_failed_attempts_but_not_a_new_mount() {
        let collection = |mount: Option<u64>, time, status| ResourceCollection {
            snapshot: ResourceSnapshot {
                id: rbh_entry_store::FileSystemId::new("lab").unwrap(),
                mount_path: "/mnt/lab".into(),
                observed_at: Some(time),
                inventory: FilesystemInventory::unavailable(status, String::new()),
            },
            mount_id: mount.map(MountIdentity::Unique),
            targets: None,
        };
        let mut history = CapacityHistory::default();
        collection(Some(1), 100, CollectionStatus::Collected).snapshot(&mut history);
        assert_eq!(history.data_updated_at(), Some(100));
        let mut history: CapacityHistory = serde_json::from_value(serde_json::to_value(history).unwrap()).unwrap();
        for (time, status) in [(120, CollectionStatus::Partial), (130, CollectionStatus::Error)] {
            let result = collection(None, time, status).snapshot(&mut history);
            assert_eq!(result.observed_at, Some(time));
            assert_eq!(history.data_updated_at(), Some(100));
        }
        collection(Some(2), 140, CollectionStatus::Partial).snapshot(&mut history);
        assert_eq!(history.data_updated_at(), None);
        collection(Some(2), 150, CollectionStatus::Collected).snapshot(&mut history);
        assert_eq!(history.data_updated_at(), Some(150));
    }

    #[test]
    fn incomplete_mdt_query_keeps_targets_from_the_same_mount() {
        let collection = |mount, observed_at, names: &[&str], error: Option<&str>| {
            let mut inventory = FilesystemInventory::unavailable(CollectionStatus::Error, String::new());
            inventory.mount_status = MountStatus::Mounted;
            inventory.mdts = Some(
                names
                    .iter()
                    .map(|name| {
                        mdt_observation(
                            MdtUsage {
                                name: (*name).into(),
                                inodes: Ok(InodeUsage {
                                    total_inodes: 100,
                                    available_inodes: 40,
                                }),
                            },
                            observed_at,
                        )
                    })
                    .collect(),
            );
            inventory.mdt_reason = error.map(str::to_owned);
            ResourceCollection {
                snapshot: ResourceSnapshot {
                    id: rbh_entry_store::FileSystemId::new("lab").unwrap(),
                    mount_path: "/mnt/lab".into(),
                    observed_at: Some(observed_at),
                    inventory,
                },
                mount_id: Some(MountIdentity::Unique(mount)),
                targets: None,
            }
        };
        let mut history = CapacityHistory::default();
        let first = collection(1, 100, &["lab-MDT0000", "lab-MDT0001"], None).snapshot(&mut history);
        assert_eq!(
            first.inventory.mdts.unwrap()[1]
                .inodes
                .sample
                .as_ref()
                .unwrap()
                .observed_at,
            100
        );
        let snapshot = collection(1, 120, &["lab-MDT0000"], Some("query failed")).snapshot(&mut history);
        let mdts = snapshot.inventory.mdts.unwrap();
        assert_eq!(mdts.len(), 2);
        assert_eq!(mdts[0].inodes.sample.as_ref().unwrap().observed_at, 120);
        assert_eq!(mdts[1].inodes.attempted_at, 120);
        assert_eq!(mdts[1].name, "lab-MDT0001");
        assert!(mdts[1].inodes.sample.is_none());

        // Complete query failure retains target names, never inode samples.
        let failed = collection(1, 125, &[], Some("query failed")).snapshot(&mut history);
        for target in failed.inventory.mdts.unwrap() {
            assert!(target.inodes.sample.is_none());
            assert_eq!(target.inodes.attempted_at, 125);
        }
        // A discovered MDT whose inode read fails follows the same contract.
        let failed = mdt_observation(
            MdtUsage {
                name: "lab-MDT0000".into(),
                inodes: Err(std::io::Error::other("inode read failed").into()),
            },
            126,
        );
        assert!(failed.inodes.sample.is_none());
        assert!(matches!(failed.inodes.status, CapacityStatus::Error));
        let snapshot = collection(2, 130, &["lab-MDT0000"], Some("query failed")).snapshot(&mut history);
        assert_eq!(snapshot.inventory.mdts.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn mdt_collection_preserves_completed_samples_and_unknown_targets_at_the_deadline() {
        let (release, blocked) = std::sync::mpsc::channel();
        let measured = |name: &str, total_inodes, available_inodes| MdtUsage {
            name: name.to_owned(),
            inodes: Ok(InodeUsage {
                total_inodes,
                available_inodes,
            }),
        };
        let (mdts, reason) = collect_mdt_usage(
            Arc::default(),
            Instant::now() + Duration::from_millis(250),
            100,
            move |_, report| {
                report(measured("lab-MDT0000", 10, 3));
                report(MdtUsage {
                    name: "lab-MDT0002".to_owned(),
                    inodes: Err(std::io::Error::other("target unavailable").into()),
                });
                report(measured("lab-MDT0005", 0, 0));
                blocked.recv().unwrap();
                Ok(())
            },
        )
        .await;
        release.send(()).unwrap();

        assert_eq!(reason.as_deref(), Some("MDT inode 查询超时"));
        let mdts = mdts.unwrap();
        let [first, missing, zero] = mdts.as_slice() else {
            panic!("expected three discovered targets");
        };
        assert_eq!(first.name, "lab-MDT0000");
        let sample = first.inodes.sample.as_ref().unwrap();
        assert_eq!(
            (
                sample.observed_at,
                sample.total_inodes,
                sample.used_inodes,
                sample.available_inodes
            ),
            (100, 10, 7, 3)
        );
        assert!((sample.used_ratio - 0.7).abs() < f64::EPSILON);
        assert_eq!(missing.name, "lab-MDT0002");
        assert!(matches!(missing.inodes.status, CapacityStatus::Error));
        assert!(missing.inodes.sample.is_none());
        assert_eq!(zero.name, "lab-MDT0005");
        let sample = zero.inodes.sample.as_ref().unwrap();
        assert_eq!(
            (
                sample.total_inodes,
                sample.used_inodes,
                sample.available_inodes,
                sample.used_ratio
            ),
            (0, 0, 0, 0.0)
        );
    }
}
