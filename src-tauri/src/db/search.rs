use super::*;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalSearchHit {
    pub book_id: String,
    pub chapter_index: i64,
    pub chapter_title: String,
    pub block_index: usize,
    pub text_offset: usize,
    pub snippet: String,
}

/// Monotonic counter bumped on every `db_search_all_chapters` call so an
/// in-flight scan for a superseded keystroke aborts immediately and returns its
/// read connection to the pool.
static SEARCH_GENERATION: AtomicU64 = AtomicU64::new(0);

#[tauri::command]
pub async fn db_search_all_chapters(
    app: tauri::AppHandle,
    query: String,
    limit: Option<usize>,
    book_ids: Option<Vec<String>>,
) -> Result<Vec<GlobalSearchHit>, String> {
    let my_gen = SEARCH_GENERATION
        .fetch_add(1, Ordering::AcqRel)
        .wrapping_add(1);
    let q = fold_search_text(query.trim());
    let max_hits = limit.unwrap_or(80).min(200);
    if q.is_empty() || max_hits == 0 || book_ids.as_ref().is_some_and(Vec::is_empty) {
        return Ok(Vec::new());
    }
    read_database(&app, move |conn| {
        if SEARCH_GENERATION.load(Ordering::Relaxed) != my_gen {
            return Ok(Vec::new());
        }
        let tx = conn.transaction()?;
        search_chapters_with_cancel(&tx, &q, max_hits, book_ids, || {
            SEARCH_GENERATION.load(Ordering::Relaxed) != my_gen
        })
    })
    .await
}

pub(super) fn fold_search_text(text: &str) -> String {
    let folded = text.to_lowercase();
    if folded.contains('ς') {
        folded.replace('ς', "σ")
    } else {
        folded
    }
}

pub(super) fn find_ascii_case_insensitive(haystack: &[u8], needle_lower: &[u8]) -> Option<usize> {
    let n = needle_lower.len();
    if n == 0 || n > haystack.len() {
        return None;
    }
    let first_lo = needle_lower[0];
    let first_hi = first_lo.to_ascii_uppercase();
    let tail = &needle_lower[1..];
    let last_start = haystack.len() - n;
    let mut i = 0;
    while i <= last_start {
        let b = haystack[i];
        if (b == first_lo || b == first_hi)
            && haystack[i + 1..i + n].eq_ignore_ascii_case(tail)
        {
            return Some(i);
        }
        i += 1;
    }
    None
}

pub(super) enum ChapterPreCheck<'a> {
    /// Pure caseless query (e.g. CJK ideographs, digits) without JSON-escaped chars.
    ExactSubstr(&'a str),
    /// Pure ASCII query without JSON-escaped chars.
    AsciiCaseInsensitive(&'a [u8]),
    /// Query contains JSON-escaped chars or cased non-ASCII Unicode (e.g. accents, Greek).
    ParseAlways,
}

impl<'a> ChapterPreCheck<'a> {
    fn from_folded_query(folded_query: &'a str) -> Self {
        let has_json_special = folded_query
            .chars()
            .any(|ch| ch == '"' || ch == '\\' || ch == '/' || (ch as u32) < 0x20);
        if has_json_special {
            return Self::ParseAlways;
        }
        if !folded_query
            .chars()
            .any(|ch| ch.is_lowercase() || ch.is_uppercase())
        {
            return Self::ExactSubstr(folded_query);
        }
        if folded_query.is_ascii() {
            return Self::AsciiCaseInsensitive(folded_query.as_bytes());
        }
        Self::ParseAlways
    }

    #[inline]
    fn might_match_raw_json(&self, raw_json: &str) -> bool {
        match *self {
            Self::ExactSubstr(needle) => raw_json.contains(needle),
            Self::AsciiCaseInsensitive(needle_lower) => {
                find_ascii_case_insensitive(raw_json.as_bytes(), needle_lower).is_some()
            }
            Self::ParseAlways => true,
        }
    }
}

/// Deserializes a JSON string value (borrowing zero-copy when unescaped), or
/// gracefully returns `None` for any non-string JSON type without erroring.
#[derive(Default)]
pub(super) struct OptionalStringField<'a>(Option<Cow<'a, str>>);

