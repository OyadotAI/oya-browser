/**
 * The editor's unsaved changes. A field set back to its saved value leaves the
 * draft, so "dirty" means something really changed.
 */
import { useState } from 'react';
import type { KeyConfig } from '../config';
import { savedField, savedProvider, switchProvider, withField, type Draft } from './model';

/** Reads and edits the settings form over the saved `config`. */
export function useDraft(config: KeyConfig | null, initialProvider?: string) {
  const [edits, setEdits] = useState<Draft | null>(null);
  const initial = providerDraft(config, initialProvider);
  const draft = edits ?? initial;
  const setDraft = (update: (previous: Draft) => Draft) => setEdits((previous) => update(previous ?? initial));
  const saved = (field: string) => savedField(config, field);
  const value = (field: string) => draft[field] ?? saved(field);
  const set = (field: string, next: string) => setDraft((previous) => withField(previous, field, next, saved(field)));
  return { config, draft, setDraft, saved, value, set, dirty: Object.keys(draft).length > 0 };
}

/** The form as sections see it. */
export type SettingsForm = ReturnType<typeof useDraft>;

/** Only prepare a credential switch when the builder previewed a different provider. */
function providerDraft(config: KeyConfig | null, provider?: string) {
  return config && provider && provider !== savedProvider(config) ? switchProvider(config, {}, provider) : {};
}
