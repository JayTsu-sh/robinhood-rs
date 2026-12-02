use std::{collections::BTreeMap, sync::OnceLock};

use jsonschema::Validator;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::invalid;
use crate::PolicyError;

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
pub enum ResourceKind {
    Selector,
}

impl ResourceKind {
    pub const MANAGED: [Self; 1] = [Self::Selector];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Selector => "Selector",
        }
    }

    pub fn from_name(kind: &str) -> Option<Self> {
        Self::MANAGED.into_iter().find(|value| value.as_str() == kind)
    }

    fn schema(self) -> &'static str {
        match self {
            Self::Selector => include_str!("schemas/selector.schema.json"),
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
