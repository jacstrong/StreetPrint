import { useEffect, useMemo, useState } from 'react';
import { DEFAULT_SPEC, makeSpec, specFromHash, specToHash, type ModelSpec } from '@street-print/spec';
import { isPrintable } from '@street-print/core';
import { MapPicker, bboxFromCentre } from './MapPicker.tsx';
import { Preview } from './Preview.tsx';
import { useModelBuilder } from './useModelBuilder.ts';

const PRESETS: Array<{ name: string; centre: [number, number]; km: number; zExaggeration: number }> = [
  { name: 'Mount Rainier',    centre: [-121.7603, 46.8523], km: 14, zExaggeration: 1 },
  { name: 'Grand Canyon',     centre: [-112.1129, 36.0900], km: 15, zExaggeration: 1 },
  { name: 'Downtown Seattle', centre: [-122.3350, 47.6060], km: 2,  zExaggeration: 2.5 },
  { name: 'Manhattan',        centre: [ -73.9712, 40.7580], km: 6,  zExaggeration: 3 },
  { name: 'Rio de Janeiro',   centre: [ -43.2100, -22.9500], km: 12, zExaggeration: 1.2 },
  { name: 'Matterhorn',       centre: [   7.6586, 45.9763], km: 8,  zExaggeration: 1 },
];

export function App() {
  const restored = useMemo(() => specFromHash(location.hash), []);

  const [centre, setCentre] = useState<[number, number]>(() => {
    if (!restored) return [-121.7603, 46.8523];
    return [
      (restored.bbox.east + restored.bbox.west) / 2,
      (restored.bbox.north + restored.bbox.south) / 2,
    ];
  });
  const [widthKm, setWidthKm] = useState(14);
  const [heightKm, setHeightKm] = useState(14);
  const [print, setPrint] = useState(restored?.print ?? DEFAULT_SPEC.print);
  const [resolution, setResolution] = useState(restored?.resolution ?? 192);
  const [label, setLabel] = useState(restored?.label ?? 'Mount Rainier');
  const [wireframe, setWireframe] = useState(false);

  const spec: ModelSpec = useMemo(
    () => makeSpec(bboxFromCentre(centre[0], centre[1], widthKm, heightKm), { print, resolution, label }),
    [centre, widthKm, heightKm, print, resolution, label],
  );

  // Every model is a permalink -- the same spec will drive server-side rendering.
  useEffect(() => {
    history.replaceState(null, '', `#${specToHash(spec)}`);
  }, [spec]);

  const { busy, progress, geometry, summary, error, download } = useModelBuilder(spec);
  const printable = summary ? isPrintable(summary.report) : false;

  const applyPreset = (p: typeof PRESETS[number]) => {
    setCentre(p.centre);
    setWidthKm(p.km);
    setHeightKm(p.km);
    setLabel(p.name);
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
          <MapPicker centre={centre} widthKm={widthKm} heightKm={heightKm} onCentreChange={setCentre} />
        </section>

        <section className="pane">
          <Preview geometry={geometry} wireframe={wireframe} />
          {busy && (
            <div className="overlay">
              <div className="spinner" />
              <span>{progress?.message ?? 'Working'}</span>
              {progress && progress.fraction >= 0 && (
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
                <Stat k="Triangles" v={summary.report.triangles.toLocaleString()} />
                <Stat k="Material" v={`~${summary.analysis.massTypicalG.toFixed(0)} g PLA`} />
                <Stat k="Build time" v={`${summary.elapsedMs} ms`} />
              </dl>

              <div className={`verdict ${printable ? 'ok' : 'bad'}`}>
                {printable
                  ? 'Mesh is watertight, manifold and correctly oriented'
                  : `Mesh problem: ${summary.report.boundaryEdges} boundary, ${summary.report.nonManifoldEdges} non-manifold edges`}
              </div>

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
