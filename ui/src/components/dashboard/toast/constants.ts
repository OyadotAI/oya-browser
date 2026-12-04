/**
 * Every number the toasts run on, by name.
 */

/** How long a short toast stays before it dismisses itself. */
export const TOAST_LIFETIME_MS = 3000;
/**
 * How long a toast stays per character of its message, so a long one stays until it can be read
 * (about 14 characters a second, a comfortable reading pace). The longer of this and the lifetime wins.
 */
export const TOAST_MS_PER_CHAR = 70;

/** Where a toast enters from and leaves to: slightly above and smaller. */
export const TOAST_HIDDEN = { opacity: 0, y: -8, scale: 0.96 };
/** A toast at rest. */
export const TOAST_SHOWN = { opacity: 1, y: 0, scale: 1 };
/** Enter and exit animation. */
export const TOAST_TRANSITION = { duration: 0.2 };
