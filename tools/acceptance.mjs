// Three consecutive COMPLETE local pipelines on one frozen application/test/config snapshot.
// No live endpoints, reset CLI, dependency installs, Git writes or deployment actions.
// Existing fixture-owned scratch cleanup still occurs inside the original tests.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const previousUmask = process.umask(0o077);
const ist = () => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Calcutta', dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23' }).format(new Date()) + ' IST';
const run = `acceptance-${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}-${randomBytes(4).toString('hex')}`;
const privateDir = path.join(root, '.tmp', run);
const resultPath = path.join(root, 'reports', `${run}.json`);
fs.mkdirSync(privateDir, { recursive: true, mode: 0o700 });
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const git = (...args) => {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw new Error('GIT_READ_FAILED');
  return result.stdout;
};
const explicit = new Set(['package.json', 'package-lock.json', '.gitignore', 'render.yaml', 'vercel.json', 'backend/.env.example', 'frontend/.env.example']);
function snapshot() {
  const files = [...new Set(git('ls-files', '-c', '-o', '--exclude-standard', '-z').split('\0').filter(Boolean))]
    .filter((file) => explicit.has(file) || /^(backend|frontend|shared|e2e|tools)\//.test(file)
      && !file.endsWith('.evidence.json') && !file.endsWith('.md') && !file.split('/').some((part) => part.startsWith('.env')))
    .filter((file) => fs.existsSync(path.join(root, file)) && fs.statSync(path.join(root, file)).isFile()).sort();
  const manifest = files.map((file) => ({ path: file, sha256: hash(fs.readFileSync(path.join(root, file))) }));
  return { sha256: hash(JSON.stringify(manifest)), fileCount: files.length, manifest };
}
const frozen = snapshot();
const result = {
  run, startedIst: ist(), finishedIst: null, nodeVersion: process.versions.node,
  baselineCommit: git('rev-parse', 'HEAD').trim(), source: frozen,
  requiredConsecutivePipelines: 3, completedConsecutivePipelines: 0, success: false, pipelines: [],
  privateDiagnostics: `.tmp/${run}/`,
  limitations: ['Local isolated PostgreSQL/browser fixtures only; zero real verification emails.',
    'Native media uses synthetic devices on one machine, not physical-device or NAT/TURN certification.',
    'Lint is not configured. Type, syntax and build checks are not lint.',
    'No live deployment or provider/plan entitlement is established by these results.'],
};
function save() { fs.writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 }); }
function assertFrozen() { if (snapshot().sha256 !== frozen.sha256) throw new Error('APPLICATION_OR_TEST_SOURCE_CHANGED'); }
const reportFiles = (prefix) => fs.readdirSync(path.join(root, 'reports')).filter((file) => file.startsWith(prefix) && file.endsWith('.json'));
const withoutColor = (text) => text.replace(/\x1b\[[0-9;]*m/g, '');
let child = null;
let interrupted = false;
const interrupt = () => { interrupted = true; child?.kill('SIGTERM'); };
process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);

