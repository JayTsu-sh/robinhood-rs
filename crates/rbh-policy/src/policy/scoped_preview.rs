//! Evaluate catalog links in the same read view as the policy rule matches.

use std::collections::{BTreeMap, BTreeSet, HashMap, hash_map::Entry};

use chrono::{DateTime, Utc};
use lustre_api::LuFid;
use rbh_entry_store::{EntryKind, EntryStore, FileSystemConfig, FileSystemId, fid_codec};
use serde::Serialize;
use sqlx::{MySqlConnection, QueryBuilder};

use super::{
    CompiledPolicy, DB_EPOCH_MICROS,
    directory_scope::{
        DirectoryScope, LinkEvidence, LinkLocation, MAX_PATH_BYTES, ScopeDecision, ScopeSummary, valid_component,
    },
    heat::{self, HeatProfile, PreviewHeat},
    push_expression,
};
use crate::PolicyError;

type Fid = [u8; 16];
const CATALOG_BATCH: usize = 512;
const PREVIEW_SAMPLE: usize = 40;
const DIRECTORY_CACHE: usize = 65_536;

#[derive(Default)]
pub(super) struct ScopedTotals {
    pub(super) candidate_count: u64,
    pub(super) estimated_bytes: u64,
    pub(super) scope: ScopeSummary,
    heat_deferrals: BTreeMap<String, u64>,
    pub(super) read_heat: Option<PreviewHeat>,
    pub(super) sample: Vec<PreviewFile>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewFile {
    fid: LuFid,
    paths: Vec<String>,
    rule: Option<String>,
    outcome: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    heat_reason: Option<String>,
}

#[derive(sqlx::FromRow)]
struct CatalogLink {
    object_id: Vec<u8>,
    parent_kind: Option<u8>,
    parent_id: Option<Vec<u8>>,
    name: Option<Vec<u8>>,
}

impl CatalogLink {
    fn parent(&self) -> Option<Fid> {
        let name = self.name.as_deref()?;
        if self.parent_kind != Some(0) || !valid_component(name) {
            return None;
        }
        self.parent_id.as_deref()?.try_into().ok()
    }
}

enum DirectoryRecord {
    Parent { id: Fid, name: Vec<u8> },
    Unresolved,
    Missing,
}

struct DirectoryIndex {
    root: Fid,
    directories: HashMap<Fid, DirectoryRecord>,
    locations: HashMap<Fid, Option<LinkLocation>>,
}

impl DirectoryIndex {
    fn new(root: Fid) -> Self {
        Self {
            root,
            directories: HashMap::new(),
            locations: HashMap::new(),
        }
    }

    async fn load_ancestors(
        &mut self, db: &mut MySqlConnection, filesystem: &FileSystemId, page: &[CandidateLink],
    ) -> Result<(), PolicyError> {
        if self.directories.len() >= DIRECTORY_CACHE {
            self.directories.clear();
            self.locations.clear();
        }
        let mut pending: BTreeSet<Fid> = page.iter().filter_map(|candidate| candidate.link.parent()).collect();
        pending.insert(self.root);
        pending.retain(|fid| !self.directories.contains_key(fid));
        while !pending.is_empty() {
            let wave: Vec<Fid> = std::mem::take(&mut pending).into_iter().collect();
            for ids in wave.chunks(CATALOG_BATCH) {
                let mut records = load_directories(db, filesystem, ids).await?;
                for &fid in ids {
                    let record = records.remove(&fid).unwrap_or(DirectoryRecord::Missing);
                    if fid != self.root
                        && let DirectoryRecord::Parent { id, .. } = &record
                    {
                        pending.insert(*id);
                    }
                    self.directories.insert(fid, record);
                }
            }
            pending.retain(|fid| !self.directories.contains_key(fid));
        }
        Ok(())
    }

    fn locate(&mut self, directory: Fid, scope: &DirectoryScope) -> Option<LinkLocation> {
        if let Some(location) = self.locations.get(&directory) {
            return *location;
        }
        let location = self.walk_to_root(directory).map(|parts| scope.locate_parent(&parts));
        self.locations.insert(directory, location);
        location
    }

