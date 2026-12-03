use axum::http::StatusCode;
use axum_test::TestServer;
use lustre_api::LuFid;
use rbh_entry_store::{EntryStore, fid_codec};
use serde_json::{Value, json};

use crate::handlers::scoped_api_tests::{archive_policy, policy_test_server, state_without_database_connection};

async fn history_fixture(prefix: &str) -> (EntryStore, TestServer, u64, String) {
    let entries = EntryStore::connect(&std::env::var("RBH_TEST_DATABASE_URL").unwrap())
        .await
        .unwrap();
    let name = format!("history-{prefix}-{}", uuid::Uuid::new_v4().simple());
    let mut document = archive_policy("history-fixture", &name);
    document["spec"]["execution"]
        .as_object_mut()
        .unwrap()
        .remove("activation");
    let policy = sqlx::query("INSERT INTO policies (name, definition, revision, enabled) VALUES (?, ?, 2, FALSE)")
        .bind(format!("{name}-current"))
        .bind(&document)
        .execute(entries.pool())
        .await
        .unwrap()
        .last_insert_id();
    let mut current = document.clone();
    current["metadata"]["name"] = json!(format!("{name}-current"));
    sqlx::query("INSERT INTO policy_revisions (policy_id, revision, definition) VALUES (?, 1, ?), (?, 2, ?)")
        .bind(policy)
        .bind(&document)
        .bind(policy)
        .bind(&current)
        .execute(entries.pool())
        .await
        .unwrap();
    let mut state = state_without_database_connection();
    state.policy_store = rbh_policy::PolicyStore::new(entries.pool().clone());
    state.entry_store = entries.clone();
    (entries, policy_test_server(state), policy, name)
}

async fn insert_run(entries: &EntryStore, policy: u64, revision: u64, state: &str, trigger_source: &str) -> u64 {
    sqlx::query(
        "INSERT INTO policy_runs (policy_id, revision, state, trigger_source, estimated_bytes) VALUES (?, ?, ?, ?, 9007199254740993)",
    )
    .bind(policy)
    .bind(revision)
    .bind(state)
    .bind(trigger_source)
    .execute(entries.pool())
    .await
    .unwrap()
    .last_insert_id()
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn migration_alerts_count_recent_confirmed_automatic_reversals_for_both_policies() {
    let (entries, server, cooling, filesystem) = history_fixture("reversals").await;
    let (_, _, warming, _) = history_fixture("reverse-policy").await;
    let (_, _, retiring, _) = history_fixture("deleted-reversal-policy").await;
    let retired_manual = insert_run(&entries, retiring, 1, "finished", "manual").await;
    let retired_manual_return = insert_run(&entries, retiring, 1, "finished", "manual").await;
    let retired_scheduled = insert_run(&entries, retiring, 1, "finished", "scheduled").await;
    let down = insert_run(&entries, cooling, 1, "finished", "scheduled").await;
    let up = insert_run(&entries, warming, 1, "finished", "scheduled").await;
    let down_again = insert_run(&entries, cooling, 1, "finished", "scheduled").await;
    let manual = insert_run(&entries, cooling, 1, "finished", "manual").await;
    let unresolved = insert_run(&entries, warming, 1, "running", "scheduled").await;

    for (file, run, source, target, age_seconds) in [
        (1, down, "hot", "cold", 300),
        (1, up, "cold", "hot", 200),
        (1, down_again, "hot", "cold", 100),
        (2, down, "hot", "cold", 300),
        (2, up, "cold", "hot", 200),
        (2, manual, "hot", "cold", 100),
        (3, down, "hot", "cold", 90_000),
        (3, up, "cold", "hot", 200),
        (4, manual, "hot", "cold", 300),
        (4, up, "cold", "hot", 200),
        (5, down, "hot", "cold", 300),
        (5, up, "cold", "hot", 200),
        (6, down, "hot", "cold", 300),
        (6, unresolved, "cold", "other", 250),
        (6, up, "cold", "hot", 200),
        (7, down, "hot", "cold", 300),
        (7, up, "cold", "hot", 200),
        (8, down, "hot", "cold", 300),
        (8, up, "cold", "hot", 200),
        // The layout clock can lead the journal clock. An unresolved
        // reservation still breaks the sequence in journal order.
        (9, down, "hot", "cold", 300),
        (9, unresolved, "cold", "other", 160),
        (9, up, "cold", "hot", 200),
        // Removing the manual moves must never splice the surviving policies together.
        (10, down, "hot", "cold", 400),
        (10, retired_manual, "cold", "hot", 300),
        (10, retired_manual_return, "hot", "cold", 200),
        (10, up, "cold", "hot", 100),
        // Cache an alert involving the retiring policy to check eviction at commit.
        (11, retired_scheduled, "hot", "cold", 300),
        (11, up, "cold", "hot", 200),
    ] {
        let observed_pool = if file == 5 && run == up { "other" } else { target };
        let observed_age_seconds = if file == 7 && run == down { 90_000 } else { age_seconds };
        let is_unresolved = run == unresolved;
        sqlx::query(
            "INSERT INTO policy_operations (run_id, filesystem, fid, action, state, size,
                migration_plan, completion_evidence, finished_at, checked_at)
             VALUES (?, ?, ?, 'lustre.pool_migrate', ?, 4096, ?,
                JSON_OBJECT('source', 'lustre_layout', 'pool', ?, 'ostIndices', JSON_ARRAY(8),
                    'observedAtMicros', TIMESTAMPDIFF(MICROSECOND, '1970-01-01', TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(6)))),
                TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(6)), TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(6)))",
        )
        .bind(run)
        .bind(&filesystem)
        .bind(fid_codec::encode(&LuFid::new(0x200000401, file, 0)).to_vec())
        .bind(if is_unresolved { "unknown" } else { "completed" })
        .bind(json!({"sourcePool": source, "targetPool": target}))
        .bind(observed_pool)
        .bind((file != 8 || run != up).then_some(-observed_age_seconds))
        .bind((!is_unresolved).then_some(-age_seconds))
        .bind(-age_seconds)
        .execute(entries.pool())
        .await
        .unwrap();
    }

    let response = server.get("/api/policies/migration-alerts").await;
    response.assert_status_ok();
    let alerts = response.json::<Vec<Value>>();
    let matching: Vec<_> = alerts
        .iter()
        .filter(|alert| alert["filesystem"] == filesystem)
        .collect();
    assert_eq!(matching.len(), 2, "{alerts:?}");
    let retiring_id = retiring.to_string();
    assert!(matching.iter().any(|alert| alert["secondPolicyId"] == retiring_id));

    server
        .delete(&format!("/api/policies/{retiring}"))
        .await
        .assert_status(StatusCode::NO_CONTENT);
    let alerts = server.get("/api/policies/migration-alerts").await.json::<Vec<Value>>();
    let matching: Vec<_> = alerts
        .iter()
        .filter(|alert| alert["filesystem"] == filesystem)
        .collect();
    assert_eq!(matching.len(), 1, "{alerts:?}");
    let alert = matching[0];
    assert_eq!(alert["firstPolicyId"], cooling.to_string());
    assert_eq!(alert["secondPolicyId"], warming.to_string());
    assert_eq!(alert["firstPool"], "cold");
    assert_eq!(alert["secondPool"], "hot");
    assert_eq!(alert["affectedFiles"], 2);
    assert_eq!(alert["repeatedFiles"], 1);
    assert_eq!(alert["latestRunId"], down_again.to_string());
    assert!(alert["latestAt"].is_string());

    check_barrier_expiry(&entries, &filesystem, retiring).await;
}

