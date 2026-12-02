use std::time::Duration;

use rbh_policy::PolicyStore;
use tokio_util::sync::CancellationToken;

/// Each autocommit batch releases its locks before the next iteration.
pub(crate) async fn run(store: PolicyStore, cancel: CancellationToken) {
    loop {
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => return,
            result = store.purge_expired_migration_alert_barriers() => result,
        };
        let delay = match result {
            Ok(0) => Duration::from_secs(60),
            Ok(deleted) => {
                tracing::debug!(deleted, "purged expired migration alert barriers");
                Duration::from_secs(1)
            }
            Err(error) => {
                tracing::warn!(%error, "failed to purge expired migration alert barriers; retrying in 60 seconds");
                Duration::from_secs(60)
            }
        };
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return,
            _ = tokio::time::sleep(delay) => {}
        }
    }
}
