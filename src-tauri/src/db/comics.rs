use super::*;


#[tauri::command]
pub async fn db_get_chapters_for_book(
    app: tauri::AppHandle,
    book_id: String,
) -> Result<Response, String> {
    read_database(&app, move |conn| {
        read_json_rows(
            conn,
            "SELECT data FROM chapters WHERE book_id = ?1 ORDER BY chapter_index ASC",
            [book_id],
        )
    })
    .await
}

#[tauri::command]
pub async fn db_get_chapter(
    app: tauri::AppHandle,
    book_id: String,
    chapter_index: usize,
) -> Result<Response, String> {
    read_database(&app, move |conn| {
        let json = select_chapter(conn, &book_id, chapter_index)?;
        Ok(Response::new(json.unwrap_or_default().into_bytes()))
    })
    .await
}

#[derive(Deserialize)]
pub(super) struct ImageBookChapter<'a> {
    #[serde(borrow)]
    title: Cow<'a, str>,
    #[serde(borrow)]
    blocks: Vec<ImageBookBlock<'a>>,
}

#[derive(Deserialize)]
pub(super) struct ImageBookBlock<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    #[serde(default, borrow)]
    text: Cow<'a, str>,
}

pub(super) fn is_comic_digit(ch: char) -> bool {
    ch.is_ascii_digit() || ('０'..='９').contains(&ch)
}

pub(super) fn is_cjk_numeral_or_digit(ch: char) -> bool {
    is_comic_digit(ch) || "一二三四五六七八九十百千万〇零兩两".contains(ch)
}

pub(super) fn is_cjk_number_body(text: &str) -> bool {
    text.chars().any(is_cjk_numeral_or_digit)
        && text.chars().all(|ch| {
            is_cjk_numeral_or_digit(ch)
                || matches!(
                    ch,
                    ' ' | '\t' | '.' | '_' | '-' | '−' | '—' | '–' | '/' | '(' | ')' | '（' | '）'
                )
        })
}

pub(super) fn is_comic_label_word(word: &str) -> bool {
    matches!(
        word,
        "page"
            | "pg"
            | "p"
            | "image"
            | "img"
            | "pic"
            | "picture"
            | "photo"
            | "scan"
            | "fig"
            | "figure"
            | "plate"
            | "slide"
            | "frame"
            | "panel"
            | "spread"
            | "sheet"
            | "vol"
            | "volume"
            | "v"
            | "ch"
            | "chap"
            | "chapter"
            | "c"
            | "ep"
            | "episode"
            | "part"
            | "pt"
            | "no"
            | "num"
            | "issue"
            | "book"
            | "bk"
            | "sec"
            | "section"
            | "file"
            | "cover"
            | "front"
            | "back"
            | "title"
            | "toc"
            | "index"
            | "split"
            | "text"
            | "item"
            | "left"
            | "right"
            | "l"
            | "r"
            | "a"
            | "b"
            | "end"
            | "fin"
            | "extra"
            | "omake"
            | "bonus"
            | "color"
            | "colour"
            | "raw"
            | "hq"
            | "hd"
    )
}

