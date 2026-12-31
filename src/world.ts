import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { Track, WALL_OFFSET } from './track';

export interface WorldEnvironment {
  sun: THREE.DirectionalLight;
  sunDirection: THREE.Vector3;
  update(camera: THREE.Camera, carPosition: THREE.Vector3, dt: number): void;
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
  const SUN_DIRECTION = new THREE.Vector3(-0.62, 0.4, -0.66).normalize();

  // ---------------------------------------------------------------------------
  // Sky
  // ---------------------------------------------------------------------------
  scene.background = new THREE.Color('#f1c39b');
  scene.fog = new THREE.Fog(0xf1c39b, 290, 1650);

  const skyGeo = new THREE.SphereGeometry(2500, 40, 20);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      topColor: { value: new THREE.Color('#1f66dd') },
      horizonColor: { value: new THREE.Color('#ffcc98') },
      hazeColor: { value: new THREE.Color('#e7ad86') },
      sunColor: { value: new THREE.Color('#ffd9a0') },
      sunDir: { value: SUN_DIRECTION.clone() },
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
      uniform vec3 topColor;
      uniform vec3 horizonColor;
      uniform vec3 hazeColor;
      uniform vec3 sunColor;
      uniform vec3 sunDir;
      varying vec3 vDir;

      void main() {
        vec3 dir = normalize(vDir);
        float h = clamp(dir.y, 0.0, 1.0);
        float horizonMix = pow(1.0 - h, 7.0);
        vec3 col = mix(topColor, horizonColor, horizonMix);

        float sd = max(dot(dir, sunDir), 0.0);
        col += sunColor * (pow(sd, 5.0) * 0.2 + pow(sd, 48.0) * 0.5);
        col += sunColor * smoothstep(0.9991, 0.9996, sd) * 4.0;

        col = mix(col, hazeColor, smoothstep(0.0, -0.16, dir.y));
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

  // ---------------------------------------------------------------------------
  // Lights
  // ---------------------------------------------------------------------------
  const hemi = new THREE.HemisphereLight(0xa8cbff, 0x6d5a44, 0.9);
  scene.add(hemi);

  const sun = new THREE.DirectionalLight(0xffd4a4, 2.9);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.left = -68;
  sun.shadow.camera.right = 68;
  sun.shadow.camera.top = 68;
  sun.shadow.camera.bottom = -68;
  sun.shadow.camera.near = 20;
  sun.shadow.camera.far = 420;
  sun.shadow.bias = -0.00035;
  sun.shadow.normalBias = 0.035;
  sun.shadow.camera.updateProjectionMatrix();
  scene.add(sun);
  scene.add(sun.target);

  // ---------------------------------------------------------------------------
  // Terrain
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

  const terrain = (() => {
    const size = 2600;
    const seg = 168;
    const geo = new THREE.PlaneGeometry(size, size, seg, seg);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position as THREE.BufferAttribute;
    const colors = new Float32Array(pos.count * 3);

    const grassLow = new THREE.Color('#608b4d');
    const grassDeep = new THREE.Color('#3f6c45');
    const grassWarm = new THREE.Color('#9a9a58');
    const rockDark = new THREE.Color('#6c6763');
    const rock = new THREE.Color('#938678');
    const snow = new THREE.Color('#eef1f3');
    const tmp = new THREE.Color();

    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      const h = heightAt(x, z);
      pos.setY(i, h);

      const patch = clamp(fbm(x * 0.013 + 5.1, z * 0.013 - 2.3, 3) * 1.35 - 0.18, 0, 1);
      const n = fbm(x * 0.034 + 1.2, z * 0.034 - 7.4, 2);
      if (h < 14) {
        tmp.copy(grassLow).lerp(grassDeep, patch * 0.85).lerp(grassWarm, n * 0.22);
      } else if (h < 58) {
        tmp.copy(grassLow).lerp(grassWarm, clamp((h - 14) / 34, 0, 1) * 0.8);
        tmp.lerp(grassDeep, patch * 0.65).lerp(grassWarm, n * 0.22);
      } else if (h < 96) {
        tmp.copy(rockDark).lerp(rock, clamp((h - 58) / 36, 0, 1));
        tmp.lerp(grassWarm, n * 0.16);
      } else {
        tmp.copy(rock);
      }
      const snowMix = smoothstep(93, 109, h + (n - 0.5) * 5);
      tmp.lerp(snow, snowMix);

      colors[i * 3] = tmp.r;
      colors[i * 3 + 1] = tmp.g;
      colors[i * 3 + 2] = tmp.b;
    }

    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.computeVertexNormals();
    geo.computeBoundingSphere();

    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.98,
      metalness: 0,
      flatShading: true,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mesh.name = 'terrain';
    scene.add(mesh);
    return mesh;
  })();
  void terrain;

