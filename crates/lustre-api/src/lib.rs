//! Safe wrapper around `liblustreapi` for robinhood-rs.
//!
//! Exposes changelog, FID/path, stripe info, and HSM operations. The API is
//! synchronous because liblustreapi itself is blocking — async callers should use
//! `tokio::task::spawn_blocking` at the call site.
//!
//! # Versioning
//!
//! Targets Lustre **2.12 or later**. Runtime feature detection for LU-543, LU-1331,
//! and flex-format changelog records is NOT performed; those features are assumed
//! present.
//!
//! # Module layout
//!
//! * [`error`] — `LustreApiError`, `HsmOp`, and the `Result` alias.
//! * [`fid`] — `LuFid` with `Display` / `FromStr` / serde support.
//! * [`rec`] — [`RecView`] safe borrow over a raw changelog record.
//! * [`heat`] — read-heat mount identity and decay types.
//! * `changelog`, `mdt`, `path`, `stripe`, `hsm`, `migration`, `pools` —
//!   functional areas exposed as methods on [`LustreApi`].
//!
//! The public entry point is the zero-sized [`LustreApi`] struct; each functional
//! area exposes methods on it from a dedicated module.

// Some raw FFI declarations in `sys` are not yet consumed by the safe wrapper.
#![allow(dead_code)]

mod mount;
mod sys;

pub mod changelog;
pub mod error;
pub mod fid;
pub mod heat;
pub mod hsm;
pub mod mdt;
pub mod migration;
pub mod path;
pub mod pools;
pub mod rec;
pub mod stripe;

pub use changelog::{ChangelogHandle, RecvBuf};
pub use error::{HsmOp, LustreApiError, Result};
pub use fid::{FidParseError, LuFid};
pub use hsm::{HsmAction, HsmRequestBuilder, HsmRequestFlags, HsmState, HsmUserStateInfo};
pub use mdt::{ChangelogUser, OstUsage};
pub use rec::{ChangelogEventType, RecView};
pub use stripe::StripeInfo;

/// Zero-sized handle to `liblustreapi`.
///
/// Cheap to construct and clone. Methods are sync because the underlying FFI is
/// blocking; async callers wrap individual calls in `tokio::task::spawn_blocking`.
#[derive(Debug, Clone, Copy, Default)]
pub struct LustreApi;

impl LustreApi {
    /// Create a new handle. Equivalent to `LustreApi::default()`.
    pub const fn new() -> Self {
        Self
    }
}
