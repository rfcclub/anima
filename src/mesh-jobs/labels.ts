/**
 * The labels the work lane shares between the dispatcher and the status read (rfcclub/anima#801).
 *
 * Both read the same parked label here, so a change to it cannot make the status read offer an issue the dispatcher
 * would never start, or hide one it would.
 */

/** An approved issue that also carries this label is parked by the owner: no new work, no continuation, no re-dispatch. */
export const PARKED_LABEL = "orca:backlog";
