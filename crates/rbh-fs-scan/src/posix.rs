//! Backend-neutral POSIX namespace traversal.

use std::ffi::{OsStr, OsString};
use std::fs::{File, Metadata, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use async_channel::{Receiver, Sender};
use bytes::Bytes;
use lustre_api::{LustreApi, fid::LuFid, stripe::OstLayout};
use rbh_entry_store::model::EntryKind;
use tokio::sync::mpsc;

use crate::entry::lustre_row;
use crate::walker::{ScanConfig, ScanEvent, ScanProgress, glob_matches, load_rbh_ignore_file};

const STAT_PAGE_SIZE: usize = 32;

/// POSIX facts gathered without consulting any backend identity API.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PosixEntry {
    pub path: PathBuf,
    pub parent_path: Option<PathBuf>,
    pub name: Bytes,
    pub kind: EntryKind,
    pub device: u64,
    pub inode: u64,
    /// Native inode of the containing directory.  Keeping this beside the
    /// object's inode lets backend adapters build a namespace graph without
    /// deriving identity from path text.
    pub parent_inode: Option<u64>,
    pub size: u64,
    pub blocks: u64,
    pub uid: u32,
    pub gid: u32,
    pub mode: u32,
    pub nlink: u32,
    pub atime: i64,
    pub mtime: i64,
    pub ctime: i64,
    pub depth: u32,
}

#[derive(Debug)]
pub enum PosixWalkEvent {
    Entry(Box<PosixEntry>),
    Error { path: String, error: String },
}

pub struct PosixWalker;

impl PosixWalker {
    #[tracing::instrument(skip_all, fields(root = %config.root.display(), concurrency = config.concurrency))]
    pub fn run(config: ScanConfig) -> (mpsc::Receiver<PosixWalkEvent>, Arc<ScanProgress>) {
        let (events, receiver) = mpsc::channel(config.channel_size);
        let progress = walk(config, ScanOutput::Posix(events));
        (receiver, progress)
    }
}

pub(crate) enum ScanOutput {
    Posix(mpsc::Sender<PosixWalkEvent>),
    Lustre(mpsc::Sender<ScanEvent>),
}

impl ScanOutput {
    fn is_lustre(&self) -> bool {
        matches!(self, Self::Lustre(_))
    }

    fn is_closed(&self) -> bool {
        match self {
            Self::Posix(tx) => tx.is_closed(),
            Self::Lustre(tx) => tx.is_closed(),
        }
    }

    async fn closed(&self) {
        match self {
            Self::Posix(tx) => tx.closed().await,
            Self::Lustre(tx) => tx.closed().await,
        }
    }
}

pub(crate) fn walk(config: ScanConfig, output: ScanOutput) -> Arc<ScanProgress> {
    let progress = Arc::new(ScanProgress::new());
    let (work_tx, work_rx) = async_channel::unbounded::<DirectoryWork>();
    let pending = Arc::new(AtomicUsize::new(1));
    let _ = work_tx.try_send(DirectoryWork {
        path: config.root.clone(),
        depth: 0,
        discovered: None,
    });

    let mut ignore = config.ignore_globs.clone();
    ignore.extend(load_rbh_ignore_file(&config.root));
    let state = Arc::new(WalkState {
        max_depth: config.max_depth,
        work_tx,
        output,
        pending,
        progress: progress.clone(),
        since_mtime: config.since_mtime,
        ignore_globs: Arc::new(ignore),
    });

    for worker_id in 0..config.concurrency.max(1) {
        let work_rx = work_rx.clone();
        let state = state.clone();
        tokio::spawn(async move {
            worker(&state, &work_rx).await;
            tracing::debug!(worker_id, "scan worker finished");
        });
    }
    progress
}

struct WalkState {
    max_depth: Option<usize>,
    work_tx: Sender<DirectoryWork>,
    output: ScanOutput,
    pending: Arc<AtomicUsize>,
    progress: Arc<ScanProgress>,
    since_mtime: Option<i64>,
    ignore_globs: Arc<Vec<String>>,
}

