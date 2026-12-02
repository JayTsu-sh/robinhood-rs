//! Policy engine — two-tier classification + action architecture.
//!
//! **Layer 1 — Classifiers** (`/api/classifiers`):
//! Write tag key-value pairs into `entries.sm_status.xattr.*` based on file
//! attributes. Driven by periodic scheduler-rs runs and Lustre changelog events.
//!
//! **Layer 2 — Action Policies** (`/api/policies`):
//! REST-managed policies select candidates and dispatch native actions.

pub mod classifier;
pub mod model;
pub mod policy;
pub mod store;
pub mod task;
pub mod trigger_parser;

pub use classifier::{ClassifierDef, ClassifierRow, ClassifierRule, ClassifierStore, evaluate_classifier, parse_when};
pub use model::TriggerSpec;
pub use rbh_entry_store::FileSystemId;
pub use store::{PolicyStore, PolicyUpdate};
pub use task::{PolicyRuntime, PolicyTickTask, init_runtime};
pub use trigger_parser::parse_trigger;

/// Errors produced by the policy layer.
#[derive(Debug, thiserror::Error)]
pub enum PolicyError {
    #[error("policy not found: id={0}")]
    NotFound(u64),
    #[error("policy name already exists: {0}")]
    NameConflict(String),
    #[error("policy {id} has advanced from revision {expected} to {current}")]
    RevisionConflict { id: u64, expected: u64, current: u64 },
    #[error("policy has an active run or pending operations")]
    ActiveRun { id: u64 },
    #[error("the one-shot policy already has a run")]
    OneShotRun { id: u64 },
    #[error("resource not found: {0}")]
    ResourceNotFound(String),
    #[error("{0}")]
    ResourceInUse(String),
    #[error("{0}")]
    InvalidPolicy(String),
    #[error("{message}")]
    InvalidPolicyField { field: &'static str, message: String },
    #[error("database error: {0}")]
    Db(#[from] sqlx::Error),
    #[error("migration history index is missing")]
    MigrationHistoryIndexMissing,
    #[error("policy worker lock row is missing")]
    WorkerLockMissing,
    #[error("migration error: {0}")]
    Migration(String),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("store error: {0}")]
    Store(String),
    #[error("invalid trigger: {0}")]
    InvalidTrigger(String),
}
