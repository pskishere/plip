//! Where each kind of asset lives inside the user's cloud app folder.
//!
//! The drive is organised by book: everything one book owns — its sidecar, its
//! chapters, its offline translation, its offline voice — sits in one folder
//! named after that book, so a reader finds the files of one book next to each
//! other instead of scattered across the root.
//!
//! The name of a file never changed, only the folder it sits in. A drive that
//! an older build filled therefore still works: every lookup falls back to the
//! flat root when the foldered copy is not there yet.

use std::collections::{BTreeMap, BTreeSet};

use sha2::{Digest, Sha256};

/// The folder that holds the files of one book.
pub(crate) const BOOKS_FOLDER: &str = "books";
/// The folder that holds the assets every device shares.
pub(crate) const GLOBAL_FOLDER: &str = "global";
/// The folder that holds the pieces of one large upload.
pub(crate) const TMP_FOLDER: &str = "tmp";

/// The name of the file that carries the AI conversations of every device.
pub(crate) const AGENT_CONVERSATIONS_ASSET: &str = "plip-agent-v1.json";
/// The name of the file that carries the shared collections.
pub(crate) const COLLECTIONS_ASSET: &str = "plip-collections-v1.json";

/// The hash that names a book's folder: the first 32 hex digits of the
/// SHA-256 of the book's id.
pub(crate) fn book_hash(book_id: &str) -> String {
    let digest = format!("{:x}", Sha256::digest(book_id.as_bytes()));
    digest[..32].to_owned()
}

/// The 32 hex digits of the book hash inside an asset name, if it has one.
///
/// Every book scoped file carries the hash of its book in its own name, so the
/// folder can be read off the name without asking the cloud for a lookup.
fn book_hash_of(asset_name: &str) -> Option<&str> {
    let bytes = asset_name.as_bytes();
    let mut index = 0usize;
    while index < bytes.len() {
        if !bytes[index].is_ascii_hexdigit() {
            index += 1;
            continue;
        }
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_hexdigit() {
            index += 1;
        }
        if index - start >= 32 {
            return Some(&asset_name[start..start + 32]);
        }
    }
    None
}

/// The path an asset lives at inside the app folder.
///
/// Book scoped assets go into the folder of their book, the assets every
/// device shares go into one shared folder, and the pieces of a large upload
/// go into a scratch folder. Anything else keeps the flat path it had.
pub(crate) fn asset_path(asset_name: &str) -> String {
    if asset_name.starts_with("plip-part-v1-") || asset_name.starts_with("plip-parts-v1-") {
        return format!("{TMP_FOLDER}/{asset_name}");
    }
    if asset_name == COLLECTIONS_ASSET || asset_name.starts_with("plip-agent-v1") {
        return format!("{GLOBAL_FOLDER}/{asset_name}");
    }
    if let Some(hash) = book_hash_of(asset_name) {
        return format!("{BOOKS_FOLDER}/{hash}/{asset_name}");
    }
    asset_name.to_owned()
}

/// The flat root path an asset used to live at, when it now lives in a folder.
///
/// Assets that never moved — the device bus secret — have no legacy path.
pub(crate) fn legacy_path(asset_name: &str) -> Option<String> {
    let path = asset_path(asset_name);
    if path == asset_name {
        None
    } else {
        Some(asset_name.to_owned())
    }
}

/// Every path an asset may live at, newest first.
pub(crate) fn candidate_paths(asset_name: &str) -> Vec<String> {
    let mut paths = vec![asset_path(asset_name)];
    if let Some(legacy) = legacy_path(asset_name) {
        paths.push(legacy);
    }
    paths
}

/// The folder a path lives in, or an empty string when it lives in the root.
pub(crate) fn folder_of(path: &str) -> &str {
    match path.rfind('/') {
        Some(index) => &path[..index],
        None => "",
    }
}

/// The path of one file inside a folder of the app folder.
///
/// An empty folder means the root of the drive, where an older build kept its
/// files.
pub(crate) fn folder_path(folder: &str, file_name: &str) -> String {
    let folder = folder.trim_matches('/');
    if folder.is_empty() {
        file_name.to_owned()
    } else {
        format!("{folder}/{file_name}")
    }
}

/// One file as the drive lists it: its name, where it sits, how big it is.
#[derive(Clone, Debug)]
pub(crate) struct ListedFile<'a> {
    pub name: &'a str,
    pub path: &'a str,
    pub size: u64,
    /// When the drive last wrote the file, as `2026-01-02T03:04:05Z`. Empty if unknown.
    pub modified: &'a str,
}

