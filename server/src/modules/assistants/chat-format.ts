/** Turn a model reply into what a messaging app shows well: chat formatting and plain links, never markdown. */
import { REACTION_MARK_CHARS, REACTIONS } from './constants.ts';

/** What a rule writes in place of a match. */
type Replacement = string | ((match: string, inner: string) => string);
/** One markdown habit and what a chat app shows instead; applied in order. */
const RULES: [RegExp, Replacement][] = [
  // A markdown bullet star would read as the start of bold.
  [/^(\s*)\* (?=\S)/gm, '$1- '],
  [/\*\*\*(?=\S)([^*\n]+?)\*\*\*/g, '*$1*'],
  [/\*\*(?=\S)([^*\n]+?)\*\*/g, '*$1*'],
  [/__(?=\S)([^_\n]+?)__/g, '*$1*'],
  [/~~(?=\S)([^~\n]+?)~~/g, '~$1~'],
  // After bold, so a heading that was also bold does not end up doubly starred.
  [/^#{1,6}\s+(.+?)\s*#*$/gm, (_match, inner) => '*' + inner.replace(/\*/g, '') + '*'],
  // A dash a person would not type on a phone; a hyphen keeps "9am - 10am" a range.
  [/\s*\u2014\s*/g, ' - '],
];
/** Markdown links: one labelled with its own address is just the address; otherwise name it, then give the address. */
const LINKS: [RegExp, string][] = [
  [/\[(https?:\/\/[^\]\s]+)\]\(\1\)/g, '$1'],
  [/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1: $2'],
];
/** Addresses and inline code, which are kept exactly: restyling "__" or "**" inside a link would break it. */
const VERBATIM = /https?:\/\/[^\s*]+|`[^`\n]*`/g;
/** Stands in for a kept span while the rules run; a control character no reply contains. */
const HOLD = '\u0000';
/** Applies each rule in turn. */
const apply = (rules: [RegExp, Replacement][], text: string) =>
  rules.reduce((out, [from, to]) => out.replace(from, to as string), text);
/** The reply as a person would text it. Models write markdown out of habit whatever the prompt says, so this is enforced here. */
export function chatText(reply: string) {
  const kept: string[] = [];
  const held = apply(LINKS, reply).replace(VERBATIM, (span) => HOLD + (kept.push(span) - 1) + HOLD);
  return apply(RULES, held).replace(new RegExp(HOLD + '(\\d+)' + HOLD, 'g'), (_hold, index) => kept[Number(index)]);
}

/**
 * A reaction the model asked for, written in the reply as [react:X]. Models sometimes drop the closing bracket, so an
 * emoji straight after the opening is taken with or without it; a contact once received a bare "[react:🎉 Glad…".
 */
const MARK = new RegExp(
  `\\[react:\\s*(?:([^\\]\\s\\p{L}\\p{N}]{1,${REACTION_MARK_CHARS}})\\s*\\]?|[^\\]\\n]{0,${REACTION_MARK_CHARS}}\\])\\s*`,
  'giu',
);
/** Emoji compare without the variation selector, which models add or drop at will. */
const bare = (emoji: string) => emoji.replace(/\uFE0F/g, '').trim();
/** A reply's words, and the reaction that goes on the contact's own message. */
interface Split {
  /** What the contact reads. */
  text: string;
  /** One of REACTIONS, when the model asked for an allowed one. */
  reaction?: string;
}
/**
 * Separate the reaction marker from the words. The marker is always removed, so a contact never sees it; the
 * reaction is kept only when it is one of the allowed few.
 */
export function splitReaction(reply: string): Split {
  const asked = [...reply.matchAll(MARK)][0]?.[1];
  const reaction = asked === undefined ? undefined : REACTIONS.find((allowed) => bare(allowed) === bare(asked));
  return { text: reply.replace(MARK, '').trim(), ...(reaction && { reaction }) };
}
