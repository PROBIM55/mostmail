import type { AttachmentMeta } from "../../ipc/types";
import { imageForCid, mayLoadInline } from "../../lib/embeddedImages";
import { previewEmbeddedImage } from "../../queries/hooks";
import { useUi } from "../../stores/ui";
import i18n from "../../i18n";

// Fetch only images that occupy a visible part of this message. The parent
// observer is tied to the iframe lifetime. Preview requests share one cache
// with the full-screen viewer. Never fetch external URLs from here.
export function mountInlineMedia(doc:Document,files:AttachmentMeta[],onResize:()=>void,zoom:(src:string)=>void) {
  const labels = (key:string) => i18n.t("thread:chat."+key);
  let alive=true;
  const observer=new IntersectionObserver(entries=>{
    for (const event of entries) {
      const node=event.target as HTMLImageElement;
      if (event.isIntersecting) schedule(node);
      else cancel(node);
    }
  });
  const pending=new Map<HTMLImageElement,number>();
  const cancel=(img:HTMLImageElement)=>{
    window.clearTimeout(pending.get(img));
    pending.delete(img);
  };
  const schedule=(img:HTMLImageElement)=>{
    cancel(img);
    pending.set(img,window.setTimeout(()=>{
      observer.unobserve(img);
      pending.delete(img);
      const file=imageForCid(files,img.getAttribute("src")??"");
      if (file && alive) void load(img,file);
    },180));
  };
  const load=async (img: HTMLImageElement,file:AttachmentMeta)=>{
    if (img.dataset.mmLoading==="1") return;
    img.dataset.mmLoading="1";
    img.alt=labels("imageLoading");
    try {
      const data=await previewEmbeddedImage(file.id);
      if (!alive || !img.isConnected) return;
      if(data.kind!=="image" || !/^data:image\/(?:png|gif|jpe?g|webp|bmp|avif);base64,/i.test(data.dataUri)) throw Error("image");
      img.src=data.dataUri;
      img.title=labels("zoomImage");
      img.style.removeProperty("min-height");
      img.style.removeProperty("min-width");
      img.style.cursor="zoom-in";
    } catch {
      if(alive){ img.alt=labels("retryImage");img.title=img.alt; }
    } finally {delete img.dataset.mmLoading;}
  };
  for(const img of doc.images){
    const src=img.getAttribute("src")??"";
    const file=imageForCid(files,src);
    const local=/^data:image\/(?:png|gif|jpe?g|webp|bmp|avif);base64,/i.test(src);
    if (!file && !local) continue;
    img.addEventListener("load",()=>{if(alive)onResize()});
    const open=()=>{
      if (file) {
        if (!img.src.startsWith("data:") && mayLoadInline(file)) { void load(img,file);return; }
        useUi.getState().set({attachmentPreview:{items:[file],index:0}});
      } else if(local)zoom(src);
    };
    if (img.closest("a[href]")) {
      if (file && mayLoadInline(file)) observer.observe(img);
      continue;
    }
    img.tabIndex=0;
    img.setAttribute("role","button");
    img.title=labels("zoomImage");
    img.style.cursor="zoom-in";
    img.addEventListener("click",open);
    img.addEventListener("keydown",e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();open();}});
    if (file) {
      img.alt=labels("viewImage");
      img.title=img.alt;
      img.style.cursor="pointer";
      img.style.minWidth="6rem";
      img.style.minHeight="1.6rem";
      if(mayLoadInline(file))observer.observe(img);
    }
  }
  return ()=>{alive=false;observer.disconnect();for (const img of pending.keys()) cancel(img);};
}
