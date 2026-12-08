# TeamTalk — local DB TLS and upload-quota changes

**Authoring checkpoint: 7 December 2026, Asia/Calcutta (IST). LOCAL ONLY.**

## Evidence status

**Parent update, 8 December 2026:** the combined648-test backend run passed, including the48 TLS-options
and10 upload-quota cases. This section preserves the author's earlier unrun checkpoint; final complete
acceptance is in [the current report](../../reports/TeamTalk_Roles_Database_Security_Update.md).

- **Pre-fix findings are source-derived, not reproduced failures.** This task ran no pre-fix baseline, backend test, HTTP server, PostgreSQL connection or remote connection.
- Regression tests below are **authored, not executed**. Their expected outcomes are not test results. The parent owns serial execution and retention of any failures.
- Executed checks: backend TypeScript `--noEmit --incremental false` exited **0**; Node `--check` on the five owned TypeScript files exited **0**; scoped runtime `git diff --check` reported no whitespace errors. These are static checks, not runtime, TLS-handshake or security validation.
- No commit, push, deployment, dependency installation, live request, environment/secret-file inspection, reset or cleanup run occurred. No security certification is claimed.

## Exact owned files

| File | Contract/change |
| --- | --- |
| [DB configuration](../src/db.ts) | New pure `databasePoolOptions(databaseUrl): PoolConfig`; `initDb` uses it. Generic idle-disconnect logging no longer interpolates arbitrary driver text. Query/transaction/retry helpers are otherwise unchanged. |
| [File routes](../src/routes/files.ts) | File inspection stays outside locks; authorization recheck, both quota reads and insert share one transaction. Download/list/delete contracts are unchanged. |
| [TLS regressions](db-tls-options.test.ts) | 48 intended pure/parser/fake-Pool cases; no database test helper or connections. |
| [Standalone TLS test config](db-tls.vitest.config.ts) | Opt-in focused runner with no global setup; avoids starting even throwaway PG for TLS configuration cases. |
| [Upload regressions](upload-quota.test.ts) | 10 intended in-process route/PostgreSQL cases in a dedicated throwaway database, one isolated schema per case. |
| [This evidence/handoff](db-upload-defensive.evidence.md) | Source findings, intended checks, lock order, caveats and parent commands; not a standalone pass report. |

No existing tests, migration files, configuration defaults, frontend files or ACL-service files were edited by this task. In particular, [migration 006](../migrations/006_admin_account_audit.sql) and the `PURGE_UNUSED_UPLOADS=false` default remain intact.

## 1. TLS policy and installed parser inspection

Inspected installed **pg 8.23.1 / pg-connection-string 2.14.1**, not an assumed parser:

- Installed parser: query keys are copied first, duplicate keys take the last value, query `host`/`port` override the authority, `ssl=0` becomes false, SSL modes/certificate paths can build a replacement `ssl` object, and libpq compatibility changes verification semantics. Certificate paths can cause synchronous file reads.
- Installed connection-parameter implementation: `Object.assign({}, config, parse(config.connectionString))` gives parsed URL options precedence over explicit Pool options; string `ssl=no-verify` also disables verification. Missing host/port may fall back to environment values.
- Installed TLS connection setup: TLS receives the selected host for certificate identity checking, sets SNI for DNS hosts, and rejects a server that refuses SSL rather than falling back to plaintext.

### Source-derived before state

The previous `initDb` treated any URL containing `sslmode=disable` as local regardless of destination. It removed several SSL query parameters but left `ssl`, and classified the authority while `pg` could use query `host` instead. These paths were found by reading source; no affected remote endpoint was contacted and no pre-fix exploit/reproduction was run.

### New options contract

