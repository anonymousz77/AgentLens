// The session event display in WebGL. One detector (tracker layers, a
// calorimeter, muon chambers) is built once; each event adds its tracks,
// lights the modules they cross and fills the calorimeter. Renders on demand:
// the loop runs only while something moves and the canvas is on screen, and
// the idle rotation only where the GPU keeps up with it (motion.ts).

import * as THREE from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { DETECTOR, layoutEvent, type EventLayout, type Signal, type Vec3 } from "./layout";
import type { LayerKind, SessionEvent } from "./model";
import { IdleMotion, isSoftwareRenderer } from "./motion";
import { PALETTE, ROLE_COLOR, SIGNAL_COLOR } from "./palette";

const TAU = Math.PI * 2;
// Nearly face-on, like a published event display: the cross-section reads
// first, and a slight tilt shows the barrel has depth. Drag supplies the rest.
const REST = { x: -0.1, y: 0.16 };
const EDGE_COLOR = "#4a443a";
const PITCH_LIMIT = { min: -1.25, max: 0.75 };

export type AnchorKey = LayerKind | "calorimeter" | "muon";

export interface ScreenAnchor {
  key: AnchorKey;
  x: number;
  y: number;
}

/** Where the detector sits in the canvas, in CSS pixels. */
export interface DisplayFrame {
  centerX: number;
  centerY: number;
  /** Radius the outermost chamber should have on screen. */
  radius: number;
}

export interface EventDisplayOptions {
  reducedMotion: boolean;
  /** Places the detector in the canvas; defaults to centred and fitted. */
  frame?: (width: number, height: number) => DisplayFrame;
  /** Called when the pointer isolates a file (or clears it with null). */
  onHover?: (file: number | null) => void;
  /**
   * Called with the file under a click or tap (null for empty space). The
   * caller owns the pin: it decides whether that toggles, and shows the
   * result through focusFile.
   */
  onSelect?: (file: number | null) => void;
  /** Called after every rendered frame with callout anchor positions in CSS pixels. */
  onFrame?: (anchors: ScreenAnchor[]) => void;
  /** Which side of the rings the callout anchors sit on (default right). */
  calloutSide?: "left" | "right";
  /** Called if the WebGL context is lost; the caller should show the static picture. */
  onContextLost?: () => void;
}

interface TrackMesh {
  mesh: THREE.Mesh<THREE.TubeGeometry, THREE.MeshBasicMaterial>;
  file: number;
  regression: boolean;
  delay: number;
}

// Inner layers sit higher, outer ones lower, so leaders drawn to a column of
// labels in this order never cross. Keep in step with site/src/scripts/hero.ts.
const ANCHORS: Array<{ key: AnchorKey; radius: number; angle: number }> = [
  { key: "test", radius: DETECTOR.layers[0].outer, angle: 0.374 * Math.PI },
  { key: "type", radius: DETECTOR.layers[1].outer, angle: 0.1 * Math.PI },
  { key: "lint", radius: DETECTOR.layers[2].outer, angle: 0 },
  { key: "calorimeter", radius: DETECTOR.calorimeter.outer, angle: -0.067 * Math.PI },
  { key: "muon", radius: DETECTOR.muon.outer, angle: -0.124 * Math.PI },
];

function color(hex: string): THREE.Color {
  return new THREE.Color(hex);
}

/**
 * The WebGL implementation's name. Browsers that report a generic RENDERER
 * (Chromium: "WebKit WebGL") expose the real one through WEBGL_debug_renderer_info;
 * Firefox reports it directly and deprecates the extension, so ask it last.
 */
function rendererName(gl: WebGLRenderingContext | WebGL2RenderingContext): string | null {
  try {
    const plain = gl.getParameter(gl.RENDERER);
    if (typeof plain === "string" && plain !== "" && !/^webkit webgl$/i.test(plain)) return plain;
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const unmasked = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null;
    return typeof unmasked === "string" ? unmasked : null;
  } catch {
    return null;
  }
}

/** Places a box so its local y points outward at azimuth `angle`. */
function radialMatrix(radius: number, angle: number, z = 0, scale = new THREE.Vector3(1, 1, 1)): THREE.Matrix4 {
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), angle - Math.PI / 2);
  m.compose(new THREE.Vector3(radius * Math.cos(angle), radius * Math.sin(angle), z), q, scale);
  return m;
}