  // ---------------------------------------------------------------------------
  // Distant mountains
  // ---------------------------------------------------------------------------
  {
    const rng = makeRng(4242);
    const mountainColors = ['#4c5d86', '#575e8b', '#655a87', '#44577f', '#5c6188'];
    const snowMat = new THREE.MeshStandardMaterial({
      color: 0xeef1f4,
      roughness: 0.95,
      flatShading: true,
    });
    const count = 11;
    for (let k = 0; k < count; k++) {
      const angle = (k / count) * TAU + (rng() - 0.5) * 0.36 + 0.35;
      const radius = 790 + rng() * 190;
      const x = Math.cos(angle) * radius;
      const z = Math.sin(angle) * radius;
      const h = 190 + rng() * 170;
      const r = 160 + rng() * 80;
      const baseY = heightAt(x, z) - 28;

      const mountain = new THREE.Group();
      mountain.position.set(x, 0, z);
      mountain.rotation.y = rng() * TAU;

      const bodyMat = new THREE.MeshStandardMaterial({
        color: mountainColors[k % mountainColors.length],
        roughness: 0.95,
        flatShading: true,
      });
      const body = new THREE.Mesh(new THREE.ConeGeometry(r, h, 7, 4, false), bodyMat);
      body.position.y = baseY + h / 2;
      mountain.add(body);

      const capH = h * 0.37;
      const cap = new THREE.Mesh(new THREE.ConeGeometry(r * 0.37 * 1.03, capH + 1.5, 7, 1, false), snowMat);
      cap.position.y = baseY + h * 0.63 + (capH + 1.5) / 2 - 0.6;
      mountain.add(cap);

      scene.add(mountain);
    }
  }

  // ---------------------------------------------------------------------------
  // Clouds
  // ---------------------------------------------------------------------------
  const cloudLayer = new THREE.Group();
  scene.add(cloudLayer);
  {
    const cloudMat = new THREE.MeshStandardMaterial({
      color: 0xfff1e3,
      roughness: 1,
      metalness: 0,
      flatShading: false,
      transparent: true,
      opacity: 0.95,
      fog: false,
      emissive: 0x9a7868,
      emissiveIntensity: 0.7,
    });
    const makeCloud = (seed: number): THREE.BufferGeometry => {
      const rng = makeRng(seed);
      const parts: THREE.BufferGeometry[] = [];
      const puffs = 5 + Math.floor(rng() * 2);
      for (let i = 0; i < puffs; i++) {
        const p = new THREE.IcosahedronGeometry(1, 1);
        const s = 0.8 + rng() * 0.7;
        p.scale(s * 1.35, s * 0.7, s);
        p.translate((i - puffs / 2) * 1.35 + (rng() - 0.5), (rng() - 0.3) * 0.5, (rng() - 0.5) * 1.2);
        parts.push(p);
      }
      return mergeGeometries(parts, false)!;
    };
    const clouds = [makeCloud(11), makeCloud(22), makeCloud(33)];
    const rng = makeRng(777);
    for (let i = 0; i < 10; i++) {
      const angle = rng() * TAU;
      const radius = 1000 + rng() * 650;
      const mesh = new THREE.Mesh(clouds[i % clouds.length], cloudMat);
      mesh.position.set(Math.cos(angle) * radius, 250 + rng() * 260, Math.sin(angle) * radius);
      const s = 46 + rng() * 32;
      mesh.scale.set(s * 1.2, s * 0.72, s);
      mesh.rotation.y = rng() * TAU;
      cloudLayer.add(mesh);
    }
  }

  // ---------------------------------------------------------------------------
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
    const PINES = 470;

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
    const ROUND = 285;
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
  // Runtime helpers
  // ---------------------------------------------------------------------------
  const red = new THREE.Color(0xff2d1a);
  const green = new THREE.Color(0x3dff90);
  const off = new THREE.Color(0x000000);

  return {
    sun,
    sunDirection: SUN_DIRECTION,
    update(camera, carPosition, dt) {
      sky.position.copy(camera.position);
      cloudLayer.rotation.y += dt * 0.002;
      sun.position.copy(carPosition).addScaledVector(SUN_DIRECTION, 190);
      sun.target.position.copy(carPosition);
      sun.target.updateMatrixWorld();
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
