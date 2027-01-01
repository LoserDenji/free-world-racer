import '@fontsource/barlow-condensed/600.css';
import '@fontsource/barlow-condensed/700.css';
import '@fontsource/barlow-condensed/800.css';
import '@fontsource/barlow-condensed/800-italic.css';
import '@fontsource/barlow-condensed/900-italic.css';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import './style.css';

import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { Track, TOTAL_LAPS, type NearestResult } from './track';
import { Car, type CarControls } from './car';
import { buildWorld } from './world';

type GameState = 'loading' | 'menu' | 'countdown' | 'racing' | 'finished';

const FIXED_DT = 1 / 120;
const START_BACK = 9;
const START_LATERAL = 2.1;
const GAUGE_ARC = 2 * Math.PI * 88 * 0.75;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const damp = (current: number, target: number, lambda: number, dt: number): number =>
  target + (current - target) * Math.exp(-lambda * dt);

function formatTime(t: number): string {
  const centis = Math.max(0, Math.floor(t * 100));
  const m = Math.floor(centis / 6000);
  const s = Math.floor((centis % 6000) / 100);
  const cs = centis % 100;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function gearFor(speed: number, kmh: number): string {
  if (speed < -0.5) return 'R';
  if (kmh < 1) return 'N';
  if (kmh < 28) return '1';
  if (kmh < 55) return '2';
  if (kmh < 85) return '3';
  if (kmh < 115) return '4';
  if (kmh < 145) return '5';
  return '6';
}

function showFatal(message: string): void {
  const loading = document.getElementById('loading');
  const fatal = document.getElementById('fatal');
  const fatalMessage = document.getElementById('fatal-message');
  if (loading) loading.classList.add('is-hidden');
  if (fatalMessage) fatalMessage.textContent = message;
  if (fatal) fatal.classList.remove('is-hidden');
}

async function boot(): Promise<void> {
  const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const setHidden = (el: HTMLElement, hidden: boolean): void => {
    el.classList.toggle('is-hidden', hidden);
  };

  const canvas = $<HTMLCanvasElement>('game');
  const loadingEl = $('loading');
  const hudEl = $('hud');
  const hudLeft = document.querySelector<HTMLElement>('.hud-left')!;
  const hudLap = $('hud-lap');
  const hudBest = $('hud-best');
  const hudLast = $('hud-last');
  const hudTime = $('hud-time');
  const hudSpeed = $('hud-speed');
  const hudGear = $('hud-gear');
  const hudPos = $('hud-pos');
  const resultPlace = $('result-place');
  const resultBestPlace = $('result-best-place');
  const gaugeFill = document.querySelector<SVGElement>('#gauge-fill')!;
  const sectors = Array.from(document.querySelectorAll<HTMLElement>('.sector'));
  const sectorFlag = document.querySelector<HTMLElement>('.sector-flag')!;
  const wrongWayEl = $('wrong-way');
  const toastEl = $('toast');
  const menuEl = $('menu');
  const btnStart = $<HTMLButtonElement>('btn-start');
  const menuTrackLength = $('menu-track-length');
  const menuCorners = $('menu-corners');
  const countdownEl = $('countdown');
  const countdownNumber = $('countdown-number');
  const pausedEl = $('paused');
  const btnResume = $<HTMLButtonElement>('btn-resume');
  const btnRestartPause = $<HTMLButtonElement>('btn-restart-pause');
  const resultsEl = $('results');
  const resultTotal = $('result-total');
  const resultBest = $('result-best');
  const resultTop = $('result-top');
  const resultLaps = $('result-laps');
  const btnAgain = $<HTMLButtonElement>('btn-again');
  const touchEl = $('touch');
  const touchResetBtn = $<HTMLButtonElement>('touch-reset');
  const touchPauseBtn = $<HTMLButtonElement>('touch-pause');
  const touchEnabled =
    typeof window.matchMedia === 'function' &&
    (window.matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0);
  document.body.classList.toggle('touch-mode', touchEnabled);
  const touchState = { left: false, right: false, gas: false, brake: false, drift: false };
  type TouchKey = keyof typeof touchState;

  await Promise.all([RAPIER.init(), document.fonts.ready]);

  // ---------------------------------------------------------------------------
  // Renderer, scene, physics
  // ---------------------------------------------------------------------------
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.shadowMap.enabled = false;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.1;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.3, 5000);

  const pmrem = new THREE.PMREMGenerator(renderer);
  const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.08;
  pmrem.dispose();

  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = FIXED_DT;

  const track = new Track();
  track.buildVisuals(scene);
  const env = buildWorld(scene, track, world);

  const startPose = track.poseAtS(track.length - START_BACK, START_LATERAL);
  const car = new Car(scene, world, startPose);
  car.syncVisual();
  // The player car lives on its own layer so it can be masked out of motion blur.
  const CAR_LAYER = 1;
  car.group.traverse((o) => o.layers.set(CAR_LAYER));
  camera.layers.enable(CAR_LAYER);

  menuTrackLength.textContent = `${(track.length / 1000).toFixed(2)} km`;
  menuCorners.textContent = String(track.corners.length);
  $('hud-laps').textContent = String(TOTAL_LAPS);

  // ---------------------------------------------------------------------------
  // Minimap / GPS: the whole track outline, the player and the rivals.
  // ---------------------------------------------------------------------------
  const minimapCanvas = $<HTMLCanvasElement>('minimap-canvas');
  const minimapCtx = minimapCanvas.getContext('2d')!;
  const MM_SIZE = 360;
  const MM_PAD = 40;
  const mm = (() => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const s of track.samples) {
      if (s.x < minX) minX = s.x;
      if (s.x > maxX) maxX = s.x;
      if (s.z < minZ) minZ = s.z;
      if (s.z > maxZ) maxZ = s.z;
    }
    const span = Math.max(maxX - minX, maxZ - minZ, 1);
    return {
      scale: (MM_SIZE - MM_PAD * 2) / span,
      cx: (minX + maxX) / 2,
      cz: (minZ + maxZ) / 2,
    };
  })();
  const mmX = (x: number): number => MM_SIZE / 2 + (x - mm.cx) * mm.scale;
  const mmY = (z: number): number => MM_SIZE / 2 + (z - mm.cz) * mm.scale;

  // The track outline never changes, so draw it once into a small layer.
  const mmLayer = document.createElement('canvas');
  mmLayer.width = MM_SIZE;
  mmLayer.height = MM_SIZE;
  {
    const ctx = mmLayer.getContext('2d')!;
    const tracePath = (): void => {
      ctx.beginPath();
      for (let i = 0; i < track.samples.length; i += 2) {
        const smp = track.samples[i];
        const x = mmX(smp.x);
        const y = mmY(smp.z);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
    };
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    tracePath();
    ctx.strokeStyle = 'rgba(51, 245, 255, 0.2)';
    ctx.lineWidth = 16;
    ctx.stroke();
    tracePath();
    ctx.strokeStyle = 'rgba(8, 5, 22, 0.95)';
    ctx.lineWidth = 10;
    ctx.stroke();
    tracePath();
    ctx.strokeStyle = 'rgba(51, 245, 255, 0.85)';
    ctx.lineWidth = 2.4;
    ctx.stroke();

    // Start / finish tick across the road at s = 0.
    const a = track.pointAtS(0, -(track.halfWidth + 2));
    const b = track.pointAtS(0, track.halfWidth + 2);
    ctx.beginPath();
    ctx.moveTo(mmX(a[0]), mmY(a[2]));
    ctx.lineTo(mmX(b[0]), mmY(b[2]));
    ctx.strokeStyle = '#f3eaff';
    ctx.lineWidth = 4;
    ctx.stroke();
  }

  function drawMinimap(): void {
    if (hudEl.classList.contains('is-hidden')) return;
    const ctx = minimapCtx;
    ctx.clearRect(0, 0, MM_SIZE, MM_SIZE);
    ctx.drawImage(mmLayer, 0, 0);

    // Rivals as pink dots.
    for (const r of rivals) {
      const p = track.pointAtS(r.progress, 0);
      ctx.beginPath();
      ctx.arc(mmX(p[0]), mmY(p[2]), 5, 0, Math.PI * 2);
      ctx.fillStyle = '#ff3df2';
      ctx.fill();
    }

    // Player as a bright arrow that points along the car's heading.
    const px = mmX(car.position.x);
    const py = mmY(car.position.z);
    const heading = Math.atan2(car.forward.z, car.forward.x);
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(heading);
    ctx.shadowColor = 'rgba(51, 245, 255, 0.95)';
    ctx.shadowBlur = 12;
    ctx.beginPath();
    ctx.moveTo(15, 0);
    ctx.lineTo(-9, 9);
    ctx.lineTo(-4, 0);
    ctx.lineTo(-9, -9);
    ctx.closePath();
    ctx.fillStyle = '#f3eaff';
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = '#33f5ff';
    ctx.stroke();
    ctx.restore();
  }

  // ---------------------------------------------------------------------------
  // Ambient occlusion post-processing targets
  // ---------------------------------------------------------------------------
  const AO_SAMPLES = 16;
  const aoKernel: THREE.Vector3[] = [];
  for (let i = 0; i < AO_SAMPLES; i++) {
    const v = new THREE.Vector3(Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random());
    v.normalize();
    const scale = i / AO_SAMPLES;
    v.multiplyScalar(0.1 + 0.9 * scale * scale);
    aoKernel.push(v);
  }

  type AOTargets = {
    sceneTarget: THREE.WebGLRenderTarget;
    aoTarget: THREE.WebGLRenderTarget;
    blurTarget: THREE.WebGLRenderTarget;
    carMaskTarget: THREE.WebGLRenderTarget;
    rw: number;
    rh: number;
    aoW: number;
    aoH: number;
  };

  const makeAOTargets = (w: number, h: number): AOTargets => {
    const pr = Math.min(window.devicePixelRatio || 1, 2);
    const rw = Math.max(1, Math.floor(w * pr));
    const rh = Math.max(1, Math.floor(h * pr));
    const sceneTarget = new THREE.WebGLRenderTarget(rw, rh, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      depthTexture: new THREE.DepthTexture(rw, rh, THREE.UnsignedIntType),
    });
    const aoW = Math.max(1, Math.floor(rw * 0.5));
    const aoH = Math.max(1, Math.floor(rh * 0.5));
    const aoTarget = new THREE.WebGLRenderTarget(aoW, aoH, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
    });
    const blurTarget = new THREE.WebGLRenderTarget(aoW, aoH, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
    });
    const carMaskTarget = new THREE.WebGLRenderTarget(rw, rh, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
    });
    return { sceneTarget, aoTarget, blurTarget, carMaskTarget, rw, rh, aoW, aoH };
  };

  const disposeAOTargets = (t: AOTargets): void => {
    t.sceneTarget.dispose();
    t.aoTarget.dispose();
    t.blurTarget.dispose();
    t.carMaskTarget.dispose();
  };

  let aoTargets = makeAOTargets(window.innerWidth, window.innerHeight);

  const quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quadGeo = new THREE.PlaneGeometry(2, 2);

  const ssaoMaterial = new THREE.ShaderMaterial({
    uniforms: {
      tDepth: { value: aoTargets.sceneTarget.depthTexture },
      cameraInverse: { value: camera.projectionMatrixInverse },
      cameraProj: { value: camera.projectionMatrix },
      cameraNear: { value: camera.near },
      cameraFar: { value: camera.far },
      depthSize: { value: new THREE.Vector2(aoTargets.rw, aoTargets.rh) },
      kernel: { value: aoKernel },
      radius: { value: 1.6 },
      bias: { value: 0.05 },
      intensity: { value: 0.7 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D tDepth;
      uniform mat4 cameraInverse;
      uniform mat4 cameraProj;
      uniform float cameraNear;
      uniform float cameraFar;
      uniform vec2 depthSize;
      uniform vec3 kernel[16];
      uniform float radius;
      uniform float bias;
      uniform float intensity;
      varying vec2 vUv;

      float perspectiveDepthToViewZ(float depth) {
        return (cameraNear * cameraFar) / ((cameraFar - cameraNear) * depth - cameraFar);
      }

      vec3 viewPosFromUV(vec2 uv) {
        float d = texture2D(tDepth, uv).r;
        vec4 ndc = vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
        vec4 v = cameraInverse * ndc;
        return v.xyz / v.w;
      }

      void main() {
        float depth = texture2D(tDepth, vUv).r;
        if (depth >= 0.9999) { gl_FragColor = vec4(1.0); return; }
        vec3 viewPos = viewPosFromUV(vUv);
        vec3 normal;
        {
          vec2 texel = 1.0 / depthSize;
          vec3 r = viewPosFromUV(vUv + vec2(texel.x, 0.0));
          vec3 u = viewPosFromUV(vUv + vec2(0.0, texel.y));
          normal = normalize(cross(r - viewPos, u - viewPos));
        }
        float rand = fract(sin(dot(vUv * 100.0, vec2(12.9898, 78.233))) * 43758.5453);
        float angle = rand * 6.2831853;
        vec3 randomVec = vec3(cos(angle), sin(angle), 0.0);
        vec3 tangent = normalize(randomVec - normal * dot(randomVec, normal));
        vec3 bitangent = cross(normal, tangent);
        mat3 tbn = mat3(tangent, bitangent, normal);

        float occlusion = 0.0;
        for (int i = 0; i < 16; i++) {
          vec3 samplePos = viewPos + tbn * (kernel[i] * radius);
          vec4 offset = cameraProj * vec4(samplePos, 1.0);
          offset.xy /= offset.w;
          offset.xy = offset.xy * 0.5 + 0.5;
          if (offset.x < 0.0 || offset.x > 1.0 || offset.y < 0.0 || offset.y > 1.0) continue;
          float sampleDepthTex = texture2D(tDepth, offset.xy).r;
          float sampleViewZ = perspectiveDepthToViewZ(sampleDepthTex);
          float rangeCheck = smoothstep(0.0, 1.0, radius / abs(viewPos.z - sampleViewZ));
          if (sampleViewZ > samplePos.z + bias) {
            occlusion += rangeCheck;
          }
        }
        float ao = 1.0 - (occlusion / 16.0) * intensity;
        ao = clamp(ao, 0.0, 1.0);
        gl_FragColor = vec4(ao, ao, ao, 1.0);
      }
    `,
    depthWrite: false,
    depthTest: false,
  });

  const blurMaterial = new THREE.ShaderMaterial({
    uniforms: {
      tAO: { value: aoTargets.aoTarget.texture },
      tDepth: { value: aoTargets.sceneTarget.depthTexture },
      direction: { value: new THREE.Vector2(1, 0) },
      depthSize: { value: new THREE.Vector2(aoTargets.rw, aoTargets.rh) },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D tAO;
      uniform sampler2D tDepth;
      uniform vec2 direction;
      uniform vec2 depthSize;
      varying vec2 vUv;
      void main() {
        float centerDepth = texture2D(tDepth, vUv).r;
        float result = 0.0;
        float wsum = 0.0;
        for (int i = -2; i <= 2; i++) {
          vec2 off = direction * float(i);
          vec2 suv = vUv + off;
          float d = texture2D(tDepth, suv).r;
          float w = (abs(d - centerDepth) < 0.01) ? (1.0 - abs(float(i)) / 3.0) : 0.0;
          if (w <= 0.0) continue;
          result += texture2D(tAO, suv).r * w;
          wsum += w;
        }
        float ao = (wsum > 0.001) ? (result / wsum) : texture2D(tAO, vUv).r;
        gl_FragColor = vec4(ao, ao, ao, 1.0);
      }
    `,
    depthWrite: false,
    depthTest: false,
  });

  const carMaskMaterial = new THREE.MeshBasicMaterial({ color: 0xffffff, fog: false });

  const compositeMaterial = new THREE.ShaderMaterial({
    uniforms: {
      tColor: { value: aoTargets.sceneTarget.texture },
      tAO: { value: aoTargets.aoTarget.texture },
      tCarMask: { value: aoTargets.carMaskTarget.texture },
      strength: { value: 0.45 },
      blurCenter: { value: new THREE.Vector2(0.5, 0.5) },
      blurDir: { value: new THREE.Vector2(0, 0) },
      blurStrength: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D tColor;
      uniform sampler2D tAO;
      uniform sampler2D tCarMask;
      uniform float strength;
      uniform vec2 blurCenter;
      uniform vec2 blurDir;
      uniform float blurStrength;
      varying vec2 vUv;
      void main() {
        vec3 sharp = texture2D(tColor, vUv).rgb;
        vec3 color = sharp;
        if (blurStrength > 0.0005) {
          // Motion blur: samples smear away from the focus point, along the motion direction.
          const int BLUR_SAMPLES = 10;
          vec2 dir = blurDir.xy;
          float len = length(dir);
          vec2 d = len > 0.0001 ? dir / len : normalize(vUv - blurCenter);
          vec2 delta = d * blurStrength * (0.35 + 0.65 * length(vUv - blurCenter));
          vec3 blurred = vec3(0.0);
          float wsum = 0.0;
          for (int i = 0; i < BLUR_SAMPLES; i++) {
            float t = float(i) / float(BLUR_SAMPLES - 1) - 0.5;
            float w = 1.0 - abs(t) * 0.9;
            blurred += texture2D(tColor, clamp(vUv + delta * t, 0.0, 1.0)).rgb * w;
            wsum += w;
          }
          blurred /= wsum;
          // Keep the player car sharp: the mask is white where only the car was drawn.
          float keep = texture2D(tCarMask, vUv).r;
          color = mix(blurred, sharp, keep);
        }
        float ao = texture2D(tAO, vUv).r;
        float factor = mix(1.0, ao, strength);
        gl_FragColor = vec4(color * factor, 1.0);
      }
    `,
    depthWrite: false,
    depthTest: false,
  });

  const quad = new THREE.Mesh(quadGeo, ssaoMaterial);

  // Motion blur state. The amount eases toward a value scaled by the real speed.
  const BLUR_TOP_SPEED = 49; // m/s, matches the car's top speed
  const BLUR_START = 0.22; // fraction of top speed below which the blur stays off
  const BLUR_MAX = 0.055; // max UV smear at top speed
  const reducedMotion =
    typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let blurAmount = 0;
  const blurFocus = new THREE.Vector3();
  const blurFocusWorld = new THREE.Vector3();
  const blurVel = new THREE.Vector3();
  const blurCamLocal = new THREE.Vector3();

  /** Ease the blur toward a level set by the car's current speed, then push it to the shader. */
  function updateMotionBlur(dt: number, force = false): void {
    const speed = Math.abs(car.speed);
    const speedN = clamp((speed / BLUR_TOP_SPEED - BLUR_START) / (1 - BLUR_START), 0, 1);
    const target = reducedMotion || (state !== 'racing' && state !== 'countdown')
      ? 0
      : speedN * speedN * (3 - 2 * speedN) * BLUR_MAX;
    blurAmount = force ? target : damp(blurAmount, target, 6, dt);
    if (blurAmount < 0.0002) {
      blurAmount = 0;
      compositeMaterial.uniforms.blurStrength.value = 0;
      return;
    }
    // Focus point just ahead of the car, in screen space. Pixels smear away from it.
    blurFocus.copy(car.position).addScaledVector(car.forward, 8);
    blurFocusWorld.copy(blurFocus).project(camera);
    compositeMaterial.uniforms.blurCenter.value.set(blurFocusWorld.x * 0.5 + 0.5, blurFocusWorld.y * 0.5 + 0.5);

    // Screen-space direction of the car's velocity: project a point 1 m ahead of the car
    // along its velocity and compare with the focus point. This makes the smear follow
    // the real direction of travel, including sideways slides.
    blurVel.copy(car.velocity);
    if (blurVel.lengthSq() > 0.0001) blurVel.normalize();
    blurCamLocal.copy(blurFocus).addScaledVector(blurVel, 1.0).project(camera);
    compositeMaterial.uniforms.blurDir.value.set(
      (blurCamLocal.x * 0.5 + 0.5) - (blurFocusWorld.x * 0.5 + 0.5),
      (blurCamLocal.y * 0.5 + 0.5) - (blurFocusWorld.y * 0.5 + 0.5),
    );
    compositeMaterial.uniforms.blurStrength.value = blurAmount;
  }

  // ---------------------------------------------------------------------------
  // Game state
  // ---------------------------------------------------------------------------
  let state: GameState = 'loading';
  let paused = false;
  let countdownT = 0;
  let countdownValue = 0;
  let goTimer = 0;
  let raceTime = 0;
  let lapStart = 0;
  let lapsCompleted = 0;
  let bestLap = Infinity;
  let topSpeedKmh = 0;
  let wrongWayT = 0;
  let flipT = 0;
  let wrongShown = false;
  let toastTimer = 0;
  const lapTimes: number[] = [];

  const progress = {
    hint: track.indexAtS(track.length - START_BACK),
    prevS: track.length - START_BACK,
    lapProgress: -START_BACK,
    cp: 0,
  };

  const keys = new Set<string>();
  const controls: CarControls = { throttle: 0, steer: 0, handbrake: false };

  // ---------------------------------------------------------------------------
  // Race field: nine other cars, each racing along the same track line.
  // They move by progress along the road, not by physics, so they are cheap.
  // ---------------------------------------------------------------------------
  const RIVAL_COUNT = 9;
  const FIELD_SIZE = RIVAL_COUNT + 1;
  interface Rival {
    progress: number;
    speed: number;
    /** Speed the rival likes to hold on a straight (m/s). */
    cruise: number;
    mesh: THREE.Group;
  }
  const rivals: Rival[] = [];
  let bestPlace = FIELD_SIZE;

  function ordinal(n: number): string {
    const rem100 = n % 100;
    if (rem100 >= 11 && rem100 <= 13) return 'th';
    if (n % 10 === 1) return 'st';
    if (n % 10 === 2) return 'nd';
    if (n % 10 === 3) return 'rd';
    return 'th';
  }

  function placeHtml(n: number): string {
    return `<b>${n}</b><i>${ordinal(n)}</i><small>/${FIELD_SIZE}</small>`;
  }

  /** Total distance the player has driven in this race (counts all laps). */
  function playerRaceDist(): number {
    return lapsCompleted * track.length + progress.lapProgress;
  }

  /** Current race place of the player: 1 + rivals that are ahead on the road. */
  function playerPlace(): number {
    const dist = playerRaceDist();
    let ahead = 0;
    for (const r of rivals) {
      if (r.progress > dist) ahead++;
    }
    return ahead + 1;
  }

  // Materials and geometry shared by every rival car.
  const RIVAL_DARK = new THREE.MeshStandardMaterial({ color: 0x0e0c1a, roughness: 0.6, metalness: 0.3 });
  const RIVAL_HEADLIGHT = new THREE.MeshBasicMaterial({ color: 0x9df6ff });
  const RIVAL_TAIL = new THREE.MeshBasicMaterial({ color: 0xff2a6d });
  const RIVAL_WHEEL = new THREE.CylinderGeometry(0.36, 0.36, 0.28, 12).rotateZ(Math.PI / 2);

  /** Build one rival car: a small, cheap low-poly racer in neon colors. */
  function buildRivalMesh(bodyColor: number, glowColor: number, index: number): THREE.Group {
    const g = new THREE.Group();
    const bodyMat = new THREE.MeshStandardMaterial({
      color: bodyColor,
      roughness: 0.3,
      metalness: 0.5,
      emissive: glowColor,
      emissiveIntensity: 0.45,
    });
    const glowMat = new THREE.MeshStandardMaterial({
      color: 0x08060f,
      emissive: glowColor,
      emissiveIntensity: 2.4,
      roughness: 0.3,
    });

    const body = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.5, 3.6), bodyMat);
    body.position.y = 0.42;
    g.add(body);
    const nose = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.2, 0.7), bodyMat);
    nose.position.set(0, 0.2, 1.75);
    g.add(nose);
    const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.42, 1.7), RIVAL_DARK);
    cabin.position.set(0, 0.86, -0.15);
    g.add(cabin);
    // Glow strips along the sides and the roof edge.
    for (const x of [-0.87, 0.87]) {
      const strip = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.08, 3.2), glowMat);
      strip.position.set(x, 0.36, 0);
      g.add(strip);
    }
    const roof = new THREE.Mesh(new THREE.BoxGeometry(1.34, 0.05, 0.3), glowMat);
    roof.position.set(0, 1.08, -0.15);
    g.add(roof);
    // Headlights, tail light bar and rear wing.
    for (const x of [-0.55, 0.55]) {
      const hl = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.1, 0.05), RIVAL_HEADLIGHT);
      hl.position.set(x, 0.42, 1.82);
      g.add(hl);
    }
    const tail = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.08, 0.05), RIVAL_TAIL);
    tail.position.set(0, 0.5, -1.82);
    g.add(tail);
    const wing = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.06, 0.34), RIVAL_DARK);
    wing.position.set(0, 0.92, -1.62);
    g.add(wing);
    for (const x of [-0.6, 0.6]) {
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.3, 0.1), RIVAL_DARK);
      post.position.set(x, 0.76, -1.62);
      g.add(post);
    }
    // Wheels.
    const wheelMat = new THREE.MeshStandardMaterial({
      color: 0x0b0b12,
      roughness: 0.8,
      emissive: glowColor,
      emissiveIntensity: 0.35,
    });
    for (const x of [-0.84, 0.84]) {
      for (const z of [1.2, -1.2]) {
        const wheel = new THREE.Mesh(RIVAL_WHEEL, wheelMat);
        wheel.position.set(x, 0.36, z);
        g.add(wheel);
      }
    }
    g.name = `rival-${index}`;
    return g;
  }

  const RIVAL_COLORS: [number, number][] = [
    [0x160f3a, 0x33f5ff],
    [0x2a0a3d, 0xff3df2],
    [0x0d2036, 0x5dffb0],
    [0x24103a, 0xffb43d],
    [0x0f1a3a, 0x7db2ff],
    [0x2a1030, 0xff5a7a],
    [0x102630, 0x33ffe0],
    [0x1e0e2e, 0xc07dff],
    [0x1c1a10, 0xffe14a],
  ];
  // Straight-line speed (m/s) for each rival, slowest to fastest. Tuned so lap
  // times run from about 50 s down to about 38 s: a clean player race can win,
  // but the front cars are close enough to trade places.
  const RIVAL_CRUISE = [31.8, 33.0, 34.2, 35.4, 36.6, 37.8, 39.0, 40.2, 41.4];

  function resetField(): void {
    if (rivals.length === 0) {
      for (let i = 0; i < RIVAL_COUNT; i++) {
        const [bodyColor, glowColor] = RIVAL_COLORS[i];
        const mesh = buildRivalMesh(bodyColor, glowColor, i);
        scene.add(mesh);
        rivals.push({ progress: 0, speed: 0, cruise: RIVAL_CRUISE[i], mesh });
      }
    }
    // Clean two-wide grid, 5.5 m between rows. The fastest car (i = 8) starts
    // on pole and the slowest (i = 0) starts at the back, nearest the player.
    for (let i = 0; i < rivals.length; i++) {
      rivals[i].progress = -START_BACK + 8 + Math.floor(i / 2) * 5.5;
      rivals[i].speed = 0;
    }
    placeRivals(0);
  }

  /** Put each rival on the track at its current progress. */
  function placeRivals(time: number): void {
    const L = track.length;
    for (let i = 0; i < rivals.length; i++) {
      const r = rivals[i];
      // Progress can be negative (before the start line) or past the finish.
      const s = ((r.progress % L) + L) % L;
      const lateral = (i % 2 === 0 ? 1 : -1) * (2.6 + (i % 3) * 1.1);
      const frame = track.frameAtS(s);
      const x = frame.x + frame.rx * lateral;
      const z = frame.z + frame.rz * lateral;
      // A small bounce so the parked pack does not look frozen.
      const bob = Math.sin(time * 9 + i * 1.7) * 0.012 * clamp(Math.abs(r.speed) / 10, 0, 1);
      r.mesh.position.set(x, 0.02 + bob, z);
      r.mesh.rotation.y = frame.yaw;
    }
  }

  /** Move rivals along the road by one race step. */
  function updateRivals(dt: number): void {
    const dist = playerRaceDist();
    const finishDist = track.length * TOTAL_LAPS;
    for (let i = 0; i < rivals.length; i++) {
      const r = rivals[i];
      // Curvature ahead slows the rival, like a driver easing off in a corner.
      const s = ((r.progress % track.length) + track.length) % track.length;
      const f0 = track.frameAtS(s);
      const f1 = track.frameAtS(s + 14);
      let bend = f1.yaw - f0.yaw;
      if (bend > Math.PI) bend -= 2 * Math.PI;
      if (bend < -Math.PI) bend += 2 * Math.PI;
      const cornerFactor = 1 / (1 + Math.abs(bend) * 4.2);
      // Gentle rubber-band: rivals ease off when far ahead, push when far behind.
      const gap = r.progress - dist;
      const band = clamp(1 - gap * 0.0035, 0.85, 1.1);
      const target = r.cruise * cornerFactor * band;
      // Realistic launch and braking: speed moves toward the target at a set rate.
      const rate = target > r.speed ? 6.5 : 11;
      r.speed += clamp(target - r.speed, -rate * dt, rate * dt);
      r.progress += r.speed * dt;
      // After the finish each rival rolls to its own stop point, so they do not pile up.
      const stopAt = finishDist + 25 + (RIVAL_COUNT - 1 - i) * 7;
      if (r.progress >= stopAt) {
        r.progress = stopAt;
        r.speed = 0;
      }
    }
    placeRivals(raceTime);
  }

  const hudCache = {
    time: '',
    lap: '',
    best: '',
    last: '',
    speed: -1,
    gear: '',
    place: '',
    cp: -1,
    flag: false,
  };

  // ---------------------------------------------------------------------------
  // HUD helpers
  // ---------------------------------------------------------------------------
  function resetHudCache(): void {
    hudCache.time = '';
    hudCache.lap = '';
    hudCache.best = '';
    hudCache.last = '';
    hudCache.speed = -1;
    hudCache.gear = '';
    hudCache.place = '';
    hudCache.cp = -1;
    hudCache.flag = false;
  }

  function updateHud(): void {
    const timeStr = formatTime(raceTime);
    if (timeStr !== hudCache.time) {
      hudCache.time = timeStr;
      hudTime.textContent = timeStr;
    }

    const lap = Math.min(lapsCompleted + 1, TOTAL_LAPS);
    const lapStr = String(lap);
    if (lapStr !== hudCache.lap) {
      hudCache.lap = lapStr;
      hudLap.textContent = lapStr;
    }

    const bestStr = Number.isFinite(bestLap) ? formatTime(bestLap) : '--:--.--';
    if (bestStr !== hudCache.best) {
      hudCache.best = bestStr;
      hudBest.textContent = bestStr;
    }

    const lastStr = lapTimes.length > 0 ? formatTime(lapTimes[lapTimes.length - 1]) : '--:--.--';
    if (lastStr !== hudCache.last) {
      hudCache.last = lastStr;
      hudLast.textContent = lastStr;
    }

    const kmh = Math.round(car.speedKmh);
    if (kmh !== hudCache.speed) {
      hudCache.speed = kmh;
      hudSpeed.textContent = String(kmh);
      const frac = clamp(kmh / 180, 0, 1);
      gaugeFill.style.strokeDashoffset = String(GAUGE_ARC * (1 - frac));
    }

    const gear = gearFor(car.speed, kmh);
    if (gear !== hudCache.gear) {
      hudCache.gear = gear;
      hudGear.textContent = gear;
    }

    const place = state === 'racing' || state === 'countdown' ? playerPlace() : bestPlace;
    if (place < bestPlace) bestPlace = place;
    if (String(place) !== hudCache.place) {
      hudCache.place = String(place);
      hudPos.innerHTML = placeHtml(place);
    }

    const doneSectors = state === 'finished' ? 3 : progress.cp;
    if (doneSectors !== hudCache.cp) {
      hudCache.cp = doneSectors;
      for (let i = 0; i < sectors.length; i++) sectors[i].classList.toggle('done', i < doneSectors);
    }

    const flagDone = state === 'finished' || progress.cp >= 3;
    if (flagDone !== hudCache.flag) {
      hudCache.flag = flagDone;
      sectorFlag.classList.toggle('done', flagDone);
    }
  }

  function pulseLapPanel(): void {
    hudLeft.classList.remove('pulse');
    void hudLeft.offsetWidth;
    hudLeft.classList.add('pulse');
  }

  function showToast(text: string): void {
    toastEl.textContent = text;
    toastEl.classList.add('show');
    toastTimer = 2.4;
  }

  function hideToast(): void {
    toastEl.classList.remove('show');
    toastTimer = 0;
  }

  function setWrongWay(show: boolean): void {
    if (show === wrongShown) return;
    wrongShown = show;
    wrongWayEl.classList.toggle('is-hidden', !show);
  }

  // ---------------------------------------------------------------------------
  // Race flow
  // ---------------------------------------------------------------------------
  function showCountdown(text: string, isGo: boolean): void {
    countdownEl.classList.remove('is-hidden');
    countdownEl.classList.toggle('is-go', isGo);
    countdownNumber.textContent = text;
    countdownNumber.classList.remove('pop');
    void countdownNumber.offsetWidth;
    countdownNumber.classList.add('pop');
  }

  function setCountdownLabel(value: number): void {
    if (value === countdownValue) return;
    countdownValue = value;
    showCountdown(String(value), false);
  }

  function startRace(): void {
    keys.clear();
    resetTouch();
    paused = false;
    setHidden(menuEl, true);
    setHidden(resultsEl, true);
    setHidden(pausedEl, true);
    setHidden(wrongWayEl, true);
    wrongShown = false;
    setHidden(hudEl, false);
    hideToast();

    car.reset(track.poseAtS(track.length - START_BACK, START_LATERAL));

    raceTime = 0;
    lapStart = 0;
    lapsCompleted = 0;
    lapTimes.length = 0;
    bestLap = Infinity;
    topSpeedKmh = 0;
    wrongWayT = 0;
    flipT = 0;
    progress.hint = track.indexAtS(track.length - START_BACK);
    progress.prevS = track.length - START_BACK;
    progress.lapProgress = -START_BACK;
    progress.cp = 0;

    resetField();
    bestPlace = FIELD_SIZE;

    state = 'countdown';
    countdownT = 3.0;
    countdownValue = 0;
    goTimer = 0;
    setCountdownLabel(3);
    env.setGateLights('count');

    resetHudCache();
    cam.snap = true;
    cam.snapOrbit = false;
    updateCamera(0, true);
    updateHud();
    updateTouchUi();
  }

  function beginRacing(): void {
    state = 'racing';
    raceTime = 0;
    lapStart = 0;
    goTimer = 0.95;
    showCountdown('GO!', true);
    env.setGateLights('go');
  }

  function finishRace(): void {
    state = 'finished';
    env.setGateLights('off');
    setHidden(countdownEl, true);
    setHidden(wrongWayEl, true);
    wrongShown = false;
    keys.clear();
    resetTouch();
    updateTouchUi();
    cam.orbit = 0;
    cam.snap = false;
    cam.snapOrbit = false;

    resultTotal.textContent = formatTime(raceTime);
    resultBest.textContent = Number.isFinite(bestLap) ? formatTime(bestLap) : '--:--.--';
    resultTop.textContent = String(Math.round(topSpeedKmh));
    const place = playerPlace();
    if (place < bestPlace) bestPlace = place;
    resultPlace.textContent = `${place}${ordinal(place)} of ${FIELD_SIZE}`;
    resultBestPlace.textContent = `${bestPlace}${ordinal(bestPlace)} of ${FIELD_SIZE}`;
    resultLaps.innerHTML = '';
    lapTimes.forEach((t, i) => {
      const li = document.createElement('li');
      if (t === bestLap) li.classList.add('best');
      const index = document.createElement('span');
      index.className = 'lap-index';
      index.textContent = `Lap ${i + 1}`;
      const time = document.createElement('span');
      time.className = 'lap-time mono';
      time.textContent = formatTime(t);
      if (t === bestLap) {
        const tag = document.createElement('span');
        tag.className = 'best-tag';
        tag.textContent = 'Best';
        time.append(' ', tag);
      }
      li.append(index, time);
      resultLaps.append(li);
    });

    setHidden(resultsEl, false);
  }

  function completeLap(s: number): void {
    const lapTime = raceTime - lapStart;
    lapTimes.push(lapTime);
    if (lapTime < bestLap) bestLap = lapTime;
    lapsCompleted++;
    pulseLapPanel();

    if (lapsCompleted >= TOTAL_LAPS) {
      finishRace();
      return;
    }

    lapStart = raceTime;
    progress.cp = 0;
    progress.lapProgress = s;
    showToast(`Lap ${lapsCompleted} — ${formatTime(lapTime)}`);
  }

  function updateProgress(): NearestResult {
    const near = track.nearest(car.position.x, car.position.z, progress.hint);
    const L = track.length;
    progress.hint = near.index;
    const s = near.s;
    let delta = s - progress.prevS;
    if (delta < -L / 2) delta += L;
    else if (delta > L / 2) delta -= L;

    const crossed = progress.prevS > L * 0.75 && s < L * 0.25 && delta > 0;
    if (Math.abs(delta) < 60) {
      progress.lapProgress += delta;
      if (crossed && progress.cp >= 3) {
        progress.prevS = s;
        completeLap(s);
        return near;
      }
      while (progress.cp < 3 && progress.lapProgress >= ((progress.cp + 1) * L) / 4) {
        progress.cp++;
      }
    }
    progress.prevS = s;
    return near;
  }

  function updateRace(dt: number): void {
    const kmh = car.speedKmh;
    if (kmh > topSpeedKmh) topSpeedKmh = kmh;

    const near = updateProgress();
    if (state !== 'racing') return;

    const dot = car.velocity.x * near.sample.tx + car.velocity.z * near.sample.tz;
    if (dot < -2.2) wrongWayT = Math.min(2, wrongWayT + dt);
    else wrongWayT = Math.max(0, wrongWayT - dt * 2.5);
    setWrongWay(wrongWayT > 0.75);

    if (car.up.y < 0.15 || car.position.y < -2) flipT += dt;
    else flipT = 0;
    if (flipT > 1.1) {
      flipT = 0;
      resetCar(true);
    }
  }

  function resetCar(auto: boolean): void {
    const s = track.samples[progress.hint].s - 6;
    const pose = track.poseAtS(s, START_LATERAL);
    car.reset(pose);
    const near = track.nearest(pose.x, pose.z, track.indexAtS(s));
    progress.hint = near.index;
    progress.prevS = near.s;
    flipT = 0;
    wrongWayT = 0;
    setWrongWay(false);
    cam.snap = true;
    if (!auto) showToast('Back on track');
  }

  function setPaused(value: boolean): void {
    if (state !== 'racing' && state !== 'countdown') return;
    if (paused === value) return;
    paused = value;
    setHidden(pausedEl, !paused);
    if (paused) {
      keys.clear();
      resetTouch();
    }
    updateTouchUi();
  }

  // ---------------------------------------------------------------------------
  // Camera
  // ---------------------------------------------------------------------------
  const cam = {
    pos: new THREE.Vector3(),
    look: new THREE.Vector3(),
    fov: 58,
    orbit: 0,
    snap: true,
    snapOrbit: true,
  };
  const camAim = new THREE.Vector3();
  const camFwd = new THREE.Vector3();

  function updateCamera(dt: number, forceSnap = false): void {
    const p = car.position;
    const f = car.forward;
    const aspect = camera.aspect;

    if (state === 'racing' || state === 'countdown' || state === 'loading') {
      // Chase camera. Yaw follows the car's heading, with a speed-based pull-back.
      const speedN = clamp(Math.abs(car.speed) / 49, 0, 1.15);
      const targetYaw = Math.atan2(f.x, f.z);
      const dist = 7.0 + speedN * 2.0;
      const height = 2.85 + speedN * 0.9;
      const fx = Math.sin(targetYaw);
      const fz = Math.cos(targetYaw);
      const desiredX = p.x - fx * dist;
      const desiredY = p.y + height;
      const desiredZ = p.z - fz * dist;
      const lookX = p.x + fx * (3.0 + speedN * 2.2);
      const lookY = p.y + 0.85 + speedN * 0.15;
      const lookZ = p.z + fz * (3.0 + speedN * 2.2);
      const targetFov = 60 + speedN * 11;

      if (cam.snap || forceSnap) {
        cam.pos.set(desiredX, desiredY, desiredZ);
        cam.look.set(lookX, lookY, lookZ);
        cam.fov = targetFov;
        cam.snap = false;
      } else {
        const kp = 1 - Math.exp(-5.5 * dt);
        cam.pos.x += (desiredX - cam.pos.x) * kp;
        cam.pos.y += (desiredY - cam.pos.y) * kp;
        cam.pos.z += (desiredZ - cam.pos.z) * kp;

        const kl = 1 - Math.exp(-8 * dt);
        cam.look.x += (lookX - cam.look.x) * kl;
        cam.look.y += (lookY - cam.look.y) * kl;
        cam.look.z += (lookZ - cam.look.z) * kl;

        cam.fov = damp(cam.fov, targetFov, 3, dt);
      }

      camera.position.copy(cam.pos);
      camera.lookAt(cam.look);
    } else {
      // Menu and results: a slow cinematic orbit around the parked car.
      cam.orbit += dt * (state === 'menu' ? 0.11 : 0.16);
      const carYaw = Math.atan2(f.x, f.z);
      const rel = state === 'menu' ? 2.35 + Math.sin(cam.orbit * 0.9) * 0.42 : 2.35 + cam.orbit * 0.9;
      const yaw = carYaw + rel;
      const dist = state === 'menu' ? 9.4 : 10.2;
      const height = state === 'menu' ? 2.35 : 2.9;
      const desiredX = p.x + Math.sin(yaw) * dist;
      const desiredY = p.y + height;
      const desiredZ = p.z + Math.cos(yaw) * dist;
      const lookX = p.x;
      const lookY = p.y + 0.45;
      const lookZ = p.z;
      const targetFov = 58;

      if (cam.snapOrbit || forceSnap) {
        cam.pos.set(desiredX, desiredY, desiredZ);
        cam.look.set(lookX, lookY, lookZ);
        cam.fov = targetFov;
        cam.snapOrbit = false;
      } else {
        const kp = 1 - Math.exp(-2.6 * dt);
        cam.pos.x += (desiredX - cam.pos.x) * kp;
        cam.pos.y += (desiredY - cam.pos.y) * kp;
        cam.pos.z += (desiredZ - cam.pos.z) * kp;
        const kl = 1 - Math.exp(-5 * dt);
        cam.look.x += (lookX - cam.look.x) * kl;
        cam.look.y += (lookY - cam.look.y) * kl;
        cam.look.z += (lookZ - cam.look.z) * kl;
        cam.fov = damp(cam.fov, targetFov, 3, dt);
      }

      camera.position.copy(cam.pos);

      // On wide menu screens, aim to the left of the car so it sits on the right.
      if (state === 'menu' && aspect > 1.05) {
        camFwd.set(lookX - cam.pos.x, 0, lookZ - cam.pos.z).normalize();
        // Screen-right for a camera looking along camFwd is (camFwd x up).
        const rightX = -camFwd.z;
        const rightZ = camFwd.x;
        const shift = Math.min(2.7, (aspect - 1) * 3.0);
        camAim.set(lookX - rightX * shift, lookY + 0.15, lookZ - rightZ * shift);
      } else {
        camAim.set(lookX, lookY, lookZ);
      }
      camera.lookAt(camAim);
    }

    if (Math.abs(camera.fov - cam.fov) > 0.01) {
      camera.fov = cam.fov;
      camera.updateProjectionMatrix();
    }
  }

  // ---------------------------------------------------------------------------
  // Input
  // ---------------------------------------------------------------------------
  function readControls(): void {
    const up = keys.has('KeyW') || keys.has('ArrowUp') || touchState.gas;
    const down = keys.has('KeyS') || keys.has('ArrowDown') || touchState.brake;
    const left = keys.has('KeyA') || keys.has('ArrowLeft') || touchState.left;
    const right = keys.has('KeyD') || keys.has('ArrowRight') || touchState.right;
    controls.throttle = (up ? 1 : 0) - (down ? 1 : 0);
    // Positive steer angle turns the chassis left (toward +X when heading +Z).
    controls.steer = (left ? 1 : 0) - (right ? 1 : 0);
    controls.handbrake = keys.has('Space') || touchState.drift;
  }

  // Touch buttons mirror the keyboard controls on phones and tablets.
  const activePointers = new Map<number, TouchKey>();

  // Recompute every touch control from the set of active pointers so that a
  // control stays on while any finger is still on its button.
  function syncTouchState(): void {
    (Object.keys(touchState) as TouchKey[]).forEach((key) => {
      const on = [...activePointers.values()].includes(key);
      touchState[key] = on;
      const btn = document.querySelector<HTMLButtonElement>(`[data-touch="${key}"]`);
      btn?.classList.toggle('active', on);
    });
  }

  function resetTouch(): void {
    activePointers.clear();
    syncTouchState();
  }

  function updateTouchUi(): void {
    if (!touchEnabled) return;
    const show = (state === 'racing' || state === 'countdown') && !paused;
    setHidden(touchEl, !show);
  }

  document.querySelectorAll<HTMLButtonElement>('[data-touch]').forEach((btn) => {
    const key = btn.dataset.touch as TouchKey;
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      activePointers.set(e.pointerId, key);
      syncTouchState();
    });
    const release = (e: PointerEvent): void => {
      if (!activePointers.has(e.pointerId)) return;
      activePointers.delete(e.pointerId);
      syncTouchState();
    };
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointercancel', release);
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  });

  const releasePointer = (e: PointerEvent): void => {
    if (activePointers.has(e.pointerId)) {
      activePointers.delete(e.pointerId);
      syncTouchState();
    }
  };
  window.addEventListener('pointerup', releasePointer);
  window.addEventListener('pointercancel', releasePointer);

  touchResetBtn.addEventListener('click', () => {
    touchResetBtn.blur();
    if (state === 'racing' && !paused) resetCar(false);
  });
  touchPauseBtn.addEventListener('click', () => {
    touchPauseBtn.blur();
    setPaused(true);
  });

  window.addEventListener('keydown', (e) => {
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) {
      e.preventDefault();
    }
    if (e.repeat) return;
    keys.add(e.code);

    if (e.code === 'Enter') {
      if (state === 'menu' || state === 'finished') {
        e.preventDefault();
        startRace();
      } else if (paused) {
        setPaused(false);
      }
    } else if (e.code === 'KeyP' || e.code === 'Escape') {
      if (state === 'racing' || state === 'countdown') {
        e.preventDefault();
        setPaused(!paused);
      }
    } else if (e.code === 'KeyR') {
      if (state === 'racing' && !paused) resetCar(false);
    }
  });

  window.addEventListener('keyup', (e) => {
    keys.delete(e.code);
  });

  window.addEventListener('blur', () => {
    keys.clear();
    resetTouch();
    if (!paused && (state === 'racing' || state === 'countdown')) setPaused(true);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      keys.clear();
      resetTouch();
      if (!paused && (state === 'racing' || state === 'countdown')) setPaused(true);
    }
  });

  btnStart.addEventListener('click', () => {
    btnStart.blur();
    startRace();
  });
  btnAgain.addEventListener('click', () => {
    btnAgain.blur();
    startRace();
  });
  btnResume.addEventListener('click', () => {
    btnResume.blur();
    setPaused(false);
  });
  btnRestartPause.addEventListener('click', () => {
    btnRestartPause.blur();
    setPaused(false);
    startRace();
  });

  function onResize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    disposeAOTargets(aoTargets);
    aoTargets = makeAOTargets(w, h);
    ssaoMaterial.uniforms.tDepth.value = aoTargets.sceneTarget.depthTexture;
    ssaoMaterial.uniforms.depthSize.value.set(aoTargets.rw, aoTargets.rh);
    blurMaterial.uniforms.tDepth.value = aoTargets.sceneTarget.depthTexture;
    blurMaterial.uniforms.depthSize.value.set(aoTargets.rw, aoTargets.rh);
    compositeMaterial.uniforms.tColor.value = aoTargets.sceneTarget.texture;
    compositeMaterial.uniforms.tAO.value = aoTargets.aoTarget.texture;
    compositeMaterial.uniforms.tCarMask.value = aoTargets.carMaskTarget.texture;
  }
  window.addEventListener('resize', onResize);

  // ---------------------------------------------------------------------------
  // Main loop
  // ---------------------------------------------------------------------------
  let accumulator = 0;
  let lastTime = performance.now();

  /** One game-logic slice: timers, fixed-step physics and race progress. */
  function updateGame(dt: number): void {
    if (!paused) {
      if (state === 'countdown') {
        countdownT -= dt;
        if (countdownT <= 0) beginRacing();
        else setCountdownLabel(Math.ceil(countdownT));
      } else if (state === 'racing') {
        raceTime += dt;
        if (goTimer > 0) {
          goTimer -= dt;
          if (goTimer <= 0) {
            setHidden(countdownEl, true);
            env.setGateLights('off');
          }
        }
      }

      if (toastTimer > 0) {
        toastTimer -= dt;
        if (toastTimer <= 0) toastEl.classList.remove('show');
      }
    }

    if (!paused) {
      accumulator += dt;
      readControls();
      let steps = 0;
      while (accumulator >= FIXED_DT && steps < 12) {
        car.update(FIXED_DT, controls, state === 'racing');
        world.step();
        accumulator -= FIXED_DT;
        steps++;
      }
      if (steps === 12) accumulator = 0;
      car.syncVisual();
    }

    if (state === 'racing' && !paused) {
      updateRace(dt);
      if (state === 'racing') updateRivals(dt);
    }
  }

  function animate(): void {
    requestAnimationFrame(animate);
    const now = performance.now();
    const dt = Math.min((now - lastTime) / 1000, 0.05);
    lastTime = now;

    updateGame(dt);
    updateCamera(dt, false);
    env.update(camera, car.position, dt);
    updateHud();
    drawMinimap();
    renderFrame(dt, false);
  }

  /** Draw one frame: scene, AO, motion blur and the player-car mask. */
  function renderFrame(blurDt: number, forceBlur: boolean): void {
    updateMotionBlur(blurDt, forceBlur);

    // Render the scene into a buffer so ambient occlusion can read its depth.
    renderer.setRenderTarget(aoTargets.sceneTarget);
    renderer.clear();
    renderer.render(scene, camera);

    // Draw only the player car into a white-on-black mask so blur can skip it.
    if (compositeMaterial.uniforms.blurStrength.value > 0.0005) {
      const bg = scene.background;
      const mask = camera.layers.mask;
      scene.background = null;
      scene.overrideMaterial = carMaskMaterial;
      camera.layers.set(CAR_LAYER);
      renderer.setRenderTarget(aoTargets.carMaskTarget);
      renderer.clear();
      renderer.render(scene, camera);
      camera.layers.mask = mask;
      scene.overrideMaterial = null;
      scene.background = bg;
    }

    // Ambient occlusion at half resolution.
    ssaoMaterial.uniforms.tDepth.value = aoTargets.sceneTarget.depthTexture;
    ssaoMaterial.uniforms.depthSize.value.set(aoTargets.rw, aoTargets.rh);
    ssaoMaterial.uniforms.cameraInverse.value = camera.projectionMatrixInverse;
    ssaoMaterial.uniforms.cameraProj.value = camera.projectionMatrix;
    ssaoMaterial.uniforms.cameraNear.value = camera.near;
    ssaoMaterial.uniforms.cameraFar.value = camera.far;
    quad.material = ssaoMaterial;
    renderer.setRenderTarget(aoTargets.aoTarget);
    renderer.render(quad, quadCam);

    // Blur horizontally.
    blurMaterial.uniforms.tAO.value = aoTargets.aoTarget.texture;
    blurMaterial.uniforms.tDepth.value = aoTargets.sceneTarget.depthTexture;
    blurMaterial.uniforms.depthSize.value.set(aoTargets.rw, aoTargets.rh);
    blurMaterial.uniforms.direction.value.set(1 / aoTargets.aoW, 0);
    quad.material = blurMaterial;
    renderer.setRenderTarget(aoTargets.blurTarget);
    renderer.render(quad, quadCam);

    // Blur vertically.
    blurMaterial.uniforms.tAO.value = aoTargets.blurTarget.texture;
    blurMaterial.uniforms.direction.value.set(0, 1 / aoTargets.aoH);
    renderer.setRenderTarget(aoTargets.aoTarget);
    renderer.render(quad, quadCam);

    // Composite AO over the scene and present.
    compositeMaterial.uniforms.tColor.value = aoTargets.sceneTarget.texture;
    compositeMaterial.uniforms.tAO.value = aoTargets.aoTarget.texture;
    quad.material = compositeMaterial;
    renderer.setRenderTarget(null);
    renderer.render(quad, quadCam);
  }

  // Dev-only inspection helpers for local smoke tests. Stripped from production builds.
  if (import.meta.env.DEV) {
    Object.defineProperty(window, '__fwr', {
      configurable: true,
      value: {
        snapshot: () => ({
          state,
          paused,
          raceTime,
          lapsCompleted,
          bestLap: Number.isFinite(bestLap) ? bestLap : null,
          lapTimes: [...lapTimes],
          cp: progress.cp,
          lapProgress: progress.lapProgress,
          speedKmh: car.speedKmh,
          speed: car.speed,
          place: playerPlace(),
          bestPlace,
          rivalLead: rivals.map((r) => +(r.progress - playerRaceDist()).toFixed(1)),
          forward: { x: car.forward.x, z: car.forward.z },
          trackLength: track.length,
          trackSeed: track.seed,
          corners: track.corners,
          car: { x: car.position.x, y: car.position.y, z: car.position.z },
          upY: car.up.y,
          blur: {
            strength: compositeMaterial.uniforms.blurStrength.value as number,
            center: (compositeMaterial.uniforms.blurCenter.value as THREE.Vector2).toArray(),
            dir: (compositeMaterial.uniforms.blurDir.value as THREE.Vector2).toArray(),
          },
          resultsVisible: !resultsEl.classList.contains('is-hidden'),
        }),
        pointAt: (s: number, lateral = 0): [number, number, number] => track.pointAtS(s, lateral),
        skipTo: (fraction: number): boolean => {
          if (state !== 'racing') return false;
          const L = track.length;
          const f = ((fraction % 1) + 1) % 1;
          const s = f * L;
          const pose = track.poseAtS(s, START_LATERAL);
          car.reset(pose);
          const near = track.nearest(pose.x, pose.z, track.indexAtS(s));
          progress.hint = near.index;
          progress.prevS = near.s;
          progress.lapProgress = s;
          progress.cp = Math.min(3, Math.floor(f * 4));
          placeRivals(0);
          cam.snap = true;
          flipT = 0;
          wrongWayT = 0;
          setWrongWay(false);
          return true;
        },
        advance: (seconds: number, held: string[] = [], render = true) => {
          const step = 1 / 60;
          const n = Math.max(1, Math.round(seconds / step));
          keys.clear();
          for (const k of held) keys.add(k);
          for (let i = 0; i < n; i++) updateGame(step);
          keys.clear();
          accumulator = 0;
          if (render) {
            updateCamera(0, true);
            env.update(camera, car.position, 0);
            updateHud();
            renderFrame(0, true);
          }
          return {
            state,
            paused,
            raceTime,
            lapsCompleted,
            cp: progress.cp,
            lapProgress: progress.lapProgress,
            speedKmh: car.speedKmh,
            place: playerPlace(),
          };
        },
      },
    });
  }

  // Enter the menu; the simulation starts idle so the suspension settles.
  state = 'menu';
  cam.orbit = 0;
  cam.snapOrbit = true;
  updateCamera(0, true);
  env.update(camera, car.position, 0);
  updateHud();
  setHidden(menuEl, false);
  setHidden(loadingEl, true);
  lastTime = performance.now();
  requestAnimationFrame(animate);
}

boot().catch((error: unknown) => {
  console.error(error);
  const detail = error instanceof Error ? error.message : String(error);
  showFatal(`Your browser needs WebGL 2 and WebAssembly. (${detail})`);
});
