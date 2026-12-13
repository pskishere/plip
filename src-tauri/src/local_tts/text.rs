pub(super) fn is_cjk_char(c: char) -> bool {
    ('\u{4E00}'..='\u{9FFF}').contains(&c) || ('\u{3400}'..='\u{4DBF}').contains(&c)
}

pub(super) fn has_cjk(text: &str) -> bool {
    text.chars().any(is_cjk_char)
}

pub(super) fn digit_to_zh(d: char) -> &'static str {
    match d {
        '0' => "零",
        '1' => "一",
        '2' => "二",
        '3' => "三",
        '4' => "四",
        '5' => "五",
        '6' => "六",
        '7' => "七",
        '8' => "八",
        '9' => "九",
        _ => "",
    }
}

pub(super) fn digits_read_individually(s: &str) -> String {
    let mut out = String::new();
    for ch in s.chars() {
        out.push_str(digit_to_zh(ch));
    }
    out
}

pub(super) fn section_to_zh(mut n: u64) -> String {
    const DIGITS: [&str; 10] = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
    const UNITS: [&str; 4] = ["", "十", "百", "千"];
    let mut parts: Vec<String> = Vec::new();
    let mut unit_idx = 0usize;
    let mut need_zero = false;
    while n > 0 && unit_idx < 4 {
        let d = (n % 10) as usize;
        if d == 0 {
            if !parts.is_empty() {
                need_zero = true;
            }
        } else {
            if need_zero {
                parts.push("零".to_string());
                need_zero = false;
            }
            parts.push(format!("{}{}", DIGITS[d], UNITS[unit_idx]));
        }
        n /= 10;
        unit_idx += 1;
    }
    parts.reverse();
    parts.concat()
}

pub(super) fn integer_to_zh(raw: &str) -> String {
    let trimmed = raw.trim_start_matches('0');
    if trimmed.is_empty() {
        return "零".to_string();
    }
    if raw.len() > 1 && raw.starts_with('0') {
        return digits_read_individually(raw);
    }
    if trimmed.len() > 12 {
        return digits_read_individually(trimmed);
    }
    let n: u64 = match trimmed.parse() {
        Ok(v) => v,
        Err(_) => return digits_read_individually(trimmed),
    };
    if n == 0 {
        return "零".to_string();
    }
    let yi = n / 100_000_000;
    let rem = n % 100_000_000;
    let wan = rem / 10_000;
    let low = rem % 10_000;
    let mut res = String::new();
    if yi > 0 {
        let y_str = section_to_zh(yi);
        if (10..20).contains(&yi) {
            res.push_str(y_str.trim_start_matches('一'));
        } else {
            res.push_str(&y_str);
        }
        res.push('亿');
        if rem > 0 && (wan == 0 || wan < 1000) {
            res.push('零');
        }
    }
    if wan > 0 {
        let w_str = section_to_zh(wan);
        if yi == 0 && (10..20).contains(&wan) {
            res.push_str(w_str.trim_start_matches('一'));
        } else {
            res.push_str(&w_str);
        }
        res.push('万');
        if low > 0 && low < 1000 {
            res.push('零');
        }
    }
    if low > 0 {
        let l_str = section_to_zh(low);
        if yi == 0 && wan == 0 && (10..20).contains(&low) {
            res.push_str(l_str.trim_start_matches('一'));
        } else {
            res.push_str(&l_str);
        }
    }
    res
}

pub(super) fn number_token_to_zh(
    int_part: &str,
    frac_part: Option<&str>,
    next_char: Option<char>,
) -> String {
    // 4-digit year followed by '年' -> read digit-by-digit (e.g. 1987年 -> 一九八七年).
    if frac_part.is_none()
        && int_part.len() == 4
        && matches!(next_char, Some('年'))
        && (int_part.starts_with("18")
            || int_part.starts_with("19")
            || int_part.starts_with("20")
            || int_part.starts_with("21"))
    {
        return digits_read_individually(int_part);
    }
    let mut out = integer_to_zh(int_part);
    if let Some(frac) = frac_part {
        out.push('点');
        out.push_str(&digits_read_individually(frac));
    }
    out
}

