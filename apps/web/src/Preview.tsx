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

export function Preview({ geometry, wireframe }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef<{
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    controls: OrbitControls;
    mesh: THREE.Mesh | null;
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

    stateRef.current = { renderer, scene, camera, controls, mesh: null };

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

    if (s.mesh) {
      s.scene.remove(s.mesh);
      s.mesh.geometry.dispose();
      (s.mesh.material as THREE.Material).dispose();
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(geometry.positions, 3));
    geo.setIndex(new THREE.BufferAttribute(geometry.indices, 1));
    geo.computeVertexNormals();
    geo.computeBoundingBox();

    const bb = geo.boundingBox!;
    const colours = new Float32Array(geometry.positions.length);
    const scratch = new THREE.Color();
    const span = bb.max.z - bb.min.z || 1;
    for (let i = 0; i < geometry.positions.length; i += 3) {
      rampColour((geometry.positions[i + 2] - bb.min.z) / span, scratch);
      colours[i] = scratch.r; colours[i + 1] = scratch.g; colours[i + 2] = scratch.b;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(colours, 3));

    const mesh = new THREE.Mesh(
      geo,
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.02, wireframe }),
    );
    s.scene.add(mesh);
    s.mesh = mesh;

    // Frame the model without fighting the user's current orbit angle.
    const size = new THREE.Vector3();
    bb.getSize(size);
    const radius = size.length() / 2;
    const distance = radius / Math.sin((s.camera.fov * Math.PI) / 360) * 1.15;
    const direction = s.camera.position.clone().sub(s.controls.target).normalize();
    s.controls.target.set(0, 0, size.z / 2);
    s.camera.position.copy(s.controls.target).addScaledVector(direction, distance);
    s.camera.far = distance * 8;
    s.camera.updateProjectionMatrix();
    s.controls.update();
  }, [geometry]);

  useEffect(() => {
    const mesh = stateRef.current?.mesh;
    if (mesh) (mesh.material as THREE.MeshStandardMaterial).wireframe = wireframe;
  }, [wireframe]);

  return <div ref={hostRef} className="preview" />;
}