    fn walk_to_root(&self, mut directory: Fid) -> Option<Vec<&[u8]>> {
        let mut parts = Vec::new();
        let mut path_bytes = 0;
        while directory != self.root {
            let DirectoryRecord::Parent { id, name } = self.directories.get(&directory)? else {
                return None;
            };
            path_bytes += name.len() + 1;
            // The path bound also terminates corrupt ancestor cycles.
            if path_bytes > MAX_PATH_BYTES {
                return None;
            }
            parts.push(name.as_slice());
            directory = *id;
        }
        if matches!(self.directories.get(&self.root)?, DirectoryRecord::Missing) {
            return None;
        }
        parts.reverse();
        Some(parts)
    }
}

async fn load_directories(
    db: &mut MySqlConnection, filesystem: &FileSystemId, ids: &[Fid],
) -> Result<HashMap<Fid, DirectoryRecord>, PolicyError> {
    let mut query = QueryBuilder::new(
        "SELECT dirs.object_id, edge.parent_kind, edge.parent_id, edge.name
         FROM scoped_entries AS dirs
         LEFT JOIN scoped_namespace_edges AS edge USING (filesystem_id, object_kind, object_id)
         WHERE dirs.filesystem_id = ",
    );
    query
        .push_bind(filesystem.as_str())
        .push(" AND dirs.object_kind = 0 AND dirs.kind = ")
        .push_bind(EntryKind::Directory as u8)
        .push(" AND dirs.object_id IN (");
    let mut parameters = query.separated(", ");
    for id in ids {
        parameters.push_bind(id.as_slice());
    }
    query.push(")");
    let rows = query
        .build_query_as::<CatalogLink>()
        .persistent(false)
        .fetch_all(db)
        .await?;
    let mut records = HashMap::new();
    for link in rows {
        match records.entry(indexed_fid(&link.object_id)?) {
            Entry::Vacant(slot) => {
                let record = link
                    .parent()
                    .zip(link.name)
                    .map_or(DirectoryRecord::Unresolved, |(id, name)| DirectoryRecord::Parent {
                        id,
                        name,
                    });
                slot.insert(record);
            }
            Entry::Occupied(mut slot) => {
                // A directory with competing parents cannot prove a path.
                slot.insert(DirectoryRecord::Unresolved);
            }
        }
    }
    Ok(records)
}

#[derive(sqlx::FromRow)]
struct CandidateLink {
    #[sqlx(flatten)]
    link: CatalogLink,
    size: u64,
    nlink: u32,
    lustre_link_count_known: bool,
    heat_reason: Option<String>,
    matched: Option<bool>,
    branch: Option<i64>,
    eligible: Option<bool>,
    filter_not_false: Option<bool>,
}

impl ScopedTotals {
    fn record(&mut self, file: &CandidateLink, evidence: &LinkEvidence) -> Result<(), PolicyError> {
        let expected_links = if file.lustre_link_count_known { file.nlink } else { 0 };
        match evidence.decide(expected_links) {
            ScopeDecision::Allowed => {
                if file.matched == Some(true) {
                    self.candidate_count += 1;
                    self.estimated_bytes = self
                        .estimated_bytes
                        .checked_add(file.size)
                        .ok_or_else(|| PolicyError::Store("preview logical byte total overflow".into()))?;
                } else if let Some(reason) = &file.heat_reason {
                    *self.heat_deferrals.entry(reason.clone()).or_default() += 1;
                }
            }
            ScopeDecision::Excluded(reason) => *self.scope.excluded_by_reason.entry(reason).or_default() += 1,
            ScopeDecision::Deferred(reason) => *self.scope.deferred_by_reason.entry(reason).or_default() += 1,
        }
        Ok(())
    }
}

pub(super) async fn evaluate(
    entries: &EntryStore, policy: &CompiledPolicy, config: &FileSystemConfig, scope: &DirectoryScope,
    profile: Option<&HeatProfile>, heat_fid: Option<LuFid>, sample: bool,
) -> Result<ScopedTotals, PolicyError> {
    let migration = policy
        .pool_migration()
        .expect("directory scopes apply to pool migration");
    let root = fid_codec::encode(&migration.preview_root(&config.mount_path).await?);
    evaluate_catalog(entries, policy, scope, profile, heat_fid, sample, root).await
}

pub(super) async fn evaluate_catalog(
    entries: &EntryStore, policy: &CompiledPolicy, scope: &DirectoryScope, profile: Option<&HeatProfile>,
    heat_fid: Option<LuFid>, sample: bool, root: Fid,
) -> Result<ScopedTotals, PolicyError> {
    // Explicit isolation keeps the evidence consistent even when the database
    // defaults to READ COMMITTED.
    let mut connection = entries.pool().acquire().await?;
    // Cancellation during transaction setup must discard the pending session state.
    connection.close_on_drop();
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *connection)
        .await?;
    let mut tx = sqlx::Connection::begin_with(
        &mut *connection,
        "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY",
    )
    .await?;
    let now = Utc::now();
    let database_now: i64 = sqlx::query_scalar(&format!("SELECT CAST({DB_EPOCH_MICROS} AS SIGNED)"))
        .fetch_one(&mut *tx)
        .await?;
    let mut directories = DirectoryIndex::new(root);
    let mut totals = ScopedTotals::default();
    if sample {
        let page = candidate_page(&mut tx, policy, profile, now, database_now, &root, Page::Sample).await?;
        directories.load_ancestors(&mut tx, &policy.filesystem, &page).await?;
        totals.sample = preview_files(policy, scope, &mut directories, &page)?;
    }
    let mut after = None;
    loop {
        let page = candidate_page(&mut tx, policy, profile, now, database_now, &root, Page::After(after)).await?;
        let Some(last) = page.last() else {
            break;
        };
        after = Some(indexed_fid(&last.link.object_id)?);
        directories.load_ancestors(&mut tx, &policy.filesystem, &page).await?;
        for links in page.chunk_by(|left, right| left.link.object_id == right.link.object_id) {
            let mut evidence = LinkEvidence::default();
            for link in links {
                evidence.observe(link.link.parent().and_then(|parent| directories.locate(parent, scope)));
            }
            totals.record(&links[0], &evidence)?;
        }
    }
    if policy.uses_read_heat {
        let observations = match (profile, heat_fid) {
            (Some(profile), Some(fid)) => Some(heat::observations(&mut tx, profile, now, fid).await?),
            _ => None,
        };
        totals.read_heat = Some(heat::heat_summary(
            profile,
            std::mem::take(&mut totals.heat_deferrals),
            observations,
        ));
    }
    tx.commit().await?;
    Ok(totals)
}

