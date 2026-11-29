/** Keep unsaved JavaScript in the current dashboard instance while changing assistants. */
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { Program, Saved } from './definitions';
/** The original revision protects a restored draft from overwriting concurrent changes. */
interface Draft {
  /** Original saved revision. */ saved: Saved;
  /** Local edits. */ program: Program;
}
const Context = createContext<Map<string, Draft> | null>(null);
/** A credential change starts a fresh cache and discards the previous project's private source. */
export function DraftCache({
  scope,
  children,
}: {
  /** Current authenticated scope. */ scope: string;
  /** The assistant workspace. */ children: ReactNode;
}) {
  const workspace = useMemo(() => ({ scope, drafts: new Map<string, Draft>() }), [scope]);
  return <Context.Provider value={workspace.drafts}>{children}</Context.Provider>;
}
/** Child editors can also run independently without a cache. */
export const useDraftCache = () => useContext(Context);
