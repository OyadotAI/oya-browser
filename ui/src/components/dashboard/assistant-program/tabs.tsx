/** Keep Overview and its private test conversation mounted while editing assistant logic. */
'use client';
import { useState, type ReactNode } from 'react';
import { LayoutDashboard, Workflow, Wrench } from 'lucide-react';
import dynamic from 'next/dynamic';
const Authoring = dynamic(() => import('./workspace'), { loading: () => <p role="status">Loading editor…</p> });
const icons = { Overview: LayoutDashboard, Events: Workflow, Tools: Wrench };
const tabs = ['Overview', 'Events', 'Tools'] as const;
/** Supported assistant authoring surface. */ export type Tab = (typeof tabs)[number];
/** State and callbacks supplied by the owning editor. */ interface Props {
  /** Overview content to keep mounted. */ children: ReactNode;
  /** Stable project-scoped identifier. */ id: string;
  /** Active project credential for authenticated requests. */ apiKey: string;
  /** Allow inspection without changing the definition. */ readOnly: boolean;
}
/** Arrow keys navigate among the assistant's three work areas. */
export function ProgramTabs({ children, ...props }: Props) {
  const [tab, setTab] = useState<Tab>('Overview');
  const [opened, open] = useState(false);
  const choose = (next: Tab) => {
    setTab(next);
    if (next !== 'Overview') open(true);
  };
  return (
    <>
      <div role="tablist" aria-label="Assistant settings" className="mb-5 flex gap-1 border-b border-border">
        {tabs.map((name, i) => (
          <button
            key={name}
            role="tab"
            id={props.id + name}
            aria-controls={props.id + name + '-panel'}
            aria-selected={name === tab}
            tabIndex={name === tab ? 0 : -1}
            className="inline-flex min-h-11 items-center gap-2 border-b-2 border-transparent px-2 text-sm text-text-muted hover:text-text aria-selected:border-accent aria-selected:font-semibold aria-selected:text-text sm:px-4"
            onKeyDown={(e) => navigate(e, i, props.id, choose)}
            onClick={() => choose(name)}
          >
            <TabIcon name={name} />
            {name}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        aria-labelledby={props.id + 'Overview'}
        id={props.id + 'Overview-panel'}
        hidden={tab !== 'Overview'}
      >
        {children}
      </div>
      {opened && (
        <div hidden={tab === 'Overview'}>
          <Authoring {...props} tab={tab === 'Overview' ? 'Events' : tab} />
        </div>
      )}
    </>
  );
}

/** Move focus to the tab selected by a keyboard shortcut. */
function navigate(e: React.KeyboardEvent<HTMLButtonElement>, index: number, id: string, choose: (tab: Tab) => void) {
  const keys: Record<string, number> = {
    ArrowLeft: (index + tabs.length - 1) % tabs.length,
    ArrowRight: (index + 1) % tabs.length,
    Home: 0,
    End: tabs.length - 1,
  };
  if (!Object.hasOwn(keys, e.key)) return;
  e.preventDefault();
  const next = tabs[keys[e.key]];
  choose(next);
  document.getElementById(id + next)?.focus();
}

/** Decorative navigation mark beside each visible tab name. */
function TabIcon({ name }: { /** Current tab. */ name: Tab }) {
  const Icon = icons[name];
  return <Icon size={16} aria-hidden />;
}
