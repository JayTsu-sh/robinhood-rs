//! MDT discovery and changelog user management.
//!
//! MDT enumeration uses `liblustreapi` directly (`llapi_get_obd_count` +
//! `llapi_obd_statfs`), preferring FFI over subprocess when a library
//! function exists.
//!
//! Changelog user registration / listing / deregistration go through `lctl`
//! subprocesses because no `llapi_changelog_register` function exists in
//! liblustreapi. **These three methods only work when invoked on the MDS host**
//! where the MDT kernel device lives. On a Lustre client host, `lctl --device
//! testfs-MDT0000 changelog_register` returns "No device found". This matches
//! robinhood-C's operational model: the operator pre-registers a changelog
//! user on the MDS once, then the daemon (running anywhere) consumes records
//! using the resulting `cl<N>` id passed through config.

use std::ffi::{CStr, CString};
use std::mem::MaybeUninit;
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::process::Command;
use std::time::Instant;

use core::ffi::{c_char, c_int};

use tracing::debug;

use crate::LustreApi;
use crate::error::{LustreApiError, Result, check_rc};
use crate::sys;

/// Metadata about one registered changelog user (e.g. `cl1`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChangelogUser {
    /// Short user id, e.g. `"cl1"`.
    pub id: String,
    /// Current record index this user has consumed up to.
    pub current_index: i64,
}

/// A single OST's capacity snapshot from `llapi_obd_statfs`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OstUsage {
    /// Zero-based OST index (matches lov index, e.g. `0001` for OST0001).
    pub index: u32,
    /// Short OST name (UUID minus `_UUID` suffix), e.g. `testfs-OST0001`.
    pub name: String,
    /// Filesystem total size in bytes.
    pub total_bytes: u64,
    /// Currently in-use bytes (`total - free`).
    pub used_bytes: u64,
    /// Free bytes (root reserves excluded on ext, but not on ZFS).
    pub free_bytes: u64,
    /// Bytes available to unprivileged users.
    pub avail_bytes: u64,
}

/// Block space measured on a mounted filesystem or one of its OSTs.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SpaceUsage {
    pub total_bytes: u64,
    pub used_bytes: u64,
    pub available_bytes: u64,
}

impl SpaceUsage {
    pub fn used_ratio(&self) -> f64 {
        if self.total_bytes == 0 {
            0.0
        } else {
            self.used_bytes as f64 / self.total_bytes as f64
        }
    }

    pub(crate) fn from_blocks(block_size: u64, blocks: u64, free: u64, available: u64) -> Result<Self> {
        if block_size == 0 || free > blocks || available > free {
            return Err(LustreApiError::RecordParse("invalid capacity block counters"));
        }
        let bytes = |count: u64| {
            count
                .checked_mul(block_size)
                .ok_or(LustreApiError::IntegerOverflow("capacity bytes"))
        };
        Ok(Self {
            total_bytes: bytes(blocks)?,
            used_bytes: bytes(blocks - free)?,
            available_bytes: bytes(available)?,
        })
    }
}

impl From<&OstUsage> for SpaceUsage {
    fn from(ost: &OstUsage) -> Self {
        Self {
            total_bytes: ost.total_bytes,
            used_bytes: ost.used_bytes,
            available_bytes: ost.avail_bytes,
        }
    }
}

impl OstUsage {
    /// Used ratio in 0.0..1.0; `0` when `total_bytes == 0`.
    pub fn used_ratio(&self) -> f64 {
        SpaceUsage::from(self).used_ratio()
    }
}

pub(crate) fn read_ost_usage(fd: c_int, flags: u32, index: u32) -> Result<Option<OstUsage>> {
    let mut stat_buf: MaybeUninit<sys::obd_statfs> = MaybeUninit::uninit();
    let mut uuid = sys::obd_uuid {
        uuid: [0; sys::UUID_MAX],
    };
    // SAFETY: fd is open and both writable out-params stay live for the call.
    let rc = unsafe { sys::llapi_obd_fstatfs(fd, flags, index, stat_buf.as_mut_ptr(), &mut uuid) };
    // A sparse slot returns EAGAIN before the kernel writes the UUID.
    // A configured target may also return EAGAIN after writing its UUID.
    if (rc == -libc::ENODEV || rc == -libc::EAGAIN) && uuid.uuid[0] == 0 {
        return Ok(None);
    }
    check_rc(rc, "llapi_obd_fstatfs(OST)")?;

    // SAFETY: a successful statfs ioctl fills the counters.
    let stat = unsafe { stat_buf.assume_init() };
    let uuid_bytes = uuid.uuid.map(|byte| byte as u8);
    let full = CStr::from_bytes_until_nul(&uuid_bytes)
        .map_err(|_| LustreApiError::RecordParse("invalid OST UUID"))?
        .to_string_lossy();
    let usage = SpaceUsage::from_blocks(stat.os_bsize.into(), stat.os_blocks, stat.os_bfree, stat.os_bavail)?;
    Ok(Some(OstUsage {
        index,
        name: full.strip_suffix("_UUID").unwrap_or(&full).to_owned(),
        total_bytes: usage.total_bytes,
        used_bytes: usage.used_bytes,
        free_bytes: usage.total_bytes - usage.used_bytes,
        avail_bytes: usage.available_bytes,
    }))
}

