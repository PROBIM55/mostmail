//! Read just the selected worksheet. Never construct a dense range from a
//! workbook dimension, or reserve memory from an untrusted uniqueCount.
use super::{AttachmentPreview, MAX_COLS, MAX_ROWS, SheetPreview, xml_entity};
use quick_xml::events::{BytesStart, Event};
use std::collections::HashMap;
use std::io::{BufReader, Read, Seek};
use zip::ZipArchive;

const MAX_TABS: usize = 128;
const MAX_CHARS: usize = 2_000_000;
const MAX_CELL: usize = 4096;
const MIB: u64 = 1024 * 1024;

fn attr(e: &BytesStart, name: &[u8]) -> Option<String> {
    let val = super::attr_val(e, name)?;
    Some(quick_xml::escape::unescape(&val).ok()?.into_owned())
}

fn xml<R: Read + Seek>(
    zip: &mut ZipArchive<R>,
    path: &str,
    limit: u64,
    mut event: impl FnMut(Event<'_>) -> bool,
) -> Option<bool> {
    let entry = zip.by_name(path).ok()?;
    let clipped = entry.size() > limit;
    let mut reader = quick_xml::Reader::from_reader(BufReader::new(entry.take(limit)));
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Eof) => return Some(!clipped),
            Ok(Event::DocType(_)) => return None,
            Ok(e) => {
                if !event(e) {
                    return Some(false);
                }
            }
            Err(_) if clipped => return Some(false),
            Err(_) => return None,
        }
        buf.clear();
    }
}

fn address(s: &str) -> Option<(usize, usize)> {
    let mut col = 0usize;
    let mut i = 0;
    for ch in s.bytes().take_while(u8::is_ascii_alphabetic) {
        col = col
            .checked_mul(26)?
            .checked_add((ch.to_ascii_uppercase() - b'A' + 1) as usize)?;
        i += 1;
    }
    Some((
        s[i..].parse::<usize>().ok()?.checked_sub(1)?,
        col.checked_sub(1)?,
    ))
}

struct Grid {
    sheet: SheetPreview,
    remaining: usize,
}
impl Grid {
    fn new(name: &str) -> Self {
        Self {
            sheet: SheetPreview {
                name: name.to_owned(),
                rows: vec![],
                truncated: false,
            },
            remaining: MAX_CHARS,
        }
    }
    fn put(&mut self, r: usize, c: usize, mut value: String) -> bool {
        if r >= MAX_ROWS || c >= MAX_COLS || self.remaining == 0 {
            self.sheet.truncated = true;
            return r < MAX_ROWS && self.remaining != 0;
        }
        let limit = self.remaining.min(MAX_CELL);
        if value.len() > limit {
            let mut end = limit;
            while !value.is_char_boundary(end) {
                end -= 1;
            }
            value.truncate(end);
            value.push('…');
            self.sheet.truncated = true;
        }
        self.remaining = self.remaining.saturating_sub(value.len());
        if self.sheet.rows.len() <= r {
            self.sheet.rows.resize_with(r + 1, Vec::new);
        }
        let row = &mut self.sheet.rows[r];
        if row.len() <= c {
            row.resize_with(c + 1, String::new);
        }
        row[c] = value;
        true
    }
}

fn date(value: calamine::ExcelDateTime) -> String {
    let (y, m, d, h, min, s, _) = value.to_ymd_hms_milli();
    if value.as_f64() < 1.0 {
        return format!("{h:02}:{min:02}:{s:02}");
    }
    let mut out = format!("{d:02}.{m:02}.{y:04}");
    if (h, min, s) != (0, 0, 0) {
        out.push_str(&format!(" {h:02}:{min:02}:{s:02}"));
    }
    out
}

// Ignore quoted labels, literals and bracketed locale IDs in custom date masks.
fn custom_format(code: &str) -> Option<usize> {
    let mut escaped = false;
    let mut quote = false;
    let mut bracket = false;
    let mut mask = String::new();
    for ch in code.to_lowercase().chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '"' {
            quote = !quote;
            continue;
        }
        if quote {
            continue;
        }
        match ch {
            '\\' | '_' | '*' => escaped = true,
            '[' => bracket = true,
            ']' => bracket = false,
            _ if bracket => (),
            ';' => break,
            _ => mask.push(ch),
        }
    }
    if mask.contains(['y', 'd', 'г', 'д']) || mask.contains("h:") || mask.contains("ч:") {
        Some(14)
    } else {
        None
    }
}

fn numeric(raw: &str, format: usize, epoch: bool) -> String {
    let Ok(x) = raw.parse::<f64>() else {
        return raw.into();
    };
    match format {
        9 => format!("{:.0}%", x * 100.0),
        10 => format!("{:.2}%", x * 100.0),
        14..=22 | 45 | 47 if (0.0..2958466.0).contains(&x) => date(calamine::ExcelDateTime::new(
            x,
            calamine::ExcelDateTimeType::DateTime,
            epoch,
        )),
        _ => raw.into(),
    }
}

