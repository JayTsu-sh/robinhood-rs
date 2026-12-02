use std::{collections::BTreeMap, sync::Arc};

use rbh_entry_store::{FileSystemConfig, FileSystemId};
use serde::{Deserialize, Serialize, Serializer};
use sqlx::{MySql, MySqlPool, QueryBuilder, types::Json};

use crate::{
    capacity::CapacityHistory,
    observation::{CollectionStatus, MountStatus, ResourceSnapshot},
};

#[derive(Clone)]
pub(crate) struct SnapshotRepository {
    pool: MySqlPool,
    observer_id: Arc<str>,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Observation {
    pub(crate) config: FileSystemConfig,
    #[serde(serialize_with = "serialize_stored_resource")]
    pub(crate) resource: ResourceSnapshot,
    pub(crate) boot_id: Option<String>,
    pub(crate) history: CapacityHistory,
}

// The previous daemon must still be able to read snapshots during rollback.
fn serialize_stored_resource<S: Serializer>(resource: &ResourceSnapshot, serializer: S) -> Result<S::Ok, S::Error> {
    if matches!(resource.inventory.mount_status, MountStatus::Mounted) {
        return resource.serialize(serializer);
    }
    let mut stored = serde_json::to_value(resource).map_err(serde::ser::Error::custom)?;
    let legacy_status = if matches!(resource.inventory.collection_status, CollectionStatus::Unavailable) {
        "unmounted"
    } else {
        "unknown"
    };
    stored["mountStatus"] = legacy_status.into();
    stored.serialize(serializer)
}

impl SnapshotRepository {
    pub(crate) fn new(pool: MySqlPool, observer_id: String) -> Self {
        Self {
            pool,
            observer_id: observer_id.into(),
        }
    }

    #[tracing::instrument(skip(self))]
    pub(crate) async fn load(&self, id: &FileSystemId) -> Result<Option<(u64, Observation)>, sqlx::Error> {
        Ok(sqlx::query_as::<_, (u64, Json<Observation>)>(
            "SELECT revision, observation FROM filesystem_resource_snapshots WHERE observer_id = ? AND filesystem_id = ?",
        )
        .bind(self.observer_id.as_bytes())
        .bind(id.as_str())
        .fetch_optional(&self.pool)
        .await?
        .map(|(revision, Json(observation))| (revision, observation)))
    }

    #[tracing::instrument(skip(self, ids))]
    pub(crate) async fn list<'a>(
        &self, ids: impl IntoIterator<Item = &'a FileSystemId>,
    ) -> Result<BTreeMap<FileSystemId, Observation>, sqlx::Error> {
        let mut query =
            QueryBuilder::<MySql>::new("SELECT observation FROM filesystem_resource_snapshots WHERE observer_id = ");
        query
            .push_bind(self.observer_id.as_bytes())
            .push(" AND filesystem_id IN (");
        let mut params = query.separated(", ");
        for id in ids {
            params.push_bind(id.as_str());
        }
        params.push_unseparated(")");
        Ok(query
            .build_query_scalar::<Json<Observation>>()
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(|Json(row)| (row.config.id.clone(), row))
            .collect())
    }

    #[tracing::instrument(skip(self, observation), fields(filesystem = %observation.config.id))]
    pub(crate) async fn save(
        &self, observation: Observation, observed_at: u64, revision: Option<u64>,
    ) -> Result<bool, sqlx::Error> {
        if let Some(revision) = revision {
            let result = sqlx::query(
                r"UPDATE filesystem_resource_snapshots SET revision = revision + 1, observed_at = ?, observation = ?
                  WHERE observer_id = ? AND filesystem_id = ? AND revision = ?",
            )
            .bind(observed_at)
            .bind(Json(&observation))
            .bind(self.observer_id.as_bytes())
            .bind(observation.config.id.as_str())
            .bind(revision)
            .execute(&self.pool)
            .await?;
            return Ok(result.rows_affected() == 1);
        }
        let inserted = sqlx::query(
            "INSERT INTO filesystem_resource_snapshots (observer_id, filesystem_id, observed_at, observation) VALUES (?, ?, ?, ?)",
        ).bind(self.observer_id.as_bytes()).bind(observation.config.id.as_str()).bind(observed_at)
            .bind(Json(&observation)).execute(&self.pool).await;
        match inserted {
            Ok(_) => Ok(true),
            Err(sqlx::Error::Database(error)) if error.is_unique_violation() => Ok(false),
            Err(error) => Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::observation::{FilesystemInventory, ResourceView};
    use rbh_entry_store::{BackendCapabilities, BackendKind};

    #[test]
    fn stores_mount_failures_in_a_rollback_compatible_format() {
        let config = FileSystemConfig {
            id: FileSystemId::new("snapshot-filesystem").unwrap(),
            mount_path: "/mnt/testfs".into(),
            backend: BackendKind::Lustre,
            capabilities: BackendCapabilities::default(),
        };
        let mut resource = ResourceSnapshot::pending(&config);
        resource.inventory =
            FilesystemInventory::unavailable(CollectionStatus::Unavailable, "not_a_lustre_mount".into());
        let stored = serde_json::to_value(Observation {
            config: config.clone(),
            resource,
            boot_id: None,
            history: CapacityHistory::default(),
        })
        .unwrap();
        assert_eq!(stored["resource"]["mountStatus"], "unmounted");
        let reloaded: Observation = serde_json::from_value(stored).unwrap();
        let api = serde_json::to_value(ResourceView::new(reloaded.resource, &config)).unwrap();
        assert_eq!(api["mountStatus"], "abnormal");
        assert_eq!(api["reason"], "not_a_lustre_mount");
    }
}
