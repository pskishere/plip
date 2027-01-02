//! The name of a book on the disk.
//!
//! A book id is turned into a path (an archive folder, an asset folder),
//! so it must never be able to escape that folder. Every module that
//! builds such a path checks the id here.

/// Whether the id is safe to use as a single path segment.
pub fn valid_book_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}
