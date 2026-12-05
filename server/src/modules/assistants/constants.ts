/** Bounds on hosted assistant definitions and queued text turns. */
export const LIMITS = {
  name: 100,
  allowedPhones: 250,
  phoneText: 64,
  instructions: 8000,
  contact: 200,
  text: 8000,
  pending: 16,
  history: 20,
  assistants: 100,
  library: 100,
  attachedSkills: 8,
  skillText: 1500,
};
/** Upper bound before treating an interrupted model call as an unknown outcome. */
export const LEASE_MS = 300_000;
/** Time between worker recovery scans. */
export const RECOVERY_MS = 15_000;
/** Operators enable the preview after provisioning model access. */
export const enabled = () => process.env.OYA_ASSISTANTS_ENABLED === 'true';
/** Reject stale sender signatures after five minutes. */
export const SIGNATURE_WINDOW_MS = 300_000;
/** Entropy of integration signing keys in bytes. */
export const SIGNING_BYTES = 32;

/** Short-lived contact proof entropy and validity. */
export const LINK_BYTES = 18;
/** Ten minutes for a contact to switch channels. */
export const LINK_MS = 600_000;
/** Renew socket ownership before another replica can take over. */
export const WA_LEASE_MS = 60_000;
/** Bound the WhatsApp Web version lookup so a slow answer cannot stall a device opening. */
export const WA_VERSION_TIMEOUT_MS = 5_000;
/** Expire pairing attempts when the builder leaves without scanning. */
export const WA_PAIR_MS = 180_000;
/** Rolling admission window for new messages. */
export const INBOUND_WINDOW_MS = 60_000;
/** Allow short bursts of messages from a single contact. */
export const CONTACT_WINDOW_MAX = 12;
/** Aggregate ingress ceiling for one project's assistants. */
export const PROJECT_WINDOW_MAX = 120;
/** Completed receipts and already submitted deliveries remain available for thirty days. */
export const RECEIPT_TTL_MS = 2_592_000_000;
/** WhatsApp server acknowledgement in the protocol status enum. */
export const SERVER_ACK = 2;

/** Bound model calls across independent contacts on each worker. */
export const ACTIVE_CONTACTS = 8;
/** Refresh the chat-scoped composing signal while a lookup is running. */
export const PRESENCE_MS = 6000;
/** Grace period for active turns during a server shutdown. */
export const REPLY_DRAIN_MS = 20_000;
/** Bound independently admitted browser lifetimes below the turn lease. */
export const LOOKUP_MS = 55_000;
/** Allow the managed browser to enroll and render its document. */
export const READY_POLL_MS = 350;
/** Gap between reads of a page that is still filling in. */
export const SETTLE_POLL_MS = 1_000;
/** A page whose text has not changed for this long has finished rendering. */
export const SETTLE_QUIET_MS = 5_000;
/** Shorter text than this is likely a shell still waiting for its booking widget or timetable. */
export const THIN_PAGE_CHARS = 1_500;
/** The longest a read waits for a thin or ever-changing page before taking what is there. */
export const SETTLE_MAX_MS = 16_000;
/** Keep evidence within a short-message model budget. */
export const PAGE_CHARS = 20_000;

/** Model IDs the self-host operator explicitly permits on their shared provider credential. */
export const localModels = () => (process.env.OYA_ASSISTANTS_LOCAL_MODELS || '').split(',').map((id) => id.trim());
/** Leave enough time to record a timed-out turn before another worker can reclaim its lease. */
export const REPLY_MS = 210_000;
/** Bound the list a public search page may offer to the source selector. */
export const SEARCH_LINKS = 12;
/** Consent and its confirmation must finish within one short pairing window. */
export const CALENDAR_PAIR_MS = 600_000;
/** Maximum provider request duration before the contact can retry. */
export const COMPOSIO_TIMEOUT_MS = 12_000;
/** Range explained to contacts when no next event exists. */
export const CALENDAR_DAYS = 30;
/** Milliseconds in one day of the bounded read. */
const DAY_MS = 86_400_000;
/** Upper bound for the calendar time window. */
export const CALENDAR_HORIZON_MS = CALENDAR_DAYS * DAY_MS;
/** Keep an external event title within a single message. */
export const CALENDAR_TITLE_CHARS = 256;
/** Bound failed code guesses independently of the inbox rate limit. */
export const CALENDAR_GUESSES = 5;

/** Bound each Drive filename search to a single readable WhatsApp reply. */
export const DRIVE_MATCHES = 5;
/** Public stories returned by one assistant connection read. */
export const STORY_LIMIT = 3;
/** Cap an untrusted public headline before model synthesis. */
export const HEADLINE_CHARS = 240;

/** Concurrent native catalog requests across replicas. */
export const CATALOG_CONCURRENT = 8;
/** Project app searches per inbound rate window. */
export const CATALOG_PER_WINDOW = 90;
/**
 * Model tool rounds in one reply. Five lets one answer to a member's "yes" run a dependent chain through an
 * assistant's own API (look up the class, record the approval, book, charge) without stopping halfway:
 * tool results are not kept between messages, so the ids a later step needs exist only within this reply.
 */
export const TOOL_ROUNDS = 5;
/** What a contact gets when their turn failed, instead of no reply at all. */
export const FAILED_TURN_REPLY = 'Sorry, something went wrong on my side. Could you send that again?';
/**
 * The most tokens one assistant model call may produce, reasoning included. A chat reply or a tool call
 * needs far less, but without a cap a provider such as OpenRouter reserves the model's whole maximum
 * (65,536 for some) against the account's credit for every call, and refuses all of them once the
 * balance dips below that, so a contact gets no reply at all.
 */
export const REPLY_TOKENS = 8_192;
/** Distinct public pages one reply may read, enough for the two or three options a contact is offered. */
export const TURN_READS = 6;
/** Time kept back from the reply deadline for the model calls inside a read and the final tool-free answer. */
export const SYNTHESIS_MS = 40_000;
/** Browser visits one read can make: the page itself and the one link followed from it. */
export const READ_HOPS = 1;
/** The window browser lookups are counted over, matching the hourly sandbox quota they draw on. */
export const LOOKUP_WINDOW_MS = 3_600_000;
/** Governed browsers one contact may start per hour: ten fully read replies, so no contact can drain a project. */
export const CONTACT_LOOKUPS_PER_HOUR = 60;
/** Governed browsers one project's assistants may start per hour, kept under the default hourly sandbox quota (500). */
export const PROJECT_LOOKUPS_PER_HOUR = 400;

/** The reactions an assistant may put on a contact's message: the handful a person uses, so a model cannot send an odd or unkind one. */
export const REACTIONS = ['👍', '❤️', '🔥', '😂', '🙏', '🎉'];
/** Longest text read between the brackets of a reaction marker. */
export const REACTION_MARK_CHARS = 16;
