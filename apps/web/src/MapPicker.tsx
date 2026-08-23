import { useEffect, useRef, useState } from 'react';
import maplibregl from 'maplibre-gl';
import type { BBox } from '@street-print/spec';
import { metersPerDegreeLat, metersPerDegreeLon } from '@street-print/core';

/**
 * NOTE: openstreetmap.org tiles are fine for development but their usage policy
 * rules them out for a production product. Swap in a keyed provider (MapTiler,
 * Stadia, Protomaps) before this ships -- it is a one-line style change.
 *
 * Built fresh per map instance on purpose: MapLibre consumes the style object it
 * is given, so handing the same one to a second Map -- which React StrictMode
 * guarantees in development -- leaves that map with no layers and no tiles.
 */
const makeStyle = (): maplibregl.StyleSpecification => ({
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      maxzoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    },
  },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
});

/** Ground-size box centred on a point, converted to a geographic bbox. */
export function bboxFromCentre(lon: number, lat: number, widthKm: number, heightKm: number): BBox {
  const halfLon = (widthKm * 1000) / 2 / metersPerDegreeLon(lat);
  const halfLat = (heightKm * 1000) / 2 / metersPerDegreeLat(lat);
  return { west: lon - halfLon, south: lat - halfLat, east: lon + halfLon, north: lat + halfLat };
}

/**
 * Dims everything outside the selection using four bounded panels.
 *
 * The obvious implementation -- one element with `box-shadow: 0 0 0 9999px` --
 * renders the WebGL map canvas entirely black in Chromium, so keep the panels.
 */
function Dimming({ box }: { box: Box }) {
  const px = (n: number) => Math.max(0, n);
  const right = px(box.left) + px(box.width);
  const bottom = px(box.top) + px(box.height);
  return (
    <>
      <div className="dim" style={{ left: 0, top: 0, right: 0, height: px(box.top) }} />
      <div className="dim" style={{ left: 0, top: bottom, right: 0, bottom: 0 }} />
      <div className="dim" style={{ left: 0, top: px(box.top), width: px(box.left), height: px(box.height) }} />
      <div className="dim" style={{ left: right, top: px(box.top), right: 0, height: px(box.height) }} />
    </>
  );
}

interface Props {
  centre: [number, number];
  widthKm: number;
  heightKm: number;
  onCentreChange: (centre: [number, number]) => void;
  /** Fires true while the map is being panned or zoomed, false once it settles. */
  onInteractingChange?: (interacting: boolean) => void;
}

interface Box { left: number; top: number; width: number; height: number }

export function MapPicker({ centre, widthKm, heightKm, onCentreChange, onInteractingChange }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [box, setBox] = useState<Box | null>(null);

  // Latest values for handlers that are registered once.
  const sizeRef = useRef({ widthKm, heightKm });
  sizeRef.current = { widthKm, heightKm };
  const emitRef = useRef(onCentreChange);
  emitRef.current = onCentreChange;
  const interactRef = useRef(onInteractingChange);
  interactRef.current = onInteractingChange;
  /** Centre we last reported upward, so we can tell our own moves from prop changes. */
  const selfMoveRef = useRef<[number, number]>(centre);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let map: maplibregl.Map | null = null;
    let disposed = false;

    const sync = () => {
      if (!map) return;
      const c = map.getCenter();
      const { widthKm: w, heightKm: h } = sizeRef.current;
      const bbox = bboxFromCentre(c.lng, c.lat, w, h);
      const nw = map.project([bbox.west, bbox.north]);
      const se = map.project([bbox.east, bbox.south]);
      setBox({ left: nw.x, top: nw.y, width: se.x - nw.x, height: se.y - nw.y });
    };

    /**
     * Constructed only once the container actually has a size.
     *
     * The pane is a CSS grid cell, so on the first effect pass it measures 0 x 0.
     * A MapLibre map built at that size renders one degenerate frame and then
     * never repaints when its tiles arrive -- the map stays black even though the
     * tiles downloaded fine. Waiting for real dimensions avoids that entirely.
     */
    const create = () => {
      if (map || disposed) return;
      map = new maplibregl.Map({
        container,
        style: makeStyle(),
        center: centre,
        zoom: 12,
        attributionControl: { compact: true },
        // The selection box is locked to the map centre, so cursor-anchored
        // zoom slides the box out from under the pointer. Anchor to centre and
        // the box stays put while the world scales around it.
        scrollZoom: { around: 'center' },
        touchZoomRotate: { around: 'center' },
      });
      // doubleClickZoom has no around-centre option, so drive it by hand.
      map.doubleClickZoom.disable();
      map.on('dblclick', (e) => {
        e.preventDefault();
        map?.zoomTo(map.getZoom() + (e.originalEvent.shiftKey ? -1 : 1));
      });
      map.addControl(new maplibregl.NavigationControl(), 'top-right');
      mapRef.current = map;
      if (import.meta.env.DEV) (window as unknown as Record<string, unknown>).__map = map;

      map.on('movestart', () => interactRef.current?.(true));
      map.on('move', sync);
      map.on('moveend', () => {
        if (!map) return;
        const c = map.getCenter();
        selfMoveRef.current = [c.lng, c.lat];
        emitRef.current([c.lng, c.lat]);
        interactRef.current?.(false);
      });
      map.on('load', sync);
    };

    const observer = new ResizeObserver(() => {
      if (!container.clientWidth || !container.clientHeight) return;
      if (!map) create();
      else { map.resize(); sync(); }
    });
    observer.observe(container);
    if (container.clientWidth && container.clientHeight) create();

    return () => {
      disposed = true;
      observer.disconnect();
      map?.remove();
      mapRef.current = null;
    };
    // Mounts once; centre and size changes are pushed by the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Follow externally-driven centre changes (presets), ignoring our own moves.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const [lon, lat] = selfMoveRef.current;
    if (Math.abs(lon - centre[0]) < 1e-9 && Math.abs(lat - centre[1]) < 1e-9) return;
    selfMoveRef.current = centre;
    map.jumpTo({ center: centre });
  }, [centre]);

  // Keep the selection comfortably in view whenever its ground size changes.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const c = map.getCenter();
    const bbox = bboxFromCentre(c.lng, c.lat, widthKm, heightKm);
    map.fitBounds(
      [[bbox.west, bbox.south], [bbox.east, bbox.north]],
      { padding: 48, animate: false },
    );
  }, [widthKm, heightKm]);

  return (
    <div className="map-wrap">
      <div ref={containerRef} className="map" />
      {box && <Dimming box={box} />}
      {box && (
        <div
          className="selection"
          style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
        >
          <span className="selection-label">{widthKm.toFixed(2)} &times; {heightKm.toFixed(2)} km</span>
        </div>
      )}
      <div className="map-hint">Pan and zoom to frame your area &mdash; the box is what gets printed</div>
    </div>
  );
}
