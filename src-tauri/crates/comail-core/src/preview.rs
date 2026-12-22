//! Safe in-app attachment previews. Documents are converted to inert data
//! (sanitized HTML, plain text, cell grids) on the Rust side so the webview
//! never runs embedded document scripts. PDF and IFC use a separate binary
//! response after explicit selection, without base64 or JSON copies.

use base64::Engine;
use serde::Serialize;
use std::io::{Cursor, Read};
use std::path::Path;

pub(crate) mod archive;
mod workbook;

/// Default limit for formats that must be materialised in memory.
pub const MAX_PREVIEW_BYTES: usize = 25 * 1024 * 1024;
const STREAM_BYTES: usize = 128 * 1024 * 1024;
/// Cap on plain-text previews (chars) so a giant log can't stall the UI.
const MAX_TEXT_CHARS: usize = 200_000;
const MAX_SHEETS: usize = 20;
const MAX_ROWS: usize = 1_000;
const MAX_COLS: usize = 64;
const MAX_SLIDES: usize = 200;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetPreview {
    pub name: String,
    pub rows: Vec<Vec<String>>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlidePreview {
    pub lines: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AttachmentPreview {
    Archive {
        entries: Vec<archive::Member>,
        skipped: usize,
    },
    /// Raster/vector image, delivered as a data URI (rendered in an <img>,
    /// where SVG scripts never execute).
    Image {
        data_uri: String,
    },
    /// PDF bytes; the frontend rasterizes pages with bundled pdf.js.
    Pdf {
        base64: String,
    },
    /// Binary IPC avoids constructing a large base64 string in React.
    PdfFile,
    Ifc,
    /// Ammonia-sanitized HTML (docx, markdown, html attachments), rendered
    /// inside the same sandboxed iframe used for email bodies.
    Html {
        html: String,
    },
    /// Spreadsheet / CSV cell grid.
    Sheet {
        sheets: Vec<SheetPreview>,
    },
    Workbook {
        names: Vec<String>,
        sheet: SheetPreview,
        index: usize,
        limited: bool,
    },
    /// Slide-deck text extraction.
    Slides {
        slides: Vec<SlidePreview>,
    },
    /// Plain text / source code.
    Text {
        text: String,
        truncated: bool,
    },
    /// Not previewable in-app; the UI offers "open externally".
    Unsupported {
        reason: String,
    },
}

fn kind(filename: Option<&str>, mime: Option<&str>) -> Format {
    let ext = filename
        .and_then(|f| f.rsplit_once('.'))
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    format_of(&ext, &mime.unwrap_or_default().to_ascii_lowercase())
}

pub fn file_limit(filename: Option<&str>, mime: Option<&str>) -> usize {
    if archive::supports(filename, mime) {
        return STREAM_BYTES;
    }
    match kind(filename, mime) {
        Format::Xlsx | Format::Xlsb | Format::Csv(_) | Format::Ifc(_) | Format::Pdf => STREAM_BYTES,
        Format::Docx | Format::Pptx | Format::OpenText(_) => 64 * 1024 * 1024,
        _ => MAX_PREVIEW_BYTES,
    }
}

fn too_large() -> AttachmentPreview {
    AttachmentPreview::Unsupported {
        reason: "too_large".into(),
    }
}

pub fn binary_kind(filename: Option<&str>, mime: Option<&str>) -> Option<AttachmentPreview> {
    match kind(filename, mime) {
        Format::Ifc(_) => Some(AttachmentPreview::Ifc),
        Format::Pdf => Some(AttachmentPreview::PdfFile),
        _ => None,
    }
}

fn read_limited(reader: impl Read, limit: usize) -> Option<Vec<u8>> {
    let mut buf = Vec::new();
    reader.take(limit as u64 + 1).read_to_end(&mut buf).ok()?;
    (buf.len() <= limit).then_some(buf)
}

pub fn binary_file(path: &Path, filename: Option<&str>, mime: Option<&str>) -> Option<Vec<u8>> {
    let file = std::fs::File::open(path).ok()?;
    if file.metadata().ok()?.len() > STREAM_BYTES as u64 {
        return None;
    }
    binary_reader(file, filename, mime)
}

fn binary_reader(
    file: impl Read + std::io::Seek,
    filename: Option<&str>,
    mime: Option<&str>,
) -> Option<Vec<u8>> {
    match kind(filename, mime) {
        Format::Ifc(true) => {
            let mut zip = zip::ZipArchive::new(file).ok()?;
            let index = zip
                .file_names()
                .position(|name| name.is_ok_and(|n| n.to_ascii_lowercase().ends_with(".ifc")))?;
            let entry = zip.by_index(index).ok()?;
            if entry.size() > STREAM_BYTES as u64 {
                return None;
            }
            read_limited(entry, STREAM_BYTES)
        }
        Format::Ifc(false) | Format::Pdf => read_limited(file, STREAM_BYTES),
        _ => None,
    }
}

pub fn file_preview(
    path: &Path,
    filename: Option<&str>,
    mime: Option<&str>,
    index: usize,
) -> AttachmentPreview {
    let limit = file_limit(filename, mime);
    let Ok(file) = std::fs::File::open(path) else {
        return unsupported_parse("missing cache file");
    };
    if file.metadata().map_or(true, |m| m.len() > limit as u64) {
        return too_large();
    }
    if archive::supports(filename, mime) {
        return archive::list(file, filename, mime).unwrap_or_else(|| {
            AttachmentPreview::Unsupported {
                reason: "archive_error".into(),
            }
        });
    }
    let size = file.metadata().map_or(0, |m| m.len());
    preview_reader(file, filename, mime, index, size)
}

fn preview_reader(
    file: impl Read + std::io::Seek,
    filename: Option<&str>,
    mime: Option<&str>,
    index: usize,
    size: u64,
) -> AttachmentPreview {
    let limit = file_limit(filename, mime);
    if size > limit as u64 {
        return too_large();
    }
    match kind(filename, mime) {
        Format::Xlsx => {
            workbook::xlsx(file, index).unwrap_or_else(|| unsupported_parse("invalid workbook"))
        }
        Format::Xlsb => workbook::xlsb(file, index)
            .unwrap_or_else(|| unsupported_parse("invalid binary workbook")),
        Format::Csv(delim) => {
            let Some(bytes) = read_limited(file.take(8 * 1024 * 1024), 8 * 1024 * 1024) else {
                return unsupported_parse("unreadable CSV");
            };
            csv_prefix(&bytes, delim, size > bytes.len() as u64)
        }
        _ => match read_limited(file, limit) {
            Some(bytes) => build_preview(&bytes, filename, mime),
            None => too_large(),
        },
    }
}

/// Build a preview from raw attachment bytes. Never fails: anything we can't
/// parse degrades to `Unsupported` so the UI can fall back to the OS opener.
pub fn build_preview(
    bytes: &[u8],
    filename: Option<&str>,
    mime: Option<&str>,
) -> AttachmentPreview {
    if bytes.len() > file_limit(filename, mime) {
        return AttachmentPreview::Unsupported {
            reason: "too_large".into(),
        };
    }
    let ext = filename
        .and_then(|f| f.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()))
        .unwrap_or_default();
    let mime = mime.unwrap_or("").to_ascii_lowercase();

    match format_of(&ext, &mime) {
        Format::Image(img_mime) => AttachmentPreview::Image {
            data_uri: format!(
                "data:{};base64,{}",
                img_mime,
                base64::engine::general_purpose::STANDARD.encode(bytes)
            ),
        },
        Format::Pdf => AttachmentPreview::Pdf {
            base64: base64::engine::general_purpose::STANDARD.encode(bytes),
        },
        Format::Docx => docx_preview(bytes),
        Format::Pptx => pptx_preview(bytes),
        Format::OpenText(slides) => open_text_preview(bytes, slides),
        Format::Ifc(_) => AttachmentPreview::Ifc,
        Format::Xlsx => workbook::xlsx(Cursor::new(bytes), 0)
            .unwrap_or_else(|| unsupported_parse("invalid workbook")),
        Format::Xlsb => workbook::xlsb(Cursor::new(bytes), 0)
            .unwrap_or_else(|| unsupported_parse("invalid binary workbook")),
        Format::Sheet => sheet_preview(bytes),
        Format::Csv(delim) => csv_preview(bytes, delim),
        Format::Markdown => markdown_preview(bytes),
        Format::Html => AttachmentPreview::Html {
            html: crate::mime::sanitize_html(&String::from_utf8_lossy(bytes)),
        },
        Format::Text => text_preview(bytes),
        Format::Unknown => {
            // Heuristic: bytes that decode as valid UTF-8 without control
            // garbage still make a useful text preview (README, LICENSE, ...).
            match std::str::from_utf8(bytes) {
                Ok(s) if !looks_binary(s) => text_preview(bytes),
                _ => AttachmentPreview::Unsupported {
                    reason: "unsupported_type".into(),
                },
            }
        }
    }
}

enum Format {
    Image(&'static str),
    Pdf,
    Docx,
    Pptx,
    OpenText(bool),
    Ifc(bool),
    Xlsx,
    Xlsb,
    Sheet,
    Csv(u8),
    Markdown,
    Html,
    Text,
    Unknown,
}

fn format_of(ext: &str, mime: &str) -> Format {
    match ext {
        "png" => return Format::Image("image/png"),
        "jpg" | "jpeg" => return Format::Image("image/jpeg"),
        "gif" => return Format::Image("image/gif"),
        "webp" => return Format::Image("image/webp"),
        "bmp" => return Format::Image("image/bmp"),
        "svg" => return Format::Image("image/svg+xml"),
        "ico" => return Format::Image("image/x-icon"),
        "avif" => return Format::Image("image/avif"),
        "pdf" => return Format::Pdf,
        "docx" | "docm" | "dotx" => return Format::Docx,
        "pptx" | "ppsx" | "pptm" | "ppsm" => return Format::Pptx,
        "odt" => return Format::OpenText(false),
        "odp" => return Format::OpenText(true),
        "ifc" => return Format::Ifc(false),
        "ifczip" => return Format::Ifc(true),
        "xlsx" | "xlsm" | "xltx" | "xltm" => return Format::Xlsx,
        "xlsb" => return Format::Xlsb,
        "xls" | "ods" => return Format::Sheet,
        "csv" => return Format::Csv(b','),
        "tsv" => return Format::Csv(b'\t'),
        "md" | "markdown" => return Format::Markdown,
        "html" | "htm" => return Format::Html,
        "txt" | "log" | "json" | "xml" | "yaml" | "yml" | "toml" | "ini" | "cfg" | "conf"
        | "rs" | "py" | "js" | "ts" | "tsx" | "jsx" | "java" | "c" | "cpp" | "h" | "hpp" | "go"
        | "rb" | "sh" | "css" | "sql" | "diff" | "patch" | "ics" | "eml" => return Format::Text,
        _ => {}
    }
    // No (known) extension - fall back to the declared MIME type.
    if let Some(rest) = mime.strip_prefix("image/") {
        // Only image types browsers render; anything else stays unsupported.
        if matches!(
            rest,
            "png" | "jpeg" | "gif" | "webp" | "bmp" | "svg+xml" | "x-icon" | "avif"
        ) {
            return Format::Image(match rest {
                "png" => "image/png",
                "jpeg" => "image/jpeg",
                "gif" => "image/gif",
                "webp" => "image/webp",
                "bmp" => "image/bmp",
                "svg+xml" => "image/svg+xml",
                "x-icon" => "image/x-icon",
                _ => "image/avif",
            });
        }
        return Format::Unknown;
    }
    match mime {
        "application/pdf" => Format::Pdf,
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => Format::Docx,
        "application/vnd.openxmlformats-officedocument.presentationml.presentation" => Format::Pptx,
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" => Format::Xlsx,
        "application/vnd.oasis.opendocument.text" => Format::OpenText(false),
        "application/vnd.oasis.opendocument.presentation" => Format::OpenText(true),
        "application/x-step-ifc" | "application/ifc" => Format::Ifc(false),
        "application/vnd.ms-excel" | "application/vnd.oasis.opendocument.spreadsheet" => {
            Format::Sheet
        }
        "text/csv" => Format::Csv(b','),
        "text/tab-separated-values" => Format::Csv(b'\t'),
        "text/markdown" => Format::Markdown,
        "text/html" => Format::Html,
        m if m.starts_with("text/") => Format::Text,
        "application/json" | "application/xml" => Format::Text,
        _ => Format::Unknown,
    }
}

fn looks_binary(s: &str) -> bool {
    s.chars()
        .take(4096)
        .any(|c| c.is_control() && c != '\n' && c != '\r' && c != '\t')
}

fn text_preview(bytes: &[u8]) -> AttachmentPreview {
    let s = String::from_utf8_lossy(bytes);
    let truncated = s.chars().count() > MAX_TEXT_CHARS;
    AttachmentPreview::Text {
        text: s.chars().take(MAX_TEXT_CHARS).collect(),
        truncated,
    }
}

fn markdown_preview(bytes: &[u8]) -> AttachmentPreview {
    let src: String = String::from_utf8_lossy(bytes)
        .chars()
        .take(MAX_TEXT_CHARS)
        .collect();
    let mut opts = pulldown_cmark::Options::empty();
    opts.insert(pulldown_cmark::Options::ENABLE_TABLES);
    opts.insert(pulldown_cmark::Options::ENABLE_STRIKETHROUGH);
    opts.insert(pulldown_cmark::Options::ENABLE_TASKLISTS);
    let parser = pulldown_cmark::Parser::new_ext(&src, opts);
    let mut html = String::new();
    pulldown_cmark::html::push_html(&mut html, parser);
    AttachmentPreview::Html {
        html: crate::mime::sanitize_html(&html),
    }
}

fn csv_preview(bytes: &[u8], delim: u8) -> AttachmentPreview {
    csv_prefix(bytes, delim, false)
}

fn csv_prefix(bytes: &[u8], delim: u8, partial: bool) -> AttachmentPreview {
    use mail_parser::decoders::charsets::map::charset_decoder;
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    let decoded;
    let bytes = if bytes.starts_with(b"\xff\xfe") || bytes.starts_with(b"\xfe\xff") {
        decoded = charset_decoder(b"utf-16").unwrap()(bytes);
        decoded.trim_start_matches('\u{feff}').as_bytes()
    } else if let Err(e) = std::str::from_utf8(bytes) {
        if partial && e.error_len().is_none() {
            &bytes[..e.valid_up_to()]
        } else {
            decoded = charset_decoder(b"windows-1251").unwrap()(bytes);
            decoded.as_bytes()
        }
    } else {
        bytes
    };
    let first = bytes.split(|b| *b == b'\n').next().unwrap_or_default();
    let count = |ch| first.iter().filter(|&&b| b == ch).count();
    let delim = if delim == b',' && count(b'\t') > count(b',').max(count(b';')) {
        b'\t'
    } else if delim == b',' && count(b';') > count(b',') {
        b';'
    } else {
        delim
    };
    let mut rdr = csv::ReaderBuilder::new()
        .delimiter(delim)
        .has_headers(false)
        .flexible(true)
        .from_reader(bytes);
    let mut rows = Vec::new();
    let mut truncated = partial;
    for rec in rdr.records() {
        let Ok(rec) = rec else {
            truncated = true;
            break;
        };
        if rows.len() >= MAX_ROWS {
            truncated = true;
            break;
        }
        if rec.len() > MAX_COLS {
            truncated = true;
        }
        rows.push(
            rec.iter()
                .take(MAX_COLS)
                .map(|c| {
                    truncated |= c.len() > 4096;
                    c.chars().take(4096).collect()
                })
                .collect(),
        );
    }
    AttachmentPreview::Sheet {
        sheets: vec![SheetPreview {
            name: String::new(),
            rows,
            truncated,
        }],
    }
}

fn sheet_preview(bytes: &[u8]) -> AttachmentPreview {
    let cursor = Cursor::new(bytes.to_vec());
    let mut workbook = match calamine::open_workbook_auto_from_rs(cursor) {
        Ok(wb) => wb,
        Err(e) => return unsupported_parse(&e.to_string()),
    };
    use calamine::Reader;
    let names: Vec<String> = workbook.sheet_names().to_vec();
    let mut sheets = Vec::new();
    for name in names.into_iter().take(MAX_SHEETS) {
        let Ok(range) = workbook.worksheet_range(&name) else {
            continue;
        };
        let mut rows = Vec::new();
        let mut truncated = false;
        for row in range.rows() {
            if rows.len() >= MAX_ROWS {
                truncated = true;
                break;
            }
            if row.len() > MAX_COLS {
                truncated = true;
            }
            rows.push(
                row.iter()
                    .take(MAX_COLS)
                    .map(|c| match c {
                        calamine::Data::Empty => String::new(),
                        other => other.to_string(),
                    })
                    .collect(),
            );
        }
        sheets.push(SheetPreview {
            name,
            rows,
            truncated,
        });
    }
    if sheets.is_empty() {
        return unsupported_parse("no sheets");
    }
    AttachmentPreview::Sheet { sheets }
}

/// OpenDocument text and slide outlines. Never execute embedded objects.
fn open_text_preview(bytes: &[u8], slides: bool) -> AttachmentPreview {
    use quick_xml::events::Event;
    let Some(data) = read_zip_entry(bytes, "content.xml") else {
        return unsupported_parse("missing content.xml");
    };
    let mut reader = quick_xml::Reader::from_reader(data.as_slice());
    let mut pages: Vec<SlidePreview> = vec![];
    let mut text = String::new();
    let mut html = String::new();
    let mut inside = false;
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) if slides && e.local_name().as_ref() == b"page" => {
                if pages.len() >= MAX_SLIDES {
                    break;
                }
                pages.push(SlidePreview { lines: vec![] });
            }
            Ok(Event::Start(e)) if matches!(e.local_name().as_ref(), b"p" | b"h") => {
                inside = true;
                text.clear();
            }
            Ok(Event::Empty(e))
                if inside && matches!(e.local_name().as_ref(), b"s" | b"tab" | b"line-break") =>
            {
                text.push(' ')
            }
            Ok(Event::Text(t)) if inside => {
                if let Ok(s) = t.decode() {
                    text.push_str(&s);
                }
            }
            Ok(Event::GeneralRef(r)) if inside => {
                if let Some(s) = xml_entity(&r) {
                    text.push_str(&s);
                }
            }
            Ok(Event::End(e)) if inside && matches!(e.local_name().as_ref(), b"p" | b"h") => {
                inside = false;
                if let Some(page) = pages.last_mut() {
                    page.lines.push(std::mem::take(&mut text));
                } else if !slides {
                    let tag = if e.local_name().as_ref() == b"h" {
                        "h3"
                    } else {
                        "p"
                    };
                    html.push_str(&format!("<{tag}>{}</{tag}>", escape_html(&text)));
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => return unsupported_parse("bad content.xml"),
            _ => {}
        }
        buf.clear();
    }
    if slides && !pages.is_empty() {
        AttachmentPreview::Slides { slides: pages }
    } else if !html.is_empty() {
        AttachmentPreview::Html { html }
    } else {
        unsupported_parse("empty document")
    }
}

fn unsupported_parse(detail: &str) -> AttachmentPreview {
    tracing::debug!(detail, "attachment preview parse failed");
    AttachmentPreview::Unsupported {
        reason: "parse_failed".into(),
    }
}

/// Resolve an XML entity reference (`&amp;`, `&#233;`, ...) to its text.
/// quick-xml reports these as `GeneralRef` events separate from the text
/// around them. Unknown named entities resolve to None.
pub(crate) fn xml_entity(r: &quick_xml::events::BytesRef) -> Option<String> {
    let name = r.decode().ok()?;
    quick_xml::escape::unescape(&format!("&{name};"))
        .ok()
        .map(|t| t.into_owned())
}

fn read_zip_entry(bytes: &[u8], name: &str) -> Option<Vec<u8>> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).ok()?;
    let mut file = zip.by_name(name).ok()?;
    // Zip-bomb guard: refuse entries that inflate past the preview cap.
    if file.size() > MAX_PREVIEW_BYTES as u64 * 4 {
        return None;
    }
    read_limited(&mut file, MAX_PREVIEW_BYTES * 4)
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// DOCX -> simple HTML: paragraphs, Heading styles, list items, and tables.
/// Run-level formatting (bold/italic per run) is intentionally dropped; the
/// goal is a fast, safe, readable preview, not fidelity.
fn docx_preview(bytes: &[u8]) -> AttachmentPreview {
    let Some(doc) = read_zip_entry(bytes, "word/document.xml") else {
        return unsupported_parse("missing word/document.xml");
    };
    let mut reader = quick_xml::Reader::from_reader(doc.as_slice());
    reader.config_mut().trim_text(false);

    let mut html = String::new();
    let mut para = String::new();
    let mut para_style: Option<String> = None;
    let mut in_list = false;
    let mut numbered = false;
    // Table state: cells accumulate paragraph text; depth guards nesting.
    let mut table_depth = 0usize;
    let mut row: Vec<String> = Vec::new();
    let mut cell = String::new();
    let mut buf = Vec::new();

    macro_rules! close_list {
        () => {
            if in_list {
                html.push_str("</ul>");
                in_list = false;
            }
        };
    }

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(quick_xml::events::Event::Start(e)) => match e.local_name().as_ref() {
                b"p" => {
                    para.clear();
                    para_style = None;
                    numbered = false;
                }
                b"tbl" => {
                    table_depth += 1;
                    if table_depth == 1 {
                        close_list!();
                        html.push_str("<table border=\"1\" cellpadding=\"4\">");
                    }
                }
                b"tr" if table_depth == 1 => row.clear(),
                b"tc" if table_depth == 1 => cell.clear(),
                _ => {}
            },
            Ok(quick_xml::events::Event::Empty(e)) => match e.local_name().as_ref() {
                b"pStyle" => {
                    if let Some(v) = attr_val(&e, b"val") {
                        para_style = Some(v);
                    }
                }
                b"numPr" => numbered = true,
                b"br" | b"cr" => para.push('\n'),
                b"tab" => para.push('\t'),
                _ => {}
            },
            Ok(quick_xml::events::Event::Text(t)) => {
                if let Ok(txt) = t.decode() {
                    para.push_str(&txt);
                }
            }
            Ok(quick_xml::events::Event::GeneralRef(r)) => {
                if let Some(txt) = xml_entity(&r) {
                    para.push_str(&txt);
                }
            }
            Ok(quick_xml::events::Event::End(e)) => match e.local_name().as_ref() {
                b"p" => {
                    let text = escape_html(para.trim()).replace('\n', "<br>");
                    if table_depth >= 1 {
                        if !text.is_empty() {
                            if !cell.is_empty() {
                                cell.push_str("<br>");
                            }
                            cell.push_str(&text);
                        }
                    } else if numbered {
                        if !in_list {
                            html.push_str("<ul>");
                            in_list = true;
                        }
                        html.push_str(&format!("<li>{text}</li>"));
                    } else {
                        close_list!();
                        match heading_level(para_style.as_deref()) {
                            Some(level) if !text.is_empty() => {
                                html.push_str(&format!("<h{level}>{text}</h{level}>"));
                            }
                            _ if !text.is_empty() => html.push_str(&format!("<p>{text}</p>")),
                            _ => {}
                        }
                    }
                }
                b"tc" if table_depth == 1 => row.push(std::mem::take(&mut cell)),
                b"tr" if table_depth == 1 => {
                    html.push_str("<tr>");
                    for c in row.drain(..) {
                        html.push_str(&format!("<td>{c}</td>"));
                    }
                    html.push_str("</tr>");
                }
                b"tbl" => {
                    if table_depth == 1 {
                        html.push_str("</table>");
                    }
                    table_depth = table_depth.saturating_sub(1);
                }
                _ => {}
            },
            Ok(quick_xml::events::Event::Eof) => break,
            Err(_) => return unsupported_parse("bad document.xml"),
            _ => {}
        }
        buf.clear();
    }
    if in_list {
        html.push_str("</ul>");
    }
    if html.is_empty() {
        return unsupported_parse("empty docx");
    }
    AttachmentPreview::Html {
        html: crate::mime::sanitize_html(&html),
    }
}

