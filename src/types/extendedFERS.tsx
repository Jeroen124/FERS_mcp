import type { FERS as GeneratedFERS } from "./index";

/**
 * The app model is now node-centric: `nodes` is the single source of truth on
 * the generated FERS root. Members reference nodes by `start_node_id` /
 * `end_node_id`, and there is no longer a separate "unused" bucket — every node
 * lives in `data.nodes` whether or not a member references it.
 */
export type FERS = GeneratedFERS;

export default FERS;
