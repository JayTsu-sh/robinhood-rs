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
}

impl ResourceView {
    pub(crate) fn new(snapshot: ResourceSnapshot, config: &FileSystemConfig) -> Self {
        let preview_available = config.supports_lustre_pool_migration()
            && snapshot.inventory.mount.is_some()
            && snapshot
                .inventory
                .pools
                .as_ref()
                .is_some_and(|pools| pools.iter().filter(|pool| pool.eligible).take(2).count() == 2);
        Self {
            snapshot,
            preview_available,
        }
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
        self.snapshot.observed_at = None;
        self.snapshot.inventory = FilesystemInventory::unavailable(CollectionStatus::Unavailable, reason.to_owned());
        self.preview_available = false;
    }

    pub fn observed_mount(&self) -> Option<(&str, Option<u64>)> {
        self.snapshot
            .inventory
            .mount
            .as_ref()
            .map(|mount| (mount.source.as_str(), mount.mount_info_id))
    }

    pub fn confirm_live_mount(&mut self, source: &str, read_only: bool, mount_info_id: u64) {
        let inventory = &mut self.snapshot.inventory;
        // The mount table proves presence, while a failed mount probe can still
        // report that the client cannot access this mount.
        if matches!(inventory.mount_status, MountStatus::Abnormal)
            && matches!(inventory.collection_status, CollectionStatus::Error)
        {
            return;
        }
        if let Some(mount) = inventory
            .mount
            .as_mut()
            .filter(|mount| mount.source == source && mount.mount_info_id.is_none_or(|id| id == mount_info_id))
        {
            mount.read_only = read_only;
            mount.mount_info_id = Some(mount_info_id);
        } else {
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
            self.preview_available = false;
        }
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

    #[test]
    fn old_snapshot_mount_states_deserialize_as_abnormal() {
        for legacy in ["unmounted", "unknown"] {
            let value = serde::de::value::StrDeserializer::<serde::de::value::Error>::new(legacy);
            let status = MountStatus::deserialize(value).unwrap();
            assert!(matches!(status, MountStatus::Abnormal));
        }
    }
}
