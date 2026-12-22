import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { call } from "../../../ipc/commands";
import type { AttachmentPreview, SheetPreview } from "../../../ipc/types";
import { columnName } from "../../../lib/viewer";
import { IconButton, Spinner, ZoomLabel, useElementSize, useViewerKeys } from "./common";

type Book = Extract<AttachmentPreview, { kind: "workbook" }>;
type Cell = { r: number; c: number };
const HEAD = 26;
const GUTTER = 52;
const prefix = "thread:attachment.preview.";

export function SheetViewer({ sheets, book, attachmentId, entryId }: { sheets: SheetPreview[]; book?: Book; attachmentId?: number; entryId?: number }) {
  const { t } = useTranslation();
  const [active, setActive] = useState(book?.index ?? 0);
  const [zoom, setZoom] = useState(100);
  const names = book?.names ?? sheets.map(s => s.name);
  const fetchSheet = !!book && active !== book.index;
  const more = useQuery({
    queryKey: ["attachment-sheet", attachmentId, entryId, active],
    enabled: fetchSheet && attachmentId != null,
    queryFn: async () => {
      const data = await call("preview_attachment", { attachmentId: attachmentId!, sheetIndex: active, entryId });
      if (data.kind !== "workbook" || data.index !== active) throw Error("Worksheet unavailable");
      return data.sheet;
    },
    retry: false, staleTime: Infinity, gcTime: 30_000,
  });
  const sheet = fetchSheet ? more.data : book?.sheet ?? sheets[active];
  const tab = useRef<HTMLButtonElement>(null);
  useEffect(() => { tab.current?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [active]);
  useViewerKeys(e => {
    if (e.key === "}" && active + 1 < names.length) setActive(active + 1);
    else if (e.key === "{" && active > 0) setActive(active - 1);
    else return false;
    return true;
  });

  return (
    <div className="flex h-full min-w-0 flex-col">
      {sheet ? <Grid key={active} sheet={sheet} zoom={zoom} setZoom={setZoom} limited={!!book?.limited} />
        : <div className="flex flex-1 items-center justify-center gap-3 text-sm">
          {more.isError ? <><span>{t(prefix + "failedTitle")}</span><button className="co-viewer-action" onClick={() => void more.refetch()}>{t(prefix + "retry")}</button></> :
            fetchSheet ? <Spinner /> : t(prefix + "emptySheet")}
        </div>}
      <div className="co-hairline-t flex shrink-0 items-center gap-2 px-2 py-1.5">
        <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto" role="tablist">
          {names.map((name, i) => (
            <button key={i} type="button" role="tab" aria-selected={active === i}
              ref={active === i ? tab : undefined} className={"co-sheet-tab " + (active === i ? "is-active" : "")}
              onClick={() => setActive(i)}>
              {name || t(prefix + "sheetFallback", { n: i + 1 })}
            </button>
          ))}
        </div>
        <div className="flex shrink-0 items-center">
          <IconButton size={27} icon="minus" label={t(prefix + "zoomOut")} disabled={zoom <= 70} onClick={() => setZoom(zoom - 10)} />
          <ZoomLabel scale={zoom / 100} title={t(prefix + "resetZoom")} onClick={() => setZoom(100)} />
          <IconButton size={27} icon="plus" label={t(prefix + "zoomIn")} disabled={zoom >= 180} onClick={() => setZoom(zoom + 10)} />
        </div>
      </div>
    </div>
  );
}

function Grid({ sheet, zoom, setZoom, limited }: { sheet: SheetPreview; zoom: number; setZoom: (z: number) => void; limited: boolean }) {
  const { t } = useTranslation();
  const { rows } = sheet;
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [sel, select] = useState<Cell | null>(null);
  const [query, search] = useState("");
  const [copied, setCopied] = useState(false);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(600);
  const [freeze, setFreeze] = useState(true);
  const [manual, resize] = useState<Record<number, number>>({});
  const [expanded, expand] = useState(false);
  const cols = useMemo(() => rows.reduce((max, row) => Math.max(row.length, max), 0), [rows]);
  const widths = useMemo(() => {
    const sample = rows.slice(0, 80);
    return Array.from({ length: cols }, (_, c) =>
      Math.round((manual[c] ?? Math.min(296, Math.max(92, 32 + 7.4 * Math.max(0, ...sample.map(row => row[c]?.length ?? 0))))) * zoom / 100));
  }, [rows, cols, zoom, manual]);
  const rowH = Math.round(30 * zoom / 100);
  const start = Math.max(+freeze, top - 6);
  const end = Math.min(rows.length, top + Math.ceil(height / rowH) + 6);
  const needle = query.trim().toLocaleLowerCase();
  const matches = useMemo(() => {
    const found: Cell[] = [];
    if (needle) rows.forEach((row, r) => row.forEach((text, c) => {
      if (text.toLocaleLowerCase().includes(needle)) found.push({ r, c });
    }));
    return found;
  }, [rows, needle]);
  const current = matches.findIndex(cell => cell.r === sel?.r && cell.c === sel?.c);
  const value = sel ? rows[sel.r]?.[sel.c] ?? "" : "";
  useElementSize(scroller, (_, h) => setHeight(h));
  useEffect(() => {
    if (matches.length) select(matches[0]);
  }, [matches]);
  useEffect(() => {
    setCopied(false);
    const el = scroller.current;
    if (!el) return;
    setTop(Math.floor(el.scrollTop / rowH));
    if (!sel) return;
    const x = widths.slice(0, sel.c).reduce((a, b) => a + b, 0);
    const y = sel.r * rowH;
    if (x < el.scrollLeft) el.scrollLeft = x;
    else if (x + widths[sel.c] + GUTTER > el.scrollLeft + el.clientWidth)
      el.scrollLeft = x + widths[sel.c] + GUTTER - el.clientWidth;
    if (y < el.scrollTop + +freeze * rowH) el.scrollTop = Math.max(0, y - +freeze * rowH);
    else if (y + rowH + HEAD > el.scrollTop + el.clientHeight)
      el.scrollTop = y + rowH + HEAD - el.clientHeight;
  }, [sel, widths, rowH, freeze]);
  function next(step: number) {
    if (matches.length) select(matches[((current < 0 && step < 0 ? 0 : current) + step + matches.length) % matches.length]);
  }
  async function copy() {
    try { await navigator.clipboard.writeText(value); setCopied(true); }
    catch { expand(true); }
  }
  useViewerKeys(e => {
    if ((e.metaKey || e.ctrlKey) && e.code === "KeyF") { input.current?.select(); return true; }
    if ((e.metaKey || e.ctrlKey) && e.code === "KeyC" && sel && !window.getSelection()?.toString()) { void copy(); return true; }
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    if (e.key === "+" || e.key === "-") { setZoom(Math.min(180, Math.max(70, zoom + (e.key === "+" ? 10 : -10)))); return true; }
    if (!sel) return false;
    if (e.key === "Escape") { select(null); return true; }
    const dr = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    const dc = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!dr && !dc) return false;
    select({ r: Math.max(0, Math.min(rows.length - 1, sel.r + dr)), c: Math.max(0, Math.min(cols - 1, sel.c + dc)) });
    return true;
  });
  function row(r: number) {
    return <tr key={r} className={freeze && r === 0 ? "co-sheet-frozen" : ""} style={{ height: rowH }}>
      <th className={"co-sheet-row " + (sel?.r === r ? "is-sel" : "")}>{r + 1}</th>
      {widths.map((_, c) => {
        const cell = rows[r]?.[c] ?? "";
        const selected = sel?.r === r && sel.c === c;
        const match = needle && cell.toLocaleLowerCase().includes(needle);
        return <td key={c} title={cell} onClick={() => select({ r, c })}
          className={"co-sheet-cell " + (selected ? "is-sel " : match ? "is-match " : "") +
            (/^[-+$€£¥]?[\d,.\s]+%?$/.test(cell) ? "text-right tabular-nums" : "")}>{cell}</td>;
      })}
    </tr>;
  }
  const spacer = (count: number) => count > 0 ? <tr aria-hidden><td colSpan={cols + 1} style={{ height: count * rowH, padding: 0 }} /></tr> : null;
  return <>
    <div className="co-hairline-b flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-xs">
      <input type="search" ref={input} placeholder={t(prefix + "searchSheet")} aria-label={t(prefix + "searchSheet")}
        className="min-w-0 rounded-md bg-bg2 px-2.5 py-1.5 text-ink" value={query} onChange={e => search(e.target.value)}
        onKeyDown={e => {
          if (e.key === "Enter") { e.preventDefault(); next(e.shiftKey ? -1 : 1); }
          if (e.key === "Escape") { e.stopPropagation(); search(""); e.currentTarget.blur(); }
        }} />
      {needle && <><span aria-live="polite" className="text-ink-muted tabular-nums">{current + 1} / {matches.length}</span>
        <IconButton icon="chevronUp" label={t(prefix + "previousHit")} size={24} disabled={!matches.length} onClick={() => next(-1)} />
        <IconButton icon="chevronDown" label={t(prefix + "nextHit")} size={24} disabled={!matches.length} onClick={() => next(1)} /></>}
      <button aria-pressed={freeze} className={"co-sheet-tab " + (freeze ? "is-active" : "")} onClick={() => setFreeze(!freeze)}>{t(prefix + "freezeTop")}</button>
      <span className="ml-auto text-ink-muted tabular-nums">{t(prefix + "sheetSize", { rows: rows.length, cols })}</span>
      {(sheet.truncated || limited) && <span className="mm-sheet-limit">{t(prefix + "truncated")}</span>}
    </div>
    <div className="co-hairline-b flex min-h-9 shrink-0 items-center gap-2 px-3 text-[12.5px]">
      <span className="w-14 shrink-0 rounded bg-bg2 text-center font-mono text-xs text-ink-muted">{sel ? columnName(sel.c) + (sel.r + 1) : "—"}</span>
      <span className="italic text-ink-faint">fx</span>
      <span title={value} className={"min-w-0 flex-1 select-text " + (expanded ? "max-h-28 overflow-auto whitespace-pre-wrap break-words" : "truncate")}>
        {sel ? value : <span className="text-ink-faint">{t(prefix + "selectCell")}</span>}
      </span>
      <IconButton size={26} icon={expanded ? "chevronUp" : "chevronDown"} active={expanded} label={t(prefix + "wrap")} onClick={() => expand(!expanded)} />
      <IconButton size={26} disabled={!value} icon={copied ? "check" : "copy"} label={t(prefix + (copied ? "copied" : "copyCell"))} onClick={() => void copy()} />
    </div>
    <div ref={scroller} className="co-viewer-scroll min-h-0 flex-1 overflow-auto" style={{ overflowAnchor: "none" }}
      onScroll={e => setTop(Math.floor(e.currentTarget.scrollTop / rowH))}>
      {!cols ? <p className="p-10 text-center text-ink-muted">{t(prefix + "emptySheet")}</p> :
      <table className="co-sheet table-fixed border-separate border-spacing-0 text-ink"
        style={{ width: widths.reduce((a,b) => a+b, GUTTER), fontSize: 13 * zoom / 100 }}>
        <colgroup><col style={{ width: GUTTER }} />{widths.map((w,c) => <col key={c} style={{ width: w }} />)}</colgroup>
        <thead><tr style={{ height: HEAD }}><th className="co-sheet-corner" />
          {widths.map((w,c) => <th key={c} className={"co-sheet-col " + (sel?.c === c ? "is-sel" : "")}>{columnName(c)}
            <span className="mm-column-grip" title={t(prefix + "resizeColumn")}
              onPointerDown={e => {
                e.currentTarget.setPointerCapture(e.pointerId);
                e.currentTarget.dataset.start = String(w - e.clientX);
              }}
              onPointerMove={e => {
                if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                const width = Math.max(56, Math.min(800, (Number(e.currentTarget.dataset.start) + e.clientX) * 100 / zoom));
                resize(prev => ({ ...prev, [c]: width }));
              }}
              onDoubleClick={() => resize(prev => ({ ...prev, [c]: Math.min(800, 36 + 7.6 * Math.max(...rows.map(r => r[c]?.length ?? 0))) }))} />
          </th>)}
        </tr></thead>
        <tbody>
          {freeze && rows.length > 0 && row(0)}
          {spacer(start - +freeze)}
          {Array.from({ length: Math.max(0, end - start) }, (_, i) => row(start + i))}
          {spacer(rows.length - end)}
        </tbody>
      </table>}
    </div>
  </>;
}
