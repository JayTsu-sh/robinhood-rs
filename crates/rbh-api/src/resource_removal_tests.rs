//! Isolated HTTP regression for MariaDB snapshot-conflict recovery.
use crate::{PolicyWriters, ResourceAdministration, handlers::scoped_api_tests::state_without_database_connection};
use axum::http::{StatusCode, header::AUTHORIZATION};
use axum_test::TestServer;
use rbh_entry_store::{EntryStore, FileSystemId};
use rbh_lustre_resources::ResourceObservations;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

#[tokio::test]
#[ignore = "requires isolated MariaDB; run separately from other database tests"]
async fn snapshot_conflicts_retry_boundedly_and_keep_exhausted_intent_recoverable() {
    let database = std::env::var("RBH_TEST_DATABASE_URL").unwrap();
    let directory = tempfile::tempdir().unwrap();
    let entries = EntryStore::connect(&database).await.unwrap();
    let mut app = state_without_database_connection();
    app.entry_store = entries.clone();
    app.policy_store = rbh_policy::PolicyStore::new(entries.pool().clone()).with_configured_filesystems([]);
    let observer = uuid::Uuid::new_v4().simple().to_string();
    let observations = ResourceObservations::new(entries.pool().clone(), observer.clone(), Vec::new());
    let admin = ResourceAdministration::new(
        app,
        observations.clone(),
        observer.clone(),
        Some(directory.path().canonicalize().unwrap()),
    )
    .unwrap();
    let writer = PolicyWriters::from_digest_json(
        &json!({"mount-operator": hex::encode(Sha256::digest("mount-rest-test"))}).to_string(),
    )
    .unwrap();
    let mut server = TestServer::new(admin.clone().routes(writer)).unwrap();
    server.add_header(AUTHORIZATION, "Bearer mount-rest-test");
    let counter = format!("snapshot_retry_{}", uuid::Uuid::new_v4().simple());
    let trigger = format!("trg_{counter}");
    // The nontransactional counter survives rollback. Keep the same trigger
    // and counter across cases so prepared DELETE statements remain valid.
    sqlx::query(&format!(
        "CREATE TABLE {counter} (filesystem_id VARCHAR(64) PRIMARY KEY,
         attempts BIGINT UNSIGNED NOT NULL, conflicts BIGINT UNSIGNED NOT NULL) ENGINE=MEMORY"
    ))
    .execute(entries.pool())
    .await
    .unwrap();
    sqlx::query(&format!(
        "CREATE TRIGGER {trigger} BEFORE DELETE ON filesystem_resource_snapshots FOR EACH ROW
         BEGIN
           IF OLD.observer_id = UNHEX('{}') AND EXISTS (
             SELECT 1 FROM {counter} WHERE filesystem_id = OLD.filesystem_id
           ) THEN
             UPDATE {counter} SET attempts = attempts + 1 WHERE filesystem_id = OLD.filesystem_id;
             IF (SELECT attempts <= conflicts FROM {counter} WHERE filesystem_id = OLD.filesystem_id) THEN
               SIGNAL SQLSTATE 'HY000' SET MYSQL_ERRNO = 1020, MESSAGE_TEXT = 'injected snapshot conflict';
             END IF;
           END IF;
         END",
        hex::encode(observer.as_bytes())
    ))
    .execute(entries.pool())
    .await
    .unwrap();

    for conflicts in [1u64, 3] {
        let view = admin
            .seed_managed_registration(json!({
                "name": "snapshot retry fixture",
                "mount": { "type": "managed", "filesystem": "testfs", "mgsNids": "192.0.2.1@tcp", "autoMount": false }
            }))
            .await;
        let id = FileSystemId::new(view["id"].as_str().unwrap()).unwrap();
        sqlx::query(&format!("INSERT INTO {counter} VALUES (?, 0, ?)"))
            .bind(id.as_str())
            .bind(conflicts)
            .execute(entries.pool())
            .await
            .unwrap();
        let endpoint = format!("/api/filesystems/management/{id}");
        let result = server.post(&endpoint).json(&json!({"action": "unmount"})).await;
        if conflicts == 1 {
            result.assert_status(StatusCode::NO_CONTENT);
        } else {
            result.assert_status(StatusCode::INTERNAL_SERVER_ERROR);
            assert_eq!(result.json::<Value>()["error"], "internal error");
            assert!(entries.get_filesystem(&id).await.unwrap().is_some());
            let pending: sqlx::types::Json<Value> = sqlx::query_scalar(
                "SELECT metadata FROM console_lustre_resources WHERE observer_id = ? AND filesystem_id = ?",
            )
            .bind(observer.as_bytes())
            .bind(id.as_str())
            .fetch_one(entries.pool())
            .await
            .unwrap();
            assert_eq!(
                pending.0["removePending"], true,
                "exhausted retries must retain recoverable intent"
            );
            server
                .post(&endpoint)
                .json(&json!({"action": "unmount"}))
                .await
                .assert_status(StatusCode::NO_CONTENT);
        }
        let attempts: u64 = sqlx::query_scalar(&format!("SELECT attempts FROM {counter} WHERE filesystem_id = ?"))
            .bind(id.as_str())
            .fetch_one(entries.pool())
            .await
            .unwrap();
        assert_eq!(attempts, conflicts + 1);
        assert!(entries.get_filesystem(&id).await.unwrap().is_none());
        assert!(!observations.contains(&id));
        let snapshots: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM filesystem_resource_snapshots WHERE filesystem_id = ?")
                .bind(id.as_str())
                .fetch_one(entries.pool())
                .await
                .unwrap();
        assert_eq!(snapshots, 0);
    }
    drop(server);
    // Close prepared-statement sessions before dropping trigger dependencies.
    entries.pool().close().await;
    let cleanup = sqlx::MySqlPool::connect(&database).await.unwrap();
    sqlx::query(&format!("DROP TRIGGER {trigger}"))
        .execute(&cleanup)
        .await
        .unwrap();
    sqlx::query(&format!("DROP TABLE {counter}"))
        .execute(&cleanup)
        .await
        .unwrap();
    cleanup.close().await;
}