pub(super) fn cleanup_tts_punctuation(mut text: String, contains_cjk: bool) -> String {
    // Ensure English punctuation (:, ,, ;) immediately followed by a letter has a space
    // so espeak-ng does not fuse tokens like "Style:clean" or "diagram,black".
    {
        let chars: Vec<char> = text.chars().collect();
        let mut spaced = String::with_capacity(text.len() + 8);
        for (idx, &c) in chars.iter().enumerate() {
            spaced.push(c);
            if matches!(c, ',' | ':' | ';')
                && chars.get(idx + 1).is_some_and(char::is_ascii_alphabetic)
            {
                spaced.push(' ');
            }
        }
        text = spaced;
    }
    while text.contains("  ") {
        text = text.replace("  ", " ");
    }
    text = text.replace(" ,", ",");
    if contains_cjk {
        // Collapse stray spaces directly between two CJK characters (common in PDFs/OCR/formatted EPUBs)
        // which otherwise cause ZipVoice to insert awkward word-by-word pauses.
        let chars: Vec<char> = text.chars().collect();
        let mut compacted = String::with_capacity(text.len());
        for (idx, &c) in chars.iter().enumerate() {
            if c == ' '
                && idx > 0
                && is_cjk_char(chars[idx - 1])
                && chars.get(idx + 1).is_some_and(|&next| is_cjk_char(next))
            {
                continue;
            }
            compacted.push(c);
        }
        text = compacted;
        let pairs = [
            ("，，", "，"),
            ("，,", "，"),
            (",，", "，"),
            ("：，", "："),
            ("。，", "。"),
            ("！，", "！"),
            ("？，", "？"),
            ("；，", "；"),
            ("，。", "。"),
            ("，！", "！"),
            ("，？", "？"),
            ("，；", "；"),
            ("，：", "："),
        ];
        let mut changed = true;
        while changed {
            changed = false;
            for (from, to) in pairs {
                if text.contains(from) {
                    text = text.replace(from, to);
                    changed = true;
                }
            }
        }
    } else {
        let pairs = [
            (",,", ","),
            (", ,", ","),
            (":,", ":"),
            (".,", "."),
            ("!,", "!"),
            ("?,", "?"),
            (";,", ";"),
            (",.", "."),
            (",!", "!"),
            (",?", "?"),
            (",;", ";"),
        ];
        let mut changed = true;
        while changed {
            changed = false;
            for (from, to) in pairs {
                if text.contains(from) {
                    text = text.replace(from, to);
                    changed = true;
                }
            }
        }
    }
    text.trim()
        .trim_start_matches(['，', ',', ' '])
        .to_string()
}

