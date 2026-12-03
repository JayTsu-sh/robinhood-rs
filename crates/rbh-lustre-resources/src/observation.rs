use std::collections::BTreeSet;

use crate::capacity::{Capacity, CapacityStatus};
use rbh_entry_store::{FileSystemConfig, FileSystemId};
use serde::{Deserialize, Serialize};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MountStatus {
    Mounted,
    #[serde(alias = "unmounted", alias = "unknown")]
    Abnormal,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CollectionStatus {
    Pending,
    Collected,
    Partial,
    Unavailable,
    Error,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceSnapshot {
    pub(crate) id: FileSystemId,
    pub(crate) mount_path: String,
    pub(crate) observed_at: Option<u64>,
    #[serde(flatten)]
    pub(crate) inventory: FilesystemInventory,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceView {
    #[serde(flatten)]
    snapshot: ResourceSnapshot,
    preview_available: bool,
    /// Last complete successful collection; independent of the latest attempt.
    data_updated_at: Option<u64>,
    #[serde(skip)]
    writable_tiering_issue: Option<&'static str>,
}

impl ResourceView {
    pub(crate) fn new(snapshot: ResourceSnapshot, config: &FileSystemConfig) -> Self {
        let writable_tiering_issue =
            writable_tiering_issue(config, snapshot.inventory.pools.as_deref().unwrap_or_default());
        let preview_available = snapshot.inventory.mount.is_some() && writable_tiering_issue.is_none();
        let data_updated_at = matches!(snapshot.inventory.collection_status, CollectionStatus::Collected)
            .then_some(snapshot.observed_at)
            .flatten();
        Self {
            writable_tiering_issue,
            data_updated_at,
            snapshot,
            preview_available,
        }
    }

    pub(crate) fn with_data_updated_at(mut self, value: Option<u64>) -> Self {
        self.data_updated_at = value.or(self.data_updated_at);
        self
    }

    pub fn id(&self) -> &FileSystemId {
        &self.snapshot.id
    }

    pub fn mount_path(&self) -> &str {
        &self.snapshot.mount_path
    }

    pub fn mark_mount_abnormal(&mut self, reason: &str) {
        let inventory = &self.snapshot.inventory;
        if matches!(inventory.mount_status, MountStatus::Abnormal) && inventory.reason.as_deref() == Some(reason) {
            return;
        }
        self.data_updated_at = None;
        self.snapshot.observed_at = None;
        self.snapshot.inventory = FilesystemInventory::unavailable(CollectionStatus::Unavailable, reason.to_owned());
        self.preview_available = false;
    }

    pub fn confirm_mount_table_entry(&mut self, source: &str, read_only: bool, mount_info_id: u64) {
        let inventory = &self.snapshot.inventory;
        // The mount table proves presence, while a failed mount probe can still
        // report that the client cannot access this mount.
        if matches!(inventory.mount_status, MountStatus::Abnormal)
            && matches!(inventory.collection_status, CollectionStatus::Error)
        {
            return;
        }
        self.confirm_live_mount(source, read_only, mount_info_id);
    }

    /// An opened directory confirms the path is accessible on this mount.
    pub fn confirm_live_mount(&mut self, source: &str, read_only: bool, mount_info_id: u64) {
        let inventory = &mut self.snapshot.inventory;
        if let Some(mount) = inventory
            .mount
            .as_mut()
            .filter(|mount| mount.source == source && mount.mount_info_id.is_none_or(|id| id == mount_info_id))
        {
            mount.read_only = read_only;
            mount.mount_info_id = Some(mount_info_id);
        } else {
            self.data_updated_at = None;
            self.snapshot.observed_at = None;
            *inventory = FilesystemInventory::pending();
            inventory.mount_status = MountStatus::Mounted;
            inventory.mount = Some(MountResource {
                source: source.to_owned(),
                read_only,
                mount_info_id: Some(mount_info_id),
            });
            self.preview_available = false;
        }
        if read_only {
            inventory.tiering_available = false;
            if inventory.reason.is_none() {
                inventory.reason = Some("read_only_mount".to_owned());
            }
        } else if inventory.reason.as_deref() == Some("read_only_mount") {
            inventory.reason = self.writable_tiering_issue.map(str::to_owned);
            inventory.tiering_available = self.writable_tiering_issue.is_none();
        }
    }
}

pub(crate) fn writable_tiering_issue(config: &FileSystemConfig, pools: &[PoolResource]) -> Option<&'static str> {
    if !config.supports_lustre_hsm() {
        Some("lustre_hsm_capability_required")
    } else if !config.supports_lustre_pool_migration() {
        Some("stripe_and_ost_capabilities_required")
    } else if pools.iter().filter(|pool| pool.eligible).take(2).count() < 2 {
        Some("two_eligible_pools_required")
    } else {
        None
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FilesystemInventory {
    pub(crate) mount_status: MountStatus,
    pub(crate) collection_status: CollectionStatus,
    pub(crate) mount: Option<MountResource>,
    pub(crate) capacity: Capacity,
    pub(crate) pools: Option<Vec<PoolResource>>,
    #[serde(default)]
    pub(crate) ost_indices: Option<BTreeSet<u32>>,
    #[serde(default)]
    pub(crate) osts: Option<Vec<OstResource>>,
    #[serde(default)]
    pub(crate) mdt_names: Option<Vec<String>>,
    #[serde(default)]
    pub(crate) mdts: Option<Vec<MdtResource>>,
    #[serde(default)]
    pub(crate) mdt_reason: Option<String>,
    pub(crate) tiering_available: bool,
    pub(crate) reason: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MountResource {
    pub(crate) source: String,
    pub(crate) read_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) mount_info_id: Option<u64>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PoolResource {
    pub(crate) name: String,
    pub(crate) ost_indices: Option<BTreeSet<u32>>,
    pub(crate) eligible: bool,
    pub(crate) reason: Option<String>,
    pub(crate) capacity: Capacity,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OstResource {
    pub(crate) index: u32,
    pub(crate) capacity: Capacity,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MdtResource {
    pub(crate) name: String,
    pub(crate) inodes: InodeObservation,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InodeObservation {
    pub(crate) status: CapacityStatus,
    pub(crate) attempted_at: u64,
    pub(crate) sample: Option<InodeSample>,
    pub(crate) reason: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InodeSample {
    pub(crate) observed_at: u64,
    pub(crate) total_inodes: u64,
    pub(crate) used_inodes: u64,
    pub(crate) available_inodes: u64,
    pub(crate) used_ratio: f64,
}

impl ResourceSnapshot {
    pub(crate) fn pending(config: &FileSystemConfig) -> Self {
        Self {
            id: config.id.clone(),
            mount_path: config.mount_path.display().to_string(),
            observed_at: None,
            inventory: FilesystemInventory::pending(),
        }
    }
}

impl FilesystemInventory {
    fn pending() -> Self {
        Self {
            mount_status: MountStatus::Abnormal,
            collection_status: CollectionStatus::Pending,
            mount: None,
            capacity: Capacity::pending(),
            pools: None,
            ost_indices: None,
            osts: None,
            mdt_names: None,
            mdts: None,
            mdt_reason: None,
            tiering_available: false,
            reason: Some("collection_pending".to_owned()),
        }
    }

    pub(crate) fn unavailable(collection_status: CollectionStatus, reason: String) -> Self {
        let capacity_status = if matches!(collection_status, CollectionStatus::Unavailable) {
            CapacityStatus::Missing
        } else {
            CapacityStatus::Error
        };
        Self {
            mount_status: MountStatus::Abnormal,
            collection_status,
            mount: None,
            capacity: Capacity::unavailable(capacity_status, reason.clone()),
            pools: None,
            ost_indices: None,
            osts: None,
            mdt_names: None,
            mdts: None,
            mdt_reason: None,
            tiering_available: false,
            reason: Some(reason),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mounted_view() -> ResourceView {
        let config = FileSystemConfig {
            id: FileSystemId::new("testfs").unwrap(),
            mount_path: "/mnt/testfs".into(),
            backend: rbh_entry_store::BackendKind::Lustre,
            capabilities: rbh_entry_store::BackendCapabilities {
                hsm: true,
                stripe: true,
                ost: true,
                ..Default::default()
            },
        };
        let mut snapshot = ResourceSnapshot::pending(&config);
        let inventory = &mut snapshot.inventory;
        inventory.mount_status = MountStatus::Mounted;
        inventory.tiering_available = true;
        inventory.reason = None;
        inventory.mount = Some(MountResource {
            source: "test".into(),
            read_only: false,
            mount_info_id: Some(1),
        });
        inventory.pools = Some(
            ["hot", "cold"]
                .map(|name| PoolResource {
                    name: name.to_owned(),
                    eligible: true,
                    ost_indices: Some(BTreeSet::from([1])),
                    reason: None,
                    capacity: Capacity::pending(),
                })
                .into(),
        );
        ResourceView::new(snapshot, &config)
    }

    #[test]
    fn live_read_only_mount_keeps_read_only_preview() {
        let mut view = mounted_view();
        view.confirm_mount_table_entry("test", true, 1);
        assert!(view.preview_available);
        assert!(!view.snapshot.inventory.tiering_available);
    }

    #[test]
    fn writable_remount_restores_tiering_only_when_the_snapshot_qualifies() {
        for issue in [
            None,
            Some("two_eligible_pools_required"),
            Some("stripe_and_ost_capabilities_required"),
        ] {
            let mut view = mounted_view();
            view.writable_tiering_issue = issue;
            view.confirm_mount_table_entry("test", true, 1);
            view.confirm_mount_table_entry("test", false, 1);
            assert_eq!(view.snapshot.inventory.tiering_available, issue.is_none());
            assert_eq!(view.snapshot.inventory.reason.as_deref(), issue);
        }
    }

    #[test]
    fn descriptor_confirmation_recovers_a_previous_mount_timeout() {
        let mut view = mounted_view();
        view.snapshot.inventory = FilesystemInventory::unavailable(CollectionStatus::Error, "probe_timed_out".into());
        view.confirm_mount_table_entry("test", false, 1);
        assert!(matches!(view.snapshot.inventory.mount_status, MountStatus::Abnormal));
        view.confirm_live_mount("test", false, 1);
        assert!(matches!(view.snapshot.inventory.mount_status, MountStatus::Mounted));
        assert!(matches!(
            view.snapshot.inventory.collection_status,
            CollectionStatus::Pending
        ));
        assert!(!view.preview_available);
    }

    #[test]
    fn old_snapshot_mount_states_deserialize_as_abnormal() {
        for legacy in ["unmounted", "unknown"] {
            let value = serde::de::value::StrDeserializer::<serde::de::value::Error>::new(legacy);
            let status = MountStatus::deserialize(value).unwrap();
            assert!(matches!(status, MountStatus::Abnormal));
        }
    }
}
