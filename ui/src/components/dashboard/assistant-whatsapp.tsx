/** Pair a builder-controlled WhatsApp account by displaying its short-lived device QR locally. */
'use client';
import { useEffect, useRef, useState } from 'react';
import WhatsAppPolicy from './assistant-whatsapp-policy';
import { Smartphone } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { Status } from '@/lib/http-status';
import { ApiError, api, errorMessage } from '@/lib/api-client';

/** Pairing material is held only in component memory. */
interface Device {
  /** Awaiting scan, connecting, ready or disconnected. */
  state: string;
  /** Short-lived payload to scan on the phone. */
  qr: string | null;
  /** Administrator can change this device binding. */
  canPair?: boolean;
}
/** Credentials for a single assistant's administrator. */
interface Props {
  /** Project credential. */
  apiKey: string;
  /** Stable assistant ID. */
  id: string;
}
/** Interval for refreshing short-lived pairing information. */
const POLL_MS = 3000;
/** Only publish status for the current connection and operation. */
function useStatus(path: string, apiKey: string) {
  const [device, setDevice] = useState<Device | null>(null);
  const [error, setError] = useState('');
  const [failure, setFailure] = useState<{
    /** Did the builder request a linked device? */ active: boolean;
    /** Failure returned by the mutation. */ message: string;
  } | null>(null);
  const versionRef = useRef(0);
  const changingRef = useRef(false);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    /** An earlier status request cannot resurrect a QR after cancellation. */
    async function poll() {
      const seen = versionRef.current;
      const relevant = () => !abort.signal.aborted && seen === versionRef.current && !changingRef.current;
      try {
        const row = await api<Device>(path, { key: apiKey, signal: abort.signal });
        if (relevant()) {
          setDevice(row);
          setFailure((old) => (old?.active === (row.state !== 'disconnected') ? null : old));
          setError('');
        }
      } catch (e) {
        if (relevant()) {
          const denied =
            e instanceof ApiError &&
            [Status.FORBIDDEN, Status.UNAUTHORIZED, Status.NOT_FOUND, Status.GONE].some((code) => code === e.status);
          setDevice((old) => (denied || !old ? null : { ...old, qr: null }));
          setError(errorMessage(e));
        }
      }
      if (!abort.signal.aborted) timer = setTimeout(poll, POLL_MS);
    }
    void poll();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [path, apiKey]);
  return { device, setDevice, error: error || failure?.message, setError, setFailure, versionRef, changingRef };
}
/** Read state without producing overlapping requests. */
function useDevice({ apiKey, id }: Props) {
  const path = '/assistants/' + id + '/whatsapp';
  const { device, setDevice, error, setError, setFailure, versionRef, changingRef } = useStatus(path, apiKey);
  const [busy, setBusy] = useState(false);
  /** Preserve the confirmed permission when the mutation returns only the device state. */
  async function change(method: 'POST' | 'DELETE') {
    if (changingRef.current || !device?.canPair) return;
    changingRef.current = true;
    versionRef.current++;
    setBusy(true);
    setFailure(null);
    try {
      const row = await api<Device>(path, { key: apiKey, method });
      setDevice({ ...(row || { state: 'disconnected', qr: null }), canPair: device.canPair });
      setError('');
    } catch (e) {
      setFailure({ active: method === 'POST', message: errorMessage(e) });
    } finally {
      versionRef.current++;
      changingRef.current = false;
      setBusy(false);
    }
  }
  return { device, error, busy, change };
}

/** Copy for the provider's current connection status. */
const STATE_LABELS: Record<string, string> = { ready: 'Connected', pairing: 'Pairing', disconnected: 'Disconnected' };
/** Keep the device instructions alongside its ephemeral code. */
function PairingCode({ qr }: { /** Current provider-issued pairing payload. */ qr: string }) {
  return (
    <div className="mt-5 flex flex-wrap items-center gap-5 border-t border-border pt-5">
      <QRCodeSVG value={qr} size={160} marginSize={4} title="WhatsApp device pairing code" />
      <p className="max-w-xs text-base">
        On your phone, open WhatsApp → Linked devices → Link a device and scan this code.
      </p>
    </div>
  );
}
/** Explain the effect of linking before opening a device pairing window. */
export default function AssistantWhatsApp(props: Props) {
  return <DevicePanel key={props.id + props.apiKey} {...props} />;
}
/** Discard privileged values when the project credential or assistant changes. */
function DevicePanel(props: Props) {
  const { device, error, busy, change } = useDevice(props);
  const active = Boolean(device && device.state !== 'disconnected');
  const ready = device?.state === 'ready';
  const state = device?.state;
  const label = state ? STATE_LABELS[state] || 'Connecting…' : error ? 'Status unavailable' : 'Checking connection…';
  return (
    <section aria-label="WhatsApp" className="rounded-2xl border border-border bg-bg-card p-5 sm:p-7">
      <div className="flex items-start gap-3">
        <Smartphone aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-text-muted" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-lg leading-tight font-semibold">WhatsApp</h3>
            <p aria-live="polite" className="inline-flex items-center gap-2 text-sm text-text-muted">
              <span aria-hidden="true" className={ready ? 'dot dot-ok' : 'dot dot-dead'} />
              {label}
            </p>
          </div>
          <p className="mt-1.5 text-sm leading-relaxed text-text-muted">
            Choose who can receive automatic replies to direct text messages.
          </p>
        </div>
      </div>
      {device?.canPair && <WhatsAppPolicy linked={active} {...props} />}
      {device?.qr && <PairingCode qr={device.qr} />}
      {device?.canPair && (
        <button
          type="button"
          disabled={busy}
          className="btn-ghost mt-4 h-11"
          onClick={() => change(active ? 'DELETE' : 'POST')}
        >
          {busy
            ? 'Updating…'
            : state === 'pairing'
              ? 'Cancel pairing'
              : active
                ? 'Disconnect WhatsApp'
                : 'Link WhatsApp number'}
        </button>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm text-text-secondary">
          {error}
        </p>
      )}
    </section>
  );
}
