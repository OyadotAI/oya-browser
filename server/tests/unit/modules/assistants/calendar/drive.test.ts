/** Guard Drive query escaping and private command parsing with synthetic file metadata. */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { driveAction } from '../../../../../src/modules/assistants/calendar/drive.ts';
import { appIntent } from '../../../../../src/modules/assistants/calendar/apps.ts';
it('limits a search to the supplied literal filename, file titles and links', () => {
  assert.equal(appIntent("/googledrive Sam's plan").resource, "Sam's plan");
  assert.equal(appIntent('Find Sam’s plan in my Google Drive').kind, 'read');
  assert.equal(appIntent('Don’t find documents in my Google Drive').kind, 'usage');
  assert.equal(appIntent('/googledrive confirm code wrong').kind, 'usage');
  const query = driveAction.args("Sam's \\plan");
  assert.equal(query.q, "trashed = false and name contains 'Sam\\'s \\\\plan'");
  assert.equal(query.fields, 'files(name,webViewLink)');
  assert.equal(
    driveAction.result({
      files: [{ name: 'Plan', webViewLink: 'https://drive.google.com/open?id=abc', owner: 'private' }],
    }),
    'Plan · https://drive.google.com/open?id=abc',
  );
});