/// Inode counters for a single metadata target.
#[derive(Debug)]
pub struct InodeUsage {
    pub total_inodes: u64,
    pub available_inodes: u64,
}

/// A discovered MDT may be present even when its counters are unavailable.
#[derive(Debug)]
pub struct MdtUsage {
    pub name: String,
    pub inodes: Result<InodeUsage>,
}

pub(crate) fn visit_mdt_usage(
    fd: c_int, filesystem: Option<&str>, deadline: Instant, mut report: impl FnMut(MdtUsage),
) -> Result<()> {
    if Instant::now() >= deadline {
        return Ok(());
    }
    let mut path = CString::new(format!("/proc/self/fd/{fd}"))?.into_bytes_with_nul();
    let mut count = 0;
    // SAFETY: the descriptor is held by the caller and both outliving buffers are local.
    let rc = unsafe { sys::llapi_get_obd_count(path.as_mut_ptr().cast(), &mut count, 1) };
    check_rc(rc, "llapi_get_obd_count(MDT)")?;
    let count = u32::try_from(count).map_err(|_| LustreApiError::IntegerOverflow("MDT slot count"))?;
    let mut first_error = None;
    for index in 0..count {
        if Instant::now() >= deadline {
            break;
        }
        match read_mdt_usage(fd, index, filesystem) {
            Ok(Some(target)) => report(target),
            Ok(None) => {}
            Err(error) => {
                first_error.get_or_insert(error);
            }
        }
    }
    first_error.map_or(Ok(()), Err)
}

fn read_mdt_usage(fd: c_int, index: u32, filesystem: Option<&str>) -> Result<Option<MdtUsage>> {
    let mut stat = MaybeUninit::<sys::obd_statfs>::uninit();
    let mut uuid = sys::obd_uuid {
        uuid: [0; sys::UUID_MAX],
    };
    // SAFETY: the pinned descriptor is live and the ioctl may write into both buffers.
    let rc = unsafe {
        sys::llapi_obd_fstatfs(
            fd,
            sys::LL_STATFS_LMV | sys::LL_STATFS_NODELAY,
            index,
            stat.as_mut_ptr(),
            &mut uuid,
        )
    };
    let result = check_rc(rc, "llapi_obd_fstatfs(MDT)");
    let uuid_bytes = uuid.uuid.map(|byte| byte as u8);
    let uuid = CStr::from_bytes_until_nul(&uuid_bytes)
        .ok()
        .filter(|name| !name.is_empty())
        .map(CStr::to_string_lossy);
    let name = match uuid {
        Some(full) => full.strip_suffix("_UUID").unwrap_or(&full).to_owned(),
        // LMV returns these before writing a UUID for an unpopulated slot.
        None if rc == -libc::ENODEV || rc == -libc::EAGAIN => return Ok(None),
        // An inactive MDT can return ENODATA before LMV writes its UUID.
        None if rc == -libc::ENODATA || result.is_ok() => match filesystem {
            Some(filesystem) => format!("{filesystem}-MDT{index:04X}"),
            None => format!("MDT{index:04X}"),
        },
        None => return result.map(|()| None),
    };
    let inodes = result.map(|()| {
        // SAFETY: the ioctl initializes the counters on success.
        let stat = unsafe { stat.assume_init() };
        InodeUsage {
            total_inodes: stat.os_files,
            available_inodes: stat.os_ffree,
        }
    });
    Ok(Some(MdtUsage { name, inodes }))
}

