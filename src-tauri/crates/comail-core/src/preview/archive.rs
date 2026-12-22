//! Preview files in memory. Neither archive names nor frontend arguments
//! ever become filesystem paths. A request can select one regular entry by ID.
use super::{
    AttachmentPreview, STREAM_BYTES, binary_kind, binary_reader, preview_reader, read_limited,
};
use std::{
    fs::File,
    io::{Cursor, Read},
    path::Path,
};

const MAX_COUNT: usize = 5000;
const MAX_NAMES: usize = 1024 * 1024;
const MAX_WORK: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone, serde::Serialize)]
pub struct Member {
    pub id: usize,
    pub path: String,
    pub size: u64,
    pub locked: bool,
    pub oversized: bool,
}

#[derive(Clone, Copy)]
enum Format {
    Zip,
    Rar,
    Seven,
    Tar,
    Tgz,
}
fn format(name: Option<&str>, mime: Option<&str>) -> Option<Format> {
    let n = name.unwrap_or_default().to_ascii_lowercase();
    if n.ends_with(".tar.gz") || n.ends_with(".tgz") {
        return Some(Format::Tgz);
    }
    match n.rsplit_once('.').map(|(_, ext)| ext) {
        Some("zip") => Some(Format::Zip),
        Some("7z") => Some(Format::Seven),
        Some("rar") => Some(Format::Rar),
        Some("tar") => Some(Format::Tar),
        Some("ifczip" | "docx" | "xlsx" | "xlsm" | "xlsb" | "pptx" | "ods" | "odt" | "odp") => None,
        _ => match mime.unwrap_or_default().to_ascii_lowercase().as_str() {
            "application/zip" | "application/x-zip-compressed" => Some(Format::Zip),
            "application/x-7z-compressed" => Some(Format::Seven),
            "application/x-rar" | "application/x-rar-compressed" | "application/vnd.rar" => {
                Some(Format::Rar)
            }
            "application/x-tar" => Some(Format::Tar),
            _ => None,
        },
    }
}
pub fn supports(name: Option<&str>, mime: Option<&str>) -> bool {
    format(name, mime).is_some()
}

