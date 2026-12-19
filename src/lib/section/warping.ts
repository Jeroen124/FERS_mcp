/**
 * St-Venant torsion and shear properties by finite elements: `J`, the warping
 * constant `i_w`, the shear centre `(y_s, z_s)`, the shear areas and the
 * Wagner coefficient.
 *
 * ── The physics, derived in FERS axes rather than translated ───────────────
 * Beam axis is local x; the section lies in (y, z). Under a twist rate θ′ the
 * displacements are `u_x = θ′ω(y,z)`, `u_y = −θ′xz`, `u_z = θ′xy`, giving
 *
 *     τ_xy = Gθ′(ω_,y − z)      τ_xz = Gθ′(ω_,z + y)
 *
 * Equilibrium makes ω harmonic, and a traction-free edge gives the Neumann
 * condition `∂ω/∂n = z·n_y − y·n_z`. Taking that to the weak form and applying
 * the divergence theorem turns the boundary term into a domain integral:
 *
 *     f_i = ∮ N_i (z n_y − y n_z) ds = ∫ (∂N_i/∂y · z − ∂N_i/∂z · y) dA
 *
 * The assembly below uses the NEGATIVE of that, so ω carries the same sign as
 * sectionproperties'. See the note at the load vector: the choice is invisible
 * in J and i_w but mirrors the shear centre.
 *
 * and the torsion constant follows as
 *
 *     J = ∫(y² + z² + y·ω_,z − z·ω_,y) dA = i_z + i_y − f·ω
 *
 * which is the same result sectionproperties reaches as
 * `j = ixx_c + iyy_c − omega·f_torsion`. Deriving it here rather than porting
 * it is the point: the axis mapping below is where a transliteration goes
 * wrong silently.
 *
 * ── The axis mapping, and why it is dangerous ──────────────────────────────
 * sectionproperties works in (x, y) with `ixx = ∫y²dA`. FERS y is the depth and
 * z the width, so **sp x ↔ our z** and **sp y ↔ our y**, hence sp `ixx` is our
 * `i_z` and sp `iyy` is our `i_y` (see `conventions.ts`). Applying that to its
 * shear load vectors gives the two lines marked below.
 *
 * Getting those two lines wrong produces a shear centre that looks entirely
 * plausible — and, critically, is *exactly right* for any doubly-symmetric
 * section, where `y_s = z_s = 0` either way. It fails only on channels, angles
 * and zeds. That is why the fixture set is weighted towards those.
 *
 * ── Numerics ──────────────────────────────────────────────────────────────
 * The mesh is shifted to the centroid before assembly. Skipping that step is
 * not a small error: a prototype assembled in global coordinates returned
 * J = −4.96e6 for a rectangle whose true value is 2.33e5.
 */

import { CooBuilder, matvec, solveProjectedCg, type Csr } from "./fe/sparse";
import {
  elementGeometry,
  GAUSS,
  shapeDerivatives,
  shapeValues,
} from "./fe/tri6";
import type { Tri6Mesh } from "./mesh";

export interface WarpingProps {
  j: number;
  i_w: number;
  y_s: number;
  z_s: number;
  a_sy: number;
  a_sz: number;
  wagner_coeff: number;
}

export interface WarpingDiagnostics {
  nodeCount: number;
  elementCount: number;
  minAngleDeg: number;
  /** Meshed area against the exact boundary integral — a mesh sanity check. */
  areaError: number;
  iterations: number;
  residual: number;
  converged: boolean;
}

export interface WarpingInput {
  area: number;
  centroid_y: number;
  centroid_z: number;
  i_y: number;
  i_z: number;
  i_yz: number;
}

interface Assembled {
  k: Csr;
  fOmega: Float64Array;
  fPsi: Float64Array;
  fPhi: Float64Array;
  /** Centroid-relative node coordinates, interleaved (y, z). */
  nodes: Float64Array;
}