1. Require `postgres:` or `postgresql:` with one explicit TCP host in the URL authority. Reject missing hosts, encoded hosts/socket paths, host lists, fragments, raw whitespace/backslashes and malformed credential/database escapes with a generic error that does not retain URL input.
2. Reject query destination overrides (`host`, `hostaddr`, `port`, `service`, `servicefile`, nested `connectionString`), including encoded key spellings and case variants. Even a redundant override is rejected rather than silently discarded or redirected.
3. Strip every `ssl*` query key, plus `uselibpqcompat` and `channel_binding`, before `pg` sees the URL. This includes `ssl`, duplicate SSL keys, SSL negotiation and certificate file options. No certificate file is read by the new helper.
4. Classify only the validated authority, for which the driver has no surviving destination override. Exact `localhost`, `127.0.0.1` and IPv6 `::1` use plaintext. All other supported hosts receive `{ rejectUnauthorized: true }`, including remote URLs asking for `ssl=0` or `sslmode=disable`.
5. Specify PostgreSQL SSL negotiation explicitly and put the default port `5432` into a URL that omitted it, preventing driver SSL-negotiation/port environment fallbacks. Explicit ports, database path, encoded credentials and non-TLS options such as schema `options` remain intact.
6. Keep the existing pool sizing/timeouts. Idle-pool errors now log only a fixed message, never the arbitrary driver error text.

**Compatibility caveats:** query-host/socket/service configurations are intentionally rejected; deployments relying on an implicit non-default port must put it in the authority. Certificate-path URL settings were already stripped in the old code and remain unsupported. Only the narrow loopback allowlist is plaintext; private-network hosts, aliases and other loopback spellings do not gain an automatic downgrade. There has been no real TLS handshake, certificate trust-chain test, DNS test or remote-service validation. The existing broader `safeDbMessage` helper was not rewritten or certified.

## 2. Transactional upload quotas

### Source-derived before state

The old upload handler ran pending count, global byte sum and insert as separate pool operations with no common serialization. Two requests could read the same remaining capacity before either inserted. No concurrent failing baseline was run by this task.

### New behavior

- Keep the cheap preflight access check and all upload/thumbnail inspection, text extraction and SHA-256 work outside the transaction.
- Reuse the shared `withContentActor` helper added by the ACL agent; this task did not edit that helper. It establishes READ COMMITTED, checks current account eligibility/role and the live session under locks, and checks session expiry again before commit.
- Acquire one workspace/database-wide transaction advisory lock, **positive bigint `727409`**.
- Acquire channel `FOR SHARE`, then re-read channel/membership and re-run `assertCanPost(..., true)` in a separate statement after any waits. The `true` reply allowance is unchanged: uploading an attachment does not itself authorize a top-level announcement post.
- Run pending count and total byte sum through that same transaction, then insert and verify the returned row before commit.
- Preserve the 20-pending-files-per-uploader cap, original `400 bad_request` pending error text, original `507 storage_full` error/text, file-size/type caps, stored original/thumbnail bytes, and uploader-only pending download/thumbnail behavior.
- No quota-driven cleanup, deletion, attachment mutation or retry was added. Explicit user deletion remains unchanged. The byte budget still means `sum(files.size)` of originals, not thumbnail/database/index overhead.

### Lock order / coordination contract

```text
BEGIN / SET TRANSACTION ISOLATION LEVEL READ COMMITTED
  -> shared account-mutation advisory gate 727408 (withContentActor)
  -> actor user FOR SHARE
  -> live actor session FOR SHARE
  -> exclusive upload-quota advisory lock 727409
  -> channel FOR SHARE
  -> fresh read/post permission checks
  -> pending count + global original-byte sum
  -> INSERT new file (ordinary FK KEY SHARE on referenced actor/channel)
  -> final session-expiry check
COMMIT (or ROLLBACK, releasing every transaction lock)
```

The channel SHARE conflicts with the ACL agent's channel `FOR NO KEY UPDATE` used for membership/archive changes and content writes, but permits ordinary FK KEY SHARE. There is no lock upgrade, existing-file lock or thread/message lock in the upload path. No other production path currently acquires `727409`; do not acquire it later while already holding a channel lock. Account shared-gate and user/session ordering are inherited from the shared helper, rather than introducing a second auth-lock protocol.

Inspected namespaces: migrations `727401`, signup `727402`, seed `727403`, two-int email lock namespace `727405`, delivery `727406`, bootstrap `727407`, account gate `727408`, and negative-bigint per-user call locks. The new positive bigint singleton is distinct.