fn safe_name(raw: &str) -> Option<String> {
    if raw.len() > 1024
        || raw.chars().any(|c| {
            c.is_control() || matches!(c,':'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
    {
        return None;
    }
    let raw = raw.replace('\\', "/");
    let name = raw.trim_start_matches("./");
    if name
        .split('/')
        .any(|s| s.is_empty() || s == "." || s == ".." || s.ends_with([' ', '.']))
    {
        return None;
    }
    let stem = name
        .rsplit('/')
        .next()?
        .split('.')
        .next()?
        .trim_end()
        .to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "NUL" | "PRN" | "AUX")
        || (stem.starts_with("LPT") || stem.starts_with("COM"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit()
    {
        return None;
    }
    Some(name.to_owned())
}

#[derive(Default)]
struct Scan {
    entries: Vec<Member>,
    skipped: usize,
    names: usize,
    bytes: Option<Vec<u8>>,
}
impl Scan {
    fn add(
        &mut self,
        id: usize,
        raw: &str,
        size: u64,
        locked: bool,
        selected: Option<usize>,
    ) -> Option<bool> {
        let Some(path) = safe_name(raw) else {
            self.skipped += 1;
            return Some(false);
        };
        self.names += path.len();
        if self.names > MAX_NAMES {
            return None;
        }
        let oversized = size > STREAM_BYTES as u64;
        self.entries.push(Member {
            id,
            path,
            size,
            locked,
            oversized,
        });
        Some(selected == Some(id) && !locked && !oversized)
    }
    fn capture(&mut self, r: impl Read, size: u64) -> Option<()> {
        let b = read_limited(r, usize::try_from(size).ok()?.min(STREAM_BYTES))?;
        if b.len() as u64 != size {
            return None;
        }
        self.bytes = Some(b);
        Some(())
    }
}

// Bound the central directory before zip builds its in-memory index. At
// these file and count limits no ZIP64 sentinel is needed.
fn check_zip(file: &mut File) -> Option<()> {
    use std::io::{Seek, SeekFrom};
    let len = file.metadata().ok()?.len().min(65535 + 22) as usize;
    file.seek(SeekFrom::End(-(len as i64))).ok()?;
    let mut tail = vec![0; len];
    file.read_exact(&mut tail).ok()?;
    file.rewind().ok()?;
    let pos = tail.windows(4).rposition(|s| s == b"PK\x05\x06")?;
    let end = tail.get(pos..pos + 22)?;
    let count = u16::from_le_bytes([end[10], end[11]]) as usize;
    let directory = u32::from_le_bytes(end[12..16].try_into().ok()?) as usize;
    (count <= MAX_COUNT && directory <= 8 * MAX_NAMES && directory >= 46 * count).then_some(())
}

fn scan(mut file: File, kind: Format, selected: Option<usize>) -> Option<Scan> {
    if file.metadata().ok()?.len() > STREAM_BYTES as u64 {
        return None;
    }
    let mut out = Scan::default();
    match kind {
        Format::Zip => {
            check_zip(&mut file)?;
            let mut ar = zip::ZipArchive::new(file).ok()?;
            if ar.len() > MAX_COUNT {
                return None;
            }
            for i in 0..ar.len() {
                let f = ar.by_index_data(i).ok()?;
                if f.is_dir() {
                    continue;
                }
                if f.is_symlink()
                    || f.unix_mode()
                        .is_some_and(|m| !matches!(m & 0o170000, 0 | 0o100000))
                {
                    out.skipped += 1;
                    continue;
                }
                let size = f.size();
                let Ok(name) = f.name() else {
                    out.skipped += 1;
                    continue;
                };
                let raw = f.name_raw();
                let name = match std::str::from_utf8(raw) {
                    Ok(text) if !text.is_ascii() => std::borrow::Cow::Borrowed(text),
                    Err(_) if !name.chars().any(|c| ('\u{0400}'..='\u{04ff}').contains(&c)) => {
                        encoding_rs::IBM866.decode_without_bom_handling(raw).0
                    }
                    _ => name,
                };
                if out.add(i, &name, size, f.encrypted(), selected)? {
                    out.capture(ar.by_index(i).ok()?, size)?;
                    break;
                }
            }
        }
        Format::Rar => {
            // A single volume only. No looking for other files beside the attachment.
            let mut limits = rar_reader::Limits::default();
            limits.max_memory = 128 << 20;
            limits.max_entry_size = STREAM_BYTES as u64;
            limits.max_total_size = MAX_WORK;
            limits.max_entries = MAX_COUNT as u32;
            limits.max_volumes = 1;
            let mut ar = rar_reader::Archive::with_limits(file, limits).ok()?;
            for i in 0..ar.entries().len() {
                let f = &ar.entries()[i];
                if f.is_dir() {
                    continue;
                }
                if !f.is_file() || f.is_link() {
                    out.skipped += 1;
                    continue;
                }
                let size = f.size;
                if out.add(i, &f.name, size, f.encrypted, selected)? {
                    let b = ar.extract_to_vec(i).ok()?;
                    if b.len() as u64 != size {
                        return None;
                    }
                    out.bytes = Some(b);
                    break;
                }
            }
        }
        Format::Seven => {
            let mut ar = sevenz_rust2::ArchiveReader::new_with_memory_limit(
                file,
                sevenz_rust2::Password::empty(),
                128 * 1024,
            )
            .ok()?;
            ar.set_thread_count(1);
            let info = ar.archive();
            if info.files.len() > MAX_COUNT {
                return None;
            }
            let mut total = 0u64;
            for (i, f) in info.files.iter().enumerate() {
                total = total.checked_add(f.size())?;
                if f.is_directory() {
                    continue;
                }
                let mode = f.windows_attributes() >> 16;
                if f.is_anti_item()
                    || f.windows_attributes() & 0x400 != 0
                    || !matches!(mode & 0o170000, 0 | 0o100000)
                {
                    out.skipped += 1;
                    continue;
                }
                if out.add(i, f.name(), f.size(), info.is_file_encrypted(i), selected)? {
                    if info.is_solid && total > MAX_WORK {
                        return None;
                    }
                    let name = f.name().to_owned();
                    if info.files.iter().filter(|e| e.name() == name).count() != 1 {
                        return None;
                    }
                    let size = f.size();
                    let b = ar.read_file(&name).ok()?;
                    if b.len() as u64 != size {
                        return None;
                    }
                    out.bytes = Some(b);
                    break;
                }
            }
        }
        Format::Tar | Format::Tgz => {
            let data: Box<dyn Read> = if matches!(kind, Format::Tgz) {
                Box::new(flate2::read::MultiGzDecoder::new(file))
            } else {
                Box::new(file)
            };
            let mut ar = tar::Archive::new(data.take(MAX_WORK + 1));
            let mut work = 0u64;
            for (i, entry) in ar.entries().ok()?.enumerate() {
                if i >= MAX_COUNT {
                    return None;
                }
                let f = entry.ok()?;
                work = work.checked_add(f.size())?;
                if work > MAX_WORK {
                    return None;
                }
                if f.header().entry_type().is_dir() {
                    continue;
                }
                if !f.header().entry_type().is_file() {
                    out.skipped += 1;
                    continue;
                }
                let size = f.size();
                if out.add(
                    i,
                    &String::from_utf8_lossy(&f.path_bytes()),
                    size,
                    false,
                    selected,
                )? {
                    out.capture(f, size)?;
                    break;
                }
            }
            if matches!(kind, Format::Tgz) {
                // TAR can end before the GZip trailer. Validate the CRC even
                // for an entry near the beginning and reject excessive padding.
                let mut decoder = ar.into_inner();
                std::io::copy(&mut decoder, &mut std::io::sink()).ok()?;
                if decoder.limit() == 0 {
                    return None;
                }
            }
        }
    }
    Some(out)
}

pub fn list(file: File, name: Option<&str>, mime: Option<&str>) -> Option<AttachmentPreview> {
    let result = scan(file, format(name, mime)?, None)?;
    Some(AttachmentPreview::Archive {
        entries: result.entries,
        skipped: result.skipped,
    })
}

pub struct Selected {
    pub name: String,
    pub data: Vec<u8>,
}
impl Selected {
    pub fn save(self, dest: &Path) -> std::io::Result<()> {
        use std::io::Write;
        let mut tmp = tempfile::NamedTempFile::new_in(dest.parent().unwrap_or(Path::new(".")))?;
        tmp.write_all(&self.data)?;
        tmp.flush()?;
        crate::quarantine::mark(tmp.path())?;
        tmp.persist(dest).map_err(|e| e.error)?;
        Ok(())
    }
    pub fn preview(self, sheet: usize) -> AttachmentPreview {
        let len = self.data.len() as u64;
        preview_reader(Cursor::new(self.data), Some(&self.name), None, sheet, len)
    }
    pub fn binary(self) -> Option<Vec<u8>> {
        binary_kind(Some(&self.name), None)?;
        binary_reader(Cursor::new(self.data), Some(&self.name), None)
    }
}
pub fn member(path: &Path, name: Option<&str>, mime: Option<&str>, id: usize) -> Option<Selected> {
    let result = scan(File::open(path).ok()?, format(name, mime)?, Some(id))?;
    let data = result.bytes?;
    let name = result.entries.into_iter().find(|e| e.id == id)?.path;
    Some(Selected { name, data })
}
