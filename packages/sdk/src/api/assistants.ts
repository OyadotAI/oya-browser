/** Managed assistant definitions and durable conversational messages for a project's backend. */
import type { AssistantProgram, AssistantProgramRevision, ProgramPreview } from './assistant-program.js';
import type { AssistantApiConnectionInput, AssistantApiConnectionView } from './assistant-program.js';
import { segment } from '../client.js';
import type { HttpRef } from './shapes.js';

/** Instructions and display name chosen by the builder. */
export interface AssistantDefinition {
  /** Optional device preset for fresh, signed-out browsers. */ browserProfileId?: string | null;
  /** Project-owned skills to apply when replying. */ skillIds?: string[];
  /** Enabled first-party plugins. */ plugins?: 'public-web'[];
  /** Apps enabled for the assistant. */ connections?: (
    | 'googlecalendar'
    | 'hackernews'
    | 'jira'
    | 'clickup'
    | 'linkedin'
    | 'facebook'
    | 'gmail'
    | 'slack'
    | 'googledrive'
    | 'googlesheets'
  )[];
  /** Pin a supported project model or inherit the default. */
  model?: { /** Provider identifier. */ provider: string; /** Model identifier. */ model: string } | null;
  /** Public name for this assistant. */
  name: string;
  /** Builder's behavior and tone instructions. */
  instructions: string;
}
/** Saved project-scoped assistant. */
export interface Assistant extends AssistantDefinition {
  /** Stable assistant identifier. */
  id: string;
}
/** A durable receipt, including the saved reply after completion. */
export interface AssistantMessage {
  /** Server-generated ID for polling. */
  id: string;
  /** Current status of the turn. */
  state: 'queued' | 'running' | 'completed' | 'failed';
  /** Original message. */
  text: string;
  /** Saved response after completion. */
  reply?: string | null;
  /** A private terminal observer is still updating the receipt. */ tracePending?: boolean;
  /** Execution metadata present only on private dashboard test receipts. */
  trace?: {
    /** Lifecycle name or registered tool. */ name: string;
    /** Operation or observer result. */ status: string;
    /** Workflow that owns the step. */ workflow?: string;
    /** One-based step position. */ step?: number;
    /** Registered function name. */ tool?: string;
    /** Safe failure category. */ reason?: string;
  }[];
  /** WhatsApp transport status after a reply is saved. */
  delivery?: 'queued' | 'unknown' | 'submitted';
}
/** Stable retry key and contact identity are supplied by the builder's backend. */
export interface AssistantInput {
  /** Unique per contact, reused on transport retry. */
  messageId: string;
  /** Contact identifier local to this assistant. */
  contact: string;
  /** Incoming text. */
  text: string;
}
/** Encode untrusted IDs before building a URL. */
const path = (id: string) => '/api/assistants/' + segment(id, 'assistant ID');
/** A linked-device enrollment, including the current QR material when requested by an administrator. */
export interface WhatsAppDevice {
  /** Pairing or connection status. */
  state: string;
  /** Short-lived pairing material. */
  qr: string | null;
}
/** Administrator-owned rules for automatic replies from the linked number. */
export interface WhatsAppReplyPolicy {
  /** Who may start a WhatsApp conversation. */ mode: 'all' | 'allowlist' | 'nobody';
  /** Allowed international phone numbers. */ numbers: string[];
}
/** Reusable instructions owned by a project. */
export interface AssistantSkill {
  /** Assignment identity. */ id: string;
  /** Builder-selected name. */ name: string;
  /** Private instructions. */ instructions: string;
}
/** List wrapper returned by the REST API. */
interface AssistantList {
  /** Available project skills. */ skills: AssistantSkill[];
  /** Definitions visible to this project. */
  assistants: Assistant[];
}
/** Connection administration requires the project administrator role. */
const gateways = (http: HttpRef) => ({
  /** Request device pairing. */
  connectWhatsApp: (id: string) => http().request<WhatsAppDevice>('POST', path(id) + '/whatsapp'),
  /** Read the currently active pairing code or connection status. */
  whatsAppStatus: (id: string) => http().request<WhatsAppDevice>('GET', path(id) + '/whatsapp'),
  /** Stop handling incoming messages and erase local WhatsApp credentials. */
  disconnectWhatsApp: (id: string) => http().request<void>('DELETE', path(id) + '/whatsapp'),
  /** Read the reply policy as a pairing administrator. */
  whatsAppReplyPolicy: (id: string) => http().request<WhatsAppReplyPolicy>('GET', path(id) + '/whatsapp/reply-policy'),
  /** Replace the reply policy without reconnecting the linked number. */
  setWhatsAppReplyPolicy: (id: string, policy: WhatsAppReplyPolicy) =>
    http().request<WhatsAppReplyPolicy>('PUT', path(id) + '/whatsapp/reply-policy', policy),
  /** Rotate the key accepted by the assistant webhook. */
  rotateInboundKey: (id: string) =>
    http().request<{ /** The integration signing secret. */ secret: string }>('POST', path(id) + '/inbound-key'),
});
/** Project skill library operations shared across assistant definitions. */
const skills = (http: HttpRef) => ({
  /** List available reusable instructions. */
  listSkills: async () => (await http().request<AssistantList>('GET', '/api/assistants')).skills,
  /** Permanently remove a project skill and detach it from every assistant. */
  deleteSkill: (id: string) => http().request<void>('DELETE', '/api/assistants/skills/' + segment(id, 'skill ID')),
  /** Save instructions once for several assistants. */
  createSkill: (body: Omit<AssistantSkill, 'id'>) =>
    http().request<AssistantSkill>('POST', '/api/assistants/skills', body),
});
/** Create, configure and remove the project’s assistant definitions. */
const definitions = (http: HttpRef) => ({
  /** Discover definitions in this project. */
  list: async () => (await http().request<AssistantList>('GET', '/api/assistants')).assistants,
  /** Save a new assistant. */
  create: (body: AssistantDefinition) => http().request<Assistant>('POST', '/api/assistants', body),
  /** Change the instructions for future turns. */
  update: (id: string, body: AssistantDefinition) => http().request<Assistant>('PUT', path(id), body),
  /** Change one assistant's model without interrupting its device or contact memory. */
  setModel: (id: string, model: NonNullable<AssistantDefinition['model']> | null) =>
    http().request<Assistant>('PATCH', path(id) + '/model', { model }),
  /** Remove this assistant and its messages. */
  remove: (id: string) => http().request<void>('DELETE', path(id)),
});