fn preview_files(
    policy: &CompiledPolicy, scope: &DirectoryScope, directories: &mut DirectoryIndex, page: &[CandidateLink],
) -> Result<Vec<PreviewFile>, PolicyError> {
    let mut samples = Vec::new();
    for links in page.chunk_by(|a, b| a.link.object_id == b.link.object_id) {
        let file = &links[0];
        let fid =
            fid_codec::decode(&file.link.object_id).ok_or_else(|| PolicyError::Store("invalid preview FID".into()))?;
        let mut evidence = LinkEvidence::default();
        let mut paths = BTreeSet::new();
        for link in links {
            let parent = link.link.parent();
            evidence.observe(parent.and_then(|id| directories.locate(id, scope)));
            if paths.len() < 8
                && let Some(parts) = parent.and_then(|id| directories.walk_to_root(id))
                && let Some(name) = link.link.name.as_deref()
            {
                let path = parts
                    .into_iter()
                    .chain([name])
                    .map(String::from_utf8_lossy)
                    .collect::<Vec<_>>()
                    .join("/");
                paths.insert(format!("/{path}"));
            }
        }
        let outcome = match evidence.decide(if file.lustre_link_count_known { file.nlink } else { 0 }) {
            ScopeDecision::Deferred(_) => "incomplete_link_evidence",
            ScopeDecision::Excluded(super::ExclusionReason::LinkInExcludedSubtree) => "link_in_excluded_subtree",
            ScopeDecision::Excluded(super::ExclusionReason::LinkOutsideScope) => "link_outside_scope",
            ScopeDecision::Allowed => match (file.eligible, file.branch) {
                (Some(false), _) if file.filter_not_false == Some(true) => "residence_pending",
                (Some(false), _) => "filtered",
                (Some(true), Some(branch)) if branch > 0 => "planned",
                (Some(true), Some(branch)) if branch < 0 => "retained",
                (Some(true), Some(_)) => "no_rule",
                _ => "condition_unknown",
            },
        };
        let rule = matches!(outcome, "planned" | "retained")
            .then(|| file.branch.and_then(|branch| policy.rule_labels.get(&branch).cloned()))
            .flatten();
        let heat_reason = if outcome == "condition_unknown" {
            file.heat_reason.clone()
        } else {
            None
        };
        samples.push(PreviewFile {
            fid,
            paths: paths.into_iter().collect(),
            rule,
            outcome,
            heat_reason,
        });
    }
    Ok(samples)
}