/// Normalize Chinese numbers, percentages, years, ranges and OOV book punctuation
/// so ZipVoice never hands Arabic digits to English espeak-ng or stalls on rare symbols.
pub(crate) fn normalize_tts_text(input: &str) -> String {
    let input = input.trim();
    let contains_cjk = has_cjk(input);
    let comma = if contains_cjk { "，" } else { ", " };
    let mut text = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    let mut previous = ' ';
    while let Some(c) = chars.next() {
        if matches!(c, '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{FEFF}') {
            continue;
        }
        let mapped = match c {
            '０'..='９' => char::from_u32(c as u32 - '０' as u32 + '0' as u32).unwrap_or(c),
            '％' => '%',
            '’' if previous.is_ascii_alphabetic()
                && chars.peek().is_some_and(char::is_ascii_alphabetic) =>
            {
                '\''
            }
            ch if ch.is_whitespace() => ' ',
            _ => c,
        };
        text.push(mapped);
        previous = mapped;
    }

    // Replace punctuation that ZipVoice's lexicon treats as OOV (which causes timing/buzz artifacts).
    let replacements = [
        ("……", comma),
        ("...", comma),
        ("…", comma),
        ("——", comma),
        ("――", comma),
        ("──", comma),
        ("—", comma),
        ("―", comma),
        ("–", comma),
        ("--", comma),
        ("『", ""),
        ("』", ""),
        ("「", ""),
        ("」", ""),
        ("《", ""),
        ("》", ""),
        ("【", ""),
        ("】", ""),
        ("〈", ""),
        ("〉", ""),
        ("〔", ""),
        ("〕", ""),
        ("[", ""),
        ("]", ""),
        ("（", comma),
        ("）", comma),
        ("(", comma),
        (")", comma),
        ("“", ""),
        ("”", ""),
        ("\"", ""),
        ("‘", ""),
        ("’", ""),
        ("·", ""),
        ("・", ""),
        ("•", ""),
        ("●", ""),
        ("※", ""),
        ("★", ""),
        ("☆", ""),
        ("◆", ""),
        ("◇", ""),
        ("■", ""),
        ("□", ""),
        ("▲", ""),
        ("△", ""),
        ("▶", ""),
        ("►", ""),
        ("*", ""),
    ];
    for (from, to) in replacements {
        text = text.replace(from, to);
    }
    if !contains_cjk {
        return cleanup_tts_punctuation(text, false);
    }

    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len() + 32);
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        // Currency prefix before a number: ¥100 / ￥200 / $50 / €80 / £30
        let currency_suffix = if matches!(c, '¥' | '￥' | '$' | '€' | '£')
            && i + 1 < chars.len()
            && chars[i + 1].is_ascii_digit()
        {
            i += 1;
            match c {
                '$' => Some("美元"),
                '€' => Some("欧元"),
                '£' => Some("英镑"),
                _ => Some("元"),
            }
        } else {
            None
        };

        // Leading negative sign before a number: -5℃ / -10% (but not a range like 3-5)
        if currency_suffix.is_none()
            && matches!(c, '-' | '－')
            && i + 1 < chars.len()
            && chars[i + 1].is_ascii_digit()
            && (i == 0
                || (!chars[i - 1].is_ascii_alphanumeric() && chars[i - 1] != '.'))
        {
            out.push('负');
            i += 1;
            continue;
        }

        if chars[i].is_ascii_digit() {
            let mut int_part = String::new();
            while i < chars.len() && chars[i].is_ascii_digit() {
                int_part.push(chars[i]);
                i += 1;
                // Consume thousands-separator commas like 1,000 or 1,234,567
                if i + 3 < chars.len()
                    && chars[i] == ','
                    && chars[i + 1].is_ascii_digit()
                    && chars[i + 2].is_ascii_digit()
                    && chars[i + 3].is_ascii_digit()
                    && !chars.get(i + 4).is_some_and(char::is_ascii_digit)
                {
                    i += 1;
                }
            }

            // Optional decimal part: e.g. 3.14 (not "4. 肌肉" list marker)
            let mut frac_part: Option<String> = None;
            if i + 1 < chars.len() && chars[i] == '.' && chars[i + 1].is_ascii_digit() {
                let f_start = i + 1;
                let mut j = f_start;
                while j < chars.len() && chars[j].is_ascii_digit() {
                    j += 1;
                }
                frac_part = Some(chars[f_start..j].iter().collect());
                i = j;
            }

            // Percentage: 35.5% -> 百分之三十五点五
            if i < chars.len() && chars[i] == '%' {
                out.push_str("百分之");
                out.push_str(&number_token_to_zh(&int_part, frac_part.as_deref(), None));
                i += 1;
                continue;
            }

            // Range: 3-5 / 3～10 / 3~10 -> 三到五 / 三到十
            if currency_suffix.is_none()
                && i + 1 < chars.len()
                && matches!(chars[i], '-' | '~' | '～' | '－')
                && chars[i + 1].is_ascii_digit()
            {
                out.push_str(&number_token_to_zh(&int_part, frac_part.as_deref(), None));
                out.push('到');
                i += 1;
                continue;
            }

            let next_char = chars.get(i).copied();
            out.push_str(&number_token_to_zh(
                &int_part,
                frac_part.as_deref(),
                next_char,
            ));

            if let Some(unit) = currency_suffix {
                if !matches!(next_char, Some('元' | '块' | '美' | '欧' | '英' | '刀' | '万' | '亿')) {
                    out.push_str(unit);
                }
            } else if next_char == Some('℃') {
                out.push_str("摄氏度");
                i += 1;
            } else if next_char == Some('℉') {
                out.push_str("华氏度");
                i += 1;
            } else if next_char == Some('°') && chars.get(i + 1).is_some_and(|ch| matches!(ch, 'C' | 'c')) {
                out.push_str("摄氏度");
                i += 2;
            } else if next_char == Some('°') && chars.get(i + 1).is_some_and(|ch| matches!(ch, 'F' | 'f')) {
                out.push_str("华氏度");
                i += 2;
            } else if next_char == Some('.') {
                // Strip heading-numbering dot like "4.肌肉" -> "四，肌肉"
                out.push('，');
                i += 1;
            }
        } else {
            out.push(c);
            i += 1;
        }
    }
    cleanup_tts_punctuation(out, true)
}

