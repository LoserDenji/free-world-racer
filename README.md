# Free World Racer

A 3D browser racing game: one road, one car, one follow camera. Built with Three.js for graphics and Rapier for physics.

## Run

```bash
npm install
npm run dev        # dev server at http://localhost:3000
npm run build      # typecheck + production build in dist/
npm run preview    # serve the production build
```

## Deploy

Pushes to `main` build the game and deploy it to GitHub Pages with `.github/workflows/deploy.yml`. The site address is:

https://loserdenji.github.io/free-world-racer/

If the first run stops at the Pages setup step, open **Settings → Pages** in the repository and set **Source** to **GitHub Actions**, then run the workflow again.

## How to play

Complete 3 laps of the 1.19 km Coastline Circuit. Each lap has 3 sectors; pass all 3 checkpoints before the start/finish line counts. The results card shows total time, best lap, top speed and every lap time.

| Action | Keyboard |
| --- | --- |
| Accelerate | `W` or `↑` |
| Brake / reverse | `S` or `↓` |
| Steer | `A` `D` or `←` `→` |
| Handbrake drift | `Space` |
| Reset to track | `R` |
| Pause / resume | `P` or `Esc` |
| Start / race again | `Enter` |

On touch screens (phones and tablets) the keyboard hints are replaced by on-screen controls: steer arrows, Gas, Brake and Drift, plus reset and pause buttons at the top right.

## What is in the game

- **One road** — a single closed 1.19 km circuit built from a smooth curve. It has a checkered start/finish line, a start gate with countdown lights, chevron boards on the sharpest corners, curbs, lane markings and continuous barriers.
- **One car** — a dynamic Rapier rigid body driven by Rapier's ray-cast vehicle controller, with four spring/damper wheels, rear-wheel drive, speed-sensitive steering, brakes, a handbrake and aero downforce. The model, wheels, lights and wing are built in code with Three.js.
- **One follow camera** — a damped chase camera that follows the car's heading, pulls back and widens its view as speed rises. It switches to a slow orbit on the menu and results screen.
- **One race** — 3 laps with sector checkpoints, lap and best-lap timing, top-speed tracking, a wrong-way warning, pause, reset to track and automatic recovery if the car flips.
- **Scenery** — a low-poly valley with a central mountain, snow-capped peaks, clouds, instanced pines, round trees and rocks. A directional sun casts shadows around the car. All art is generated in code; there are no external models or textures.

## Project layout

| File | Role |
| --- | --- |
| `src/main.ts` | Renderer, game loop, race state, HUD, input, menu and modal flow, camera |
| `src/car.ts` | Car physics through Rapier's vehicle controller and the car model |
| `src/track.ts` | Road curve, samples, nearest-point search, corners and road geometry |
| `src/world.ts` | Sky, lighting, terrain, mountains, clouds, trees, rocks, barriers, gate and signs |
| `src/style.css` | HUD, menu, modals, responsive layout and touch controls |
| `index.html` | Screen structure and interface markup |

In development builds only, `window.__fwr` exposes small inspection helpers used by local checks. It is removed from production builds.
