/**
 * The toast list: showing one, which then dismisses itself after a while, and
 * dismissing one early.
 */
import { useCallback, useState, type Dispatch, type SetStateAction } from 'react';
import { TOAST_LIFETIME_MS, TOAST_MS_PER_CHAR } from './constants';
import type { ShowToast, ToastItem, ToastType } from './types';

/** Ids are per page load; toasts from different providers never share one. */
let nextToastId = 0;

/** The toasts on screen, with `toast` to show one and `dismiss` to close one. */
export function useToasts() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const dismiss = useCallback((id: number) => setToasts((prev) => prev.filter((t) => t.id !== id)), []);
  const toast: ShowToast = useCallback(
    (msg: string, type: ToastType = 'info') => show(setToasts, dismiss, { id: nextToastId++, msg, type }),
    [dismiss],
  );
  return { toasts, toast, dismiss };
}

/** Adds a toast and schedules its dismissal. */
function show(setToasts: Dispatch<SetStateAction<ToastItem[]>>, dismiss: (id: number) => void, item: ToastItem) {
  setToasts((prev) => [...prev, item]);
  setTimeout(() => dismiss(item.id), lifetimeOf(item.msg));
}

/** How long a toast stays: long enough to read its message, never shorter than the default. */
export const lifetimeOf = (msg: string) => Math.max(TOAST_LIFETIME_MS, msg.length * TOAST_MS_PER_CHAR);
