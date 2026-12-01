use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::Value;
use sqlx::{MySql, Transaction, types::Json};

use super::{POLICY_REVISION_FIELDS, PolicyRevision, PolicyStore};
use crate::{
    PolicyError,
    policy::{
        self, ActionKind, CompiledPolicy, Policy,
        resources::{ResourceBinding, ResourceKind, action_contract, contract_revision},
    },
};

const CURRENT_RESOURCES: &str = "SELECT CAST(r.kind AS CHAR CHARACTER SET utf8mb4) AS kind, \
    CAST(r.name AS CHAR CHARACTER SET utf8mb4) AS name, r.revision, r.definition, r.modified_by \
    FROM policy_resource_heads h JOIN policy_resource_revisions r USING (kind, name, revision) WHERE NOT h.deleted";
const HISTORICAL_RESOURCE: &str = "SELECT CAST(kind AS CHAR CHARACTER SET utf8mb4) AS kind, \
    CAST(name AS CHAR CHARACTER SET utf8mb4) AS name, revision, definition, modified_by \
    FROM policy_resource_revisions WHERE kind = ? AND name = ? AND revision = ?";

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ResourceRevision {
    #[sqlx(try_from = "String")]
    pub kind: ResourceKind,
    pub name: String,
    pub revision: u64,
    pub definition: Option<Json<Value>>,
    pub modified_by: String,
}

impl ResourceRevision {
    fn binding(&self) -> ResourceBinding {
        ResourceBinding {
            kind: self.kind,
            name: self.name.clone(),
            revision: self.revision,
            server_definition: None,
        }
    }
}

impl PolicyStore {
    pub(super) async fn lock_configuration(&self) -> Result<Transaction<'_, MySql>, PolicyError> {
        // Configuration writes are infrequent. A shared row serializes reference
        // resolution, updates and deletion across daemon processes.
        let mut tx = self.pool.begin().await?;
        sqlx::query_scalar::<_, u8>("SELECT id FROM policy_configuration_lock WHERE id = 1 FOR UPDATE")
            .fetch_one(&mut *tx)
            .await?;
        Ok(tx)
    }

    #[tracing::instrument(skip(self))]
    pub async fn list_resources(&self, kind: ResourceKind) -> Result<Vec<ResourceRevision>, PolicyError> {
        let sql = format!("{CURRENT_RESOURCES} AND h.kind = ? ORDER BY h.name");
        Ok(sqlx::query_as(&sql).bind(kind.as_str()).fetch_all(&self.pool).await?)
    }

    #[tracing::instrument(skip(self))]
    pub async fn get_resource(
        &self, kind: ResourceKind, name: &str, revision: Option<u64>,
    ) -> Result<ResourceRevision, PolicyError> {
        if !policy::valid_name(name) {
            return Err(not_found(kind, name));
        }
        let row = if let Some(revision) = revision {
            sqlx::query_as(HISTORICAL_RESOURCE)
                .bind(kind.as_str())
                .bind(name)
                .bind(revision)
                .fetch_optional(&self.pool)
                .await?
        } else {
            let sql = format!("{CURRENT_RESOURCES} AND h.kind = ? AND h.name = ?");
            sqlx::query_as(&sql)
                .bind(kind.as_str())
                .bind(name)
                .fetch_optional(&self.pool)
                .await?
        };
        row.ok_or_else(|| not_found(kind, name))
    }

    #[tracing::instrument(skip(self, document))]
    pub async fn save_resource(
        &self, kind: ResourceKind, path_name: Option<&str>, document: Value, actor: &str,
    ) -> Result<ResourceRevision, PolicyError> {
        let name = kind.validate(&document)?.to_owned();
        if path_name.is_some_and(|path_name| path_name != name) {
            return Err(PolicyError::InvalidPolicy(
                "metadata.name must match the resource URL".into(),
            ));
        }
        let mut tx = self.lock_configuration().await?;
        let head = read_head(&mut tx, kind, &name).await?;
        match (path_name, head) {
            (None, Some((_, false))) => return Err(PolicyError::NameConflict(name)),
            (Some(_), None | Some((_, true))) => return Err(not_found(kind, &name)),
            _ => {}
        }
        if kind == ResourceKind::Selector {
            let resources = current_resources(&mut tx).await?;
            let mut selectors = selector_map(&resources);
            selectors.insert(name.clone(), document["spec"]["where"].clone());
            policy::validate_selector(&name, &selectors)?;
        }
        let revision = head.map_or(0, |(revision, _)| revision) + 1;
        record_resource(&mut tx, kind, &name, revision, Some(&document), actor).await?;
        tx.commit().await?;
        Ok(ResourceRevision {
            kind,
            name,
            revision,
            definition: Some(Json(document)),
            modified_by: actor.into(),
        })
    }

    #[tracing::instrument(skip(self))]
    pub async fn delete_resource(&self, kind: ResourceKind, name: &str, actor: &str) -> Result<(), PolicyError> {
        if !policy::valid_name(name) {
            return Err(not_found(kind, name));
        }
        let mut tx = self.lock_configuration().await?;
        let Some((revision, false)) = read_head(&mut tx, kind, name).await? else {
            return Err(not_found(kind, name));
        };
        let active = enabled_policies(&mut tx).await?;
        if let Some(policy) = active.iter().find(|policy| {
            policy.resource_bindings.as_ref().is_some_and(|bindings| {
                bindings
                    .iter()
                    .any(|binding| binding.kind == kind && binding.name == name)
            })
        }) {
            return Err(PolicyError::ResourceInUse(format!(
                "{}/{name} is referenced by policy {}",
                kind.as_str(),
                policy.id
            )));
        }
        if kind == ResourceKind::Selector {
            let resources = current_resources(&mut tx).await?;
            let selectors = selector_map(&resources);
            if let Some((owner, _)) = selectors
                .iter()
                .find(|(owner, expr)| owner.as_str() != name && contains_selector_ref(expr, name))
            {
                return Err(PolicyError::ResourceInUse(format!(
                    "Selector/{name} is referenced by Selector/{owner}"
                )));
            }
        }
        record_resource(&mut tx, kind, name, revision + 1, None, actor).await?;
        tx.commit().await?;
        Ok(())
    }

    pub(super) async fn bind_policy(
        tx: &mut Transaction<'_, MySql>, policy: Policy,
    ) -> Result<(CompiledPolicy, Vec<ResourceBinding>), PolicyError> {
        let resources = current_resources(tx).await?;
        let compiled = policy.compile(&selector_map(&resources))?;
        let actions = compiled
            .actions
            .iter()
            .map(|invocation| invocation.kind)
            .chain(compiled.pool_migration().map(|_| ActionKind::PoolMigrate))
            .collect::<std::collections::BTreeSet<_>>();
        let mut bindings: Vec<_> = resources
            .iter()
            .filter(|resource| {
                resource.kind == ResourceKind::Selector && compiled.selectors.contains(&resource.name)
            })
            .map(ResourceRevision::binding)
            .collect();
        bindings.extend(actions.into_iter().map(|action| ResourceBinding {
            kind: ResourceKind::ActionContract,
            name: action.name().into(),
            revision: contract_revision(action),
            server_definition: Some(action_contract(action)),
        }));
        sort_bindings(&mut bindings);
        Ok((compiled, bindings))
    }

    pub(super) async fn compile_revision(
        &self, policy: Policy, bindings: &[ResourceBinding],
    ) -> Result<CompiledPolicy, PolicyError> {
        let mut selectors = BTreeMap::new();
        for binding in bindings.iter().filter(|binding| binding.kind == ResourceKind::Selector) {
            let resource = self
                .get_resource(binding.kind, &binding.name, Some(binding.revision))
                .await?;
            let definition = resource
                .definition
                .ok_or_else(|| not_found(binding.kind, &binding.name))?;
            selectors.insert(binding.name.clone(), definition["spec"]["where"].clone());
        }
        policy.compile(&selectors)
    }
}

