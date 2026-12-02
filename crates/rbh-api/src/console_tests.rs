use std::{path::PathBuf, time::Duration};

use axum_test::TestServer;
use rbh_entry_store::store::EntryStore;
use rbh_entry_store::{BackendCapabilities, BackendKind, FileSystemConfig, FileSystemId};
use rbh_lustre_resources::ResourceObservations;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpStream,
    time::timeout,
};

use crate::{PolicyWriters, handlers::scoped_api_tests::state_without_database_connection};

pub(super) async fn clustered_policy_store(
    entries: &EntryStore, ids: &[&FileSystemId],
) -> (rbh_policy::PolicyStore, String) {
    let observer = uuid::Uuid::new_v4().to_string();
    let cluster = uuid::Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO console_lustre_clusters (observer_id, cluster_id, name) VALUES (?, ?, 'test')")
        .bind(observer.as_bytes())
        .bind(&cluster)
        .execute(entries.pool())
        .await
        .unwrap();
    for id in ids {
        sqlx::query("INSERT INTO console_lustre_cluster_members (observer_id, filesystem_id, deployment, cluster_id) VALUES (?, ?, TRUE, ?)")
            .bind(observer.as_bytes()).bind(id.as_str()).bind(&cluster).execute(entries.pool()).await.unwrap();
    }
    (
        rbh_policy::PolicyStore::new(entries.pool().clone()).with_cluster_observer(&observer),
        cluster,
    )
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn creating_tiering_policy_checks_current_cluster_even_without_client_hint() {
    let entries = EntryStore::connect(&std::env::var("RBH_TEST_DATABASE_URL").unwrap())
        .await
        .unwrap();
    let fs = FileSystemId::new(format!("cluster-{}", uuid::Uuid::new_v4().simple())).unwrap();
    let directory = tempfile::tempdir().unwrap();
    entries
        .register_filesystem(&FileSystemConfig {
            id: fs.clone(),
            backend: BackendKind::Lustre,
            mount_path: directory.path().to_owned(),
            capabilities: BackendCapabilities {
                stripe: true,
                ost: true,
                hsm: true,
                ..Default::default()
            },
        })
        .await
        .unwrap();
    let document = crate::read_heat_tests::heat_policy(&fs);
    let (store, cluster) = clustered_policy_store(&entries, &[&fs]).await;
    let mut state = state_without_database_connection();
    state.entry_store = entries.clone();
    state.policy_store = store;
    let server = crate::handlers::scoped_api_tests::policy_test_server(state);
    let changed = server
        .post("/api/policies")
        .add_header("x-rbh-cluster-id", "other")
        .json(&document)
        .await;
    changed.assert_status(axum::http::StatusCode::BAD_REQUEST);
    assert_eq!(changed.json::<Value>()["field"], "clusterId");
    sqlx::query("DELETE FROM console_lustre_cluster_members WHERE cluster_id = ?")
        .bind(&cluster)
        .execute(entries.pool())
        .await
        .unwrap();
    // Another observer's membership must not admit this target.
    clustered_policy_store(&entries, &[&fs]).await;
    let missing = server.post("/api/policies").json(&document).await;
    missing.assert_status(axum::http::StatusCode::BAD_REQUEST);
    assert_eq!(missing.json::<Value>()["field"], "clusterId");
}

async fn read_event_line(stream: &mut BufReader<TcpStream>, expected: &str) {
    timeout(Duration::from_secs(5), async {
        let mut line = String::new();
        loop {
            line.clear();
            assert_ne!(stream.read_line(&mut line).await.unwrap(), 0, "missing {expected}");
            if line.trim_end() == expected {
                break;
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {expected}"));
}

async fn open_resource_events(server: &TestServer) -> BufReader<TcpStream> {
    let address = server.server_address().unwrap();
    let mut socket = TcpStream::connect((address.host_str().unwrap(), address.port().unwrap()))
        .await
        .unwrap();
    socket
        .write_all(b"GET /api/filesystems/events HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut stream = BufReader::new(socket);
    read_event_line(&mut stream, "HTTP/1.1 200 OK").await;
    read_event_line(&mut stream, "content-type: text/event-stream").await;
    read_event_line(&mut stream, ": connected").await;
    stream
}

async fn expect_resource_event(stream: &mut BufReader<TcpStream>, kind: &str, filesystem: &str) {
    read_event_line(stream, &format!("event: {kind}")).await;
    let mut data = String::new();
    timeout(Duration::from_secs(5), stream.read_line(&mut data))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(data.trim_end(), format!("data: {filesystem}"));
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn concurrent_console_and_deployment_claims_keep_the_first_owner_at_read_committed() {
    use sqlx::mysql::MySqlPoolOptions;

    // PROCESSLIST exposes both sessions to their common database user. Release the first
    // transaction only after MariaDB is executing the other session's conflicting insert.
    async fn commit_after_contender_starts(mut winner: sqlx::MySqlTransaction<'_>, contender: u64) {
        timeout(Duration::from_secs(10), async {
            loop {
                let inserting: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM information_schema.PROCESSLIST
                     WHERE ID = ? AND COMMAND IN ('Execute', 'Query') AND INFO LIKE 'INSERT%INTO filesystems%')",
                )
                .bind(contender)
                .fetch_one(&mut *winner)
                .await
                .unwrap();
                if inserting {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the competing insert must reach MariaDB while the first claim is uncommitted");
        winner.commit().await.unwrap();
    }

    let pool = MySqlPoolOptions::new()
        .max_connections(2)
        .after_connect(|connection, _| {
            Box::pin(async move {
                sqlx::query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED")
                    .execute(connection)
                    .await?;
                Ok(())
            })
        })
        .connect(&std::env::var("RBH_TEST_DATABASE_URL").unwrap())
        .await
        .unwrap();
    let store = EntryStore::with_pool(pool.clone());
    for console_first in [true, false] {
        let id = FileSystemId::new(uuid::Uuid::new_v4().as_u64_pair().0.to_string()).unwrap();
        let console = FileSystemConfig {
            id: id.clone(),
            backend: BackendKind::Lustre,
            mount_path: "/console-mount".into(),
            capabilities: BackendCapabilities {
                stripe: true,
                ..Default::default()
            },
        };
        let deployment = FileSystemConfig {
            id: id.clone(),
            backend: BackendKind::JuiceFs,
            mount_path: "/deployment-mount".into(),
            capabilities: BackendCapabilities::default(),
        };
        let mut winner = pool.begin().await.unwrap();
        let mut contender = pool.begin().await.unwrap();
        let session = sqlx::query_scalar("SELECT CAST(CONNECTION_ID() AS UNSIGNED)")
            .fetch_one(&mut *contender)
            .await
            .unwrap();
        let expected = if console_first {
            assert!(
                EntryStore::try_claim_console_filesystem(&console, &mut winner)
                    .await
                    .unwrap()
            );
            let (result, ()) = tokio::join!(
                EntryStore::register_filesystem_in_transaction(&deployment, &mut contender),
                commit_after_contender_starts(winner, session)
            );
            assert!(matches!(
                result,
                Err(rbh_entry_store::StoreError::RegistrationOriginConflict { filesystem, .. }) if filesystem == id
            ));
            contender.rollback().await.unwrap();
            console
        } else {
            EntryStore::register_filesystem_in_transaction(&deployment, &mut winner)
                .await
                .unwrap();
            let (result, ()) = tokio::join!(
                EntryStore::try_claim_console_filesystem(&console, &mut contender),
                commit_after_contender_starts(winner, session)
            );
            assert!(!result.unwrap());
            let next = FileSystemConfig {
                id: FileSystemId::new(uuid::Uuid::new_v4().as_u64_pair().0.to_string()).unwrap(),
                ..console
            };
            assert!(
                EntryStore::try_claim_console_filesystem(&next, &mut contender)
                    .await
                    .unwrap()
            );
            contender.commit().await.unwrap();
            assert_eq!(store.get_console_filesystem(&next.id).await.unwrap(), next);
            deployment
        };
        assert_eq!(store.get_filesystem(&id).await.unwrap(), Some(expected));
    }
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn failed_initial_mount_does_not_register_a_filesystem() {
    use axum::http::{StatusCode, header::AUTHORIZATION};
    use sha2::{Digest, Sha256};

    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().canonicalize().unwrap();
    let entries = EntryStore::connect(&std::env::var("RBH_TEST_DATABASE_URL").unwrap())
        .await
        .unwrap();
    let observer = uuid::Uuid::new_v4().simple().to_string();
    let mut app = state_without_database_connection();
    app.entry_store = entries.clone();
    let observations = ResourceObservations::new(entries.pool().clone(), observer.clone(), Vec::new());
    let admin =
        crate::ResourceAdministration::new(app, observations.clone(), observer.clone(), Some(root.clone())).unwrap();
    let writers = PolicyWriters::from_digest_json(
        &json!({"mount-operator": hex::encode(Sha256::digest("mount-rest-test"))}).to_string(),
    )
    .unwrap();
    let mut server = TestServer::new(admin.routes(writers)).unwrap();
    server.add_header(AUTHORIZATION, "Bearer mount-rest-test");
    let endpoint = "/api/filesystems/management";
    let mut request = json!({
        "clusterName": "failed mount",
        "mount": { "type": "managed", "filesystem": "testfs", "mgsNids": "192.0.2.1@invalid",
            "mountNow": true, "autoMount": true }
    });
    for _ in 0..2 {
        let response = server.post(endpoint).json(&request).await;
        assert!(
            matches!(
                response.status_code(),
                StatusCode::BAD_REQUEST | StatusCode::SERVICE_UNAVAILABLE
            ),
            "unexpected registration response: {} {}",
            response.status_code(),
            response.text()
        );
        assert!(
            response.json::<Value>()["error"]
                .as_str()
                .is_some_and(|error| !error.is_empty())
        );
        request["mount"].as_object_mut().unwrap().remove("mountNow");
    }
    assert_eq!(server.get(endpoint).await.json::<Value>()["resources"], json!([]));
    assert!(observations.registered_ids().is_empty());
    assert!(std::fs::read_dir(&root).unwrap().next().is_none());
    assert!(
        entries
            .list_filesystems()
            .await
            .unwrap()
            .iter()
            .all(|fs| !fs.mount_path.starts_with(&root))
    );
    let clusters: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM console_lustre_clusters WHERE observer_id = ?")
        .bind(observer.as_bytes())
        .fetch_one(entries.pool())
        .await
        .unwrap();
    assert_eq!(clusters, 0);
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn legacy_registration_can_retry_mount_and_unmount_alias_removes_it() {
    use axum::http::{StatusCode, header::AUTHORIZATION};
    use sha2::{Digest, Sha256};

    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().canonicalize().unwrap();
    let entries = EntryStore::connect(&std::env::var("RBH_TEST_DATABASE_URL").unwrap())
        .await
        .unwrap();
    let mut app = state_without_database_connection();
    app.entry_store = entries.clone();
    app.policy_store = rbh_policy::PolicyStore::new(entries.pool().clone()).with_configured_filesystems([]);
    let observer = uuid::Uuid::new_v4().simple().to_string();
    let resources = || ResourceObservations::new(entries.pool().clone(), observer.clone(), Vec::new());
    let admin = |resources| {
        crate::ResourceAdministration::new(app.clone(), resources, observer.clone(), Some(root.clone())).unwrap()
    };
    let writer = PolicyWriters::from_digest_json(
        &json!({"mount-operator": hex::encode(Sha256::digest("mount-rest-test"))}).to_string(),
    )
    .unwrap();
    let initial = resources();
    let initial_admin = admin(initial.clone());
    let mut server = TestServer::builder()
        .http_transport()
        .build(
            crate::console::router(initial.clone(), app.policy_store.clone(), directory.path().to_owned())
                .layer(axum::Extension(initial_admin.clone()))
                .merge(initial_admin.clone().routes(writer.clone())),
        )
        .unwrap();
    let mut events = open_resource_events(&server).await;
    let endpoint = "/api/filesystems/management";
    let request = json!({
        "name": "Lustre 测试资源",
        "mount": { "type": "managed", "filesystem": "testfs", "mgsNids": "192.0.2.1@tcp",
          "mountNow": false, "autoMount": true }
    });
    server
        .post(endpoint)
        .json(&request)
        .await
        .assert_status(StatusCode::UNAUTHORIZED);
    server.add_header(AUTHORIZATION, "Bearer mount-rest-test");
    let explicit_id_rejected = json!({
        "id": "manual-id", "name": "Lustre 测试资源",
        "mount": { "type": "managed", "filesystem": "testfs", "mgsNids": "192.0.2.1@tcp" }
    });
    server
        .post(endpoint)
        .json(&explicit_id_rejected)
        .await
        .assert_status(StatusCode::UNPROCESSABLE_ENTITY);
    let explicit_path_rejected = json!({
        "name": "Lustre 测试资源",
        "mount": { "type": "managed", "filesystem": "testfs", "mgsNids": "192.0.2.1@tcp", "path": "/tmp" }
    });
    server
        .post(endpoint)
        .json(&explicit_path_rejected)
        .await
        .assert_status(StatusCode::UNPROCESSABLE_ENTITY);
    let deferred = server.post(endpoint).json(&request).await;
    deferred.assert_status_bad_request();
    assert_eq!(deferred.json::<Value>()["error"], "新增文件系统必须立即挂载");
    assert_eq!(server.get(endpoint).await.json::<Value>()["resources"], json!([]));
    let mut fixture = request;
    fixture["mount"].as_object_mut().unwrap().remove("mountNow");
    let created_view = initial_admin.seed_managed_registration(fixture).await;
    let id = FileSystemId::new(created_view["id"].as_str().unwrap()).unwrap();
    assert!(id.as_str().chars().all(|c| c.is_ascii_digit()));
    let mount_path = PathBuf::from(created_view["path"].as_str().unwrap());
    assert_eq!(mount_path.parent(), Some(root.as_path()));
    assert!(mount_path.file_name().unwrap().to_str().unwrap().starts_with("lustre-"));
    assert!(initial.contains(&id));
    assert!(!mount_path.exists());
    expect_resource_event(&mut events, "management", id.as_str()).await;
    expect_resource_event(&mut events, "snapshot", id.as_str()).await;
    let detail = server
        .get(&format!("/api/filesystems/detail?filesystem={id}"))
        .await
        .json::<Value>();
    assert_eq!(detail["mountStatus"], "abnormal");
    assert_eq!(detail["reason"], "not_a_lustre_mount");
    let resource = format!("{endpoint}/{id}");
    server
        .post(&resource)
        .json(&json!({"action":"rename","name":"已改名"}))
        .await
        .assert_status(StatusCode::NO_CONTENT);
    expect_resource_event(&mut events, "management", id.as_str()).await;
    let view = server.get(endpoint).await.json::<Value>();
    assert_eq!(view["resources"][0]["name"], "已改名");
    server
        .post(&resource)
        .json(&json!({"action":"set_tier","pool":"cold","tier":"cold"}))
        .await
        .assert_status(StatusCode::UNPROCESSABLE_ENTITY);
    std::fs::create_dir(&mount_path).unwrap();
    std::fs::write(mount_path.join("occupied"), "mount fixture").unwrap();
    server
        .post(&resource)
        .json(&json!({"action":"mount"}))
        .await
        .assert_status_bad_request();
    let next = resources();
    let restarted = admin(next.clone());
    restarted.restore().await.unwrap();
    assert!(next.contains(&id));
    let mut server = TestServer::new(restarted.routes(writer)).unwrap();
    server.add_header(AUTHORIZATION, "Bearer mount-rest-test");
    let view = server.get(endpoint).await.json::<Value>();
    assert_eq!(view["resources"][0]["name"], "已改名");
    assert!(view["resources"][0].get("tiers").is_none());
    assert_eq!(view["resources"][0]["mounted"], false);
    assert_eq!(view["resources"][0]["desiredMounted"], true);
    assert_eq!(view["resources"][0]["lastMountError"], "挂载目录必须为空");
    server
        .post(&resource)
        .json(&json!({"action":"remove"}))
        .await
        .assert_status_bad_request();
    server
        .post(&resource)
        .json(&json!({"action":"unmount"}))
        .await
        .assert_status(StatusCode::NO_CONTENT);
    let view = server.get(endpoint).await.json::<Value>();
    assert_eq!(view["resources"], json!([]));
    assert!(!next.contains(&id));
    assert!(entries.get_filesystem(&id).await.unwrap().is_none());
    let restarted = admin(resources());
    restarted.restore().await.unwrap();
    let server = TestServer::new(restarted.routes(PolicyWriters::default())).unwrap();
    assert_eq!(server.get(endpoint).await.json::<Value>()["resources"], json!([]));
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn cluster_membership_groups_distinct_sources_and_survives_restart() {
    use axum::http::{StatusCode, header::AUTHORIZATION};
    use sha2::{Digest, Sha256};

    let entries = EntryStore::connect(&std::env::var("RBH_TEST_DATABASE_URL").unwrap())
        .await
        .unwrap();
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().canonicalize().unwrap();
    let mut app = state_without_database_connection();
    app.entry_store = entries.clone();
    app.policy_store = rbh_policy::PolicyStore::new(entries.pool().clone()).with_configured_filesystems([]);
    let observer = uuid::Uuid::new_v4().simple().to_string();
    let deployment_id = FileSystemId::new(format!("deployment-{}", &observer[..12])).unwrap();
    let mut deployment = FileSystemConfig {
        id: deployment_id.clone(),
        mount_path: root.join("deployment"),
        backend: BackendKind::Lustre,
        capabilities: BackendCapabilities::default(),
    };
    entries.register_filesystem(&deployment).await.unwrap();
    let admin = |observer: &str, deployment| {
        let observations = ResourceObservations::new(entries.pool().clone(), observer.to_owned(), deployment);
        crate::ResourceAdministration::new(app.clone(), observations, observer.to_owned(), Some(root.clone())).unwrap()
    };
    let writer = PolicyWriters::from_digest_json(
        &json!({"mount-operator": hex::encode(Sha256::digest("cluster-rest-test"))}).to_string(),
    )
    .unwrap();
    let initial = admin(&observer, vec![deployment.clone()]);
    let mut server = TestServer::new(initial.clone().routes(writer)).unwrap();
    server.add_header(AUTHORIZATION, "Bearer cluster-rest-test");
    let endpoint = "/api/filesystems/management";
    server
        .post(&format!("{endpoint}/{deployment_id}"))
        .json(&json!({"action":"rename","name":"部署显示名称"}))
        .await
        .assert_status(StatusCode::NO_CONTENT);
    let mut cluster_ids = Vec::new();
    let mut member_clusters = std::collections::HashMap::new();
    let mut member_ids = Vec::new();
    for (index, name) in ["  集群 A  ", "集群 A", "集群 B"].into_iter().enumerate() {
        let mut request = json!({
            "mount": { "type": "managed", "filesystem": "testfs", "mgsNids": format!("192.0.2.{}@tcp", index + 1),
                "autoMount": true }
        });
        server
            .post(endpoint)
            .json(&request)
            .await
            .assert_status(StatusCode::UNPROCESSABLE_ENTITY);
        request["clusterName"] = json!(" ");
        server.post(endpoint).json(&request).await.assert_status_bad_request();
        request["clusterName"] = json!(name);
        let view = initial.seed_managed_registration(request).await;
        let id = view["id"].as_str().unwrap().to_owned();
        let path = PathBuf::from(view["path"].as_str().unwrap());
        assert_eq!(path.parent(), Some(root.as_path()));
        assert!(path.file_name().unwrap().to_str().unwrap().starts_with("lustre-"));
        assert_eq!(view["cluster"]["name"], name.trim());
        assert_eq!(view["autoMount"], true);
        // A nonempty directory rejects mounting before any Lustre host command runs.
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("occupied"), "fixture").unwrap();
        server
            .post(&format!("{endpoint}/{id}"))
            .json(&json!({"action":"mount"}))
            .await
            .assert_status_bad_request();
        let cluster_id = view["cluster"]["id"].as_str().unwrap().to_owned();
        member_ids.push(id.parse::<u64>().unwrap());
        member_clusters.insert(id, cluster_id.clone());
        cluster_ids.push(cluster_id);
    }
    let duplicate = server
        .post(endpoint)
        .json(&json!({
            "clusterName": "集群 A",
            "mount": { "type": "managed", "filesystem": "testfs", "mgsNids": "192.0.2.121@tcp" },
        }))
        .await;
    duplicate.assert_status_bad_request();
    assert_eq!(
        duplicate.json::<Value>()["error"],
        "该集群下的 Lustre 文件系统 testfs 已登记"
    );

    let different_fs = server
        .post(endpoint)
        .json(&json!({
            "clusterName": "集群 A",
            "mount": { "type": "managed", "filesystem": "otherfs", "mgsNids": "192.0.2.121@invalid" },
        }))
        .await;
    assert!(matches!(
        different_fs.status_code(),
        StatusCode::BAD_REQUEST | StatusCode::SERVICE_UNAVAILABLE
    ));
    assert!(
        !different_fs.json::<Value>()["error"]
            .as_str()
            .unwrap()
            .contains("已登记")
    );

    assert!(member_ids[0] < member_ids[1] && member_ids[1] < member_ids[2]);
    assert_eq!(cluster_ids[0], cluster_ids[1]);
    assert_ne!(cluster_ids[0], cluster_ids[2]);

    deployment.mount_path = root.join("new-deployment-path");
    deployment.capabilities.hsm = true;
    entries.register_filesystem(&deployment).await.unwrap();
    assert_eq!(
        entries.get_filesystem(&deployment_id).await.unwrap(),
        Some(deployment.clone())
    );
    let restarted = admin(&observer, vec![deployment]);
    restarted
        .configure_deployment_clusters(&[(deployment_id.clone(), "集群 A".to_owned())].into())
        .await
        .unwrap();
    restarted.restore().await.unwrap();
    let server = TestServer::new(restarted.clone().routes(PolicyWriters::default())).unwrap();
    let view = server.get(endpoint).await.json::<Value>();
    let resources = view["resources"].as_array().unwrap();
    assert_eq!(resources.len(), 4);
    for resource in resources.iter().filter(|resource| resource["owner"] == "daemon") {
        let id = resource["id"].as_str().unwrap();
        assert_eq!(resource["cluster"]["id"], member_clusters[id].as_str());
        assert_eq!(resource["mounted"], false);
        assert_eq!(resource["lastMountError"], "挂载目录必须为空");
    }
    let deployment = resources
        .iter()
        .find(|resource| resource["id"] == deployment_id.as_str())
        .unwrap();
    assert_eq!(deployment["owner"], "deployment");
    assert_eq!(deployment["name"], "部署显示名称");
    assert_eq!(deployment["path"], json!(root.join("new-deployment-path")));
    assert_eq!(deployment["cluster"]["id"], cluster_ids[0]);

    restarted
        .configure_deployment_clusters(&Default::default())
        .await
        .unwrap();
    let view = server.get(endpoint).await.json::<Value>();
    let deployment = view["resources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|resource| resource["id"] == deployment_id.as_str())
        .unwrap();
    assert!(deployment["cluster"].is_null());

    let other = TestServer::new(admin("other-observer", Vec::new()).routes(PolicyWriters::default())).unwrap();
    assert_eq!(other.get(endpoint).await.json::<Value>()["resources"], json!([]));
}

#[tokio::test]
async fn console_resource_stream_publishes_mount_updates_without_registrations_and_closes_on_shutdown() {
    let assets = tempfile::tempdir().unwrap();
    let state = state_without_database_connection();
    let resources = ResourceObservations::new(state.entry_store.pool().clone(), "test".to_owned(), Vec::new());
    let server = TestServer::builder()
        .http_transport()
        .build(crate::router_with_console(
            state,
            PolicyWriters::default(),
            resources.clone(),
            assets.path().to_owned(),
        ))
        .unwrap();

    let mut events = open_resource_events(&server).await;
    resources.management_changed(None);
    expect_resource_event(&mut events, "management", "*").await;
    resources.stop();
    timeout(Duration::from_secs(5), events.read_to_end(&mut Vec::new()))
        .await
        .expect("stopping resource observations must close the stream")
        .unwrap();
}

#[tokio::test]
async fn daemon_serves_the_console_and_assets_beside_the_api() {
    let assets = tempfile::tempdir().unwrap();
    std::fs::write(
        assets.path().join("index.html"),
        r#"<script src="/console/app.js"></script>"#,
    )
    .unwrap();
    std::fs::write(assets.path().join("app.js"), "console.log('ready');").unwrap();
    let state = state_without_database_connection();
    let resources = ResourceObservations::new(state.entry_store.pool().clone(), "test".to_owned(), Vec::new());
    let server = TestServer::new(crate::router_with_console(
        state,
        PolicyWriters::default(),
        resources,
        assets.path().to_owned(),
    ))
    .unwrap();

    let index = server.get("/console/").await;
    index.assert_status_ok();
    index.assert_header("cache-control", "no-cache");
    assert!(index.text().contains("/console/app.js"));
    server.get("/console/app.js").await.assert_text("console.log('ready');");
    server.get("/console/missing.js").await.assert_status_not_found();
    server.get("/api/health").await.assert_json(&json!({"status": "ok"}));
    server.get("/api/filesystems").await.assert_json(&json!([]));
}

#[tokio::test]
#[ignore = "requires a disposable MariaDB database in RBH_TEST_DATABASE_URL"]
async fn resource_inventory_reads_saved_snapshots_and_refreshes_only_the_selected_registration() {
    let temp = tempfile::tempdir().unwrap();
    let configured = |id: &str, backend, mount_path: PathBuf| FileSystemConfig {
        id: FileSystemId::new(id).unwrap(),
        backend,
        mount_path,
        capabilities: BackendCapabilities {
            stripe: true,
            ost: true,
            ..BackendCapabilities::default()
        },
    };
    let database_url = std::env::var("RBH_TEST_DATABASE_URL").unwrap();
    let store = EntryStore::connect(&database_url).await.unwrap();
    let configs = vec![
        configured("missing", BackendKind::Lustre, temp.path().join("no-mount")),
        configured("local", BackendKind::Lustre, temp.path().to_owned()),
        configured("..", BackendKind::Lustre, temp.path().to_owned()),
        configured("juicefs", BackendKind::JuiceFs, temp.path().to_owned()),
    ];
    let mut state = state_without_database_connection();
    state.policy_store = state
        .policy_store
        .with_read_heat(
            configs[1].clone(),
            serde_json::from_value(json!({
                "clients": {"reader-a": temp.path().join("business")},
                "decay": {"period_seconds": 60, "percentage": 80},
                "max_age_seconds": 120,
                "interval_seconds": 2,
                "batch_size": 128
            }))
            .unwrap(),
            vec![temp.path().to_owned()].into(),
        )
        .unwrap();
    let other_observer = ResourceObservations::new(store.pool().clone(), "observer-b".to_owned(), configs.clone());
    let restarted = ResourceObservations::new(store.pool().clone(), "observer-a".to_owned(), configs.clone());
    let resources = ResourceObservations::new(store.pool().clone(), "observer-a".to_owned(), configs);
    let server = TestServer::builder()
        .http_transport()
        .build(crate::router_with_console(
            state,
            PolicyWriters::default(),
            resources,
            temp.path().to_owned(),
        ))
        .unwrap();
    let mut events = open_resource_events(&server).await;

    let target = "/api/filesystems/detail?filesystem=missing";
    let before = server.get(target).await.json::<Value>();
    assert_eq!(before["mountStatus"], "abnormal");
    assert_eq!(before["reason"], "collection_pending");
    assert_eq!(before["collectionStatus"], "pending");
    assert!(before["observedAt"].is_null());
    server
        .post("/api/filesystems/refresh?filesystem=missing")
        .await
        .assert_status(axum::http::StatusCode::NO_CONTENT);
    expect_resource_event(&mut events, "snapshot", "missing").await;
    let saved = server.get(target).await.json::<Value>();
    assert_eq!(saved["collectionStatus"], "unavailable");
    let same_filesystem = FileSystemId::new("missing").unwrap();
    let restored = restarted.get(&same_filesystem).await.unwrap().unwrap();
    let mut restored = serde_json::to_value(restored).unwrap();
    restored["readHeatConfigured"] = false.into();
    assert_eq!(restored, saved);
    let other = other_observer.get(&same_filesystem).await.unwrap().unwrap();
    assert_eq!(serde_json::to_value(other).unwrap()["collectionStatus"], "pending");
    let local = server
        .get("/api/filesystems/detail?filesystem=local")
        .await
        .json::<Value>();
    assert_eq!(local["collectionStatus"], "pending");
    assert_eq!(local["readHeatConfigured"], true);
    server
        .post("/api/filesystems/refresh")
        .await
        .assert_status(axum::http::StatusCode::NO_CONTENT);

    let response = server.get("/api/filesystems").await;
    response.assert_status_ok();
    response.assert_header("cache-control", "no-store");
    let rows = response.json::<Vec<Value>>();
    assert_eq!(rows.len(), 3);
    for (row, id, mount) in [
        (&rows[0], "..", temp.path().to_owned()),
        (&rows[1], "local", temp.path().to_owned()),
        (&rows[2], "missing", temp.path().join("no-mount")),
    ] {
        assert_eq!(row["id"], id);
        assert_eq!(row["mountPath"], mount.to_str().unwrap());
        assert_eq!(row["mountStatus"], "abnormal");
        assert_eq!(row["collectionStatus"], "unavailable");
        assert_eq!(row["pools"], Value::Null);
        assert_eq!(row["tieringAvailable"], false);
        assert_eq!(row["readHeatConfigured"], id == "local");
        assert!(row["observedAt"].is_number());
        assert!(row["reason"].is_string());
    }

    let detail = server.get("/api/filesystems/detail?filesystem=missing").await;
    detail.assert_status_ok();
    detail.assert_header("cache-control", "no-store");
    let detail = detail.json::<Value>();
    assert_eq!(detail["id"], "missing");
    assert_eq!(detail["mount"], Value::Null);
    assert_eq!(detail["capacity"]["status"], "missing");
    assert!(detail["capacity"]["attemptedAt"].is_u64());
    assert_eq!(detail["capacity"]["sample"], Value::Null);
    server
        .get("/api/filesystems/detail?filesystem=juicefs")
        .await
        .assert_status_not_found();
    assert_eq!(
        server
            .get("/api/filesystems/detail?filesystem=..")
            .await
            .json::<Value>()["id"],
        ".."
    );
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn inventory_and_detail_report_a_live_source_mismatch() {
    let entries = EntryStore::connect(&std::env::var("RBH_TEST_DATABASE_URL").unwrap())
        .await
        .unwrap();
    let id = FileSystemId::new("overmounted").unwrap();
    let config = FileSystemConfig {
        id: id.clone(),
        backend: BackendKind::Lustre,
        mount_path: PathBuf::from("/proc"),
        capabilities: BackendCapabilities::default(),
    };
    let mut app = state_without_database_connection();
    app.entry_store = entries.clone();
    app.policy_store
        .set_console_mount_source(&id, "192.0.2.1@tcp:/testfs".into());
    let observer = uuid::Uuid::new_v4().simple().to_string();
    let observations = ResourceObservations::new(entries.pool().clone(), observer.clone(), vec![config]);
    let policies = app.policy_store.clone();
    let administration = crate::ResourceAdministration::new(app, observations.clone(), observer, None).unwrap();
    let assets = tempfile::tempdir().unwrap();
    let server = TestServer::new(
        crate::console::router(observations, policies, assets.path().to_owned()).layer(axum::Extension(administration)),
    )
    .unwrap();

    let list = server.get("/api/filesystems").await.json::<Vec<Value>>();
    assert_eq!(list.len(), 1);
    let detail = server
        .get("/api/filesystems/detail?filesystem=overmounted")
        .await
        .json::<Value>();
    assert_eq!(list[0], detail);
    assert_eq!(detail["mountStatus"], "abnormal");
    assert_eq!(detail["reason"], "mount_source_mismatch");
    assert!(detail["capacity"]["sample"].is_null());
}

#[tokio::test]
async fn managed_removal_requires_an_authorized_writer() {
    use axum::http::StatusCode;

    let app = state_without_database_connection();
    let observer = "removal-auth";
    let resources = ResourceObservations::new(app.entry_store.pool().clone(), observer.into(), Vec::new());
    let admin = crate::ResourceAdministration::new(app, resources, observer.into(), None).unwrap();
    let server = TestServer::new(admin.routes(PolicyWriters::default())).unwrap();

    server
        .post("/api/filesystems/management/managed")
        .json(&json!({"action":"unmount_and_remove"}))
        .await
        .assert_status(StatusCode::UNAUTHORIZED);
}

#[tokio::test]
#[ignore = "requires isolated MariaDB"]
async fn managed_removal_blocks_disabled_policy_and_recovers_last_member_on_restart() {
    use axum::{Extension, http::StatusCode};
    use lustre_api::LuFid;
    use rbh_entry_store::{ObjectId, model::ScopedNamespaceEdge};

    let entries = EntryStore::connect(&std::env::var("RBH_TEST_DATABASE_URL").unwrap())
        .await
        .unwrap();
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().canonicalize().unwrap();
    let observer = uuid::Uuid::new_v4().simple().to_string();
    let mut app = state_without_database_connection();
    app.entry_store = entries.clone();
    let make_admin = || {
        let mut state = app.clone();
        state.policy_store = rbh_policy::PolicyStore::new(entries.pool().clone()).with_configured_filesystems([]);
        let observations = ResourceObservations::new(entries.pool().clone(), observer.clone(), Vec::new());
        crate::ResourceAdministration::new(state, observations, observer.clone(), Some(root.clone())).unwrap()
    };
    let gateway = |admin: crate::ResourceAdministration| {
        TestServer::new(
            admin
                .routes(PolicyWriters::trusted_gateway())
                .layer(Extension(crate::ConsoleGateway)),
        )
        .unwrap()
    };
    let initial = make_admin();
    let server = gateway(initial.clone());
    let endpoint = "/api/filesystems/management";
    let request = |nids: &str| {
        json!({
            "clusterName": "移除测试",
            "mount": { "type": "managed", "filesystem": "testfs", "mgsNids": nids }
        })
    };
    let original_view = initial.seed_managed_registration(request("192.0.2.1@tcp")).await;
    let id = original_view["id"].as_str().unwrap().to_owned();
    let filesystem = FileSystemId::new(&id).unwrap();
    let edge = ScopedNamespaceEdge {
        filesystem: filesystem.clone(),
        parent: ObjectId::Lustre(LuFid::new(0x200000401, 1, 0)),
        name: bytes::Bytes::from_static(b"retained"),
        object: ObjectId::Lustre(LuFid::new(0x200000401, 2, 0)),
    };
    entries.upsert_scoped_namespace_edge(&edge).await.unwrap();
    let cluster = original_view["cluster"]["id"].clone();
    let second_view = initial.seed_managed_registration(request("192.0.2.2@tcp")).await;
    let other = second_view["id"].as_str().unwrap().to_owned();
    let other_path = PathBuf::from(second_view["path"].as_str().unwrap());

    let policy_name = format!("disabled-{id}");
    let policy = sqlx::query("INSERT INTO policies (name, definition, enabled, revision) VALUES (?, ?, FALSE, 2)")
        .bind(&policy_name)
        .bind(sqlx::types::Json(json!({
            "metadata": {"name": policy_name},
            "spec": {
                "target": {"filesystem": id},
                "rules": {"onMatch": [{"action": {"params": {"sourcePool": "hot", "targetPool": "cold"}}}]}
            }
        })))
        .execute(entries.pool())
        .await
        .unwrap()
        .last_insert_id();
    sqlx::query(
        "INSERT INTO policy_revisions (policy_id, revision, definition)
                 SELECT id, 1, definition FROM policies WHERE id = ?
                 UNION ALL SELECT id, 2, definition FROM policies WHERE id = ?",
    )
    .bind(policy)
    .bind(policy)
    .execute(entries.pool())
    .await
    .unwrap();
    let run = sqlx::query("INSERT INTO policy_runs (policy_id, revision, state) VALUES (?, 1, 'running')")
        .bind(policy)
        .execute(entries.pool())
        .await
        .unwrap()
        .last_insert_id();
    let mut policy_app = app.clone();
    policy_app.policy_store = rbh_policy::PolicyStore::new(entries.pool().clone());
    let anonymous_server = TestServer::new(crate::router(policy_app.clone())).unwrap();
    let policy_server = crate::handlers::scoped_api_tests::policy_test_server(policy_app);
    let policy_url = format!("/api/policies/{policy}");
    let run_url = format!("/api/runs/{run}");
    anonymous_server
        .delete(&policy_url)
        .await
        .assert_status(StatusCode::UNAUTHORIZED);
    // Native pool migration holds this shared lock while waiting on Lustre.
    let mut migration = entries.pool().begin().await.unwrap();
    sqlx::query("SELECT revision FROM policies WHERE id = ? LOCK IN SHARE MODE")
        .bind(policy)
        .fetch_one(&mut *migration)
        .await
        .unwrap();
    let blocked_delete = timeout(Duration::from_secs(2), async {
        policy_server.delete(&policy_url).await
    })
    .await
    .expect("deletion must reject the active run without waiting for the policy row");
    migration.rollback().await.unwrap();
    blocked_delete.assert_status(StatusCode::CONFLICT);
    assert_eq!(blocked_delete.json::<Value>()["activeRunIdExact"], run.to_string());
    assert_eq!(policy_server.get(&run_url).await.json::<Value>()["state"], "running");

    let removal = json!({"action":"unmount_and_remove"});
    let route = format!("{endpoint}/{id}");
    server
        .post(&route)
        .json(&removal)
        .add_header("sec-fetch-site", "cross-site")
        .await
        .assert_status(StatusCode::UNAUTHORIZED);
    let preflight = server.get(&route).await.json::<Value>();
    assert!(preflight["reasons"][0].as_str().unwrap().contains(&policy_name));
    let blocked = server.post(&route).json(&removal).await;
    blocked.assert_status_bad_request();
    assert!(
        blocked.json::<Value>()["error"]
            .as_str()
            .unwrap()
            .contains(&policy_name)
    );
    let view = server.get(endpoint).await.json::<Value>();
    assert_eq!(view["resources"].as_array().unwrap().len(), 2);
    sqlx::query("UPDATE policies SET definition = JSON_SET(definition, '$.spec.target.filesystem', ?) WHERE id = ?")
        .bind(&other)
        .bind(policy)
        .execute(entries.pool())
        .await
        .unwrap();
    let active_run_blocks_removal = server.post(&route).json(&removal).await;
    active_run_blocks_removal.assert_status_bad_request();
    assert!(
        active_run_blocks_removal.json::<Value>()["error"]
            .as_str()
            .unwrap()
            .contains(&format!("进行中的策略运行：#{run}"))
    );
    sqlx::query("UPDATE policy_runs SET state = 'finished' WHERE id = ?")
        .bind(run)
        .execute(entries.pool())
        .await
        .unwrap();
    let operation = sqlx::query(
        "INSERT INTO policy_operations (run_id, filesystem, fid, action, state, size)
         VALUES (?, ?, ?, 'lustre.pool_migrate', 'submitted', 1)",
    )
    .bind(run)
    .bind(&id)
    .bind([0_u8; 16].as_slice())
    .execute(entries.pool())
    .await
    .unwrap()
    .last_insert_id();
    let pending_delete = policy_server.delete(&policy_url).await;
    pending_delete.assert_status(StatusCode::CONFLICT);
    assert_eq!(pending_delete.json::<Value>()["activeRunIdExact"], run.to_string());
    sqlx::query("UPDATE policy_operations SET state = 'completed' WHERE id = ?")
        .bind(operation)
        .execute(entries.pool())
        .await
        .unwrap();
    policy_server
        .delete(&policy_url)
        .add_header("If-Match", "\"1\"")
        .await
        .assert_status(StatusCode::CONFLICT);
    policy_server
        .delete(&policy_url)
        .add_header("If-Match", "\"2\"")
        .await
        .assert_status(StatusCode::NO_CONTENT);
    policy_server
        .get(&policy_url)
        .await
        .assert_status(StatusCode::NOT_FOUND);
    policy_server.get(&run_url).await.assert_status_not_found();
    assert_eq!(server.get(&route).await.json::<Value>()["reasons"], json!([]));

    server
        .post(&route)
        .json(&removal)
        .await
        .assert_status(StatusCode::NO_CONTENT);
    let view = server.get(endpoint).await.json::<Value>();
    assert_eq!(view["resources"].as_array().unwrap().len(), 1);
    assert_eq!(view["resources"][0]["cluster"]["id"], cluster);
    assert!(entries.get_filesystem(&filesystem).await.unwrap().is_none());
    let retired = FileSystemConfig {
        id: filesystem.clone(),
        mount_path: root.clone(),
        backend: BackendKind::Lustre,
        capabilities: BackendCapabilities::default(),
    };
    assert!(matches!(
        entries.register_filesystem(&retired).await,
        Err(rbh_entry_store::StoreError::RegistrationOriginConflict { .. })
    ));
    let mut tx = entries.pool().begin().await.unwrap();
    assert!(
        !EntryStore::try_claim_console_filesystem(&retired, &mut tx)
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();
    assert!(entries.get_filesystem(&filesystem).await.unwrap().is_none());
    assert!(
        entries
            .list_scoped_namespace_edges(&filesystem)
            .await
            .unwrap()
            .is_empty()
    );
    for table in [
        "console_lustre_resources",
        "filesystem_resource_snapshots",
        "console_lustre_cluster_members",
    ] {
        let count: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table} WHERE filesystem_id = ?"))
            .bind(&id)
            .fetch_one(entries.pool())
            .await
            .unwrap();
        assert_eq!(count, 0, "{table}");
    }
    let operations: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM policy_operations WHERE id = ? AND run_id = ?")
        .bind(operation)
        .bind(run)
        .fetch_one(entries.pool())
        .await
        .unwrap();
    assert_eq!(operations, 0);
    std::fs::create_dir(&other_path).unwrap();

    // Simulate losing the process after the durable intent and kernel unmount.
    sqlx::query(
        "UPDATE console_lustre_resources SET metadata = JSON_SET(metadata, '$.removePending', JSON_EXTRACT('true', '$'))
         WHERE observer_id = ? AND filesystem_id = ?",
    )
    .bind(observer.as_bytes())
    .bind(&other)
    .execute(entries.pool())
    .await
    .unwrap();

    let restarted = make_admin();
    restarted.restore().await.unwrap();
    let server = gateway(restarted.clone());
    let view = server.get(endpoint).await.json::<Value>();
    assert_eq!(view["resources"], json!([]));
    assert!(
        entries
            .get_filesystem(&FileSystemId::new(&other).unwrap())
            .await
            .unwrap()
            .is_none()
    );
    assert!(other_path.is_dir());
    let added_view = restarted.seed_managed_registration(request("192.0.2.2@tcp")).await;
    assert_ne!(added_view["id"], other);
    assert_ne!(added_view["cluster"]["id"], cluster);
}
