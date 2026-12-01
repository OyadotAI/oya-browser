/** A reserved namespace for a public lookup's session-local identity, reconstructible on any replica. */
const PREFIX = 'assistant-public-';
/** Each browser uses exactly one fresh identity and never a saved project profile. */
export const publicPersonaId = (sessionId: string) => PREFIX + sessionId;
/** Prevent a missing lookup identity from falling back to the signed-in default. */
export const isPublicPersona = (value: unknown) => typeof value === 'string' && value.startsWith(PREFIX);
