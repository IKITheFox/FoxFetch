import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

/** Build-time only: one deterministic identity shared by all execution worlds. */
export function computeAgentBuildId(root: string): string {
  const files = [
    'package.json',
    'pnpm-lock.yaml',
    'wxt.config.ts',
    'tsconfig.json',
    'scripts/agent-build-identity.ts',
    'scripts/private-main-proof-plugin.ts',
    'scripts/bilibili-static-order.ts',
  ];
  const walk = (relative: string): void => {
    const directory = lstatSync(path.join(root, relative));
    if (!directory.isDirectory() || directory.isSymbolicLink())
      throw new Error('Agent build identity requires unlinked source directories');
    for (const name of readdirSync(path.join(root, relative))) {
      const file = `${relative}/${name}`;
      const stat = lstatSync(path.join(root, file));
      if (stat.isSymbolicLink()) throw new Error('Agent build identity rejects linked inputs');
      if (stat.isDirectory()) walk(file);
      else if (stat.isFile()) files.push(file);
      else throw new Error('Agent build identity requires regular inputs');
      if (files.length > 4096) throw new Error('Agent build input limit exceeded');
    }
  };
  for (const directory of ['src', 'public', 'patches']) walk(directory);
  const hash = createHash('sha256');
  for (const file of files.sort()) {
    const location = path.join(root, file);
    const stat = lstatSync(location);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024)
      throw new Error('Agent build identity requires bounded regular inputs');
    const name = Buffer.from(file, 'utf8');
    const bytes = readFileSync(location);
    hash.update(`${name.length}:`).update(name).update(`${bytes.length}:`).update(bytes);
  }
  return `foxfetch-media-agent-source-v1-${hash.digest('hex')}`;
}