**Integration dependency:** the parent must keep the ACL agent's `withContentActor` export and channel-lock protocol with this change. Both exist in the current checkout, and the backend typecheck passed against them. No duplicate helper was added to the two owned runtime files.

**Limits:** all API uploads participate, but arbitrary SQL, startup seeding or a future file-size/pending-count-increasing writer would need this same lock protocol. Existing attachment/deletion operations only decrease pending count or used bytes; a concurrent decrease can conservatively cause a quota rejection, not an oversubscription. Files are not purged to make space. Holding the quota lock while waiting for a channel or inserting bytes can serialize uploads across channels; this is a small-workspace correctness tradeoff, not a throughput benchmark.

## Intended regression checks — UNRUN

### Pure TLS/configuration cases (48)

- Installed parser precedence for host, port, duplicate keys and SSL disable.
- Remote certificate verification after the actual installed parser, across ordinary settings, SSL-disable/no-verify forms, duplicate/encoded keys, certificate paths, libpq compatibility, binding and negotiation options.
- Intended loopback plaintext and rejection of plaintext classification for aliases/private/remote IPs.
- Preserved endpoint/credential/non-TLS options and pool limits.
- Destination ambiguity/malformed URLs rejected before the fake Pool is constructed, without retaining raw input.
- Fake-Pool initialization/close and fixed idle-error logging. No `connect()`/`query()` exists on the fake except a guard that throws.

### Local PostgreSQL/route cases (10)

1. **Global byte limit × two isolation defaults:** two users on different channels, actual retained bytes leaving exactly one incoming file's capacity. Both requests must be observed waiting on the actual advisory lock before it is released. Expect one `201`, one `507`, exactly one new row, exact cap, old row/byte digests unchanged. Repeat with the pool default SERIALIZABLE to catch a stale-snapshot implementation.
2. **Pending-per-user limit × two isolation defaults:** 19 pending files across channels, two simultaneous uploads by the same user. Expect one `201`, one `400`, exactly 20 pending; another user's ordinary upload still succeeds. Repeat with a SERIALIZABLE default.
3. Ordinary text/image/thumbnail uploads persist exact bytes and metadata; pending originals/thumbnails are invisible to another member and an outsider admin; pending uploads stay out of the files tab; old attached and old pending rows stay intact.
4. Outsider Member and Admin receive `404` for private upload/list/download/thumbnail attempts, with file/content snapshots unchanged.
5. Per-file size and content-type rejection preserve every existing row.
6. **Permission recheck × two cases:** commit archive or an intentional fixture membership removal while the upload waits for quota; expect `403` or `404` after release, with file bytes/rows unchanged.
7. Inject a controlled error **after the real insert but before commit**, verify rollback/preservation and released locks, then explicitly retry successfully. This does not claim every transport failure implies no committed side effects.

The PG suite uses the existing injected localhost:54310 throwaway cluster only, validates database identity and its expected project-local `.tmp/test-pg` data directory, then creates a uniquely named dedicated database (collision is an error, not reuse/reset). It migrates every current migration into isolated schemas. A fixture trigger rejects **any file DELETE**, including zero-match statements. Row snapshots include all metadata and bytea; assertions expose only counts, statuses, booleans and digests. One scenario intentionally removes a fixture membership to test ACL rechecking; no file/content rows are deleted. Teardown closes resources only; existing global teardown owns cluster disposal.

**Harness caveat:** these are final Express-handler calls with synthetic already-parsed parts and real fixture sessions, not multipart/HTTP/rate-limit/initial-middleware acceptance tests. No HTTP listener or live request is used. Only PostgreSQL integration cases make loopback DB connections when the parent runs them. TLS configuration cases can use the separate no-global-setup config below.

## Parent-only execution handoff

Working directory for every command below:
The project's `backend/` directory.

**Do not run concurrently with another backend/acceptance invocation:** the ordinary global setup owns one shared throwaway PG directory/port. These commands were **not executed by this task**:

```sh
node node_modules/vitest/vitest.mjs run --config tests/db-tls.vitest.config.ts
node node_modules/vitest/vitest.mjs run tests/upload-quota.test.ts
```

After all agents' edits settle, the parent should also execute the existing full backend suite serially and retain any failures. A passing static check here is not a substitute for that integration run.
