use sqlx::{MySql, Pool};

use crate::error::{Result, StoreError};

const SCHEMA_VERSION: u32 = 2;

const REQUIRED_TABLES: &[&str] = &[
    "changelog_cursor",
    "classifiers",
    "console_lustre_mount_attempts",
    "console_lustre_resource_ids",
    "console_lustre_resources",
    "entries",
    "filesystem_baselines",
    "filesystem_resource_snapshots",
    "filesystems",
    "lustre_read_heat",
    "migration_alert_barriers",
    "names",
    "policies",
    "policy_configuration_lock",
    "policy_operations",
    "policy_resource_heads",
    "policy_resource_revisions",
    "policy_revisions",
    "policy_run_controls",
    "policy_runs",
    "run_history_generation",
    "run_exception_counts",
    "policy_worker_lock",
    "removed_entries",
    "retired_console_filesystem_ids",
    "scoped_entries",
    "scoped_namespace_edges",
    "scoped_removed_entries",
    "scoped_stripe_items",
    "stripe_items",
];

fn check_version(actual: u32) -> Result<()> {
    if actual != SCHEMA_VERSION {
        return Err(StoreError::SchemaVersion {
            actual,
            expected: SCHEMA_VERSION,
        });
    }
    Ok(())
}

pub(crate) async fn validate(pool: &Pool<MySql>) -> Result<()> {
    let version = sqlx::query_scalar::<_, u32>("SELECT version FROM rbh_schema_baseline WHERE id = 1")
        .fetch_optional(pool)
        .await;
    let actual = match version {
        Ok(Some(version)) => version,
        Ok(None) => return Err(StoreError::SchemaMissing),
        Err(sqlx::Error::Database(error)) if error.code().as_deref() == Some("42S02") => {
            return Err(StoreError::SchemaMissing);
        }
        Err(error) => return Err(error.into()),
    };
    check_version(actual)?;

    let tables = sqlx::query_scalar::<_, String>(
        "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND ENGINE = 'InnoDB'",
    )
    .fetch_all(pool)
    .await?;
    for &table in REQUIRED_TABLES {
        if !tables.iter().any(|name| name == table) {
            return Err(StoreError::SchemaTableMissing(table));
        }
    }

    let generation_exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM run_history_generation WHERE policy_id = 0)")
            .fetch_one(pool)
            .await?;
    if !generation_exists {
        return Err(StoreError::SchemaRowMissing("run_history_generation"));
    }
    let has_registration_origin: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
                       AND TABLE_NAME = 'filesystems' AND COLUMN_NAME = 'registration_origin')",
    )
    .fetch_one(pool)
    .await?;
    if !has_registration_origin {
        return Err(StoreError::SchemaColumnMissing("filesystems.registration_origin"));
    }

    let (configuration, worker): (bool, bool) = sqlx::query_as(
        "SELECT EXISTS(SELECT 1 FROM policy_configuration_lock WHERE id = 1),
                EXISTS(SELECT 1 FROM policy_worker_lock WHERE id = 1)",
    )
    .fetch_one(pool)
    .await?;
    if !configuration {
        return Err(StoreError::SchemaLockMissing("policy_configuration_lock"));
    }
    if !worker {
        return Err(StoreError::SchemaLockMissing("policy_worker_lock"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_schema_version_and_matches_schema_sql() {
        assert!(matches!(
            check_version(0),
            Err(StoreError::SchemaVersion {
                actual: 0,
                expected: SCHEMA_VERSION
            })
        ));
        assert!(check_version(SCHEMA_VERSION).is_ok());
        assert!(
            include_str!("../schema.sql").contains(&format!(
                "INSERT INTO rbh_schema_baseline (id, version) VALUES (1, {SCHEMA_VERSION});"
            )),
            "schema.sql must record SCHEMA_VERSION"
        );
    }
}
