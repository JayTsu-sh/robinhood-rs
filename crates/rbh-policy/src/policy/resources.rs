use std::{collections::BTreeMap, sync::OnceLock};

use jsonschema::Validator;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::invalid;
use crate::PolicyError;

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
pub enum ResourceKind {
    Selector,
    /// Legacy persisted resource kinds (e.g. removed `ActionContract`) retained
    /// only so historical `policy_revisions.resource_bindings` rows deserialize cleanly.
    #[serde(other)]
    Legacy,
}

impl ResourceKind {
    pub const MANAGED: [Self; 1] = [Self::Selector];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Selector => "Selector",
            Self::Legacy => "Legacy",
        }
    }

    pub fn from_name(kind: &str) -> Option<Self> {
        Self::MANAGED.into_iter().find(|value| value.as_str() == kind)
    }

    fn schema(self) -> &'static str {
        match self {
            Self::Selector => include_str!("schemas/selector.schema.json"),
            Self::Legacy => unreachable!("legacy resource kinds are not writable"),
        }
    }

    pub fn validate(self, document: &Value) -> Result<&str, PolicyError> {
        static SCHEMAS: OnceLock<BTreeMap<ResourceKind, Validator>> = OnceLock::new();
        let schemas = SCHEMAS.get_or_init(|| {
            Self::MANAGED
                .into_iter()
                .map(|kind| {
                    let schema = serde_json::from_str(kind.schema()).expect("valid embedded schema JSON");
                    let validator = jsonschema::validator_for(&schema).expect("valid embedded schema");
                    (kind, validator)
                })
                .collect()
        });
        let validator = schemas
            .get(&self)
            .ok_or_else(|| invalid("resource kind is not writable"))?;
        validator
            .validate(document)
            .map_err(|error| invalid(format!("{}: {error}", error.instance_path())))?;
        let name = document["metadata"]["name"].as_str().expect("schema requires a name");
        let spec = &document["spec"];
        if self == Self::Selector && (spec.get("roots").is_some() || spec.get("maxDepth").is_some()) {
            return Err(invalid(
                "spec.roots and spec.maxDepth are unsupported in indexed preview",
            ));
        }
        Ok(name)
    }
}

impl TryFrom<String> for ResourceKind {
    type Error = PolicyError;

    fn try_from(kind: String) -> Result<Self, Self::Error> {
        Self::from_name(&kind).ok_or_else(|| PolicyError::Store(format!("invalid persisted resource kind: {kind}")))
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ResourceBinding {
    pub kind: ResourceKind,
    pub name: String,
    pub revision: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_action_contract_bindings_deserialize_without_error() {
        let legacy = serde_json::json!([
            {
                "kind": "ActionContract",
                "name": "lustre.pool_migrate",
                "revision": 2,
                "serverDefinition": { "kind": "ActionContract", "metadata": { "name": "lustre.pool_migrate" } }
            },
            {
                "kind": "Selector",
                "name": "cold-files",
                "revision": 3
            }
        ]);
        let bindings: Vec<ResourceBinding> = serde_json::from_value(legacy).unwrap();
        assert_eq!(
            bindings,
            vec![
                ResourceBinding {
                    kind: ResourceKind::Legacy,
                    name: "lustre.pool_migrate".into(),
                    revision: 2,
                },
                ResourceBinding {
                    kind: ResourceKind::Selector,
                    name: "cold-files".into(),
                    revision: 3,
                },
            ]
        );
    }
}
