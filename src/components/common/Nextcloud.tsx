import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useTranslation } from "react-i18next";
import { call } from "../../ipc/commands";
import { MOCK_MODE } from "../../ipc/mock";
import type { MessageDetail } from "../../ipc/types";
import { htmlToText } from "../../lib/richtext";
import { talkLink, type CloudRoot } from "../../lib/nextcloud";
import { useUi } from "../../stores/ui";

type Props = {
  attach?:(path:string)=>void;
  insert?:(text:string)=>void;
  download?:(path:string)=>void;
  letter?:MessageDetail;
};

export function Nextcloud({attach,insert,download,letter}:Props) {
  const {t}=useTranslation();
  const label=(key:string)=>t("common:cloud."+key);
  const modal=useRef<HTMLDialogElement>(null);
  const [index,select]=useState(0);
  const [url,setUrl]=useState("");
  const [busy,setBusy]=useState(false);
  const {data:roots}=useQuery<CloudRoot[]>({
    queryKey:["nextcloud-roots"],enabled:!MOCK_MODE,
    queryFn:()=>call("nextcloud_roots",{}),staleTime:300_000,retry:false
  });
  const current=roots?.[index]??roots?.[0];
  if(!current) return null;
  const meeting=talkLink(current.server,url);
  const close=()=>{modal.current?.close();setUrl("")};
  const problem=()=>useUi.getState().pushToast({kind:"error",message:label("failed")});
  const go=(app:"spreed"|"files")=>{
    close();
    void openUrl(current.server+"/index.php/apps/"+app+"/").catch(problem);
  };
  const copy=async()=>{
    if(!letter||busy)return;
    setBusy(true);
    try {
      const m=await call("get_body",{messageId:letter.id,reader:true});
      if(m.bodyState!=="cached" || m.id!==letter.id || m.accountId!==letter.accountId) throw Error();
      const body=m.textBody?.trim()||htmlToText(m.htmlBody??"");
      if(!body) throw Error();
      const text=[m.subject,new Date(m.date).toLocaleString(),m.from.email,
        m.to.map(a=>a.email).join(", "),m.cc.map(a=>a.email).join(", "),"",body].join("\r\n");
      const saved=await call("nextcloud_letter",{root:current.path,text});
      if(saved)useUi.getState().pushToast({kind:"info",message:label("saved")});
      close();
    } catch {problem()} finally {setBusy(false)}
  };
  const title=attach?label("attach"):download?label("save"):letter?label("copy"):"Nextcloud";
  return <>
    <button type="button" title={title} aria-label={title} className="mm-cloud-control"
      onClick={()=>modal.current?.showModal()}>
      <svg width="22" height="16" viewBox="0 0 32 20" fill="none" stroke="currentColor" strokeWidth="2.7" aria-hidden>
        <circle cx="16" cy="10" r="7"/><circle cx="4.5" cy="10" r="3.5"/><circle cx="27.5" cy="10" r="3.5"/>
      </svg>
      {!attach && !letter && <span>Nextcloud</span>}
    </button>
    <dialog className="mm-cloud-dialog" ref={modal} aria-label={title}
      onKeyDown={e=>e.stopPropagation()} onCancel={()=>setUrl("")}
      onClick={e=>{e.stopPropagation();if(e.target===e.currentTarget)close()}}>
      <div className="flex flex-col gap-3 p-5 text-left">
        <div className="flex items-center justify-between gap-4">
          <strong className="text-base">{title}</strong>
          <button type="button" aria-label={t("common:action.close")} className="cursor-pointer text-xl" onClick={close}>×</button>
        </div>
        {roots && roots.length>1 && <select value={index} className="rounded-md bg-bg2 p-2" onChange={e=>{select(Number(e.target.value));setUrl("")}}>
          {roots.map((item,i)=><option key={i} value={i}>{new URL(item.server).host} · {item.path}</option>)}
        </select>}
        <div className="break-all text-xs text-ink-muted">{current.server}<br/>{current.path}</div>
        {letter && <>
          <p className="break-words">{letter.subject}<br/>{letter.from.email} · {new Date(letter.date).toLocaleString()}</p>
          <p className="text-xs text-ink-muted">{label("copyHelp")}</p>
          <button type="button" className="mm-cloud-primary" disabled={busy} onClick={()=>void copy()}>{label("copy")}</button>
        </>}
        {download && <button type="button" className="mm-cloud-primary" onClick={()=>{close();download(current.path)}}>{label("save")}</button>}
        {attach && <button type="button" className="mm-cloud-primary" onClick={()=>{close();attach(current.path)}}>{label("attach")}</button>}
        <div className="flex gap-2">
          <button type="button" className="mm-cloud-link" onClick={()=>go("spreed")}>{label("talk")} ↗</button>
          <button type="button" className="mm-cloud-link" onClick={()=>go("files")}>{label("files")} ↗</button>
        </div>
        {insert && <>
          <label className="flex flex-col gap-2 text-sm">{label("invite")}
            <input type="url" value={url} placeholder={current.server+"/call/…"} className="rounded-md border border-hairline bg-bg2 p-2"
              onChange={e=>setUrl(e.target.value)}/>
          </label>
          {url&&!meeting && <p role="alert" className="text-xs text-danger">{label("wrongServer")}</p>}
          <button type="button" className="mm-cloud-link" disabled={!meeting} onClick={()=>{
            if(meeting){close();insert(meeting)}
          }}>{label("insert")}</button>
        </>}
        <p className="text-xs leading-normal text-ink-muted">{label("hint")}</p>
      </div>
    </dialog>
  </>;
}