impl<'de: 'a, 'a> serde::Deserialize<'de> for OptionalStringField<'a> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct OptStrVisitor;

        impl<'de> serde::de::Visitor<'de> for OptStrVisitor {
            type Value = OptionalStringField<'de>;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an optional JSON string")
            }

            fn visit_borrowed_str<E>(self, v: &'de str) -> Result<Self::Value, E> {
                Ok(OptionalStringField(Some(Cow::Borrowed(v))))
            }

            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(OptionalStringField(Some(Cow::Owned(v.to_owned()))))
            }

            fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
                Ok(OptionalStringField(Some(Cow::Owned(v))))
            }

            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(OptionalStringField(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(OptionalStringField(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(OptionalStringField(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(OptionalStringField(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(OptionalStringField(None))
            }
            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::SeqAccess<'de>,
            {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(OptionalStringField(None))
            }
            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::MapAccess<'de>,
            {
                while map
                    .next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?
                    .is_some()
                {}
                Ok(OptionalStringField(None))
            }
        }

        deserializer.deserialize_any(OptStrVisitor)
    }
}

/// Minimal chapter block view for full-text search: borrows `"text"` zero-copy
/// and skips embedded image data / formatting spans without allocating them.
pub(super) struct SearchableBlock<'a> {
    text: Option<Cow<'a, str>>,
}

impl<'de: 'a, 'a> serde::Deserialize<'de> for SearchableBlock<'a> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct BlockVisitor;

        impl<'de> serde::de::Visitor<'de> for BlockVisitor {
            type Value = SearchableBlock<'de>;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a chapter block value")
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::MapAccess<'de>,
            {
                let mut text: Option<Cow<'de, str>> = None;
                while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                    if key == "text" {
                        text = map.next_value::<OptionalStringField<'de>>()?.0;
                    } else {
                        let _ = map.next_value::<serde::de::IgnoredAny>()?;
                    }
                }
                Ok(SearchableBlock { text })
            }

            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(SearchableBlock { text: None })
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(SearchableBlock { text: None })
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(SearchableBlock { text: None })
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(SearchableBlock { text: None })
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(SearchableBlock { text: None })
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(SearchableBlock { text: None })
            }
            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::SeqAccess<'de>,
            {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(SearchableBlock { text: None })
            }
        }

        deserializer.deserialize_any(BlockVisitor)
    }
}

#[derive(Default)]
pub(super) struct OptionalBlocksField<'a>(Vec<SearchableBlock<'a>>);

impl<'de: 'a, 'a> serde::Deserialize<'de> for OptionalBlocksField<'a> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct BlocksVisitor;

        impl<'de> serde::de::Visitor<'de> for BlocksVisitor {
            type Value = OptionalBlocksField<'de>;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an optional JSON array of chapter blocks")
            }

            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::SeqAccess<'de>,
            {
                let mut blocks = Vec::with_capacity(seq.size_hint().unwrap_or(0));
                while let Some(block) = seq.next_element::<SearchableBlock<'de>>()? {
                    blocks.push(block);
                }
                Ok(OptionalBlocksField(blocks))
            }

            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(OptionalBlocksField(Vec::new()))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(OptionalBlocksField(Vec::new()))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(OptionalBlocksField(Vec::new()))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(OptionalBlocksField(Vec::new()))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(OptionalBlocksField(Vec::new()))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(OptionalBlocksField(Vec::new()))
            }
            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::MapAccess<'de>,
            {
                while map
                    .next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?
                    .is_some()
                {}
                Ok(OptionalBlocksField(Vec::new()))
            }
        }

        deserializer.deserialize_any(BlocksVisitor)
    }
}

#[derive(Deserialize)]
pub(super) struct SearchableChapter<'a> {
    #[serde(default, borrow)]
    title: OptionalStringField<'a>,
    #[serde(default, borrow)]
    blocks: OptionalBlocksField<'a>,
}