impl LustreApi {
    /// List active MDT short names (e.g. `["testfs-MDT0000"]`).
    ///
    /// Uses `llapi_get_obd_count` to get the MDT count and `llapi_obd_statfs`
    /// with `type = LL_STATFS_LMV` to read each MDT's UUID, one index at a
    /// time. The returned names have the `_UUID` suffix stripped, matching
    /// what `llapi_changelog_start` expects as the `mdtname` parameter.
    ///
    /// `mount` must be a path inside a Lustre mount (typically the root, e.g.
    /// `/lustre`). The liblustreapi call wants a mutable C string but
    /// documents that it does NOT modify the buffer.
    #[tracing::instrument(name = "lustre.active_mdt_names", skip(self), fields(mount = %mount.display()))]
    pub fn active_mdt_names(&self, mount: &Path) -> Result<Vec<String>> {
        let mut c_mount = CString::new(mount.as_os_str().as_bytes())?.into_bytes_with_nul();

        let mut count: c_int = 0;
        // SAFETY: c_mount is a local NUL-terminated buffer; count is a local
        // out-param. llapi_get_obd_count does not retain the pointer.
        let rc = unsafe {
            sys::llapi_get_obd_count(c_mount.as_mut_ptr() as *mut c_char, &mut count, 1 /* is_mdt */)
        };
        check_rc(rc, "llapi_get_obd_count")?;

        if count < 0 {
            return Err(LustreApiError::IntegerOverflow("llapi_get_obd_count returned negative"));
        }
        let count = count as u32;
        debug!(count, "MDTs reported by llapi_get_obd_count");

        let mut out = Vec::with_capacity(count as usize);
        for index in 0..count {
            let mut stat_buf: MaybeUninit<sys::obd_statfs> = MaybeUninit::uninit();
            let mut uuid_buf: MaybeUninit<sys::obd_uuid> = MaybeUninit::uninit();

            // SAFETY: both out-params live on the stack for the duration of the call.
            // llapi_obd_statfs writes into them on success.
            let rc = unsafe {
                sys::llapi_obd_statfs(
                    c_mount.as_mut_ptr() as *mut c_char,
                    sys::LL_STATFS_LMV,
                    index,
                    stat_buf.as_mut_ptr(),
                    uuid_buf.as_mut_ptr(),
                )
            };
            if rc < 0 {
                // Sparse index space: `llapi_get_obd_count` returns the max slot count
                // (e.g. 64), not the number of registered MDTs. Empty slots return
                // `-ENODEV` ("that slot is gone") or `-EAGAIN` ("that slot is a gap
                // between populated indices"). Robinhood-C handles both the same way
                // for OSTs (common/lustre_tools.c:~735): skip and keep iterating.
                if rc == -libc::ENODEV || rc == -libc::EAGAIN {
                    continue;
                }
                check_rc(rc, "llapi_obd_statfs")?;
            }

            // SAFETY: rc >= 0 means uuid_buf is initialized. The UUID is a
            // NUL-terminated ASCII string in a fixed-size c_char array.
            let uuid = unsafe { uuid_buf.assume_init() };
            let name_bytes: &[c_char] = &uuid.uuid;
            // SAFETY: `name_bytes` points at the start of a NUL-terminated
            // string inside the fixed `[c_char; 40]` array.
            let cstr = unsafe { CStr::from_ptr(name_bytes.as_ptr()) };
            let full = cstr.to_string_lossy();
            let trimmed = full.strip_suffix("_UUID").unwrap_or(&full);
            out.push(trimmed.to_owned());
        }

        debug!(count = out.len(), mdts = ?out, "active MDTs discovered");
        Ok(out)
    }

    /// Per-OST usage snapshot via `llapi_obd_statfs(LL_STATFS_LOV, index)`.
    /// Skips sparse index slots (ENODEV / EAGAIN) the same way MDT
    /// enumeration does.
    ///
    /// `total_bytes` / `used_bytes` are in bytes, derived from the
    /// `os_bsize`-scaled block counters so callers don't need to know
    /// about Lustre's block-size quirks.
    #[tracing::instrument(name = "lustre.ost_usage", skip(self), fields(mount = %mount.display()))]
    pub fn ost_usage(&self, mount: &Path) -> Result<Vec<OstUsage>> {
        let directory = crate::mount::open_directory(mount)?;
        let fd = directory.as_raw_fd();
        let mut c_mount = CString::new(format!("/proc/self/fd/{fd}"))?.into_bytes_with_nul();

        let mut count: c_int = 0;
        let rc = unsafe {
            sys::llapi_get_obd_count(
                c_mount.as_mut_ptr() as *mut c_char,
                &mut count,
                0, /* is_mdt=false → OSTs */
            )
        };
        check_rc(rc, "llapi_get_obd_count(OST)")?;
        if count < 0 {
            return Err(LustreApiError::IntegerOverflow("llapi_get_obd_count returned negative"));
        }
        let mut out = Vec::with_capacity(count as usize);
        for index in 0..count as u32 {
            match read_ost_usage(fd, sys::LL_STATFS_LOV, index) {
                Ok(Some(usage)) => out.push(usage),
                Ok(None)
                | Err(LustreApiError::Ffi {
                    errno: libc::ENODEV | libc::EAGAIN,
                    ..
                }) => {}
                Err(error) => return Err(error),
            }
        }
        Ok(out)
    }

