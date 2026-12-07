// Test-fixture shutdown only. pg-pool removes clients from its list before their physical
// connection-end callbacks finish, so pool.end() can resolve just before PostgreSQL sees them go.
// Observe server-side closure before stopping the private test cluster; never terminate sessions.
export async function waitForAppConnectionsToClose(pg, database) {
  const observer = pg.getPgClient(database, '127.0.0.1');
  await observer.connect();
  let initial = null;
  try {
    for (let checks = 1; checks <= 40; checks += 1) {
      const result = await observer.query("select count(*)::int as n from pg_stat_activity where datname=current_database() and application_name='teamtalk' and pid<>pg_backend_pid()");
      const remaining = result.rows[0].n;
      initial ??= remaining;
      if (remaining === 0) return { initial, final: remaining, checks };
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('APPLICATION_DATABASE_CONNECTIONS_DID_NOT_CLOSE');
  } finally { await observer.end(); }
}
