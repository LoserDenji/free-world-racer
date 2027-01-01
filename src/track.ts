import * as THREE from 'three';

export const ROAD_HALF_WIDTH = 7.0;
export const WALL_OFFSET = 8.2;
export const TOTAL_LAPS = 3;
export const TRACK_SAMPLES = 900;

const TAU = Math.PI * 2;

export interface TrackSample {
  x: number;
  z: number;
  tx: number;
  tz: number;
  rx: number;
  rz: number;
  s: number;
  yaw: number;
}

export interface Pose {
  x: number;
  z: number;
  yaw: number;
}

export interface TrackFrame {
  x: number;
  z: number;
  tx: number;
  tz: number;
  rx: number;
  rz: number;
  yaw: number;
  s: number;
}

export interface Corner {
  s: number;
  turnRight: boolean;
  /** +1 puts the sign on the right side of the road, -1 on the left. */
  outerSide: 1 | -1;
  radius: number;
}

export interface NearestResult {
  index: number;
  s: number;
  distance: number;
  lateral: number;
  sample: TrackSample;
}

interface Vec2 {
  x: number;
  z: number;
}

const mod = (n: number, m: number): number => ((n % m) + m) % m;

function makeRng(seed: number): () => number {
  let s = seed;
  return () => {
    s += 0x6d2b79f5;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeAsphaltTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#30333a';
  ctx.fillRect(0, 0, size, size);

  const rng = makeRng(1337);
  for (let i = 0; i < 5200; i++) {
    const x = rng() * size;
    const y = rng() * size;
    const r = 0.4 + rng() * 1.5;
    const light = rng() > 0.5;
    ctx.fillStyle = light
      ? `rgba(255,255,255,${0.025 + rng() * 0.07})`
      : `rgba(0,0,0,${0.05 + rng() * 0.12})`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.fill();
  }

  // Two faint tire-wear bands.
  for (const cx of [size * 0.28, size * 0.72]) {
    const grad = ctx.createLinearGradient(cx - 26, 0, cx + 26, 0);
    grad.addColorStop(0, 'rgba(0,0,0,0)');
    grad.addColorStop(0.5, 'rgba(0,0,0,0.12)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(cx - 26, 0, 52, size);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
}

type RGB = [number, number, number];

function rgb(hex: string): RGB {
  const c = new THREE.Color(hex);
  return [c.r, c.g, c.b];
}

class MeshBuilder {
  private positions: number[] = [];
  private colors: number[] = [];
  private indices: number[] = [];

  /** Corners: left/right at the start of a span, then left/right at its end. */
  addQuad(
    aL: [number, number, number],
    aR: [number, number, number],
    bL: [number, number, number],
    bR: [number, number, number],
    color: RGB,
  ): void {
    const base = this.positions.length / 3;
    this.positions.push(...aL, ...aR, ...bL, ...bR);
    for (let i = 0; i < 4; i++) this.colors.push(color[0], color[1], color[2]);
    // Vertices are [start-left, start-right, end-left, end-right]; wind counter-clockwise from above.
    this.indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
  }

  build(): THREE.BufferGeometry {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3));
    geometry.setIndex(this.indices);
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    return geometry;
  }
}

export class Track {
  readonly samples: TrackSample[] = [];
  readonly count = TRACK_SAMPLES;
  readonly length: number;
  readonly halfWidth = ROAD_HALF_WIDTH;
  readonly wallOffset = WALL_OFFSET;
  readonly corners: Corner[];
  /** Seed used to build this track. Add ?seed=N to the URL to replay one. */
  readonly seed: number;

  private readonly coarse: TrackSample[];
  private readonly radius: number;
  private readonly waves: { k: number; amp: number; phase: number }[];
  private startTheta = 0;

  constructor(seed?: number) {
    let resolved = seed;
    if (resolved === undefined) {
      try {
        const q = new URLSearchParams(location.search).get('seed');
        if (q !== null && q !== '') {
          const n = Number.parseInt(q, 10);
          if (Number.isFinite(n)) resolved = n;
        }
      } catch {
        // No URL search available (for example in a worker). Use a random seed.
      }
    }
    this.seed = resolved === undefined ? Math.floor(Math.random() * 0x100000000) : resolved >>> 0;
    const rng = makeRng(this.seed || 1);
    // A closed loop made of a base radius plus a few random waves. The wave
    // sizes stay small enough that the road never crosses itself.
    this.radius = 160 + rng() * 35;
    const specs: [number, number][] = [
      [2, 24 + rng() * 14],
      [3, 14 + rng() * 10],
      [4, rng() * 12],
      [5, rng() * 7],
    ];
    this.waves = specs.map(([k, amp]) => ({ k, amp, phase: rng() * TAU }));
    this.startTheta = this.findStartTheta();

    for (let i = 0; i < this.count; i++) {
      const t = i / this.count;
      const p = this.centerAt(t);
      const a = this.centerAt(t - 0.0002);
      const b = this.centerAt(t + 0.0002);
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const len = Math.hypot(dx, dz) || 1;
      const tx = dx / len;
      const tz = dz / len;
      this.samples.push({
        x: p.x,
        z: p.z,
        tx,
        tz,
        rx: -tz,
        rz: tx,
        s: 0,
        yaw: Math.atan2(tx, tz),
      });
    }

    let total = 0;
    for (let i = 0; i < this.count; i++) {
      this.samples[i].s = total;
      const next = this.samples[(i + 1) % this.count];
      total += Math.hypot(next.x - this.samples[i].x, next.z - this.samples[i].z);
    }
    this.length = total;

    this.coarse = this.samples.filter((_, i) => i % 4 === 0);
    this.corners = this.findCorners();
  }

  /** Point on the base loop at angle theta, before the start-line rotation. */
  private rawCenterAt(theta: number): Vec2 {
    let r = this.radius;
    for (const w of this.waves) r += w.amp * Math.sin(w.k * theta + w.phase);
    return { x: r * Math.cos(theta), z: r * Math.sin(theta) };
  }

  /**
   * Pick the straightest part of the loop for the start line. The grid needs a
   * clean straight on both sides of s = 0.
   */
  private findStartTheta(): number {
    const span = 0.04 * TAU;
    let best = 0;
    let bestBend = Infinity;
    const steps = 128;
    for (let i = 0; i < steps; i++) {
      const theta = (i / steps) * TAU;
      const a = this.rawCenterAt(theta - span);
      const p = this.rawCenterAt(theta);
      const b = this.rawCenterAt(theta + span);
      let before = Math.atan2(p.x - a.x, p.z - a.z);
      let after = Math.atan2(b.x - p.x, b.z - p.z);
      let bend = after - before;
      if (bend > Math.PI) bend -= TAU;
      if (bend < -Math.PI) bend += TAU;
      if (Math.abs(bend) < bestBend) {
        bestBend = Math.abs(bend);
        best = theta;
      }
    }
    return best;
  }

  /** Center line of the single closed road. */
  private centerAt(t: number): Vec2 {
    const theta = mod(t, 1) * TAU + this.startTheta;
    return this.rawCenterAt(theta);
  }

  /** Smallest distance from a world point to the road center line. */
  distanceTo(x: number, z: number): number {
    let best = Infinity;
    for (const s of this.coarse) {
      const dx = x - s.x;
      const dz = z - s.z;
      const d = dx * dx + dz * dz;
      if (d < best) best = d;
    }
    return Math.sqrt(best);
  }

  /** Point at arc length s (metres, wraps around) and lateral offset (+ = right). */
  pointAtS(s: number, lateral = 0, y = 0): [number, number, number] {
    const u = (mod(s, this.length) / this.length) * this.count;
    const i0 = Math.floor(u) % this.count;
    const i1 = (i0 + 1) % this.count;
    const a = u - Math.floor(u);
    const A = this.samples[i0];
    const B = this.samples[i1];
    const rx = A.rx + (B.rx - A.rx) * a;
    const rz = A.rz + (B.rz - A.rz) * a;
    return [
      A.x + (B.x - A.x) * a + rx * lateral,
      y,
      A.z + (B.z - A.z) * a + rz * lateral,
    ];
  }

  frameAtS(s: number): TrackFrame {
    const u = (mod(s, this.length) / this.length) * this.count;
    const i0 = Math.floor(u) % this.count;
    const i1 = (i0 + 1) % this.count;
    const a = u - Math.floor(u);
    const A = this.samples[i0];
    const B = this.samples[i1];
    let tx = A.tx + (B.tx - A.tx) * a;
    let tz = A.tz + (B.tz - A.tz) * a;
    const len = Math.hypot(tx, tz) || 1;
    tx /= len;
    tz /= len;
    return {
      x: A.x + (B.x - A.x) * a,
      z: A.z + (B.z - A.z) * a,
      tx,
      tz,
      rx: -tz,
      rz: tx,
      yaw: Math.atan2(tx, tz),
      s: mod(s, this.length),
    };
  }

  poseAtS(s: number, lateral = 0): Pose {
    const f = this.frameAtS(s);
    return { x: f.x + f.rx * lateral, z: f.z + f.rz * lateral, yaw: f.yaw };
  }

  indexAtS(s: number): number {
    return Math.floor((mod(s, this.length) / this.length) * this.count) % this.count;
  }

  nearest(x: number, z: number, hint: number): NearestResult {
    const n = this.count;
    let bestIdx = -1;
    let bestD = Infinity;
    let found = false;

    const search = (from: number, to: number): void => {
      for (let k = from; k <= to; k++) {
        const i = mod(k, n);
        const smp = this.samples[i];
        const dx = x - smp.x;
        const dz = z - smp.z;
        const d = dx * dx + dz * dz;
        if (d < bestD) {
          bestD = d;
          bestIdx = i;
          found = true;
        }
      }
    };

    search(hint - 35, hint + 55);
    if (!found || bestD > 50 * 50) {
      bestD = Infinity;
      bestIdx = 0;
      search(0, n - 1);
    }
    const smp = this.samples[bestIdx];
    const lateral = (x - smp.x) * smp.rx + (z - smp.z) * smp.rz;
    return { index: bestIdx, s: smp.s, distance: Math.sqrt(bestD), lateral, sample: smp };
  }

  private findCorners(): Corner[] {
    const n = this.count;
    const candidates: Corner[] = [];
    const span = 6;
    for (let i = 0; i < n; i++) {
      const A = this.samples[mod(i - span, n)];
      const B = this.samples[i];
      const C = this.samples[mod(i + span, n)];
      const abx = B.x - A.x;
      const abz = B.z - A.z;
      const bcx = C.x - B.x;
      const bcz = C.z - B.z;
      const acx = C.x - A.x;
      const acz = C.z - A.z;
      const cross = abx * bcz - abz * bcx;
      const area = Math.abs(cross);
      const lab = Math.hypot(abx, abz);
      const lbc = Math.hypot(bcx, bcz);
      const lac = Math.hypot(acx, acz);
      // Circumradius of the triangle A-B-C; large when the road is nearly straight.
      const radius = (lab * lbc * lac) / Math.max(2 * area, 1e-6);
      if (radius > 135 || area < 1e-4) continue;

      let dYaw = C.yaw - A.yaw;
      if (dYaw > Math.PI) dYaw -= TAU;
      if (dYaw < -Math.PI) dYaw += TAU;
      if (Math.abs(dYaw) < 0.04) continue;

      // Only keep the sharpest point in this neighbourhood.
      let sharper = false;
      for (let k = -span; k <= span; k++) {
        if (k === 0) continue;
        const O = this.samples[mod(i + k, n)];
        const O2 = this.samples[mod(i + k + span, n)];
        const O0 = this.samples[mod(i + k - span, n)];
        const oabx = O.x - O0.x;
        const oabz = O.z - O0.z;
        const obcx = O2.x - O.x;
        const obcz = O2.z - O.z;
        const oacx = O2.x - O0.x;
        const oacz = O2.z - O0.z;
        const oArea = Math.abs(oabx * obcz - oabz * obcx);
        const oRadius =
          (Math.hypot(oabx, oabz) * Math.hypot(obcx, obcz) * Math.hypot(oacx, oacz)) /
          Math.max(2 * oArea, 1e-6);
        if (oRadius < radius - 0.01) {
          sharper = true;
          break;
        }
      }
      if (sharper) continue;
      // Positive yaw change is a left turn (toward +X when heading +Z).
      candidates.push({
        s: B.s,
        turnRight: dYaw < 0,
        outerSide: dYaw > 0 ? 1 : -1,
        radius,
      });
    }

    candidates.sort((a, b) => a.radius - b.radius);
    const chosen: Corner[] = [];
    const gap = 115;
    for (const c of candidates) {
      const tooClose = chosen.some((o) => {
        const d = Math.abs(o.s - c.s);
        return Math.min(d, this.length - d) < gap;
      });
      if (!tooClose) chosen.push(c);
      if (chosen.length >= 7) break;
    }
    return chosen.sort((a, b) => a.s - b.s);
  }

  // ---------------------------------------------------------------------------
  // Visuals
  // ---------------------------------------------------------------------------

  buildVisuals(scene: THREE.Scene): void {
    const group = new THREE.Group();
    group.name = 'track';
    scene.add(group);

    // Road surface.
    const roadGeo = this.ribbon(-this.halfWidth, this.halfWidth, 0, 0, 13);
    const asphalt = makeAsphaltTexture();
    const roadMat = new THREE.MeshStandardMaterial({
      map: asphalt,
      roughness: 0.92,
      metalness: 0.02,
      color: 0xffffff,
    });
    const road = new THREE.Mesh(roadGeo, roadMat);
    road.receiveShadow = true;
    road.name = 'road';
    group.add(road);

    // Gravel shoulders that blend into the terrain.
    const shoulderColor = new THREE.Color(0xa08e70);
    const shoulderMat = new THREE.MeshStandardMaterial({
      color: shoulderColor,
      roughness: 1,
    });
    const outer = this.wallOffset + 2.3;
    const leftShoulder = new THREE.Mesh(
      this.ribbon(-outer, -(this.halfWidth + 0.62), -0.22, -0.012),
      shoulderMat,
    );
    const rightShoulder = new THREE.Mesh(
      this.ribbon(this.halfWidth + 0.62, outer, -0.012, -0.22),
      shoulderMat,
    );
    leftShoulder.receiveShadow = true;
    rightShoulder.receiveShadow = true;
    group.add(leftShoulder, rightShoulder);

    group.add(this.buildCurbs(), this.buildMarkings());
  }

  /** Vertical offset pair lets the shoulder edge drop toward the terrain. */
  private ribbon(
    l0: number,
    l1: number,
    y0: number,
    y1: number,
    vScale?: number,
    samples: TrackSample[] = this.samples,
  ): THREE.BufferGeometry {
    const n = samples.length;
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];

    for (let i = 0; i <= n; i++) {
      const smp = samples[i % n];
      const sAt = i === n ? this.length : smp.s;
      positions.push(smp.x + smp.rx * l0, y0, smp.z + smp.rz * l0);
      positions.push(smp.x + smp.rx * l1, y1, smp.z + smp.rz * l1);
      uvs.push(0, vScale ? sAt / vScale : 0, 1, vScale ? sAt / vScale : 0);
    }
    for (let i = 0; i < n; i++) {
      const aL = i * 2;
      const aR = aL + 1;
      const bL = (i + 1) * 2;
      const bR = bL + 1;
      // Counter-clockwise from above so the road faces up.
      indices.push(aL, aR, bL, aR, bR, bL);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    if (vScale) geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    return geometry;
  }

  private latPoint(smp: TrackSample, lateral: number, y: number): [number, number, number] {
    return [smp.x + smp.rx * lateral, y, smp.z + smp.rz * lateral];
  }

  private buildCurbs(): THREE.Mesh {
    const mb = new MeshBuilder();
    const red = rgb('#e8402f');
    const white = rgb('#f6f0e4');
    const n = this.count;
    const y = 0.035;
    let colorIndex = 0;
    for (let i = 0; i < n; i += 2) {
      const A = this.samples[i];
      const B = this.samples[(i + 2) % n];
      const color = colorIndex % 2 === 0 ? red : white;
      colorIndex++;
      for (const side of [-1, 1]) {
        const inner = side * (this.halfWidth + 0.015);
        const outer = side * (this.halfWidth + 0.62);
        const lo = Math.min(inner, outer);
        const hi = Math.max(inner, outer);
        mb.addQuad(
          this.latPoint(A, lo, y),
          this.latPoint(A, hi, y),
          this.latPoint(B, lo, y),
          this.latPoint(B, hi, y),
          color,
        );
      }
    }
    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.72,
      metalness: 0.0,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const mesh = new THREE.Mesh(mb.build(), mat);
    mesh.receiveShadow = true;
    mesh.name = 'curbs';
    return mesh;
  }

  private buildMarkings(): THREE.Mesh {
    const mb = new MeshBuilder();
    const white = rgb('#f3efe4');
    const dark = rgb('#131418');
    const H = this.halfWidth;
    const n = this.count;

    // Solid edge lines.
    for (let i = 0; i < n; i++) {
      const A = this.samples[i];
      const B = this.samples[(i + 1) % n];
      for (const side of [-1, 1]) {
        const lIn = side * (H - 0.46);
        const lOut = side * (H - 0.32);
        const lo = Math.min(lIn, lOut);
        const hi = Math.max(lIn, lOut);
        mb.addQuad(
          this.latPoint(A, lo, 0.026),
          this.latPoint(A, hi, 0.026),
          this.latPoint(B, lo, 0.026),
          this.latPoint(B, hi, 0.026),
          white,
        );
      }
    }

    // Dashed center line: 4 m dash, 4 m gap.
    const step = 3;
    for (let i = 0; i < n; i += step * 2) {
      for (let k = 0; k < step; k++) {
        const A = this.samples[(i + k) % n];
        const B = this.samples[(i + k + 1) % n];
        mb.addQuad(
          this.latPoint(A, -0.085, 0.026),
          this.latPoint(A, 0.085, 0.026),
          this.latPoint(B, -0.085, 0.026),
          this.latPoint(B, 0.085, 0.026),
          white,
        );
      }
    }

    // Checkered start / finish line at s = 0.
    const cols = 16;
    const rows = 2;
    const colW = (2 * H) / cols;
    const rowD = 0.85;
    for (let r = 0; r < rows; r++) {
      const s0 = (r - 1) * rowD;
      const s1 = s0 + rowD;
      for (let c = 0; c < cols; c++) {
        const l0 = -H + c * colW;
        const l1 = l0 + colW;
        const color = (r + c) % 2 === 0 ? white : dark;
        mb.addQuad(
          this.pointAtS(s0, l0, 0.03),
          this.pointAtS(s0, l1, 0.03),
          this.pointAtS(s1, l0, 0.03),
          this.pointAtS(s1, l1, 0.03),
          color,
        );
      }
    }

    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.8,
      metalness: 0.0,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const mesh = new THREE.Mesh(mb.build(), mat);
    mesh.receiveShadow = true;
    mesh.name = 'markings';
    return mesh;
  }
}