pub(super) fn xlsx<R: Read + Seek>(file: R, index: usize) -> Option<AttachmentPreview> {
    let mut zip = ZipArchive::new(file).ok()?;
    let mut rels = HashMap::new();
    xml(&mut zip, "xl/_rels/workbook.xml.rels", 2 * MIB, |event| {
        if let Event::Start(e) | Event::Empty(e) = event
            && e.local_name().as_ref() == b"Relationship"
            && let (Some(id), Some(target)) = (attr(&e, b"Id"), attr(&e, b"Target"))
        {
            let target = target.trim_start_matches('/');
            let path = if target.starts_with("xl/") {
                target.into()
            } else {
                format!("xl/{target}")
            };
            if path.starts_with("xl/worksheets/") && !path.contains("..") {
                rels.insert(id, path);
            }
        }
        true
    })?;
    let mut names = Vec::new();
    let mut paths = Vec::new();
    let mut epoch = false;
    let complete = xml(&mut zip, "xl/workbook.xml", 4 * MIB, |event| {
        if let Event::Start(e) | Event::Empty(e) = event {
            if e.local_name().as_ref() == b"workbookPr" {
                epoch = matches!(attr(&e, b"date1904").as_deref(), Some("1" | "true"));
            }
            if e.local_name().as_ref() == b"sheet"
                && let Some(path) = attr(&e, b"id").and_then(|id| rels.get(&id))
            {
                if names.len() == MAX_TABS {
                    return false;
                }
                names.push(attr(&e, b"name").unwrap_or_default());
                paths.push(path.clone());
            }
        }
        true
    })?;
    let mut formats = Vec::new();
    let mut custom = HashMap::new();
    let mut styles = false;
    xml(&mut zip, "xl/styles.xml", 4 * MIB, |event| {
        match event {
            Event::Start(e) if e.local_name().as_ref() == b"cellXfs" => styles = true,
            Event::End(e) if e.local_name().as_ref() == b"cellXfs" => styles = false,
            Event::Start(e) | Event::Empty(e) if e.local_name().as_ref() == b"numFmt" => {
                if let Some(id) = attr(&e, b"numFmtId").and_then(|n| n.parse::<usize>().ok())
                    && let Some(fmt) = attr(&e, b"formatCode").and_then(|code| custom_format(&code))
                {
                    custom.insert(id, fmt);
                }
            }
            Event::Start(e) | Event::Empty(e) if styles && e.local_name().as_ref() == b"xf" => {
                formats.push(
                    attr(&e, b"numFmtId")
                        .and_then(|n| n.parse().ok())
                        .map(|id| custom.get(&id).copied().unwrap_or(id))
                        .unwrap_or(0usize),
                )
            }
            _ => {}
        }
        true
    });
    let mut grid = Grid::new(names.get(index)?);
    let mut row = 0usize;
    let mut col = 0usize;
    let mut ty = String::new();
    let mut format = 0;
    let mut value = String::new();
    let mut text = false;
    let mut inside = false;
    let mut shared: HashMap<usize, Vec<(usize, usize)>> = HashMap::new();
    let done = xml(&mut zip, paths.get(index)?, 16 * MIB, |event| {
        match event {
            Event::Empty(e) if e.local_name().as_ref() == b"row" => {
                row = attr(&e, b"r")
                    .and_then(|n| n.parse().ok())
                    .unwrap_or_else(|| row.saturating_add(1));
                col = 0;
            }
            Event::Start(e) if e.local_name().as_ref() == b"row" => {
                row = attr(&e, b"r")
                    .and_then(|n| n.parse::<usize>().ok()?.checked_sub(1))
                    .unwrap_or(row);
                col = 0;
                if row >= MAX_ROWS {
                    return false;
                }
            }
            Event::End(e) if e.local_name().as_ref() == b"row" => row = row.saturating_add(1),
            Event::Empty(e) if e.local_name().as_ref() == b"c" => {
                if let Some(pos) = attr(&e, b"r").and_then(|s| address(&s)) {
                    (row, col) = pos;
                }
                col = col.saturating_add(1);
            }
            Event::Start(e) if e.local_name().as_ref() == b"c" => {
                if let Some(pos) = attr(&e, b"r").and_then(|s| address(&s)) {
                    (row, col) = pos;
                }
                if row >= MAX_ROWS {
                    return false;
                }
                inside = true;
                value.clear();
                ty = attr(&e, b"t").unwrap_or_default();
                format = attr(&e, b"s")
                    .and_then(|n| n.parse::<usize>().ok())
                    .and_then(|i| formats.get(i).copied())
                    .unwrap_or(0);
            }
            Event::Start(e) if inside && matches!(e.local_name().as_ref(), b"v" | b"t") => {
                text = true
            }
            Event::End(e) if matches!(e.local_name().as_ref(), b"v" | b"t") => text = false,
            Event::Text(t) if text => {
                if let Ok(s) = t.decode() {
                    value.push_str(&s);
                }
            }
            Event::GeneralRef(r) if text => {
                if let Some(s) = xml_entity(&r) {
                    value.push_str(&s);
                }
            }
            Event::End(e) if e.local_name().as_ref() == b"c" => {
                inside = false;
                if col >= MAX_COLS {
                    grid.sheet.truncated = true;
                } else if !value.is_empty() {
                    let display = match ty.as_str() {
                        "s" => {
                            if let Ok(id) = value.parse::<usize>() {
                                shared.entry(id).or_default().push((row, col));
                            }
                            "…".to_owned()
                        }
                        "b" => {
                            if value == "1" {
                                "TRUE".into()
                            } else {
                                "FALSE".into()
                            }
                        }
                        "" | "n" => numeric(&value, format, epoch),
                        _ => std::mem::take(&mut value),
                    };
                    if !grid.put(row, col, display) {
                        return false;
                    }
                }
                col = col.saturating_add(1);
            }
            _ => {}
        }
        true
    })?;
    grid.sheet.truncated |= !done;
    if !shared.is_empty() {
        let mut id = 0;
        let mut current = String::new();
        let mut capture = false;
        xml(&mut zip, "xl/sharedStrings.xml", 32 * MIB, |event| {
            match event {
                Event::Start(e) if e.local_name().as_ref() == b"t" => {
                    capture = shared.contains_key(&id)
                }
                Event::End(e) if e.local_name().as_ref() == b"t" => capture = false,
                Event::Text(t) if capture && current.len() <= MAX_CELL => {
                    if let Ok(s) = t.decode() {
                        current.extend(s.chars().take(MAX_CELL + 1));
                    }
                }
                Event::GeneralRef(r) if capture && current.len() <= MAX_CELL => {
                    if let Some(s) = xml_entity(&r) {
                        current.push_str(&s);
                    }
                }
                Event::End(e) if e.local_name().as_ref() == b"si" => {
                    if let Some(coords) = shared.remove(&id) {
                        for (r, c) in coords {
                            if !grid.put(r, c, current.clone()) {
                                return false;
                            }
                        }
                    }
                    id += 1;
                    current.clear();
                    if shared.is_empty() {
                        return false;
                    }
                }
                Event::Empty(e) if e.local_name().as_ref() == b"si" => {
                    if let Some(coords) = shared.remove(&id) {
                        for (r, c) in coords {
                            if !grid.put(r, c, String::new()) {
                                return false;
                            }
                        }
                    }
                    id += 1;
                    current.clear();
                    if shared.is_empty() {
                        return false;
                    }
                }
                _ => {}
            }
            true
        });
        grid.sheet.truncated |= !shared.is_empty();
    }
    Some(AttachmentPreview::Workbook {
        names,
        sheet: grid.sheet,
        index,
        limited: !complete,
    })
}