export class EventDisplay {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(30, 1, 0.1, 100);
  private readonly root = new THREE.Group();
  private readonly eventGroup = new THREE.Group();
  private readonly pmrem: THREE.PMREMGenerator;
  private readonly disposables: Array<{ dispose(): void }> = [];

  private layerMeshes = new Map<LayerKind | "muon", THREE.InstancedMesh>();
  private caloCells!: THREE.InstancedMesh;
  private caloBase: THREE.Matrix4[] = [];
  private caloTarget: Array<{ lit: boolean; signal: Signal; order: number }> = [];
  private tracks: TrackMesh[] = [];
  private layout: EventLayout | null = null;

  private rotation = { ...REST };
  private velocity = { x: 0, y: 0 };
  private dragging = false;
  private dragDistance = 0;
  private last = { x: 0, y: 0 };
  private lastInteraction = 0;
  private hovered: number | null = null;
  private selected: number | null = null;
  private replayStart = 0;
  private replaying = false;
  private visible = true;
  private frame = 0;
  private lastTime = 0;
  private disposed = false;
  private readonly idleMotion: IdleMotion;
  private readonly resizeObserver: ResizeObserver;
  private readonly intersectionObserver: IntersectionObserver;

  constructor(
    private readonly container: HTMLElement,
    private readonly options: EventDisplayOptions,
  ) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    const software = isSoftwareRenderer(rendererName(this.renderer.getContext()));
    this.idleMotion = new IdleMotion(!options.reducedMotion && !software);
    // A software rasteriser pays for every pixel on the CPU: no high-DPI buffer there.
    this.renderer.setPixelRatio(software ? 1 : Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    const canvas = this.renderer.domElement;
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.display = "block";
    canvas.style.touchAction = "pan-y";
    canvas.setAttribute("aria-hidden", "true");
    container.appendChild(canvas);

    this.pmrem = new THREE.PMREMGenerator(this.renderer);
    const env = this.pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environment = env;
    this.scene.environmentIntensity = 0.6;
    this.disposables.push(env);

    const key = new THREE.DirectionalLight(0xfff1d6, 1.4);
    key.position.set(4, 6, 9);
    this.scene.add(key, new THREE.AmbientLight(0xffffff, 0.15));

    this.scene.add(this.root);
    this.root.add(this.eventGroup);
    this.buildDetector();
    this.applyRotation();

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.intersectionObserver = new IntersectionObserver(([entry]) => {
      this.visible = entry?.isIntersecting ?? true;
      if (this.visible) this.wake();
    });
    this.intersectionObserver.observe(container);

    canvas.addEventListener("pointerdown", this.onPointerDown);
    canvas.addEventListener("pointermove", this.onPointerMove);
    canvas.addEventListener("pointerup", this.onPointerUp);
    canvas.addEventListener("pointercancel", this.onPointerUp);
    canvas.addEventListener("pointerleave", this.onPointerLeave);
    canvas.addEventListener("webglcontextlost", this.onContextLost);
    document.addEventListener("visibilitychange", this.wake);

    this.resize();
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  setEvent(event: SessionEvent): void {
    this.clearEvent();
    const layout = layoutEvent(event);
    this.layout = layout;
    this.hovered = null;
    this.selected = null;

    layout.tracks.forEach((t, index) => {
      const curve = new THREE.CatmullRomCurve3(t.points.map((p: Vec3) => new THREE.Vector3(p[0], p[1], p[2])));
      const segments = Math.min(420, Math.max(24, t.points.length * 2));
      const geometry = new THREE.TubeGeometry(curve, segments, t.width * 1.5, t.regression ? 8 : 6, false);
      const material = new THREE.MeshBasicMaterial({
        color: color(t.regression ? (t.severe ? PALETTE.red : PALETTE.copper) : ROLE_COLOR[t.role]),
        transparent: true,
        opacity: 1,
        // Tracks read over the detector, as in an event display.
        depthTest: false,
      });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.renderOrder = t.regression ? 3 : 2;
      this.eventGroup.add(mesh);
      this.tracks.push({ mesh, file: t.file, regression: t.regression, delay: Math.min(index * 14, 320) });
    });

    const vertex = new THREE.Mesh(
      new THREE.SphereGeometry(0.075, 16, 12),
      new THREE.MeshBasicMaterial({ color: color(PALETTE.ivory) }),
    );
    this.eventGroup.add(vertex);

    // Calorimeter targets: how many cells each wedge lights.
    const calo = DETECTOR.calorimeter;
    const lit = new Map(layout.deposits.map((d) => [d.wedge, d]));
    this.caloTarget = [];
    for (let w = 0; w < calo.wedges; w++) {
      const d = lit.get(w);
      const n = d ? Math.max(1, Math.round(d.energy * calo.cells)) : 0;
      for (let c = 0; c < calo.cells; c++) {
        this.caloTarget.push({ lit: c < n, signal: d?.signal ?? "track", order: c });
      }
    }

    this.replayStart = performance.now();
    this.replaying = true;
    this.applyProgress(this.options.reducedMotion ? Number.POSITIVE_INFINITY : 0);
    if (this.options.reducedMotion) this.replaying = false;
    this.wake();
  }

  /** Isolates one file's tracks (others dim); null shows everything. */
  focusFile(file: number | null): void {
    this.selected = file;
    this.applyFocus();
  }

  /** Puts the detector back at its resting angle. */
  resetView(): void {
    this.rotation = { ...REST };
    this.velocity = { x: 0, y: 0 };
    this.applyRotation();
    this.wake();
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    this.resizeObserver.disconnect();
    this.intersectionObserver.disconnect();
    document.removeEventListener("visibilitychange", this.wake);
    const canvas = this.renderer.domElement;
    canvas.removeEventListener("pointerdown", this.onPointerDown);
    canvas.removeEventListener("pointermove", this.onPointerMove);
    canvas.removeEventListener("pointerup", this.onPointerUp);
    canvas.removeEventListener("pointercancel", this.onPointerUp);
    canvas.removeEventListener("pointerleave", this.onPointerLeave);
    canvas.removeEventListener("webglcontextlost", this.onContextLost);
    this.clearEvent();
    for (const d of this.disposables) d.dispose();
    this.pmrem.dispose();
    this.renderer.dispose();
    canvas.remove();
  }

  // ── Detector construction ───────────────────────────────────────────────────

  private steel(hex: string, roughness = 0.6): THREE.MeshStandardMaterial {
    // Mostly diffuse: a high metalness turns dark albedo into mud.
    const m = new THREE.MeshStandardMaterial({ color: color(hex), metalness: 0.2, roughness });
    this.disposables.push(m);
    return m;
  }

  /** 1px machined edges for every instance of a box, merged into one draw call. */
  private addEdges(geometry: THREE.BufferGeometry, matrices: THREE.Matrix4[]): void {
    const edges = new THREE.EdgesGeometry(geometry);
    const src = edges.getAttribute("position");
    const out = new Float32Array(src.count * 3 * matrices.length);
    const v = new THREE.Vector3();
    let o = 0;
    for (const m of matrices) {
      for (let i = 0; i < src.count; i++) {
        v.fromBufferAttribute(src, i).applyMatrix4(m);
        out[o++] = v.x;
        out[o++] = v.y;
        out[o++] = v.z;
      }
    }
    edges.dispose();
    const merged = new THREE.BufferGeometry();
    merged.setAttribute("position", new THREE.BufferAttribute(out, 3));
    const material = new THREE.LineBasicMaterial({ color: color(EDGE_COLOR) });
    this.disposables.push(merged, material);
    this.root.add(new THREE.LineSegments(merged, material));
  }

  private buildDetector(): void {
    const moduleMaterial = this.steel("#ffffff", 0.55);

    // Tracker layers: rings of modules; hits recolour individual modules.
    for (const layer of DETECTOR.layers) {
      const mid = (layer.inner + layer.outer) / 2;
      const width = ((TAU * mid) / layer.segments) * 0.86;
      const geometry = new THREE.BoxGeometry(width, layer.outer - layer.inner, layer.halfLength * 2);
      this.disposables.push(geometry);
      const mesh = new THREE.InstancedMesh(geometry, moduleMaterial, layer.segments);
      const matrices: THREE.Matrix4[] = [];
      for (let s = 0; s < layer.segments; s++) {
        const m = radialMatrix(mid, ((s + 0.5) / layer.segments) * TAU);
        matrices.push(m);
        mesh.setMatrixAt(s, m);
        mesh.setColorAt(s, color(PALETTE.steel3));
      }
      this.root.add(mesh);
      this.addEdges(geometry, matrices);
      this.layerMeshes.set(layer.kind, mesh);
      this.addRing(layer.inner - 0.03, 0.012, layer.halfLength + 0.02);
    }

    // Calorimeter: wedges of stacked cells.
    const calo = DETECTOR.calorimeter;
    const depth = (calo.outer - calo.inner) / calo.cells;
    const cellGeometry = new THREE.BoxGeometry(1, depth * 0.86, calo.halfLength * 2);
    this.disposables.push(cellGeometry);
    this.caloCells = new THREE.InstancedMesh(cellGeometry, this.steel("#ffffff"), calo.wedges * calo.cells);
    this.caloCells.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    let i = 0;
    for (let w = 0; w < calo.wedges; w++) {
      const angle = ((w + 0.5) / calo.wedges) * TAU;
      for (let c = 0; c < calo.cells; c++) {
        const r = calo.inner + (c + 0.5) * depth;
        const width = ((TAU * r) / calo.wedges) * 0.9;
        const m = radialMatrix(r, angle, 0, new THREE.Vector3(width, 1, 1));
        this.caloBase.push(m);
        this.caloCells.setMatrixAt(i, m);
        this.caloCells.setColorAt(i, color(PALETTE.steel2));
        i++;
      }
    }
    this.root.add(this.caloCells);
    // Cell housings stay at full depth; the cells inside fill as energy arrives.
    this.addEdges(cellGeometry, this.caloBase);
    this.addRing(calo.inner - 0.04, 0.014, calo.halfLength + 0.03);
    this.addRing(calo.outer + 0.04, 0.014, calo.halfLength + 0.03);

    // Muon chambers.
    const mu = DETECTOR.muon;
    const muMid = (mu.inner + mu.outer) / 2;
    const muGeometry = new THREE.BoxGeometry(((TAU * muMid) / mu.chambers) * 0.88, mu.outer - mu.inner, mu.halfLength * 2);
    this.disposables.push(muGeometry);
    const muMesh = new THREE.InstancedMesh(muGeometry, this.steel("#ffffff", 0.65), mu.chambers);
    const muMatrices: THREE.Matrix4[] = [];
    for (let c = 0; c < mu.chambers; c++) {
      const m = radialMatrix(muMid, ((c + 0.5) / mu.chambers) * TAU);
      muMatrices.push(m);
      muMesh.setMatrixAt(c, m);
      muMesh.setColorAt(c, color(PALETTE.steel2));
    }
    this.root.add(muMesh);
    this.addEdges(muGeometry, muMatrices);
    this.layerMeshes.set("muon", muMesh);

    // Beam pipe.
    const pipeGeometry = new THREE.CylinderGeometry(DETECTOR.beamPipe, DETECTOR.beamPipe, 7, 32, 1, true);
    pipeGeometry.rotateX(Math.PI / 2);
    this.disposables.push(pipeGeometry);
    const pipeMaterial = new THREE.MeshStandardMaterial({
      color: color(PALETTE.steelLight),
      metalness: 0.9,
      roughness: 0.3,
      transparent: true,
      opacity: 0.45,
      side: THREE.DoubleSide,
    });
    this.disposables.push(pipeMaterial);
    this.root.add(new THREE.Mesh(pipeGeometry, pipeMaterial));
  }

  /** A thin brushed-gold hoop at both faces of a layer. */
  private addRing(radius: number, tube: number, z: number): void {
    const geometry = new THREE.TorusGeometry(radius, tube, 6, 160);
    this.disposables.push(geometry);
    const material = new THREE.MeshStandardMaterial({ color: color(PALETTE.gold), metalness: 1, roughness: 0.28 });
    this.disposables.push(material);
    for (const side of [-1, 1]) {
      const ring = new THREE.Mesh(geometry, material);
      ring.position.z = side * z;
      this.root.add(ring);
    }
  }

  private clearEvent(): void {
    for (const child of [...this.eventGroup.children]) {
      this.eventGroup.remove(child);
      if (child instanceof THREE.Mesh) {
        child.geometry.dispose();
        (child.material as THREE.Material).dispose();
      }
    }
    this.tracks = [];
    for (const [, mesh] of this.layerMeshes) {
      for (let s = 0; s < mesh.count; s++) mesh.setColorAt(s, color(PALETTE.steel3));
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
    const muon = this.layerMeshes.get("muon");
    if (muon) {
      for (let s = 0; s < muon.count; s++) muon.setColorAt(s, color(PALETTE.steel2));
      if (muon.instanceColor) muon.instanceColor.needsUpdate = true;
    }
  }

  // ── Replay animation ────────────────────────────────────────────────────────

  /** Applies replay state at `elapsed` ms after the event started. */
  private applyProgress(elapsed: number): boolean {
    let running = false;
    for (const t of this.tracks) {
      const p = Math.min(1, Math.max(0, (elapsed - t.delay) / (t.regression ? 700 : 900)));
      const eased = 1 - (1 - p) ** 3;
      const index = t.mesh.geometry.index;
      if (index) {
        const step = 6 * (t.mesh.geometry.parameters.radialSegments);
        const count = Math.floor((index.count / step) * eased) * step;
        t.mesh.geometry.setDrawRange(0, count);
      }
      if (p < 1) running = true;
    }

    // Hits light once the tracks have crossed the tracker.
    const hitsOn = elapsed >= 380;
    if (this.layout) {
      for (const h of this.layout.hits) {
        const mesh = this.layerMeshes.get(h.layer);
        if (!mesh) continue;
        const on = h.layer === "muon" ? elapsed >= 700 : hitsOn;
        const lit = h.signal === "track" ? PALETTE.goldDeep : SIGNAL_COLOR[h.signal];
        const c = on ? lit : h.layer === "muon" ? PALETTE.steel2 : PALETTE.steel3;
        mesh.setColorAt(h.segment, color(c));
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      }
      if (elapsed < 700) running = true;
    }

    // Calorimeter cells fill inside-out after the tracks arrive.
    const scale = new THREE.Vector3();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    this.caloTarget.forEach((cell, i) => {
      const start = 520 + cell.order * 70;
      const p = cell.lit ? Math.min(1, Math.max(0, (elapsed - start) / 260)) : 0;
      if (cell.lit && p < 1) running = true;
      const base = this.caloBase[i]!;
      base.decompose(pos, quat, scale);
      const m = new THREE.Matrix4().compose(pos, quat, new THREE.Vector3(scale.x, 0.25 + 0.75 * (cell.lit ? p : 1), 1));
      this.caloCells.setMatrixAt(i, m);
      const hex = cell.lit && p > 0 ? SIGNAL_COLOR[cell.signal] : PALETTE.steel2;
      this.caloCells.setColorAt(i, color(hex));
    });
    this.caloCells.instanceMatrix.needsUpdate = true;
    if (this.caloCells.instanceColor) this.caloCells.instanceColor.needsUpdate = true;
    return running;
  }

  private applyFocus(): void {
    const focus = this.hovered ?? this.selected;
    for (const t of this.tracks) {
      const on = focus === null || t.file === focus;
      t.mesh.material.opacity = on ? 1 : 0.12;
      t.mesh.renderOrder = on ? (t.regression ? 4 : 3) : 1;
    }
    this.wake();
  }

  // ── Render loop ─────────────────────────────────────────────────────────────

  private readonly wake = (): void => {
    if (this.disposed || this.frame !== 0) return;
    this.lastTime = performance.now();
    this.frame = requestAnimationFrame(this.tick);
  };

  private readonly tick = (now: number): void => {
    this.frame = 0;
    if (this.disposed) return;
    const interval = now - this.lastTime;
    const dt = Math.min(64, interval);
    this.lastTime = now;

    let moving = false;
    if (this.replaying) {
      this.replaying = this.applyProgress(now - this.replayStart);
      moving = moving || this.replaying;
    }
    if (!this.dragging && (Math.abs(this.velocity.x) > 1e-4 || Math.abs(this.velocity.y) > 1e-4)) {
      this.rotation.y += this.velocity.x;
      this.rotation.x = Math.min(PITCH_LIMIT.max, Math.max(PITCH_LIMIT.min, this.rotation.x + this.velocity.y));
      const decay = Math.pow(0.9, dt / 16.7);
      this.velocity.x *= decay;
      this.velocity.y *= decay;
      moving = true;
    }
    let idle = this.idleMotion.enabled && !this.dragging && now - this.lastInteraction > 2500;
    if (idle) {
      this.idleMotion.idleFrame(interval);
      idle = this.idleMotion.enabled;
    }
    if (idle) {
      this.rotation.y += 0.02 * (dt / 1000);
      moving = true;
    }
    this.applyRotation();
    this.render();

    const onScreen = this.visible && document.visibilityState === "visible";
    if ((moving || this.dragging) && onScreen) {
      this.frame = requestAnimationFrame(this.tick);
    }
  };

  private applyRotation(): void {
    this.root.rotation.set(this.rotation.x, this.rotation.y, 0, "YXZ");
  }

  private render(): void {
    this.renderer.render(this.scene, this.camera);
    if (this.options.onFrame) this.options.onFrame(this.anchors());
  }

  private anchors(): ScreenAnchor[] {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.root.updateMatrixWorld();
    const mirror = this.options.calloutSide === "left";
    return ANCHORS.map(({ key, radius, angle }) => {
      const a = mirror ? Math.PI - angle : angle;
      const v = new THREE.Vector3(radius * Math.cos(a), radius * Math.sin(a), 0)
        .applyMatrix4(this.root.matrixWorld)
        .project(this.camera);
      return { key, x: ((v.x + 1) / 2) * rect.width, y: ((1 - v.y) / 2) * rect.height };
    });
  }

  private resize(): void {
    const { clientWidth: w, clientHeight: h } = this.container;
    if (w === 0 || h === 0) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    const frame = this.options.frame?.(w, h) ?? { centerX: w / 2, centerY: h / 2, radius: Math.min(w, h) * 0.47 };
    // Distance at which the outer chamber (radius ~4.9 with tilt) spans frame.radius pixels.
    const tan = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    this.camera.position.set(0, 0, (4.9 * h) / (2 * frame.radius * tan));
    // Shift the picture so the detector centre lands on frame.centerX/Y.
    this.camera.setViewOffset(w, h, w / 2 - frame.centerX, h / 2 - frame.centerY, w, h);
    this.camera.updateProjectionMatrix();
    this.render();
  }

  // ── Pointer interaction ─────────────────────────────────────────────────────

  /**
   * Nearest track to the pointer in screen space (within 14 px). Tracks are a
   * few pixels wide, so a ray test against the tubes would be too fussy.
   */
  private pick(event: PointerEvent): number | null {
    if (!this.layout) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    this.root.updateMatrixWorld();
    const v = new THREE.Vector3();
    let best: { file: number; d: number } | null = null;
    for (const t of this.layout.tracks) {
      for (let i = 0; i < t.points.length; i += 2) {
        const p = t.points[i]!;
        v.set(p[0], p[1], p[2]).applyMatrix4(this.root.matrixWorld).project(this.camera);
        const d = Math.hypot(((v.x + 1) / 2) * rect.width - px, ((1 - v.y) / 2) * rect.height - py);
        if (d < 14 && (best === null || d < best.d)) best = { file: t.file, d };
      }
    }
    return best?.file ?? null;
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    this.dragging = true;
    this.dragDistance = 0;
    this.last = { x: event.clientX, y: event.clientY };
    this.velocity = { x: 0, y: 0 };
    this.lastInteraction = performance.now();
    this.renderer.domElement.setPointerCapture(event.pointerId);
    this.wake();
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (this.dragging) {
      const dx = event.clientX - this.last.x;
      const dy = event.clientY - this.last.y;
      this.last = { x: event.clientX, y: event.clientY };
      this.dragDistance += Math.abs(dx) + Math.abs(dy);
      this.rotation.y += dx * 0.0065;
      this.rotation.x = Math.min(PITCH_LIMIT.max, Math.max(PITCH_LIMIT.min, this.rotation.x + dy * 0.0065));
      this.velocity = { x: dx * 0.0065, y: dy * 0.0065 };
      this.lastInteraction = performance.now();
      this.wake();
      return;
    }
    if (event.pointerType !== "mouse") return;
    const file = this.pick(event);
    this.renderer.domElement.style.cursor = file === null ? "grab" : "pointer";
    if (file !== this.hovered) {
      this.hovered = file;
      this.applyFocus();
      this.options.onHover?.(file);
    }
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (!this.dragging) return;
    this.dragging = false;
    this.lastInteraction = performance.now();
    if (this.renderer.domElement.hasPointerCapture(event.pointerId)) {
      this.renderer.domElement.releasePointerCapture(event.pointerId);
    }
    if (event.type === "pointerup" && this.dragDistance < 5) {
      this.options.onSelect?.(this.pick(event));
    }
    this.wake();
  };

  private readonly onPointerLeave = (): void => {
    if (this.hovered !== null) {
      this.hovered = null;
      this.applyFocus();
      this.options.onHover?.(null);
    }
  };

  private readonly onContextLost = (event: Event): void => {
    event.preventDefault();
    this.options.onContextLost?.();
  };
}
