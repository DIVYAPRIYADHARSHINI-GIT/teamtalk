// Entry point: `node src/server.ts`. Node runs the TypeScript directly, so there is no build step.
import { start } from './app.ts';
import { ConfigError, loadConfig } from './config.ts';
import { safeDbMessage } from './db.ts';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  const running = await start(config);

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[http] ${signal} received, shutting down`);
    // If something hangs, exit anyway before the host kills the process.
    setTimeout(() => process.exit(0), 8_000).unref();
    running
      .close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

process.on('unhandledRejection', (reason) => {
  console.error(`[error] unhandled rejection: ${safeDbMessage((reason as Error)?.stack ?? reason)}`);
});

main().catch((err) => {
  // Never print the connection string, even when the database refuses the connection.
  console.error(`TeamTalk could not start: ${safeDbMessage(err)}`);
  process.exit(1);
});
