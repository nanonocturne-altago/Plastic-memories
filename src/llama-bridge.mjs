import { createInterface } from 'node:readline';
import { LocalLlama } from './local-llama.mjs';

const manager = new LocalLlama(process.argv[2], process.argv[3]);
const input = createInterface({ input: process.stdin });
input.on('line', async line => {
  let id;
  try {
    const message = JSON.parse(line);
    id = message.id;
    const result = await manager.request(message);
    process.stdout.write(JSON.stringify({ id, result }) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ id, error: error.message }) + '\n');
  }
});
input.on('close', () => manager.close());
