//! Read-only discovery. No registration, Git commands or marker reads.
mod index;
mod platform;
use icu_collator::Collator;
use index::Index;
pub use index::Update;
use platform::FileType;
use serde::Serialize;
use std::{
    fs::File,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

pub struct Root {
    input: PathBuf,
    path: PathBuf,
    _handle: File, // Keep the original identity alive for the session.
    identity: (u64, u64),
    order_locale: icu_locid::Locale,
    index: Index,
}

#[derive(Debug)]
pub enum Error {
    InvalidArgument,
    Cancelled,
}

#[derive(PartialEq, Serialize)]
pub struct Preview {
    root: PathBuf,
    candidates: Vec<Candidate>,
    skipped: Vec<Skip>,
    truncated: bool,
}
#[derive(PartialEq, Serialize)]
struct Candidate {
    path: PathBuf,
    marker: &'static str,
}
#[derive(PartialEq, Serialize)]
struct Skip {
    path: PathBuf,
    reason: &'static str,
}

impl Root {
    pub fn allow(input: &Path) -> Result<Self, Error> {
        Self::allow_with_locale(input, "en-US")
    }

    pub fn allow_with_locale(input: &Path, locale: &str) -> Result<Self, Error> {
        if !input.is_absolute() {
            return Err(Error::InvalidArgument);
        }
        let order_locale: icu_locid::Locale = locale.parse().map_err(|_| Error::InvalidArgument)?;
        Collator::try_new(&order_locale.clone().into(), Default::default())
            .map_err(|_| Error::InvalidArgument)?;
        let (path, handle) = platform::root(input).map_err(|_| Error::InvalidArgument)?;
        if path.to_str().is_none() {
            return Err(Error::InvalidArgument);
        }
        let identity = platform::valid_identity(&handle).map_err(|_| Error::InvalidArgument)?;
        Ok(Self {
            input: input.into(),
            path,
            _handle: handle,
            identity,
            order_locale,
            index: Index::default(),
        })
    }

    pub fn discover(&self, input: &Path, cancel: &AtomicBool) -> Result<Preview, Error> {
        self.scan(input, cancel, None)
    }

    fn scan(
        &self,
        input: &Path,
        cancel: &AtomicBool,
        index: Option<(&mut Index, &mut Index)>,
    ) -> Result<Preview, Error> {
        if input != self.input && input != self.path {
            return Err(Error::InvalidArgument);
        }
        let (root, current) = platform::root(input).map_err(|_| Error::InvalidArgument)?;
        if root != self.path || platform::valid_identity(&current).ok() != Some(self.identity) {
            return Err(Error::InvalidArgument);
        }
        let mut preview = Preview {
            root: root.clone(),
            candidates: vec![],
            skipped: vec![],
            truncated: false,
        };
        let mut scan = Scan {
            preview: &mut preview,
            remaining: 50000,
            index,
            cancel,
        };
        scan.visit(&current, &root, 0);
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        let order = Collator::try_new(&self.order_locale.clone().into(), Default::default())
            .expect("validated locale");
        let cmp = |a: &Path, b: &Path| order.compare(a.to_str().unwrap(), b.to_str().unwrap());
        preview.candidates.sort_by(|a, b| cmp(&a.path, &b.path));
        preview.skipped.sort_by(|a, b| cmp(&a.path, &b.path));
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        Ok(preview)
    }
}

struct Scan<'a> {
    preview: &'a mut Preview,
    remaining: usize,
    index: Option<(&'a mut Index, &'a mut Index)>,
    cancel: &'a AtomicBool,
}

