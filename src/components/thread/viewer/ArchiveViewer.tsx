import { useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { call } from "../../../ipc/commands";
import type { ArchiveMember, AttachmentPreview } from "../../../ipc/types";
import { archiveRows } from "../../../lib/archive";
import { fileKind } from "../../../lib/fileKind";
import { formatSize } from "../../../lib/format";
import { Icon } from "../../ui/Icon";
import { FileBadge, IconButton, LoadingPage, ViewerFallbackActions } from "./common";

type Props = {
  archive: Extract<AttachmentPreview, { kind: "archive" }>;
  attachmentId: number;
  selected: ArchiveMember | null;
  choose: (entry: ArchiveMember | null) => void;
  render: (entry: ArchiveMember, preview: AttachmentPreview) => ReactNode;
};
const key = "thread:attachment.preview.";

export function ArchiveViewer({ archive, attachmentId, selected, choose, render }: Props) {
  const { t, i18n } = useTranslation();
  const [folder, setFolder] = useState("");
  const [query, setQuery] = useState("");
  const [collapsed, collapse] = useState(false);
  const [limit, setLimit] = useState(120);
  const rows = useMemo(() => archiveRows(archive.entries, folder, query, i18n.language), [archive.entries, folder, query, i18n.language]);
  const count = rows.files.length + rows.folders.length;
  const navigate = (dir: string) => {
    setFolder(dir);
    setQuery("");
    setLimit(120);
    choose(null);
  };
  const preview = useQuery<AttachmentPreview>({
    queryKey: ["archive-entry", attachmentId, selected?.id],
    enabled: selected !== null,
    retry: false,
    staleTime: Infinity,
    gcTime: 10_000,
    queryFn: async () => {
      const entry = selected!;
      // Binary viewers ask for the bytes themselves, once.
      const kind = fileKind(entry.path, null);
      if (kind.family === "pdf") return { kind: "pdfFile" };
      if (kind.family === "ifc") return { kind: "ifc" };
      return call("preview_attachment", { attachmentId, entryId: entry.id });
    },
  });
  const folderParts = folder.split("/").filter(Boolean);
  return <div className="absolute inset-0 flex" data-testid="archive-viewer">
    <aside hidden={!!selected && collapsed} className={selected ? "w-[clamp(230px,27%,350px)] shrink-0 border-r border-hairline" : "mx-auto w-full max-w-3xl px-4"}>
      <div className="flex h-full flex-col">
        <div className="space-y-3 px-3 py-4">
          <div className="flex items-center gap-2">
            <h2 className="flex-1 text-[14px] font-semibold">{t(key+"archiveContents")}</h2>
            <span className="text-xs tabular-nums text-ink-muted">{t(key+"archiveCount", { total: archive.entries.length })}</span>
          </div>
          <label className="flex items-center gap-2 rounded-lg border border-hairline bg-bg1 px-3 py-2 text-ink-muted">
            <Icon name="search" size={15}/>
            <input className="w-full bg-transparent text-[13px] text-ink outline-none"
              placeholder={t(key+"archiveSearch")} aria-label={t(key+"archiveSearch")}
              value={query} onChange={e => { setQuery(e.target.value); setLimit(120); }} />
          </label>
          <nav className="flex flex-wrap items-center gap-1 text-xs text-ink-muted">
            <button className="hover:text-accent" onClick={() => navigate("")}>{t(key+"archiveRoot")}</button>
            {!query && folderParts.map((part, i) => <span key={i} className="flex min-w-0 items-center gap-1">
              <span>/</span><button className="truncate text-ink hover:text-accent" onClick={() => navigate(folderParts.slice(0,i+1).join("/")+"/")}>{part}</button>
            </span>)}
          </nav>
        </div>
        <div className="co-viewer-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-4" key={folder+":"+query}>
          {rows.folders.slice(0,limit).map(([label,n]) => <button type="button" key={label}
            className="flex w-full items-center gap-3 rounded-lg px-3 py-3 text-left hover:bg-bg2" onClick={() => navigate(folder+label+"/")}>
            <span className="text-accent"><Icon name="folder" size={22}/></span>
            <span className="flex-1 truncate text-[13px] font-medium">{label}</span>
            <span className="text-xs tabular-nums text-ink-muted">{n} ›</span>
          </button>)}
          {rows.files.slice(0,Math.max(0,limit-rows.folders.length)).map(({entry, label}) => {
            const active = selected?.id === entry.id;
            const reason = entry.locked ? t(key+"archiveLocked") : entry.oversized ? t(key+"tooLargeTitle") : "";
            return <button type="button" key={entry.id} aria-pressed={active} disabled={!!reason}
              title={reason || entry.path} onClick={() => { choose(entry); collapse(false); }}
              className={"flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left disabled:opacity-60 " + (active ? "bg-accent/15 text-accent" : "hover:bg-bg2")}>
              <FileBadge kind={fileKind(entry.path,null)} size={28}/>
              <span className="min-w-0 flex-1 break-words text-[13px] leading-snug [overflow-wrap:anywhere]">{label}
                {reason && <span className="block text-xs text-ink-muted">{reason}</span>}
              </span>
              <span className="shrink-0 text-[11px] tabular-nums text-ink-muted">{formatSize(entry.size)}</span>
            </button>;
          })}
          {count === 0 && <p className="p-8 text-center text-sm text-ink-muted">{t(key+(query ? "archiveNotFound" : "archiveEmpty"))}</p>}
          {count>limit && <button className="w-full p-3 text-sm text-accent" onClick={() => setLimit(limit+120)}>{t(key+"archiveMore")}</button>}
          {archive.skipped>0 && <p className="p-3 text-xs text-ink-muted">{t(key+"archiveSkipped",{total:archive.skipped})}</p>}
        </div>
      </div>
    </aside>
    {selected && <section className="flex min-w-0 flex-1 flex-col">
      <div className="co-hairline-b flex h-11 shrink-0 items-center gap-2 bg-bg1 px-3">
        <IconButton icon={collapsed ? "chevronRight" : "chevronLeft"} label={t(key+(collapsed?"showList":"hideList"))} onClick={() => collapse(!collapsed)}/>
        <span className="flex-1 truncate select-text text-[13px] font-medium" title={selected.path}>{selected.path}</span>
        <IconButton icon="close" label={t(key+"archiveBack")} onClick={() => { choose(null); collapse(false); }}/>
      </div>
      <div className="relative min-h-0 flex-1">
        {preview.isError ? <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-ink-muted">
          {t(key+"archiveFileError")}<ViewerFallbackActions />
        </div> : preview.data ? render(selected,preview.data) : <LoadingPage/>}
      </div>
    </section>}
  </div>;
}
