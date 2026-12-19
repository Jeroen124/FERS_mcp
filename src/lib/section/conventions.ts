/**
 * The one place the cross-section axis, unit and sign conventions are stated.
 * Every other module in `src/lib/section/` refers here rather than restating
 * them, because the two subscript conventions in play genuinely disagree with
 * each other and writing them side by side is the only workable defence.
 *
 * ── Axes ──────────────────────────────────────────────────────────────────
 * In ShapePath coordinates **y is the section depth** (vertical when
 * `rotation_angle = 0`, web-up) and **z is the section width**. Therefore:
 *
 *     i_z = ∫y² dA   → the STRONG axis of an I-section
 *     i_y = ∫z² dA   → the weak axis
 *
 * This is inverted relative to Eurocode, which calls the strong axis "y-y".
 * It matches FERS_core (`fers_core/members/section.py:182-184`), where
 * `sectionproperties` `ixx` maps to FERS `i_z` and `iyy` to `i_y`. Verified
 * numerically: integrating `create_ipe_profile(IPE180)` gives ∫y²dA =
 * 1.317e-5 m⁴, which is the catalogue's `i_z`.
 *
 * ── Section moduli follow the inertia they derive from ────────────────────
 *     wel_z, wpl_z → major-axis moduli   (sectionproperties zxx / sxx)
 *     wel_y, wpl_y → minor-axis moduli   (sectionproperties zyy / syy)
 *
 * ── Coordinates vs. paired-axis names — the trap ──────────────────────────
 * `centroid_y`, `centroid_z`, `y_s`, `z_s` are COORDINATES in the (y, z)
 * frame. Confirmed against the Rust rigid-offset matrix
 * (the engine's `src/models/members/member.rs`), which encodes a
 * rotation about the point (y_s, z_s):
 *
 *     ty_centroid += z_s · θx
 *     tz_centroid -= y_s · θx
 *
 * But `a_sy` / `a_sz` are NOT direction subscripts — `a_s<A>` is the shear
 * area that pairs with `i_<A>`, per `member.rs:437-456`
 * (`phi_z = 12·E·i_z / (G·a_sz·L²)`). Measured: IPE180 `a_sz = 9.23e-4` ≈ the
 * web area `h·t_w = 9.54e-4`, i.e. the shear area resisting strong-axis shear.
 *
 * ── Units ─────────────────────────────────────────────────────────────────
 * SI metres throughout: m, m², m⁴, m⁶. ShapePath coordinates are in model
 * units, which are metres. Confirmed on the solver side — `i_yz` scales by
 * `l⁴` exactly like `i_y`/`i_z`, and `y_s`/`z_s` by `l`
 * (the engine's `src/models/fers/fers.rs`).
 *
 * IGNORE the "mm" claims in `fers_core/members/section.py:88-90` and
 * `pydantic_models.py:1185-1200`. They are stale docstrings, not a live unit
 * bug — the shipped catalogue header says
 * `"_units": "SI (metres; area m^2; second moments m^4; warping m^6)"` and the
 * values agree (IPE180 area = 0.0023952).
 *
 * ── Arcs ──────────────────────────────────────────────────────────────────
 * `y(t) = cy + r·cos(t)`, `z(t) = cz + r·sin(t)`, θ increasing counter-
 * clockwise, radians (`fers_core/members/shapepath.py:237-243`).
 *
 * ── Winding ───────────────────────────────────────────────────────────────
 * By convention outer loops run CCW and holes CW, but **that convention is
 * not honoured by the shipped generators and must never be trusted**:
 * `create_rhs_profile` emits its hole with the same CCW winding as the outer
 * (measured signed areas +2.0000e-2 and +1.5456e-2 for RHS 200x100x8, so a
 * naive signed sum gives 3.546e-2 m² against the true 4.544e-3 — a 7.8×
 * error), and `create_angle_profile` / the cold-formed generators emit their
 * outer loop CW. DXF imports and free-hand drawings have arbitrary winding by
 * nature. So `normalizeRegion` ASSIGNS orientation from nesting depth and
 * rewrites the loops to match; nothing downstream inspects incoming winding.
 */

/** Relative tolerance for treating two points as coincident, × bbox diagonal. */
export const POINT_TOL_REL = 1e-9;

/**
 * Below this the principal-axis angle is meaningless and is reported as zero.
 * `src/lib/sectionNames.ts` documents that 123 of the 536 catalogue sections
 * have `i_z < i_y` by a few ULP — those are nominally symmetric shapes where
 * the principal direction is arbitrary, not a real orientation.
 */
export const PRINCIPAL_ANGLE_TOL_REL = 1e-9;
