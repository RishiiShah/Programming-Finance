// Loads optional local env files (.env, nvidia.env) before service modules read process.env.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.NODE_ENV !== 'test') {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const name of ['.env', 'nvidia.env']) {
    const file = path.join(root, name);
    if (fs.existsSync(file)) process.loadEnvFile(file);
  }
}
