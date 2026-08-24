import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { Geometry } from './useModelBuilder.ts';

/**
 * Preview palette. None of this reaches the print -- it exists so the model
 * reads as a map on screen rather than as an undifferentiated green slab.
 */
const RAMP: Array<[number, string]> = [
  [0.00, '#3f6b43'], [0.18, '#54804a'], [0.38, '#8a9a54'],
  [0.58, '#b39566'], [0.78, '#8d7361'], [0.92, '#9a9a9a'], [1.00, '#ffffff'],
];

/** Matches the LAND / WATER / ROAD / SIDE / RAIL / PAVED constants from core. */
const CLASS_LAND = 0, CLASS_WATER = 1, CLASS_ROAD = 2;
const CLASS_RAIL = 4, CLASS_PAVED = 5, CLASS_GREEN = 6;

const WATER_SHALLOW = new THREE.Color('#3b7ea8');
const WATER_DEEP = new THREE.Color('#1d4f72');
const ROAD_COLOUR = new THREE.Color('#4a4a4f');
const RAIL_COLOUR = new THREE.Color('#8a5a3c');
const PAVED_COLOUR = new THREE.Color('#9a9a94');
const GREEN_COLOUR = new THREE.Color('#3f7038');
const SIDE_COLOUR = new THREE.Color('#6b6257');

/** Inlay parts reuse the class colours so multi-material output reads at a glance. */
const PART_COLOURS: Record<string, number> = {
  buildings: 0xd8d3c8, water: 0x3b7ea8, roads: 0x4a4a4f,
  rail: 0x8a5a3c, paved: 0x9a9a94, green: 0x3f7038, label: 0x2b2b2b,
};

const STOPS = RAMP.map(([t, hex]) => ({ t, c: new THREE.Color(hex) }));

/**
 * Lowest land vertex, which is where the hypsometric ramp should start.
 *
 * Without this a coastal model spends most of its colour range on water and the
 * terrain comes out uniformly pale.
 */
function landBase(part: { positions: Float32Array; classes?: Uint8Array }, fallback: number): number {
  if (!part.classes) return fallback;
  let lowest = Infinity;
  for (let i = 0, v = 0; i < part.positions.length; i += 3, v++) {
    if (part.classes[v] === CLASS_LAND && part.positions[i + 2] < lowest) {
      lowest = part.positions[i + 2];
    }
  }
  return Number.isFinite(lowest) ? lowest : fallback;
}

function rampColour(t: number, out: THREE.Color): THREE.Color {
  const u = Math.max(0, Math.min(1, t));
  for (let i = 1; i < STOPS.length; i++) {
    if (u <= STOPS[i].t) {
      const span = STOPS[i].t - STOPS[i - 1].t || 1;
      return out.copy(STOPS[i - 1].c).lerp(STOPS[i].c, (u - STOPS[i - 1].t) / span);
    }
  }
  return out.copy(STOPS[STOPS.length - 1].c);
}

interface Props {
  geometry: Geometry | null;
  wireframe: boolean;
}

/** Buildings read better as one flat mass than tinted by the terrain ramp. */
const BUILDING_COLOUR = 0xd8d3c8;

