import type { ArchiveMember } from "../ipc/types";

/** Folder names are virtual. Always address the original file by archive index. */
export function archiveRows(entries: ArchiveMember[], folder: string, query: string, language?: string) {
  const collator = new Intl.Collator(language, { numeric: true, sensitivity: "base" });
  const folders = new Map<string, number>();
  const files: {label: string; entry: ArchiveMember}[] = [];
  const needle = query.trim().toLowerCase();
  for (const entry of entries) {
    if (needle && !entry.path.toLowerCase().includes(needle)) continue;
    if (!needle && !entry.path.startsWith(folder)) continue;
    const label = needle ? entry.path : entry.path.slice(folder.length);
    const slash = label.indexOf("/");
    if (!needle && slash !== -1) {
      const prefix = label.slice(0, slash);
      folders.set(prefix, (folders.get(prefix) ?? 0) + 1);
    } else files.push({ label, entry });
  }
  return {
    folders: [...folders.entries()].sort(([a],[b]) => collator.compare(a,b)),
    files: files.sort((a,b) => collator.compare(a.label,b.label)),
  };
}