async fn enabled_policies(tx: &mut Transaction<'_, MySql>) -> Result<Vec<PolicyRevision>, PolicyError> {
    Ok(sqlx::query_as(&format!(
        "SELECT {POLICY_REVISION_FIELDS}
         FROM policies p JOIN policy_revisions r ON p.id = r.policy_id AND p.revision = r.revision
         WHERE p.name IS NOT NULL AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(r.definition, '$.spec.enabled')), 'true') <> 'false'"
    ))
    .fetch_all(&mut **tx)
    .await?)
}

fn sort_bindings(bindings: &mut [ResourceBinding]) {
    bindings.sort_by(|left, right| (left.kind, &left.name).cmp(&(right.kind, &right.name)));
}

fn not_found(kind: ResourceKind, name: &str) -> PolicyError {
    PolicyError::ResourceNotFound(format!("{}/{name}", kind.as_str()))
}

async fn current_resources(tx: &mut Transaction<'_, MySql>) -> Result<Vec<ResourceRevision>, PolicyError> {
    Ok(sqlx::query_as(&format!("{CURRENT_RESOURCES} ORDER BY h.kind, h.name"))
        .fetch_all(&mut **tx)
        .await?)
}

fn selector_map(resources: &[ResourceRevision]) -> BTreeMap<String, Value> {
    resources
        .iter()
        .filter(|resource| resource.kind == ResourceKind::Selector)
        .filter_map(|resource| {
            Some((
                resource.name.clone(),
                resource.definition.as_ref()?["spec"]["where"].clone(),
            ))
        })
        .collect()
}

fn contains_selector_ref(expr: &Value, name: &str) -> bool {
    if expr["selectorRef"] == name {
        return true;
    }
    if let Some(child) = expr.get("not") {
        return contains_selector_ref(child, name);
    }
    ["all", "any"]
        .iter()
        .filter_map(|operator| expr[*operator].as_array())
        .any(|children| children.iter().any(|child| contains_selector_ref(child, name)))
}

async fn read_head(
    tx: &mut Transaction<'_, MySql>, kind: ResourceKind, name: &str,
) -> Result<Option<(u64, bool)>, PolicyError> {
    Ok(
        sqlx::query_as("SELECT revision, deleted FROM policy_resource_heads WHERE kind = ? AND name = ?")
            .bind(kind.as_str())
            .bind(name)
            .fetch_optional(&mut **tx)
            .await?,
    )
}

async fn record_resource(
    tx: &mut Transaction<'_, MySql>, kind: ResourceKind, name: &str, revision: u64, document: Option<&Value>,
    actor: &str,
) -> Result<(), PolicyError> {
    sqlx::query(
        "INSERT INTO policy_resource_heads (kind, name, revision, deleted) VALUES (?, ?, ?, ?) \
        ON DUPLICATE KEY UPDATE revision = VALUES(revision), deleted = VALUES(deleted)",
    )
    .bind(kind.as_str())
    .bind(name)
    .bind(revision)
    .bind(document.is_none())
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO policy_resource_revisions (kind, name, revision, definition, modified_by) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(kind.as_str())
    .bind(name)
    .bind(revision)
    .bind(document.map(Json))
    .bind(actor)
    .execute(&mut **tx)
    .await?;
    Ok(())
}