fn heading_level(style: Option<&str>) -> Option<u8> {
    let s = style?;
    if s.eq_ignore_ascii_case("title") {
        return Some(1);
    }
    let n = s
        .strip_prefix("Heading")
        .or_else(|| s.strip_prefix("heading"))?
        .parse::<u8>()
        .ok()?;
    (1..=6).contains(&n).then_some(n)
}

fn attr_val(e: &quick_xml::events::BytesStart, name: &[u8]) -> Option<String> {
    e.attributes().flatten().find_map(|a| {
        (a.key.local_name().as_ref() == name).then(|| String::from_utf8_lossy(&a.value).to_string())
    })
}

/// PPTX -> per-slide text lines (each `a:p` paragraph becomes one line).
fn pptx_preview(bytes: &[u8]) -> AttachmentPreview {
    let Ok(mut zip) = zip::ZipArchive::new(Cursor::new(bytes)) else {
        return unsupported_parse("not a zip");
    };
    // Slide entries aren't ordered in the archive; collect and sort by number.
    let mut slide_names: Vec<(u32, String)> = (0..zip.len())
        .filter_map(|i| Some(zip.by_index(i).ok()?.name().ok()?.into_owned()))
        .filter_map(|name| {
            let n: u32 = name
                .strip_prefix("ppt/slides/slide")?
                .strip_suffix(".xml")?
                .parse()
                .ok()?;
            Some((n, name))
        })
        .collect();
    slide_names.sort_unstable();
    if slide_names.is_empty() {
        return unsupported_parse("no slides");
    }

    let mut slides = Vec::new();
    for (_, name) in slide_names.into_iter().take(MAX_SLIDES) {
        let Some(xml) = read_zip_entry(bytes, &name) else {
            continue;
        };
        let mut reader = quick_xml::Reader::from_reader(xml.as_slice());
        let mut lines = Vec::new();
        let mut line = String::new();
        let mut buf = Vec::new();
        loop {
            match reader.read_event_into(&mut buf) {
                Ok(quick_xml::events::Event::Text(t)) => {
                    if let Ok(txt) = t.decode() {
                        line.push_str(&txt);
                    }
                }
                Ok(quick_xml::events::Event::GeneralRef(r)) => {
                    if let Some(txt) = xml_entity(&r) {
                        line.push_str(&txt);
                    }
                }
                Ok(quick_xml::events::Event::End(e)) if e.local_name().as_ref() == b"p" => {
                    let trimmed = line.trim().to_string();
                    if !trimmed.is_empty() {
                        lines.push(trimmed);
                    }
                    line.clear();
                }
                Ok(quick_xml::events::Event::Eof) => break,
                Err(_) => break,
                _ => {}
            }
            buf.clear();
        }
        slides.push(SlidePreview { lines });
    }
    AttachmentPreview::Slides { slides }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn zip_with(entries: &[(&str, &str)]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, content) in entries {
            w.start_file(*name, zip::write::SimpleFileOptions::default())
                .unwrap();
            w.write_all(content.as_bytes()).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    #[test]
    fn archive_preview_keeps_paths_and_selects_entries_by_number() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("test.zip");
        let data = zip_with(&[
            ("Папка 1/План.txt", "первый"),
            ("Папка 2/План.txt", "второй"),
            ("PDF/Plan.pdf", "%PDF-file"),
        ]);
        std::fs::write(&path, &data).unwrap();
        let name = Some("test.zip");
        let AttachmentPreview::Archive { entries, skipped } = file_preview(&path, name, None, 0)
        else {
            panic!()
        };
        assert_eq!(skipped, 0);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[1].path, "Папка 2/План.txt");
        let item = archive::member(&path, name, None, entries[1].id).unwrap();
        let AttachmentPreview::Text { text, .. } = item.preview(0) else {
            panic!()
        };
        assert_eq!(text, "второй");
        assert_eq!(
            archive::member(&path, name, None, 2)
                .unwrap()
                .binary()
                .unwrap(),
            b"%PDF-file"
        );
        assert!(archive::member(&path, name, None, 3).is_none());
        assert!(archive::member(&path, Some("regular.xlsx"), Some("application/zip"), 0).is_none());
        assert_eq!(std::fs::read(&path).unwrap(), data);
        assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 1);
    }

    #[test]
    fn archive_rar_and_seven_list_read_and_save_marked_copy() {
        use base64::Engine;
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("copy.txt");
        // Tiny single-volume archives containing only hello.txt.
        for (name, encoded) in [
            (
                "test.rar",
                "UmFyIRoHAM+QcwAADQAAAAAAAADjk3QAgCkABQAAAAUAAAAChqYQNgAAAAAUMAkAIAAAAGhlbGxvLnR4dGhlbGxvBLB7AAAHAA==",
            ),
            (
                "test.7z",
                "N3q8ryccAAQu08J+CQAAAAAAAABOAAAAAAAAALUPN0sBAARoZWxsbwABBAYAAQkJAAcLAQABISEBAAwFAAgKAYamEDYAAAUBGQwAAAAAAAAAAAAAAAARFQBoAGUAbABsAG8ALgB0AHgAdAAAABUGAQAgAAAAAAA=",
            ),
        ] {
            let path = tmp.path().join(name);
            std::fs::write(
                &path,
                base64::engine::general_purpose::STANDARD
                    .decode(encoded)
                    .unwrap(),
            )
            .unwrap();
            let AttachmentPreview::Archive { entries, .. } =
                file_preview(&path, Some(name), None, 0)
            else {
                panic!("{name}")
            };
            assert_eq!(entries[0].path, "hello.txt");
            let item = archive::member(&path, Some(name), None, entries[0].id).unwrap();
            assert_eq!(item.data, b"hello");
            std::fs::write(&dest, b"before").unwrap();
            item.save(&dest).unwrap();
            assert_eq!(std::fs::read(&dest).unwrap(), b"hello");
            #[cfg(windows)]
            assert!(
                std::fs::read_to_string(tmp.path().join("copy.txt:Zone.Identifier"))
                    .unwrap()
                    .contains("ZoneId=3")
            );
        }
    }

    #[test]
    fn archive_tar_and_gzip_validate_trailer_even_after_first_file() {
        use std::io::Write;
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("test.tgz");
        let mut tar = tar::Builder::new(Vec::new());
        let mut header = tar::Header::new_gnu();
        header.set_size(5);
        header.set_cksum();
        tar.append_data(&mut header, "hello.txt", &b"hello"[..])
            .unwrap();
        let raw = tar.into_inner().unwrap();
        std::fs::write(&path, &raw).unwrap();
        assert_eq!(
            archive::member(&path, Some("file.tar"), None, 0)
                .unwrap()
                .data,
            b"hello"
        );
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(&raw).unwrap();
        let mut data = encoder.finish().unwrap();
        std::fs::write(&path, &data).unwrap();
        assert_eq!(
            archive::member(&path, Some("file.tgz"), None, 0)
                .unwrap()
                .data,
            b"hello"
        );
        let crc = data.len() - 8;
        data[crc] ^= 1;
        std::fs::write(&path, data).unwrap();
        assert!(archive::member(&path, Some("file.tgz"), None, 0).is_none());
        assert!(matches!(
            file_preview(&path, Some("file.tar.gz"), None, 0),
            AttachmentPreview::Unsupported { .. }
        ));
    }

    #[test]
    fn archive_rejects_traversal_and_broken_inputs() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("test.zip");
        std::fs::write(
            &path,
            zip_with(&[("../unsafe.txt", "hidden"), ("valid.csv", "a,b")]),
        )
        .unwrap();
        let AttachmentPreview::Archive { entries, skipped } =
            file_preview(&path, Some("test.zip"), None, 0)
        else {
            panic!()
        };
        assert_eq!(skipped, 1);
        assert_eq!(entries[0].id, 1);
        assert!(archive::member(&path, Some("test.zip"), None, 0).is_none());
        std::fs::write(&path, b"damaged").unwrap();
        for name in ["test.zip", "test.rar", "test.7z", "test.tar.gz"] {
            assert!(matches!(
                file_preview(&path, Some(name), None, 0),
                AttachmentPreview::Unsupported { .. }
            ));
        }
    }

    #[test]
    fn regional_csv_and_sparse_excel_values() {
        let AttachmentPreview::Sheet { sheets } =
            csv_preview(b"\xD6\xE5\xF5;\xD1\xF3\xEC\xEC\xE0", b',')
        else {
            panic!()
        };
        assert_eq!(sheets[0].rows[0], ["Цех", "Сумма"]);
        let input: Vec<u8> = "\u{feff}Код\tДата"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        let AttachmentPreview::Sheet { sheets } = csv_preview(&input, b',') else {
            panic!()
        };
        assert_eq!(sheets[0].rows[0], ["Код", "Дата"]);
        let input = zip_with(&[
            (
                "xl/workbook.xml",
                r#"<workbook><sheet name="X" r:id="a"/></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                r#"<Relationship Id="a" Target="worksheets/s.xml"/>"#,
            ),
            (
                "xl/worksheets/s.xml",
                r#"<sheetData><row/><row><c/><c t="s"><v>1</v></c><c s="0"><v>45292</v></c></row></sheetData>"#,
            ),
            (
                "xl/sharedStrings.xml",
                "<sst><si/><si><t>Код</t></si></sst>",
            ),
            (
                "xl/styles.xml",
                r#"<styleSheet><numFmt numFmtId="165" formatCode="dd.mm.yyyy"/><cellXfs><xf numFmtId="165"/></cellXfs></styleSheet>"#,
            ),
        ]);
        let AttachmentPreview::Workbook { sheet, .. } =
            workbook::xlsx(Cursor::new(&input), 0).unwrap()
        else {
            panic!()
        };
        assert_eq!(sheet.rows[1], ["", "Код", "01.01.2024"]);
    }

    #[test]
    fn workbook_streams_sheets_and_ignores_fake_dimensions() {
        let rels = r#"<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>"#;
        let wb = r#"<workbook><sheets><sheet name="Сводка &amp; суммы" r:id="rId1"/><sheet name="Факты" r:id="rId2"/></sheets></workbook>"#;
        let rows = r#"<worksheet><dimension ref="A1:XFD1048576"/><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>Колонка</t></is></c></row><row r="1001"><c r="A1001"><v>7</v></c></row></sheetData></worksheet>"#;
        let other = r#"<worksheet><sheetData><row r="2"><c r="B2"><f>2+2</f><v>4</v></c></row></sheetData></worksheet>"#;
        let bytes = zip_with(&[
            ("xl/workbook.xml", wb),
            ("xl/_rels/workbook.xml.rels", rels),
            ("xl/worksheets/sheet1.xml", rows),
            ("xl/worksheets/sheet2.xml", other),
            (
                "xl/sharedStrings.xml",
                r#"<sst uniqueCount="9999999999"><si><t>Текст &amp; сумма</t></si></sst>"#,
            ),
        ]);
        let AttachmentPreview::Workbook { names, sheet, .. } =
            build_preview(&bytes, Some("book.xlsx"), None)
        else {
            panic!()
        };
        assert_eq!(names, ["Сводка & суммы", "Факты"]);
        assert_eq!(sheet.rows[0], ["Текст & сумма", "", "Колонка"]);
        assert!(sheet.truncated);
        let AttachmentPreview::Workbook { sheet, .. } =
            workbook::xlsx(Cursor::new(&bytes), 1).unwrap()
        else {
            panic!()
        };
        assert_eq!(sheet.rows[1][1], "4");
        assert!(workbook::xlsx(Cursor::new(&bytes), 2).is_none());
    }

    #[test]
    fn big_book_and_ifczip_use_bounded_local_readers() {
        assert_eq!(file_limit(Some("book.XLSX"), None), 128 * 1024 * 1024);
        assert_eq!(file_limit(Some("scan.png"), None), 25 * 1024 * 1024);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.ifczip");
        std::fs::write(
            &path,
            zip_with(&[("other.txt", "x"), ("model.ifc", "ISO-10303-21;")]),
        )
        .unwrap();
        assert_eq!(
            binary_file(&path, Some("model.ifczip"), None).unwrap(),
            b"ISO-10303-21;"
        );
        assert!(binary_file(&path, Some("file.exe"), None).is_none());
    }

    #[test]
    fn opens_large_workbook_without_reading_other_entries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("large.xlsx");
        let mut w = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        let opt = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for (name, text) in [
            (
                "xl/workbook.xml",
                r#"<workbook><sheets><sheet name="Обзор" r:id="rId1"/></sheets></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                r#"<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>"#,
            ),
            (
                "xl/worksheets/sheet1.xml",
                r#"<worksheet><sheetData><row r="1"><c r="A1"><v>777</v></c></row></sheetData></worksheet>"#,
            ),
        ] {
            w.start_file(name, opt).unwrap();
            w.write_all(text.as_bytes()).unwrap();
        }
        w.start_file("xl/media/image1.bin", opt).unwrap();
        for _ in 0..32 {
            w.write_all(&vec![0; 1024 * 1024]).unwrap();
        }
        w.finish().unwrap();
        assert!(path.metadata().unwrap().len() > 32 * 1024 * 1024);
        let AttachmentPreview::Workbook { sheet, .. } =
            file_preview(&path, Some("large.xlsx"), None, 0)
        else {
            panic!()
        };
        assert_eq!(sheet.rows[0][0], "777");
    }

    #[test]
    fn opens_odt_and_odp_without_running_markup() {
        let bytes = zip_with(&[(
            "content.xml",
            "<doc><draw:page><text:p>Текст &lt;script&gt;</text:p></draw:page></doc>",
        )]);
        let AttachmentPreview::Html { html } = build_preview(&bytes, Some("a.odt"), None) else {
            panic!()
        };
        assert_eq!(html, "<p>Текст &lt;script&gt;</p>");
        let AttachmentPreview::Slides { slides } = build_preview(&bytes, Some("a.odp"), None)
        else {
            panic!()
        };
        assert_eq!(slides[0].lines, ["Текст <script>"]);
    }

    #[test]
    fn image_becomes_data_uri() {
        let p = build_preview(&[0x89, 0x50, 0x4e, 0x47], Some("pic.PNG"), None);
        match p {
            AttachmentPreview::Image { data_uri } => {
                assert!(data_uri.starts_with("data:image/png;base64,"))
            }
            other => panic!("expected image, got {other:?}"),
        }
    }

    #[test]
    fn pdf_passes_base64() {
        let p = build_preview(b"%PDF-1.7", None, Some("application/pdf"));
        assert!(matches!(p, AttachmentPreview::Pdf { .. }));
    }

    #[test]
    fn markdown_renders_sanitized_html() {
        let p = build_preview(
            b"# Hi\n\n*em*\n\n<script>alert(1)</script>",
            Some("readme.md"),
            None,
        );
        match p {
            AttachmentPreview::Html { html } => {
                assert!(html.contains("<h1>Hi</h1>"));
                assert!(html.contains("<em>em</em>"));
                assert!(!html.contains("script"));
            }
            other => panic!("expected html, got {other:?}"),
        }
    }

    #[test]
    fn html_attachment_is_sanitized() {
        let p = build_preview(
            b"<p onclick=\"x()\">ok</p><script>bad()</script>",
            Some("page.html"),
            None,
        );
        match p {
            AttachmentPreview::Html { html } => {
                assert!(html.contains("<p>ok</p>"));
                assert!(!html.contains("onclick") && !html.contains("script"));
            }
            other => panic!("expected html, got {other:?}"),
        }
    }

    #[test]
    fn csv_parses_grid() {
        let p = build_preview(b"a,b,\"c,d\"\n1,2,3\n", Some("data.csv"), None);
        match p {
            AttachmentPreview::Sheet { sheets } => {
                assert_eq!(sheets[0].rows[0], vec!["a", "b", "c,d"]);
                assert_eq!(sheets[0].rows[1], vec!["1", "2", "3"]);
            }
            other => panic!("expected sheet, got {other:?}"),
        }
    }

    #[test]
    fn docx_paragraphs_headings_tables() {
        const DOC: &str = r#"<?xml version="1.0"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
 <w:body>
  <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Title</w:t></w:r></w:p>
  <w:p><w:r><w:t>Hello </w:t></w:r><w:r><w:t>world &amp; &lt;tag&gt;</w:t></w:r></w:p>
  <w:p><w:pPr><w:numPr/></w:pPr><w:r><w:t>item one</w:t></w:r></w:p>
  <w:tbl><w:tr><w:tc><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
 </w:body>
</w:document>"#;
        let bytes = zip_with(&[("word/document.xml", DOC)]);
        let p = build_preview(&bytes, Some("doc.docx"), None);
        match p {
            AttachmentPreview::Html { html } => {
                assert!(html.contains("<h1>Title</h1>"), "html: {html}");
                assert!(
                    html.contains("<p>Hello world &amp; &lt;tag&gt;</p>"),
                    "html: {html}"
                );
                assert!(html.contains("<li>item one</li>"), "html: {html}");
                assert!(html.contains("<td>A1</td><td>B1</td>"), "html: {html}");
            }
            other => panic!("expected html, got {other:?}"),
        }
    }

    #[test]
    fn pptx_extracts_slide_lines_in_order() {
        const S: &str = r#"<?xml version="1.0"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
 <p:cSld><p:spTree><p:sp><p:txBody>
   <a:p><a:r><a:t>SLIDE_TXT</a:t></a:r></a:p>
 </p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>"#;
        let bytes = zip_with(&[
            ("ppt/slides/slide2.xml", &S.replace("SLIDE_TXT", "second")),
            ("ppt/slides/slide1.xml", &S.replace("SLIDE_TXT", "first")),
        ]);
        let p = build_preview(&bytes, Some("deck.pptx"), None);
        match p {
            AttachmentPreview::Slides { slides } => {
                assert_eq!(slides.len(), 2);
                assert_eq!(slides[0].lines, vec!["first"]);
                assert_eq!(slides[1].lines, vec!["second"]);
            }
            other => panic!("expected slides, got {other:?}"),
        }
    }

    #[test]
    fn unknown_binary_is_unsupported_but_utf8_previews_as_text() {
        let p = build_preview(&[0u8, 159, 146, 150], Some("blob.bin"), None);
        assert!(matches!(p, AttachmentPreview::Unsupported { .. }));
        let p = build_preview(b"plain readme contents", Some("LICENSE"), None);
        assert!(matches!(p, AttachmentPreview::Text { .. }));
    }

    #[test]
    fn oversized_is_rejected() {
        let p = build_preview(&vec![0u8; MAX_PREVIEW_BYTES + 1], Some("big.png"), None);
        match p {
            AttachmentPreview::Unsupported { reason } => assert_eq!(reason, "too_large"),
            other => panic!("expected unsupported, got {other:?}"),
        }
    }

    #[test]
    fn text_truncates() {
        let big = "x".repeat(MAX_TEXT_CHARS + 10);
        let p = build_preview(big.as_bytes(), Some("big.log"), None);
        match p {
            AttachmentPreview::Text { text, truncated } => {
                assert!(truncated);
                assert_eq!(text.chars().count(), MAX_TEXT_CHARS);
            }
            other => panic!("expected text, got {other:?}"),
        }
    }
}
