use std::{
    fs::File,
    io,
    path::{Path, PathBuf},
};

#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub(crate) use unix::*;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub(crate) use windows::*;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum FileType {
    Directory,
    RegularFile,
    Symlink,
    Other,
}

pub(crate) struct Entry {
    pub name: Option<String>,
    pub kind: FileType,
}

#[derive(PartialEq)]
pub(crate) struct Stamp {
    pub identity: (u64, u64),
    pub modified: (i64, i64),
    pub changed: (i64, i64),
}

pub(crate) fn valid_identity(dir: &File) -> io::Result<(u64, u64)> {
    let identity = stamp(dir)?.identity;
    if identity.1 == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Missing directory identity",
        ));
    }
    Ok(identity)
}
