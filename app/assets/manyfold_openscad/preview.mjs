// The preview owns only a bounded copy of the mesh; rendering still runs in a worker.
export function parseSTL(input, maxTriangles = 300000) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const points = [];
  let triangles = 0;
  const add = (coordinates) => {
    if (coordinates.length !== 9 || coordinates.some((value) => !Number.isFinite(value))) throw new Error("invalid_mesh");
    triangles += 1;
    if (triangles > maxTriangles) throw new Error("preview_too_large");
    points.push(...coordinates);
  };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.length >= 84 ? view.getUint32(80, true) : 0;
  if (count > 0 && 84 + count * 50 === bytes.length) {
    if (count > maxTriangles) throw new Error("preview_too_large");
    for (let triangle = 0; triangle < count; triangle += 1) {
      const coordinates = [];
      for (let vertex = 0; vertex < 9; vertex += 1) coordinates.push(view.getFloat32(84 + triangle * 50 + 12 + vertex * 4, true));
      add(coordinates);
    }
  } else {
    const text = new TextDecoder().decode(bytes);
    const coordinates = [];
    const number = "([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?)";
    const vertexPattern = new RegExp(`\\bvertex\\s+${number}\\s+${number}\\s+${number}(?=\\s|$)`, "g");
    for (const match of text.matchAll(vertexPattern)) {
      coordinates.push(Number(match[1]), Number(match[2]), Number(match[3]));
      if (coordinates.length === 9) { add(coordinates.splice(0)); }
    }
    if (coordinates.length || !/^\s*solid\b/i.test(text) || !/\bendsolid\b/i.test(text)) throw new Error("invalid_mesh");
  }
  if (!triangles) throw new Error("empty_geometry");
  const bounds = {min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity]};
  points.forEach((value, index) => {
    const axis = index % 3;
    bounds.min[axis] = Math.min(bounds.min[axis], value);
    bounds.max[axis] = Math.max(bounds.max[axis], value);
  });
  return {vertices: new Float32Array(points), triangles, bounds};
}

