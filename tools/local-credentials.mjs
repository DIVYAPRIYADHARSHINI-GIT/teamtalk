// Local-only credentials, persisted outside the database directory so initdb still sees an empty
// directory. The adjacent *.credentials.json file is private (0600) and excluded from Git.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export function localCredentials(dataDir, env = {}) {
  const file = `${dataDir}.credentials.json`;
  if (fs.existsSync(file)) {
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      throw new Error('The local credentials file is unreadable. Restore your private copy; no data was changed.');
    }
    if (typeof saved?.databasePassword !== 'string' || saved.databasePassword.length < 1 || typeof saved.jwtSecret !== 'string' || saved.jwtSecret.length < 32) {
      throw new Error('The local credentials file is invalid. Restore your private copy; no data was changed.');
    }
    return saved;
  }
  if (fs.existsSync(path.join(dataDir, 'PG_VERSION')) && !env.DEV_DB_PASSWORD) {
    throw new Error('This existing database predates generated credentials. Supply its existing password through DEV_DB_PASSWORD, or choose a new DEV_DB_DIR. No data was changed.');
  }
  const saved = {
    databasePassword: env.DEV_DB_PASSWORD || randomBytes(24).toString('hex'),
    jwtSecret: randomBytes(32).toString('hex'),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, `${JSON.stringify(saved)}\n`, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code === 'EEXIST') return localCredentials(dataDir, env);
    throw new Error('The private local credentials file could not be saved. No database was changed.');
  }
  return saved;
}
