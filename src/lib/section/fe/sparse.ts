/**
 * Minimal sparse linear algebra for the warping solve: COO → CSR assembly and
 * a projected, Jacobi-preconditioned conjugate gradient.
 *
 * The system is the pure-Neumann Laplacian, so `K` is singular with nullspace
 * spanned by the constant vector. Three ways to handle that:
 *
 *  - **Pin a degree of freedom.** Simple, and what a first prototype reaches
 *    for, but it is only correct because the load happens to be compatible
 *    (1ᵀf ≈ 0) and it degrades quietly when it is not.
 *  - **Lagrange multiplier**, as sectionproperties does. Correct, but it makes
 *    the system indefinite, which rules out conjugate gradient.
 *  - **Project onto the mean-zero subspace**, used here. Subtract the mean from
 *    the load and from every residual. `K` stays symmetric positive-definite on
 *    that subspace, CG applies unmodified, and the answer comes out with the
 *    arbitrary constant already removed — which matters, because the warping
 *    constant reads ∫ω dA and would otherwise depend on the choice of pin.
 */

export interface Csr {
  n: number;
  rowPtr: Int32Array;
  colIdx: Int32Array;
  values: Float64Array;
}

/** Accumulates triplets, summing duplicates on compression. */
export class CooBuilder {
  private rows: number[] = [];
  private cols: number[] = [];
  private vals: number[] = [];

  constructor(readonly n: number) {}

  add(row: number, col: number, value: number): void {
    if (value === 0) return;
    this.rows.push(row);
    this.cols.push(col);
    this.vals.push(value);
  }

  build(): Csr {
    const { n } = this;
    const counts = new Int32Array(n + 1);
    for (const r of this.rows) counts[r + 1]!++;
    for (let i = 0; i < n; i++) counts[i + 1]! += counts[i]!;

    const total = this.rows.length;
    const cursor = Int32Array.from(counts.subarray(0, n));
    const cIdx = new Int32Array(total);
    const cVal = new Float64Array(total);
    for (let k = 0; k < total; k++) {
      const r = this.rows[k]!;
      const at = cursor[r]!++;
      cIdx[at] = this.cols[k]!;
      cVal[at] = this.vals[k]!;
    }

    // Merge duplicates row by row.
    const rowPtr = new Int32Array(n + 1);
    const outIdx = new Int32Array(total);
    const outVal = new Float64Array(total);
    let w = 0;
    const acc = new Map<number, number>();
    for (let r = 0; r < n; r++) {
      rowPtr[r] = w;
      acc.clear();
      for (let k = counts[r]!; k < counts[r + 1]!; k++) {
        const c = cIdx[k]!;
        acc.set(c, (acc.get(c) ?? 0) + cVal[k]!);
      }
      const keys = Array.from(acc.keys()).sort((a, b) => a - b);
      for (const c of keys) {
        outIdx[w] = c;
        outVal[w] = acc.get(c)!;
        w++;
      }
    }
    rowPtr[n] = w;

    return {
      n,
      rowPtr,
      colIdx: outIdx.subarray(0, w),
      values: outVal.subarray(0, w),
    };
  }
}

export function matvec(a: Csr, x: Float64Array, out: Float64Array): void {
  for (let r = 0; r < a.n; r++) {
    let s = 0;
    for (let k = a.rowPtr[r]!; k < a.rowPtr[r + 1]!; k++) {
      s += a.values[k]! * x[a.colIdx[k]!]!;
    }
    out[r] = s;
  }
}

export function diagonal(a: Csr): Float64Array {
  const d = new Float64Array(a.n);
  for (let r = 0; r < a.n; r++) {
    for (let k = a.rowPtr[r]!; k < a.rowPtr[r + 1]!; k++) {
      if (a.colIdx[k]! === r) d[r] = a.values[k]!;
    }
  }
  return d;
}

function removeMean(v: Float64Array): void {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i]!;
  const m = s / v.length;
  for (let i = 0; i < v.length; i++) v[i]! -= m;
}

function dot(a: Float64Array, b: Float64Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

export interface SolveResult {
  x: Float64Array;
  iterations: number;
  /** ‖r‖ / ‖b‖ at exit. */
  residual: number;
  converged: boolean;
}

/**
 * Solves `K x = b` for the singular Neumann system, returning the mean-zero
 * solution. `b` is projected on entry, so a caller need not pre-balance it.
 */
export function solveProjectedCg(
  a: Csr,
  b: Float64Array,
  tol = 1e-10,
  maxIterations = 20000,
): SolveResult {
  const n = a.n;
  const x = new Float64Array(n);
  const r = Float64Array.from(b);
  removeMean(r);

  const bNorm = Math.sqrt(dot(r, r));
  if (bNorm === 0) return { x, iterations: 0, residual: 0, converged: true };

  const diag = diagonal(a);
  const invDiag = new Float64Array(n);
  for (let i = 0; i < n; i++) invDiag[i] = diag[i]! > 0 ? 1 / diag[i]! : 1;

  const z = new Float64Array(n);
  const p = new Float64Array(n);
  const ap = new Float64Array(n);

  for (let i = 0; i < n; i++) z[i] = invDiag[i]! * r[i]!;
  removeMean(z);
  p.set(z);
  let rz = dot(r, z);

  let iterations = 0;
  let residual = 1;
  for (; iterations < maxIterations; iterations++) {
    matvec(a, p, ap);
    removeMean(ap);
    const pap = dot(p, ap);
    if (!(Math.abs(pap) > 0)) break;
    const alpha = rz / pap;
    for (let i = 0; i < n; i++) {
      x[i]! += alpha * p[i]!;
      r[i]! -= alpha * ap[i]!;
    }
    removeMean(r);

    residual = Math.sqrt(dot(r, r)) / bNorm;
    if (residual < tol) {
      iterations++;
      break;
    }

    for (let i = 0; i < n; i++) z[i] = invDiag[i]! * r[i]!;
    removeMean(z);
    const rzNext = dot(r, z);
    const beta = rzNext / rz;
    for (let i = 0; i < n; i++) p[i] = z[i]! + beta * p[i]!;
    rz = rzNext;
  }

  removeMean(x);
  return { x, iterations, residual, converged: residual < tol };
}
