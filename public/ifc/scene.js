import * as THREE from "./three.module.js";
import { OrbitControls } from "./OrbitControls.js";

// Event-driven rendering, with one draw call per batch rather than per IFC element.
export function createScene(canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(1.5, devicePixelRatio));
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1, .01, 10000);
  const controls = new OrbitControls(camera, canvas);
  controls.screenSpacePanning = true;
  const material = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
  const meshes = [];
  const bounds = new THREE.Box3();
  scene.add(new THREE.HemisphereLight(0xf4f8ff, 0xb5c3dc, .67));
  const sun = new THREE.DirectionalLight(0xfff8ee, .64);
  sun.position.set(6, 10, 3);
  scene.add(sun);
  const fill = new THREE.DirectionalLight(0xc0d6ff, .3);
  fill.position.set(-5, 0, -4);
  scene.add(fill);
  const render = () => renderer.render(scene, camera);
  const resize = () => {
    const w = canvas.clientWidth || 1, h = canvas.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    render();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();
  function view(mode = "iso") {
    const { center, radius } = bounds.getBoundingSphere(new THREE.Sphere());
    if (radius <= 0 || !Number.isFinite(radius)) throw Error("No bounds");
    const angle = camera.fov * Math.PI / 360;
    const dir = mode === "top" ? [0,1,.0001] : mode === "front" ? [0,0,1] : [1,.78,1.35];
    // Fit the projected corners so a flat site plan fills a wide window too.
    const forward = new THREE.Vector3(...dir).normalize();
    const right = new THREE.Vector3().crossVectors(camera.up, forward).normalize();
    const up = new THREE.Vector3().crossVectors(forward, right);
    let distance = radius * 1.04;
    for (const x of [bounds.min.x, bounds.max.x]) {
      for (const y of [bounds.min.y, bounds.max.y]) {
        for (const z of [bounds.min.z, bounds.max.z]) {
          const delta = new THREE.Vector3(x, y, z).sub(center);
          const half = Math.max(Math.abs(delta.dot(right)) / camera.aspect, Math.abs(delta.dot(up)));
          distance = Math.max(distance, delta.dot(forward) + half * 1.23 / Math.tan(angle));
        }
      }
    }
    controls.target.copy(center);
    camera.position.set(...dir).normalize().multiplyScalar(distance).add(center);
    camera.near = radius / 1000;
    camera.far = distance * 35;
    controls.minDistance = radius / 250;
    controls.maxDistance = distance * 20;
    camera.updateProjectionMatrix();
    controls.update();
    render();
  }
  controls.addEventListener("change", render);
  return {
    add({ xyz, rgb, index }) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(xyz, 3));
      geometry.setAttribute("color", new THREE.BufferAttribute(rgb, 3, true));
      geometry.setIndex(new THREE.BufferAttribute(index, 1));
      geometry.computeVertexNormals();
      geometry.computeBoundingBox();
      bounds.union(geometry.boundingBox);
      const mesh = new THREE.Mesh(geometry, material);
      scene.add(mesh);
      meshes.push(mesh);
    },
    view,
    zoom(factor) {
      camera.position.sub(controls.target).multiplyScalar(factor).add(controls.target);
      controls.update();
    },
    wire(on) { material.wireframe = on; render(); },
    dispose() {
      observer.disconnect();
      controls.removeEventListener("change", render);
      controls.dispose();
      meshes.forEach(mesh => mesh.geometry.dispose());
      material.dispose();
      renderer.dispose();
    },
  };
}
