import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import type { Pose } from './track';

export interface CarControls {
  throttle: number;
  steer: number;
  handbrake: boolean;
}

interface WheelDef {
  x: number;
  y: number;
  z: number;
  front: boolean;
}

const WHEEL_DEFS: WheelDef[] = [
  { x: -0.86, y: 0.02, z: 1.36, front: true },
  { x: 0.86, y: 0.02, z: 1.36, front: true },
  { x: -0.86, y: 0.02, z: -1.36, front: false },
  { x: 0.86, y: 0.02, z: -1.36, front: false },
];

const WHEEL_RADIUS = 0.37;
const SUSP_REST = 0.32;
const WHEELBASE = 2.72;

// Engine force is applied to each rear wheel.
const ENGINE_FORCE = 2300;
const REVERSE_FORCE = 1250;
const TOP_SPEED = 49; // m/s (~176 km/h)
const REVERSE_SPEED = 13; // m/s
const BRAKE_FORCE = 52;
const IDLE_BRAKE = 55;
const DOWNFORCE = 0.3;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

function extrudedProfile(points: [number, number][], width: number, bevel: number): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i++) shape.lineTo(points[i][0], points[i][1]);
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: width,
    bevelEnabled: bevel > 0,
    bevelSegments: 2,
    steps: 1,
    bevelSize: bevel,
    bevelThickness: bevel,
    curveSegments: 4,
  });
  geo.translate(0, 0, -width / 2);
  // Shape X becomes car-forward (+Z); extrusion depth becomes car width (X).
  geo.rotateY(-Math.PI / 2);
  geo.computeVertexNormals();
  return geo;
}

function addBox(
  parent: THREE.Object3D,
  w: number,
  h: number,
  d: number,
  material: THREE.Material,
  x: number,
  y: number,
  z: number,
  rx = 0,
  ry = 0,
  rz = 0,
): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
  mesh.position.set(x, y, z);
  mesh.rotation.set(rx, ry, rz);
  mesh.castShadow = true;
  parent.add(mesh);
  return mesh;
}

export class Car {
  readonly group = new THREE.Group();
  readonly body: RAPIER.RigidBody;
  readonly vehicle: RAPIER.DynamicRayCastVehicleController;

  readonly position = new THREE.Vector3();
  readonly forward = new THREE.Vector3(0, 0, 1);
  readonly up = new THREE.Vector3(0, 1, 0);
  readonly velocity = new THREE.Vector3();

  private readonly wheelPivots: THREE.Group[] = [];
  private readonly wheelSpins: THREE.Group[] = [];
  private readonly tailMat: THREE.MeshStandardMaterial;
  private steer = 0;
  private braking = false;
  private readonly tmpQuat = new THREE.Quaternion();

