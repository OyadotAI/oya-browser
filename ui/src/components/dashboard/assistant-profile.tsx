/** Select device settings for new, signed-out assistant browser sessions. */
import { useState } from 'react';
/** Device settings shown in the assistant profile picker. */ export interface BrowserProfile {
  /** Stable project-scoped identifier. */ id: string;
  /** Display or callable name used to identify this entry. */ name: string;
  /** OS platform exposed by the browser. */ platform: string;
  /** Language and region exposed by the browser. */ locale: string;
  /** IANA time zone applied to the browser. */ timezone: string;
}
/** Keep unavailable selections visible until the builder explicitly replaces them. */
export function BrowserProfileField({
  profiles,
  saved,
}: {
  /** Device presets available to the current project. */ profiles: BrowserProfile[];
  /** Persisted value used when opening the editor. */ saved?: string | null;
}) {
  const [id, select] = useState(saved || '');
  const profile = profiles.find((p) => p.id === id);
  const missing = !!id && !profile;
  return (
    <div className="grid gap-2">
      <label className="grid gap-2 text-sm font-medium">
        Default browser profile
        <select
          name="browserProfileId"
          value={id}
          className="field h-11 px-3 text-base"
          onChange={(e) => select(e.target.value)}
          ref={(node) => {
            node?.setCustomValidity(missing ? 'Choose another profile or Fresh browser.' : '');
          }}
        >
          <option value="">Fresh browser</option>
          {missing && (
            <option value={id} disabled>
              Previously selected profile unavailable
            </option>
          )}
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      {profile && <p className="text-sm">{[profile.platform, profile.locale, profile.timezone].join(' · ')}</p>}
      <p className="text-sm text-text-muted">
        {missing
          ? 'Choose another profile or Fresh browser to resume browser lookups.'
          : 'New browser sessions use this profile’s device settings. Each starts signed out.'}
      </p>
    </div>
  );
}
