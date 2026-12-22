// A fresh worker per open model. Terminating the worker also releases the WASM heap.
import { IfcAPI } from "./web-ifc-api.js";

const LIMIT = Symbol("preview complete");
const MAX_VERTICES = 2_000_000;
const MAX_INDICES = 6_000_000;

self.onmessage = async ({ data }) => {
  let count = 0, vertices = 0, indices = 0, last = 0, partial = false;
  let positions, colors, faces, n = 0, m = 0;
  function flush() {
    if (!n) return;
    const xyz = positions.subarray(0, n * 3);
    const rgb = colors.subarray(0, n * 3);
    const index = faces.subarray(0, m);
    self.postMessage({ type: "batch", xyz, rgb, index }, [xyz.buffer, rgb.buffer, index.buffer]);
    positions = colors = faces = undefined;
    n = m = 0;
  }
  function append(api, geometry, part) {
    const size = geometry.GetVertexDataSize(), k = geometry.GetIndexDataSize();
    if (k < 3 || size < 18 || size % 6 || k % 3) return false;
    const length = size / 6;
    if (length + vertices > MAX_VERTICES || k + indices > MAX_INDICES) throw LIMIT;
    const v = api.GetVertexArray(geometry.GetVertexData(), size);
    const ix = api.GetIndexArray(geometry.GetIndexData(), k);
    if (positions && ((length + n) * 3 > positions.length || k + m > faces.length)) flush();
    if (!positions) {
      positions = new Float32Array(Math.max(48000, length) * 3);
      colors = new Uint8Array(positions.length);
      faces = new Uint32Array(Math.max(144000, k));
    }
    const a = part.flatTransformation;
    const col = part.hasColor ? part.color : { x: 0.76, y: 0.83, z: 0.89 };
    const tint = [col.x, col.y, col.z].map(x => Math.round(255 * Math.min(1, Math.max(.075, x))));
    for (let i = 0, p = n * 3; i < size; i += 6, p += 3) {
      const x = v[i], y = v[i + 1], z = v[i + 2];
      for (let j = 0; j < 3; j++) {
        positions[p + j] = a[j] * x + a[j+4] * y + a[j+8] * z + a[j+12];
        if (!Number.isFinite(positions[p+j])) return false;
        colors[p + j] = tint[j];
      }
    }
    for (let i = 0; i < k; i++) {
      if (ix[i] >= length) return false;
      faces[m+i] = n + ix[i];
    }
    n += length; m += k;
    vertices += length; indices += k;
    return true;
  }

  try {
    const api = new IfcAPI();
    await api.Init(path => new URL(path, import.meta.url).href, true);
    const id = api.OpenModel(new Uint8Array(data), {
      COORDINATE_TO_ORIGIN: true, CIRCLE_SEGMENTS: 12, MEMORY_LIMIT: 256 * 1024 * 1024,
    });
    if (id < 0) throw Error("Invalid IFC");
    try {
      api.StreamAllMeshes(id, (mesh, i, total) => {
        let added = false;
        for (let j = 0; j < mesh.geometries.size(); j++) {
          const part = mesh.geometries.get(j);
          if (part.geomType !== 0) continue;
          const geometry = api.GetGeometry(id, part.geometryExpressID);
          try { if (append(api, geometry, part)) added = true; }
          finally { geometry.delete(); }
        }
        if (added) count++;
        if (performance.now() - last > 250) {
          last = performance.now();
          self.postMessage({ type: "progress", percent: total ? Math.floor(100*i/total) : 0 });
        }
      });
    } catch (e) {
      if (e !== LIMIT) throw e;
      partial = true;
    }
    flush();
    if (!partial) api.CloseModel(id);
    self.postMessage(count ? { type: "done", count, partial } : { type: "error" });
  } catch {
    self.postMessage({ type: "error" });
  }
};
