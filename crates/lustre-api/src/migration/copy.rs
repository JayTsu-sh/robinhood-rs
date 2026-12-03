//! Copy data extents to a fresh volatile file while preserving holes.

use std::{
    fs::File,
    io,
    os::{
        fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd},
        unix::fs::FileExt,
    },
    time::Instant,
};

use super::{MigrationError, check_deadline};

const COPY_CHUNK_BYTES: usize = 1024 * 1024;

pub(super) fn copy_sparse(
    src: &File, dst: &File, size: u64, deadline: Instant, max_bytes: Option<u64>,
) -> Result<(), MigrationError> {
    let mut copier = None;
    let bytes_per_second = max_bytes.map(|limit| limit as f64);
    let started_at = Instant::now();
    let mut copied = 0u64;
    let mut pace = |bytes: usize| {
        copied += bytes as u64;
        if let Some(rate) = bytes_per_second {
            let paced = std::time::Duration::from_secs_f64(copied as f64 / rate);
            if paced >= deadline.saturating_duration_since(started_at) {
                return Err(MigrationError::Deferred("migration_deadline_elapsed"));
            }
            std::thread::sleep(paced.saturating_sub(started_at.elapsed()));
        }
        check_deadline(deadline)
    };
    let mut cursor = 0;
    while cursor < size {
        check_deadline(deadline)?;
        let Some(mut data) = seek(src, cursor, libc::SEEK_DATA)? else {
            break;
        };
        let hole = seek(src, data, libc::SEEK_HOLE)?.unwrap_or(size).min(size);
        if data < cursor || hole <= data {
            return Err(MigrationError::Deferred("invalid_sparse_extent"));
        }
        while data < hole {
            check_deadline(deadline)?;
            let len = (hole - data).min(COPY_CHUNK_BYTES as u64) as usize;
            pace(len)?;
            copier
                .get_or_insert_with(Copier::new)
                .copy(src, dst, data, len, deadline, &mut pace)?;
            data += len as u64;
        }
        cursor = hole;
    }
    // The fresh volatile file reaches the desired length when the last write
    // reaches EOF. Files with a trailing hole still need an explicit length.
    if cursor < size || size == 0 {
        dst.set_len(size)?;
    }
    Ok(())
}

struct Copier {
    pipe: Option<CopyPipe>,
    buffer: Vec<u8>,
}

impl Copier {
    fn new() -> Self {
        let pipe = CopyPipe::new().inspect_err(|error| {
            tracing::debug!(%error, "could not open migration copy pipe");
        });
        Self {
            pipe: pipe.ok(),
            buffer: Vec::new(),
        }
    }

    fn copy(
        &mut self, src: &File, dst: &File, offset: u64, len: usize, deadline: Instant,
        pace: &mut impl FnMut(usize) -> Result<(), MigrationError>,
    ) -> Result<(), MigrationError> {
        let copied = if let Some(pipe) = &self.pipe {
            let (copied, unread) = pipe.copy(src, dst, offset, len, deadline)?;
            if copied == len {
                return Ok(());
            }
            // Discard any undrained pages before reading the remaining bytes.
            self.pipe = None;
            if unread > 0 {
                pace(unread)?;
            }
            copied
        } else {
            0
        };

        check_deadline(deadline)?;
        self.buffer.resize(COPY_CHUNK_BYTES, 0);
        let offset = offset + copied as u64;
        let remaining = &mut self.buffer[..len - copied];
        src.read_exact_at(remaining, offset)?;
        check_deadline(deadline)?;
        dst.write_all_at(remaining, offset)?;
        Ok(())
    }
}

struct CopyPipe {
    reader: OwnedFd,
    writer: OwnedFd,
}

impl CopyPipe {
    fn new() -> io::Result<Self> {
        let mut fds = [-1; 2];
        // SAFETY: pipe2 writes two descriptors into fds.
        if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) } < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: pipe2 succeeded and returned two distinct owned descriptors.
        let reader = unsafe { OwnedFd::from_raw_fd(fds[0]) };
        let writer = unsafe { OwnedFd::from_raw_fd(fds[1]) };
        // SAFETY: writer is the live pipe descriptor. If resizing fails, splice
        // will use the default capacity and return shorter transfers.
        unsafe { libc::fcntl(writer.as_raw_fd(), libc::F_SETPIPE_SZ, COPY_CHUNK_BYTES as libc::c_int) };
        Ok(Self { reader, writer })
    }

    /// Returns bytes written and bytes left in the pipe. A short write count
    /// selects buffered copy at the destination offset.
    fn copy(
        &self, src: &File, dst: &File, offset: u64, len: usize, deadline: Instant,
    ) -> Result<(usize, usize), MigrationError> {
        let start = i64::try_from(offset).map_err(io::Error::other)?;
        let mut src_offset = start;
        let mut dst_offset = start;
        let mut remaining = len;
        while remaining > 0 {
            let Some(mut pending) = splice(
                src.as_fd(),
                Some(&mut src_offset),
                self.writer.as_fd(),
                None,
                remaining,
                deadline,
            )?
            else {
                break;
            };
            remaining -= pending;
            while pending > 0 {
                let Some(written) = splice(
                    self.reader.as_fd(),
                    None,
                    dst.as_fd(),
                    Some(&mut dst_offset),
                    pending,
                    deadline,
                )?
                else {
                    return Ok(((dst_offset - start) as usize, pending));
                };
                pending -= written;
            }
        }
        Ok(((dst_offset - start) as usize, 0))
    }
}

fn splice(
    src: BorrowedFd<'_>, src_offset: Option<&mut libc::loff_t>, dst: BorrowedFd<'_>,
    dst_offset: Option<&mut libc::loff_t>, len: usize, deadline: Instant,
) -> Result<Option<usize>, MigrationError> {
    let src_offset = src_offset.map_or(std::ptr::null_mut(), std::ptr::from_mut);
    let dst_offset = dst_offset.map_or(std::ptr::null_mut(), std::ptr::from_mut);
    loop {
        check_deadline(deadline)?;
        // SAFETY: both descriptors and any non-null offset pointers are live.
        let rc = unsafe { libc::splice(src.as_raw_fd(), src_offset, dst.as_raw_fd(), dst_offset, len, 0) };
        if rc > 0 {
            return Ok(Some(rc as usize));
        }
        if rc == 0 {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof).into());
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::EINTR) => {}
            Some(libc::ENOSYS | libc::EOPNOTSUPP | libc::EINVAL) => {
                tracing::debug!(%error, "using buffered pool migration copy");
                return Ok(None);
            }
            _ => return Err(error.into()),
        }
    }
}

fn seek(file: &File, offset: u64, whence: i32) -> io::Result<Option<u64>> {
    let offset = i64::try_from(offset).map_err(io::Error::other)?;
    // SAFETY: file is open. whence is a SEEK_DATA or SEEK_HOLE constant.
    let result = unsafe { libc::lseek(file.as_raw_fd(), offset, whence) };
    if result >= 0 {
        return Ok(Some(result as u64));
    }
    let error = io::Error::last_os_error();
    if error.raw_os_error() == Some(libc::ENXIO) {
        Ok(None)
    } else {
        Err(error)
    }
}
