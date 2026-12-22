import { h } from "../dom.js";
import type { ModelMesh } from "./parse.js";

const VERTEX = `
attribute vec3 position;
attribute vec3 normal;
uniform mat3 rotation;
uniform vec3 target;
uniform float distance;
uniform vec4 projection;
varying vec3 vNormal;
varying vec3 vEye;
void main() {
  vec3 v = rotation * (position - target);
  v.z -= distance;
  vNormal = rotation * normal;
  vEye = -v / distance;
  gl_Position = vec4(v.xy * projection.xy, v.z * projection.z + projection.w, -v.z);
}`;

// Two lights fixed to the camera. The normal is turned towards the eye: files mix up winding and mirrored parts.
const FRAGMENT = `
precision mediump float;
varying vec3 vNormal;
varying vec3 vEye;
void main() {
  vec3 n = normalize(vNormal);
  if (dot(n, vEye) < 0.0) n = -n;
  float key = max(dot(n, vec3(-0.40, 0.70, 0.59)), 0.0);
  float fill = max(dot(n, vec3(0.80, 0.10, 0.59)), 0.0);
  gl_FragColor = vec4(vec3(0.74, 0.77, 0.80) * (0.30 + 0.62 * key + 0.20 * fill), 1.0);
}`;

const HALF_FOV = (35 * Math.PI) / 360;
const START = { yaw: 0.6, pitch: 0.35, zoom: 1, pan: [0, 0, 0] };

interface Gl {
  gl: WebGLRenderingContext;
  uniform: (name: string) => WebGLUniformLocation | null;
  /** per slot */
  buffers: ({ position: WebGLBuffer; normal: WebGLBuffer; count: number } | null)[];
}

/**
 * Shaded models side by side in one canvas, all seen by the same camera, so that a change of size or position shows.
 * Drag turns, the wheel zooms, right-drag (or Shift) moves, a double click goes back to the start.
 */
export class ModelViewer {
  readonly el = h("canvas", { class: "model", title: "Drag to turn, wheel to zoom, right-drag to move, double-click to reset" });
  private slots: (ModelMesh | null)[] = [];
  private ctx: Gl | null = null;
  private camera = structuredClone(START);
  private center = [0, 0, 0];
  private radius = 1;
  private frame = 0;