pub(super) fn find_search_match(text: &str, folded_query: &str) -> Option<(usize, String)> {
    if text.len() < folded_query.len() {
        return None;
    }
    // Fast path: avoid lowercasing and Vec<char> allocation on pure-ASCII paragraphs
    // (the common case when scanning English/code books across a large library).
    if text.is_ascii() && folded_query.is_ascii() {
        let match_start = find_ascii_case_insensitive(text.as_bytes(), folded_query.as_bytes())?;
        let match_end = match_start + folded_query.len();
        let start = match_start.saturating_sub(24);
        let end = (match_end + 48).min(text.len());
        let mut snippet = String::with_capacity((end - start) + 6);
        if start > 0 {
            snippet.push('…');
        }
        snippet.push_str(&text[start..end]);
        if end < text.len() {
            snippet.push('…');
        }
        return Some((match_start, snippet));
    }

    // Fast path for caseless queries (e.g. CJK ideographs, digits, symbols):
    // match directly on the borrowed slice without allocating a lowercased copy
    // of every non-matching paragraph across the library.
    if !folded_query.chars().any(|ch| ch.is_lowercase() || ch.is_uppercase()) {
        let match_start = text.find(folded_query)?;
        let match_end = match_start + folded_query.len();
        let before = &text[..match_start];
        let after = &text[match_end..];
        let start_byte = before
            .char_indices()
            .rev()
            .nth(23)
            .map(|(idx, _)| idx)
            .unwrap_or(0);
        let end_rel = after
            .char_indices()
            .nth(48)
            .map(|(idx, _)| idx)
            .unwrap_or(after.len());
        let end_byte = match_end + end_rel;
        let mut snippet = String::with_capacity((end_byte - start_byte) + 6);
        if start_byte > 0 {
            snippet.push('…');
        }
        snippet.push_str(&text[start_byte..end_byte]);
        if end_byte < text.len() {
            snippet.push('…');
        }
        let text_offset = before.encode_utf16().count();
        return Some((text_offset, snippet));
    }

    let match_start = fold_search_text(text).find(folded_query)?;
    let match_end = match_start + folded_query.len();
    // Locate the original characters even when lowercasing expands a character such as İ.
    let characters: Vec<char> = text.chars().collect();
    let mut folded_offset = 0;
    let mut start_character: usize = 0;
    let mut end_character = 0;
    while end_character < characters.len() && folded_offset < match_end {
        folded_offset += characters[end_character]
            .to_lowercase()
            .map(char::len_utf8)
            .sum::<usize>();
        end_character += 1;
        if folded_offset <= match_start {
            start_character = end_character;
        }
    }

    let start = start_character.saturating_sub(24);
    let end = (end_character + 48).min(characters.len());
    let mut snippet = String::new();
    if start > 0 {
        snippet.push('…');
    }
    snippet.extend(&characters[start..end]);
    if end < characters.len() {
        snippet.push('…');
    }
    let text_offset = characters[..start_character]
        .iter()
        .map(|character| character.len_utf16())
        .sum();
    Some((text_offset, snippet))
}

#[cfg(test)]
pub(super) fn search_chapters(
    conn: &Connection,
    folded_query: &str,
    max_hits: usize,
    book_ids: Option<Vec<String>>,
) -> rusqlite::Result<Vec<GlobalSearchHit>> {
    search_chapters_with_cancel(conn, folded_query, max_hits, book_ids, || false)
}

pub(super) fn search_chapters_with_cancel(
    conn: &Connection,
    folded_query: &str,
    max_hits: usize,
    book_ids: Option<Vec<String>>,
    is_cancelled: impl Fn() -> bool,
) -> rusqlite::Result<Vec<GlobalSearchHit>> {
    if folded_query.is_empty() || max_hits == 0 || is_cancelled() {
        return Ok(Vec::new());
    }
    let ids = match book_ids {
        Some(ids) => ids,
        None => {
            let mut stmt =
                conn.prepare_cached("SELECT id FROM books ORDER BY updated_at DESC, id")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        }
    };
    let precheck = ChapterPreCheck::from_folded_query(folded_query);
    let mut stmt = conn.prepare_cached(
        "SELECT chapter_index, data
         FROM chapters
         WHERE book_id = ?1
         ORDER BY chapter_index ASC",
    )?;
    let mut seen = HashSet::new();
    let mut hits = Vec::new();
    for book_id in &ids {
        if is_cancelled() {
            return Ok(Vec::new());
        }
        if !seen.insert(book_id) {
            continue;
        }
        let mut rows = stmt.query([book_id])?;
        while let Some(row) = rows.next()? {
            if is_cancelled() {
                return Ok(Vec::new());
            }
            let Some(raw_json) = row.get_ref(1)?.as_str_or_null()? else {
                continue;
            };
            if !precheck.might_match_raw_json(raw_json) {
                continue;
            }
            let Ok(chapter) = serde_json::from_str::<SearchableChapter<'_>>(raw_json) else {
                continue;
            };
            let chapter_index: i64 = row.get(0)?;
            let chapter_title = chapter.title.0.as_deref().unwrap_or("");
            for (block_index, block) in chapter.blocks.0.iter().enumerate() {
                let Some(text) = block.text.as_deref() else {
                    continue;
                };
                let Some((text_offset, snippet)) = find_search_match(text, folded_query) else {
                    continue;
                };
                hits.push(GlobalSearchHit {
                    book_id: book_id.clone(),
                    chapter_index,
                    chapter_title: chapter_title.to_owned(),
                    block_index,
                    text_offset,
                    snippet,
                });
                if hits.len() >= max_hits {
                    return Ok(hits);
                }
            }
        }
    }
    Ok(hits)
}
