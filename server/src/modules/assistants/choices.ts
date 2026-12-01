/** Validate assistant model pins against the project's saved provider, catalog and hosted pricing rules. */
import { desktopHeld } from '../config/chatgpt-credential.ts';
import { llmAllowed } from '../control/service.ts';
import { vendorOf } from '../agent/llm-policy.ts';
import { resolveSaved } from '../config/service.ts';
import { llmCatalog } from '../config/llm-catalog.ts';
import { hosted } from '../billing/index.ts';
import { localModels } from './constants.ts';
import { priced } from '../billing/cost.ts';
import { HttpError } from '../../platform/errors.ts';
import { Status } from '../../platform/http-status.ts';

/** The same admission decision describes unavailable options and refuses a forged pin. */
function reason(ctx, provider, model) {
  if (!llmAllowed(ctx.settings, vendorOf(provider.base))) return 'Restricted by project policy';
  if (provider.id !== ctx.provider || !ctx.llm.openaiKey) return 'Requires provider setup';
  if (ctx.hosted && provider.id === 'chatgpt' && !desktopHeld(ctx.llm.openaiKey)) return 'Requires desktop sign-in';
  if (ctx.llm.own || priced(model) || (!ctx.hosted && (ctx.allowed.includes(model) || model === ctx.llm.model)))
    return null;
  return ctx.hosted ? 'Unavailable with hosted billing' : 'Requires your own provider key';
}
/** Bind the catalog to the endpoint that actually holds the project's credential. */
function context(key, settings) {
  const llm = resolveSaved(key);
  const catalog = llmCatalog();
  const provider = catalog.find((p) => p.base === llm.baseUrl.replace(/\/$/, ''))?.id || '';
  return { llm, catalog, provider, settings, hosted: hosted(), allowed: localModels() };
}
/** Each provider can be inspected before changing a credential or assistant. */
function options(ctx, p) {
  const models = p.models.map((m) => ({ ...m, reason: reason(ctx, p, m.id) }));
  return { id: p.id, label: p.label, models };
}
/** Keep the flat eligible list for older clients and add the complete inspectable catalog. */
export function choices(key, settings?, canConfigure = false) {
  const ctx = context(key, settings);
  const providers = ctx.catalog.map((p) => options(ctx, p));
  const active = providers.find((p) => p.id === ctx.provider);
  const models = active?.models.filter((m) => !m.reason).map(({ id, label }) => ({ id, label })) || [];
  return { provider: ctx.provider, defaultModel: ctx.llm.model, models, providers, canConfigure };
}
/** Reject pins that the connected project cannot use while preserving null inheritance. */
export function validatePin(key, pin, settings?) {
  if (pin == null) return null;
  const ctx = context(key, settings);
  const provider = ctx.catalog.find((p) => p.id === pin.provider);
  if (!provider?.models.some((m) => m.id === pin.model) || reason(ctx, provider, pin.model)) throw unavailable();
  return { provider: pin.provider, model: pin.model };
}

/** Guide the builder back to a valid selection after a provider change. */
const unavailable = () =>
  new HttpError(Status.BAD_REQUEST, 'This model is unavailable. Choose another model or use the project default.');