async fn worker(state: &WalkState, work_rx: &Receiver<DirectoryWork>) {
    loop {
        let work = tokio::select! {
            biased;
            () = state.output.closed() => {
                state.work_tx.close();
                break;
            }
            work = work_rx.recv() => work,
        };
        let Ok(work) = work else { break };
        process_directory(state, work).await;
        if state.pending.fetch_sub(1, Ordering::AcqRel) == 1 {
            state.work_tx.close();
        }
    }
}

async fn process_directory(state: &WalkState, work: DirectoryWork) {
    state.progress.dirs_walked.fetch_add(1, Ordering::Relaxed);
    let depth = work.depth;
    let directory = work.path.clone();
    let parent = work.discovered.map(|discovered| discovered.parent);
    let lustre = state.output.is_lustre();
    let opened = tokio::task::spawn_blocking(move || work.open(lustre)).await;
    let pinned = match opened {
        Ok(Ok(pinned)) => Arc::new(pinned),
        Ok(Err(error)) => {
            emit_error(state, &directory, format!("open directory failed: {error}")).await;
            return;
        }
        Err(error) => {
            emit_error(state, &directory, format!("directory open task failed: {error}")).await;
            return;
        }
    };
    let name = directory
        .file_name()
        .map(|name| Bytes::copy_from_slice(name.as_encoded_bytes()))
        .unwrap_or_default();
    emit_entry(
        state,
        entry_from_metadata(directory.clone(), name, depth as u32, &pinned.metadata, parent),
        pinned.identity.fid,
        parent.and_then(|identity| identity.fid),
        OstLayout::default(),
    )
    .await;

    let mut entries = match tokio::fs::read_dir(&pinned.anchor).await {
        Ok(entries) => entries,
        Err(error) => {
            emit_error(state, &directory, format!("readdir failed: {error}")).await;
            return;
        }
    };
    let mut children = Vec::with_capacity(STAT_PAGE_SIZE);
    let read_error = loop {
        if state.output.is_closed() {
            if !children.is_empty() {
                tracing::debug!(discarded = children.len(), "scan receiver closed during directory read");
            }
            return;
        }
        let entry = match entries.next_entry().await {
            Ok(Some(entry)) => entry,
            Ok(None) => break None,
            Err(error) => break Some(error),
        };
        let name = entry.file_name();
        if !state.ignore_globs.is_empty() {
            let name = name.to_string_lossy();
            if state.ignore_globs.iter().any(|pattern| glob_matches(pattern, &name)) {
                continue;
            }
        }
        children.push(name);
        if children.len() == STAT_PAGE_SIZE {
            children = emit_children(state, &directory, &pinned, children, depth + 1).await;
        }
    };
    if !children.is_empty() {
        emit_children(state, &directory, &pinned, children, depth + 1).await;
    }
    if let Some(error) = read_error {
        emit_error(state, &directory, format!("readdir failed: {error}")).await;
    }
}

async fn emit_children(
    state: &WalkState, directory: &Path, pinned: &Arc<ScanDirectory>, names: Vec<OsString>, depth: usize,
) -> Vec<OsString> {
    let path = directory.to_path_buf();
    let count = names.len();
    let parent = pinned.identity;
    let since_mtime = state.since_mtime;
    let pinned = Arc::clone(pinned);
    let result = tokio::task::spawn_blocking(move || {
        let entries = pinned.stat_children(&path, &names, since_mtime);
        (names, entries)
    })
    .await;
    match result {
        Ok((mut names, Ok(entries))) => {
            let mut rows = names.drain(..).zip(entries);
            while let Some((name, observation)) = rows.next() {
                if state.output.is_closed() {
                    tracing::debug!(discarded = rows.len() + 1, "scan receiver closed during page delivery");
                    break;
                }
                let path = directory.join(&name);
                match observation {
                    Ok(child) if child.metadata.is_dir() => {
                        if state.max_depth.is_none_or(|maximum| depth <= maximum) {
                            let work = DirectoryWork {
                                path,
                                depth,
                                discovered: Some(DiscoveredDirectory {
                                    parent,
                                    child: child.identity,
                                }),
                            };
                            state.pending.fetch_add(1, Ordering::AcqRel);
                            if state.work_tx.send(work).await.is_err() {
                                state.pending.fetch_sub(1, Ordering::AcqRel);
                            }
                        }
                    }
                    Ok(child) if since_mtime.is_none_or(|cutoff| child.metadata.mtime() >= cutoff) => {
                        let name = Bytes::from(name.into_encoded_bytes());
                        emit_entry(
                            state,
                            entry_from_metadata(path, name, depth as u32, &child.metadata, Some(parent)),
                            child.identity.fid,
                            parent.fid,
                            child.layout,
                        )
                        .await;
                    }
                    Ok(_) => {}
                    Err(error) => emit_error(state, &path, error.to_string()).await,
                }
            }
            drop(rows);
            names
        }
        Ok((mut names, Err(error))) => {
            emit_error(state, directory, format!("discarded {count} observations: {error}")).await;
            names.clear();
            names
        }
        Err(error) => {
            emit_error(
                state,
                directory,
                format!("stat task failed for {count} children: {error}"),
            )
            .await;
            Vec::with_capacity(STAT_PAGE_SIZE)
        }
    }
}