enum Page {
    Sample,
    After(Option<Fid>),
}

async fn candidate_page(
    db: &mut MySqlConnection, policy: &CompiledPolicy, profile: Option<&HeatProfile>, now: DateTime<Utc>,
    database_now: i64, root: &Fid, page: Page,
) -> Result<Vec<CandidateLink>, PolicyError> {
    // Limit the FIDs before joining their names, so a file's links stay in one page.
    let sample = matches!(page, Page::Sample);
    let mut query = QueryBuilder::new("");
    policy.push_namespace_paths(&mut query, Some(root), None);
    query.push(
        "SELECT page.object_id, page.size, page.nlink, page.lustre_link_count_known,
                page.branch, page.eligible, page.filter_not_false, page.matched,
                CASE WHEN page.matched IS NULL THEN page.heat_reason END AS heat_reason,
                edge.parent_kind, edge.parent_id, edge.name
         FROM (SELECT * FROM (
             SELECT entries.filesystem_id, entries.object_kind, entries.object_id, size, nlink, lustre_link_count_known, ",
    );
    if sample {
        query.push("CAST((");
        push_expression(&mut query, &policy.decision, &policy.decision_params);
        query.push(") AS SIGNED) AS branch, (");
        policy.push_scope(&mut query, Some(database_now));
        query.push(") AS eligible, ");
    } else {
        query.push("NULL AS branch, NULL AS eligible, ");
    }
    // Eligibility already includes the source-pool residence requirement.
    // Evaluate the filter on its own for samples only when it can explain
    // why eligibility is false.
    if sample
        && policy
            .pool_migration()
            .is_some_and(|migration| migration.min_residence_micros.is_some())
    {
        query.push("(");
        push_expression(&mut query, &policy.where_clause, &policy.params);
        query.push(") IS NOT FALSE AS filter_not_false, ");
    } else {
        query.push("NULL AS filter_not_false, ");
    }
    if policy.uses_read_heat {
        heat::push_unavailable_sample_reason(&mut query, policy, profile, Some(database_now), None);
        query.push(" AS heat_reason, ");
    } else {
        query.push("NULL AS heat_reason, ");
    }
    policy.push_match(&mut query, Some(database_now));
    query.push(" AS matched FROM scoped_entries AS entries ");
    if policy.uses_read_heat {
        if let Some(profile) = profile {
            heat::push_scores(&mut query, profile, now, None);
        } else {
            query.push(heat::UNKNOWN_SCORES);
        }
    }
    query
        .push(" WHERE entries.filesystem_id = ")
        .push_bind(policy.filesystem.as_str())
        .push(" AND entries.object_kind = 0");
    if let Page::After(Some(after)) = page {
        query.push(" AND entries.object_id > ").push_bind(after.to_vec());
    }
    if sample {
        query
            .push(" AND (entries.kind = 0 AND CAST(entries.pool_name AS BINARY) = CAST(")
            .push_bind(
                policy
                    .pool_migration()
                    .expect("scoped pool migration")
                    .source_pool
                    .as_str(),
            )
            .push(" AS BINARY))) AS evaluated");
    } else {
        query.push(") AS evaluated WHERE matched ");
        query.push(if policy.uses_read_heat {
            "IS NOT FALSE"
        } else {
            "IS TRUE"
        });
    }
    query
        .push(" ORDER BY object_id LIMIT ")
        .push_bind(if sample { PREVIEW_SAMPLE } else { CATALOG_BATCH } as u32)
        .push(
            ") AS page LEFT JOIN scoped_namespace_edges AS edge USING (filesystem_id, object_kind, object_id)
         ORDER BY page.object_id",
        );
    Ok(query
        .build_query_as::<CandidateLink>()
        .persistent(false)
        .fetch_all(db)
        .await?)
}

fn indexed_fid(bytes: &[u8]) -> Result<Fid, PolicyError> {
    bytes
        .try_into()
        .map_err(|_| PolicyError::Store("invalid catalog FID".into()))
}
