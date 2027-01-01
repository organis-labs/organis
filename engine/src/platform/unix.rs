use super::*;
use rustix::fs::{open, openat, statat, AtFlags, Dir, FileType as NativeType, Mode, OFlags};
use rustix::io::Errno;
use std::os::unix::fs::MetadataExt;

const FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);

pub(crate) fn root(input: &Path) -> io::Result<(PathBuf, File)> {
    let path = input.canonicalize()?;
    let handle = open(&path, FLAGS, Mode::empty())?.into();
    Ok((path, handle))
}

pub(crate) fn child(parent: &File, name: &str) -> io::Result<File> {
    Ok(openat(parent, name, FLAGS, Mode::empty())?.into())
}

pub(crate) fn stamp(dir: &File) -> io::Result<Stamp> {
    let m = dir.metadata()?;
    Ok(Stamp {
        identity: (m.dev(), m.ino()),
        modified: (m.mtime(), m.mtime_nsec()),
        changed: (m.ctime(), m.ctime_nsec()),
    })
}

pub(crate) fn entries(dir: &File) -> io::Result<impl Iterator<Item = io::Result<Entry>> + '_> {
    Ok(Dir::read_from(dir)?.filter_map(move |entry| {
        let entry = match entry {
            Ok(entry) => entry,
            Err(err) => return Some(Err(err.into())),
        };
        let name = entry.file_name();
        if matches!(name.to_bytes(), b"." | b"..") {
            return None;
        }
        let kind = match entry.file_type() {
            NativeType::Unknown => match statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) {
                Ok(stat) => NativeType::from_raw_mode(stat.st_mode),
                Err(err) => return Some(Err(err.into())),
            },
            kind => kind,
        };
        Some(Ok(Entry {
            name: name.to_str().ok().map(str::to_owned),
            kind: match kind {
                NativeType::Directory => FileType::Directory,
                NativeType::RegularFile => FileType::RegularFile,
                NativeType::Symlink => FileType::Symlink,
                _ => FileType::Other,
            },
        }))
    }))
}

pub(crate) fn reason(error: &io::Error) -> &'static str {
    match error.raw_os_error().map(Errno::from_raw_os_error) {
        Some(Errno::LOOP | Errno::NOTDIR) => "changed",
        Some(Errno::ACCESS) => "EACCES",
        Some(Errno::PERM) => "EPERM",
        Some(Errno::NOENT) => "ENOENT",
        Some(Errno::MFILE) => "EMFILE",
        Some(Errno::NFILE) => "ENFILE",
        Some(Errno::ILSEQ) => "EILSEQ",
        Some(Errno::NAMETOOLONG) => "ENAMETOOLONG",
        Some(Errno::INTR) => "EINTR",
        _ => "EIO",
    }
}