pub(super) fn is_sentence_end(text: &[char], index: usize) -> bool {
    let c = text[index];
    if c != '.' {
        return matches!(c, '。' | '！' | '？' | '!' | '?');
    }
    if text.get(index + 1).is_some_and(|next| !next.is_whitespace()) {
        return false;
    }
    let mut start = index;
    while start > 0 && text[start - 1].is_ascii_alphabetic() {
        start -= 1;
    }
    let preceding_word: String = text[start..index].iter().collect();
    preceding_word.len() != 1
        && !matches!(
            preceding_word.to_ascii_lowercase().as_str(),
            "mr" | "mrs" | "ms" | "dr" | "st" | "prof" | "vs"
        )
}

pub(super) fn is_latin_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '\'' | '-' | '_' | '.')
}

pub(super) fn char_clause_weight(c: char) -> usize {
    if is_cjk_char(c) {
        37
    } else if c.is_whitespace() {
        2
    } else {
        8
    }
}

/// Keep clauses short enough for ZipVoice to render cleanly. Uses a weighted
/// syllable budget (desktop: pure Chinese ~38 chars, pure English ~140 chars;
/// mobile: ~20 Chinese chars / ~74 English chars to cap flow-matching attention
/// peak RAM and avoid iOS Jetsam OOM kills).
#[cfg_attr(any(target_os = "ios", target_os = "android"), allow(dead_code))]
pub(super) fn split_for_zipvoice(text: &str) -> Vec<(String, usize)> {
    split_for_zipvoice_with_budget(text, 1_400, 560)
}

#[cfg(any(target_os = "ios", target_os = "android", test))]
pub(super) fn split_for_zipvoice_mobile(text: &str) -> Vec<(String, usize)> {
    split_for_zipvoice_with_budget(text, 740, 320)
}

fn split_for_zipvoice_with_budget(
    text: &str,
    max_clause_weight: usize,
    min_clause_weight: usize,
) -> Vec<(String, usize)> {
    const MIN_TAIL_WEIGHT: usize = 210;

    let chars: Vec<char> = text.trim().chars().collect();
    let mut remaining = chars.as_slice();
    let mut chunks = Vec::new();
    let mut prefix_weights = Vec::with_capacity(remaining.len() + 1);
    loop {
        prefix_weights.clear();
        prefix_weights.push(0usize);
        let mut total_weight = 0usize;
        for &ch in remaining {
            total_weight += char_clause_weight(ch);
            prefix_weights.push(total_weight);
        }
        if total_weight <= max_clause_weight {
            break;
        }

        let max_clause_chars = (1..=remaining.len())
            .rfind(|&idx| prefix_weights[idx] <= max_clause_weight)
            .unwrap_or(1);
        let min_clause_chars = (0..max_clause_chars)
            .find(|&idx| prefix_weights[idx] >= min_clause_weight)
            .unwrap_or(max_clause_chars);

        let sentence_end = (0..max_clause_chars)
            .rfind(|&index| is_sentence_end(remaining, index));
        let clause_end = (min_clause_chars..max_clause_chars)
            .rfind(|&index| matches!(remaining[index], '，' | ',' | '：' | ':' | '、' | '；' | ';'));
        let (end, gap_ms) = if let Some(index) = sentence_end {
            (index + 1, 160)
        } else if let Some(index) = clause_end {
            (index + 1, 85)
        } else {
            // Do not strand a short tail just to fill the preceding clause.
            let tail_limit = (1..=max_clause_chars)
                .rfind(|&idx| total_weight - prefix_weights[idx] >= MIN_TAIL_WEIGHT)
                .unwrap_or(max_clause_chars);
            let limit = max_clause_chars.min(tail_limit).max(1);
            let is_word_boundary = |&index: &usize| {
                !is_latin_word_char(remaining[index - 1])
                    || !is_latin_word_char(remaining[index])
            };
            let end = (1..=limit)
                .rfind(is_word_boundary)
                .or_else(|| {
                    // Allow an unusually long word a little room before falling back
                    // to a forced cut for unbroken strings like URLs.
                    (limit + 1..remaining.len().min(max_clause_chars + 18))
                        .find(is_word_boundary)
                })
                .unwrap_or(limit);
            (end, 35)
        };
        let clause: String = remaining[..end].iter().collect();
        if clause.chars().any(char::is_alphanumeric) {
            chunks.push((clause.trim().to_string(), gap_ms));
        }
        remaining = &remaining[end..];
        while remaining.first().is_some_and(|c| c.is_whitespace()) {
            remaining = &remaining[1..];
        }
    }
    if remaining.iter().any(|c| c.is_alphanumeric()) {
        chunks.push((remaining.iter().collect(), 0));
    }
    if chunks.is_empty() {
        vec![(text.to_string(), 0)]
    } else {
        chunks
    }
}

