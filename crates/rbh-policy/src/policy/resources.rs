use std::{collections::BTreeMap, sync::OnceLock};

use jsonschema::Validator;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{API_VERSION, ActionKind, invalid};
use crate::PolicyError;

pub fn contract_revision(action: ActionKind) -> u64 {
    match action {
        ActionKind::Archive | ActionKind::PoolMigrate => 2,
        _ => 1,
    }
}

pub fn original_archive_contract() -> Value {
    let mut contract = action_contract(ActionKind::Archive);
    contract["spec"]["completionGuarantees"][0]["evidence"] = "hsm_completion_and_authoritative_state".into();
    contract["spec"]["preconditions"]["beforeSubmit"]
        .as_array_mut()
        .expect("contract preconditions")
        .pop();
    contract
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
pub enum ResourceKind {
    Selector,
    ActionContract,
}

impl ResourceKind {
    pub const MANAGED: [Self; 1] = [Self::Selector];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Selector => "Selector",
            Self::ActionContract => "ActionContract",
        }
    }

    pub fn from_name(kind: &str) -> Option<Self> {
        Self::MANAGED.into_iter().find(|value| value.as_str() == kind)
    }

    fn schema(self) -> &'static str {
        match self {
            Self::Selector => include_str!("schemas/selector.schema.json"),
            Self::ActionContract => unreachable!("contracts are registered by the server"),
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
            .ok_or_else(|| invalid("ActionContract is read-only"))?;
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
    #[serde(rename = "serverDefinition", skip_serializing_if = "Option::is_none")]
    pub server_definition: Option<Value>,
}

// Published server revisions are append-only. A new contract goes in a new
// revision and leaves the existing builder available for historical reads.
pub fn action_contract(action: ActionKind) -> Value {
    let (completion, readiness, evidence) = match action {
        ActionKind::Archive => ("archive_completed", "file_archive_eligible", "authoritative_hsm_state"),
        ActionKind::Release => ("release_completed", "file_release_eligible", "authoritative_hsm_state"),
        ActionKind::Restore => ("restore_completed", "file_restore_eligible", "authoritative_hsm_state"),
        ActionKind::PoolMigrate => (
            "pool_migration_completed",
            "online_file_in_source_pool",
            "verified_lustre_layout",
        ),
    };
    let name = action.name();
    let effect = action.effect();
    json!({
        "apiVersion": API_VERSION, "kind": "ActionContract", "metadata": {"name": name},
        "spec": {
            "targetTypes": ["file"],
            "effect": {"category": effect, "reversibility": "recoverable"},
            "identity": {"objectKey": "filesystem_fid", "required": ["filesystemId", "fid", "sourceGeneration"]},
            "idempotency": {"strategy": "operation_generation", "reconciliationRequired": true},
            "metering": [
                {"key": "maxOperations", "required": true, "unit": "count", "basis": "logical_operation", "chargeAt": "admission"},
                {"key": "maxSubmitAttempts", "required": true, "unit": "count", "basis": "submit_attempt", "chargeAt": "before_submit"},
                {"key": "maxObjectLogicalBytes", "required": true, "unit": "bytes", "basis": "object_logical_size_at_admission", "chargeAt": "admission"}
            ],
            "compatibility": {"default": "reject"},
            "completionGuarantees": [{"name": completion, "evidence": evidence}],
            "preconditions": {"beforeSubmit": [
                {"name": "source_generation_matches", "requiredWhen": "always"},
                {"name": readiness, "requiredWhen": "always"}
            ]},
            "safety": {"objectChangePolicy": "defer", "authoritativeValidation": "required"}
        }
    })
}