async fn emit_entry(
    state: &WalkState, entry: PosixEntry, fid: Option<LuFid>, parent: Option<LuFid>, layout: OstLayout,
) {
    state.progress.entries_scanned.fetch_add(1, Ordering::Relaxed);
    let delivered = match &state.output {
        ScanOutput::Posix(tx) => tx.send(PosixWalkEvent::Entry(Box::new(entry))).await.is_ok(),
        ScanOutput::Lustre(tx) => {
            let row = lustre_row(&entry, fid.expect("Lustre scan observed a FID"), parent, layout);
            tx.send(ScanEvent::Entry(Box::new(row))).await.is_ok()
        }
    };
    if !delivered {
        state.progress.entries_scanned.fetch_sub(1, Ordering::Relaxed);
        tracing::debug!(discarded = 1, "scan receiver closed during entry delivery");
    }
}

async fn emit_error(state: &WalkState, path: &Path, error: String) {
    state.progress.errors.fetch_add(1, Ordering::Relaxed);
    let path = path.display().to_string();
    match &state.output {
        ScanOutput::Posix(tx) => {
            let _ = tx.send(PosixWalkEvent::Error { path, error }).await;
        }
        ScanOutput::Lustre(tx) => {
            let _ = tx.send(ScanEvent::Error { path, error }).await;
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct FileIdentity {
    device: u64,
    inode: u64,
    fid: Option<LuFid>,
}

impl From<&Metadata> for FileIdentity {
    fn from(metadata: &Metadata) -> Self {
        Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            fid: None,
        }
    }
}

#[derive(Clone, Copy)]
struct DiscoveredDirectory {
    parent: FileIdentity,
    child: FileIdentity,
}

struct DirectoryWork {
    path: PathBuf,
    depth: usize,
    discovered: Option<DiscoveredDirectory>,
}

impl DirectoryWork {
    fn open(&self, lustre: bool) -> io::Result<ScanDirectory> {
        let Some(discovered) = self.discovered else {
            return ScanDirectory::open(&self.path, lustre, true);
        };
        let parent_path = self.path.parent().expect("discovered directory has a parent");
        let name = self.path.file_name().expect("discovered directory has a name");
        let parent = ScanDirectory::open(parent_path, lustre, self.depth == 1)?;
        if parent.identity != discovered.parent {
            return Err(io::Error::from_raw_os_error(libc::ESTALE));
        }
        let child = ScanDirectory::open(&parent.anchor.join(name), lustre, false)?;
        if child.identity != discovered.child {
            return Err(io::Error::from_raw_os_error(libc::ESTALE));
        }
        parent.check_child(parent_path, name, &child)?;
        Ok(child)
    }
}

struct ScanDirectory {
    _file: File,
    anchor: PathBuf,
    metadata: Metadata,
    identity: FileIdentity,
    is_root: bool,
}

impl ScanDirectory {
    fn open(path: &Path, lustre: bool, is_root: bool) -> io::Result<Self> {
        // A caller can explicitly select a directory through a symlink.
        // Discovered directories never follow a replacement symlink.
        let flags = libc::O_DIRECTORY | if is_root { 0 } else { libc::O_NOFOLLOW };
        let file = open_path(path, flags)?;
        let metadata = file.metadata()?;
        let identity = if lustre {
            lustre_identity(&file, &metadata)?
        } else {
            FileIdentity::from(&metadata)
        };
        let anchor = descriptor_path(&file);
        Ok(Self {
            _file: file,
            anchor,
            metadata,
            identity,
            is_root,
        })
    }

    fn stat_children(
        &self, path: &Path, names: &[OsString], since_mtime: Option<i64>,
    ) -> io::Result<Vec<io::Result<ChildObservation>>> {
        let lustre = self.identity.fid.is_some();
        let entries = names
            .iter()
            .map(|name| ChildObservation::read(&self.anchor.join(name), lustre, since_mtime))
            .collect();
        self.check_path(path)?;
        Ok(entries)
    }

    fn check_path(&self, path: &Path) -> io::Result<()> {
        let current = if self.identity.fid.is_some() {
            Self::open(path, true, self.is_root)?.identity
        } else if self.is_root {
            FileIdentity::from(&std::fs::metadata(path)?)
        } else {
            FileIdentity::from(&std::fs::symlink_metadata(path)?)
        };
        if current != self.identity {
            return Err(io::Error::from_raw_os_error(libc::ESTALE));
        }
        Ok(())
    }

    fn check_child(&self, parent_path: &Path, name: &OsStr, child: &Self) -> io::Result<()> {
        self.check_path(parent_path)?;
        child.check_path(&self.anchor.join(name))
    }
}

struct ChildObservation {
    metadata: Metadata,
    identity: FileIdentity,
    layout: OstLayout,
}

impl ChildObservation {
    fn read(path: &Path, lustre: bool, since_mtime: Option<i64>) -> io::Result<Self> {
        if !lustre {
            let metadata = std::fs::symlink_metadata(path)?;
            return Ok(Self {
                identity: FileIdentity::from(&metadata),
                metadata,
                layout: OstLayout::default(),
            });
        }
        let file = open_path(path, libc::O_NOFOLLOW)?;
        let metadata = file.metadata()?;
        if !metadata.is_dir() && since_mtime.is_some_and(|cutoff| metadata.mtime() < cutoff) {
            return Ok(Self {
                identity: FileIdentity::from(&metadata),
                metadata,
                layout: OstLayout::default(),
            });
        }
        let identity = lustre_identity(&file, &metadata)?;
        let layout = if metadata.is_file() {
            LustreApi.get_ost_layout(&descriptor_path(&file)).unwrap_or_default()
        } else {
            OstLayout::default()
        };
        Ok(Self {
            metadata,
            identity,
            layout,
        })
    }
}

fn open_path(path: &Path, extra_flags: i32) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH | extra_flags)
        .open(path)
}

