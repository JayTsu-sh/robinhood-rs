use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::mysql::MySqlDatabaseError;

use super::PolicyStore;
use crate::PolicyError;

/// Recent reversals between two automatic pool-migration policies.
#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct MigrationAlert {
    filesystem: String,
    first_policy_id: String,
    second_policy_id: String,
    first_pool: String,
    second_pool: String,
    affected_files: u64,
    repeated_files: u64,
    latest_run_id: String,
    latest_at: DateTime<Utc>,
}

pub(super) struct CachedMigrationAlerts {
    refreshed_at: Instant,
    alerts: Vec<MigrationAlert>,
}

const MIGRATION_ALERT_TTL: Duration = Duration::from_secs(15);

impl PolicyStore {
    /// Delete at most 1,000 expired sequence barriers without locking policy configuration.
    #[tracing::instrument(skip(self))]
    pub async fn purge_expired_migration_alert_barriers(&self) -> Result<u64, PolicyError> {
        let result = sqlx::query(
            "DELETE FROM migration_alert_barriers
             WHERE finished_at < UTC_TIMESTAMP(6) - INTERVAL 24 HOUR
             ORDER BY finished_at, operation_id LIMIT 1000",
        )
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected())
    }

    #[tracing::instrument(skip(self))]
    pub async fn migration_alerts(&self) -> Result<Vec<MigrationAlert>, PolicyError> {
        // All console sessions see the same history. Share one refresh across concurrent reads.
        let mut cached = self.migration_alerts.lock().await;
        if let Some(snapshot) = cached.as_ref()
            && snapshot.refreshed_at.elapsed() < MIGRATION_ALERT_TTL
        {
            return Ok(snapshot.alerts.clone());
        }

        let alerts = self.query_migration_alerts().await?;
        *cached = Some(CachedMigrationAlerts {
            refreshed_at: Instant::now(),
            alerts: alerts.clone(),
        });
        Ok(alerts)
    }

    async fn query_migration_alerts(&self) -> Result<Vec<MigrationAlert>, PolicyError> {
        // Reservations for a FID are serialized. Manual or unresolved moves break its automatic sequence.
        let result = sqlx::query_as(
            "WITH candidates AS (
                SELECT id FROM policy_operations FORCE INDEX (idx_policy_operations_migration_history)
                WHERE action = 'lustre.pool_migrate' AND state = 'completed'
                  AND finished_at >= UTC_TIMESTAMP(6) - INTERVAL 24 HOUR
                UNION ALL
                SELECT id FROM policy_operations
                WHERE pending_migration_fs IS NOT NULL AND state = 'unknown'
            ), recent AS (
                SELECT o.id, o.run_id, CAST(o.filesystem AS BINARY) AS filesystem, o.fid,
                       r.policy_id, r.trigger_source,
                       CAST(JSON_VALUE(o.migration_plan, '$.sourcePool') AS BINARY) AS source_pool,
                       CASE WHEN o.state = 'completed'
                            AND JSON_VALUE(o.completion_evidence, '$.source') = 'lustre_layout'
                            AND BINARY JSON_VALUE(o.completion_evidence, '$.pool') =
                                BINARY JSON_VALUE(o.migration_plan, '$.targetPool')
                            AND JSON_TYPE(JSON_EXTRACT(o.completion_evidence, '$.ostIndices')) = 'ARRAY'
                            AND JSON_LENGTH(o.completion_evidence, '$.ostIndices') > 0
                       THEN CAST(JSON_VALUE(o.completion_evidence, '$.pool') AS BINARY) END AS target_pool,
                       CASE WHEN JSON_TYPE(JSON_EXTRACT(o.completion_evidence, '$.observedAtMicros')) = 'INTEGER'
                       THEN CAST(JSON_VALUE(o.completion_evidence, '$.observedAtMicros') AS SIGNED) END AS observed
                FROM candidates c JOIN policy_operations o ON o.id = c.id JOIN policy_runs r ON r.id = o.run_id
                UNION ALL
                SELECT operation_id, NULL, CAST(filesystem AS BINARY), fid, NULL, NULL, NULL, NULL, NULL
                FROM migration_alert_barriers
                WHERE finished_at >= UTC_TIMESTAMP(6) - INTERVAL 24 HOUR
            ), observations AS (
                SELECT recent.*,
                       CASE WHEN observed BETWEEN TIMESTAMPDIFF(MICROSECOND, '1970-01-01', UTC_TIMESTAMP(6) - INTERVAL 24 HOUR)
                                              AND TIMESTAMPDIFF(MICROSECOND, '1970-01-01', UTC_TIMESTAMP(6))
                       THEN TIMESTAMPADD(MICROSECOND, observed, '1970-01-01 00:00:00.000000') END AS observed_at
                FROM recent
            ), adjacent AS (
                SELECT observations.*,
                       LAG(id) OVER file_history AS previous_id,
                       LAG(policy_id) OVER file_history AS previous_policy,
                       LAG(trigger_source) OVER file_history AS previous_trigger,
                       LAG(source_pool) OVER file_history AS previous_source,
                       LAG(target_pool) OVER file_history AS previous_target,
                       LAG(observed_at) OVER file_history AS previous_observed_at
                FROM observations
                WINDOW file_history AS (PARTITION BY filesystem, fid ORDER BY id)
            ), reversals AS (
                SELECT id, run_id, filesystem, fid, observed_at, previous_id,
                       LEAST(policy_id, previous_policy) AS first_policy,
                       GREATEST(policy_id, previous_policy) AS second_policy,
                       LEAST(source_pool, target_pool) AS first_pool,
                       GREATEST(source_pool, target_pool) AS second_pool
                FROM adjacent
                WHERE trigger_source = 'scheduled' AND previous_trigger = 'scheduled'
                  AND policy_id <> previous_policy AND source_pool <> target_pool
                  AND observed_at >= previous_observed_at
                  AND source_pool = previous_target AND target_pool = previous_source
            ), evidence AS (
                SELECT reversals.*,
                       previous_id = LAG(id) OVER (
                           PARTITION BY filesystem, fid, first_policy, second_policy, first_pool, second_pool
                           ORDER BY id
                       ) AS repeated,
                       FIRST_VALUE(run_id) OVER (
                           PARTITION BY filesystem, first_policy, second_policy, first_pool, second_pool
                           ORDER BY observed_at DESC, id DESC
                       ) AS latest_run
                FROM reversals
            )
            SELECT CAST(filesystem AS CHAR) AS filesystem,
                   CAST(first_policy AS CHAR) AS first_policy_id, CAST(second_policy AS CHAR) AS second_policy_id,
                   CAST(first_pool AS CHAR) AS first_pool, CAST(second_pool AS CHAR) AS second_pool,
                   CAST(COUNT(DISTINCT fid) AS UNSIGNED) AS affected_files,
                   CAST(COUNT(DISTINCT CASE WHEN repeated THEN fid END) AS UNSIGNED) AS repeated_files,
                   CAST(MAX(latest_run) AS CHAR) AS latest_run_id, CAST(MAX(observed_at) AS DATETIME(6)) AS latest_at
            FROM evidence
            GROUP BY filesystem, first_policy, second_policy, first_pool, second_pool
            ORDER BY latest_at DESC, first_policy, second_policy",
        )
        .fetch_all(&self.pool)
        .await;
        match result {
            Err(sqlx::Error::Database(error))
                if error
                    .try_downcast_ref::<MySqlDatabaseError>()
                    .is_some_and(|error| error.number() == 1176) =>
            {
                Err(PolicyError::MigrationHistoryIndexMissing)
            }
            result => result.map_err(Into::into),
        }
    }
}
