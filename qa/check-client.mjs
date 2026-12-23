import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The fixture build receives dummy credentials so Vite substitutions are detectable.
const keys = ['OPENROUTER_API_KEY', 'LICK_PROXY_KEY'];
const markers = keys.map(key => {
  const value = process.env[key];
  if (!value) throw new Error(`Missing fixture value for ${key}`);
  return value;
});
for (const entry of readdirSync('dist', { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const path = join(entry.parentPath, entry.name);
  const bytes = readFileSync(path);
  if ([...keys, ...markers].some(token => bytes.includes(token))) {
    throw new Error(`Server credential or variable name in public file ${path}`);
  }
}
