import type { AttachmentMeta } from "../ipc/types";

export const raster = /^image\/(?:png|gif|jpe?g|webp|bmp|avif)$/i;
function key(cid:string) {
  let id=cid.trim().replace(/^cid:/i,"");
  try { id=decodeURIComponent(id); } catch { /* literal % in an ID */ }
  return id.replace(/^<|>$/g,"").trim().toLowerCase();
}

/** Resolve only a unique, local-to-this-message content ID. */
export function imageForCid(files:AttachmentMeta[], source:string) {
  if (!/^cid:/i.test(source)) return undefined;
  const id=key(source);
  if (!id) return undefined;
  const matches=files.filter(f=>f.contentId && key(f.contentId)===id && raster.test(f.mimeType??""));
  return matches.length===1 ? matches[0] : undefined;
}

export function mayLoadInline(file: AttachmentMeta) {
  return (file.cached || file.isInline) && file.size!=null && file.size>0 && file.size<=8*1024*1024;
}

/** Render plaintext placeholders in their original position, without ever
 * treating mail text or interpolated content IDs as raw HTML. */
export function plainWithImages(text:string, files:AttachmentMeta[]):string {
  if (!/\[cid:/i.test(text)) return "";
  const esc=(s:string)=>s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  let any=false;
  const parts=text.split(/(\[cid:[^\]\r\n]+\])/ig).map(part=>{
    const source=part.slice(1,-1);
    if(part.startsWith("[") && part.endsWith("]") && imageForCid(files,source)){
      any=true;
      return '<img src="'+esc(source)+'" alt="">';
    }
    return esc(part);
  });
  return any ? '<div style="white-space:pre-wrap;overflow-wrap:anywhere">'+parts.join("")+'</div>' : "";
}
