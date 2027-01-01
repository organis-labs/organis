use super::*;
use std::{
    mem::{offset_of, size_of, MaybeUninit},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        io::{AsRawHandle, FromRawHandle},
    },
    path::{Component, Prefix},
    ptr::{null, null_mut},
};
use windows_sys::{
    Wdk::{
        Foundation::OBJECT_ATTRIBUTES,
        Storage::FileSystem::{
            NtCreateFile, FILE_OPEN, FILE_OPEN_REPARSE_POINT, FILE_SYNCHRONOUS_IO_NONALERT,
        },
    },
    Win32::{
        Foundation::{
            RtlNtStatusToDosError, ERROR_ACCESS_DENIED, ERROR_DIRECTORY,
            ERROR_FILENAME_EXCED_RANGE, ERROR_FILE_NOT_FOUND, ERROR_NO_MORE_FILES,
            ERROR_PATH_NOT_FOUND, ERROR_TOO_MANY_OPEN_FILES, HANDLE, UNICODE_STRING,
        },
        Storage::FileSystem::*,
        System::{Kernel::OBJ_DONT_REPARSE, IO::IO_STATUS_BLOCK},
    },
};

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        "Expected a plain directory on a local NTFS drive",
    )
}

fn info<T>(dir: &File, class: FILE_INFO_BY_HANDLE_CLASS) -> io::Result<T> {
    let mut value = MaybeUninit::<T>::zeroed();
    // Each call supplies the documented structure for its information class.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            dir.as_raw_handle(),
            class,
            value.as_mut_ptr().cast(),
            size_of::<T>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { value.assume_init() })
}

fn open(parent: Option<&File>, mut name: Vec<u16>, access: u32) -> io::Result<File> {
    let bytes = u16::try_from(name.len() * 2).map_err(|_| invalid())?;
    let mut unicode = UNICODE_STRING {
        Length: bytes,
        MaximumLength: bytes,
        Buffer: name.as_mut_ptr(),
    };
    let attrs = OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: parent.map_or(null_mut(), AsRawHandle::as_raw_handle),
        ObjectName: &mut unicode,
        Attributes: OBJ_DONT_REPARSE as u32,
        SecurityDescriptor: null_mut(),
        SecurityQualityOfService: null_mut(),
    };
    let mut handle: HANDLE = null_mut();
    // A synchronous open owns all arguments until return and transfers the
    // returned handle only on success. Never fall back to a pathname open.
    let status = unsafe {
        NtCreateFile(
            &mut handle,
            access | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            &attrs,
            MaybeUninit::<IO_STATUS_BLOCK>::zeroed().as_mut_ptr(),
            null(),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            FILE_OPEN,
            FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
            null(),
            0,
        )
    };
    if status < 0 {
        return Err(io::Error::from_raw_os_error(
            unsafe { RtlNtStatusToDosError(status) } as i32,
        ));
    }
    if handle.is_null() {
        return Err(invalid());
    }
    let dir = unsafe { File::from_raw_handle(handle) };
    check_directory(&dir)?;
    Ok(dir)
}

fn check_directory(dir: &File) -> io::Result<()> {
    let attrs: FILE_ATTRIBUTE_TAG_INFO = info(dir, FileAttributeTagInfo)?;
    if attrs.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || attrs.FileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0
    {
        return Err(io::Error::from_raw_os_error(ERROR_DIRECTORY as i32));
    }
    Ok(())
}

fn component(name: &std::ffi::OsStr) -> io::Result<Vec<u16>> {
    let value: Vec<_> = name.encode_wide().collect();
    if value.is_empty()
        || value == [46]
        || value == [46, 46]
        || value.iter().any(|n| matches!(*n, 0 | 47 | 58 | 92))
    {
        return Err(invalid());
    }
    Ok(value)
}

pub(crate) fn child(parent: &File, name: &str) -> io::Result<File> {
    check_directory(parent)?;
    open(
        Some(parent),
        component(name.as_ref())?,
        FILE_LIST_DIRECTORY | FILE_TRAVERSE,
    )
}

