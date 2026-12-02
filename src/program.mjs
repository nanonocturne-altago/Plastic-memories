import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import manifest from '../package.json' with { type: 'json' };

export async function sourceDigest(root, names) {
  const hash = createHash('sha256');
  for (const name of [...names].sort()) {
    const contents = await readFile(join(root, name));
    hash.update(name).update('\0').update(createHash('sha256').update(contents).digest());
  }
  return hash.digest('hex');
}

export async function readProgramBuild() {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const files = ['package.json', 'package-lock.json', 'dsh/package.json', 'dsh/cordis.patch.yml', 'dsh/ANSWERING.md'];
  for (const directory of ['src', 'dsh']) {
    const entries = await readdir(join(root, directory), { withFileTypes: true });
    files.push(...entries.filter(entry => entry.isFile() && entry.name.endsWith('.mjs'))
      .map(entry => `${directory}/${entry.name}`));
  }
  return { version: manifest.version, buildId: await sourceDigest(root, files) };
}
