/**
 * The personas module's public surface: the domain (service, storage, model).
 * Its HTTP adapter, routes.ts, is mounted by app/api.ts, so building the
 * service never pulls in the web layer.
 */
export {
  transientPersona,
  PersonaService,
  type PersonaDeps,
  type CreatePersona,
  type UpdatePersona,
} from './service.ts';
export { type PersonaRepository, PersonaTable } from './repository.ts';
export { type Persona, type PersonaPrefs, type PersonaProxy, describeProfile } from './model.ts';
export { GroupService, type GroupDeps, type GroupView, type PersonaChoice } from './groups.ts';
export { type GroupRepository, type PersonaGroup, GroupTable } from './group-repository.ts';
export { isPublicPersona, publicPersonaId } from './transient.ts';
