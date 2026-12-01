/** Pin which builder-attached strings a model may choose to open. */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { builderUrls, allowedUrl, normalise } from '../../../../src/modules/assistants/sources.ts';

/** A program with one function whose attached rows hold the given cells. */
const program = (cells) => ({ tools: [{ data: { rows: [cells] } }] });

it('collects plain website addresses from nested function data', () => {
  const urls = builderUrls(program(['Venue', 'http://www.gbyogabath.co.uk/', 'BA2']));
  assert.deepEqual([...urls], ['http://www.gbyogabath.co.uk/']);
});
it('gives a bare host https', () => {
  assert.equal(normalise('bath-yoga.co.uk/classes'), 'https://bath-yoga.co.uk/classes');
});
it('does not read a price or postcode as an address', () => {
  assert.deepEqual([...builderUrls(program(['12.50', 'BA2 4AB', '£9']))], []);
});
it('leaves out addresses carrying a query or fragment', () => {
  assert.deepEqual([...builderUrls(program(['https://a.test/x?key=s', 'https://a.test/#t']))], []);
});
it('rejects a non-string or unparseable request', () => {
  const allowed = builderUrls(program(['https://a.test/']));
  assert.equal(allowedUrl(allowed, 42), undefined);
  assert.equal(allowedUrl(allowed, 'https://'), undefined);
  assert.equal(allowedUrl(allowed, 'https://a.test'), 'https://a.test/');
});
it('tolerates a program with no tools or data', () => {
  assert.equal(builderUrls(undefined).size, 0);
  assert.equal(builderUrls({ tools: [{}] }).size, 0);
});
