// Theta Ledger — sandbox entrypoint for predicted-options-all-week-01.
// Node 22, standard library only, offline. The live bot (node/bot.mjs) runs on
// our own infrastructure against api.predicted.gg; this program's only scored
// job is copying the bind receipt PREDICTED.json from the repository root
// (/bot) to /output/PREDICTED.json, byte-identically on every run.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
} catch (err) {
  console.error(`theta-ledger: PREDICTED.json copy failed from ${botDir}: ${(err as Error).message}`);
  process.exit(1);
}
console.log('theta-ledger: PREDICTED.json copied to output');
