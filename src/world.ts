import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { Track, WALL_OFFSET } from './track';

export interface WorldEnvironment {
  update(camera: THREE.Camera, _carPosition: THREE.Vector3, _dt: number): void;
  setGateLights(mode: 'off' | 'count' | 'go'): void;
}

const TAU = Math.PI * 2;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const smoothstep = (a: number, b: number, v: number): number => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const fract = (x: number): number => x - Math.floor(x);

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

function hash2(x: number, y: number): number {
  return fract(Math.sin(x * 127.1 + y * 311.7) * 43758.5453123);
}

function valueNoise(x: number, y: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi);
  const b = hash2(xi + 1, yi);
  const c = hash2(xi, yi + 1);
  const d = hash2(xi + 1, yi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

function fbm(x: number, y: number, octaves: number): number {
  let amp = 0.5;
  let freq = 1;
  let sum = 0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueNoise(x * freq, y * freq);
    norm += amp;
    amp *= 0.5;
    freq *= 2.03;
  }
  return sum / norm;
}

export function buildWorld(scene: THREE.Scene, track: Track, world: RAPIER.World): WorldEnvironment {
  // ---------------------------------------------------------------------------
  // Sky
  // ---------------------------------------------------------------------------
  scene.background = new THREE.Color('#02040a');
  scene.fog = new THREE.FogExp2(0x050814, 0.006);

  // Deep midnight gradient. No sun disc and no warm glow.
  const skyGeo = new THREE.SphereGeometry(2500, 32, 16);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      zenithColor: { value: new THREE.Color('#070d24') },
      midColor: { value: new THREE.Color('#040814') },
      horizonColor: { value: new THREE.Color('#010206') },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vec4 world = modelMatrix * vec4(position, 1.0);
        vDir = world.xyz - cameraPosition;
        gl_Position = projectionMatrix * viewMatrix * world;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 zenithColor;
      uniform vec3 midColor;
      uniform vec3 horizonColor;
      varying vec3 vDir;

      void main() {
        vec3 dir = normalize(vDir);
        float h = clamp(dir.y, 0.0, 1.0);
        vec3 col = mix(horizonColor, midColor, smoothstep(0.0, 0.16, h));
        col = mix(col, zenithColor, smoothstep(0.16, 0.7, h));
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
  const sky = new THREE.Mesh(skyGeo, skyMat);
  sky.renderOrder = -10;
  sky.frustumCulled = false;
  sky.name = 'sky';
  scene.add(sky);

  // Stars: one Points object near the sky dome edge. Fades near the horizon.
  {
    const rng = makeRng(9001);
    const COUNT = 420;
    const positions = new Float32Array(COUNT * 3);
    const colors = new Float32Array(COUNT * 3);
    const c = new THREE.Color();
    for (let i = 0; i < COUNT; i++) {
      // Distribute mostly in the upper sky.
      const y = 0.06 + rng() * 0.94;
      const r = Math.sqrt(1 - y * y);
      const a = rng() * TAU;
      const R = 2400;
      positions[i * 3] = Math.cos(a) * r * R;
      positions[i * 3 + 1] = y * R;
      positions[i * 3 + 2] = Math.sin(a) * r * R;
      // Cool white with a little variation; dimmer near the horizon.
      const b = (0.35 + rng() * 0.65) * smoothstep(0.04, 0.28, y);
      const warm = rng() * 0.12;
      c.setRGB(b * (1 - warm), b * (1 - warm * 0.3), b);
      colors[i * 3] = c.r;
      colors[i * 3 + 1] = c.g;
      colors[i * 3 + 2] = c.b;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const mat = new THREE.PointsMaterial({
      size: 3.2,
      sizeAttenuation: false,
      vertexColors: true,
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
      fog: false,
    });
    const stars = new THREE.Points(geo, mat);
    stars.renderOrder = -9;
    stars.frustumCulled = false;
    stars.name = 'stars';
    sky.add(stars);
  }

  // ---------------------------------------------------------------------------
  // Lights (night)
  // ---------------------------------------------------------------------------
  const hemi = new THREE.HemisphereLight(0x445566, 0x0a0a0f, 1.0);
  scene.add(hemi);

  const ambient = new THREE.AmbientLight(0x666666, 1.2);
  scene.add(ambient);

  // ---------------------------------------------------------------------------
  // Terrain height (used for placement only; no visible terrain mesh)
  // ---------------------------------------------------------------------------
  const heightAt = (x: number, z: number): number => {
    const d = track.distanceTo(x, z);
    const w = smoothstep(24, 82, d);
    if (w <= 0) return -0.22;

    const broad = fbm(x * 0.0075 + 11.3, z * 0.0075 - 4.2, 4);
    const detail = fbm(x * 0.022 - 3.7, z * 0.022 + 8.1, 3);
    let hill = 5 + 56 * Math.pow(broad, 1.12) + 11 * detail;

    // Central mountain inside the loop.
    const cx = x + 28;
    const cz = z - 12;
    hill += 48 * Math.exp(-(cx * cx + cz * cz) / (2 * 82 * 82));

    // A second rise on the south-east side.
    const ex = x - 170;
    const ez = z + 150;
    hill += 26 * Math.exp(-(ex * ex + ez * ez) / (2 * 70 * 70));

    return -0.22 + w * hill;
  };

  // Trees and rocks (instanced)
  // ---------------------------------------------------------------------------
  {
    const rng = makeRng(20240607);
    const dummy = new THREE.Object3D();
    const color = new THREE.Color();

    // --- Pines -------------------------------------------------------------
    const pineTrunkGeo = new THREE.CylinderGeometry(0.14, 0.24, 1.7, 6);
    pineTrunkGeo.translate(0, 0.85, 0);
    const pineParts = [
      new THREE.ConeGeometry(1.3, 2.5, 7).translate(0, 2.1, 0),
      new THREE.ConeGeometry(1.0, 2.2, 7).translate(0, 3.45, 0),
      new THREE.ConeGeometry(0.68, 1.75, 7).translate(0, 4.65, 0),
    ];
    const pineFoliageGeo = mergeGeometries(pineParts, false)!;
    const pineTrunkMat = new THREE.MeshStandardMaterial({ color: 0x5c4331, roughness: 0.95, flatShading: true });
    const pineFoliageMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.92, flatShading: true });
    const pineColors = ['#2e693c', '#38763f', '#43803f', '#2a5b3b', '#4e8a45'];
    const PINES = 145;

    const pineFoliage = new THREE.InstancedMesh(pineFoliageGeo, pineFoliageMat, PINES);
    const pineTrunks = new THREE.InstancedMesh(pineTrunkGeo, pineTrunkMat, PINES);
    pineFoliage.castShadow = true;
    pineFoliage.receiveShadow = true;
    pineTrunks.castShadow = true;
    pineFoliage.name = 'pines';
    pineTrunks.name = 'pine-trunks';

    let placed = 0;
    let attempts = 0;
    while (placed < PINES && attempts < 16000) {
      attempts++;
      let x: number;
      let z: number;
      if (placed < 145) {
        // First fill the roadside band so the track always feels alive.
        const s = rng() * track.length;
        if (s < 18 || s > track.length - 18) continue;
        const side = rng() > 0.5 ? 1 : -1;
        const lateral = side * (15.5 + rng() * 36);
        const p = track.pointAtS(s, lateral);
        x = p[0];
        z = p[2];
      } else {
        x = (rng() * 2 - 1) * 1080;
        z = (rng() * 2 - 1) * 1080;
        if (Math.hypot(x, z) > 1220) continue;
        if (track.distanceTo(x, z) < 27) continue;
      }
      const h = heightAt(x, z);
      if (h > 86) continue;
      // Skip steep faces so trunks stay planted.
      const sx = Math.abs(heightAt(x + 2.5, z) - heightAt(x - 2.5, z)) / 5;
      const sz = Math.abs(heightAt(x, z + 2.5) - heightAt(x, z - 2.5)) / 5;
      if (Math.hypot(sx, sz) > 0.85) continue;

      const scale = 0.95 + rng() * 0.95;
      dummy.position.set(x, h - 0.25, z);
      dummy.rotation.set(0, rng() * TAU, 0);
      dummy.scale.set(scale * (0.9 + rng() * 0.2), scale, scale * (0.9 + rng() * 0.2));
      dummy.updateMatrix();
      pineTrunks.setMatrixAt(placed, dummy.matrix);
      pineFoliage.setMatrixAt(placed, dummy.matrix);
      pineFoliage.setColorAt(placed, color.set(pineColors[Math.floor(rng() * pineColors.length)]));
      placed++;
    }
    pineFoliage.count = placed;
    pineTrunks.count = placed;
    pineFoliage.instanceMatrix.needsUpdate = true;
    pineTrunks.instanceMatrix.needsUpdate = true;
    if (pineFoliage.instanceColor) pineFoliage.instanceColor.needsUpdate = true;
    pineFoliage.computeBoundingSphere();
    pineTrunks.computeBoundingSphere();
    scene.add(pineTrunks, pineFoliage);

    // --- Round trees --------------------------------------------------------
    const roundTrunkGeo = new THREE.CylinderGeometry(0.18, 0.28, 2.4, 6);
    roundTrunkGeo.translate(0, 1.2, 0);
    const roundParts = [
      new THREE.IcosahedronGeometry(1.55, 1).scale(1.12, 1.0, 1.12).translate(0, 3.4, 0),
      new THREE.IcosahedronGeometry(1.05, 1).translate(0.85, 2.85, 0.25),
      new THREE.IcosahedronGeometry(0.95, 1).translate(-0.75, 3.0, -0.35),
    ];
    const roundFoliageGeo = mergeGeometries(roundParts, false)!;
    const roundFoliageMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.92, flatShading: true });
    const roundColors = ['#6d953d', '#80a040', '#5e8a3a', '#8ca649', '#527f3c'];
    const ROUND = 95;
    const roundFoliage = new THREE.InstancedMesh(roundFoliageGeo, roundFoliageMat, ROUND);
    const roundTrunks = new THREE.InstancedMesh(roundTrunkGeo, pineTrunkMat, ROUND);
    roundFoliage.castShadow = true;
    roundFoliage.receiveShadow = true;
    roundTrunks.castShadow = true;
    roundFoliage.name = 'round-trees';

    let rPlaced = 0;
    attempts = 0;
    while (rPlaced < ROUND && attempts < 14000) {
      attempts++;
      let x: number;
      let z: number;
      if (rPlaced < 95) {
        const s = rng() * track.length;
        if (s < 18 || s > track.length - 18) continue;
        const side = rng() > 0.5 ? 1 : -1;
        const lateral = side * (17 + rng() * 30);
        const p = track.pointAtS(s, lateral);
        x = p[0];
        z = p[2];
      } else {
        x = (rng() * 2 - 1) * 1080;
        z = (rng() * 2 - 1) * 1080;
        if (Math.hypot(x, z) > 1220) continue;
        if (track.distanceTo(x, z) < 30) continue;
      }
      const h = heightAt(x, z);
      if (h > 62) continue;
      const sx = Math.abs(heightAt(x + 2.5, z) - heightAt(x - 2.5, z)) / 5;
      const sz = Math.abs(heightAt(x, z + 2.5) - heightAt(x, z - 2.5)) / 5;
      if (Math.hypot(sx, sz) > 0.7) continue;

      const scale = 0.9 + rng() * 0.8;
      dummy.position.set(x, h - 0.25, z);
      dummy.rotation.set(0, rng() * TAU, 0);
      dummy.scale.set(scale * (0.92 + rng() * 0.18), scale, scale * (0.92 + rng() * 0.18));
      dummy.updateMatrix();
      roundTrunks.setMatrixAt(rPlaced, dummy.matrix);
      roundFoliage.setMatrixAt(rPlaced, dummy.matrix);
      roundFoliage.setColorAt(rPlaced, color.set(roundColors[Math.floor(rng() * roundColors.length)]));
      rPlaced++;
    }
    roundFoliage.count = rPlaced;
    roundTrunks.count = rPlaced;
    roundFoliage.instanceMatrix.needsUpdate = true;
    roundTrunks.instanceMatrix.needsUpdate = true;
    if (roundFoliage.instanceColor) roundFoliage.instanceColor.needsUpdate = true;
    roundFoliage.computeBoundingSphere();
    roundTrunks.computeBoundingSphere();
    scene.add(roundTrunks, roundFoliage);

    // --- Rocks near the road --------------------------------------------------
    const rockGeo = new THREE.DodecahedronGeometry(1, 0);
    const rockMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, flatShading: true });
    const rockColors = ['#8d887e', '#9e9483', '#7a7772', '#a89b86', '#6f6d6b'];
    const ROCKS = 90;
    const rocks = new THREE.InstancedMesh(rockGeo, rockMat, ROCKS);
    rocks.castShadow = true;
    rocks.receiveShadow = true;
    rocks.name = 'rocks';

    let kPlaced = 0;
    attempts = 0;
    while (kPlaced < ROCKS && attempts < 4000) {
      attempts++;
      const s = rng() * track.length;
      const lateral = (12.2 + rng() * 22) * (rng() > 0.5 ? 1 : -1);
      const [x, , z] = track.pointAtS(s, lateral);
      const d = track.distanceTo(x, z);
      if (d < 10.8) continue;
      const h = heightAt(x, z);
      const scale = 0.4 + rng() * 0.75;
      dummy.position.set(x, h + scale * 0.25, z);
      dummy.rotation.set(rng() * 0.8, rng() * TAU, rng() * 0.8);
      dummy.scale.set(scale * (0.8 + rng() * 0.5), scale * (0.65 + rng() * 0.4), scale * (0.8 + rng() * 0.5));
      dummy.updateMatrix();
      rocks.setMatrixAt(kPlaced, dummy.matrix);
      rocks.setColorAt(kPlaced, color.set(rockColors[Math.floor(rng() * rockColors.length)]));
      kPlaced++;
    }
    rocks.count = kPlaced;
    rocks.instanceMatrix.needsUpdate = true;
    if (rocks.instanceColor) rocks.instanceColor.needsUpdate = true;
    rocks.computeBoundingSphere();
    scene.add(rocks);
  }

  // ---------------------------------------------------------------------------
  // Barriers (visual + colliders)
  // ---------------------------------------------------------------------------
  {
    const M = 225;
    const n = track.count;
    const segLen = track.length / M;
    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    const q = new THREE.Quaternion();

    const railGeo = new THREE.BoxGeometry(1, 1, 1);
    const railMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.38, metalness: 0.5 });
    const rails = new THREE.InstancedMesh(railGeo, railMat, M * 2);
    rails.castShadow = true;
    rails.receiveShadow = true;
    rails.name = 'barrier-rails';

    const postMat = new THREE.MeshStandardMaterial({ color: 0x2b2e36, roughness: 0.55, metalness: 0.35 });
    const posts = new THREE.InstancedMesh(railGeo, postMat, M * 2);
    posts.castShadow = true;
    posts.name = 'barrier-posts';

    let idx = 0;
    for (let k = 0; k < M; k++) {
      const smp = track.samples[Math.floor((k * n) / M)];
      const isOrange = k % 3 === 2;
      for (const side of [-1, 1]) {
        const lat = side * WALL_OFFSET;
        const px = smp.x + smp.rx * lat;
        const pz = smp.z + smp.rz * lat;
        q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), smp.yaw);

        dummy.position.set(px, 0.66, pz);
        dummy.quaternion.copy(q);
        dummy.scale.set(0.14, 0.32, segLen + 0.25);
        dummy.updateMatrix();
        rails.setMatrixAt(idx, dummy.matrix);
        color.set(isOrange ? '#ff6a2b' : '#f1ede3');
        rails.setColorAt(idx, color);

        dummy.position.set(smp.x + smp.rx * (lat + side * 0.16), 0.46, smp.z + smp.rz * (lat + side * 0.16));
        dummy.scale.set(0.15, 0.95, 0.15);
        dummy.updateMatrix();
        posts.setMatrixAt(idx, dummy.matrix);
        idx++;
      }

      // Physics wall: a little thicker and taller than the visible rail.
      for (const side of [-1, 1]) {
        const lat = side * WALL_OFFSET;
        const px = smp.x + smp.rx * lat;
        const pz = smp.z + smp.rz * lat;
        world.createCollider(
          RAPIER.ColliderDesc.cuboid(0.24, 0.65, segLen / 2 + 0.35)
            .setTranslation(px, 0.65, pz)
            .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
            .setFriction(0.15)
            .setRestitution(0.12),
        );
      }
    }
    rails.instanceMatrix.needsUpdate = true;
    if (rails.instanceColor) rails.instanceColor.needsUpdate = true;
    posts.instanceMatrix.needsUpdate = true;
    rails.computeBoundingSphere();
    posts.computeBoundingSphere();
    scene.add(rails, posts);

    // Flat ground plane beneath everything.
    world.createCollider(
      RAPIER.ColliderDesc.cuboid(1500, 0.5, 1500).setTranslation(0, -0.5, 0).setFriction(1.0),
    );
  }

  // ---------------------------------------------------------------------------
  // Start / finish gate
  // ---------------------------------------------------------------------------
  const gateLights: THREE.MeshStandardMaterial[] = [];
  {
    const frame = track.frameAtS(0);
    const gate = new THREE.Group();
    gate.position.set(frame.x, 0, frame.z);
    gate.rotation.y = frame.yaw;
    scene.add(gate);

    const darkMat = new THREE.MeshStandardMaterial({ color: 0x1b1d25, roughness: 0.42, metalness: 0.55 });
    const orangeMat = new THREE.MeshStandardMaterial({
      color: 0xff6a2b,
      roughness: 0.4,
      metalness: 0.25,
      emissive: 0xff4a10,
      emissiveIntensity: 0.35,
    });

    const px = WALL_OFFSET + 0.5;
    for (const side of [-1, 1]) {
      const pillar = new THREE.Mesh(new THREE.BoxGeometry(0.72, 7.5, 0.72), darkMat);
      pillar.position.set(side * px, 3.6, 0);
      pillar.castShadow = true;
      gate.add(pillar);
      for (const y of [1.2, 6.2]) {
        const band = new THREE.Mesh(new THREE.BoxGeometry(0.78, 0.46, 0.78), orangeMat);
        band.position.set(side * px, y, 0);
        gate.add(band);
      }
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(px * 2 + 0.72, 0.86, 0.82), darkMat);
    beam.position.set(0, 7.65, 0);
    beam.castShadow = true;
    gate.add(beam);
    const beamStripe = new THREE.Mesh(new THREE.BoxGeometry(px * 2 + 0.72, 0.1, 0.86), orangeMat);
    beamStripe.position.set(0, 7.2, 0);
    gate.add(beamStripe);

    // Banner, readable by drivers approaching from behind the gate.
    const c = document.createElement('canvas');
    c.width = 1600;
    c.height = 128;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#12141c';
    ctx.fillRect(0, 0, 1600, 128);
    // Checkered ends.
    const sq = 32;
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 2; col++) {
        ctx.fillStyle = (row + col) % 2 === 0 ? '#f7f2e8' : '#14161d';
        ctx.fillRect(col * sq, row * sq, sq, sq);
        ctx.fillRect(1600 - (col + 1) * sq, row * sq, sq, sq);
      }
    }
    ctx.fillStyle = '#ff6a2b';
    ctx.beginPath();
    ctx.moveTo(70, 0);
    ctx.lineTo(102, 0);
    ctx.lineTo(166, 128);
    ctx.lineTo(134, 128);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(1530, 0);
    ctx.lineTo(1498, 0);
    ctx.lineTo(1434, 128);
    ctx.lineTo(1466, 128);
    ctx.closePath();
    ctx.fill();

    ctx.font = 'italic 900 86px "Barlow Condensed", "Arial Narrow", Impact, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#fff6e8';
    ctx.fillText('FREE WORLD RACER', 800, 70);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    const bannerMat = new THREE.MeshStandardMaterial({
      map: tex,
      roughness: 0.6,
      metalness: 0.0,
      emissive: 0xffffff,
      emissiveMap: tex,
      emissiveIntensity: 0.22,
      side: THREE.DoubleSide,
    });
    const banner = new THREE.Mesh(new THREE.PlaneGeometry(15.6, 1.25), bannerMat);
    banner.position.set(0, 7.86, -0.43);
    banner.rotation.y = Math.PI;
    gate.add(banner);

    // Three start lamps on the front of the beam.
    const lampOffColor = new THREE.Color(0x1b1e26);
    for (const x of [-1.1, 0, 1.1]) {
      const mat = new THREE.MeshStandardMaterial({
        color: lampOffColor,
        emissive: 0x000000,
        emissiveIntensity: 0,
        roughness: 0.3,
      });
      const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.2, 16, 12), mat);
      lamp.position.set(x, 7.06, -0.47);
      gate.add(lamp);
      gateLights.push(mat);
    }
  }

  // ---------------------------------------------------------------------------
  // Chevron boards at the sharpest corners
  // ---------------------------------------------------------------------------
  {
    const makeChevronTexture = (turnRight: boolean): THREE.CanvasTexture => {
      const c = document.createElement('canvas');
      c.width = 512;
      c.height = 200;
      const ctx = c.getContext('2d')!;
      ctx.fillStyle = '#ffca3a';
      ctx.fillRect(0, 0, 512, 200);

      ctx.save();
      if (!turnRight) {
        ctx.translate(512, 0);
        ctx.scale(-1, 1);
      }
      ctx.fillStyle = '#14161c';
      for (const x of [30, 146, 262, 378]) {
        ctx.beginPath();
        ctx.moveTo(x + 22, 34);
        ctx.lineTo(x + 78, 34);
        ctx.lineTo(x + 128, 100);
        ctx.lineTo(x + 78, 166);
        ctx.lineTo(x + 22, 166);
        ctx.lineTo(x + 72, 100);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();

      ctx.strokeStyle = '#14161c';
      ctx.lineWidth = 16;
      ctx.strokeRect(0, 0, 512, 200);
      const tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 8;
      return tex;
    };

    const postMat = new THREE.MeshStandardMaterial({ color: 0x393d46, roughness: 0.5, metalness: 0.5 });
    const rightTex = makeChevronTexture(true);
    const leftTex = makeChevronTexture(false);
    const signMats = [
      new THREE.MeshStandardMaterial({
        map: leftTex,
        roughness: 0.55,
        emissive: 0xffffff,
        emissiveMap: leftTex,
        emissiveIntensity: 0.22,
      }),
      new THREE.MeshStandardMaterial({
        map: rightTex,
        roughness: 0.55,
        emissive: 0xffffff,
        emissiveMap: rightTex,
        emissiveIntensity: 0.22,
      }),
    ];
    const boardGeo = new THREE.PlaneGeometry(2.5, 0.98);

    for (const corner of track.corners) {
      const f = track.frameAtS(corner.s);
      const lateral = corner.outerSide * (WALL_OFFSET + 2.1);
      const group = new THREE.Group();
      group.position.set(f.x + f.rx * lateral, -0.15, f.z + f.rz * lateral);
      group.rotation.y = f.yaw + Math.PI;

      const board = new THREE.Mesh(boardGeo, signMats[corner.turnRight ? 1 : 0]);
      board.position.set(0, 2.35, 0.07);
      group.add(board);

      const back = new THREE.Mesh(
        new THREE.BoxGeometry(2.56, 1.04, 0.08),
        new THREE.MeshStandardMaterial({ color: 0x23262d, roughness: 0.6, metalness: 0.4 }),
      );
      back.position.set(0, 2.35, 0.0);
      group.add(back);

      for (const x of [-0.82, 0.82]) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.1, 2.8, 0.1), postMat);
        post.position.set(x, 1.4, -0.02);
        post.castShadow = true;
        group.add(post);
      }
      scene.add(group);
    }
  }

  // ---------------------------------------------------------------------------
  // Trackside spectators: small groups behind the barriers that bounce and wave.
  // They are instanced so the whole crowd costs only four draw calls.
  // ---------------------------------------------------------------------------
  interface Spectator {
    x: number;
    y: number;
    z: number;
    yaw: number;
    phase: number;
    /** 0 to 1, rises while the car is close so the crowd cheers louder. */
    cheer: number;
  }
  const spectators: Spectator[] = [];
  let spectatorTime = 0;
  let spectatorLegs!: THREE.InstancedMesh;
  let spectatorBodies!: THREE.InstancedMesh;
  let spectatorHeads!: THREE.InstancedMesh;
  let spectatorArms!: THREE.InstancedMesh;

  {
    const rng = makeRng(5521);
    const L = track.length;
    const anchors: { s: number; side: 1 | -1; count: number }[] = [
      // Big groups along the start straight.
      { s: 4, side: 1, count: 7 },
      { s: 4, side: -1, count: 7 },
      { s: L - 4, side: 1, count: 7 },
      { s: L - 4, side: -1, count: 7 },
      { s: L - 18, side: 1, count: 5 },
      { s: L - 18, side: -1, count: 5 },
      { s: L - 32, side: 1, count: 5 },
      { s: L - 32, side: -1, count: 5 },
    ];
    // Fans crowd the outside of each corner.
    for (const corner of track.corners) {
      if (corner.s > 30 && corner.s < L - 45) {
        anchors.push({ s: corner.s - 16, side: corner.outerSide, count: 5 });
        anchors.push({ s: corner.s + 16, side: corner.outerSide, count: 5 });
      }
    }
    // Smaller groups on the straights between corners.
    for (let s = 70; s < L - 60; s += 95) {
      if (track.corners.some((c) => Math.abs(c.s - s) < 28)) continue;
      anchors.push({ s, side: rng() > 0.5 ? 1 : -1, count: 4 + Math.floor(rng() * 3) });
    }

    for (const g of anchors) {
      for (let k = 0; k < g.count; k++) {
        const s = (((g.s + (rng() - 0.5) * 5) % L) + L) % L;
        const lateral = g.side * (10.5 + rng() * 2.4);
        const [x, , z] = track.pointAtS(s, lateral);
        const f = track.frameAtS(s);
        spectators.push({
          x,
          y: heightAt(x, z),
          z,
          yaw: Math.atan2(f.x - x, f.z - z),
          phase: rng() * TAU,
          cheer: 0,
        });
      }
    }

    const N = spectators.length;
    const bodyColors = [0xff3df2, 0x33f5ff, 0x8b5cff, 0xffb43d, 0x5dffb0, 0xff5a7a, 0xffe14a, 0x7db2ff];
    const skinColors = [0xf1c7a2, 0xd9a173, 0xa8714c, 0x8a5a3a, 0xe8b98f];
    const armColors = [0x33f5ff, 0xff3df2, 0xffe14a, 0x5dffb0, 0xffffff];

    const legGeo = new THREE.BoxGeometry(0.36, 0.52, 0.24).translate(0, 0.26, 0);
    const bodyGeo = new THREE.BoxGeometry(0.48, 0.66, 0.3).translate(0, 0.85, 0);
    const headGeo = new THREE.SphereGeometry(0.17, 8, 6).translate(0, 1.38, 0);
    const armGeo = new THREE.BoxGeometry(0.1, 0.52, 0.1).translate(0, 0.26, 0);

    const legMat = new THREE.MeshStandardMaterial({ color: 0x181a24, roughness: 0.85 });
    const bodyMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.6 });
    const headMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.7 });
    const armMat = new THREE.MeshBasicMaterial({ color: 0xffffff });

    spectatorLegs = new THREE.InstancedMesh(legGeo, legMat, N);
    spectatorBodies = new THREE.InstancedMesh(bodyGeo, bodyMat, N);
    spectatorHeads = new THREE.InstancedMesh(headGeo, headMat, N);
    spectatorArms = new THREE.InstancedMesh(armGeo, armMat, N * 2);
    spectatorLegs.name = 'spectator-legs';
    spectatorBodies.name = 'spectator-bodies';
    spectatorHeads.name = 'spectator-heads';
    spectatorArms.name = 'spectator-arms';
    for (const mesh of [spectatorLegs, spectatorBodies, spectatorHeads, spectatorArms]) {
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
    }

    const color = new THREE.Color();
    for (let i = 0; i < N; i++) {
      spectatorBodies.setColorAt(i, color.setHex(bodyColors[Math.floor(rng() * bodyColors.length)]));
      spectatorHeads.setColorAt(i, color.setHex(skinColors[Math.floor(rng() * skinColors.length)]));
      const armColor = armColors[Math.floor(rng() * armColors.length)];
      spectatorArms.setColorAt(i * 2, color.setHex(armColor));
      spectatorArms.setColorAt(i * 2 + 1, color.setHex(armColor));
    }
    for (const mesh of [spectatorBodies, spectatorHeads, spectatorArms]) {
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
    scene.add(spectatorLegs, spectatorBodies, spectatorHeads, spectatorArms);
  }

  const spectatorDummy = new THREE.Object3D();
  spectatorDummy.rotation.order = 'YXZ';

  function updateSpectators(carPosition: THREE.Vector3, dt: number): void {
    spectatorTime += dt;
    const t = spectatorTime;
    for (let i = 0; i < spectators.length; i++) {
      const sp = spectators[i];
      const near = Math.hypot(sp.x - carPosition.x, sp.z - carPosition.z) < 42 ? 1 : 0;
      sp.cheer += (near - sp.cheer) * (1 - Math.exp(-3 * dt));

      const bounce = Math.abs(Math.sin(t * (3.5 + sp.cheer * 5) + sp.phase)) * (0.04 + sp.cheer * 0.26);
      spectatorDummy.position.set(sp.x, sp.y + bounce, sp.z);
      spectatorDummy.rotation.set(0, sp.yaw + Math.sin(t * 1.3 + sp.phase) * 0.12, 0);
      spectatorDummy.updateMatrix();
      spectatorLegs.setMatrixAt(i, spectatorDummy.matrix);
      spectatorBodies.setMatrixAt(i, spectatorDummy.matrix);
      spectatorHeads.setMatrixAt(i, spectatorDummy.matrix);

      const cosYaw = Math.cos(sp.yaw);
      const sinYaw = Math.sin(sp.yaw);
      for (let k = 0; k < 2; k++) {
        const side = k === 0 ? -1 : 1;
        const swing = Math.sin(t * (5 + sp.cheer * 7) + sp.phase + k * 1.9);
        const lift = 2.15 + sp.cheer * 0.35 + swing * (0.14 + sp.cheer * 0.32);
        const lx = side * 0.3;
        spectatorDummy.position.set(sp.x + lx * cosYaw, sp.y + bounce + 1.12, sp.z - lx * sinYaw);
        spectatorDummy.rotation.set(0, sp.yaw, -side * lift);
        spectatorDummy.updateMatrix();
        spectatorArms.setMatrixAt(i * 2 + k, spectatorDummy.matrix);
      }
    }
    spectatorLegs.instanceMatrix.needsUpdate = true;
    spectatorBodies.instanceMatrix.needsUpdate = true;
    spectatorHeads.instanceMatrix.needsUpdate = true;
    spectatorArms.instanceMatrix.needsUpdate = true;
  }

  // Fill the first set of matrices so the crowd is posed before the first update.
  updateSpectators(new THREE.Vector3(1e9, 0, 1e9), 0);

  // ---------------------------------------------------------------------------
  // Runtime helpers
  // ---------------------------------------------------------------------------
  const red = new THREE.Color(0xff2d1a);
  const green = new THREE.Color(0x3dff90);
  const off = new THREE.Color(0x000000);

  return {
    update(camera, carPosition, dt) {
      sky.position.copy(camera.position);
      updateSpectators(carPosition, dt);
    },
    setGateLights(mode) {
      for (const mat of gateLights) {
        if (mode === 'count') {
          mat.emissive.copy(red);
          mat.emissiveIntensity = 3.0;
          mat.color.setHex(0x3a0c08);
        } else if (mode === 'go') {
          mat.emissive.copy(green);
          mat.emissiveIntensity = 2.6;
          mat.color.setHex(0x0a3320);
        } else {
          mat.emissive.copy(off);
          mat.emissiveIntensity = 0;
          mat.color.setHex(0x1b1e26);
        }
      }
    },
  };
}
