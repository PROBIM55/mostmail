import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { call } from "../../../ipc/commands";
import { EmptyState, IconButton, Pill, PillDivider, Spinner, ViewerFallbackActions, ViewerIcon } from "./common";

type View = "iso" | "front" | "top";
type Scene = {
  add: (batch: { xyz: Float32Array; rgb: Uint8Array; index: Uint32Array }) => void;
  view: (mode?: View) => void;
  wire: (on: boolean) => void;
  zoom: (factor: number) => void;
  dispose: () => void;
};
const prefix = "thread:attachment.preview.";

export function IfcViewer({ attachmentId, entryId }: { attachmentId: number; entryId?: number }) {
  const { t } = useTranslation();
  const canvas = useRef<HTMLCanvasElement>(null);
  const scene = useRef<Scene | null>(null);
  const [progress, setProgress] = useState(0);
  const [result, setResult] = useState<{ count: number; partial: boolean }>();
  const [error, setError] = useState(false);
  const [wire, setWire] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let worker: Worker | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => { clearTimeout(timer); worker?.terminate(); };
    const fail = () => {
      stop();
      if (cancelled) return;
      scene.current?.dispose();
      scene.current = null;
      setError(true);
    };
    const start = async () => {
      const moduleUrl = new URL("/ifc/scene.js", location.href).href;
      const mod = await import(/* @vite-ignore */ moduleUrl);
      if (cancelled || !canvas.current) return;
      scene.current = mod.createScene(canvas.current);
      // Some WebViews fall back to a JSON array instead of binary IPC.
      const raw = await call("preview_binary", { attachmentId, entryId });
      if (cancelled) return;
      const bytes = raw instanceof ArrayBuffer ? raw : Uint8Array.from(raw).buffer;
      worker = new Worker(new URL("/ifc/worker.js", location.href), { type: "module" });
      timer = setTimeout(fail, 90_000);
      worker.onerror = fail;
      worker.onmessage = ({ data }) => {
        if (cancelled || !scene.current) return;
        try {
          if (data.type === "progress") setProgress(data.percent);
          else if (data.type === "batch") scene.current.add(data);
          else if (data.type === "done") {
            stop();
            scene.current.view();
            setResult(data);
          } else fail();
        } catch { fail(); }
      };
      worker.postMessage(bytes, [bytes]);
    };
    void start().catch(fail);
    return () => {
      cancelled = true;
      stop();
      scene.current?.dispose();
      scene.current = null;
    };
  }, [attachmentId, entryId]);

  if (error) return <EmptyState icon={<ViewerIcon name="alert" size={36} />} title={t(prefix + "ifcError")} body={t(prefix + "ifcHint")}>
    <ViewerFallbackActions />
  </EmptyState>;
  return <div className="mm-ifc relative h-full w-full">
    <canvas ref={canvas} className="block h-full w-full cursor-grab active:cursor-grabbing" aria-label={t("thread:attachment.kind.ifc")} />
    {!result ? <div className="absolute inset-0 flex items-center justify-center gap-3 text-sm" role="status">
      <Spinner />{t(prefix + "ifcLoading")}{progress > 0 && " " + progress + "%"}
    </div> : <>
      <div className="pointer-events-none absolute inset-x-3 top-3 flex flex-wrap items-center gap-3 text-xs text-ink-muted">
        <span className="rounded-md bg-bg2 px-2.5 py-1.5 font-medium text-ink">{t(prefix + "ifcElements", { n: result.count.toLocaleString() })}</span>
        {result.partial && <span className="mm-sheet-limit">{t(prefix + "truncated")}</span>}
        {t(prefix + "ifcHelp")}
      </div>
      <Pill>
        {(["iso", "top", "front"] as const).map(mode =>
          <button type="button" key={mode} className="co-sheet-tab" onClick={() => scene.current?.view(mode)}>{t(prefix + mode)}</button>)}
        <PillDivider />
        <button type="button" className={"co-sheet-tab " + (wire ? "is-active" : "")} aria-pressed={wire}
          onClick={() => { scene.current?.wire(!wire); setWire(!wire); }}>{t(prefix + "wire")}</button>
        <PillDivider />
        <IconButton icon="minus" label={t(prefix + "zoomOut")} onClick={() => scene.current?.zoom(1.25)} />
        <IconButton icon="plus" label={t(prefix + "zoomIn")} onClick={() => scene.current?.zoom(.8)} />
      </Pill>
    </>}
  </div>;
}