async function command(pipeline, key, binary, args, extra = {}) {
  assertFrozen();
  if (interrupted) throw new Error('INTERRUPTED');
  const label = `${pipeline.number}-${key}`;
  const log = path.join(privateDir, `${label}.log`);
  const fd = fs.openSync(log, 'wx', 0o600);
  const stage = { key, startedIst: ist(), finishedIst: null, command: [binary === process.execPath ? 'node' : binary, ...args], exitCode: null, pass: false, log: `.tmp/${run}/${label}.log` };
  pipeline.stages.push(stage); save();
  console.log(`Pipeline ${pipeline.number} of 3: ${key}`);
  const started = performance.now();
  const env = { ...process.env, NO_COLOR: '1', ...extra };
  delete env.FORCE_COLOR;
  let timedOut = false;
  let terminate, force;
  try {
    const exit = await new Promise((resolve) => {
      child = spawn(binary, args, { cwd: root, env, stdio: ['ignore', fd, fd] });
      child.once('error', () => resolve({ code: null, signal: 'SPAWN_FAILED' }));
      child.once('exit', (code, signal) => resolve({ code, signal }));
      // Existing harnesses have shorter watchdogs and ordered cleanup. This is the outer bound.
      terminate = setTimeout(() => { timedOut = true; child?.kill('SIGTERM');
        force = setTimeout(() => child?.kill('SIGKILL'), 20_000); }, 16 * 60_000);
    });
    stage.exitCode = exit.code; stage.signal = exit.signal;
  } finally {
    clearTimeout(terminate); clearTimeout(force); child = null; fs.closeSync(fd);
    stage.finishedIst = ist(); stage.seconds = Math.round((performance.now() - started) / 1000);
  }
  stage.pass = stage.exitCode === 0 && !timedOut && !interrupted;
  stage.logSha256 = hash(fs.readFileSync(log));
  save(); assertFrozen();
  if (!stage.pass) throw new Error(timedOut ? 'STAGE_TIME_LIMIT' : interrupted ? 'INTERRUPTED' : 'STAGE_EXIT_NONZERO');
  return { stage, output: withoutColor(fs.readFileSync(log, 'utf8')) };
}
async function unit(pipeline, key, args, expectedMinimum) {
  const { stage, output } = await command(pipeline, key, 'npm', args);
  const match = key === 'tools' ? /ℹ pass (\d+)/.exec(output) : /Tests\s+(\d+) passed\s+\((\d+)\)/.exec(output);
  const passed = match ? Number(match[1]) : 0;
  const total = match?.[2] ? Number(match[2]) : passed;
  if (passed < expectedMinimum || passed !== total) { stage.pass = false; save(); throw new Error('UNIT_COUNT_NOT_COMPLETE'); }
  stage.passed = passed; stage.total = total; save();
  console.log(`  ${key}: ${passed} of ${total}`);
}
async function browser(pipeline, key, script, prefix, minimum, extra = {}) {
  const before = prefix ? new Set(reportFiles(prefix)) : null;
  const existingOriginal = !prefix && fs.existsSync(path.join(root, 'reports', 'e2e-results.json')) ? hash(fs.readFileSync(path.join(root, 'reports', 'e2e-results.json'))) : null;
  let failure;
  try { await command(pipeline, key, process.execPath, [script, ...(key === 'original' ? ['--quiet'] : [])], extra); }
  catch (error) { failure = error; }
  finally {
    // Preserve contemporaneous original-server diagnostics before its next fixture reuses scratch.
    const serverLog = path.join(root, '.tmp', 'e2e', 'server.log');
    if (key === 'original' && fs.existsSync(serverLog)) fs.copyFileSync(serverLog, path.join(privateDir, `${pipeline.number}-original-server.log`), fs.constants.COPYFILE_EXCL);
  }
  const stage = pipeline.stages.at(-1);
  let file;
  if (prefix) {
    const created = reportFiles(prefix).filter((name) => !before.has(name));
    if (created.length !== 1) throw failure ?? new Error('EXPECTED_ONE_BROWSER_RESULT');
    file = created[0];
  } else {
    const bytes = fs.readFileSync(path.join(root, 'reports', 'e2e-results.json'));
    if (hash(bytes) === existingOriginal) throw failure ?? new Error('ORIGINAL_RESULT_NOT_REFRESHED');
    const parsed = JSON.parse(bytes);
    if (!/^\d{8}-\d{6}$/.test(parsed.runId)) throw new Error('INVALID_ORIGINAL_RUN_ID');
    file = `original-browser-${parsed.runId}.json`;
    fs.writeFileSync(path.join(root, 'reports', file), bytes, { flag: 'wx', mode: 0o600 });
  }
  const bytes = fs.readFileSync(path.join(root, 'reports', file));
  const evidence = JSON.parse(bytes);
  stage.result = `reports/${file}`; stage.resultSha256 = hash(bytes);
  stage.passed = evidence.passed; stage.total = evidence.checks?.length ?? 0;
  stage.pass = !failure && stage.exitCode === 0 && evidence.success !== false && evidence.failed === 0 && evidence.passed >= minimum
    && evidence.passed === stage.total && evidence.checks.every((check) => check.pass === true);
  if (prefix && evidence.realEmailsSent !== 0) stage.pass = false;
  if (key.includes('otp') || key.includes('link')) {
    stage.frontendMode = evidence.frontendMode;
    if (evidence.frontendMode !== (extra.TEAMTALK_E2E_REACT_MODE ?? 'production')) stage.pass = false;
  }
  if (key === 'collaboration') {
    // Teardown diagnostics must not disappear merely because the journey has finished.
    if (evidence.counts?.nodeNetworkBlocked !== 0 || evidence.counts?.serverWarnings !== 0 || evidence.counts?.serverErrors !== 0
      || evidence.cleanup?.complete !== true || evidence.cleanup?.poolDrain?.status !== 'passed' || evidence.cleanup.poolDrain.final !== 0) stage.pass = false;
  }
  if (key === 'tasks') {
    stage.frontendMode = evidence.execution?.frontendMode;
    if (stage.frontendMode !== 'production' || evidence.notRun !== 0 || evidence.planned !== stage.total
      || evidence.execution?.frontendBuild !== 'passed' || evidence.safety?.mailProvider !== 'disabled'
      || evidence.safety?.mediaAttempts !== 0 || evidence.safety?.guardBlocks !== 0 || evidence.safety?.violationsWaived !== 0) stage.pass = false;
  }
  if (key === 'workspace-sections') {
    stage.frontendMode = evidence.execution?.frontendMode;
    if (stage.frontendMode !== 'production' || evidence.notRun !== 0 || evidence.planned !== stage.total
      || evidence.execution?.frontendBuild !== 'passed' || evidence.safety?.emailProvider !== 'disabled'
      || evidence.safety?.mediaAttempts !== 0 || evidence.safety?.rtcAttempts !== 0 || evidence.safety?.guardBlocks !== 0
      || evidence.safety?.externalRequests !== 0 || evidence.safety?.metaRequests !== 0 || evidence.safety?.historyWriteAttempts !== 0
      || evidence.safety?.violationsWaived !== 0 || evidence.safety?.unresolvedWaived !== 0 || evidence.accessibility?.length < 34) stage.pass = false;
  }
  save();
  if (failure) throw failure;
  if (!stage.pass) throw new Error('BROWSER_RESULT_NOT_COMPLETE');
  console.log(`  ${key}: ${stage.passed} of ${stage.total}`);
}