pub(crate) fn root(input: &Path) -> io::Result<(PathBuf, File)> {
    let mut components = input.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return Err(invalid());
    };
    let (Prefix::Disk(letter) | Prefix::VerbatimDisk(letter)) = prefix.kind() else {
        return Err(invalid());
    };
    if components.next() != Some(Component::RootDir) {
        return Err(invalid());
    }
    let drive = [u16::from(letter), u16::from(b':'), 0];
    let mut target = [0u16; 1024];
    // Resolve only the drive mapping. Reject SUBST, network and device aliases.
    if unsafe { QueryDosDeviceW(drive.as_ptr(), target.as_mut_ptr(), target.len() as u32) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let len = target.iter().position(|v| *v == 0).ok_or_else(invalid)?;
    let device = String::from_utf16(&target[..len]).map_err(|_| invalid())?;
    let volume = device
        .strip_prefix(r"\Device\HarddiskVolume")
        .ok_or_else(invalid)?;
    if volume.is_empty() || !volume.bytes().all(|c| c.is_ascii_digit()) {
        return Err(invalid());
    }
    let mut dir = open(
        None,
        format!("{device}\\").encode_utf16().collect(),
        FILE_TRAVERSE,
    )?;
    let mut fs = [0u16; 32];
    if unsafe {
        GetVolumeInformationByHandleW(
            dir.as_raw_handle(),
            null_mut(),
            0,
            null_mut(),
            null_mut(),
            null_mut(),
            fs.as_mut_ptr(),
            fs.len() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    if !fs.starts_with(&[78, 84, 70, 83, 0]) {
        return Err(invalid());
    }
    let mut parts = components.peekable();
    if parts.peek().is_none() {
        dir = open(
            None,
            format!("{device}\\").encode_utf16().collect(),
            FILE_LIST_DIRECTORY,
        )?;
    }
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else {
            return Err(invalid());
        };
        check_directory(&dir)?;
        let access = if parts.peek().is_none() {
            FILE_LIST_DIRECTORY | FILE_TRAVERSE
        } else {
            FILE_TRAVERSE
        };
        dir = open(Some(&dir), component(name)?, access)?;
    }
    // Return the spelling actually opened, matching Node's DOS-style path.
    let mut name = vec![0u16; 32768];
    let size = unsafe {
        GetFinalPathNameByHandleW(dir.as_raw_handle(), name.as_mut_ptr(), name.len() as u32, 0)
    } as usize;
    if size == 0 || size >= name.len() {
        return Err(invalid());
    }
    let path = name[..size]
        .strip_prefix(&[92, 92, 63, 92])
        .ok_or_else(invalid)?;
    if path.len() < 3 || path[0] != u16::from(letter.to_ascii_uppercase()) || path[1..3] != [58, 92]
    {
        return Err(invalid());
    }
    Ok((std::ffi::OsString::from_wide(path).into(), dir))
}

pub(crate) fn stamp(dir: &File) -> io::Result<Stamp> {
    check_directory(dir)?;
    let basic: FILE_BASIC_INFO = info(dir, FileBasicInfo)?;
    let id: FILE_ID_INFO = info(dir, FileIdInfo)?;
    let [low, high] = [&id.FileId.Identifier[..8], &id.FileId.Identifier[8..]];
    // This backend accepts NTFS, whose file reference fits in 64 bits.
    if high.iter().any(|b| *b != 0) {
        return Err(invalid());
    }
    Ok(Stamp {
        identity: (
            id.VolumeSerialNumber,
            u64::from_le_bytes(low.try_into().unwrap()),
        ),
        modified: (basic.LastWriteTime, 0),
        changed: (basic.ChangeTime, 0),
    })
}

pub(crate) fn entries(dir: &File) -> io::Result<impl Iterator<Item = io::Result<Entry>> + '_> {
    check_directory(dir)?;
    let mut buffer = Box::new([0u64; 8192]);
    let mut offset = None;
    let mut restart = true;
    Ok(std::iter::from_fn(move || loop {
        let start = match offset {
            Some(start) => start,
            None => {
                let class = if restart {
                    FileFullDirectoryRestartInfo
                } else {
                    FileFullDirectoryInfo
                };
                restart = false;
                buffer.fill(0);
                // FILE_FULL_DIR_INFO requires 8-byte alignment.
                let ok = unsafe {
                    GetFileInformationByHandleEx(
                        dir.as_raw_handle(),
                        class,
                        buffer.as_mut_ptr().cast(),
                        65536,
                    )
                };
                if ok == 0 {
                    let err = io::Error::last_os_error();
                    return (err.raw_os_error() != Some(ERROR_NO_MORE_FILES as i32))
                        .then_some(Err(err));
                }
                0
            }
        };
        let result = parse(&buffer[..], start);
        match result {
            Ok((next, name, kind)) => {
                offset = next;
                if name == [46] || name == [46, 46] {
                    continue;
                }
                return Some(Ok(Entry {
                    name: String::from_utf16(name).ok(),
                    kind,
                }));
            }
            Err(err) => return Some(Err(err)),
        }
    }))
}