async fn check_barrier_expiry(entries: &EntryStore, filesystem: &str, fixture_policy_id: u64) {
    // Reserve synthetic operation IDs above the real operations in this test database.
    let first_id = (1_u64 << 63) + 1024 * fixture_policy_id;
    let recent_id = first_id + 1001;
    let future_id = recent_id + 1;
    let fid = fid_codec::encode(&LuFid::new(0x200000401, 12, 0));
    let mut insert =
        sqlx::QueryBuilder::new("INSERT INTO migration_alert_barriers (operation_id, filesystem, fid, finished_at) ");
    insert.push_values(first_id..=future_id, |mut row, id| {
        let timestamp = match id {
            id if id == recent_id => "UTC_TIMESTAMP(6) - INTERVAL 23 HOUR",
            id if id == future_id => "UTC_TIMESTAMP(6) + INTERVAL 1 HOUR",
            _ => "UTC_TIMESTAMP(6) - INTERVAL 25 HOUR",
        };
        row.push_bind(id)
            .push_bind(filesystem)
            .push_bind(fid.as_slice())
            .push(timestamp);
    });
    insert.build().execute(entries.pool()).await.unwrap();

    let store = rbh_policy::PolicyStore::new(entries.pool().clone());
    assert_eq!(store.purge_expired_migration_alert_barriers().await.unwrap(), 1000);
    let remaining_expired: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM migration_alert_barriers WHERE operation_id >= ? AND operation_id < ?",
    )
    .bind(first_id)
    .bind(recent_id)
    .fetch_one(entries.pool())
    .await
    .unwrap();
    assert!(remaining_expired > 0, "one cleanup must leave work for the next batch");

    // Other fixtures can contribute expired rows in the same disposable database.
    let expired: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM migration_alert_barriers WHERE finished_at < UTC_TIMESTAMP(6) - INTERVAL 24 HOUR",
    )
    .fetch_one(entries.pool())
    .await
    .unwrap();
    for _ in 0..(expired as u64).div_ceil(1000) {
        let count = store.purge_expired_migration_alert_barriers().await.unwrap();
        assert!((1..=1000).contains(&count));
    }
    assert_eq!(store.purge_expired_migration_alert_barriers().await.unwrap(), 0);
    let remaining: Vec<u64> = sqlx::query_scalar(
        "SELECT operation_id FROM migration_alert_barriers WHERE operation_id BETWEEN ? AND ? ORDER BY operation_id",
    )
    .bind(first_id)
    .bind(future_id)
    .fetch_all(entries.pool())
    .await
    .unwrap();
    assert_eq!(remaining, [recent_id, future_id]);
}