    /// List all changelog users currently registered on `mdt_name`.
    ///
    /// Invokes `lctl get_param mdd.<mdt>.changelog_users`. **Only works on
    /// the MDS host** where the `mdd` device exists.
    #[tracing::instrument(name = "lustre.changelog_users", skip(self))]
    pub fn changelog_users(&self, mdt_name: &str) -> Result<Vec<ChangelogUser>> {
        let param = format!("mdd.{mdt_name}.changelog_users");
        let output = Command::new("lctl").arg("get_param").arg(&param).output()?;
        if !output.status.success() {
            return Err(LustreApiError::Ffi {
                op: "lctl get_param changelog_users",
                errno: output.status.code().unwrap_or(-1),
                strerror: String::from_utf8_lossy(&output.stderr).trim().to_string(),
            });
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut users = Vec::new();
        let mut in_id_section = false;
        for raw in stdout.lines() {
            let line = raw.trim();
            if line.starts_with("ID") && line.contains("index") && line.contains("mask") {
                in_id_section = true;
                continue;
            }
            if !in_id_section || line.is_empty() {
                continue;
            }
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() < 2 {
                continue;
            }
            // `cl1-0` → `cl1` (the `-0` suffix is the MDT device index).
            let id = match parts[0].split_once('-') {
                Some((id, _)) => id.to_string(),
                None => parts[0].to_string(),
            };
            // Index may be suffixed with `(idle)`; strip non-digits.
            let idx_str: String = parts[1].chars().take_while(|c| c.is_ascii_digit()).collect();
            // H-8 fix: skip entries that fail to parse instead of using sentinel -1.
            let Ok(current_index) = idx_str.parse::<i64>() else {
                continue;
            };
            users.push(ChangelogUser { id, current_index });
        }
        debug!(mdt = %mdt_name, count = users.len(), "changelog users listed");
        Ok(users)
    }

    /// Register a fresh changelog user on `mdt_name`. Returns the assigned id
    /// (e.g. `"cl1"`).
    ///
    /// **Only works on the MDS host** (the MDT kernel device must exist
    /// locally for `lctl --device` to address it). On a Lustre client, the
    /// operator should pre-register a user on the MDS and pass the resulting
    /// `cl<N>` id to the daemon via config. This matches robinhood-C's
    /// operational model (see chglog_reader_config.c:106).
    ///
    /// Invokes `lctl --device <mdt> changelog_register` and parses the user id
    /// from stdout: `"<fsname>-<mdt>: Registered changelog userid 'cl1'"`.
    #[tracing::instrument(name = "lustre.register_changelog_user", skip(self))]
    pub fn register_changelog_user(&self, mdt_name: &str) -> Result<String> {
        let output = Command::new("lctl")
            .arg("--device")
            .arg(mdt_name)
            .arg("changelog_register")
            .output()?;
        if !output.status.success() {
            return Err(LustreApiError::Ffi {
                op: "lctl changelog_register",
                errno: output.status.code().unwrap_or(-1),
                strerror: String::from_utf8_lossy(&output.stderr).trim().to_string(),
            });
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            if let Some(open) = line.find('\'')
                && let Some(close) = line[open + 1..].find('\'')
            {
                let id = &line[open + 1..open + 1 + close];
                debug!(mdt = %mdt_name, user = %id, "registered changelog user");
                return Ok(id.to_string());
            }
        }
        Err(LustreApiError::Ffi {
            op: "lctl changelog_register (parse)",
            errno: -1,
            strerror: format!("failed to parse user id from output: {}", stdout.trim()),
        })
    }

    /// Deregister a changelog user via `lctl --device <mdt> changelog_deregister
    /// <user_id>`. **Only works on the MDS host.**
    #[tracing::instrument(name = "lustre.deregister_changelog_user", skip(self))]
    pub fn deregister_changelog_user(&self, mdt_name: &str, user_id: &str) -> Result<()> {
        let output = Command::new("lctl")
            .arg("--device")
            .arg(mdt_name)
            .arg("changelog_deregister")
            .arg(user_id)
            .output()?;
        if !output.status.success() {
            return Err(LustreApiError::Ffi {
                op: "lctl changelog_deregister",
                errno: output.status.code().unwrap_or(-1),
                strerror: String::from_utf8_lossy(&output.stderr).trim().to_string(),
            });
        }
        debug!(mdt = %mdt_name, user = %user_id, "deregistered changelog user");
        Ok(())
    }
}
