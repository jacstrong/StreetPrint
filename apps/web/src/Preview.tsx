import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { Geometry } from './useModelBuilder.ts';

/** Hypsometric ramp, low to high. Preview only -- it never reaches the print. */
const RAMP: Array<[number, string]> = [
  [0.00, '#2f5d3a'], [0.18, '#4e7c42'], [0.38, '#8a9a54'],
  [0.58, '#b39566'], [0.78, '#8d7361'], [0.92, '#9a9a9a'], [1.00, '#ffffff'],
];

const STOPS = RAMP.map(([t, hex]) => ({ t, c: new THREE.Color(hex) }));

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
        for (let i = 0; i < part.positions.length; i += 3) {
          rampColour((part.positions[i + 2] - overall.min.z) / span, scratch);
          colours[i] = scratch.r; colours[i + 1] = scratch.g; colours[i + 2] = scratch.b;
        }
        geo.setAttribute('color', new THREE.BufferAttribute(colours, 3));
        material = new THREE.MeshStandardMaterial({
          vertexColors: true, roughness: 0.92, metalness: 0.02, wireframe,
        });
      } else {
        material = new THREE.MeshStandardMaterial({
          color: BUILDING_COLOUR, roughness: 0.75, metalness: 0.03, wireframe,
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
