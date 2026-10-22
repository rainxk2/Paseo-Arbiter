#!/usr/bin/env node
// Run the existing two API reviewer slots (one when the operator turned cross-review off), then
// validate their sealed evidence in code.
// No model IDs, credentials, provider settings, implementation, or merge operations live here.
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_REPORT_BYTES = 256 * 1024;
const MAX_ARTIFACT_BYTES = 32 * 1024 * 1024;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const suffix = (attempt) => attempt === 1 ? '' : `-a${attempt}`;
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const nonempty = (s) => typeof s === 'string' && s.trim().length > 0;
const assert = (ok, reason) => { if (!ok) throw new Error(reason); };

// The operator's switch: `reviewer.independentEnabled: false` in roles.json drops the cross-review.
// Only an explicit false turns it off; a missing or unreadable file keeps both reviews.
export function crossReviewEnabled(home = process.env.COMMITTEE_HOME || path.join(homedir(), '.committee')) {
  try {
    return json(path.join(home, 'roles.json'))?.reviewer?.independentEnabled !== false;
  } catch {
    return true;
  }
}

function atomicJson(file, value) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
    renameSync(tmp, file);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

function within(root, file) {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// Resolve existing paths, including symlinks, before trusting an evidence reference.
function localFile(root, rel) {
  assert(nonempty(rel) && !path.isAbsolute(rel), 'artifact_path_invalid');
  const resolved = realpathSync(path.resolve(root, rel));
  assert(within(realpathSync(root), resolved), 'artifact_outside_run');
  assert(statSync(resolved).isFile(), 'artifact_not_file');
  return resolved;
}

export function visualRequirement(policy, files) {
  const reasons = [];
  if (policy.visualRequested === true) reasons.push('user-requested');
  if (policy.frontend === true) reasons.push('frontend-declared');
  if (files.some((file) =>
    /\.(?:jsx|tsx|vue|svelte|html?|css|scss|sass|less|svg|png|jpe?g|webp|gif|tmx|tsxmap)$/i.test(file) ||
    /(?:^|\/)(?:frontend|front-end|client|ui|components|pages|screens|views|templates|styles|assets)(?:\/|$)/i.test(file)
  )) reasons.push('visual-files-changed');
  return { required: reasons.length > 0, reasons };
}

export function validatePolicy(policy) {
  assert(policy && policy.schemaVersion === 1, 'verification_schema_invalid');
  assert(typeof policy.baseCommit === 'string' && SHA.test(policy.baseCommit), 'base_commit_must_be_full_sha');
  for (const key of ['frontend', 'visualRequested']) {
    assert(typeof policy[key] === 'boolean', `${key}_must_be_boolean`);
  }
  assert(Array.isArray(policy.checks) && policy.checks.length > 0, 'acceptance_checks_required');
  const ids = new Set();
  for (const check of policy.checks) {
    assert(check && typeof check.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(check.id) && nonempty(check.description), 'acceptance_check_invalid');
    assert(!ids.has(check.id), 'acceptance_check_duplicate');
    ids.add(check.id);
  }
  return policy;
}

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
}

function snapshot(repo, base) {
  const commit = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  git(repo, ['merge-base', '--is-ancestor', base, commit]);
  assert(git(repo, ['status', '--porcelain', '--untracked-files=normal']).trim() === '', 'worktree_not_clean');
  const files = git(repo, ['diff', '--no-renames', '--name-only', '-z', base, commit]).split('\0').filter(Boolean);
  return { commit, files };
}