export class MeshPreview {
  constructor(canvas) {
    this.canvas = canvas;
    this.context = canvas.getContext("2d");
    if (!this.context) throw new Error("unsupported_browser");
    this.yaw = -0.6;
    this.pitch = 0.5;
    this.zoom = 1;
    this.listeners = [];
    const on = (name, handler, options) => { canvas.addEventListener(name, handler, options); this.listeners.push([name, handler, options]); };
    on("pointerdown", (event) => { this.pointer = [event.clientX, event.clientY]; canvas.setPointerCapture?.(event.pointerId); });
    on("pointerup", () => { this.pointer = null; });
    on("pointercancel", () => { this.pointer = null; });
    on("pointermove", (event) => {
      if (!this.pointer) return;
      this.yaw += (event.clientX - this.pointer[0]) * 0.01;
      this.pitch = Math.max(-1.5, Math.min(1.5, this.pitch + (event.clientY - this.pointer[1]) * 0.01));
      this.pointer = [event.clientX, event.clientY]; this.draw();
    });
    on("wheel", (event) => { event.preventDefault(); this.zoom = Math.max(0.3, Math.min(5, this.zoom * Math.exp(-event.deltaY * 0.001))); this.draw(); }, {passive: false});
    on("keydown", (event) => {
      const actions = {ArrowLeft: () => { this.yaw -= 0.1; }, ArrowRight: () => { this.yaw += 0.1; }, ArrowUp: () => { this.pitch -= 0.1; }, ArrowDown: () => { this.pitch += 0.1; }, "+": () => { this.zoom = Math.min(5, this.zoom * 1.1); }, "-": () => { this.zoom = Math.max(0.3, this.zoom / 1.1); }};
      if (actions[event.key]) { event.preventDefault(); actions[event.key](); this.draw(); }
    });
    this.resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => this.draw()) : null;
    this.resizeObserver?.observe(canvas);
  }

  setMesh(stl) { this.mesh = parseSTL(stl); this.draw(); return this.mesh; }
  clear() { this.mesh = null; this.context.clearRect(0, 0, this.canvas.width, this.canvas.height); }
  draw() {
    const {canvas, context, mesh} = this;
    // Twice the screen resolution: the browser scales it down, which smooths edges.
    const ratio = 2 * (globalThis.devicePixelRatio || 1);
    const width = Math.max(1, Math.round((canvas.clientWidth || 640) * ratio));
    const height = Math.max(1, Math.round((canvas.clientHeight || 420) * ratio));
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    context.clearRect(0, 0, width, height);
    if (!mesh) return;
    const center = mesh.bounds.min.map((value, axis) => (value + mesh.bounds.max[axis]) / 2);
    const span = Math.hypot(...mesh.bounds.min.map((value, axis) => mesh.bounds.max[axis] - value)) || 1;
    const scale = Math.min(width, height) * 0.8 / span * this.zoom;
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw), cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    // View space: x points right, y up and z towards the viewer. A positive
    // pitch looks at the model from above.
    const source = mesh.vertices, view = new Float32Array(source.length);
    for (let offset = 0; offset < source.length; offset += 3) {
      const x = source[offset] - center[0], y = source[offset + 1] - center[1], z = source[offset + 2] - center[2];
      const ry = sy * x + cy * y;
      view[offset] = (cy * x - sy * y) * scale;
      view[offset + 1] = (cp * z + sp * ry) * scale;
      view[offset + 2] = (sp * z - cp * ry) * scale;
    }
    // A depth buffer decides visibility per pixel. Sorting whole triangles
    // cannot do that for the long, thin triangles OpenSCAD produces.
    const image = context.createImageData(width, height);
    const pixels = new Uint32Array(image.data.buffer);
    const depth = new Float32Array(width * height).fill(-Infinity);
    for (let offset = 0; offset < view.length; offset += 9) {
      const ax = width / 2 + view[offset], ay = height / 2 - view[offset + 1], az = view[offset + 2];
      const bx = width / 2 + view[offset + 3], by = height / 2 - view[offset + 4], bz = view[offset + 5];
      const dx = width / 2 + view[offset + 6], dy = height / 2 - view[offset + 7], dz = view[offset + 8];
      const area = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
      if (!area) continue;
      const left = Math.max(0, Math.ceil(Math.min(ax, bx, dx) - 0.5)), right = Math.min(width - 1, Math.floor(Math.max(ax, bx, dx) - 0.5));
      const top = Math.max(0, Math.ceil(Math.min(ay, by, dy) - 0.5)), bottom = Math.min(height - 1, Math.floor(Math.max(ay, by, dy) - 0.5));
      if (left > right || top > bottom) continue;
      // Brightness follows the surface direction, never the triangle size.
      const ux = bx - ax, uy = ay - by, uz = bz - az, vx = dx - ax, vy = ay - dy, vz = dz - az;
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const length = Math.hypot(nx, ny, nz) * (nz < 0 ? -1 : 1);
      nx /= length; ny /= length; nz /= length;
      const light = 0.38 + 0.62 * Math.max(0, -0.35 * nx + 0.55 * ny + 0.76 * nz);
      const color = (255 << 24 | Math.round(214 * light) << 16 | Math.round(168 * light) << 8 | Math.round(96 * light)) >>> 0;
      const stepB = (dy - ay) / area, stepD = -(by - ay) / area, stepZ = stepB * (bz - az) + stepD * (dz - az);
      for (let y = top; y <= bottom; y += 1) {
        const px = left + 0.5 - ax, py = y + 0.5 - ay;
        let b = (px * (dy - ay) - py * (dx - ax)) / area, d = (py * (bx - ax) - px * (by - ay)) / area;
        let z = az + b * (bz - az) + d * (dz - az);
        for (let x = left, index = y * width + left; x <= right; x += 1, index += 1, b += stepB, d += stepD, z += stepZ) {
          if (b >= -1e-6 && d >= -1e-6 && b + d <= 1.000001 && z > depth[index]) { depth[index] = z; pixels[index] = color; }
        }
      }
    }
    context.putImageData(image, 0, 0);
  }
  dispose() {
    for (const [name, handler, options] of this.listeners) this.canvas.removeEventListener(name, handler, options);
    this.resizeObserver?.disconnect(); this.mesh = null; this.clear();
  }
}
