//! Per-root directory listings. Every refresh still opens each reachable
//! directory, so a nested change never depends on a parent's mtime changing.
use super::*;
use std::{collections::HashMap, fs::Metadata};

#[derive(PartialEq)]
struct Stamp {
    device: u64,
    inode: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

impl From<Metadata> for Stamp {
    fn from(m: Metadata) -> Self {
        Self {
            device: m.dev(),
            inode: m.ino(),
            modified: (m.mtime(), m.mtime_nsec()),
            changed: (m.ctime(), m.ctime_nsec()),
        }
    }
}

pub(super) struct Listing {
    stamp: Stamp,
    // Entry positions preserve the global DFS budget. Ordinary filenames
    // have no effect on discovery, so retain only their positions.
    pub count: usize,
    pub entries: Vec<(usize, Box<str>, FileType)>,
}

#[derive(Default)]
pub(super) struct Index {
    listings: HashMap<PathBuf, Listing>,
    pub stats: Stats,
    age: u8,
}

#[derive(Default, Serialize)]
pub struct Stats {
    reread: usize,
    reused: usize,
}

impl Index {
    pub fn take(&mut self, dir: &File, path: &Path) -> Option<(Listing, bool)> {
        let stamp = Stamp::from(dir.metadata().ok()?);
        if let Some(old) = self.listings.remove(path) {
            if old.stamp == stamp {
                self.stats.reused += 1;
                return Some((old, true));
            }
        }
        self.stats.reread += 1;
        Some((
            Listing {
                stamp,
                count: 0,
                entries: Vec::new(),
            },
            false,
        ))
    }

    pub fn save(&mut self, dir: &File, path: &Path, listing: Listing) {
        if dir.metadata().map(Stamp::from).ok().as_ref() == Some(&listing.stamp) {
            self.listings.insert(path.into(), listing);
        }
    }
}

#[derive(Serialize)]
pub struct Update {
    pub preview: Preview,
    pub stats: Stats,
}

impl Root {
    pub fn refresh(&mut self, input: &Path, cancel: &AtomicBool) -> Result<Update, Error> {
        let mut old = std::mem::take(&mut self.index);
        let mut next = Index::default();
        // Bound staleness on filesystems with coarse or delayed timestamps.
        // Even an unchanged tree gets a fresh baseline every 32 polls.
        if old.age == 32 {
            old.listings.clear();
            next.age = 1;
        } else {
            next.age = old.age + 1;
        }
        let preview = self.scan(input, cancel, Some((&mut old, &mut next)))?;
        let stats = old.stats;
        // Errors, removed subtrees and incomplete listings must not survive.
        if !preview.truncated {
            self.index = next;
        }
        Ok(Update { preview, stats })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{env, fs};

    #[test]
    fn rebuilds_periodically_and_discards_cancelled_work() {
        let base = env::temp_dir().join(format!("organis-index-{}", std::process::id()));
        fs::create_dir(&base).unwrap();
        fs::create_dir(base.join(".git")).unwrap();
        let mut root = Root::allow(&base).unwrap();
        let cancel = AtomicBool::new(false);
        for poll in 1..=33 {
            let update = root.refresh(&base, &cancel).unwrap();
            assert_eq!(update.stats.reread, usize::from(poll == 1 || poll == 33));
            assert_eq!(update.preview.candidates.len(), 1);
        }
        cancel.store(true, Ordering::Relaxed);
        assert!(matches!(
            root.refresh(&base, &cancel),
            Err(Error::Cancelled)
        ));
        cancel.store(false, Ordering::Relaxed);
        assert_eq!(root.refresh(&base, &cancel).unwrap().stats.reused, 0);
        fs::remove_dir_all(base).unwrap();
    }
}