fn parse(buffer: &[u64], start: usize) -> io::Result<(Option<usize>, &[u16], FileType)> {
    const NAME: usize = offset_of!(FILE_FULL_DIR_INFO, FileName);
    let end = buffer.len() * 8;
    if start % 8 != 0 || start + size_of::<FILE_FULL_DIR_INFO>() > end {
        return Err(invalid());
    }
    // The initialized, aligned buffer has room for the fixed record header.
    let entry = unsafe { &*buffer.as_ptr().add(start / 8).cast::<FILE_FULL_DIR_INFO>() };
    let length = entry.FileNameLength as usize;
    let next = entry.NextEntryOffset as usize;
    if length == 0
        || length % 2 != 0
        || length > end - start - NAME
        || (next != 0 && (next < NAME + length || next > end - start))
    {
        return Err(invalid());
    }
    let name = unsafe {
        std::slice::from_raw_parts(
            buffer.as_ptr().cast::<u8>().add(start + NAME).cast::<u16>(),
            length / 2,
        )
    };
    let attrs = entry.FileAttributes;
    let kind = if attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        FileType::Symlink
    } else if attrs & FILE_ATTRIBUTE_DIRECTORY != 0 {
        FileType::Directory
    } else if attrs & FILE_ATTRIBUTE_DEVICE != 0 {
        FileType::Other
    } else {
        FileType::RegularFile
    };
    Ok(((next != 0).then_some(start + next), name, kind))
}

pub(crate) fn reason(err: &io::Error) -> &'static str {
    match err.raw_os_error().map(|code| code as u32) {
        Some(ERROR_ACCESS_DENIED) => "EACCES",
        Some(ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND) => "ENOENT",
        Some(ERROR_DIRECTORY) => "changed",
        Some(ERROR_FILENAME_EXCED_RANGE) => "ENAMETOOLONG",
        Some(ERROR_TOO_MANY_OPEN_FILES) => "EMFILE",
        _ => "EIO",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_reparse_entries_and_rejects_invalid_offsets() {
        let mut buffer = [0u64; 16];
        // Set only the fields used by parse and provide one UTF-16 code unit.
        let entry = unsafe { &mut *buffer.as_mut_ptr().cast::<FILE_FULL_DIR_INFO>() };
        entry.FileAttributes = FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY;
        entry.FileNameLength = 2;
        entry.FileName = [b'j' as u16];
        let (next, name, kind) = parse(&buffer, 0).unwrap();
        assert_eq!(next, None);
        assert_eq!(name, [b'j' as u16]);
        assert!(kind == FileType::Symlink);

        let entry = unsafe { &mut *buffer.as_mut_ptr().cast::<FILE_FULL_DIR_INFO>() };
        entry.NextEntryOffset = 8;
        assert!(parse(&buffer, 0).is_err());
        assert!(parse(&buffer, 3).is_err());
    }
}