  constructor() {
    const el = this.el;
    el.addEventListener("pointerdown", (e) => el.setPointerCapture(e.pointerId));
    el.addEventListener("pointermove", (e) => {
      if (!el.hasPointerCapture(e.pointerId)) return;
      if (e.buttons & 6 || e.shiftKey) this.move(e.movementX, e.movementY);
      else this.turn(e.movementX, e.movementY);
    });
    el.addEventListener("wheel", (e) => {
      e.preventDefault();
      // a mouse wheel sends about ±100 per notch, a trackpad many small steps
      this.camera.zoom = Math.min(10, Math.max(0.01, this.camera.zoom * Math.exp(Math.max(-150, Math.min(150, e.deltaY)) * 0.0015)));
      this.redraw();
    }, { passive: false });
    el.addEventListener("dblclick", () => this.reset());
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    // the GPU drops contexts on a driver reset or a system sleep
    el.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this.ctx = null;
    });
    el.addEventListener("webglcontextrestored", () => this.upload());
    // also fires when the canvas comes back into the page with its view
    new ResizeObserver(() => this.redraw()).observe(el);
  }

  /** One column per slot, null leaves it empty. False when the page cannot use WebGL. */
  show(slots: (ModelMesh | null)[], keepCamera: boolean): boolean {
    this.slots = slots;
    const shown = slots.filter((m) => m !== null);
    const min = [0, 1, 2].map((a) => Math.min(...shown.map((m) => m.min[a]!)));
    const max = [0, 1, 2].map((a) => Math.max(...shown.map((m) => m.max[a]!)));
    this.center = min.map((x, a) => (x + max[a]!) / 2);
    this.radius = Math.hypot(...min.map((x, a) => max[a]! - x)) / 2 || 1;
    if (!keepCamera) this.camera = structuredClone(START);
    return this.upload();
  }

  private reset(): void {
    this.camera = structuredClone(START);
    this.redraw();
  }

  private turn(dx: number, dy: number): void {
    this.camera.yaw -= dx * 0.01;
    this.camera.pitch = Math.min(1.55, Math.max(-1.55, this.camera.pitch + dy * 0.01));
    this.redraw();
  }

  private move(dx: number, dy: number): void {
    const { right, up } = this.axes();
    const perPixel = (2 * this.distance() * Math.tan(HALF_FOV)) / (this.el.clientHeight || 1);
    this.camera.pan = this.camera.pan.map((x, a) => x + (dy * up[a]! - dx * right[a]!) * perPixel);
    this.redraw();
  }

  private axes(): { right: number[]; up: number[]; back: number[] } {
    const [sy, cy, sp, cp] = [Math.sin(this.camera.yaw), Math.cos(this.camera.yaw), Math.sin(this.camera.pitch), Math.cos(this.camera.pitch)];
    return { right: [cy, 0, -sy], up: [-sp * sy, cp, -sp * cy], back: [cp * sy, sp, cp * cy] };
  }

  /** From the eye to the point it looks at: the whole model fits a column at zoom 1. */
  private distance(): number {
    const aspect = this.el.clientWidth / (this.slots.length || 1) / (this.el.clientHeight || 1);
    return (this.radius / Math.sin(HALF_FOV) / Math.min(1, aspect || 1)) * this.camera.zoom;
  }

  private upload(): boolean {
    this.ctx ??= createContext(this.el);
    if (!this.ctx) return false;
    const { gl } = this.ctx;
    for (const b of this.ctx.buffers) {
      if (!b) continue;
      gl.deleteBuffer(b.position);
      gl.deleteBuffer(b.normal);
    }
    const buffer = (data: Float32Array<ArrayBuffer> | Int8Array<ArrayBuffer>): WebGLBuffer => {
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      return b;
    };
    this.ctx.buffers = this.slots.map((m) => m && { position: buffer(m.positions), normal: buffer(m.normals), count: m.triangles * 3 });
    this.redraw();
    return true;
  }

  private redraw(): void {
    this.frame ||= requestAnimationFrame(() => {
      this.frame = 0;
      this.draw();
    });
  }

  private draw(): void {
    const el = this.el;
    if (!this.ctx || !el.clientWidth || !el.clientHeight) return;
    const { gl, uniform, buffers } = this.ctx;
    const [width, height] = [Math.round(el.clientWidth * devicePixelRatio), Math.round(el.clientHeight * devicePixelRatio)];
    if (el.width !== width || el.height !== height) Object.assign(el, { width, height });
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const { right, up, back } = this.axes();
    const distance = this.distance();
    const reach = this.radius + Math.hypot(...this.camera.pan);
    const near = Math.max(distance - reach, distance * 0.001, this.radius * 0.0005);
    const far = distance + reach;
    const column = width / buffers.length;
    const focal = 1 / Math.tan(HALF_FOV);
    gl.uniformMatrix3fv(uniform("rotation"), false, [0, 1, 2].flatMap((a) => [right[a]!, up[a]!, back[a]!]));
    gl.uniform3fv(uniform("target"), this.center.map((x, a) => x + this.camera.pan[a]!));
    gl.uniform1f(uniform("distance"), distance);
    gl.uniform4f(uniform("projection"), (focal * height) / column, focal, (far + near) / (near - far), (2 * far * near) / (near - far));
    buffers.forEach((b, i) => {
      if (!b) return;
      gl.viewport(Math.round(i * column), 0, Math.round(column), height);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.position);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.normal);
      gl.vertexAttribPointer(1, 3, gl.BYTE, true, 4, 0);
      gl.drawArrays(gl.TRIANGLES, 0, b.count);
    });
  }
}

function createContext(canvas: HTMLCanvasElement): Gl | null {
  const gl = canvas.getContext("webgl", { antialias: true });
  if (!gl || gl.isContextLost()) return null;
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.bindAttribLocation(program, 0, "position");
  gl.bindAttribLocation(program, 1, "normal");
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  gl.enableVertexAttribArray(0);
  gl.enableVertexAttribArray(1);
  gl.enable(gl.DEPTH_TEST);
  gl.clearColor(0, 0, 0, 0);
  return { gl, uniform: (name) => gl.getUniformLocation(program, name), buffers: [] };
}