#[tokio::test]
async fn run_control_rejects_approve_action_and_awaiting_approval_filter() {
    let server = policy_test_server(state_without_database_connection());
    server
        .post("/api/runs/123/control")
        .json(&json!({"action": "approve"}))
        .await
        .assert_status_unprocessable_entity();
    server
        .get("/api/runs?state=awaiting_approval")
        .await
        .assert_status_bad_request();
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn operator_controls_are_persisted_and_history_keeps_file_evidence() {
    let (entries, server, policy, _) = history_fixture("controls").await;
    sqlx::query("UPDATE policies SET enabled = TRUE WHERE id = ?")
        .bind(policy)
        .execute(entries.pool())
        .await
        .unwrap();
    let run = insert_run(&entries, policy, 2, "queued", "manual").await;
    let control = format!("/api/runs/{run}/control");
    for (action, expected) in [("pause", "paused"), ("resume", "queued"), ("cancel", "cancelled")] {
        server
            .post(&control)
            .json(&json!({"action": action}))
            .await
            .assert_status(StatusCode::NO_CONTENT);
        let current = server.get(&format!("/api/runs/{run}")).await.json::<Value>();
        assert_eq!(current["state"], expected);
        assert_eq!(current["finishedAt"].is_string(), expected == "cancelled");
        assert!(current.get("approvedBy").is_none());
    }
    server
        .post(&control)
        .json(&json!({"action": "resume"}))
        .await
        .assert_status_bad_request();
    server
        .post(&control)
        .json(&json!({"action": "approve"}))
        .await
        .assert_status_unprocessable_entity();

    let fid = fid_codec::encode(&LuFid::new(0x200000401, 115, 0));
    sqlx::query(
        "INSERT INTO policy_operations (run_id, filesystem, fid, action, state, size, paths, attempt_count, finished_at)
         VALUES (?, 'history-fixture', ?, 'lustre.pool_migrate', 'completed', 256, '[\"/team/report.bin\"]', 3, UTC_TIMESTAMP(6))",
    ).bind(run).bind(&fid[..]).execute(entries.pool()).await.unwrap();

    let operations = server.get(&format!("/api/runs/{run}/operations?path=report.bin")).await;
    operations.assert_status_ok();
    assert_eq!(operations.json::<Value>()["items"][0]["attemptCount"], 3);
    let summary = server.get(&format!("/api/runs/summary?policyId={policy}")).await;
    summary.assert_status_ok();
    let summary = summary.json::<Value>();
    assert_eq!(summary["total"], 1);
    assert!(summary.get("awaitingApproval").is_none());
    assert_eq!(summary["completedLogicalBytes"], "256");
    let telemetry = server.get(&format!("/api/runs/{run}/telemetry")).await;
    telemetry.assert_status_ok();
    let telemetry = telemetry.json::<Value>();
    assert_eq!(telemetry["controls"][0]["action"], "cancel");
    assert!(telemetry["controls"][0].get("actor").is_none());
    assert_eq!(telemetry["completions"][0]["logicalBytes"], "256");
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn run_history_filters_before_paging_and_reads_pinned_revisions() {
    let (entries, server, policy, original_name) = history_fixture("runs").await;
    sqlx::query(
        "UPDATE policy_revisions
         SET definition = JSON_SET(JSON_REMOVE(definition, '$.spec.rules.entries[0].action'),
             '$.spec.rules.defaults', JSON_OBJECT('action', JSON_OBJECT(
                 'type', 'lustre.pool_migrate',
                 'params', JSON_OBJECT('sourcePool', 'hot', 'targetPool', 'cold', 'maxFileBytes', '1GiB'))))
         WHERE policy_id = ? AND revision = 1",
    )
    .bind(policy)
    .execute(entries.pool())
    .await
    .unwrap();
    let old = insert_run(&entries, policy, 1, "finished", "manual").await;
    let recent = insert_run(&entries, policy, 2, "deferred", "scheduled").await;
    let other = history_fixture("runs").await;
    let unrelated = insert_run(&entries, other.2, 1, "finished", "scheduled").await;
    let list = format!("/api/runs?policyId={policy}&limit=1");
    let response = server.get(&list).await;
    response.assert_status_ok();
    let page = response.json::<Value>();
    assert_eq!(page["items"][0]["id"], recent);
    assert_eq!(page["items"][0]["isPoolMigration"], false);
    assert_eq!(page["nextCursor"], recent.to_string());
    let response = server.get(&format!("{list}&beforeId={recent}")).await;
    response.assert_status_ok();
    let page = response.json::<Value>();
    assert_eq!(page["items"].as_array().unwrap().len(), 1);
    assert_eq!(page["items"][0]["id"], old);
    assert_eq!(page["items"][0]["isPoolMigration"], true);
    assert!(page["nextCursor"].is_null());
    let response = server.get(&format!("{list}&state=finished&runId={old}")).await;
    response.assert_status_ok();
    assert_eq!(response.json::<Value>()["items"][0]["policyName"], original_name);
    let response = server.get(&format!("{list}&runId={unrelated}")).await;
    response.assert_status_ok();
    assert_eq!(response.json::<Value>()["items"], json!([]));
    let response = server
        .get(&format!("/api/runs?policyName={original_name}&state=finished"))
        .await;
    response.assert_status_ok();
    assert_eq!(response.json::<Value>()["items"][0]["id"], old);
    for query in ["limit=0", "limit=101", "state=completed", "runId=bad"] {
        server
            .get(&format!("/api/runs?{query}"))
            .await
            .assert_status_bad_request();
    }

    let large_revision = 9_007_199_254_740_993_u64;
    sqlx::query(
        "INSERT INTO policy_revisions (policy_id, revision, definition)
        SELECT policy_id, ?, definition FROM policy_revisions WHERE policy_id = ? AND revision = 2",
    )
    .bind(large_revision)
    .bind(policy)
    .execute(entries.pool())
    .await
    .unwrap();
    sqlx::query("UPDATE policies SET revision = ? WHERE id = ?")
        .bind(large_revision)
        .bind(policy)
        .execute(entries.pool())
        .await
        .unwrap();
    let response = server
        .get(&format!("/api/policies/{policy}?includeLatestRun=true"))
        .await;
    response.assert_status_ok();
    let row = response.json::<Value>();
    assert_eq!(row["idExact"], policy.to_string());
    assert_eq!(row["revisionExact"], "9007199254740993");

    let response = server.get(&format!("/api/runs/{old}")).await;
    response.assert_status_ok();
    let run = response.json::<Value>();
    assert_eq!(run["revision"], 1);
    assert_eq!(run["idExact"], old.to_string());
    assert_eq!(run["revisionExact"], "1");
    assert_eq!(run["policyIdExact"], policy.to_string());
    assert_eq!(run["policyName"], original_name);
    assert_eq!(run["activationMode"], "preview");
    assert_eq!(run["isPoolMigration"], true);
    assert_eq!(run["policyMode"], "continuous");
    assert_eq!(run["triggerSource"], "manual");
    assert!(run.get("requestedBy").is_none());
    assert_eq!(run["estimatedBytesExact"], "9007199254740993");
    assert!(run["startedAt"].is_null());
    sqlx::query("INSERT INTO policy_run_controls (run_id, action) VALUES (?, 'pause')")
        .bind(old)
        .execute(entries.pool())
        .await
        .unwrap();
    let response = server.delete(&format!("/api/policies/{policy}")).await;
    response.assert_status(StatusCode::NO_CONTENT);
    for id in [old, recent] {
        server.get(&format!("/api/runs/{id}")).await.assert_status_not_found();
    }
    assert_eq!(server.get(&list).await.json::<Value>()["items"], json!([]));
    let controls: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM policy_run_controls WHERE run_id = ?")
        .bind(old)
        .fetch_one(entries.pool())
        .await
        .unwrap();
    assert_eq!(controls, 0);
    server.get(&format!("/api/runs/{unrelated}")).await.assert_status_ok();
    let revision = server.get(&format!("/api/policies/{policy}/revisions/1")).await;
    revision.assert_status_ok();
    assert_eq!(
        revision.json::<Value>()["definition"]["metadata"]["name"],
        original_name
    );
    server.get("/api/runs/0").await.assert_status_not_found();
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn run_search_predicates_precede_cursor_pagination() {
    let (entries, server, policy, name) = history_fixture("search-contract").await;
    sqlx::query("UPDATE policy_revisions SET definition = JSON_SET(definition, '$.metadata.name', IF(revision = 1, 'Release-7-v2', 'Ordinary')) WHERE policy_id = ?")
        .bind(policy).execute(entries.pool()).await.unwrap();
    let old = insert_run(&entries, policy, 1, "finished", "manual").await;
    let paused = insert_run(&entries, policy, 2, "paused", "scheduled").await;
    insert_run(&entries, policy, 2, "finished", "scheduled").await;
    // Thousands of newer non-matches must not consume the page or force client scanning.
    for _ in 0..11 {
        sqlx::query("INSERT INTO policy_runs (policy_id, revision, state, trigger_source) SELECT policy_id, revision, state, trigger_source FROM policy_runs WHERE policy_id = ? AND revision = 2 AND state = 'finished'")
            .bind(policy).execute(entries.pool()).await.unwrap();
    }
    sqlx::query("INSERT INTO policy_operations (run_id, filesystem, fid, action, state, size) VALUES (?, ?, ?, 'lustre.hsm.archive', 'failed', 1)")
        .bind(old).bind(&name).bind(fid_codec::encode(&LuFid::new(0x200000401, 1, 0)).to_vec())
        .execute(entries.pool()).await.unwrap();
    for (query, expected) in [
        ("policyName=release", Some(old)),
        ("policyName=7", Some(old)),
        ("policyName=0001", Some(old)),
        ("policyName=v1", Some(old)),
        ("policyName=%E4%BF%AE%E8%AE%A2%201", Some(old)),
        ("policyName=v7", None),
        ("policyName=v2&group=exceptions", None),
        ("policyName=missing", None),
        ("group=running", None),
        ("group=paused", Some(paused)),
        ("group=exceptions", Some(old)),
        ("group=ended&policyName=v1", Some(old)),
    ] {
        let response = server
            .get(&format!("/api/runs?policyId={policy}&limit=1&{query}"))
            .await;
        response.assert_status_ok();
        let page = response.json::<Value>();
        let ids: Vec<_> = page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].as_u64().unwrap())
            .collect();
        assert_eq!(ids, expected.into_iter().collect::<Vec<_>>(), "{query}: {page}");
        assert!(page["nextCursor"].is_null(), "{query}: {page}");
    }
    let first = server
        .get(&format!("/api/runs?policyId={policy}&limit=1&group=ended"))
        .await
        .json::<Value>();
    assert!(first["nextCursor"].is_string());
    let cursor = first["nextCursor"].as_str().unwrap();
    let next = server
        .get(&format!(
            "/api/runs?policyId={policy}&limit=1&group=ended&beforeId={cursor}"
        ))
        .await
        .json::<Value>();
    assert!(next["items"][0]["id"].as_u64().unwrap() < first["items"][0]["id"].as_u64().unwrap());
    for query in ["group=invalid", "policyName=v18446744073709551616"] {
        server
            .get(&format!("/api/runs?{query}"))
            .await
            .assert_status_bad_request();
    }
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn policy_inventory_prefers_active_runs_and_falls_back_to_latest() {
    let (entries, server, policy, _) = history_fixture("latest").await;
    let detail = format!("/api/policies/{policy}?includeLatestRun=true");
    let response = server.get(&detail).await;
    response.assert_status_ok();
    assert!(response.json::<Value>()["latestRun"].is_null());

    let active = insert_run(&entries, policy, 1, "running", "scheduled").await;
    let queued = insert_run(&entries, policy, 2, "queued", "scheduled").await;
    let latest = insert_run(&entries, policy, 2, "deferred", "manual").await;
    let response = server.get(&detail).await;
    response.assert_status_ok();
    assert_eq!(response.json::<Value>()["latestRun"]["id"], active.to_string());
    let response = server
        .get("/api/policies?configuredOnly=true&includeLatestRun=true")
        .await;
    response.assert_status_ok();
    let policies = response.json::<Vec<Value>>();
    let row = policies.iter().find(|row| row["id"] == policy).unwrap();
    assert_eq!(row["latestRun"]["state"], "running");
    assert_eq!(row["latestRun"]["revision"], "1");
    assert_eq!(row["latestRun"]["triggerSource"], "scheduled");

    for (id, expected) in [(active, queued), (queued, latest)] {
        sqlx::query("UPDATE policy_runs SET state = 'finished' WHERE id = ?")
            .bind(id)
            .execute(entries.pool())
            .await
            .unwrap();
        let response = server.get(&detail).await;
        response.assert_status_ok();
        assert_eq!(response.json::<Value>()["latestRun"]["id"], expected.to_string());
        assert_eq!(
            response.json::<Value>()["latestRun"]["triggerSource"],
            if expected == latest { "manual" } else { "scheduled" }
        );
    }

    let response = server.get(&format!("/api/policies/{policy}")).await;
    response.assert_status_ok();
    assert!(response.json::<Value>().get("latestRun").is_none());
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn operation_history_filters_beyond_one_hundred_rows_and_refreshes_layout_evidence() {
    let (entries, server, policy, name) = history_fixture("files").await;
    sqlx::query(
        "UPDATE policy_revisions SET definition = JSON_SET(definition, '$.spec.rules.entries[0].action',
            JSON_OBJECT('type', 'lustre.pool_migrate',
                'params', JSON_OBJECT('sourcePool', 'hot', 'targetPool', 'cold', 'maxFileBytes', '1GiB')))
         WHERE policy_id = ? AND revision = 1",
    )
    .bind(policy)
    .execute(entries.pool())
    .await
    .unwrap();
    let run = insert_run(&entries, policy, 1, "finished", "manual").await;
    let plan = json!({"sourcePool":"hot","targetPool":"cold","stripeCount":2,"stripeSize":1048576});
    let evidence =
        json!({"source":"lustre_layout","pool":"cold","ostIndices":[8,9],"observedAtMicros":1795852800000000_u64});
    let mut tx = entries.pool().begin().await.unwrap();
    for oid in 1..=103 {
        let (state, reason) = match oid {
            102 => ("failed", Some("layout_swap_failed")),
            103 => ("unknown", Some("migration_reconcile_pending")),
            _ => ("completed", None),
        };
        sqlx::query(
            "INSERT INTO policy_operations (run_id, filesystem, fid, action, state, reason, attempted, size, migration_plan, completion_evidence, finished_at)
             VALUES (?, ?, ?, 'lustre.pool_migrate', ?, ?, TRUE, 9007199254740993, ?, ?, IF(? = 'completed', UTC_TIMESTAMP(6), NULL))",
        )
        .bind(run)
        .bind(&name)
        .bind(fid_codec::encode(&LuFid::new(0x200000401, oid, 0)).to_vec())
        .bind(state)
        .bind(reason)
        // Keep the unresolved fixture away from automatic migration recovery.
        .bind((state != "unknown").then_some(&plan))
        .bind((state == "completed").then_some(&evidence))
        .bind(state)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();

    let path = format!("/api/runs/{run}/operations");
    let response = server.get(&format!("{path}?limit=100")).await;
    response.assert_status_ok();
    let page = response.json::<Value>();
    assert_eq!(page["items"].as_array().unwrap().len(), 100);
    assert_eq!(page["items"][0]["completionEvidence"], evidence);
    assert_eq!(page["items"][0]["migrationPlan"], plan);
    assert_eq!(page["items"][0]["sizeExact"], "9007199254740993");
    assert!(page["items"][0]["finishedAt"].is_string());
    let cursor = page["nextCursor"].as_str().unwrap();
    let response = server.get(&format!("{path}?afterId={cursor}&limit=100")).await;
    response.assert_status_ok();
    let page = response.json::<Value>();
    assert_eq!(page["items"].as_array().unwrap().len(), 3);
    assert!(page["nextCursor"].is_null());

    let response = server.get(&format!("{path}?exceptionsOnly=true")).await;
    response.assert_status_ok();
    let page = response.json::<Value>();
    assert_eq!(page["items"].as_array().unwrap().len(), 2);
    assert_eq!(page["items"][0]["state"], "failed");
    assert_eq!(page["items"][1]["state"], "unknown");

    let response = server
        .get(&format!(
            "{path}?state=failed&reason=swap&fid=%5B0x200000401%3A0x66%3A0x0%5D&limit=1"
        ))
        .await;
    response.assert_status_ok();
    let page = response.json::<Value>();
    assert_eq!(page["items"][0]["fid"], "[0x200000401:0x66:0x0]");
    assert_eq!(page["items"][0]["reason"], "layout_swap_failed");
    assert!(page["items"][0]["completionEvidence"].is_null());
    assert!(page["items"][0]["finishedAt"].is_null());
    assert!(page["nextCursor"].is_null());
    let response = server.get(&format!("{path}?reason=%25")).await;
    response.assert_status_ok();
    assert_eq!(response.json::<Value>()["items"], json!([]));
    let response = server.get(&format!("{path}?reason=%20layout_swap")).await;
    response.assert_status_ok();
    assert_eq!(response.json::<Value>()["items"], json!([]));
    for query in [
        "fid=bad",
        "fid=0x200000401%3A0x100000066%3A0x0",
        "limit=101",
        "state=finished",
    ] {
        server.get(&format!("{path}?{query}")).await.assert_status_bad_request();
    }
    server.get("/api/runs/0/operations").await.assert_status_not_found();

    let detail = format!("/api/runs/{run}");
    let response = server.get(&detail).await;
    response.assert_status_ok();
    let row = response.json::<Value>();
    assert_eq!(row["state"], "finished");
    assert_eq!(row["isPoolMigration"], true);
    assert_eq!(row["hasPendingOperations"], true);
    let response = server
        .get(&format!("/api/policies/{policy}?includeLatestRun=true"))
        .await;
    response.assert_status_ok();
    assert_eq!(response.json::<Value>()["latestRun"]["hasPendingOperations"], true);
    assert_eq!(row["operationResults"]["matchedCount"], 103);
    assert_eq!(row["operationResults"]["pendingCount"], 1);
    assert_eq!(row["operationResults"]["completedLogicalBytes"], "909727124728840293");
    assert_eq!(
        row["operationResults"]["byState"],
        json!({"completed": 101, "failed": 1, "unknown": 1})
    );

    let response = server.get(&format!("{path}/summary?exceptionsOnly=true&limit=1")).await;
    response.assert_status_ok();
    let summary = response.json::<Value>();
    assert_eq!(summary["matchedCount"], 2);
    assert_eq!(
        summary["byReason"],
        json!([
            {"reason": "layout_swap_failed", "count": 1, "byState": {"failed": 1}},
            {"reason": "migration_reconcile_pending", "count": 1, "byState": {"unknown": 1}}
        ])
    );

    let report_url = format!("{detail}/reports/run");
    let response = server.get(&report_url).await;
    response.assert_status_ok();
    assert_eq!(
        response.header("content-disposition"),
        format!("attachment; filename=\"run-{run}.json\"")
    );
    let report = response.json::<Value>();
    assert_eq!(report["scope"]["coverage"], "all_matching_operations");
    assert_eq!(report["run"]["policyName"], name);
    assert_eq!(report["policyRevision"]["revisionExact"], "1");
    assert_eq!(report["policyRevision"]["definition"]["metadata"]["name"], name);
    assert_eq!(report["operations"].as_array().unwrap().len(), 103);
    assert_eq!(report["operations"][100]["completionEvidence"], evidence);
    assert_eq!(report["operations"][102]["state"], "unknown");
    assert!(report["operations"][102]["finishedAt"].is_null());
    assert!(report["operations"][102].get("path").is_none());
    assert!(report["operations"][102].get("retryCount").is_none());

    let exception_url = format!(
        "{detail}/reports/exceptions?state=failed&reason=swap&fid=0x200000401%3A0x66%3A0x0&afterId={}&limit=1",
        u64::MAX
    );
    let response = server.get(&exception_url).await;
    response.assert_status_ok();
    let report = response.json::<Value>();
    assert_eq!(
        report["scope"]["filters"],
        json!({
            "state":"failed", "reasonContains":"swap", "fid":"[0x200000401:0x66:0x0]", "exceptionsOnly":true
        })
    );
    assert_eq!(report["operationResults"]["matchedCount"], 1);
    assert_eq!(report["operations"].as_array().unwrap().len(), 1);
    assert_eq!(report["operations"][0]["state"], "failed");
    sqlx::query(
        "UPDATE policy_operations SET state = 'completed', reason = NULL, completion_evidence = ?,
        checked_at = '2026-11-28 06:15:00.000000' WHERE run_id = ? AND state = 'unknown'",
    )
    .bind(&evidence)
    .bind(run)
    .execute(entries.pool())
    .await
    .unwrap();
    let response = server.get(&detail).await;
    response.assert_status_ok();
    assert_eq!(response.json::<Value>()["hasPendingOperations"], false);
    let response = server.get(&format!("{path}/summary?exceptionsOnly=true")).await;
    response.assert_status_ok();
    assert_eq!(
        response.json::<Value>()["byReason"],
        json!([{"reason": "layout_swap_failed", "count": 1, "byState": {"failed": 1}}])
    );
    let response = server.get(&report_url).await;
    response.assert_status_ok();
    let report = response.json::<Value>();
    assert_eq!(report["operationResults"]["pendingCount"], 0);
    assert_eq!(
        report["operationResults"]["completedLogicalBytes"],
        "918734323983581286"
    );
    assert_eq!(report["operations"][102]["completionEvidence"], evidence);
    let response = server.get(&format!("{detail}/reports/exceptions")).await;
    response.assert_status_ok();
    assert_eq!(response.json::<Value>()["operations"].as_array().unwrap().len(), 1);
    let response = server.get(&format!("{path}?fid=0x200000401%3A0x67%3A0x0")).await;
    response.assert_status_ok();
    let row = &response.json::<Value>()["items"][0];
    assert_eq!(row["state"], "completed");
    assert_eq!(row["completionEvidence"], evidence);
    assert_eq!(row["lastCheckedAt"], "2026-11-28T06:15:00Z");
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn exception_report_covers_more_than_one_page_and_combines_the_same_reason_across_states() {
    let (entries, server, policy, name) = history_fixture("anomalies").await;
    let run = insert_run(&entries, policy, 1, "finished", "scheduled").await;
    let mut tx = entries.pool().begin().await.unwrap();
    for oid in 1..=103 {
        let (state, reason) = match oid {
            101 => ("deferred", Some("fid_missing")),
            102 => ("deferred", Some("FID_missing")),
            103 => ("unknown", None),
            _ => ("failed", Some("fid_missing")),
        };
        sqlx::query(
            "INSERT INTO policy_operations (run_id, filesystem, fid, action, state, reason, size)
             VALUES (?, ?, ?, 'lustre.pool_migrate', ?, ?, 1)",
        )
        .bind(run)
        .bind(&name)
        .bind(fid_codec::encode(&LuFid::new(0x200000401, oid, 0)).to_vec())
        .bind(state)
        .bind(reason)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();

    let base = format!("/api/runs/{run}");
    let response = server
        .get(&format!(
            "{base}/operations/summary?exceptionsOnly=true&afterId=100&limit=1"
        ))
        .await;
    response.assert_status_ok();
    let summary = response.json::<Value>();
    assert_eq!(summary["matchedCount"], 103);
    assert_eq!(summary["byState"], json!({"failed": 100, "deferred": 2, "unknown": 1}));
    assert_eq!(
        summary["byReason"],
        json!([
            {"reason": null, "count": 1, "byState": {"unknown": 1}},
            {"reason": "FID_missing", "count": 1, "byState": {"deferred": 1}},
            {"reason": "fid_missing", "count": 101, "byState": {"failed": 100, "deferred": 1}}
        ])
    );
    let response = server.get(&format!("{base}/reports/exceptions")).await;
    response.assert_status_ok();
    let report = response.json::<Value>();
    assert_eq!(report["operationResults"], summary);
    assert_eq!(report["operations"].as_array().unwrap().len(), 103);
    assert_eq!(report["operations"][102]["fid"], "[0x200000401:0x67:0x0]");
    assert!(report["operations"][102]["reason"].is_null());
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn numbered_run_pages_count_the_same_filtered_snapshot() {
    let (entries, server, policy, name) = history_fixture("numbered-pages").await;
    let mut runs = Vec::new();
    for i in 0..12 {
        runs.push(insert_run(&entries, policy, if i % 2 == 0 { 1 } else { 2 }, "finished", "manual").await);
    }
    let paused = insert_run(&entries, policy, 2, "paused", "manual").await;
    let running = insert_run(&entries, policy, 2, "running", "scheduled").await;
    for oid in 1..=2 {
        sqlx::query("INSERT INTO policy_operations (run_id, filesystem, fid, action, state, size) VALUES (?, ?, ?, 'lustre.pool_migrate', 'failed', 1)")
            .bind(runs[0]).bind(&name).bind(fid_codec::encode(&LuFid::new(0x200000401, oid, 0)).to_vec())
            .execute(entries.pool()).await.unwrap();
    }
    let base = format!("/api/runs?policyId={policy}&limit=10");
    let first = server.get(&format!("{base}&page=1")).await;
    first.assert_status_ok();
    let first: Value = first.json();
    assert_eq!(first["total"], "14");
    assert_eq!(first["items"].as_array().unwrap().len(), 10);
    assert_eq!(first["items"][0]["idExact"], running.to_string());
    let second: Value = server.get(&format!("{base}&page=2")).await.json();
    assert_eq!(second["total"], "14");
    assert_eq!(second["items"].as_array().unwrap().len(), 4);
    for (filter, count) in [
        ("group=ended", "12"),
        ("group=exceptions", "1"),
        ("group=running", "1"),
        ("group=paused", "1"),
        ("policyName=v1", "6"),
        ("state=paused", "1"),
        ("policyName=missing", "0"),
    ] {
        let result = server.get(&format!("{base}&page=1&{filter}")).await;
        result.assert_status_ok();
        assert_eq!(result.json::<Value>()["total"], count, "{filter}");
    }
    let exact: Value = server.get(&format!("{base}&page=1&runId={paused}")).await.json();
    assert_eq!(exact["total"], "1");
    assert_eq!(exact["items"][0]["idExact"], paused.to_string());
    let beyond: Value = server.get(&format!("{base}&page=3")).await.json();
    assert_eq!(beyond["total"], "14");
    assert_eq!(beyond["items"], json!([]));
    for query in ["page=0", "page=1&beforeId=1", "page=1&group=invalid"] {
        server.get(&format!("{base}&{query}")).await.assert_status_bad_request();
    }
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn numbered_pages_reset_when_inserts_or_filter_membership_change() {
    let (entries, server, policy, _) = history_fixture("pagination-drift").await;
    let mut ids = Vec::new();
    for _ in 0..21 {
        ids.push(insert_run(&entries, policy, 1, "running", "manual").await);
    }
    let base = format!("/api/runs?policyId={policy}&limit=10&state=running");
    let first: Value = server.get(&format!("{base}&page=1")).await.json();
    let token = first["paginationToken"].as_str().unwrap();
    let next: Value = server
        .get(&format!("{base}&page=2&paginationToken={token}"))
        .await
        .json();
    assert_eq!(next["page"], 2);
    assert_eq!(next["items"][0]["idExact"], ids[10].to_string());

    let inserted = insert_run(&entries, policy, 1, "running", "manual").await;
    let reset: Value = server
        .get(&format!("{base}&page=2&paginationToken={token}"))
        .await
        .json();
    assert_eq!(reset["page"], 1);
    assert_eq!(reset["total"], "22");
    assert_eq!(reset["items"][0]["idExact"], inserted.to_string());
    assert_ne!(reset["paginationToken"], first["paginationToken"]);

    // Remove an existing member: high-water ID stays the same.
    let token = reset["paginationToken"].as_str().unwrap();
    sqlx::query("UPDATE policy_runs SET state = 'finished' WHERE id = ?")
        .bind(ids[20])
        .execute(entries.pool())
        .await
        .unwrap();
    let reset: Value = server
        .get(&format!("{base}&page=3&paginationToken={token}"))
        .await
        .json();
    assert_eq!(reset["page"], 1);
    assert_eq!(reset["total"], "21");

    // Replace a member without changing count or high-water ID.
    let token = reset["paginationToken"].as_str().unwrap();
    let mut tx = entries.pool().begin().await.unwrap();
    sqlx::query("UPDATE policy_runs SET state = 'running' WHERE id = ?")
        .bind(ids[20])
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE policy_runs SET state = 'finished' WHERE id = ?")
        .bind(ids[0])
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let reset_again: Value = server
        .get(&format!("{base}&page=2&paginationToken={token}"))
        .await
        .json();
    assert_eq!(reset_again["page"], 1);
    assert_eq!(reset_again["total"], "21");
    assert_ne!(reset_again["paginationToken"], reset["paginationToken"]);
    let token = reset_again["paginationToken"].as_str().unwrap();
    let stable: Value = server
        .get(&format!("{base}&page=2&paginationToken={token}"))
        .await
        .json();
    assert_eq!(stable["page"], 2);
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn numbered_pagination_has_bounded_queries_and_transfer_for_large_history() {
    let (entries, server, policy, _) = history_fixture("large-history").await;
    let digits = "(SELECT 0 AS n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)";
    sqlx::query(&format!(
        "INSERT INTO policy_runs (policy_id, revision, state, trigger_source)
         SELECT ?, 1, 'finished', 'manual' FROM {digits} a
         CROSS JOIN {digits} b CROSS JOIN {digits} c CROSS JOIN {digits} d CROSS JOIN {digits} e"
    ))
    .bind(policy)
    .execute(entries.pool())
    .await
    .unwrap();
    let url = format!("/api/runs?policyId={policy}&limit=10&page=1");
    // Warm the request path before measuring. This test runs alone against the
    // isolated CI MariaDB: global counters include the counter queries themselves.
    server.get(&url).await.assert_status_ok();
    async fn counters(pool: &sqlx::MySqlPool) -> (u64, u64) {
        let rows: Vec<(String, String)> =
            sqlx::query_as("SHOW GLOBAL STATUS WHERE Variable_name IN ('Questions', 'Rows_sent')")
                .fetch_all(pool)
                .await
                .unwrap();
        let value = |name| {
            rows.iter()
                .find(|(key, _)| key == name)
                .unwrap()
                .1
                .parse::<u64>()
                .unwrap()
        };
        (value("Questions"), value("Rows_sent"))
    }
    let before = counters(entries.pool()).await;
    let start = std::time::Instant::now();
    let response = server.get(&url).await;
    response.assert_status_ok();
    let elapsed = start.elapsed();
    let after = counters(entries.pool()).await;
    let result: Value = response.json();
    assert_eq!(result["total"], "100000");
    assert_eq!(result["items"].as_array().unwrap().len(), 10);
    let queries = after.0 - before.0;
    let rows = after.1 - before.1;
    eprintln!("100k history page: {queries} statements, {rows} rows transferred, {elapsed:?}");
    // The old implementation performed 98 ID-batch queries and transferred 100k
    // IDs. COUNT stays database-side and the generation is a single-row read.
    assert!(queries < 64, "unexpected history-dependent query count: {queries}");
    assert!(rows < 1000, "history leaked into application-side scan: {rows}");
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn pagination_generation_tracks_exception_replacements_and_rollbacks() {
    let (entries, server, policy, name) = history_fixture("exception-generation").await;
    let first = insert_run(&entries, policy, 1, "finished", "manual").await;
    let second = insert_run(&entries, policy, 1, "finished", "manual").await;
    for (run_id, state) in [(first, "failed"), (second, "completed")] {
        sqlx::query("INSERT INTO policy_operations (run_id, filesystem, fid, action, state, size) VALUES (?, ?, ?, 'lustre.pool_migrate', ?, 1)")
            .bind(run_id).bind(&name).bind(fid_codec::encode(&LuFid::new(0x200000402, run_id as u32, 0)).to_vec())
            .bind(state).execute(entries.pool()).await.unwrap();
    }
    let base = format!("/api/runs?policyId={policy}&group=exceptions&limit=1");
    let page: Value = server.get(&format!("{base}&page=1")).await.json();
    let token = page["paginationToken"].as_str().unwrap();
    let mut tx = entries.pool().begin().await.unwrap();
    sqlx::query("UPDATE policy_operations SET state = 'completed' WHERE run_id = ?")
        .bind(first)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    let unchanged: Value = server
        .get(&format!("{base}&page=2&paginationToken={token}"))
        .await
        .json();
    assert_eq!(unchanged["page"], 2);
    assert_eq!(unchanged["paginationToken"], token);
    let mut tx = entries.pool().begin().await.unwrap();
    sqlx::query("UPDATE policy_operations SET state = 'completed' WHERE run_id = ?")
        .bind(first)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE policy_operations SET state = 'failed' WHERE run_id = ?")
        .bind(second)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let reset: Value = server
        .get(&format!("{base}&page=2&paginationToken={token}"))
        .await
        .json();
    assert_eq!(reset["page"], 1);
    assert_eq!(reset["total"], "1");
    assert_eq!(reset["items"][0]["idExact"], second.to_string());
    assert_ne!(reset["paginationToken"], token);
}

#[tokio::test]
#[ignore = "requires isolated MariaDB; run alone after the other API tests"]
async fn history_schema_upgrade_installs_and_validates_generation_triggers() {
    let (entries, server, policy, name) = history_fixture("schema-upgrade").await;
    let schema: String = sqlx::query_scalar("SELECT DATABASE()")
        .fetch_one(entries.pool())
        .await
        .unwrap();
    assert!(
        schema.ends_with("_test"),
        "schema upgrade fixture requires a disposable test database"
    );
    let run = insert_run(&entries, policy, 1, "running", "manual").await;
    for oid in 1..=2 {
        sqlx::query("INSERT INTO policy_operations (run_id, filesystem, fid, action, state, size) VALUES (?, ?, ?, 'lustre.pool_migrate', 'deferred', 1)")
            .bind(run).bind(&name).bind(fid_codec::encode(&LuFid::new(0x200000404, oid, 0)).to_vec())
            .execute(entries.pool()).await.unwrap();
    }
    // Reconstruct the version-1 extension state without deleting existing data.
    // CI executes this exact test serially, with no daemon or other writers.
    for table in ["policy_runs", "policy_operations", "policy_revisions"] {
        for event in ["insert", "update", "delete"] {
            sqlx::query(&format!("DROP TRIGGER {table}_history_{event}"))
                .execute(entries.pool())
                .await
                .unwrap();
        }
    }
    sqlx::query("DROP TABLE run_exception_counts")
        .execute(entries.pool())
        .await
        .unwrap();
    sqlx::query("DROP TABLE run_history_generation")
        .execute(entries.pool())
        .await
        .unwrap();
    sqlx::query("UPDATE rbh_schema_baseline SET version = 1 WHERE id = 1")
        .execute(entries.pool())
        .await
        .unwrap();
    let url = std::env::var("RBH_TEST_DATABASE_URL").unwrap();
    assert!(matches!(
        EntryStore::connect(&url).await,
        Err(rbh_entry_store::error::StoreError::SchemaVersion { actual: 1, expected: 2 })
    ));
    sqlx::raw_sql(include_str!(
        "../../rbh-entry-store/migrations/002-run-history-generation.sql"
    ))
    .execute(entries.pool())
    .await
    .unwrap();
    EntryStore::connect(&url)
        .await
        .expect("upgraded schema validates required table, row and completion marker");
    let trigger_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()
         AND EVENT_OBJECT_TABLE IN ('policy_runs','policy_operations','policy_revisions','run_exception_counts')
         AND TRIGGER_NAME LIKE '%\\_history\\_%'",
    )
    .fetch_one(entries.pool())
    .await
    .unwrap();
    assert_eq!(trigger_count, 11);
    let count: i64 = sqlx::query_scalar("SELECT exception_count FROM run_exception_counts WHERE run_id = ?")
        .bind(run)
        .fetch_one(entries.pool())
        .await
        .unwrap();
    assert_eq!(count, 2, "version-1 exceptional operations must be backfilled");
    let exception_url = format!("/api/runs?policyId={policy}&group=exceptions");
    let initial: Value = server.get(&format!("{exception_url}&page=1")).await.json();
    let exception_token = initial["paginationToken"].as_str().unwrap();
    sqlx::query("INSERT INTO policy_operations (run_id, filesystem, fid, action, state, size) VALUES (?, ?, ?, 'lustre.pool_migrate', 'deferred', 1)")
        .bind(run).bind(&name).bind(fid_codec::encode(&LuFid::new(0x200000404, 3, 0)).to_vec())
        .execute(entries.pool()).await.unwrap();
    let stable: Value = server
        .get(&format!("{exception_url}&page=2&paginationToken={exception_token}"))
        .await
        .json();
    assert_eq!(
        stable["page"], 2,
        "additional deferred file must not invalidate upgraded history"
    );
    assert_eq!(stable["paginationToken"], exception_token);
    sqlx::query("DELETE FROM policy_operations WHERE run_id = ?")
        .bind(run)
        .execute(entries.pool())
        .await
        .unwrap();
    let empty: Value = server
        .get(&format!("{exception_url}&page=2&paginationToken={exception_token}"))
        .await
        .json();
    assert_eq!(empty["page"], 1);
    assert_eq!(empty["total"], "0");
    let first: Value = server.get(&format!("/api/runs?policyId={policy}&page=1")).await.json();
    assert_eq!(first["items"][0]["idExact"], run.to_string());
    let token = first["paginationToken"].as_str().unwrap();
    sqlx::query("UPDATE policy_runs SET state = 'finished' WHERE id = ?")
        .bind(run)
        .execute(entries.pool())
        .await
        .unwrap();
    let reset: Value = server
        .get(&format!("/api/runs?policyId={policy}&page=2&paginationToken={token}"))
        .await
        .json();
    assert_eq!(reset["page"], 1);
    assert_ne!(reset["paginationToken"], token);
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn ordinary_dispatch_preserves_scoped_and_nonexception_pagination() {
    let (entries, server, policy_a, name_a) = history_fixture("dispatch-policy-a").await;
    let (_, _, policy_b, name_b) = history_fixture("dispatch-policy-b").await;
    async fn operation(entries: &EntryStore, run: u64, filesystem: &str, oid: u32, state: &str) -> u64 {
        sqlx::query("INSERT INTO policy_operations (run_id, filesystem, fid, action, state, size) VALUES (?, ?, ?, 'lustre.pool_migrate', ?, 1)")
            .bind(run).bind(filesystem).bind(fid_codec::encode(&LuFid::new(0x200000403, oid, 0)).to_vec())
            .bind(state).execute(entries.pool()).await.unwrap().last_insert_id()
    }
    for i in 0..21 {
        let run_a = insert_run(&entries, policy_a, 1, "finished", "manual").await;
        if i < 11 {
            operation(&entries, run_a, &name_a, i, "failed").await;
        }
        insert_run(&entries, policy_b, 1, "finished", "manual").await;
    }
    let run_b = insert_run(&entries, policy_b, 1, "running", "manual").await;
    let filters = [
        format!("policyId={policy_a}"),
        format!("policyId={policy_a}&group=exceptions"),
        format!("policyId={policy_b}"),
        format!("policyId={policy_b}&group=exceptions"),
        String::new(),
        "group=exceptions".to_owned(),
    ];
    let mut tokens = Vec::new();
    for filter in &filters {
        let first: Value = server.get(&format!("/api/runs?page=1&limit=10&{filter}")).await.json();
        tokens.push(first["paginationToken"].as_str().unwrap().to_owned());
    }
    // Repeated reserve/submit/complete/delete cycles neither change run membership
    // nor exception membership. They must leave every session token intact.
    for oid in 100..120 {
        let id = operation(&entries, run_b, &name_b, oid, "submitting").await;
        for state in ["submitted", "completed"] {
            sqlx::query("UPDATE policy_operations SET state = ? WHERE id = ?")
                .bind(state)
                .bind(id)
                .execute(entries.pool())
                .await
                .unwrap();
        }
        sqlx::query("DELETE FROM policy_operations WHERE id = ?")
            .bind(id)
            .execute(entries.pool())
            .await
            .unwrap();
    }
    for (filter, token) in filters.iter().zip(&tokens) {
        let next: Value = server
            .get(&format!("/api/runs?page=2&limit=10&{filter}&paginationToken={token}"))
            .await
            .json();
        assert_eq!(next["page"], 2, "ordinary dispatch reset {filter}");
        assert_eq!(next["paginationToken"], token.as_str());
    }
    let failed = operation(&entries, run_b, &name_b, 200, "failed").await;
    // A real exception in B invalidates only B's exception list and the
    // aggregate exception list; A's and ordinary lists remain navigable.
    for (index, (filter, token)) in filters.iter().zip(&tokens).enumerate() {
        let next: Value = server
            .get(&format!("/api/runs?page=2&limit=10&{filter}&paginationToken={token}"))
            .await
            .json();
        assert_eq!(next["page"], if index == 3 || index == 5 { 1 } else { 2 }, "{filter}");
    }
    let exception_url = format!("/api/runs?page=1&policyId={policy_b}&group=exceptions");
    let before_delete: Value = server.get(&exception_url).await.json();
    sqlx::query("DELETE FROM policy_operations WHERE id = ?")
        .bind(failed)
        .execute(entries.pool())
        .await
        .unwrap();
    let token = before_delete["paginationToken"].as_str().unwrap();
    let reset: Value = server
        .get(&format!("{exception_url}&paginationToken={token}"))
        .await
        .json();
    assert_ne!(reset["paginationToken"], token);
    assert_eq!(reset["total"], "0");

    // Run-state changes still invalidate B and aggregate membership while
    // unrelated A sessions keep their original tokens.
    sqlx::query("UPDATE policy_runs SET state = 'paused' WHERE id = ?")
        .bind(run_b)
        .execute(entries.pool())
        .await
        .unwrap();
    for (index, (filter, token)) in filters.iter().zip(&tokens).enumerate() {
        let next: Value = server
            .get(&format!("/api/runs?page=2&limit=10&{filter}&paginationToken={token}"))
            .await
            .json();
        assert_eq!(next["page"], if index < 2 { 2 } else { 1 }, "{filter}");
    }
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn exception_membership_counts_survive_repetition_concurrency_and_rollback() {
    let (entries, server, policy, name) = history_fixture("exception-counts").await;
    let run = insert_run(&entries, policy, 1, "finished", "manual").await;
    async fn insert_operation(entries: &EntryStore, run: u64, name: &str, oid: u32, state: &str) -> u64 {
        sqlx::query("INSERT INTO policy_operations (run_id, filesystem, fid, action, state, size) VALUES (?, ?, ?, 'lustre.pool_migrate', ?, 1)")
            .bind(run).bind(name).bind(fid_codec::encode(&LuFid::new(0x200000405, oid, 0)).to_vec())
            .bind(state).execute(entries.pool()).await.unwrap().last_insert_id()
    }
    async fn generation(entries: &EntryStore, policy: u64) -> u64 {
        sqlx::query_scalar("SELECT exception_generation FROM run_history_generation WHERE policy_id = ?")
            .bind(policy)
            .fetch_one(entries.pool())
            .await
            .unwrap()
    }
    async fn count(entries: &EntryStore, run: u64) -> i64 {
        let actual: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM policy_operations WHERE run_id = ? AND state IN ('failed','unknown','deferred')",
        )
        .bind(run)
        .fetch_one(entries.pool())
        .await
        .unwrap();
        let cached: i64 = sqlx::query_scalar("SELECT exception_count FROM run_exception_counts WHERE run_id = ?")
            .bind(run)
            .fetch_one(entries.pool())
            .await
            .unwrap();
        assert_eq!(cached, actual, "materialized exception count differs from operations");
        assert!(cached >= 0);
        cached
    }
    let first = insert_operation(&entries, run, &name, 1, "completed").await;
    let second = insert_operation(&entries, run, &name, 2, "completed").await;
    let before = generation(&entries, policy).await;
    // Different operation rows contend on one run counter. Only the first
    // committed exceptional operation may advance the generation.
    let pool = entries.pool();
    let update = |id| async move {
        sqlx::query("UPDATE policy_operations SET state = 'deferred' WHERE id = ?")
            .bind(id)
            .execute(pool)
            .await
    };
    let (a, b) = tokio::join!(update(first), update(second));
    a.unwrap();
    b.unwrap();
    assert_eq!(count(&entries, run).await, 2);
    let present_generation = generation(&entries, policy).await;
    assert_eq!(present_generation, before + 1);
    let url = format!("/api/runs?policyId={policy}&group=exceptions");
    let first_page: Value = server.get(&format!("{url}&page=1")).await.json();
    let token = first_page["paginationToken"].as_str().unwrap();
    let mut extra = Vec::new();
    for oid in 3..=12 {
        extra.push(insert_operation(&entries, run, &name, oid, "deferred").await);
    }
    sqlx::query("UPDATE policy_operations SET state = 'unknown' WHERE id = ?")
        .bind(first)
        .execute(entries.pool())
        .await
        .unwrap();
    assert_eq!(count(&entries, run).await, 12);
    assert_eq!(generation(&entries, policy).await, present_generation);
    for id in extra {
        sqlx::query("DELETE FROM policy_operations WHERE id = ?")
            .bind(id)
            .execute(entries.pool())
            .await
            .unwrap();
    }
    assert_eq!(count(&entries, run).await, 2);
    assert_eq!(generation(&entries, policy).await, present_generation);
    let stable: Value = server
        .get(&format!("{url}&page=2&paginationToken={token}"))
        .await
        .json();
    assert_eq!(stable["page"], 2);
    assert_eq!(stable["paginationToken"], token);

    // Both removals overlap; only the final exceptional operation leaving
    // changes membership and the counter never goes negative.
    let remove = |id| async move {
        sqlx::query("DELETE FROM policy_operations WHERE id = ?")
            .bind(id)
            .execute(pool)
            .await
    };
    let (a, b) = tokio::join!(remove(first), remove(second));
    a.unwrap();
    b.unwrap();
    assert_eq!(count(&entries, run).await, 0);
    assert_eq!(generation(&entries, policy).await, present_generation + 1);
    let removed: Value = server
        .get(&format!("{url}&page=2&paginationToken={token}"))
        .await
        .json();
    assert_eq!(removed["page"], 1);
    assert_eq!(removed["total"], "0");

    let before_rollback = generation(&entries, policy).await;
    let mut tx = entries.pool().begin().await.unwrap();
    sqlx::query("INSERT INTO policy_operations (run_id, filesystem, fid, action, state, size) VALUES (?, ?, ?, 'lustre.pool_migrate', 'failed', 1)")
        .bind(run).bind(&name).bind(fid_codec::encode(&LuFid::new(0x200000405, 30, 0)).to_vec())
        .execute(&mut *tx).await.unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(count(&entries, run).await, 0);
    assert_eq!(generation(&entries, policy).await, before_rollback);
}
