/**
 * polygon-clipping ships `.d.ts` declaring named exports, but its ESM bundle
 * only exports a default object. A default import is what actually works in
 * both Node and the browser, so declare that shape here. Ambient module
 * declarations merge, so this adds to the package's own types rather than
 * replacing them.
 */
declare module 'polygon-clipping' {
  const polygonClipping: {
    intersection(geom: Geom, ...geoms: Geom[]): MultiPolygon;
    union(geom: Geom, ...geoms: Geom[]): MultiPolygon;
    difference(geom: Geom, ...geoms: Geom[]): MultiPolygon;
    xor(geom: Geom, ...geoms: Geom[]): MultiPolygon;
  };
  export default polygonClipping;
}
