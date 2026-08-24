import { useEffect, useMemo, useState } from 'react';
import { DEFAULT_SPEC, makeSpec, specFromHash, specToHash, type ModelSpec } from '@street-print/spec';
import { isPrintable } from '@street-print/core';
import { MapPicker, bboxFromCentre } from './MapPicker.tsx';
import { Preview } from './Preview.tsx';
import { useModelBuilder } from './useModelBuilder.ts';

interface Preset {
  name: string;
  centre: [number, number];
  km: number;
  zExaggeration: number;
  city: boolean;
}

/** City presets turn on every map layer; landscape presets are terrain + water. */
const PRESETS: Preset[] = [
  { name: 'Seattle waterfront', centre: [-122.3460, 47.6055], km: 2,   zExaggeration: 2, city: true },
  { name: 'Lower Manhattan',    centre: [ -74.0110, 40.7090], km: 2,   zExaggeration: 2, city: true },
  { name: 'Chicago Loop',       centre: [ -87.6250, 41.8820], km: 2,   zExaggeration: 2, city: true },
  { name: 'Paris (Louvre)',     centre: [   2.3364, 48.8600], km: 2,   zExaggeration: 2, city: true },
  { name: 'Venice',             centre: [  12.3350, 45.4370], km: 2.4, zExaggeration: 3, city: true },
  { name: 'Price, Utah',        centre: [-110.8105, 39.5995], km: 2.6, zExaggeration: 1.5, city: true },
  { name: 'Mount Rainier',      centre: [-121.7603, 46.8523], km: 14,  zExaggeration: 1, city: false },
  { name: 'Grand Canyon',       centre: [-112.1129, 36.0900], km: 15,  zExaggeration: 1, city: false },
  { name: 'Matterhorn',         centre: [   7.6586, 45.9763], km: 8,   zExaggeration: 1, city: false },
];

