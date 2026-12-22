import { describe,expect,it } from "vitest";
import { imageForCid, mayLoadInline, plainWithImages } from "./embeddedImages";
const image={id:1,contentId:"<pic@server>",filename:"plan.jpg",isInline:true,size:65000,mimeType:"image/jpeg"};
describe("embedded images",()=>{
  it("resolves actual content IDs in this letter only",()=>{
    expect(imageForCid([image],"CID:pic%40server")).toBe(image);
    expect(imageForCid([image,image],"cid:pic@server")).toBeUndefined();
    expect(imageForCid([image],"https://pic@server")).toBeUndefined();
    expect(imageForCid([{...image,mimeType:"image/svg+xml"}],"cid:pic@server")).toBeUndefined();
  });
  it("never automatically requests a regular file or oversized image",()=>{
    expect(mayLoadInline(image)).toBe(true);
    expect(mayLoadInline({...image,isInline:false})).toBe(false);
    expect(mayLoadInline({...image,size:10_000_000})).toBe(false);
  });
  it("preserves image position and escapes surrounding text",()=>{
    const html=plainWithImages("<b>start</b>\n[cid:pic@server]\nend",[image]);
    expect(html).toContain('&lt;b&gt;start&lt;/b&gt;\n<img src="cid:pic@server" alt="">\nend');
    expect(plainWithImages("missing [cid:abc]",[image])).toBe("");
  });
});