/// What to do with the files that are not in their folder yet.
///
/// `replaces` are newer copies of a whole file: the folder copy is removed,
/// then the newer one moves in. `merges` are a book's record, where both
/// copies can hold edits, so they are combined instead of one being dropped.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct LayoutChange {
    pub moves: Vec<(String, String)>,
    pub replaces: Vec<(String, String)>,
    pub merges: Vec<(String, String)>,
    pub removals: Vec<String>,
}

/// The pack id inside an offline-voice file name, if it is one.
pub(crate) fn audiobook_pack_id(name: &str) -> Option<&str> {
    let rest = name.strip_prefix("plip-audiobook-v1-")?;
    if let Some(pack_id) = rest.strip_suffix("-manifest.json") {
        return (!pack_id.is_empty()).then_some(pack_id);
    }
    let (pack_id, chapter) = rest.rsplit_once("-ch")?;
    let index = chapter.strip_suffix(".plipaud")?;
    if pack_id.is_empty() || index.is_empty() || !index.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some(pack_id)
}

/// Where one file belongs.
///
/// `voice_folders` maps an offline-voice pack to the book folder it belongs
/// in. A pack whose book is not known yet stays where it is.
fn desired_path(file: &ListedFile<'_>, voice_folders: &BTreeMap<String, String>) -> String {
    if let Some(pack_id) = audiobook_pack_id(file.name) {
        if let Some(folder) = voice_folders.get(pack_id) {
            return folder_path(folder, file.name);
        }
        return file.path.to_owned();
    }
    asset_path(file.name)
}

/// The book folder a path already lives in, when it is `books/<hash>/…`.
pub(crate) fn book_folder_of_path(path: &str) -> Option<&str> {
    let mut parts = path.split('/');
    if parts.next() != Some(BOOKS_FOLDER) {
        return None;
    }
    let hash = parts.next()?;
    if hash.len() == 32 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        let end = BOOKS_FOLDER.len() + 1 + hash.len();
        return Some(&path[..end]);
    }
    None
}

/// Decide which existing files move into their folder, and which flat copies
/// are only a duplicate of a file that is already there.
///
/// A file that is already in its folder stays. A second copy is removed only
/// when it is the same size, so a different file is never thrown away.
pub(crate) fn plan_layout(files: &[ListedFile<'_>], voice_folders: &BTreeMap<String, String>) -> LayoutChange {
    let mut at_home: BTreeSet<String> = BTreeSet::new();
    let mut home_size: BTreeMap<String, u64> = BTreeMap::new();
    let mut home_modified: BTreeMap<String, String> = BTreeMap::new();
    for file in files {
        let desired = desired_path(file, voice_folders);
        if file.path == desired {
            at_home.insert(desired.clone());
            home_size.insert(desired.clone(), file.size);
            home_modified.insert(desired, file.modified.to_owned());
        }
    }
    let mut change = LayoutChange::default();
    let mut claimed: BTreeSet<String> = BTreeSet::new();
    for file in files {
        let desired = desired_path(file, voice_folders);
        if file.path == desired {
            continue;
        }
        if at_home.contains(&desired) || claimed.contains(&desired) {
            let same_size = home_size.get(&desired).copied() == Some(file.size);
            let home_time = home_modified.get(&desired).map(String::as_str).unwrap_or("");
            // No timestamp means we cannot tell which copy is current, so a
            // different-sized copy stays until something can compare them.
            let older = !file.modified.is_empty()
                && !home_time.is_empty()
                && file.modified <= home_time;
            if same_size || older {
                change.removals.push(file.path.to_owned());
            } else if file.modified > home_time && !home_time.is_empty() {
                if file.name.starts_with("plip-book-v2-") && file.name.ends_with(".json") {
                    change.merges.push((file.path.to_owned(), desired.clone()));
                } else {
                    change.replaces.push((file.path.to_owned(), desired));
                }
            }
            continue;
        }
        change.moves.push((file.path.to_owned(), desired.clone()));
        claimed.insert(desired.clone());
        home_size.insert(desired.clone(), file.size);
        home_modified.insert(desired, file.modified.to_owned());
    }
    change
}

/// Refuse a path that could reach outside the app folder.
///
/// Every segment has to look like a plain file name, and no segment may be
/// `.` or `..`, so a crafted name cannot walk up the drive.
pub(crate) fn validate_asset_path(path: &str) -> Result<(), String> {
    if path.is_empty() || path.len() > 200 {
        return Err("invalidAssetName".to_owned());
    }
    for segment in path.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err("invalidAssetName".to_owned());
        }
        if !segment
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        {
            return Err("invalidAssetName".to_owned());
        }
    }
    Ok(())
}