function assemble(mesh: Tri6Mesh, props: WarpingInput): Assembled {
  const n = mesh.nodeCount;
  const nodes = new Float64Array(mesh.nodes.length);
  for (let i = 0; i < n; i++) {
    nodes[2 * i] = mesh.nodes[2 * i]! - props.centroid_y;
    nodes[2 * i + 1] = mesh.nodes[2 * i + 1]! - props.centroid_z;
  }

  const coo = new CooBuilder(n);
  const fOmega = new Float64Array(n);
  const fPsi = new Float64Array(n);
  const fPhi = new Float64Array(n);

  const dNdy = new Float64Array(6);
  const dNdz = new Float64Array(6);
  const idx = new Int32Array(6);

  for (let e = 0; e < mesh.elementCount; e++) {
    for (let a = 0; a < 6; a++) idx[a] = mesh.elements[6 * e + a]!;

    const y0 = nodes[2 * idx[0]!]!;
    const z0 = nodes[2 * idx[0]! + 1]!;
    const y1 = nodes[2 * idx[1]!]!;
    const z1 = nodes[2 * idx[1]! + 1]!;
    const y2 = nodes[2 * idx[2]!]!;
    const z2 = nodes[2 * idx[2]! + 1]!;

    const g = elementGeometry(y0, z0, y1, z1, y2, z2);
    if (!(g.area > 0)) continue;

    for (const gp of GAUSS) {
      const N = shapeValues(gp.L);
      shapeDerivatives(gp.L, g, dNdy, dNdz);

      let y = 0;
      let z = 0;
      for (let a = 0; a < 6; a++) {
        y += N[a]! * nodes[2 * idx[a]!]!;
        z += N[a]! * nodes[2 * idx[a]! + 1]!;
      }

      const w = gp.w * g.area;

      for (let a = 0; a < 6; a++) {
        const ia = idx[a]!;
        // Warping load: the divergence-theorem form of the Neumann condition.
        //
        // Deriving from u_x = +θ′ω gives ∂ω/∂n = z·n_y − y·n_z and hence
        // ∫(N_,y·z − N_,z·y)dA. The sign here is the opposite of that, matching
        // sectionproperties' convention instead, and the difference is not
        // cosmetic. Negating ω leaves J = i_z + i_y − f·ω untouched (both
        // factors flip) and leaves i_w untouched (y_s and ∫zω both flip, and
        // they appear as a product), but it MIRRORS the shear centre through
        // the centroid. Measured with the other sign: an equal angle put its
        // shear centre at +2.26e-2 instead of −2.29e-2, i.e. on the far side
        // from the heel, where the two leg centrelines plainly do not meet.
        fOmega[ia]! += w * (dNdz[a]! * y - dNdy[a]! * z);
        // Shear loads. sp writes these as 2N(ixx·Nx − ixy·Ny) and
        // 2N(iyy·Ny − ixy·Nx); with sp x → our z and sp ixx → our i_z:
        fPsi[ia]! += w * 2 * N[a]! * (props.i_z * z - props.i_yz * y);
        fPhi[ia]! += w * 2 * N[a]! * (props.i_y * y - props.i_yz * z);

        for (let b = 0; b < 6; b++) {
          coo.add(ia, idx[b]!, w * (dNdy[a]! * dNdy[b]! + dNdz[a]! * dNdz[b]!));
        }
      }
    }
  }

  return { k: coo.build(), fOmega, fPsi, fPhi, nodes };
}

