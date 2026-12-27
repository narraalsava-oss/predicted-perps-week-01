// Tidebound Momentum Perps — sandbox entrypoint (Node 22, stdlib only, offline).
// The make.fun sandbox only needs the bind receipt: copy PREDICTED.json from the
// repository root (/bot) to /output/PREDICTED.json, byte for byte, every run.
// Live trading happens outside the sandbox in node/bot.mjs on our own infra.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
console.log('PREDICTED.json copied to /output');
