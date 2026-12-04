/** Replies leave as chat text: WhatsApp formatting and plain links, never markdown. */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { chatText } from '../../../../src/modules/assistants/chat-format.ts';

it('writes a labelled link as its name and plain address', () => {
  assert.equal(
    chatText('Try [YogaKave](https://www.yogakave.com/timetable).'),
    'Try YogaKave: https://www.yogakave.com/timetable.',
  );
});
it('keeps a link labelled with its own address as just the address', () => {
  assert.equal(chatText('[https://a.test/x](https://a.test/x)'), 'https://a.test/x');
});
it('turns markdown bold and headings into chat bold', () => {
  assert.equal(
    chatText('## Options\n**Thursday 3 December** after 6 pm'),
    '*Options*\n*Thursday 3 December* after 6 pm',
  );
});
it('turns star bullets into dashes so they do not read as bold', () => {
  assert.equal(chatText('* Vinyasa 18:00\n* Sculpt 18:30'), '- Vinyasa 18:00\n- Sculpt 18:30');
});
it('replaces a long dash with a hyphen, so a time range stays a range', () => {
  assert.equal(chatText('Thursday 10 December — what time?'), 'Thursday 10 December - what time?');
});
it('leaves plain chat text and existing chat bold alone', () => {
  const text = 'Vinyasa is at *18:00* tomorrow, 10 spots left. Want it? https://a.test/t';
  assert.equal(chatText(text), text);
});

const { splitReaction } = await import('../../../../src/modules/assistants/chat-format.ts');
it('splits a leading reaction marker from the words', () => {
  assert.deepEqual(splitReaction('[react:🔥] Great news.'), { text: 'Great news.', reaction: '🔥' });
});
it('drops a reaction that is not allowed but still removes its marker', () => {
  assert.deepEqual(splitReaction('[react:🤖] Hello.'), { text: 'Hello.' });
});
it('removes a marker written mid-reply so a contact never sees it', () => {
  assert.deepEqual(splitReaction('Sure. [react:👍] See you then.'), { text: 'Sure. See you then.', reaction: '👍' });
});
it('accepts a heart written without its variation selector', () => {
  assert.equal(splitReaction('[react:❤] Thanks.').reaction, '❤️');
});
it('leaves a reply with no marker unchanged', () => {
  assert.deepEqual(splitReaction('The class is at 18:00.'), { text: 'The class is at 18:00.' });
});

it('never restyles an address or inline code', () => {
  const text = 'See https://ex.com/a__b__c?q=1 and run `__init__` first.';
  assert.equal(chatText(text), text);
});
it('turns a bold heading and triple-star emphasis into single chat bold', () => {
  assert.equal(chatText('### **Monday**\n***both***'), '*Monday*\n*both*');
});
it('takes a reaction whose closing bracket the model dropped, and never shows the marker', () => {
  assert.deepEqual(splitReaction('[react:🎉 Glad you enjoyed it!'), { text: 'Glad you enjoyed it!', reaction: '🎉' });
});
it('takes a bracketed emoji written without react: as the reaction and never shows it', () => {
  assert.deepEqual(splitReaction('[🔥] Great.'), { text: 'Great.', reaction: '🔥' });
});
it('leaves a bracketed emoji that is not an allowed reaction as written', () => {
  for (const text of ['[🤖] Hi.', 'Booked [✅]\nPaid [❌]', '[©] 2026'])
    assert.deepEqual(splitReaction(text), { text });
});
it('takes a bracketed emoji at the end of a reply as the reaction', () => {
  assert.deepEqual(splitReaction('See you then. [👍]'), { text: 'See you then.', reaction: '👍' });
});
it('prefers an explicit react: marker over a bracketed emoji', () => {
  assert.deepEqual(splitReaction('[👍] Done. [react:🔥]'), { text: 'Done.', reaction: '🔥' });
});
it('leaves brackets holding words, numbers, several emoji or a mid-reply emoji as written', () => {
  for (const text of ['See [1] and [note].', 'Rated [⭐⭐⭐].', '[🔥 hot deals] today.', 'Booked [✅]\nPaid [❌] now'])
    assert.deepEqual(splitReaction(text), { text });
});
it('removes a marker that names a reaction in words', () => {
  assert.deepEqual(splitReaction('[react:thumbsup] Done.'), { text: 'Done.' });
});
