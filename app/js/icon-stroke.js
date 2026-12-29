// DPR-snapped house icon strokes: chooses an integer device-pixel stroke width
// per icon-ladder size (nearest to the house 2-unit optical weight, min 1 device
// px) and exposes the matching viewBox-24 user-unit stroke-width as CSS vars.
// Consumers scope rules to svg[viewBox="0 0 24 24"] so brand marks are untouched.
const SIZES = [14, 16, 20, 22];

export function iconStrokeVars(dpr, zoom = 1) {
  const scale = (dpr || 1) * (zoom || 1);
  const out = {};
  for (const size of SIZES) {
    const wDev = Math.max(1, Math.round(2 * size * scale / 24));
    out[size] = Number((wDev * 24 / (size * scale)).toFixed(4));
  }
  return out;
}

export function applyIconStrokeVars() {
  const doc = globalThis.document, win = globalThis.window;
  if (!doc?.documentElement || !win) return;
  const root = doc.documentElement;
  const vars = iconStrokeVars(win.devicePixelRatio || 1, parseFloat(root.style.zoom) || 1);
  for (const size of SIZES) {
    const name = `--icon-sw-${size}`;
    const val = String(vars[size]);
    if (root.style.getPropertyValue(name) !== val) root.style.setProperty(name, val);
  }
}