/** Explicit sample input for one draft event or tool. */
export interface AssistantSampleRequest {
  /** Assistant-owned events and callable tools. */ program: AssistantProgram;
  /** Selects the execution contract. */ kind: 'event' | 'tool';
  /** Display or callable name used to identify this entry. */ name: string;
  /** JSON arguments supplied to the selected function. */ input: unknown;
  /** Contact an http tool test speaks for; honoured for administrators only, otherwise none is sent. */
  contact?: string;
}
/** A connection read or write answers the connection, without its key. */
interface ApiConnectionReply {
  /** The connection, or null when none is set. */ connection: AssistantApiConnectionView | null;
}
/** Author and test the same assistant-owned logic as the dashboard. */
const programs = (http: HttpRef) => ({
  /** Load a saved program and its revision. */
  getProgram: (id: string) => http().request<AssistantProgramRevision>('GET', path(id) + '/program'),
  /** Replace a program if its revision is still current. */
  saveProgram: (id: string, body: AssistantProgramRevision) =>
    http().request<AssistantProgramRevision>('PUT', path(id) + '/program', body),
  /** Preview a draft without delivering a message. */
  testProgram: (id: string, body: AssistantSampleRequest) =>
    http().request<ProgramPreview>('POST', path(id) + '/program/test', body),
});
/** The API an assistant's http tools call; administrators only, and the key is write-only. */
const apiConnections = (http: HttpRef) => ({
  /** Read the API connection http tools call (administrators only); the key is never returned. */
  getApiConnection: async (id: string) =>
    (await http().request<ApiConnectionReply>('GET', path(id) + '/api-connection')).connection,
  /** Set the API connection (administrators only). */
  setApiConnection: async (id: string, body: AssistantApiConnectionInput) =>
    (await http().request<ApiConnectionReply>('PUT', path(id) + '/api-connection', body)).connection,
  /** Remove the API connection; http tools then answer that they are not set up. */
  removeApiConnection: (id: string) => http().request<void>('DELETE', path(id) + '/api-connection'),
});
/** Contact messages and memory operations. */
const conversations = (http: HttpRef) => ({
  /** Submit a contact message for asynchronous processing. */
  send: (id: string, body: AssistantInput) => http().request<AssistantMessage>('POST', path(id) + '/messages', body),
  /** Read the original receipt and latest response. */
  message: (id: string, messageId: string) =>
    http().request<AssistantMessage>('GET', path(id) + '/messages/' + segment(messageId, 'message ID')),
  /** Erase a contact's conversation. */
  forget: (id: string, contact: string) =>
    http().request<void>('DELETE', path(id) + '/contacts/' + segment(contact, 'contact')),
});

/** Project credentials stay in the calling application. */
export const assistantApi = (http: HttpRef) => ({
  ...definitions(http),
  ...skills(http),
  ...programs(http),
  ...apiConnections(http),
  ...conversations(http),
  ...gateways(http),
});
