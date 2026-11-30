/**
 * Collision-proof id for React keys and tab/doc identity. Module-level
 * counters reset when a module is re-evaluated (hot reload), producing
 * duplicate keys against state that survived; random ids cannot collide.
 */
export const uid = (prefix = ""): string => `${prefix}${crypto.randomUUID()}`;