export function App() {
  const restored = useMemo(() => specFromHash(location.hash), []);

  const [centre, setCentre] = useState<[number, number]>(() => {
    if (!restored) return [-122.3460, 47.6055];
    return [
      (restored.bbox.east + restored.bbox.west) / 2,
      (restored.bbox.north + restored.bbox.south) / 2,
    ];
  });
  const [widthKm, setWidthKm] = useState(2);
  const [heightKm, setHeightKm] = useState(2);
  const [layers, setLayers] = useState(
    restored?.layers ?? { ...DEFAULT_SPEC.layers, buildings: true, water: true, roads: true });
  const [surface, setSurface] = useState(restored?.surface ?? DEFAULT_SPEC.surface);
  const [print, setPrint] = useState(restored?.print ?? DEFAULT_SPEC.print);
  const [resolution, setResolution] = useState(restored?.resolution ?? 384);
  const [label, setLabel] = useState(restored?.label ?? 'Seattle waterfront');
  const [wireframe, setWireframe] = useState(false);
  const [interacting, setInteracting] = useState(false);
  const [waterDepthM, setWaterDepthM] = useState<number | null>(restored?.waterDepthM ?? null);
  const [sources, setSources] = useState(restored?.sources ?? DEFAULT_SPEC.sources);

  const spec: ModelSpec = useMemo(
    () => makeSpec(bboxFromCentre(centre[0], centre[1], widthKm, heightKm), {
      print, resolution, label, layers, surface, waterDepthM, sources,
    }),
    [centre, widthKm, heightKm, print, resolution, label, layers, surface, waterDepthM, sources],
  );

  // Every model is a permalink -- the same spec will drive server-side rendering.
  useEffect(() => {
    history.replaceState(null, '', `#${specToHash(spec)}`);
  }, [spec]);

  const { busy, pending, progress, geometry, summary, error, download } =
    useModelBuilder(spec, { interacting });
  const printable = summary ? summary.reports.every((r) => isPrintable(r.report)) : false;
  const broken = summary?.reports.filter((r) => !isPrintable(r.report)) ?? [];

  const applyPreset = (p: Preset) => {
    setCentre(p.centre);
    setWidthKm(p.km);
    setHeightKm(p.km);
    setLabel(p.name);
    setLayers((l) => ({
      ...l, buildings: p.city, roads: p.city, water: true,
      railways: p.city, aeroways: p.city,
    }));
    setResolution(p.city ? 384 : 256);
    setPrint((s) => ({ ...s, zExaggeration: p.zExaggeration }));
  };

  return (
    <div className="app">
      <header className="topbar">
        <h1>street&#8203;<span>print</span></h1>
        <div className="presets">
          {PRESETS.map((p) => (
            <button key={p.name} onClick={() => applyPreset(p)}>{p.name}</button>
          ))}
        </div>
      </header>

      <main className="layout">
        <section className="pane">
          <MapPicker
            centre={centre}
            widthKm={widthKm}
            heightKm={heightKm}
            onCentreChange={setCentre}
            onInteractingChange={setInteracting}
          />
        </section>

        <section className="pane">
          <Preview geometry={geometry} wireframe={wireframe} />
          {(busy || pending) && (
            <div className="overlay">
              <div className={busy ? 'spinner' : 'spinner idle'} />
              <span>{busy ? (progress?.message ?? 'Working') : 'Waiting for you to settle'}</span>
              {busy && progress && progress.fraction >= 0 && (
                <div className="bar"><div style={{ width: `${progress.fraction * 100}%` }} /></div>
              )}
            </div>
          )}
          {error && <div className="overlay error">{error}</div>}
        </section>

        <aside className="controls">
          <Field label="Area width" value={`${widthKm.toFixed(2)} km`}>
            <input type="range" min={0.5} max={40} step={0.25} value={widthKm}
              onChange={(e) => setWidthKm(+e.target.value)} />
          </Field>
          <Field label="Area height" value={`${heightKm.toFixed(2)} km`}>
            <input type="range" min={0.5} max={40} step={0.25} value={heightKm}
              onChange={(e) => setHeightKm(+e.target.value)} />
          </Field>

          <hr />

          <Field label="Print size" value={`${print.sizeMm} mm`}>
            <input type="range" min={40} max={300} step={5} value={print.sizeMm}
              onChange={(e) => setPrint({ ...print, sizeMm: +e.target.value })} />
          </Field>
          <Field label="Vertical exaggeration" value={`${print.zExaggeration.toFixed(1)}x`}>
            <input type="range" min={0.5} max={6} step={0.1} value={print.zExaggeration}
              onChange={(e) => setPrint({ ...print, zExaggeration: +e.target.value })} />
          </Field>
          <Field label="Base thickness" value={`${print.baseThicknessMm.toFixed(1)} mm`}>
            <input type="range" min={0.5} max={15} step={0.5} value={print.baseThicknessMm}
              onChange={(e) => setPrint({ ...print, baseThicknessMm: +e.target.value })} />
          </Field>
          <Field label="Nozzle" value={`${print.nozzleMm} mm`}>
            <select value={print.nozzleMm}
              onChange={(e) => setPrint({ ...print, nozzleMm: +e.target.value })}>
              {[0.2, 0.25, 0.4, 0.6, 0.8].map((n) => <option key={n} value={n}>{n} mm</option>)}
            </select>
          </Field>
          <Field label="Mesh resolution" value={`${resolution} samples`}>
            <input type="range" min={64} max={640} step={32} value={resolution}
              onChange={(e) => setResolution(+e.target.value)} />
          </Field>

          <hr />
          <h2 className="section">Map layers</h2>

          <label className="check strong">
            <input type="checkbox" checked={layers.water}
              onChange={(e) => setLayers({ ...layers, water: e.target.checked })} />
            Water
          </label>
          {layers.water && (
            <>
              <Field label="Water depth" value={`${surface.waterDropMm.toFixed(2)} mm`}>
                <input type="range" min={0.2} max={3} step={0.05} value={surface.waterDropMm}
                  onChange={(e) => setSurface({ ...surface, waterDropMm: +e.target.value })} />
              </Field>
              <Field label="Ripples" value={surface.waveAmplitudeMm === 0 ? 'off' : `${surface.waveAmplitudeMm.toFixed(2)} mm`}>
                <input type="range" min={0} max={0.6} step={0.02} value={surface.waveAmplitudeMm}
                  onChange={(e) => setSurface({ ...surface, waveAmplitudeMm: +e.target.value })} />
              </Field>
              <Field label="Ripple spacing" value={`${surface.waveSpacingMm.toFixed(1)} mm`}>
                <input type="range" min={1.5} max={10} step={0.5} value={surface.waveSpacingMm}
                  onChange={(e) => setSurface({ ...surface, waveSpacingMm: +e.target.value })} />
              </Field>
            </>
          )}

          <label className="check strong">
            <input type="checkbox" checked={layers.roads}
              onChange={(e) => setLayers({ ...layers, roads: e.target.checked })} />
            Roads
          </label>
          {layers.roads && (
            <>
              <Field label="Road detail" value={ROAD_DETAIL[surface.maxRoadRank] ?? ''}>
                <input type="range" min={0} max={6} step={1} value={surface.maxRoadRank}
                  onChange={(e) => setSurface({ ...surface, maxRoadRank: +e.target.value })} />
              </Field>
              <Field label="Groove depth" value={`${surface.roadDepthMm.toFixed(2)} mm`}>
                <input type="range" min={0.1} max={2} step={0.05} value={surface.roadDepthMm}
                  onChange={(e) => setSurface({ ...surface, roadDepthMm: +e.target.value })} />
              </Field>
              <Field label="Minimum road width" value={`${surface.minRoadWidthMm.toFixed(1)} mm`}>
                <input type="range" min={0.4} max={3} step={0.1} value={surface.minRoadWidthMm}
                  onChange={(e) => setSurface({ ...surface, minRoadWidthMm: +e.target.value })} />
              </Field>
            </>
          )}

          <label className="check strong">
            <input type="checkbox" checked={layers.railways}
              onChange={(e) => setLayers({ ...layers, railways: e.target.checked })} />
            Railways
          </label>
          {layers.railways && (
            <Field label="Rail groove depth" value={`${surface.railDepthMm.toFixed(2)} mm`}>
              <input type="range" min={0.1} max={2} step={0.05} value={surface.railDepthMm}
                onChange={(e) => setSurface({ ...surface, railDepthMm: +e.target.value })} />
            </Field>
          )}

          <label className="check strong">
            <input type="checkbox" checked={layers.aeroways}
              onChange={(e) => setLayers({ ...layers, aeroways: e.target.checked })} />
            Airports
          </label>
          {layers.aeroways && (
            <Field label="Paved depth" value={`${surface.pavedDepthMm.toFixed(2)} mm`}>
              <input type="range" min={0.05} max={1.5} step={0.05} value={surface.pavedDepthMm}
                onChange={(e) => setSurface({ ...surface, pavedDepthMm: +e.target.value })} />
            </Field>
          )}

          <label className="check strong">
            <input type="checkbox" checked={layers.buildings}
              onChange={(e) => setLayers({ ...layers, buildings: e.target.checked })} />
            Buildings
          </label>
          {layers.buildings && (
            <>
              <Field label="Footprint source" value="">
                <select value={sources.buildings}
                  onChange={(e) => setSources({ ...sources, buildings: e.target.value as typeof sources.buildings })}>
                  <option value="overpass">OpenStreetMap only</option>
                  <option value="overture">Overture (adds ML footprints)</option>
                </select>
              </Field>
              <Field label="Roofs" value="">
                <select value={print.roofs}
                  onChange={(e) => setPrint({ ...print, roofs: e.target.value as typeof print.roofs })}>
                  <option value="auto">Pitched where it fits</option>
                  <option value="tagged">Only where mapped</option>
                  <option value="flat">All flat</option>
                </select>
              </Field>
              {print.roofs !== 'flat' && (
                <Field label="Roof pitch" value={`${Math.round((print.roofPitchRad * 180) / Math.PI)}°`}>
                  <input type="range" min={10} max={55} step={1}
                    value={Math.round((print.roofPitchRad * 180) / Math.PI)}
                    onChange={(e) => setPrint({ ...print, roofPitchRad: (+e.target.value * Math.PI) / 180 })} />
                </Field>
              )}
              <Field label="Building height" value={`${print.buildingHeightScale.toFixed(2)}x`}>
                <input type="range" min={0.25} max={3} step={0.05} value={print.buildingHeightScale}
                  onChange={(e) => setPrint({ ...print, buildingHeightScale: +e.target.value })} />
              </Field>
              <Field label="Too-narrow footprints" value="">
                <select value={print.thinBuildings}
                  onChange={(e) => setPrint({ ...print, thinBuildings: e.target.value as typeof print.thinBuildings })}>
                  <option value="widen">Thicken to printable width</option>
                  <option value="drop">Leave them out</option>
                  <option value="keep">Keep as-is (may not print)</option>
                </select>
              </Field>
            </>
          )}

          {!layers.water && (
            <label className="check">
              <input type="checkbox" checked={waterDepthM !== null}
                onChange={(e) => setWaterDepthM(e.target.checked ? 8 : null)} />
              Limit water depth to 8 m
            </label>
          )}

          <hr />

          <hr />
          <h2 className="section">Output</h2>

          <label className="check strong">
            <input type="checkbox" checked={print.multiMaterial}
              onChange={(e) => setPrint({ ...print, multiMaterial: e.target.checked })} />
            Multi-material parts
          </label>
          <p className="hint">
            Adds a separate coloured solid filling each recess, so water, roads and rail
            can take their own filament. The impressions stay either way.
          </p>

          <label className="check">
            <input type="checkbox" checked={wireframe} onChange={(e) => setWireframe(e.target.checked)} />
            Show wireframe
          </label>

          <hr />

          {summary && (
            <>
              <dl className="stats">
                <Stat k="Scale" v={`1:${Math.round(summary.analysis.scale).toLocaleString()}`} />
                <Stat k="Model" v={`${summary.frame.widthMm.toFixed(0)} x ${summary.frame.heightMm.toFixed(0)} x ${(summary.frame.baseThicknessMm + summary.analysis.reliefMm).toFixed(1)} mm`} />
                <Stat k="Elevation" v={`${summary.frame.minElevM.toFixed(0)} to ${summary.frame.maxElevM.toFixed(0)} m`} />
                <Stat k="Sampling" v={`${summary.gridResolutionM.toFixed(1)} m per sample`} />
                <Stat k="Min feature" v={`${summary.analysis.minFeatureM.toFixed(1)} m`} />
                <Stat k="Triangles" v={summary.reports.reduce((n, r) => n + r.report.triangles, 0).toLocaleString()} />
                <Stat k="Material" v={`~${summary.analysis.massTypicalG.toFixed(0)} g PLA`} />
                <Stat k="Build time" v={`${summary.elapsedMs} ms${summary.cached ? ' (cached)' : ''}`} />
              </dl>

              {summary.reports.length > 1 && (
                <dl className="stats">
                  {summary.reports.map((r) => (
                    <Stat key={r.name} k={r.name} v={`${r.report.triangles.toLocaleString()} tris`} />
                  ))}
                </dl>
              )}

              <div className={`verdict ${printable ? 'ok' : 'bad'}`}>
                {printable
                  ? `${summary.reports.length === 1 ? 'Mesh is' : 'All parts are'} watertight, manifold and correctly oriented`
                  : broken.map((r) =>
                      `${r.name}: ${r.report.boundaryEdges} boundary, ${r.report.nonManifoldEdges} non-manifold edges`,
                    ).join(' | ')}
              </div>

              {summary.surface && (layers.water || layers.roads) && (
                <dl className="stats">
                  <Stat k="Surface grid" v={`${summary.surface.cellMm.toFixed(2)} mm / cell`} />
                  {layers.water && (
                    <Stat k="Water" v={`${((summary.surface.waterCells / summary.surface.totalCells) * 100).toFixed(1)}%`} />
                  )}
                  {layers.roads && (
                    <Stat k="Roads" v={`${summary.surface.roadSegments.toLocaleString()} segments`} />
                  )}
                  {layers.railways && (
                    <Stat k="Rail" v={`${summary.surface.railSegments.toLocaleString()} segments`} />
                  )}
                  {layers.aeroways && summary.surface.pavedCells > 0 && (
                    <Stat k="Paved" v={`${((summary.surface.pavedCells / summary.surface.totalCells) * 100).toFixed(1)}%`} />
                  )}
                </dl>
              )}

              {summary.buildings && (
                <dl className="stats">
                  <Stat k="Buildings" v={`${summary.buildings.placed.toLocaleString()} of ${summary.buildings.input.toLocaleString()}`} />
                  <Stat k="Tallest" v={`${summary.buildings.tallestM.toFixed(0)} m`} />
                  <Stat k="Narrowest" v={`${summary.buildings.narrowestM.toFixed(1)} m`} />
                  <Stat k="Heights known" v={
                    `${Math.round(((summary.buildings.byHeightSource.tag + summary.buildings.byHeightSource.levels) /
                      Math.max(1, summary.buildings.placed)) * 100)}%`} />
                  <Stat k="Pitched roofs" v={
                    `${(summary.buildings.roofs.gabled + summary.buildings.roofs.hipped +
                       summary.buildings.roofs.pyramidal + summary.buildings.roofs.skillion).toLocaleString()}`} />
                </dl>
              )}

              {summary.repairedSamples > 0 && (
                <div className="note">
                  Repaired {summary.repairedSamples} bad elevation samples
                  ({((summary.repairedSamples / (summary.gridWidth * summary.gridHeight)) * 100).toFixed(2)}%)
                </div>
              )}

              {summary.analysis.warnings.map((w) => (
                <div key={w.code} className={`warn ${w.level}`}>{w.message}</div>
              ))}

              <div className="actions">
                <button onClick={() => download('3mf')} disabled={busy}>Download 3MF</button>
                <button onClick={() => download('stl')} disabled={busy} className="secondary">STL</button>
              </div>

              <p className="attribution">{summary.attribution.join(' | ')}</p>
            </>
          )}
        </aside>
      </main>
    </div>
  );
}

const ROAD_DETAIL: Record<number, string> = {
  0: 'motorways', 1: '+ trunk', 2: '+ primary', 3: '+ secondary',
  4: '+ tertiary', 5: '+ residential', 6: 'everything',
};

function Field({ label, value, children }: { label: string; value: string; children: React.ReactNode }) {
  return (
    <div className="field">
      <div className="field-head"><span>{label}</span><b>{value}</b></div>
      {children}
    </div>
  );
}

function Stat({ k, v }: { k: string; v: string }) {
  return <><dt>{k}</dt><dd>{v}</dd></>;
}
