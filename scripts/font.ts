/** Renders the stroke font to ASCII so the glyph data can be eyeballed. */
import { layoutText } from '@street-print/core';

function render(text: string, cols: number, rows: number): string[] {
  const { strokes, widthEm } = layoutText(text);
  const grid = Array.from({ length: rows }, () => new Array(cols).fill(' '));
  const scaleX = (cols - 1) / Math.max(0.001, widthEm);
  const scaleY = rows - 1;

  const plot = (x: number, y: number) => {
    const cx = Math.round(x * scaleX);
    const cy = Math.round((1 - y) * scaleY);
    if (cx >= 0 && cx < cols && cy >= 0 && cy < rows) grid[cy][cx] = '#';
  };

  for (const { points } of strokes) {
    for (let i = 0; i + 1 < points.length; i++) {
      const [x0, y0] = points[i];
      const [x1, y1] = points[i + 1];
      const steps = Math.max(2, Math.ceil(Math.hypot((x1 - x0) * scaleX, (y1 - y0) * scaleY) * 2));
      for (let s = 0; s <= steps; s++) plot(x0 + ((x1 - x0) * s) / steps, y0 + ((y1 - y0) * s) / steps);
    }
  }
  return grid.map((r) => r.join(''));
}

for (const line of ['ABCDEFGHIJKLM', 'NOPQRSTUVWXYZ', '0123456789', "PRICE, UTAH", "39.599°N 110.811°W"]) {
  console.log(`\n--- ${line}`);
  for (const row of render(line, Math.min(150, line.length * 11), 14)) console.log(row);
}