pub(super) fn xlsb<R: Read + Seek>(mut file: R, index: usize) -> Option<AttachmentPreview> {
    use calamine::{DataRef, Reader, Xlsb};
    // Calamine materializes global BIFF12 tables before opening its cell iterator.
    {
        let mut zip = ZipArchive::new(&mut file).ok()?;
        let mut budget = 32 * MIB;
        if zip.len() > 16384 {
            return None;
        }
        for i in 0..zip.len() {
            let entry = zip.by_index_raw(i).ok()?;
            let name = entry.name().ok()?.to_ascii_lowercase();
            if name.starts_with("xl/worksheets/") || name.starts_with("xl/media/") {
                continue;
            }
            if entry.size() > budget {
                return Some(super::too_large());
            }
            budget -= entry.size();
        }
    }
    file.rewind().ok()?;
    let mut wb = Xlsb::new(file).ok()?;
    let mut names = wb.sheet_names();
    let limited = names.len() > MAX_TABS;
    names.truncate(MAX_TABS);
    let name = names.get(index)?;
    let mut grid = Grid::new(name);
    let mut cells = wb.worksheet_cells_reader(name).ok()?;
    while let Some(cell) = cells.next_cell().ok()? {
        let (r, c) = cell.get_position();
        let value = match cell.get_value() {
            DataRef::DateTime(v) if v.is_datetime() => date(*v),
            x => calamine::Data::from(x.clone()).to_string(),
        };
        if !grid.put(r as usize, c as usize, value) {
            break;
        }
    }
    Some(AttachmentPreview::Workbook {
        names,
        sheet: grid.sheet,
        index,
        limited,
    })
}
