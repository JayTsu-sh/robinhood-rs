use rbh_entry_store::{FileSystemId, store::QueryParam};
use serde_json::{Value, json};

use super::{super::scoped_preview::evaluate_catalog, *};

#[tokio::test]
#[ignore = "requires an isolated MariaDB database in RBH_TEST_DATABASE_URL"]
async fn preview_distinguishes_unavailable_heat_from_an_uncertain_access_time() {
    let entries = EntryStore::connect(&std::env::var("RBH_TEST_DATABASE_URL").unwrap())
        .await
        .unwrap();
    let now = Utc::now();
    let filesystem = FileSystemId::new(format!("heat-preview-{}", now.timestamp_micros())).unwrap();
    let config = FileSystemConfig {
        id: filesystem.clone(),
        backend: BackendKind::Lustre,
        mount_path: "/test/executor".into(),
        capabilities: Default::default(),
    };
    entries.register_filesystem(&config).await.unwrap();
    let decay = Decay {
        period_seconds: 60,
        percentage: 80,
    };
    let profile = HeatProfile::new(
        config,
        ReadHeatConfig {
            clients: BTreeMap::from([("reader".into(), ClientConfig::Mount("/test/reader".into()))]),
            decay: DecayConfig {
                period_seconds: decay.period_seconds,
                percentage: decay.percentage,
            },
            max_age_seconds: 120,
            interval_seconds: 5,
            batch_size: 16,
        },
        Arc::from([]),
    )
    .unwrap();
    let mut document = json!({
        "apiVersion": "hsm.storage.io/v1alpha3",
        "kind": "Policy",
        "metadata": {"name": "heat-preview"},
        "spec": {
            "target": {
                "filesystem": filesystem, "objectType": "file", "directoryScope": {"root": "/"},
                "where": {"all": [
                    {"field": "object.size", "op": "gte", "value": 64},
                    {"field": "lustre.heat.readsample", "op": "gte", "value": 0}
                ]}
            },
            "trigger": {"type": "manual"}, "objective": {"type": "exhaust"},
            "rules": {
                "defaults": {"action": {"type": "lustre.pool_migrate", "params": {
                    "sourcePool": "cold", "targetPool": "hot", "maxFileBytes": "1GiB", "minResidence": "1h"
                }}},
                "entries": [
                    {"name": "retain-by-size", "priority": 4, "decision": "skip",
                     "match": {"field": "object.size", "op": "eq", "value": 600}},
                    {"name": "unreachable", "priority": 3, "decision": "skip",
                     "match": {"field": "lustre.heat.readsample", "op": "lt", "value": 0}},
                    {"name": "retain", "priority": 2, "decision": "skip",
                     "match": {"all": [
                         {"any": [
                             {"field": "object.last_access", "op": "older_than", "value": "30d"},
                             {"all": [
                                 {"field": "object.size", "op": "gt", "value": "1GiB"},
                                 {"field": "lustre.heat.readbyte", "op": "lt", "value": 1024}
                             ]}
                         ]},
                         {"field": "lustre.heat.readsample", "op": "gte", "value": 0}
                     ]}},
                    {"name": "warm", "priority": 1, "decision": "execute",
                     "match": {"field": "lustre.heat.readsample", "op": "gte", "value": 1}}
                ]
            },
            "execution": {"budget": {"run": {
                "maxOperations": 20, "maxSubmitAttempts": 20, "maxObjectLogicalBytes": "1GiB"
            }}}
        }
    });
    let policy = crate::policy::parse(&document)
        .unwrap()
        .compile(&BTreeMap::new())
        .unwrap();
    let [_, _, _, QueryParam::Int(cutoff), ..] = policy.decision_params.as_slice() else {
        panic!("missing compiled access-time cutoff");
    };
    let root = fid_codec::encode(&LuFid::new(0x200000401, 1, 0));
    sqlx::query(
        "INSERT INTO scoped_entries (filesystem_id, object_kind, object_id, entry_data, kind)
                 VALUES (?, 0, ?, '{}', 1)",
    )
    .bind(filesystem.as_str())
    .bind(root.as_slice())
    .execute(entries.pool())
    .await
    .unwrap();
    let old_residence = (now - TimeDelta::hours(2)).timestamp_micros();
    let mut samples = Vec::new();
    for (oid, name, size, atime, entered, observed) in [
        (2, "ready", 100, cutoff + 1, old_residence, Some(now)),
        (3, "atime-boundary", 200, *cutoff, old_residence, Some(now)),
        (4, "missing", 300, cutoff + 1, old_residence, None),
        (
            5,
            "stale",
            400,
            cutoff + 1,
            old_residence,
            Some(now - TimeDelta::minutes(5)),
        ),
        (6, "residence", 500, cutoff + 1, now.timestamp_micros(), Some(now)),
        (7, "filtered", 10, cutoff + 1, now.timestamp_micros(), None),
        (8, "atime-boundary-without-heat", 200, *cutoff, old_residence, None),
        (9, "retained-without-heat", 600, cutoff + 1, old_residence, None),
    ] {
        let fid = LuFid::new(0x200000401, oid, 0);
        let key = fid_codec::encode(&fid).to_vec();
        sqlx::query(
            "INSERT INTO scoped_entries
                     (filesystem_id, object_kind, object_id, entry_data, size, atime, pool_name, pool_entered_at)
                     VALUES (?, 0, ?, '{}', ?, ?, 'cold', ?)",
        )
        .bind(filesystem.as_str())
        .bind(&key)
        .bind(size)
        .bind(atime)
        .bind(entered)
        .execute(entries.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO scoped_namespace_edges
                     (filesystem_id, parent_kind, parent_id, name, object_kind, object_id)
                     VALUES (?, 0, ?, ?, 0, ?)",
        )
        .bind(filesystem.as_str())
        .bind(root.as_slice())
        .bind(name.as_bytes())
        .bind(&key)
        .execute(entries.pool())
        .await
        .unwrap();
        if let Some(at) = observed {
            samples.push(Observation {
                client: "reader".into(),
                fid,
                at,
                heat: Some(ReadHeat {
                    samples: 2,
                    bytes: 8000,
                }),
                decay: Some(decay),
                failure: None,
            });
        }
    }
    record_batch(entries.pool(), &profile, samples).await.unwrap();
    let scope = policy.directory_scope().unwrap();
    let scoped = evaluate_catalog(&entries, &policy, &scope, Some(&profile), None, true, root)
        .await
        .unwrap();
    assert_eq!((scoped.candidate_count, scoped.estimated_bytes), (1, 100));
    let expected_heat_deferrals = BTreeMap::from([(MISSING.to_owned(), 1), (STALE.to_owned(), 1)]);
    assert_eq!(scoped.read_heat.unwrap().deferred_by_reason, expected_heat_deferrals);
    let files = serde_json::to_value(scoped.sample).unwrap();
    let file = |path: &str| -> &Value {
        files
            .as_array()
            .unwrap()
            .iter()
            .find(|file| file["paths"] == json!([path]))
            .unwrap()
    };
    assert_eq!(file("/atime-boundary")["outcome"], "condition_unknown");
    assert!(file("/atime-boundary").get("heatReason").is_none());
    assert_eq!(file("/atime-boundary-without-heat")["outcome"], "condition_unknown");
    assert!(file("/atime-boundary-without-heat").get("heatReason").is_none());
    assert!(file("/retained-without-heat").get("heatReason").is_none());
    assert_eq!(file("/missing")["heatReason"], MISSING);
    assert_eq!(file("/stale")["heatReason"], STALE);
    assert_eq!(file("/residence")["outcome"], "residence_pending");
    assert_eq!(file("/filtered")["outcome"], "filtered");

    let unscoped = preview(&entries, &policy, Some(&profile), (), Vec::new(), None)
        .await
        .unwrap();
    assert_eq!((unscoped.candidate_count, unscoped.estimated_bytes), (1, 100));
    assert_eq!(unscoped.read_heat.unwrap().deferred_by_reason, expected_heat_deferrals);

    let mut tx = entries.pool().begin().await.unwrap();
    let dispatch = dispatch_deferrals(&mut tx, &policy, &profile, now, None, None, (&[0; 16], None))
        .await
        .unwrap();
    assert_eq!(dispatch, expected_heat_deferrals);
    tx.commit().await.unwrap();

    // Whichever score is supplied, atime still blocks either the filter
    // or the execute rule. Evaluating the two heat predicates independently
    // would incorrectly find a score that satisfies both.
    let atime = json!({"field": "object.last_access", "op": "older_than", "value": "30d"});
    document["spec"]["target"]["where"] = json!({"all": [
        {"field": "object.size", "op": "eq", "value": 200},
        {"any": [atime, {"field": "lustre.heat.readsample", "op": "gt", "value": 0}]}
    ]});
    document["spec"]["rules"]["entries"] = json!([{
        "name": "warm", "priority": 1, "decision": "execute",
        "match": {"any": [atime, {"field": "lustre.heat.readsample", "op": "eq", "value": 0}]}
    }]);
    let shared = crate::policy::parse(&document)
        .unwrap()
        .compile(&BTreeMap::new())
        .unwrap();
    let [QueryParam::Int(cutoff), ..] = shared.decision_params.as_slice() else {
        panic!("missing compiled access-time cutoff");
    };
    sqlx::query("UPDATE scoped_entries SET atime = ? WHERE filesystem_id = ? AND size = 200")
        .bind(*cutoff)
        .bind(filesystem.as_str())
        .execute(entries.pool())
        .await
        .unwrap();
    let shared = evaluate_catalog(&entries, &shared, &scope, Some(&profile), None, true, root)
        .await
        .unwrap();
    assert_eq!(shared.candidate_count, 0);
    assert!(shared.read_heat.unwrap().deferred_by_reason.is_empty());
    let files = serde_json::to_value(shared.sample).unwrap();
    assert!(
        files.as_array().unwrap().iter().any(|file| {
            file["paths"] == json!(["/atime-boundary-without-heat"]) && file.get("heatReason").is_none()
        })
    );

    // The target is unresolved for either score. A zero score still proves
    // the previously admitted branch is no longer the first match.
    document["spec"]["target"]["where"] = json!({"all": [
        {"field": "object.size", "op": "eq", "value": 200}, atime
    ]});
    document["spec"]["rules"]["entries"] = json!([
        {"name": "hot", "priority": 2, "decision": "execute",
         "match": {"field": "lustre.heat.readsample", "op": "gt", "value": 0}},
        {"name": "remaining", "priority": 1, "decision": "execute", "match": true}
    ]);
    let recheck = crate::policy::parse(&document)
        .unwrap()
        .compile(&BTreeMap::new())
        .unwrap();
    let [_, _, QueryParam::Int(cutoff), ..] = recheck.params.as_slice() else {
        panic!("missing compiled access-time cutoff");
    };
    sqlx::query("UPDATE scoped_entries SET atime = ? WHERE filesystem_id = ? AND size = 200")
        .bind(*cutoff)
        .bind(filesystem.as_str())
        .execute(entries.pool())
        .await
        .unwrap();
    for (branch, expected_reason) in [(None, None), (Some(1), Some(MISSING))] {
        let mut query = QueryBuilder::new("SELECT CAST(");
        recheck.push_branch_match(&mut query, None, branch);
        query.push(" AS SIGNED), ");
        push_unavailable_sample_reason(&mut query, &recheck, Some(&profile), None, branch);
        query
            .push(" FROM scoped_entries AS entries ")
            .push(UNKNOWN_SCORES)
            .push(" WHERE entries.filesystem_id = ")
            .push_bind(filesystem.as_str())
            .push(" AND size = 200 LIMIT 1");
        let (matched, reason) = query
            .build_query_as::<(Option<i64>, Option<String>)>()
            .fetch_one(entries.pool())
            .await
            .unwrap();
        assert_eq!((matched, reason.as_deref()), (None, expected_reason));
    }
}