export function Preview({ geometry, wireframe }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef<{
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    controls: OrbitControls;
    meshes: THREE.Mesh[];
  } | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.setSize(host.clientWidth, host.clientHeight);
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#14161a');

    const camera = new THREE.PerspectiveCamera(45, host.clientWidth / host.clientHeight, 0.1, 5000);
    camera.up.set(0, 0, 1);          // Z-up, matching model space.
    camera.position.set(160, -190, 130);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;

    scene.add(new THREE.AmbientLight(0xffffff, 1.1));
    const key = new THREE.DirectionalLight(0xffffff, 2.0);
    key.position.set(-1, -0.7, 1.4);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0x99bbff, 0.5);
    fill.position.set(1, 0.6, 0.3);
    scene.add(fill);

    let frame = 0;
    const tick = () => {
      frame = requestAnimationFrame(tick);
      controls.update();
      renderer.render(scene, camera);
    };
    tick();

    const observer = new ResizeObserver(() => {
      if (!host.clientWidth || !host.clientHeight) return;
      camera.aspect = host.clientWidth / host.clientHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(host.clientWidth, host.clientHeight);
    });
    observer.observe(host);

    stateRef.current = { renderer, scene, camera, controls, meshes: [] };

    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      controls.dispose();
      renderer.dispose();
      host.removeChild(renderer.domElement);
      stateRef.current = null;
    };
  }, []);

  useEffect(() => {
    const s = stateRef.current;
    if (!s || !geometry) return;

    for (const mesh of s.meshes) {
      s.scene.remove(mesh);
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
    s.meshes = [];

    // One shared vertical range across every part, so buildings and terrain are
    // shaded against the same scale rather than each normalising to itself.
    const overall = new THREE.Box3();
    const built = geometry.map((part) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(part.positions, 3));
      geo.setIndex(new THREE.BufferAttribute(part.indices, 1));
      geo.computeVertexNormals();
      geo.computeBoundingBox();
      overall.union(geo.boundingBox!);
      return { part, geo };
    });
    if (built.length === 0) return;

    for (const { part, geo } of built) {
      let material: THREE.MeshStandardMaterial;
      if (part.name === 'terrain') {
        const colours = new Float32Array(part.positions.length);
        const scratch = new THREE.Color();
        const span = overall.max.z - overall.min.z || 1;

        // Land keeps the hypsometric ramp against the model's own range; water
        // and roads are shaded against the *land* floor, so a deep bay does not
        // drag every hillside to the top of the ramp.
        const landFloor = landBase(part, overall.min.z);
        const landSpan = Math.max(1e-6, overall.max.z - landFloor);

        for (let i = 0, v = 0; i < part.positions.length; i += 3, v++) {
          const z = part.positions[i + 2];
          const cls = part.classes?.[v] ?? CLASS_LAND;

          if (cls === CLASS_WATER) {
            // Darker the further the surface sits below the shoreline.
            const depth = Math.min(1, Math.max(0, (landFloor - z) / Math.max(0.4, landSpan * 0.06)));
            scratch.copy(WATER_SHALLOW).lerp(WATER_DEEP, depth);
          } else if (cls === CLASS_ROAD) {
            scratch.copy(ROAD_COLOUR);
          } else if (cls === CLASS_RAIL) {
            scratch.copy(RAIL_COLOUR);
          } else if (cls === CLASS_PAVED) {
            scratch.copy(PAVED_COLOUR);
          } else if (cls === CLASS_GREEN) {
            scratch.copy(GREEN_COLOUR);
          } else if (cls === CLASS_LAND) {
            rampColour((z - landFloor) / landSpan, scratch);
          } else {
            scratch.copy(SIDE_COLOUR);
          }
          colours[i] = scratch.r; colours[i + 1] = scratch.g; colours[i + 2] = scratch.b;
        }
        geo.setAttribute('color', new THREE.BufferAttribute(colours, 3));
        material = new THREE.MeshStandardMaterial({
          vertexColors: true, roughness: 0.92, metalness: 0.02, wireframe,
        });
      } else {
        material = new THREE.MeshStandardMaterial({
          color: PART_COLOURS[part.name] ?? BUILDING_COLOUR,
          roughness: 0.75, metalness: 0.03, wireframe,
        });
      }
      const mesh = new THREE.Mesh(geo, material);
      s.scene.add(mesh);
      s.meshes.push(mesh);
    }

    // Frame the model without fighting the user's current orbit angle.
    const size = new THREE.Vector3();
    overall.getSize(size);
    const radius = size.length() / 2;
    const distance = (radius / Math.sin((s.camera.fov * Math.PI) / 360)) * 1.15;
    const direction = s.camera.position.clone().sub(s.controls.target).normalize();
    s.controls.target.set(0, 0, size.z / 2);
    s.camera.position.copy(s.controls.target).addScaledVector(direction, distance);
    s.camera.far = distance * 8;
    s.camera.updateProjectionMatrix();
    s.controls.update();
  }, [geometry]);

  useEffect(() => {
    for (const mesh of stateRef.current?.meshes ?? []) {
      (mesh.material as THREE.MeshStandardMaterial).wireframe = wireframe;
    }
  }, [wireframe]);

  return <div ref={hostRef} className="preview" />;
}
