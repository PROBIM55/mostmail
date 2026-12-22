import { describe,expect,it } from "vitest";
import { cloudDestination, talkLink } from "./nextcloud";
describe("local Nextcloud integration",()=>{
  const base="https://cloud.example.org/nc";
  it("does not accept links to another server or expose link parameters",()=>{
    expect(talkLink(base,base+"/call/room123?secret=x")).toBe(base+"/call/room123");
    expect(talkLink(base,base+"/index.php/call/abcde")).toBe(base+"/index.php/call/abcde");
    for(const candidate of ["https://cloud.example.org/call/demo","https://cloud.example.org.evil.test/nc/call/demo",
      "http://cloud.example.org/nc/call/demo","https://name@cloud.example.org/nc/call/demo",base+"/s/demo","javascript:void(0)"])
      expect(talkLink(base,candidate)).toBeNull();
  });
  it("uses a basename for the save dialog",()=>{
    expect(cloudDestination("D:/Sync/","..\\x/data.xlsx")).toBe("D:/Sync/data.xlsx");
    expect(cloudDestination("D:/Sync","..")).toBe("D:/Sync/attachment");
  });
});
