import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import manifest from '../dsh/package.json' with { type: 'json' };
import { sourceDigest } from '../src/program.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = join(root, 'dsh');
const destination = join(root, 'build', 'dsh');
const npm = process.env.npm_execpath;
if (!npm) throw new Error('请用 npm run build:dsh 生成插件包');
await mkdir(destination, { recursive: true });
const [pack] = JSON.parse(execFileSync(process.execPath, [
  npm, 'pack', source, '--ignore-scripts', '--json', '--pack-destination', destination,
], { encoding: 'utf8' }));
const names = ['package.json', 'README.md', ...manifest.files];
const actual = pack.files.map(file => file.path).sort();
if (pack.version !== manifest.version || JSON.stringify(actual) !== JSON.stringify(names.sort())) {
  throw new Error('插件包与发布清单不一致');
}
const archive = join(destination, pack.filename);
const sha256 = createHash('sha256').update(await readFile(archive)).digest('hex');
const release = { name: manifest.name, version: manifest.version, file: pack.filename,
  sourceSha256: await sourceDigest(source, names), sha256, files: actual };
await writeFile(archive + '.json', JSON.stringify(release, null, 2) + '\n');
console.log(archive);
