export interface CloudRoot { server:string; path:string }

/** Only accept Talk links on the selected server, including subdirectory installs. */
export function talkLink(server:string, input:string) {
  try {
    const link=new URL(input.trim());
    const base=new URL(server);
    if(link.protocol!=="https:" || link.origin!==base.origin || link.username || link.password) return null;
    const prefix=base.pathname.replace(/\/$/,"")+"/";
    if(!link.pathname.startsWith(prefix)) return null;
    const path=link.pathname.slice(prefix.length);
    if(!/^(index\.php\/)?call\/[a-z0-9_-]{3,128}\/?$/i.test(path)) return null;
    return link.origin+link.pathname;
  } catch { return null; }
}

export function cloudDestination(root:string,filename:string) {
  const clean=filename.split(/[\\/]/).pop()?.replace(/[:*?"<>|\x00-\x1f]/g,"_").replace(/[. ]+$/,"");
  return root.replace(/[/\\]+$/,"")+"/"+(clean || "attachment");
}
