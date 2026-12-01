/** Discover the full Composio catalog separately from the assistant's saved permissions. */
import Image from 'next/image';
import { Blocks } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { api, errorMessage } from '@/lib/api-client';
/** A discoverable catalog entry with its executable action. */ interface App {
  /** Stable Composio toolkit identifier. */ slug: string;
  /** Display or callable name used to identify this entry. */ name: string;
  /** Implemented action this assistant can enable. */ action: string | null;
  /** Whether this app can be enabled on this server. */ configured?: boolean;
  /** Example private WhatsApp read. */ command?: string;
}
/** One provider page with a continuation token. */ interface Page {
  /** Matching native toolkits on this page. */ apps: App[];
  /** Opaque provider token for the next page. */ nextCursor: string | null;
}
const SEARCH_DELAY = 250;
/** Cancel stale searches and retain previously loaded matches when a subsequent page fails. */
function useCatalog(apiKey: string, query: string) {
  const [page, setPage] = useState<Page>({ apps: [], nextCursor: null });
  const [cursor, more] = useState('');
  const [retry, refresh] = useState(0);
  const [error, fail] = useState('');
  const [busy, loading] = useState(true);
  useEffect(() => {
    const c = new AbortController();

    const params = new URLSearchParams({ available: 'true', search: query, cursor });
    const timer = setTimeout(() => {
      loading(true);
      fail('');
      api<Page>('/assistants/connections/catalog?' + params, { key: apiKey, signal: c.signal })
        .then((p) => {
          if (!c.signal.aborted)
            setPage((prev) => ({
              nextCursor: p.nextCursor,
              apps: [
                ...new Map(
                  [...(cursor ? prev.apps : []), ...p.apps.filter((app) => app.action)].map((a) => [a.slug, a]),
                ).values(),
              ],
            }));
        })
        .catch((e) => {
          if (!c.signal.aborted) fail(errorMessage(e));
        })
        .finally(() => {
          if (!c.signal.aborted) loading(false);
        });
    }, SEARCH_DELAY);
    return () => {
      c.abort();
      clearTimeout(timer);
    };
  }, [apiKey, query, cursor, retry]);
  return { page, busy, error, more, retry: () => refresh((v) => v + 1) };
}
/** Keep app names aligned even when the provider has no usable logo. */
function Logo({ slug }: { /** Canonical catalog slug. */ slug: string }) {
  const [failed, fail] = useState(false);
  return (
    <span className="grid size-8 shrink-0 place-items-center rounded-md bg-bg-elevated" aria-hidden="true">
      {failed || !/^[a-z0-9][a-z0-9_-]*$/i.test(slug) ? (
        <Blocks size={24} />
      ) : (
        <Image
          unoptimized
          width={24}
          height={24}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          src={'https://logos.composio.dev/api/' + encodeURIComponent(slug)}
          onError={() => fail(true)}
        />
      )}
    </span>
  );
}
/** Each row shows the action supported by the assistant and its permission control. */
function AppRow({
  app,
  selected,
  configured,
  enable,
}: {
  /** Public toolkit metadata. */ app: App;
  /** Current app selection. */ selected: boolean;
  /** Whether authorization is available. */ configured: boolean;
  /** Set permission in the owning form. */ enable: (value: boolean) => void;
}) {
  const ready = app.configured ?? (app.slug === 'googlecalendar' && configured);
  return (
    <li>
      <label className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-md px-2 py-2 hover:bg-bg-elevated focus-within:outline focus-within:outline-1">
        <Logo slug={app.slug} />
        <span className="grid flex-1">
          <span>{app.name}</span>
          <span className="text-sm text-text-muted">
            {app.action}
            {!ready && ' · Setup required'}
            {app.command && <code className="ml-2">{app.command}</code>}
          </span>
        </span>
        <span className="grid size-11 shrink-0 place-items-center">
          <input type="checkbox" aria-label={app.name} checked={selected} onChange={(e) => enable(e.target.checked)} />
        </span>
      </label>
      {selected && !ready && <SetupHelp app={app} />}
    </li>
  );
}
/** Explain the server configuration independently of the builder’s saved choice. */
function SetupHelp({ app }: { /** Selected connection. */ app: App }) {
  return (
    <details className="mb-2 ml-12 text-sm text-text-muted">
      <summary className="cursor-pointer">How to finish setup</summary>
      <p>
        Set <code>COMPOSIO_API_KEY</code> on the assistant server.
      </p>
      {app.slug !== 'hackernews' && (
        <p>
          Set <code className="break-all">{'COMPOSIO_' + app.slug.toUpperCase() + '_AUTH_CONFIG_ID'}</code> to this
          app’s Composio OAuth configuration ID and <code>OYA_ASSISTANTS_PUBLIC_URL</code> to the public HTTPS server
          address. Each contact then authorizes their account in WhatsApp.
        </p>
      )}
    </details>
  );
}
/** Search results do not own checkboxes and cannot revoke a saved connection. */
function Matches({
  apiKey,
  query,
  clear,
  row,
}: {
  /** Active project credential for authenticated requests. */ apiKey: string;
  /** Search text supplied to the catalog. */ query: string;
  /** Render a catalog entry using current form permissions. */ row: (app: App) => ReactNode;
  /** Restore the unfiltered catalog. */ clear: () => void;
}) {
  const { page, busy, error, more, retry } = useCatalog(apiKey, query);
  return (
    <div className="grid gap-2">
      <span role="status" className="text-sm text-text-muted">
        {busy
          ? 'Loading apps…'
          : error
            ? ''
            : page.apps.length
              ? page.apps.length + (page.apps.length === 1 ? ' connection' : ' connections')
              : ''}
      </span>
      {error && (
        <p role="alert">
          {error}{' '}
          <button type="button" className="btn-ghost h-11" onClick={retry}>
            Retry loading apps
          </button>
        </p>
      )}
      <ul className="max-h-72 divide-y divide-border overflow-y-auto">{page.apps.map(row)}</ul>
      {!busy && !error && !page.apps.length && (
        <p>
          No matching connections.{' '}
          {query && (
            <button type="button" className="btn-ghost h-11" onClick={clear}>
              Clear search
            </button>
          )}
        </p>
      )}
      {page.nextCursor && !error && (
        <button disabled={busy} type="button" className="btn-ghost h-11" onClick={() => more(page.nextCursor!)}>
          Load more
        </button>
      )}
    </div>
  );
}
/** Keep supported actions visible and show the searchable app catalog in the editor. */
export function Connections({
  apiKey,
  selected,
  configured,
}: {
  /** Active project credential for authenticated requests. */ apiKey: string;
  /** Previously saved connection slugs. */ selected: string[];
  /** Whether contact authorization is configured. */ configured: boolean;
}) {
  const [query, search] = useState('');
  const [enabled, setEnabled] = useState(selected);
  const toggle = (id: string, on: boolean) =>
    setEnabled((ids) => (on ? [...new Set([...ids, id])] : ids.filter((item) => item !== id)));
  return (
    <fieldset className="grid gap-2">
      <legend className="font-medium">Connections</legend>
      {enabled.map((id) => (
        <input key={id} type="hidden" name="connections" value={id} />
      ))}
      <label className="grid gap-2">
        Search apps and actions
        <input
          type="search"
          className="field h-11 px-3"
          value={query}
          onChange={(e) => search(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.preventDefault();
          }}
        />
      </label>
      <Matches
        key={query}
        apiKey={apiKey}
        query={query}
        clear={() => search('')}
        row={(app) => (
          <AppRow
            key={app.slug}
            app={app}
            selected={enabled.includes(app.slug)}
            enable={(on) => toggle(app.slug, on)}
            configured={configured}
          />
        )}
      />
    </fieldset>
  );
}
