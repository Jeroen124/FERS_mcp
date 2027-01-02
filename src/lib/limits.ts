/**
 * Every free-tier / Pro-tier limit in the app. Change a value here and it
 * propagates to the API, UI, and error messages. The published MCP server
 * includes this file; the auth endpoints' rate limits are in
 * server/authLimits.ts.
 */

// Model size (member count)
/**
 * Maximum number of members allowed on the free tier.
 * The actual enforcement happens inside the WASM solver (the engine's limits.rs);
 * the value here is used only for UI display and error detection.
 */
export const FREE_MEMBER_LIMIT = 100;

/** Maximum number of members allowed on the Pro tier. */
export const PRO_MEMBER_LIMIT = 10_000;

/**
 * Maximum number of members on the Enterprise plan, sold by agreement and
 * granted by hand (User.isEnterprise). Engines from 0.2.78 enforce it; older
 * ones read an Enterprise grant as Pro.
 */
export const ENTERPRISE_MEMBER_LIMIT = 1_000_000;

/**
 * Plate elements have the members' numbers on every plan, counted apart from
 * the members and after meshing: one plate surface counts as the elements it is
 * meshed into. The engine enforces it since 0.2.182.
 */
export const FREE_PLATE_LIMIT = FREE_MEMBER_LIMIT;

/**
 * Solid elements: ten times the members on every plan, counted apart from them
 * and over all bodies together, while the engine divides them.
 */
export const FREE_SOLID_LIMIT = 10 * FREE_MEMBER_LIMIT;
export const PRO_SOLID_LIMIT = 10 * PRO_MEMBER_LIMIT;

/**
 * Solid elements of a thick part for which a browser tab has memory (38,000 in
 * a cube, 60,000 in a thinner plate). Python has the whole computer's.
 */
export const BROWSER_SOLID_ELEMENTS = 40_000;

/**
 * Free is for non-commercial use; commercial use needs a paid plan at any model
 * size. The engine only counts members, so the use is enforced by the licence
 * (PolyForm Strict from engine 0.2.70) and the terms. The free calculators stay
 * free to use for anyone, results on screen included. A report downloaded
 * without a paid plan carries the non-commercial line, from a calculator as
 * from Studio (report/stamp.ts).
 */
export const FREE_TIER_USE = "non-commercial use only";
export const PRO_TIER_USE = "commercial and non-commercial use";

/**
 * Pro monthly price, as a bare numeric string in EUR (no currency symbol).
 * Single source of truth for the marketing surfaces so the pricing cards,
 * meta descriptions, and JSON-LD `offers` can never silently drift apart.
 * Format with a leading "€" where a display string is needed.
 *
 * Display only: the checkout charges its own Stripe price (tax-inclusive), and
 * nothing checks that the two agree, so change both together.
 */
export const PRO_PRICE_MONTHLY_EUR = "49";

/**
 * Pro annual price in EUR (charged yearly) and its monthly equivalent for
 * display. Same single-source rule as PRO_PRICE_MONTHLY_EUR — the pricing
 * cards must consume these, never hardcode.
 */
export const PRO_PRICE_ANNUAL_EUR = "490";
export const PRO_PRICE_ANNUAL_MONTHLY_EQUIV_EUR = "40.83";

/**
 * Office: one licence for an office, monthly only and WITHOUT VAT. Like the
 * clean report this is the amount charged: the checkout builds its Stripe
 * price from it (lib/officeSubscription.ts).
 */
export const OFFICE_PRICE_MONTHLY_EUR = "395";

/** Named users on one Office licence. */
export const OFFICE_SEATS = 3;

/**
 * One clean report without a plan, VAT included. Unlike Pro this one IS the
 * amount charged: the checkout builds its Stripe price from it
 * (lib/cleanReport.ts), so there is no price id to keep in step.
 */
export const CLEAN_REPORT_PRICE_EUR = "9";

