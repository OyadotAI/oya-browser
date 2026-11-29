/**
 * The key's settings: loading and saving them, the LLM presets the settings
 * dialog offers, and the one-click desktop sign-in link.
 */
import { apiOrigin } from '@/lib/api';
import { api } from '@/lib/api-client';
import { desktopReturnUrl, validDesktopReturn, type DesktopReturn } from './desktop-return';

/** What GET /api/config returns. Settings belong to the API key, not an account. */
export interface KeyConfig {
  /** Which LLM preset the agent uses. */
  llm_provider: string;
  /** The LLM key, masked by the server. */
  openai_api_key: string;
  /** An OpenAI-compatible endpoint, when not the preset's own. */
  openai_base_url: string;
  /** The model the agent chats with. */
  chat_model: string;
  /** Every LLM provider and its models, for the pickers. */
  llm_catalog: LlmPreset[];
  /** Where new browsers start by default. */
  browser_provider: string;
  /** Anchor credential. */
  anchor_api_key: string;
  /** Browserbase credential. */
  browserbase_api_key: string;
  /** Browserbase project. */
  browserbase_project_id: string;
  /** Steel credential. */
  steel_api_key: string;
  /** Browser Use credential. */
  browseruse_api_key: string;
  /** A bring-your-own CDP endpoint. */
  cdp_ws_url: string;
  /** Which CAPTCHA solver to use. */
  captcha_solver: string;
  /** The solver's credential. */
  captcha_api_key: string;
  /** "true" once the key has been through onboarding. */
  onboarded: string;
  /** When a desktop browser last connected with this key. */
  desktop_seen_at: string;
  /** Server supports the hosted assistant inbox. */
  assistants_enabled?: boolean;
  /** Whether an LLM key is saved. */
  has_openai_key: boolean;
  /** Whether these settings come from a parent key. */
  inherited: boolean;
  /** What the agent will actually use once defaults are applied. */
  effective: EffectiveLlm;
  /** Every browser provider, what it needs, and whether it has it. */
  providers: ProviderStatus[];
}

/** The LLM the agent will use once defaults are applied. */
export interface EffectiveLlm {
  /** Endpoint. */
  baseUrl: string;
  /** Model. */
  model: string;
  /** Whether a key is available for it. */
  hasLlmKey: boolean;
}

/** A browser provider and whether this key can start browsers on it. */
export interface ProviderStatus {
  /** Provider id. */
  id: string;
  /** Display name. */
  label: string;
  /** Settings it needs. */
  needs: string[];
  /** Whether they are all set. */
  configured: boolean;
}

/** One model a picker offers. */
export interface ModelPreset {
  /** The id the provider's API expects. */
  id: string;
  /** What the picker shows. */
  label: string;
}

/** One LLM provider, as the server's catalog (GET /config llm_catalog) describes it. */
export interface LlmPreset {
  /** Provider id. */
  id: string;
  /** Display name. */
  label: string;
  /** Default model. */
  model: string;
  /** What its key looks like. */
  hint: string;
  /** Where to get a key. */
  keysUrl: string;
  /** Its endpoint. */
  base: string;
  /** The models its picker offers; anything else is a custom model id. */
  models: ModelPreset[];
  /** Signed in to (ChatGPT) rather than given a key. */
  signIn?: boolean;
}

/** What POST /pairing returns. */
interface Pairing {
  /** Single-use code the desktop redeems. */
  code: string;
}

/** Starts Sign in with ChatGPT for the key; the OpenAI address to open on the server's own machine. */
export const startChatgptSignIn = (apiKey: string) =>
  api<{ /** OpenAI's sign-in address. */ url: string }>('/config/chatgpt/login', {
    key: apiKey,
    method: 'POST',
    body: {},
  });

/** Reads the key's settings. */
export const loadConfig = (apiKey: string) => api<KeyConfig>('/config', { key: apiKey });

/** Saves some settings; the rest keep their values. Returns the result. */
export const saveConfig = (apiKey: string, values: Record<string, string>) =>
  api<KeyConfig>('/config', { key: apiKey, method: 'POST', body: values });

/**
 * The LLM providers and their models, as the server lists them. The server is
 * the one source, so the console, the desktop app and the CLI offer the same.
 */
export const llmCatalog = (config: KeyConfig | null): LlmPreset[] => config?.llm_catalog ?? [];

/** Whether a provider runs on our own infrastructure, and so can reuse desktop cookies. */
export const isOyaProvider = (id: string) => id === 'oya-cloud' || id === 'oya-selfhosted';

/**
 * One-click desktop sign-in. The installed browser registers `oya://`, so this
 * hands it a single-use pairing code and the server to exchange it with.
 *
 * The key itself never goes in the URL: a protocol link is reachable by any page
 * the user visits, and it lands in OS logs on the way. The code expires in
 * minutes, redeems once, and the desktop app still asks before acting on it.
 */
export async function desktopSignInUrl(apiKey: string, profile = 'default', returnTo?: DesktopReturn): Promise<string> {
  if (returnTo && !validDesktopReturn(returnTo)) throw Error('Desktop sign-in expired. Start again in Oya.');
  const { code } = await api<Pairing>('/pairing', { key: apiKey, method: 'POST', body: { profile } });
  if (returnTo) return desktopReturnUrl(returnTo, code);
  const ws = `${apiOrigin().replace(/^http/, 'ws')}/ws`;
  return `oya://connect?code=${encodeURIComponent(code)}&server=${encodeURIComponent(ws)}`;
}