function dot(a: Float64Array, b: Float64Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

/**
 * Domain integrals of the warping function, needed for `i_w`. A second element
 * pass rather than accumulation during assembly, because ω is only known after
 * the solve.
 */
function omegaIntegrals(
  mesh: Tri6Mesh,
  nodes: Float64Array,
  omega: Float64Array,
) {
  let qOmega = 0;
  let iOmega = 0;
  let iYOmega = 0;
  let iZOmega = 0;

  const idx = new Int32Array(6);
  for (let e = 0; e < mesh.elementCount; e++) {
    for (let a = 0; a < 6; a++) idx[a] = mesh.elements[6 * e + a]!;
    const g = elementGeometry(
      nodes[2 * idx[0]!]!,
      nodes[2 * idx[0]! + 1]!,
      nodes[2 * idx[1]!]!,
      nodes[2 * idx[1]! + 1]!,
      nodes[2 * idx[2]!]!,
      nodes[2 * idx[2]! + 1]!,
    );
    if (!(g.area > 0)) continue;

    for (const gp of GAUSS) {
      const N = shapeValues(gp.L);
      let y = 0;
      let z = 0;
      let w0 = 0;
      for (let a = 0; a < 6; a++) {
        const ia = idx[a]!;
        y += N[a]! * nodes[2 * ia]!;
        z += N[a]! * nodes[2 * ia + 1]!;
        w0 += N[a]! * omega[ia]!;
      }
      const w = gp.w * g.area;
      qOmega += w * w0;
      iOmega += w * w0 * w0;
      iYOmega += w * y * w0;
      iZOmega += w * z * w0;
    }
  }
  return { qOmega, iOmega, iYOmega, iZOmega };
}

export function computeWarping(
  mesh: Tri6Mesh,
  props: WarpingInput,
): { props: WarpingProps; diagnostics: WarpingDiagnostics } {
  const { k, fOmega, fPsi, fPhi, nodes } = assemble(mesh, props);

  const omega = solveProjectedCg(k, fOmega);
  const psi = solveProjectedCg(k, fPsi);
  const phi = solveProjectedCg(k, fPhi);

  // J = i_z + i_y − f·ω.
  const j = props.i_z + props.i_y - dot(fOmega, omega.x);

  // Δ_s = 2(1+ν)(i_z·i_y − i_yz²), and ν = 0 for a single-material section:
  // sectionproperties short-circuits nu_eff to zero unless the section is
  // composite, and every FERS section is single-material.
  const deltaS = 2 * (props.i_z * props.i_y - props.i_yz * props.i_yz);

  // sp x_se → our z_s (the width coordinate), sp y_se → our y_s.
  const y_s = dot(fOmega, psi.x) / deltaS;
  const z_s = -dot(fOmega, phi.x) / deltaS;

  const { qOmega, iOmega, iYOmega, iZOmega } = omegaIntegrals(
    mesh,
    nodes,
    omega.x,
  );
  // sp: gamma = i_omega − q_omega²/ea − y_se·i_xomega + x_se·i_yomega, where
  // i_xomega = ∫x·ω dA. Under sp x → our z that is ∫z·ω dA.
  const i_w =
    iOmega - (qOmega * qOmega) / props.area - y_s * iZOmega + z_s * iYOmega;

  // Shear areas: κ = ψᵀKψ with ν = 0, then A_s = Δ_s²/κ. FERS a_sy takes sp's
  // a_sx and a_sz takes sp's a_sy (`_extract_advanced_props` reads get_as() in
  // that order), which is the paired-axis naming: a_s<A> pairs with i_<A>.
  const kPsi = new Float64Array(k.n);
  const kPhi = new Float64Array(k.n);
  matvec(k, psi.x, kPsi);
  matvec(k, phi.x, kPhi);
  const kappaPsi = dot(psi.x, kPsi);
  const kappaPhi = dot(phi.x, kPhi);

  const a_sy = kappaPsi > 0 ? (deltaS * deltaS) / kappaPsi : 0;
  const a_sz = kappaPhi > 0 ? (deltaS * deltaS) / kappaPhi : 0;

  const wagner_coeff =
    (props.i_y + props.i_z) / props.area + y_s * y_s + z_s * z_s;

  const worst = [omega, psi, phi].reduce((a, b) =>
    a.residual > b.residual ? a : b,
  );

  return {
    props: { j, i_w, y_s, z_s, a_sy, a_sz, wagner_coeff },
    diagnostics: {
      nodeCount: mesh.nodeCount,
      elementCount: mesh.elementCount,
      minAngleDeg: mesh.minAngleDeg,
      areaError: Math.abs(mesh.area - props.area) / props.area,
      iterations: omega.iterations + psi.iterations + phi.iterations,
      residual: worst.residual,
      converged: omega.converged && psi.converged && phi.converged,
    },
  };
}