function imageBytes(bytes) {
  return (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) ||
    (bytes.length >= 12 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) ||
    (bytes.length >= 12 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii'))) ||
    (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP');
}

function validateArtifact(root, artifact, image = false) {
  assert(artifact && HASH.test(artifact.sha256), 'artifact_hash_invalid');
  const file = localFile(root, artifact.path);
  const size = statSync(file).size;
  assert(size > 0 && size <= MAX_ARTIFACT_BYTES, 'artifact_size_invalid');
  const bytes = readFileSync(file);
  assert(hash(bytes) === artifact.sha256, 'artifact_hash_mismatch');
  if (image) assert(imageBytes(bytes), 'visual_artifact_not_image');
}

// Markdown remains the report and the existing .done file remains its completion boundary.
// Only one explicitly tagged JSON block is accepted; prose cannot imply approval.
export function parseReport(text) {
  assert(!text.includes('<!-- orchestration role stub'), 'review_is_stub');
  const blocks = [...text.matchAll(/^```orchestration-review\s*\r?\n([\s\S]*?)^```[ \t]*$/gm)];
  assert(blocks.length === 1, 'review_record_missing_or_ambiguous');
  return JSON.parse(blocks[0][1]);
}

export function validateReport(record, context, reviewer, root) {
  assert(record && record.schemaVersion === 1, 'review_schema_invalid');
  assert(record.task === context.task && record.attempt === context.attempt, 'review_task_or_attempt_mismatch');
  assert(record.commit === context.commit, 'review_commit_mismatch');
  assert(record.contextSha256 === context.contextSha256, 'review_context_mismatch');
  assert(record.reviewer === reviewer, 'reviewer_identity_mismatch');
  assert(['accept', 'reject', 'blocked'].includes(record.verdict), 'review_verdict_invalid');
  assert(nonempty(record.summary) && record.summary.length <= 2000, 'review_summary_invalid');
  assert(Array.isArray(record.checks), 'review_checks_missing');
  const seen = new Set();
  const expected = new Set(context.checks.map((c) => c.id));
  for (const check of record.checks) {
    assert(check && expected.has(check.id) && !seen.has(check.id), 'review_check_unknown_or_duplicate');
    seen.add(check.id);
    assert(['pass', 'fail', 'blocked'].includes(check.status), 'review_check_status_invalid');
    assert(nonempty(check.observation), 'review_check_observation_missing');
    if (check.status !== 'blocked') validateArtifact(root, check.evidence);
  }
  assert(seen.size === expected.size, 'review_check_coverage_incomplete');
  const visual = record.visual;
  assert(visual && ['pass', 'fail', 'blocked', 'not-required'].includes(visual.status), 'visual_status_invalid');
  assert(Array.isArray(visual.images), 'visual_images_invalid');
  if (context.visual.required) assert(visual.status !== 'not-required', 'required_visual_check_skipped');
  if (['pass', 'fail'].includes(visual.status)) {
    assert(nonempty(visual.observation) && visual.images.length > 0, 'visual_evidence_missing');
    for (const image of visual.images) {
      assert(nonempty(image.observation), 'image_observation_missing');
      validateArtifact(root, image, true);
    }
  }
  if (record.verdict === 'accept') {
    assert(record.checks.every((c) => c.status === 'pass'), 'accept_with_unpassed_checks');
    assert(context.visual.required ? visual.status === 'pass' : ['pass', 'not-required'].includes(visual.status), 'accept_without_visual_clearance');
  }
  return record;
}

function sealed(file) {
  return existsSync(file) && existsSync(`${file}.done`) && statSync(file).size > 0 && statSync(file).size <= MAX_REPORT_BYTES &&
    !readFileSync(file, 'utf8').includes('<!-- orchestration role stub');
}

function contextFor(o) {
  assert(/^t\d{3,}$/.test(o.task), 'task_id_invalid');
  assert(Number.isSafeInteger(o.run) && o.run > 0, 'run_number_invalid');
  assert(Number.isSafeInteger(o.attempt) && o.attempt > 0, 'attempt_invalid');
  const root = realpathSync(o.dir);
  const taskDir = realpathSync(path.join(root, 'tasks', o.task));
  assert(within(root, taskDir), 'task_outside_run');
  const policyFile = localFile(root, path.join('tasks', o.task, 'verification.json'));
  const policy = validatePolicy(json(policyFile));
  const briefFile = localFile(root, o.brief);
  const repo = realpathSync(readFileSync(path.join(taskDir, '.worktree'), 'utf8').trim());
  assert(!within(repo, root), 'run_directory_inside_worktree');
  const state = snapshot(repo, policy.baseCommit);
  const data = {
    schemaVersion: 1, task: o.task, run: o.run, attempt: o.attempt,
    baseCommit: policy.baseCommit, commit: state.commit, worktree: repo,
    brief: path.relative(root, briefFile), briefSha256: hash(readFileSync(briefFile)),
    policySha256: hash(readFileSync(policyFile)), checks: policy.checks,
    changedFiles: state.files, visual: visualRequirement(policy, state.files),
    // Present only when off, so attempts reviewed before the switch existed keep their hashes.
    ...(o.crossReview === false ? { crossReview: false } : {}),
  };
  const context = { ...data, contextSha256: hash(JSON.stringify(data)) };
  return { root, taskDir, repo, briefFile, context };
}

export function reviewArguments(o, brief, independent = false) {
  return [
    '--dir', path.resolve(o.dir), '--run', String(o.run), '--role', 'reviewer',
    '--task', o.task, '--brief', brief, '--attempt', String(o.attempt),
    ...(independent ? ['--independent'] : []),
    ...(o.timeout ? ['--timeout', o.timeout] : []),
  ];
}

function dispatch(args, logfile) {
  return new Promise((resolve, reject) => {
    // Redirect potentially verbose output to a file, not the premium lead's context.
    const child = spawn(process.execPath, [path.join(HERE, 'run-role.mjs'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const capture = (data) => {
      tail = (tail + data.toString()).slice(-128 * 1024);
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    child.once('error', reject);
    child.once('close', (code) => {
      writeFileSync(logfile, tail || `runner exit: ${code}\n`);
      resolve(code);
    });
  });
}

export async function reviewTask(options, { runRole = dispatch } = {}) {
  const o = { attempt: 1, checkOnly: false, ...options };
  o.crossReview ??= crossReviewEnabled();
  const { root, taskDir, repo, briefFile, context } = contextFor(o);
  const tag = suffix(o.attempt);
  const contextFile = path.join(taskDir, `review-context${tag}.json`);
  const generatedBrief = path.join(taskDir, `review-brief${tag}.md`);
  const acceptanceFile = path.join(taskDir, `acceptance${tag}.json`);
  const sealsFile = path.join(taskDir, `review-seals${tag}.json`);
  const reviewCount = context.crossReview === false ? 1 : 2;
  const reportFiles = [1, 2].slice(0, reviewCount).map((n) => path.join(taskDir, `review-${n}${tag}.md`));
  const problems = [];
  const records = [];

  // Existing context is immutable for an attempt. Never recycle sealed reports after a change.
  if (existsSync(contextFile)) {
    if (JSON.stringify(json(contextFile)) !== JSON.stringify(context)) {
      atomicJson(acceptanceFile, { status: 'blocked', task: o.task, attempt: o.attempt, reason: 'attempt_context_changed_use_new_attempt' });
      throw new Error('attempt_context_changed_use_new_attempt');
    }
  } else {
    assert(!o.checkOnly, 'review_context_missing');
    assert(!reportFiles.some((p) => existsSync(p)), 'legacy_reviews_require_new_attempt');
    assert(!existsSync(sealsFile), 'review_seals_without_context');
    atomicJson(contextFile, context);
    // Create the ledger only with a new attempt. Never reconstruct missing original hashes
    // from today's reports, including on a normal resume rather than --check-only.
    writeFileSync(sealsFile, JSON.stringify({
      schemaVersion: 1, task: o.task, attempt: o.attempt, commit: context.commit,
      contextSha256: context.contextSha256, reportHashes: reportFiles.map(() => null),
    }, null, 2) + '\n', { flag: 'wx' });
  }
  let seals;
  try {
    assert(existsSync(sealsFile), 'review_seals_missing_use_new_attempt');
    seals = json(sealsFile);
    assert(seals && seals.schemaVersion === 1 && seals.task === o.task &&
      seals.attempt === o.attempt && seals.commit === context.commit &&
      seals.contextSha256 === context.contextSha256, 'review_seals_context_mismatch');
    assert(Array.isArray(seals.reportHashes) && seals.reportHashes.length === reviewCount &&
      seals.reportHashes.every((h) => h === null || (typeof h === 'string' && HASH.test(h))),
    'review_seals_hashes_invalid');
  } catch (error) {
    atomicJson(acceptanceFile, { status: 'blocked', task: o.task, attempt: o.attempt, reason: error.message });
    throw error;
  }
  const reportHashes = seals.reportHashes;
  const briefText = readFileSync(briefFile, 'utf8') +
    `\n\n## Verification dispatch\nRead ${contextFile} before reviewing.\n` +
    `Context SHA-256: ${context.contextSha256}\n` +
    `Review commit ${context.commit} against base ${context.baseCommit}.\n` +
    `Visual inspection is ${context.visual.required ? 'REQUIRED' : 'not required by the task policy'}${context.visual.reasons.length ? ` (${context.visual.reasons.join(', ')})` : ''}.\n` +
    'Follow the orchestration-role evidence contract. Execute all named checks independently. ' +
    'When visual inspection is required, inspect actual rendered images/screenshots, not only DOM text. ' +
    'Unavailable image/browser access is blocked, never a pass. Keep full evidence in this run directory. ' +
    'Do not read the other review or acceptance reports. Seal your normal review output only after its evidence is complete.\n';
  if (existsSync(generatedBrief)) assert(readFileSync(generatedBrief, 'utf8') === briefText, 'generated_brief_changed');
  else {
    assert(!o.checkOnly, 'generated_brief_missing');
    writeFileSync(generatedBrief, briefText, { flag: 'wx' });
  }

  for (let i = 0; i < reportFiles.length; i++) {
    const file = reportFiles[i];
    if (!sealed(file) && !o.checkOnly) {
      // run-role owns reservation, already-running detection, and lifetime safeguards.
      await runRole(reviewArguments(o, path.relative(root, generatedBrief), i === 1), path.join(taskDir, `review-dispatch-${i + 1}${tag}.log`));
    }
    if (!sealed(file)) {
      problems.push(`review-${i + 1}: missing or unsealed output; inspect dispatch log, do not blindly relaunch`);
      // A still-running first reviewer must not be duplicated or treated as a completed stage.
      break;
    }
    try {
      assert(statSync(file).size <= MAX_REPORT_BYTES, 'review_report_too_large');
      const bytes = readFileSync(file);
      const digest = hash(bytes);
      if (reportHashes[i] === null) {
        assert(!o.checkOnly, 'review_original_hash_missing');
        // Pin even rejected/invalid sealed reports before validation or the next dispatch.
        // Later blocked results and process restarts must not reset the original bytes.
        reportHashes[i] = digest;
        atomicJson(sealsFile, seals);
      }
      assert(reportHashes[i] === digest, 'sealed_review_changed');
      records.push(validateReport(parseReport(bytes.toString('utf8')), context, `review-${i + 1}`, root));
    } catch (error) {
      problems.push(`review-${i + 1}: ${error.message}`);
    }
    // Even a rejected first review still gets the independent review.
  }

  try {
    assert(readFileSync(generatedBrief, 'utf8') === briefText, 'generated_brief_changed');
    const after = contextFor(o).context;
    assert(after.contextSha256 === context.contextSha256, 'work_changed_during_review');
    assert(JSON.stringify(json(sealsFile)) === JSON.stringify(seals), 'review_seals_changed');
    // Recheck both artifacts against their persisted first-observed hashes.
    for (let i = 0; i < reportFiles.length; i++) {
      const file = reportFiles[i];
      assert(sealed(file), `review-${i + 1}_not_sealed`);
      const bytes = readFileSync(file);
      assert(reportHashes[i] === hash(bytes), 'sealed_review_changed');
      validateReport(parseReport(bytes.toString('utf8')), context, `review-${i + 1}`, root);
    }
    assert(snapshot(repo, context.baseCommit).commit === context.commit, 'review_commit_stale');
  } catch (error) {
    problems.push(error.message);
  }
  const status = problems.length || records.length !== reviewCount ? 'blocked' :
    // Unavailable verification is not an implementation defect, even if the reviewer
    // incorrectly labels the overall verdict reject. Evidence takes precedence.
    records.some((r) => r.verdict === 'blocked' || r.checks.some((c) => c.status === 'blocked') ||
      r.visual.status === 'blocked') ? 'blocked' :
    records.some((r) => r.verdict === 'reject') ? 'rework' : 'accepted';
  const result = {
    schemaVersion: 1, status, task: o.task, attempt: o.attempt, commit: context.commit,
    contextSha256: context.contextSha256, visualRequired: context.visual.required,
    crossReview: reviewCount === 2,
    reviews: records.map((r) => ({ reviewer: r.reviewer, verdict: r.verdict, summary: r.summary })),
    problems, reports: reportFiles.map((p) => path.relative(root, p)),
    reviewSeals: path.relative(root, sealsFile),
    acceptance: path.relative(root, acceptanceFile),
  };
  atomicJson(acceptanceFile, result);
  return result;
}

function parseArgs(argv) {
  const o = {};
  const values = new Map([['--dir', 'dir'], ['--run', 'run'], ['--task', 'task'], ['--brief', 'brief'], ['--attempt', 'attempt'], ['--timeout', 'timeout']]);
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--check-only') { o.checkOnly = true; continue; }
    if (key === '--notify') { o.notify = true; continue; }
    assert(values.has(key) && nonempty(argv[i + 1]) && !argv[i + 1].startsWith('--'), `argument_invalid:${key}`);
    o[values.get(key)] = argv[++i];
  }
  for (const key of ['dir', 'run', 'task', 'brief']) assert(nonempty(o[key]), `argument_required:${key}`);
  o.run = Number(o.run);
  o.attempt = o.attempt === undefined ? 1 : Number(o.attempt);
  return o;
}

// With --notify, tells the agent that launched this checker (PASEO_AGENT_ID) the reviews ended, so
// it can wait for this message instead of polling. Same message shape as run-role.mjs --notify.
export async function notifyReviewCaller(o, outcome, { run, env = process.env } = {}) {
  if (!env.PASEO_AGENT_ID) return 'no_caller';
  const send = run ?? (await import(pathToFileURL(path.join(env.COMMITTEE_HOME || path.join(homedir(), '.committee'), 'lib', 'paseo-transport.mjs')).href)).runPaseo;
  const text = `[runner] reviews for ${o.task} (attempt ${o.attempt}) finished: ${outcome}.`;
  const r = await send(['send', env.PASEO_AGENT_ID, '--behavior', 'steer', '--no-wait', '--prompt', text], { timeoutMs: 60000 });
  return r.code === 0 ? 'sent' : `failed: ${String(r.err || r.out).trim().slice(0, 200)}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let o = null;
  let outcome = 'blocked';
  try {
    o = parseArgs(process.argv.slice(2));
    const result = await reviewTask(o);
    outcome = result.status;
    process.stdout.write(JSON.stringify({ ...result, reviews: result.reviews.map((r) => ({ ...r, summary: r.summary.slice(0, 400) })), problems: result.problems.slice(0, 8) }, null, 2) + '\n');
    process.exitCode = result.status === 'accepted' ? 0 : 1;
  } catch (error) {
    outcome = `blocked (${error.message})`;
    process.stdout.write(JSON.stringify({ status: 'blocked', reason: error.message }) + '\n');
    process.exitCode = 1;
  }
  if (o?.notify) await notifyReviewCaller(o, outcome).catch(() => {});
}