try {
  save();
  for (let number = 1; number <= 3; number += 1) {
    assertFrozen();
    const pipeline = { number, startedIst: ist(), finishedIst: null, pass: false, stages: [] };
    result.pipelines.push(pipeline);
    const scripts = frozen.manifest.map((file) => file.path).filter((file) => /^(tools|e2e)\/.*\.mjs$/.test(file));
    // Only syntax-check local utilities, including the reset-capable helper; never execute that helper.
    await command(pipeline, 'syntax', process.execPath, ['-e', `const cp=require('node:child_process');for(const file of ${JSON.stringify(scripts)}){const r=cp.spawnSync(process.execPath,['--check',file],{stdio:'inherit'});if(r.status!==0)process.exit(r.status??1);}console.log('Syntax files: ${scripts.length}');`]);
    pipeline.stages.at(-1).scriptsChecked = scripts.length;
    await command(pipeline, 'typecheck', 'npm', ['run', 'typecheck']);
    await unit(pipeline, 'tools', ['run', 'test:tools'], 5);
    await unit(pipeline, 'backend', ['test', '--prefix', 'backend'], 874);
    await unit(pipeline, 'frontend', ['test', '--prefix', 'frontend'], 474);
    await command(pipeline, 'production-build', 'npm', ['run', 'build'], { NODE_ENV: 'production' });
    await browser(pipeline, 'original', 'e2e/run.mjs', null, 260);
    await browser(pipeline, 'link-production', 'e2e/employee.mjs', 'employee-browser-', 54, { TEAMTALK_E2E_REACT_MODE: 'production' });
    await browser(pipeline, 'otp-production', 'e2e/otp.mjs', 'otp-browser-', 33, { TEAMTALK_E2E_REACT_MODE: 'production' });
    await browser(pipeline, 'collaboration', 'e2e/collaboration.mjs', 'collaboration-browser-', 43);
    await browser(pipeline, 'roles-audit', 'e2e/rbac.mjs', 'rbac-browser-', 29);
    await browser(pipeline, 'tasks', 'e2e/tasks.mjs', 'tasks-browser-', 79);
    await browser(pipeline, 'workspace-sections', 'e2e/workspace-sections.mjs', 'workspace-sections-browser-', 83);
    await browser(pipeline, 'link-strictmode', 'e2e/employee.mjs', 'employee-browser-', 54, { TEAMTALK_E2E_REACT_MODE: 'development' });
    await browser(pipeline, 'otp-strictmode', 'e2e/otp.mjs', 'otp-browser-', 33, { TEAMTALK_E2E_REACT_MODE: 'development' });
    assertFrozen(); pipeline.pass = true; pipeline.finishedIst = ist();
    result.completedConsecutivePipelines = number; save();
    console.log(`Complete frozen-source pipelines: ${number} of 3`);
  }
  result.success = true;
} catch (error) {
  result.failure = { code: /^[A-Z_]+$/.test(error?.message) ? error.message : 'VALIDATION_DRIVER_ERROR', pipeline: result.pipelines.at(-1)?.number ?? null };
  process.exitCode = 1;
  console.log(`Acceptance stopped: ${result.failure.code}; ${result.completedConsecutivePipelines} of 3 complete pipelines. Private diagnostics retained.`);
} finally {
  result.finishedIst = ist(); save();
  process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
  process.umask(previousUmask);
  console.log(`Acceptance report: reports/${run}.json`);
}
