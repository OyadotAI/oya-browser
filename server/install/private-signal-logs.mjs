/** Suppress dependency diagnostics that log private WhatsApp session objects; refuse unexpected package changes. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
const protocol = createRequire(createRequire(import.meta.url).resolve('baileys'));
const root = path.dirname(protocol.resolve('libsignal/package.json'));
const hash = (source) => createHash('sha256').update(source).digest('hex');
/** Shadow the console only within these dependency modules, preserving the server's own diagnostics. */
const quiet = '\nconst console = Object.freeze({info(){},warn(){},error(){}});\n';
const files = {
  'session_record.js': '604d6d8ded9d316f7e8367c45759f6449be743c5aabe142db3412eff4e89ab35',
  'session_cipher.js': '031b3282489ffec6a0cab23520bdf956a5bf4d15c57cb868e89fa6643255cd2b',
  'session_builder.js': 'e5bad7e4bf4a7164b7d2a8a37e3ab07988936b7bfc2fcdad684ac358b7981afb',
  'queue_job.js': 'd581518bab0da98ddc71cd6616bab769e0de413ec007454b7d42804ee3f244f3',
  'curve.js': 'a45c682103f1ab047a24497db2175dec5605495d8c0f4c11354b347d31950f6a',
};
/** Compare exact installed sources before modifying them. Repeated installs are idempotent. */
function ensure(file, expected, check) {
  const target = path.join(root, 'src', file);
  const source = fs.readFileSync(target, 'utf8');
  if (source.endsWith(quiet) && hash(source.slice(0, -quiet.length)) === expected) return;
  if (check || hash(source) !== expected) throw new Error('Unverified Signal dependency: run npm ci in server.');
  fs.writeFileSync(target, source + quiet);
}
/** Check on adapter startup too, because an installation may have disabled package scripts. */
export default function verify(check = true) {
  for (const [file, expected] of Object.entries(files)) ensure(file, expected, check);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) verify(false);
