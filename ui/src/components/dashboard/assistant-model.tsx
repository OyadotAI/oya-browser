/** Choose a project-supported model without changing other assistants or an existing device connection. */
'use client';
import { useRef, useState } from 'react';
import SettingsDialog from './settings-dialog';
import { api, errorMessage } from '@/lib/api-client';
/** Stable provider and model IDs, stored together so changing providers cannot silently reroute a pin. */
export interface Pin {
  /** Catalog provider. */
  provider: string;
  /** Provider's model identifier. */
  model: string;
}
/** A model and its current availability on this project's credentials. */
interface Choice {
  /** Provider model ID. */ id: string;
  /** Display name. */ label: string;
  /** Why a displayed model cannot currently be pinned. */ reason?: string | null;
}
/** Provider metadata safe to display before credentials are configured. */
interface Provider {
  /** Stable provider ID. */ id: string;
  /** Catalog display name. */ label: string;
  /** Models and eligibility reasons. */ models: Choice[];
}
/** Full public catalog alongside the legacy flat list of eligible models. */
export interface Catalog {
  /** Currently connected provider. */ provider: string;
  /** Effective inherited model. */ defaultModel: string;
  /** Eligible models for older clients. */ models: Choice[];
  /** Catalog entries for inspection and setup. */ providers?: Provider[];
  /** Whether this caller can change project settings. */ canConfigure?: boolean;
}
/** Bind the selected provider and model together even if project settings change mid-edit. */
export function pinFor(form: FormData) {
  const model = form.get('model');
  return model ? { provider: String(form.get('provider')), model: String(model) } : null;
}
/** Properties shared by create and edit without tying setup to the conversation lifecycle. */
interface FieldProps {
  /** Current project catalog. */ catalog: Catalog;
  /** Initial explicit override. */ pin?: Pin | null;
  /** Disable input during save. */ disabled?: boolean;
  /** Active project for settings. */ apiKey: string;
  /** Refresh eligibility when the settings dialog closes. */ refresh: () => void;
}
const fieldStyle = 'field h-11 w-full min-w-0 rounded-lg px-3 text-base focus:ring-2';
/** Inspect a provider without changing credentials or the durable pin. */
export function ModelField({ catalog, pin, disabled, apiKey, refresh }: FieldProps) {
  const [provider, setProvider] = useState(pin?.provider ?? '');
  const [model, setModel] = useState(pin?.model ?? '');
  const [setup, setSetup] = useState(false);
  const focus = useRef<HTMLSelectElement>(null);
  const providers = catalog.providers ?? [{ id: catalog.provider, label: catalog.provider, models: catalog.models }];
  const group = providers.find((p) => p.id === (provider || catalog.provider));
  const models = group?.models ?? [];
  const selected = models.find((m) => m.id === model);
  const valid = selected && !selected.reason;
  const choose = (p: string) => {
    setProvider(p);
    setModel('');
  };
  const close = () => {
    setSetup(false);
    refresh();
    requestAnimationFrame(() => focus.current?.focus());
  };
  return (
    <div className="grid w-full min-w-0 gap-3">
      <ProviderField providers={providers} value={provider} choose={choose} catalog={catalog} disabled={disabled} />
      <ModelSelect
        focus={focus}
        models={models}
        provider={provider}
        value={valid ? model : ''}
        disabled={disabled}
        choose={(id) => {
          setModel(id);
          setProvider(id ? group?.id || '' : '');
        }}
      />
      <ProviderSetup models={models} allowed={catalog.canConfigure} open={() => setSetup(true)} disabled={disabled} />
      {setup && group && <SettingsDialog open apiKey={apiKey} initialProvider={group.id} onClose={close} />}
    </div>
  );
}
/** Browsing providers changes only the assistant form draft. */
function ProviderField({
  providers,
  value,
  choose,
  catalog,
  disabled,
}: {
  /** Supported providers. */ providers: Provider[];
  /** Previewed provider. */ value: string;
  /** Select a new preview. */ choose: (id: string) => void;
  /** Project default metadata. */ catalog: Catalog;
  /** Pending save. */ disabled?: boolean;
}) {
  return (
    <label className="grid gap-2 text-sm font-medium">
      Provider
      <select
        className={fieldStyle}
        aria-label="Provider"
        name="provider"
        value={value}
        disabled={disabled}
        onChange={(e) => choose(e.target.value)}
      >
        <option value="">Use project default · {catalog.defaultModel}</option>
        {providers
          .filter((p) => p.id)
          .map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
      </select>
    </label>
  );
}
/** Preserve explicit model selection after setup until the builder saves. */
function ModelSelect({
  focus,
  models,
  provider,
  value,
  disabled,
  choose,
}: {
  /** Returns focus after setup. */ focus: React.RefObject<HTMLSelectElement | null>;
  /** Options for this provider. */ models: Choice[];
  /** Distinguishes pinning and inheritance. */ provider: string;
  /** Valid model ID. */ value: string;
  /** Pending save. */ disabled?: boolean;
  /** Update the draft model. */ choose: (id: string) => void;
}) {
  return (
    <label className="grid gap-2 text-sm font-medium">
      Model
      <select
        ref={focus}
        className={fieldStyle}
        aria-label="Model"
        name="model"
        value={value}
        required={!!provider}
        disabled={disabled}
        onChange={(e) => choose(e.target.value)}
      >
        <option value="" disabled={!!provider}>
          {provider ? 'Choose a model' : 'Use project default'}
        </option>
        {models.map((m) => (
          <option value={m.id} key={m.id} disabled={!!m.reason}>
            {m.label}
            {m.reason ? ' · ' + m.reason : ''}
          </option>
        ))}
      </select>
    </label>
  );
}
/** Offer project setup only when the selected provider's catalog can benefit from credentials. */
function ProviderSetup({
  models,
  allowed,
  open,
  disabled,
}: {
  /** Available choices. */ models: Choice[];
  /** Can configure the project. */ allowed?: boolean;
  /** Open the existing settings. */ open: () => void;
  /** Pending save. */ disabled?: boolean;
}) {
  if (!models.some((m) => m.reason && m.reason !== 'Restricted by project policy')) return null;
  return allowed ? (
    <button className="btn-ghost h-11 justify-self-start" type="button" onClick={open} disabled={disabled}>
      Set up provider
    </button>
  ) : (
    <p className="text-sm text-text-muted">Ask a project administrator to set up this provider.</p>
  );
}
/** Own pending feedback for a model-only update. */
function useSaveModel(apiKey: string, id: string, catalog: Catalog, onSave: (pin: Pin | null) => void) {
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  /** A failed save leaves the selected option available for retry. */
  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const model = pinFor(new FormData(e.currentTarget));
    setBusy(true);
    setMessage('');
    try {
      await api('/assistants/' + id + '/model', { key: apiKey, method: 'PATCH', body: { model } });
      onSave(model);
      setMessage('Saved. The next message will use ' + (model?.model || catalog.defaultModel) + '.');
    } catch (e) {
      setMessage(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return { message, busy, save };
}
/** Save only the model field, preserving all other settings and the active test conversation. */
interface ModelSettingsProps {
  /** Project credential. */ apiKey: string;
  /** Assistant identifier. */ id: string;
  /** Saved selection. */ pin?: Pin | null;
  /** Current catalog. */ catalog: Catalog;
  /** Reload options after project settings. */ refresh: () => void;
  /** Reflect the confirmed choice in the workspace. */ onSave: (pin: Pin | null) => void;
}
/** Save a model without interrupting the test conversation. */
export function ModelSettings(props: ModelSettingsProps) {
  const { apiKey, id, pin, catalog, onSave, refresh } = props;
  const incompatible = Boolean(
    pin && (pin.provider !== catalog.provider || !catalog.models.some((m) => m.id === pin.model)),
  );
  const { message, busy, save } = useSaveModel(apiKey, id, catalog, onSave);
  return (
    <details open={incompatible || undefined} className="rounded-xl border border-border bg-bg-card px-5 py-4">
      <summary className="cursor-pointer font-medium">
        Model settings{' '}
        <span className="ml-2 text-sm font-normal text-text-muted">
          {pin?.model || 'Project default · ' + catalog.defaultModel}
        </span>
      </summary>
      <form onSubmit={save} className="mt-5 grid max-w-md justify-items-start gap-3">
        {incompatible && (
          <p role="alert">This model is unavailable. Choose another model or use the project default.</p>
        )}
        <ModelField
          key={pin?.provider + '/' + pin?.model}
          catalog={catalog}
          pin={pin}
          apiKey={apiKey}
          refresh={refresh}
          disabled={busy}
        />
        <button className="btn-ghost h-11" disabled={busy}>
          {busy ? 'Saving…' : 'Save model'}
        </button>
        {message && (
          <p role="status" className="text-sm text-text-muted">
            {message}
          </p>
        )}
      </form>
    </details>
  );
}
