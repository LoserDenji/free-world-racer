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
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.3, 5000);

  const pmrem = new THREE.PMREMGenerator(renderer);
  const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.5;
  pmrem.dispose();

  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = FIXED_DT;

  const track = new Track();
  track.buildVisuals(scene);
  const env = buildWorld(scene, track, world);

  const startPose = track.poseAtS(track.length - START_BACK, START_LATERAL);
  const car = new Car(scene, world, startPose);
  car.syncVisual();

  menuTrackLength.textContent = `${(track.length / 1000).toFixed(2)} km`;
  menuCorners.textContent = String(track.corners.length);
  $('hud-laps').textContent = String(TOTAL_LAPS);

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

  const hudCache = {
    time: '',
    lap: '',
    best: '',
    last: '',
    speed: -1,
    gear: '',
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
    yaw: 0,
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
        cam.yaw = targetYaw;
        cam.pos.set(desiredX, desiredY, desiredZ);
        cam.look.set(lookX, lookY, lookZ);
        cam.fov = targetFov;
        cam.snap = false;
      } else {
        let dy = targetYaw - cam.yaw;
        dy = Math.atan2(Math.sin(dy), Math.cos(dy));
        cam.yaw += dy * (1 - Math.exp(-4.2 * dt));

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

  function setTouchKey(key: TouchKey, on: boolean): void {
    touchState[key] = on;
    const btn = document.querySelector<HTMLButtonElement>(`[data-touch="${key}"]`);
    btn?.classList.toggle('active', on);
  }

  function resetTouch(): void {
    activePointers.clear();
    (Object.keys(touchState) as TouchKey[]).forEach((k) => setTouchKey(k, false));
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
      setTouchKey(key, true);
    });
    const release = (e: PointerEvent): void => {
      if (!activePointers.has(e.pointerId)) return;
      activePointers.delete(e.pointerId);
      setTouchKey(key, false);
    };
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointercancel', release);
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  });

  const releasePointer = (e: PointerEvent): void => {
    const key = activePointers.get(e.pointerId);
    if (key) {
      activePointers.delete(e.pointerId);
      setTouchKey(key, false);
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

    if (state === 'racing' && !paused) updateRace(dt);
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
    renderer.render(scene, camera);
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
          forward: { x: car.forward.x, z: car.forward.z },
          trackLength: track.length,
          corners: track.corners,
          car: { x: car.position.x, y: car.position.y, z: car.position.z },
          upY: car.up.y,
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
            renderer.render(scene, camera);
          }
          return {
            state,
            paused,
            raceTime,
            lapsCompleted,
            cp: progress.cp,
            lapProgress: progress.lapProgress,
            speedKmh: car.speedKmh,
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
