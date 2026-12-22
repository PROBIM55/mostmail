import { describe, expect, it } from "vitest";
import { archiveRows } from "./archive";
import { fileKind } from "./fileKind";

const entries = ["Детали/Документ 10.pdf", "Детали/Документ 2.pdf", "Обзор.xlsx", "Копии/Документ 2.pdf"]
  .map((path,id)=>({ id, path, size: 50, locked: false, oversized: false }));

describe("archive navigation",()=>{
  it("keeps folders separate and preserves native indices after sorting",()=>{
    const root = archiveRows(entries,"","");
    expect(root.folders).toEqual([["Детали",2],["Копии",1]]);
    expect(root.files.map(r=>r.entry.id)).toEqual([2]);
    expect(archiveRows(entries,"Детали/","").files.map(r=>r.entry.id)).toEqual([1,0]);
  });
  it("searches every folder in Cyrillic without merging equal filenames",()=>{
    expect(archiveRows(entries,"Детали/","  доКуМент 2 ").files.map(r=>r.entry.id)).toEqual([1,3]);
    expect(fileKind("Расчеты.7z", null).label).toBe("7Z");
    expect(fileKind("model.ifczip","application/zip").family).toBe("ifc");
  });
});