fn descriptor_path(file: &File) -> PathBuf {
    PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()))
}

fn lustre_identity(file: &File, metadata: &Metadata) -> io::Result<FileIdentity> {
    let fid = LustreApi.path_descriptor_fid(file).map_err(io::Error::other)?;
    Ok(FileIdentity {
        fid: Some(fid),
        ..FileIdentity::from(metadata)
    })
}

fn entry_from_metadata(
    path: PathBuf, name: Bytes, depth: u32, metadata: &Metadata, parent: Option<FileIdentity>,
) -> PosixEntry {
    let file_type = metadata.file_type();
    let kind = if file_type.is_file() {
        EntryKind::File
    } else if file_type.is_dir() {
        EntryKind::Directory
    } else if file_type.is_symlink() {
        EntryKind::Symlink
    } else if file_type.is_char_device() {
        EntryKind::CharDevice
    } else if file_type.is_block_device() {
        EntryKind::BlockDevice
    } else if file_type.is_fifo() {
        EntryKind::Fifo
    } else {
        EntryKind::Socket
    };
    PosixEntry {
        parent_path: (depth > 0).then(|| path.parent().map(Path::to_path_buf)).flatten(),
        name,
        path,
        kind,
        device: metadata.dev(),
        inode: metadata.ino(),
        parent_inode: parent.map(|parent| parent.inode),
        size: metadata.size(),
        blocks: metadata.blocks(),
        uid: metadata.uid(),
        gid: metadata.gid(),
        mode: metadata.mode(),
        nlink: metadata.nlink() as u32,
        atime: metadata.atime(),
        mtime: metadata.mtime(),
        ctime: metadata.ctime(),
        depth,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use std::os::unix::ffi::OsStrExt;
    use std::time::{Duration, UNIX_EPOCH};

    #[test]
    fn pinned_page_rejects_replaced_directory_and_reads_original_inode() {
        let root = tempfile::tempdir().unwrap();
        let published_path = root.path().join("published");
        let moved_path = root.path().join("moved");
        std::fs::create_dir(&published_path).unwrap();
        std::fs::write(published_path.join("child"), b"original").unwrap();
        let original = std::fs::metadata(published_path.join("child")).unwrap();
        let pinned = ScanDirectory::open(&published_path, false, false).unwrap();

        std::fs::rename(&published_path, &moved_path).unwrap();
        std::fs::create_dir(&published_path).unwrap();
        std::fs::write(published_path.join("child"), b"replacement").unwrap();

        let names = [OsString::from("child")];
        let error = pinned.stat_children(&published_path, &names, None).err().unwrap();
        assert_eq!(error.raw_os_error(), Some(libc::ESTALE));
        let page = pinned.stat_children(&moved_path, &names, None).unwrap();
        assert_eq!(page[0].as_ref().unwrap().metadata.ino(), original.ino());
    }

    #[test]
    fn queued_directory_cannot_follow_a_replacement_parent_or_symlink() {
        let root = tempfile::tempdir().unwrap();
        let parent = root.path().join("parent");
        let path = parent.join("child");
        std::fs::create_dir_all(&path).unwrap();
        let work = DirectoryWork {
            path: path.clone(),
            depth: 2,
            discovered: Some(DiscoveredDirectory {
                parent: FileIdentity::from(&std::fs::metadata(&parent).unwrap()),
                child: FileIdentity::from(&std::fs::metadata(&path).unwrap()),
            }),
        };
        assert!(work.open(false).is_ok());

        let moved = root.path().join("moved");
        std::fs::rename(&parent, &moved).unwrap();
        std::fs::create_dir_all(&path).unwrap();
        assert_eq!(work.open(false).err().unwrap().raw_os_error(), Some(libc::ESTALE));
        std::fs::remove_dir(&path).unwrap();
        std::fs::remove_dir(&parent).unwrap();
        std::os::unix::fs::symlink(moved, parent).unwrap();
        assert!(work.open(false).is_err());
    }

    #[test]
    fn queued_edge_is_stale_when_child_moves_to_replacement_parent() {
        let root = tempfile::tempdir().unwrap();
        let parent_path = root.path().join("parent");
        let child_path = parent_path.join("child");
        std::fs::create_dir_all(&child_path).unwrap();
        let parent = ScanDirectory::open(&parent_path, false, false).unwrap();
        let child = ScanDirectory::open(&parent.anchor.join("child"), false, false).unwrap();

        let moved = root.path().join("moved");
        std::fs::rename(&parent_path, &moved).unwrap();
        std::fs::create_dir(&parent_path).unwrap();
        std::fs::rename(moved.join("child"), &child_path).unwrap();

        assert!(child.check_path(&child_path).is_ok());
        let error = parent
            .check_child(&parent_path, OsStr::new("child"), &child)
            .unwrap_err();
        assert_eq!(error.raw_os_error(), Some(libc::ESTALE));
    }

    #[tokio::test]
    async fn walks_a_directory_selected_through_a_root_symlink() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("target");
        std::fs::create_dir_all(directory.join("nested")).unwrap();
        std::fs::write(directory.join("nested/file"), b"contents").unwrap();
        let alias = root.path().join("alias");
        std::os::unix::fs::symlink(&directory, &alias).unwrap();
        let (mut events, _) = PosixWalker::run(ScanConfig {
            root: alias.clone(),
            ..ScanConfig::default()
        });
        let mut entries = BTreeSet::new();
        while let Some(event) = events.recv().await {
            let PosixWalkEvent::Entry(entry) = event else {
                panic!("unexpected scan event {event:?}");
            };
            entries.insert(entry.path);
        }
        assert_eq!(
            entries,
            BTreeSet::from([alias.clone(), alias.join("nested"), alias.join("nested/file")])
        );
    }

    #[tokio::test]
    async fn wide_directory_preserves_byte_names_and_parent_identity_with_backpressure() {
        let root = tempfile::tempdir().unwrap();
        let parent = root.path().join("wide");
        std::fs::create_dir(&parent).unwrap();
        let parent_inode = std::fs::symlink_metadata(&parent).unwrap().ino();
        let expected: BTreeSet<_> = (0..256)
            .map(|number| {
                let mut name = format!("file-{number}-").into_bytes();
                name.push(0xff);
                std::fs::write(parent.join(OsStr::from_bytes(&name)), b"data").unwrap();
                Bytes::from(name)
            })
            .collect();
        std::fs::File::create(parent.join("old"))
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(1))
            .unwrap();
        let (mut events, progress) = PosixWalker::run(ScanConfig {
            root: root.path().to_path_buf(),
            concurrency: 2,
            channel_size: 1,
            since_mtime: Some(2),
            ..ScanConfig::default()
        });
        let mut files = BTreeSet::new();
        while let Some(event) = events.recv().await {
            let PosixWalkEvent::Entry(entry) = event else {
                panic!("unexpected scan event {event:?}");
            };
            if entry.kind == EntryKind::File {
                assert_eq!(entry.parent_path.as_deref(), Some(parent.as_path()));
                assert_eq!(entry.parent_inode, Some(parent_inode));
                assert!(files.insert(entry.name));
            }
        }
        assert_eq!(files, expected);
        assert_eq!(progress.snapshot(), (258, 0, 2));
    }

    #[tokio::test]
    async fn walks_posix_without_lustre_and_preserves_hardlink_identity() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("first"), b"data").unwrap();
        std::fs::hard_link(root.path().join("first"), root.path().join("second")).unwrap();
        let (mut events, _) = PosixWalker::run(ScanConfig {
            root: root.path().to_path_buf(),
            concurrency: 2,
            ..ScanConfig::default()
        });
        let mut files = Vec::new();
        while let Some(event) = events.recv().await {
            if let PosixWalkEvent::Entry(entry) = event
                && entry.kind == EntryKind::File
            {
                files.push(*entry);
            }
        }
        assert!(files.iter().all(|entry| entry.parent_inode.is_some()));
        assert_eq!(files.len(), 2);
        assert_eq!((files[0].device, files[0].inode), (files[1].device, files[1].inode));
    }

    #[tokio::test]
    async fn ignored_directory_is_pruned_and_rescan_is_stable() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("ignored")).unwrap();
        std::fs::write(root.path().join("ignored/hidden"), b"data").unwrap();
        std::fs::write(root.path().join("visible"), b"data").unwrap();
        let scan = || {
            PosixWalker::run(ScanConfig {
                root: root.path().to_path_buf(),
                concurrency: 1,
                ignore_globs: vec!["ignored".into()],
                ..ScanConfig::default()
            })
            .0
        };
        let mut snapshots = Vec::new();
        for _ in 0..2 {
            let mut events = scan();
            let mut names = Vec::new();
            while let Some(event) = events.recv().await {
                if let PosixWalkEvent::Entry(entry) = event {
                    names.push(entry.name.clone());
                }
            }
            names.sort();
            snapshots.push(names);
        }
        assert_eq!(snapshots[0], snapshots[1]);
        assert!(snapshots[0].contains(&Bytes::from_static(b"visible")));
        assert!(!snapshots[0].contains(&Bytes::from_static(b"hidden")));
    }
}