pub(super) fn comic_page_label(text: &str, kind: &str, chapter_title: &str, book_title: &str) -> bool {
    let text = text.trim();
    if text.is_empty() {
        return true;
    }
    if !matches!(kind, "paragraph" | "heading") {
        return false;
    }
    let char_count = text.chars().count();
    if text == chapter_title.trim() && char_count <= 48 {
        return true;
    }
    if char_count > 24 {
        return false;
    }
    if char_count >= 2 && book_title.starts_with(text) {
        return true;
    }
    if matches!(
        text,
        "封面"
            | "总封面"
            | "總封面"
            | "封底"
            | "书名页"
            | "書名頁"
            | "扉页"
            | "扉頁"
            | "版权页"
            | "版權頁"
            | "目录"
            | "目錄"
            | "插图"
            | "插圖"
            | "彩页"
            | "彩頁"
            | "卷首"
            | "卷末"
            | "完"
            | "表紙"
            | "裏表紙"
            | "中表紙"
            | "目次"
            | "奥付"
    ) {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "cover"
            | "front cover"
            | "back cover"
            | "title"
            | "title page"
            | "toc"
            | "contents"
            | "table of contents"
            | "copyright"
            | "credits"
            | "colophon"
            | "index"
            | "end"
            | "fin"
            | "blank"
    ) {
        return true;
    }
    if let Some(rest) = text.strip_prefix('卷') {
        let volume = rest
            .strip_suffix("目录")
            .or_else(|| rest.strip_suffix("目錄"))
            .unwrap_or(rest);
        if is_cjk_number_body(volume) {
            return true;
        }
    }
    if let Some(last) = text.chars().last() {
        if matches!(
            last,
            '页' | '頁' | '话' | '話' | '回' | '章' | '卷' | '集' | '册' | '冊' | '部' | '篇'
        ) {
            let without_unit = &text[..text.len() - last.len_utf8()];
            let inner = without_unit.strip_prefix('第').unwrap_or(without_unit);
            if is_cjk_number_body(inner) {
                return true;
            }
        }
    }

    const EXTENSIONS: [&str; 11] = [
        ".jpeg", ".jpg", ".png", ".gif", ".webp", ".bmp", ".avif", ".svg", ".xhtml", ".html",
        ".htm",
    ];
    let mut stem = lower.as_str();
    let mut had_extension = false;
    for ext in EXTENSIONS {
        if let Some(stripped) = stem.strip_suffix(ext) {
            if !stripped.is_empty() {
                stem = stripped;
                had_extension = true;
                break;
            }
        }
    }

    if had_extension
        && stem.chars().any(is_comic_digit)
        && stem
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || is_comic_digit(ch) || matches!(ch, '.' | '_' | '-'))
    {
        return true;
    }

    let mut has_digit = false;
    let mut has_word = false;
    let mut word_start: Option<usize> = None;
    for (idx, ch) in stem.char_indices() {
        if ch.is_ascii_alphabetic() {
            if word_start.is_none() {
                word_start = Some(idx);
            }
            continue;
        }
        if let Some(start) = word_start.take() {
            if !is_comic_label_word(&stem[start..idx]) {
                return false;
            }
            has_word = true;
        }
        if is_comic_digit(ch) {
            has_digit = true;
        } else if !matches!(
            ch,
            ' ' | '\t'
                | '.'
                | '_'
                | '-'
                | '−'
                | '—'
                | '–'
                | '/'
                | '#'
                | '('
                | ')'
                | '（'
                | '）'
                | '['
                | ']'
                | '【'
                | '】'
                | ':'
        ) {
            return false;
        }
    }
    if let Some(start) = word_start {
        if !is_comic_label_word(&stem[start..]) {
            return false;
        }
        has_word = true;
    }

    has_digit || (had_extension && has_word)
}

pub(super) fn read_comic_page_blocks(
    conn: &Connection,
    book_id: &str,
    book_title: &str,
    chapter_count: usize,
) -> rusqlite::Result<Option<Vec<Vec<usize>>>> {
    let mut statement =
        conn.prepare_cached("SELECT chapter_index, data FROM chapters WHERE book_id = ?1 ORDER BY chapter_index")?;
    let mut rows = statement.query([book_id])?;
    let mut index = Vec::with_capacity(chapter_count.min(4096));
    let mut pages = 0usize;
    while let Some(row) = rows.next()? {
        if row.get::<_, usize>(0)? != index.len() || index.len() >= chapter_count {
            return Ok(None);
        }
        // Deserialize only the shape. Serde skips embedded image data rather
        // than allocating or sending those strings to the webview.
        let data = row.get_ref(1)?.as_str()?;
        let Ok(chapter) = serde_json::from_str::<ImageBookChapter<'_>>(data) else {
            return Ok(None);
        };
        let mut image_blocks = Vec::new();
        let mut labels = 0;
        for (block_index, block) in chapter.blocks.iter().enumerate() {
            match block.kind {
                "image" => image_blocks.push(block_index),
                "divider" => {}
                "heading" | "paragraph"
                    if comic_page_label(&block.text, block.kind, &chapter.title, book_title) =>
                {
                    if !block.text.trim().is_empty() {
                        labels += 1;
                    }
                }
                _ => return Ok(None),
            }
        }
        if labels > image_blocks.len().max(1) {
            return Ok(None);
        }
        pages += image_blocks.len();
        index.push(image_blocks);
    }
    Ok((index.len() == chapter_count && pages >= 2).then_some(index))
}

#[tauri::command]
pub async fn db_get_comic_page_blocks(
    app: tauri::AppHandle,
    book_id: String,
    book_title: String,
    chapter_count: usize,
) -> Result<Option<Vec<Vec<usize>>>, String> {
    read_database(&app, move |conn| {
        read_comic_page_blocks(conn, &book_id, &book_title, chapter_count)
    })
    .await
}

#[cfg(target_os = "ios")]
pub(crate) fn read_chapter(
    state: tauri::State<'_, DbState>,
    book_id: &str,
    chapter_index: usize,
) -> Result<Option<String>, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    select_chapter(&conn, book_id, chapter_index).map_err(|e| e.to_string())
}

pub(super) fn select_chapter(
    conn: &Connection,
    book_id: &str,
    chapter_index: usize,
) -> rusqlite::Result<Option<String>> {
    let mut statement = conn.prepare_cached(
        "SELECT data FROM chapters WHERE book_id = ?1 AND chapter_index = ?2",
    )?;
    statement
        .query_row(params![book_id, chapter_index], |row| row.get(0))
        .optional()
}
