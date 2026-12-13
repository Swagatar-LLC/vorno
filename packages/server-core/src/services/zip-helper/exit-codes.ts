/**
 * Exit codes shared by the helper and its supervisor. Kept in a leaf module so
 * the supervisor (which runs in the Electron main process on Node) does not
 * pull confine.ts and, through it, the Bun-only linux-confine.ts into its bundle.
 */

/** The launcher could not confine; nothing was read. Only the launcher exits with this. */
export const EXIT_CONFINEMENT_UNAVAILABLE = 78;
