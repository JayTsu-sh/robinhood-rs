//! FID ↔ path conversions.
//!
//! Thin wrappers over `llapi_fid2path` and `llapi_path2fid`. Both functions
//! operate in terms of a Lustre device name (e.g. `"testfs-MDT0000"`) or an
//! existing filesystem path; internally they issue an ioctl to the MDT.

use std::ffi::CString;
use std::fs::OpenOptions;
use std::os::{
    fd::AsRawFd,
    unix::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
    },
};
use std::path::{Path, PathBuf};

use core::ffi::{c_char, c_int, c_longlong};

use crate::LustreApi;
use crate::error::{Result, check_rc};
use crate::fid::LuFid;
use crate::sys;

mod live_links;
pub use live_links::LiveLinks;

/// Maximum path length returned by `llapi_fid2path`. Matches Linux's PATH_MAX.
const RBH_PATH_MAX: usize = 4096;

impl LustreApi {
    /// Resolve a FID to a path.
    ///
    /// The `device` argument is what liblustreapi calls a "device name", but in
    /// practice on a Lustre client you pass a path on the target mount (e.g.
    /// `/lustre`) or the filesystem name (e.g. `testfs`). MDT kernel device
    /// names like `testfs-MDT0000` only work on the MDS host where the device
    /// actually exists.
    ///
    /// The returned path is relative to the filesystem root. The root FID
    /// itself resolves to `/`.
    ///
    /// Hardlinks: `llapi_fid2path` iterates all names via the `linkno` parameter
    /// when called repeatedly; this wrapper returns only the first link
    /// (linkno = 0). `rbh-entry-store`'s `names` table tracks the full
    /// hardlink set from changelog updates.
    #[tracing::instrument(name = "lustre.fid_to_path", skip(self), fields(fid = %fid))]
    pub fn fid_to_path(&self, device: &str, fid: &LuFid) -> Result<PathBuf> {
        if Path::new(device).is_absolute() {
            // Keep the mount pinned only for this lookup so it can be unmounted.
            let directory = crate::mount::open_directory(Path::new(device))?;
            let path = live_links::fid_link_path(&directory, fid, 0)?;
            return Ok(if path.as_os_str().is_empty() {
                PathBuf::from("/")
            } else {
                path
            });
        }
        let c_dev = CString::new(device)?;
        let fidstr = fid.to_string();
        let c_fid = CString::new(fidstr)?;
        let mut buf: [c_char; RBH_PATH_MAX] = [0; RBH_PATH_MAX];
        let mut recno: c_longlong = 0;
        let mut linkno: c_int = 0;

        // SAFETY: all pointers are valid for the duration of the call; buf is
        // sized to RBH_PATH_MAX and llapi_fid2path writes a NUL-terminated
        // string (the Lustre contract).
        let rc = unsafe {
            sys::llapi_fid2path(
                c_dev.as_ptr(),
                c_fid.as_ptr(),
                buf.as_mut_ptr(),
                RBH_PATH_MAX as c_int,
                &mut recno,
                &mut linkno,
            )
        };
        check_rc(rc, "llapi_fid2path")?;

        // Find NUL terminator.
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        // SAFETY: `buf` is `[c_char; N]`, which is `[i8; N]`. Reinterpret as bytes.
        let bytes: &[u8] = unsafe { core::slice::from_raw_parts(buf.as_ptr() as *const u8, len) };
        Ok(PathBuf::from(std::ffi::OsStr::from_bytes(bytes).to_os_string()))
    }

    /// Read a FID's link count through the pinned open-by-FID directory.
    ///
    /// A missing directory is an error. Only an absent FID under the opened
    /// directory returns `None`.
    #[tracing::instrument(skip(self), fields(mount = %mount.display(), %fid))]
    pub fn link_count_by_fid(&self, mount: &Path, fid: LuFid) -> Result<Option<u32>> {
        let directory = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_PATH | libc::O_DIRECTORY)
            .open(mount.join(".lustre/fid"))?;
        let path = PathBuf::from(format!("/proc/self/fd/{}/{fid}", directory.as_raw_fd()));
        match std::fs::symlink_metadata(path) {
            Ok(metadata) => u32::try_from(metadata.nlink())
                .map(Some)
                .map_err(|_| crate::LustreApiError::RecordParse("Lustre link count exceeds u32")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    /// Read the FID of an open Lustre file or directory.
    pub fn file_to_fid(&self, file: &std::fs::File) -> Result<LuFid> {
        let mut fid = LuFid::ZERO.into_raw();
        // SAFETY: file is live and fid is a writable output of the required type.
        let rc = unsafe { sys::llapi_fd2fid(file.as_raw_fd(), &mut fid) };
        check_rc(rc, "llapi_fd2fid")?;
        Ok(LuFid::from_raw(fid))
    }

    /// Read the FID of an object pinned with `O_PATH`, including a symlink.
    pub fn path_descriptor_fid(&self, file: &std::fs::File) -> Result<LuFid> {
        match self.file_to_fid(file) {
            // Lustre 2.12 implements fd2fid with an ioctl that rejects O_PATH.
            Err(crate::LustreApiError::Ffi { errno: libc::EBADF, .. }) => file_handle_fid(file),
            result => result,
        }
    }

    /// Resolve an existing path to its FID.
    ///
    /// The path must exist on a Lustre mount; otherwise `llapi_path2fid`
    /// returns `-ENOTTY` (not a Lustre file).
    #[tracing::instrument(name = "lustre.path_to_fid", skip(self), fields(path = %path.display()))]
    pub fn path_to_fid(&self, path: &Path) -> Result<LuFid> {
        let c_path = CString::new(path.as_os_str().as_bytes())?;
        let mut raw = sys::lu_fid {
            f_seq: 0,
            f_oid: 0,
            f_ver: 0,
        };
        // SAFETY: `raw` is a local out-parameter; `c_path.as_ptr()` lives for
        // the call duration.
        let rc = unsafe { sys::llapi_path2fid(c_path.as_ptr(), &mut raw) };
        check_rc(rc, "llapi_path2fid")?;
        Ok(LuFid::from_raw(raw))
    }
}

fn file_handle_fid(file: &std::fs::File) -> Result<LuFid> {
    // The Linux file_handle header is followed by 128 caller-supplied bytes.
    #[repr(C)]
    struct FileHandle {
        bytes: libc::c_uint,
        kind: libc::c_int,
        payload: [u8; 128],
    }
    const FILEID_LUSTRE: libc::c_int = 0x97;
    let mut handle = FileHandle {
        bytes: 128,
        kind: 0,
        payload: [0; 128],
    };
    let mut mount_id = 0;
    // SAFETY: the file is live and the output buffer includes the full payload
    // declared in its header. AT_EMPTY_PATH asks for the descriptor itself.
    let rc = unsafe {
        libc::name_to_handle_at(
            file.as_raw_fd(),
            c"".as_ptr(),
            std::ptr::from_mut(&mut handle).cast(),
            &mut mount_id,
            libc::AT_EMPTY_PATH,
        )
    };
    if rc < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    // The Lustre export handle starts with the native-endian child lu_fid.
    if handle.kind != FILEID_LUSTRE || handle.bytes < 16 {
        return Err(std::io::Error::from_raw_os_error(libc::ENOTTY).into());
    }
    // SAFETY: the first 16 payload bytes contain the initialized packed lu_fid.
    let fid = unsafe { handle.payload.as_ptr().cast::<sys::lu_fid>().read_unaligned() };
    Ok(LuFid::from_raw(fid))
}