  constructor(scene: THREE.Scene, world: RAPIER.World, pose: Pose) {
    this.group.name = 'car';
    this.buildModel();
    scene.add(this.group);

    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), pose.yaw);
    this.body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(pose.x, 0.56, pose.z)
        .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
        .setLinearDamping(0.008)
        .setAngularDamping(0.35)
        .setCanSleep(false)
        .setCcdEnabled(true),
    );
    world.createCollider(
      RAPIER.ColliderDesc.cuboid(0.88, 0.3, 2.0)
        .setDensity(180)
        .setFriction(0.25)
        .setRestitution(0.06),
      this.body,
    );

    this.vehicle = world.createVehicleController(this.body);
    this.vehicle.setIndexForwardAxis = 2;
    this.vehicle.indexUpAxis = 1;

    for (let i = 0; i < WHEEL_DEFS.length; i++) {
      const w = WHEEL_DEFS[i];
      this.vehicle.addWheel(
        new RAPIER.Vector3(w.x, w.y, w.z),
        new RAPIER.Vector3(0, -1, 0),
        new RAPIER.Vector3(-1, 0, 0),
        SUSP_REST,
        WHEEL_RADIUS,
      );
      this.vehicle.setWheelSuspensionStiffness(i, 32);
      this.vehicle.setWheelSuspensionCompression(i, 0.6);
      this.vehicle.setWheelSuspensionRelaxation(i, 0.95);
      this.vehicle.setWheelMaxSuspensionTravel(i, 0.32);
      this.vehicle.setWheelMaxSuspensionForce(i, 60000);
      this.vehicle.setWheelFrictionSlip(i, 1.75);
      this.vehicle.setWheelSideFrictionStiffness(i, 1.0);
    }

    this.tailMat = this.materials.tail;
    this.syncVisual();
  }

  get speed(): number {
    return this.vehicle.currentVehicleSpeed();
  }

  get speedKmh(): number {
    return Math.abs(this.speed) * 3.6;
  }

  // ---------------------------------------------------------------------------
  // Physics step
  // ---------------------------------------------------------------------------

  update(dt: number, controls: CarControls, racing: boolean): void {
    const speed = this.speed;
    let engine = 0;
    let brake = 0;
    let handbrake = false;
    this.braking = false;

    if (!racing) {
      // Hold the car on the grid during menus, countdowns and after the finish.
      brake = IDLE_BRAKE;
    } else if (controls.handbrake) {
      handbrake = true;
      this.braking = true;
      if (controls.throttle > 0) {
        const f = Math.max(0, 1 - Math.pow(Math.max(speed, 0) / TOP_SPEED, 2));
        engine = ENGINE_FORCE * controls.throttle * 0.15 * f;
      }
    } else if (controls.throttle > 0) {
      if (speed < -0.4) {
        brake = 45 * controls.throttle;
        this.braking = true;
      } else {
        const f = Math.max(0, 1 - Math.pow(Math.max(speed, 0) / TOP_SPEED, 2));
        engine = ENGINE_FORCE * controls.throttle * f;
      }
    } else if (controls.throttle < 0) {
      const amt = -controls.throttle;
      if (speed > 0.4) {
        brake = BRAKE_FORCE * amt;
        this.braking = true;
      } else {
        const f = Math.max(0, 1 - Math.pow(Math.max(-speed, 0) / REVERSE_SPEED, 2));
        engine = -REVERSE_FORCE * amt * f;
      }
    } else {
      // Light engine braking when coasting.
      brake = 0.45;
    }

    // Speed-sensitive steering lock: full lock is only for low-speed manoeuvres.
    // The minimum turning radius grows with speed, from ~5.5 m to over 100 m.
    const speedAbs = Math.abs(speed);
    const minRadius = 5.5 + speedAbs * 0.85 + speedAbs * speedAbs * 0.035;
    const steerLimit = Math.atan(WHEELBASE / minRadius);
    const targetSteer = controls.steer * steerLimit;
    const rate = Math.abs(targetSteer) > Math.abs(this.steer) ? 7.5 : 11;
    this.steer += (targetSteer - this.steer) * (1 - Math.exp(-rate * dt));

    for (let i = 0; i < 4; i++) {
      const w = WHEEL_DEFS[i];
      const rear = !w.front;
      this.vehicle.setWheelEngineForce(i, rear ? engine : 0);
      this.vehicle.setWheelBrake(i, rear && handbrake ? 95 : brake);
      this.vehicle.setWheelSteering(i, w.front ? this.steer : 0);
      this.vehicle.setWheelFrictionSlip(i, rear && handbrake ? 0.55 : 1.75);
      this.vehicle.setWheelSideFrictionStiffness(i, 1.0);
    }

    // Aero downforce keeps the car planted as speed rises.
    if (racing && speedAbs > 4) {
      this.body.applyImpulse({ x: 0, y: -DOWNFORCE * speedAbs * speedAbs * dt, z: 0 }, true);
    }

    this.vehicle.updateVehicle(dt);
  }

  reset(pose: Pose): void {
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), pose.yaw);
    this.body.setTranslation({ x: pose.x, y: 0.56, z: pose.z }, true);
    this.body.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }, true);
    this.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.steer = 0;
    this.braking = false;
    this.syncVisual();
  }

  syncVisual(): void {
    const t = this.body.translation();
    const r = this.body.rotation();
    this.group.position.set(t.x, t.y, t.z);
    this.tmpQuat.set(r.x, r.y, r.z, r.w);
    this.group.quaternion.copy(this.tmpQuat);

    this.position.copy(this.group.position);
    this.forward.set(0, 0, 1).applyQuaternion(this.group.quaternion);
    this.up.set(0, 1, 0).applyQuaternion(this.group.quaternion);
    const lv = this.body.linvel();
    this.velocity.set(lv.x, lv.y, lv.z);

    for (let i = 0; i < 4; i++) {
      const w = WHEEL_DEFS[i];
      const pivot = this.wheelPivots[i];
      const spin = this.wheelSpins[i];
      const susp = this.vehicle.wheelSuspensionLength(i) ?? SUSP_REST;
      pivot.position.y = w.y - clamp(susp, 0.02, 0.5);
      pivot.rotation.y = this.vehicle.wheelSteering(i) ?? 0;
      spin.rotation.x = this.vehicle.wheelRotation(i) ?? 0;
    }

    this.tailMat.emissiveIntensity = this.braking ? 7.5 : 2.2;
  }

  // ---------------------------------------------------------------------------
  // Visual model
  // ---------------------------------------------------------------------------

  private materials!: {
    paint: THREE.MeshPhysicalMaterial;
    paintDark: THREE.MeshStandardMaterial;
    carbon: THREE.MeshStandardMaterial;
    glass: THREE.MeshPhysicalMaterial;
    stripe: THREE.MeshStandardMaterial;
    tire: THREE.MeshStandardMaterial;
    rim: THREE.MeshStandardMaterial;
    spoke: THREE.MeshStandardMaterial;
    headlight: THREE.MeshStandardMaterial;
    tail: THREE.MeshStandardMaterial;
    exhaust: THREE.MeshStandardMaterial;
  };

  private buildModel(): void {
    const paint = new THREE.MeshPhysicalMaterial({
      color: 0x1c1247,
      roughness: 0.22,
      metalness: 0.55,
      clearcoat: 1,
      clearcoatRoughness: 0.05,
      emissive: 0x5a1ecc,
      emissiveIntensity: 0.5,
    });
    const paintDark = new THREE.MeshStandardMaterial({
      color: 0x120c30,
      roughness: 0.35,
      metalness: 0.5,
      emissive: 0x33107a,
      emissiveIntensity: 0.35,
    });
    const carbon = new THREE.MeshStandardMaterial({
      color: 0x17191e,
      roughness: 0.52,
      metalness: 0.35,
    });
    const glass = new THREE.MeshPhysicalMaterial({
      color: 0x0a1e36,
      roughness: 0.14,
      metalness: 0.4,
      clearcoat: 0.5,
      clearcoatRoughness: 0.15,
      envMapIntensity: 0.1,
      emissive: 0x0a3a55,
      emissiveIntensity: 0.4,
    });
    const stripe = new THREE.MeshStandardMaterial({
      color: 0x0f0826,
      roughness: 0.4,
      metalness: 0.2,
      emissive: 0x33f5ff,
      emissiveIntensity: 2.2,
    });
    const tire = new THREE.MeshStandardMaterial({ color: 0x0c0d12, roughness: 0.92 });
    const rim = new THREE.MeshStandardMaterial({
      color: 0x2b2f45,
      roughness: 0.22,
      metalness: 0.9,
      emissive: 0x33f5ff,
      emissiveIntensity: 1.3,
    });
    const spoke = new THREE.MeshStandardMaterial({ color: 0x1a1c28, roughness: 0.35, metalness: 0.8 });
    const headlight = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: 0x9df6ff,
      emissiveIntensity: 3.0,
      roughness: 0.25,
    });
    const tail = new THREE.MeshStandardMaterial({
      color: 0x2a0518,
      emissive: 0xff3df2,
      emissiveIntensity: 2.2,
      roughness: 0.3,
    });
    const exhaust = new THREE.MeshStandardMaterial({ color: 0x3a3d4e, roughness: 0.3, metalness: 0.9 });
    this.materials = { paint, paintDark, carbon, glass, stripe, tire, rim, spoke, headlight, tail, exhaust };

    const g = this.group;

    // Main body shell: side profile extruded across the car width.
    const bodyProfile: [number, number][] = [
      [2.06, -0.16],
      [2.08, -0.02],
      [1.95, 0.1],
      [1.55, 0.22],
      [0.95, 0.34],
      [-0.6, 0.38],
      [-1.45, 0.34],
      [-1.95, 0.26],
      [-2.08, 0.12],
      [-2.06, -0.14],
      [-1.75, -0.24],
      [1.7, -0.24],
      [2.0, -0.22],
    ];
    const body = new THREE.Mesh(extrudedProfile(bodyProfile, 1.72, 0.05), paint);
    body.castShadow = true;
    g.add(body);

    // Glass canopy.
    const cabinProfile: [number, number][] = [
      [0.95, 0.35],
      [0.38, 0.82],
      [-0.5, 0.85],
      [-1.22, 0.37],
    ];
    const cabin = new THREE.Mesh(extrudedProfile(cabinProfile, 1.42, 0.035), glass);
    cabin.castShadow = true;
    g.add(cabin);

    // Painted roof and pillars.
    addBox(g, 1.36, 0.065, 0.9, paint, 0, 0.895, -0.06);
    addBox(g, 0.09, 0.05, 0.99, paint, -0.665, 0.6, 0.64, 0.72, 0, 0);
    addBox(g, 0.09, 0.05, 0.99, paint, 0.665, 0.6, 0.64, 0.72, 0, 0);
    addBox(g, 0.085, 0.1, 0.92, paint, -0.66, 0.57, -0.86, -0.68, 0, 0);
    addBox(g, 0.085, 0.1, 0.92, paint, 0.66, 0.57, -0.86, -0.68, 0, 0);

    // Hood racing stripes.
    for (const x of [-0.21, 0.21]) {
      addBox(g, 0.17, 0.022, 0.95, stripe, x, 0.305, 1.25, 0.2, 0, 0);
      addBox(g, 0.17, 0.02, 0.86, stripe, x, 0.936, -0.06);
    }

    // Front splitter, grille and rear diffuser.
    addBox(g, 1.9, 0.045, 0.42, carbon, 0, -0.235, 1.93);
    addBox(g, 1.02, 0.11, 0.06, carbon, 0, -0.055, 2.085);
    addBox(g, 1.62, 0.1, 0.3, carbon, 0, -0.215, -1.95);
    for (const x of [-0.6, -0.2, 0.2, 0.6]) addBox(g, 0.035, 0.16, 0.34, carbon, x, -0.2, -1.97);

    // Side skirts and mirrors.
    for (const x of [-0.92, 0.92]) addBox(g, 0.09, 0.1, 1.75, carbon, x, -0.225, 0);
    for (const x of [-1.0, 1.0]) addBox(g, 0.2, 0.09, 0.16, carbon, x, 0.4, 0.55);

    // Lights.
    for (const x of [-0.55, 0.55]) addBox(g, 0.44, 0.075, 0.07, headlight, x, 0.07, 2.06, 0, x > 0 ? 0.12 : -0.12, 0);
    addBox(g, 1.5, 0.075, 0.06, tail, 0, 0.185, -2.075);
    for (const x of [-0.6, 0.6]) addBox(g, 0.28, 0.04, 0.07, tail, x, 0.19, -2.062);

    // Rear wing.
    addBox(g, 1.76, 0.045, 0.35, carbon, 0, 0.6, -1.94, 0.14, 0, 0);
    for (const x of [-0.58, 0.58]) addBox(g, 0.06, 0.3, 0.1, carbon, x, 0.45, -1.9);
    for (const x of [-0.88, 0.88]) addBox(g, 0.035, 0.17, 0.42, paint, x, 0.615, -1.94, 0.14, 0, 0);

    // Twin exhaust tips.
    for (const x of [-0.42, 0.42]) {
      const pipe = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.2, 12), exhaust);
      pipe.rotation.x = Math.PI / 2;
      pipe.position.set(x, -0.165, -2.08);
      pipe.castShadow = true;
      g.add(pipe);
    }

    // Fender flares over each wheel.
    const flareGeo = new THREE.TorusGeometry(0.45, 0.055, 6, 14, Math.PI);
    for (const w of WHEEL_DEFS) {
      const flare = new THREE.Mesh(flareGeo, carbon);
      flare.rotation.y = Math.PI / 2;
      flare.position.set(w.x > 0 ? 0.915 : -0.915, -0.14, w.z);
      flare.castShadow = true;
      g.add(flare);
    }

    // Headlights: two spotlights attached to the car so they follow it.
    // Each points slightly down to form a bright pool on the road.
    for (const x of [-0.55, 0.55]) {
      const light = new THREE.SpotLight(0x9df6ff, 220, 120, 0.45, 0.5, 1.0);
      light.decay = 1.1;
      light.position.set(x, 0.28, 2.0);
      const target = new THREE.Object3D();
      light.add(target);
      target.position.set(0, -0.35, 8);
      light.target = target;
      light.castShadow = false;
      g.add(light);
    }

    // Wheels.
    const tireGeo = new THREE.CylinderGeometry(WHEEL_RADIUS, WHEEL_RADIUS, 0.3, 24);
    tireGeo.rotateZ(Math.PI / 2);
    const rimGeo = new THREE.CylinderGeometry(0.235, 0.235, 0.31, 16);
    rimGeo.rotateZ(Math.PI / 2);
    const hubGeo = new THREE.CylinderGeometry(0.075, 0.075, 0.33, 12);
    hubGeo.rotateZ(Math.PI / 2);
    const spokeGeo = new THREE.BoxGeometry(0.325, 0.05, 0.23);
    const spokeDarkGeo = new THREE.BoxGeometry(0.3, 0.062, 0.25);

    for (let i = 0; i < WHEEL_DEFS.length; i++) {
      const w = WHEEL_DEFS[i];
      const pivot = new THREE.Group();
      pivot.position.set(w.x, w.y - SUSP_REST, w.z);
      const spin = new THREE.Group();
      pivot.add(spin);

      const tireMesh = new THREE.Mesh(tireGeo, tire);
      tireMesh.castShadow = true;
      spin.add(tireMesh);

      const rimMesh = new THREE.Mesh(rimGeo, rim);
      rimMesh.castShadow = true;
      spin.add(rimMesh);

      // Dark recessed disc, then silver rim lip and five spokes.
      const disc = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.318, 16).rotateZ(Math.PI / 2), spoke);
      disc.castShadow = true;
      spin.add(disc);

      for (let k = 0; k < 5; k++) {
        const a = (k / 5) * Math.PI * 2;
        const s1 = new THREE.Mesh(k % 2 === 0 ? spokeGeo : spokeDarkGeo, rim);
        s1.position.set(0, Math.cos(a) * 0.125, Math.sin(a) * 0.125);
        s1.rotation.x = a - Math.PI / 2;
        s1.castShadow = true;
        spin.add(s1);
      }
      const hub = new THREE.Mesh(hubGeo, rim);
      hub.castShadow = true;
      spin.add(hub);

      g.add(pivot);
      this.wheelPivots.push(pivot);
      this.wheelSpins.push(spin);
    }
  }
}