/**
 * After a bought clean report is used, further downloads stay clean for this
 * long, so the HTML and the PDF of the same report, or a re-download after
 * fixing a typo, do not each cost a report.
 */
export const CLEAN_REPORT_GRACE_MINUTES = 30;

/**
 * Cloud model storage is Pro-only — free accounts work with local JSON
 * import/export instead. Kept as an explicit named policy (rather than a
 * number) so marketing copy and gates reference the same decision.
 */
export const FREE_CLOUD_STORAGE = false;

/**
 * Substring the WASM solver includes in its error string when a model exceeds
 * its plan's members, plate or solid elements. Must match the engine's limits.rs.
 */
export const MEMBER_LIMIT_ERROR_SUBSTRING = "exceeds allowed maximum";

/**
 * What was counted, the count and the maximum the engine applied, from its limit
 * error: "Number of members (13960) exceeds allowed maximum of 10000". The
 * maximum is the tier the token actually granted, which a page cannot know
 * beforehand.
 */
export function limitOfError(message: string): OverLimit | null {
  const m =
    /Number of (members|plate elements|solid elements) \((\d+)\) exceeds allowed maximum of (\d+)/.exec(
      message,
    );
  return m
    ? {
        of: m[1] as OverLimit["of"],
        count: Number(m[2]),
        max: Number(m[3]),
      }
    : null;
}

export interface OverLimit {
  of: "members" | "plate elements" | "solid elements";
  count: number;
  max: number;
}

/** Whether the limit is the free tier's own, which a paid plan lifts. */
export const isFreeLimit = ({ of, max }: OverLimit): boolean =>
  max <= (of === "solid elements" ? FREE_SOLID_LIMIT : FREE_MEMBER_LIMIT);

/**
 * Maximum size (in bytes) of a saved model JSON payload — checked on the inputs
 * only, since results are stripped before saving. Guards against CPU/memory DoS
 * from oversized input. 20 MB comfortably covers a PRO_MEMBER_LIMIT
 * (10,000-member) model, which serializes to roughly 4–8 MB of inputs.
 * NOTE: the HTTP body-parser limits on the save endpoints (tRPC
 * `[trpc].ts`, `/api/sdk/models/*`) must stay >= this value or large saves are
 * rejected before the check runs.
 */
export const MODEL_JSON_MAX_BYTES = 20_000_000;

/**
 * Largest IFC file the import reads. The file never leaves the browser; the
 * limit is what a tab's memory takes, as the parser holds a few times the
 * file's size while it reads.
 */
export const IFC_MAX_BYTES = 250_000_000;

/**
 * Largest STEP file the import reads. FERS's own reader holds every entity of
 * the file, about 11 bytes of a worker's memory for each byte: some 1.1 GB here.
 */
export const STEP_MAX_BYTES = 100_000_000;

/**
 * Largest model files the hosted connector takes from a chat. These are read on
 * the server, not in a tab, so they sit far below the browser's limits: the
 * STEP reader's 11 bytes a byte make 20 MB some 220 MB. A larger file goes
 * through the Studio's File → Import, which reads it in the browser.
 */
export const CHAT_FILE_MAX_BYTES = { ifc: 50_000_000, step: 20_000_000 };

/**
 * Largest drawing (PDF or picture) the 2D calculator lays behind the model to
 * trace over. Like an IFC file it never leaves the browser.
 */
export const UNDERLAY_MAX_BYTES = 100_000_000;

/**
 * Pixels of the bitmap a traced drawing is held as. An A0 sheet comes out near
 * 100 dpi; above this a phone tab can run out of memory while the page is
 * painted (the canvas and the encoded picture exist side by side for a moment).
 */
export const UNDERLAY_MAX_PIXELS = 16_000_000;

// Free calculators
/**
 * Days on which an anonymous visitor may use the cantilever deflection and
 * slope curves before a free account is asked for. A day counts only when the
 * curve was actually on screen (src/lib/calculator-beam/gate.ts).
 */
export const FREE_CURVE_DAYS = 3;
