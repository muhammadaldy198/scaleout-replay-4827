// SPDX-License-Identifier: MIT
// Entrypoint: agent-fun/replay/v2 over stdin/stdout. One JSON message per line in, one reply per batch out.
import { createInterface } from 'node:readline';
import { Strategy } from './strategy.ts';

const PROTOCOL = 'agent-fun/replay/v2';
let bot: Strategy | null = null;

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    if (msg.protocol !== PROTOCOL) throw new Error(`unsupported protocol ${msg.protocol}`);
    bot = new Strategy(msg);
  } else if (msg.type === 'batch') {
    if (bot === null) throw new Error('batch before hello');
    const orders = bot.onBatch(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