impl Scan<'_> {
    fn skip(&mut self, path: PathBuf, reason: &'static str) {
        self.preview.skipped.push(Skip { path, reason });
    }
    fn visit(&mut self, dir: &File, path: &Path, depth: u8) {
        if let Err(err) = self.entries(dir, path, depth) {
            self.skip(path.into(), platform::reason(&err));
        }
    }
    fn entries(&mut self, dir: &File, path: &Path, depth: u8) -> std::io::Result<()> {
        let cached = self.index.as_mut().and_then(|(old, _)| old.take(dir, path));
        if let Some((listing, true)) = cached {
            let mut consumed = 0;
            for (position, name, kind) in &listing.entries {
                if !self.consume(position - consumed) {
                    break;
                }
                consumed = *position;
                self.process(dir, path, depth, name, *kind);
            }
            self.consume(listing.count - consumed);
            if let Some((_, next)) = &mut self.index {
                next.save(dir, path, listing)
            }
            return Ok(());
        }
        let mut listing = cached.map(|(l, _)| l);
        for entry in platform::entries(dir)? {
            if self.preview.truncated || self.cancel.load(Ordering::Relaxed) {
                break;
            }
            let entry = entry?;
            if self.remaining == 0 {
                self.preview.truncated = true;
                break;
            }
            self.remaining -= 1;
            let Some(text) = entry.name.as_deref() else {
                // Never turn invalid bytes into a different, valid project path.
                listing = None;
                self.skip(path.into(), "EILSEQ");
                continue;
            };
            let kind = entry.kind;
            let relevant =
                kind == FileType::Directory || kind == FileType::Symlink || text == ".git";
            if let Some(l) = listing.as_mut() {
                l.count += 1;
                if relevant {
                    l.entries.push((l.count, text.into(), kind));
                }
            }
            if relevant {
                self.process(dir, path, depth, text, kind)
            }
        }
        if let (Some((_, next)), Some(l)) = (&mut self.index, listing) {
            next.save(dir, path, l)
        }
        Ok(())
    }

    fn consume(&mut self, n: usize) -> bool {
        if self.preview.truncated || self.cancel.load(Ordering::Relaxed) {
            return false;
        }
        if self.remaining < n {
            self.preview.truncated = true;
            return false;
        }
        self.remaining -= n;
        true
    }

    fn process(&mut self, dir: &File, path: &Path, depth: u8, text: &str, kind: FileType) {
        if kind == FileType::Symlink {
            self.skip(path.join(text), "symbolic-link");
        } else if text == ".git" {
            let marker = match kind {
                FileType::RegularFile => "file",
                FileType::Directory => "directory",
                _ => {
                    self.skip(path.join(text), "unsupported-marker");
                    return;
                }
            };
            self.preview.candidates.push(Candidate {
                path: path.into(),
                marker,
            });
        } else if kind == FileType::Directory {
            let child = path.join(text);
            if matches!(text, "node_modules" | ".venv" | ".hg" | ".svn") {
                self.skip(child, "excluded");
            } else if depth == 8 {
                self.skip(child, "depth-limit");
            } else {
                // Open one component relative to its pinned parent. A link
                // swapped in after readdir must never redirect traversal.
                match platform::child(dir, text) {
                    Ok(fd) => self.visit(&fd, &child, depth + 1),
                    Err(err) => self.skip(child, platform::reason(&err)),
                }
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{env, fs, os::unix::fs::symlink};

    #[test]
    fn pinned_root_rejects_redirect_and_replacement() {
        let base = env::temp_dir().join(format!("organis-pinned-{}", std::process::id()));
        fs::create_dir(&base).unwrap();
        let path = base.join("allowed");
        fs::create_dir(&path).unwrap();
        let root = Root::allow(&path).unwrap();
        let cancel = AtomicBool::new(true);
        assert!(matches!(
            root.discover(&path, &cancel),
            Err(Error::Cancelled)
        ));
        cancel.store(false, Ordering::Relaxed);
        fs::rename(&path, base.join("old")).unwrap();
        symlink(&base, &path).unwrap();
        assert!(matches!(
            root.discover(&path, &cancel),
            Err(Error::InvalidArgument)
        ));
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(matches!(
            root.discover(&path, &cancel),
            Err(Error::InvalidArgument)
        ));
        fs::remove_dir_all(base).unwrap();
    }
}
