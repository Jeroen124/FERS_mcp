const NAME = /^L ([\d.]+)x([\d.]+)x([\d.]+)$/;
/** Of the square between a root fillet and its corner: what the fillet fills, and where. */
const FILLED = 1 - Math.PI / 4;
const FILL_CENTRE = (10 - 3 * Math.PI) / (12 * FILLED);

/** SI: m, m², m⁴. */
export interface Angle {
  /** The long leg, the short one and their thickness. */
  h: number;
  b: number;
  t: number;
  /** From the heel, along the short leg and up the long one. */
  centroid: [number, number];
  /** Bent in the plane of the long leg, and of the short one. */
  I: { strong: number; weak: number };
  product: number;
  /** The one it buckles about. */
  Imin: number;
}

/**
 * An angle of the library by its name: a calculator, and a link to one, keep no
 * product of inertia. The root fillet is what the area leaves over; the toes are
 * sharp, as in the library.
 */
export function angleByName(name: string, area: number): Angle | null {
  const sizes = NAME.exec(name);
  if (!sizes) return null;
  const [h, b, t] = [1, 2, 3].map((i) => Number(sizes[i]) / 1000) as [
    number,
    number,
    number,
  ];
  // The name in a link may be of no angle there is.
  if (!(t > 0 && t < b && b <= h)) return null;
  const rest = area - t * (h + b - t);
  // An area typed by hand says nothing about the fillet.
  const fillet = rest > 0 && rest < t * t ? rest : 0;
  const r = Math.sqrt(fillet / FILLED);
  const root = t + FILL_CENTRE * r;
  const parts = [
    { A: b * t, x: b / 2, y: t / 2, w: b, d: t },
    { A: (h - t) * t, x: t / 2, y: (h + t) / 2, w: t, d: h - t },
    { A: fillet, x: root, y: root, w: 0, d: 0 },
  ];
  const sum = (of: (p: (typeof parts)[number]) => number) =>
    parts.reduce((total, p) => total + of(p), 0);
  const A = sum((p) => p.A);
  const x = sum((p) => p.A * p.x) / A;
  const y = sum((p) => p.A * p.y) / A;
  const strong = sum((p) => p.A * (p.d ** 2 / 12 + (p.y - y) ** 2));
  const weak = sum((p) => p.A * (p.w ** 2 / 12 + (p.x - x) ** 2));
  const product = sum((p) => p.A * (p.x - x) * (p.y - y));
  return {
    h,
    b,
    t,
    centroid: [x, y],
    I: { strong, weak },
    product,
    Imin: (strong + weak) / 2 - Math.hypot((strong - weak) / 2, product),
  };
}
