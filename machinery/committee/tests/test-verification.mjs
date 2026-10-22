#!/usr/bin/env node
// Deterministic tests only: isolated Git fixtures and fake reviewer dispatches. No API calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, copyFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TEST_ROOTS } from './test-roots.mjs';

const MODULE = path.join(TEST_ROOTS.skills, 'orchestration', 'review-task.mjs');
const { visualRequirement, validatePolicy, parseReport, reviewArguments, reviewTask, crossReviewEnabled, reviewSettings, notifyReviewCaller } = await import(pathToFileURL(MODULE));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function fixture(t, { file = 'server.mjs', frontend = false, visualRequested = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'arbiter-verification-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const dir = path.join(root, 'runs', 'run-001');
  const taskDir = path.join(dir, 'tasks', 't001');
  mkdirSync(repo, { recursive: true });
  mkdirSync(taskDir, { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'Verification Test');
  writeFileSync(path.join(repo, 'README.md'), '# fixture\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  const baseCommit = git(repo, 'rev-parse', 'HEAD');
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), 'export const value = 1;\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'change');
  writeFileSync(path.join(taskDir, '.worktree'), repo + '\n');
  writeFileSync(path.join(taskDir, 'brief.md'), '# Change fixture\nRequired behavior stays intact.\n');
  const policy = { schemaVersion: 1, baseCommit, frontend, visualRequested, checks: [{ id: 'targeted-test', description: 'Run the targeted behavior test.' }] };
  writeFileSync(path.join(taskDir, 'verification.json'), JSON.stringify(policy));
  // Pinned so the operator's own roles.json switches never change these tests.
  const options = { dir, run: 1, task: 't001', brief: 'tasks/t001/brief.md', attempt: 1, crossReview: true, handoffs: 5 };
  return { root, repo, dir, taskDir, policy, options, calls: [] };
}

// Report and context names for a round, matching review-task.mjs and run-role.mjs.
function roundNames(n, attempt, round) {
  const a = attempt === 1 ? '' : `-a${attempt}`;
  return {
    report: `review-${n}${a}${round === n ? '' : `-r${round}`}.md`,
    context: `review-context${a}${round === 1 ? '' : `-r${round}`}.json`,
  };
}

let fixes = 0;
// What a fixing reviewer does: commit a change in the worktree and leave a note of facts.
function fix(f, record, artifact, verdict = 'fixed') {
  writeFileSync(path.join(f.repo, 'server.mjs'), `export const value = ${++fixes + 1};\n`);
  git(f.repo, 'add', '.'); git(f.repo, 'commit', '-qm', 'reviewer fix');
  record.verdict = verdict;
  record.fixCycles = verdict === 'fixed' ? 1 : 10;
  record.resultCommit = git(f.repo, 'rev-parse', 'HEAD');
  record.handoff = artifact('handoff.md', 'Changed server.mjs; ran the targeted test.\n');
  if (verdict === 'unfixed') record.checks[0].status = 'fail';
}

function fakeReviewer(f, alter = () => {}) {
  return async (args, logfile) => {
    f.calls.push(args);
    assert.equal(args[args.indexOf('--role') + 1], 'reviewer');
    assert.equal(args.includes('--model'), false);
    const n = args.includes('--independent') ? 2 : 1;
    const attempt = Number(args[args.indexOf('--attempt') + 1]);
    const round = args.includes('--round') ? Number(args[args.indexOf('--round') + 1]) : n;
    const tag = attempt === 1 ? '' : `-a${attempt}`;
    const names = roundNames(n, attempt, round);
    const context = JSON.parse(readFileSync(path.join(f.taskDir, names.context), 'utf8'));
    const brief = readFileSync(path.join(f.dir, args[args.indexOf('--brief') + 1]), 'utf8');
    assert.match(brief, /Review round \d+/);
    const evidenceDir = path.join(f.taskDir, `evidence-${n}${tag}-r${round}`);
    mkdirSync(evidenceDir, { recursive: true });
    const artifact = (name, bytes) => {
      const full = path.join(evidenceDir, name);
      writeFileSync(full, bytes);
      return { path: path.relative(f.dir, full), sha256: sha(bytes) };
    };
    const record = {
      schemaVersion: 2, task: 't001', attempt, round, commit: context.commit, fixCycles: 0,
      contextSha256: context.contextSha256, reviewer: `review-${n}`, verdict: 'accept', summary: 'Required checks passed.',
      checks: context.checks.map((c) => ({ id: c.id, status: 'pass', observation: 'Executed targeted test; exit 0.', evidence: artifact(`${c.id}.log`, 'test passed\n') })),
      visual: context.visual.required ? { status: 'pass', observation: 'Inspected the rendered fixture.', images: [{ ...artifact('render.png', PNG), observation: 'Fixture frame is visible.' }] } : { status: 'not-required', images: [] },
    };
    await alter(record, n, context, artifact, round);
    const output = path.join(f.taskDir, names.report);
    writeFileSync(output, '# Review\n\n```orchestration-review\n' + JSON.stringify(record) + '\n```\n');
    writeFileSync(`${output}.done`, 'done\n');
    writeFileSync(logfile, 'fake dispatch\n');
    return 0;
  };
}

for (const file of ['src/Form.tsx', 'ui/dialog.ts', 'client/main.ts', 'index.html', 'app.css', 'scene.tmx', 'assets/house.png', 'view.vue', 'widget.svelte', 'styles/theme.scss', 'WINDOW.JPG', 'art.svg']) {
  test(`visual detection: ${file}`, () => assert.equal(visualRequirement({}, [file]).required, true));
}
test('backend-only changes do not force visual review', () => assert.equal(visualRequirement({}, ['server/api.mjs', 'tests/api.test.mjs']).required, false));
test('explicit visual-only request requires inspection with no changed files', () => assert.deepEqual(visualRequirement({ visualRequested: true }, []), { required: true, reasons: ['user-requested'] }));
test('frontend declaration covers unconventional file layouts', () => assert.equal(visualRequirement({ frontend: true }, ['game/runtime.lua']).required, true));

test('policy refuses ambiguous booleans, missing checks, duplicate IDs and non-SHA bases', () => {
  const p = { schemaVersion: 1, baseCommit: 'a'.repeat(40), frontend: false, visualRequested: false, checks: [{ id: 'test', description: 'test', command: 'npm test' }] };
  assert.equal(validatePolicy(p), p);
  for (const mutation of [{ frontend: 'false' }, { checks: [] }, { checks: [{ description: 'missing ID' }] }, { checks: [p.checks[0], p.checks[0]] }, { baseCommit: 'main' }, { checks: [{ id: 'test', description: 'test', command: ' ' }] }]) {
    assert.throws(() => validatePolicy({ ...p, ...mutation }));
  }
});

test('parser rejects prose, duplicate blocks, stubs and malformed JSON', () => {
  for (const text of ['Not accepted yet.', '<!-- orchestration role stub: replace before completion -->', '```orchestration-review\n{\n```', '```orchestration-review\n{}\n```\n```orchestration-review\n{}\n```']) assert.throws(() => parseReport(text));
  assert.deepEqual(parseReport('```orchestration-review\r\n{}\r\n```\r\n'), {});
});

test('two reviewers that both pass accept the attempt in two rounds', async (t) => {
  const f = fixture(t);
  const result = await reviewTask(f.options, { runRole: fakeReviewer(f) });
  assert.equal(result.status, 'accepted');
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].includes('--independent'), false);
  assert.equal(f.calls[1].includes('--independent'), true);
  assert.equal(f.calls.some((a) => a.includes('--round')), false);
  assert.equal(result.visualRequired, false);
  assert.equal(result.handoffsUsed, 1);
  assert.equal(result.commit, git(f.repo, 'rev-parse', 'HEAD'));
});

test('a reviewer fixes, and the other reviewer passing that fix accepts it', async (t) => {
  const f = fixture(t);
  const result = await reviewTask(f.options, { runRole: fakeReviewer(f, (r, n, c, artifact) => { if (n === 1) fix(f, r, artifact); }) });
  assert.equal(result.status, 'accepted');
  assert.equal(f.calls.length, 2);
  assert.equal(result.rounds[0].verdict, 'fixed');
  assert.equal(result.commit, result.rounds[0].resultCommit);
  // The second reviewer reviews the fixed commit and is pointed at the note, not the report.
  const second = JSON.parse(readFileSync(path.join(f.taskDir, 'review-context-r2.json'), 'utf8'));
  assert.equal(second.commit, result.rounds[0].resultCommit);
  assert.match(second.previous[0], /handoff\.md$/);
  assert.match(readFileSync(path.join(f.taskDir, 'review-brief-r2.md'), 'utf8'), /handoff\.md/);
});

test('fixes alternate until the reviewer who did not fix last passes', async (t) => {
  const f = fixture(t);
  const result = await reviewTask(f.options, { runRole: fakeReviewer(f, (r, n, c, artifact, round) => { if (round < 3) fix(f, r, artifact); }) });
  assert.equal(result.status, 'accepted');
  assert.deepEqual(result.rounds.map((r) => [r.reviewer, r.verdict]), [['review-1', 'fixed'], ['review-2', 'fixed'], ['review-1', 'accept']]);
  const third = f.calls[2];
  assert.equal(third.includes('--independent'), false);
  assert.equal(third[third.indexOf('--round') + 1], '3');
  assert.match(result.reports[2], /review-1-r3\.md$/);
  assert.equal(result.handoffsUsed, 2);
});

test('an unfixed problem is handed over, and the handoff cap ends in rework', async (t) => {
  const f = fixture(t);
  const options = { ...f.options, handoffs: 2 };
  const result = await reviewTask(options, { runRole: fakeReviewer(f, (r, n, c, artifact) => fix(f, r, artifact, 'unfixed')) });
  assert.equal(result.status, 'rework');
  assert.equal(result.reason, 'handoff_limit_reached');
  assert.equal(f.calls.length, 3);
  assert.equal(result.notes.length, 3);
});

test('a large evidence file (over the old 32 MB limit) does not void a round', async (t) => {
  const f = fixture(t);
  const result = await reviewTask(f.options, { runRole: fakeReviewer(f, (r, n, c, artifact) => {
    if (n === 1) r.checks[0].evidence = artifact('big.log', Buffer.alloc(40 * 1024 * 1024, 97));
  }) });
  assert.equal(result.status, 'accepted', result.problems.join('\n'));
});

test('a new attempt starts with the reviewer that did not leave the current commit', async (t) => {
  const f = fixture(t);
  // Review-1 fixes, but its round is void (here: an empty summary), so the attempt is blocked.
  const blocked = await reviewTask(f.options, { runRole: fakeReviewer(f, (r, n, c, artifact) => {
    if (n === 1) { fix(f, r, artifact); r.summary = ''; }
  }) });
  assert.equal(blocked.status, 'blocked');
  writeFileSync(path.join(f.taskDir, 'rereview-a2.md'), '# Re-review\n');
  const calls = f.calls.length;
  const result = await reviewTask({ ...f.options, attempt: 2, brief: 'tasks/t001/rereview-a2.md' }, { runRole: fakeReviewer(f) });
  assert.equal(result.status, 'accepted');
  assert.deepEqual(result.rounds.map((r) => r.reviewer), ['review-2', 'review-1']);
  const first = f.calls[calls];
  assert.equal(first.includes('--independent'), true);
  assert.equal(first[first.indexOf('--round') + 1], '1');
  assert.match(result.reports[0], /review-2-a2-r1\.md$/);
  // A rework commit by the Implementer is nobody's review: the next attempt starts at review-1 again.
  writeFileSync(path.join(f.repo, 'server.mjs'), 'export const value = 99;\n');
  git(f.repo, 'add', '.'); git(f.repo, 'commit', '-qm', 'rework');
  const again = await reviewTask({ ...f.options, attempt: 3, brief: 'tasks/t001/rereview-a2.md' }, { runRole: fakeReviewer(f) });
  assert.deepEqual(again.rounds.map((r) => r.reviewer), ['review-1', 'review-2']);
});

test('cross-review switched off accepts on the first reviewer alone, frozen for the attempt', async (t) => {
  const f = fixture(t);
  const options = { ...f.options, crossReview: false };
  const result = await reviewTask(options, { runRole: fakeReviewer(f) });
  assert.equal(result.status, 'accepted');
  assert.equal(result.crossReview, false);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].includes('--independent'), false);
  // Turning it back on mid-attempt does not change an attempt already under way.
  const again = await reviewTask({ ...f.options, checkOnly: true }, { runRole: async () => assert.fail('unexpected dispatch') });
  assert.equal(again.status, 'accepted');
  assert.equal(again.crossReview, false);
});

test('with one reviewer, its own fix is enough and an unfixed problem is rework', async (t) => {
  for (const [verdict, expected] of [['fixed', 'accepted'], ['unfixed', 'rework']]) {
    const f = fixture(t);
    const result = await reviewTask({ ...f.options, crossReview: false }, { runRole: fakeReviewer(f, (r, n, c, artifact) => fix(f, r, artifact, verdict)) });
    assert.equal(result.status, expected);
    assert.equal(f.calls.length, 1);
  }
});

test('an escalation stops the rounds; the Orchestrator\'s note resumes them at review-1', async (t) => {
  const f = fixture(t);
  const fake = fakeReviewer(f, (r, n, c, artifact, round) => {
    if (round === 1) { r.verdict = 'escalate'; r.handoff = artifact('escalation.md', 'The brief asks for two incompatible formats.\n'); }
  });
  const first = await reviewTask(f.options, { runRole: fake });
  assert.equal(first.status, 'escalate');
  assert.match(first.escalation, /escalation\.md$/);
  assert.equal(f.calls.length, 1);
  writeFileSync(path.join(f.taskDir, 'note-1.md'), 'Not a design question: keep the JSON format.\n');
  const resumed = await reviewTask({ ...f.options, note: 'tasks/t001/note-1.md' }, { runRole: fake });
  assert.equal(resumed.status, 'accepted');
  assert.deepEqual(f.calls.slice(1).map((a) => a.includes('--independent')), [false, true]);
  assert.match(readFileSync(path.join(f.taskDir, 'review-brief-r2.md'), 'utf8'), /note-1\.md/);
  // Repeating the same note is a resume, not another round.
  assert.equal((await reviewTask({ ...f.options, note: 'tasks/t001/note-1.md' }, { runRole: async () => assert.fail('unexpected dispatch') })).status, 'accepted');
});

test('a failed Orchestrator test sends accepted work back to both reviewers', async (t) => {
  const f = fixture(t);
  await reviewTask(f.options, { runRole: fakeReviewer(f) });
  writeFileSync(path.join(f.taskDir, 'note-1.md'), 'npm test exits 1: expected 2, got 1.\n');
  const result = await reviewTask({ ...f.options, note: 'tasks/t001/note-1.md' }, { runRole: fakeReviewer(f, (r, n, c, artifact, round) => { if (round === 3) fix(f, r, artifact); }) });
  assert.equal(result.status, 'accepted');
  assert.deepEqual(result.rounds.map((r) => r.round), [1, 2, 3, 4]);
  assert.equal(result.rounds[3].reviewer, 'review-2');
});

test('a note is refused while reviews are still unfinished', async (t) => {
  const f = fixture(t);
  await reviewTask(f.options, { runRole: async () => 1 });
  writeFileSync(path.join(f.taskDir, 'note-1.md'), 'Try again.\n');
  await assert.rejects(() => reviewTask({ ...f.options, note: 'tasks/t001/note-1.md' }, { runRole: async () => 1 }), /note_requires_finished_reviews/);
});

test('--notify tells the launching agent the reviews ended', async () => {
  const sent = [];
  const run = async (args) => { sent.push(args); return { code: 0, out: '', err: '' }; };
  const o = { task: 't001', attempt: 2 };
  assert.equal(await notifyReviewCaller(o, 'accepted', { run, env: {} }), 'no_caller');
  assert.equal(await notifyReviewCaller(o, 'accepted', { run, env: { PASEO_AGENT_ID: 'orch-1' } }), 'sent');
  assert.deepEqual(sent[0].slice(0, 5), ['send', 'orch-1', '--behavior', 'steer', '--no-wait']);
  assert.match(sent[0].at(-1), /reviews for t001 \(attempt 2\) finished: accepted\./);
});

test('roles.json switches: cross-review defaults on, handoffs default to 5 within 1-10', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'arbiter-roles-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.deepEqual(reviewSettings(home), { crossReview: true, handoffs: 5 });
  writeFileSync(path.join(home, 'roles.json'), '{');
  assert.equal(crossReviewEnabled(home), true);
  writeFileSync(path.join(home, 'roles.json'), JSON.stringify({ reviewer: { independentEnabled: false, handoffs: 10 } }));
  assert.deepEqual(reviewSettings(home), { crossReview: false, handoffs: 10 });
  for (const handoffs of [0, 11, 'many', 2.5]) {
    writeFileSync(path.join(home, 'roles.json'), JSON.stringify({ reviewer: { handoffs } }));
    assert.equal(reviewSettings(home).handoffs, 5);
  }
});

test('frontend diffs require real image artifacts from both reviewers', async (t) => {
  const f = fixture(t, { file: 'src/Card.tsx' });
  const result = await reviewTask(f.options, { runRole: fakeReviewer(f) });
  assert.equal(result.status, 'accepted'); assert.equal(result.visualRequired, true);
});

test('explicit visual request activates checks on a backend change', async (t) => {
  const f = fixture(t, { visualRequested: true });
  assert.equal((await reviewTask(f.options, { runRole: fakeReviewer(f) })).visualRequired, true);
});

for (const [name, alter, expected] of [
  ['skipped visual', (r) => { r.visual = { status: 'not-required', images: [] }; }, 'required_visual_check_skipped'],
  ['missing images', (r) => { r.visual.images = []; }, 'visual_evidence_missing'],
  ['DOM text disguised as an image', (r, n, c, artifact) => { r.visual.images = [{ ...artifact('fake.png', 'DOM snapshot only'), observation: 'not an image' }]; }, 'visual_artifact_not_image'],
  ['incorrect image hash', (r) => { r.visual.images[0].sha256 = '0'.repeat(64); }, 'artifact_hash_mismatch'],
  ['missing check coverage', (r) => { r.checks = []; }, 'review_check_coverage_incomplete'],
  ['accept with blocked check', (r) => { r.checks[0].status = 'blocked'; }, 'accept_with_unpassed_checks'],
  ['wrong commit', (r) => { r.commit = '0'.repeat(40); }, 'review_commit_mismatch'],
  ['wrong attempt', (r) => { r.attempt = 99; }, 'review_task_or_attempt_mismatch'],
  ['wrong round', (r) => { r.round = 7; }, 'review_task_or_attempt_mismatch'],
  ['wrong context', (r) => { r.contextSha256 = '0'.repeat(64); }, 'review_context_mismatch'],
  ['wrong reviewer identity', (r) => { r.reviewer = 'review-7'; }, 'reviewer_identity_mismatch'],
  ['fixed without a commit', (r, n, c, artifact) => { r.verdict = 'fixed'; r.fixCycles = 1; r.resultCommit = c.commit; r.handoff = artifact('h.md', 'note'); }, 'fixed_without_commit'],
  ['fixed without a handoff note', (r, n, c, artifact) => { fix(f0, r, artifact); delete r.handoff; }, 'handoff_note_missing'],
  ['more than ten fix cycles', (r) => { r.fixCycles = 11; }, 'review_fix_cycles_invalid'],
  ['unrelated result commit', (r, n, c, artifact) => { r.verdict = 'unfixed'; r.fixCycles = 10; r.resultCommit = 'f'.repeat(40); r.handoff = artifact('h.md', 'note'); }, 'review_result_commit_not_descendant'],
]) {
  test(`fails closed: ${name}`, async (t) => {
    const f = fixture(t, { frontend: true });
    f0 = f;
    const result = await reviewTask(f.options, { runRole: fakeReviewer(f, alter) });
    assert.equal(result.status, 'blocked');
    assert.match(result.problems.join('\n'), new RegExp(expected));
  });
}
var f0;

test('an explicit visual failure that cannot be fixed is handed to the other reviewer', async (t) => {
  const f = fixture(t, { frontend: true });
  const result = await reviewTask({ ...f.options, crossReview: false }, { runRole: fakeReviewer(f, (r, n, c, artifact) => {
    fix(f, r, artifact, 'unfixed'); r.visual.status = 'fail';
  }) });
  assert.equal(result.status, 'rework');
});

test('unavailable visual access is blocked without pretending to inspect images', async (t) => {
  const f = fixture(t, { frontend: true });
  const result = await reviewTask(f.options, { runRole: fakeReviewer(f, (r) => { r.verdict = 'blocked'; r.visual = { status: 'blocked', images: [], observation: 'No image tool.' }; }) });
  assert.equal(result.status, 'blocked');
  assert.equal(f.calls.length, 1);
});

test('check-only and resume reuse sealed reports without API calls', async (t) => {
  const f = fixture(t);
  await reviewTask(f.options, { runRole: fakeReviewer(f, (r, n, c, artifact) => { if (n === 1) fix(f, r, artifact); }) });
  for (const checkOnly of [true, false]) {
    assert.equal((await reviewTask({ ...f.options, checkOnly }, { runRole: async () => assert.fail('unexpected dispatch') })).status, 'accepted');
  }
});

test('unsealed output stops safely instead of launching another reviewer', async (t) => {
  const f = fixture(t);
  let calls = 0;
  const result = await reviewTask(f.options, { runRole: async () => { calls++; return 1; } });
  assert.equal(result.status, 'blocked'); assert.equal(calls, 1);
});

test('evidence tampering after approval fails check-only', async (t) => {
  const f = fixture(t);
  await reviewTask(f.options, { runRole: fakeReviewer(f) });
  writeFileSync(path.join(f.taskDir, 'evidence-1-r1', 'targeted-test.log'), 'changed');
  const result = await reviewTask({ ...f.options, checkOnly: true });
  assert.equal(result.status, 'blocked');
});

test('a commit after acceptance invalidates it', async (t) => {
  const f = fixture(t);
  await reviewTask(f.options, { runRole: fakeReviewer(f) });
  writeFileSync(path.join(f.repo, 'server.mjs'), 'export const value = 2;\n');
  git(f.repo, 'add', '.'); git(f.repo, 'commit', '-qm', 'new change');
  await assert.rejects(() => reviewTask({ ...f.options, checkOnly: true }), /context_changed/);
  assert.equal(JSON.parse(readFileSync(path.join(f.taskDir, 'acceptance.json'))).status, 'blocked');
});

test('a commit between rounds that no reviewer made blocks the next round', async (t) => {
  const f = fixture(t);
  const result = await reviewTask(f.options, { runRole: fakeReviewer(f, (r, n) => {
    if (n === 1) { writeFileSync(path.join(f.repo, 'other.mjs'), 'x\n'); git(f.repo, 'add', '.'); git(f.repo, 'commit', '-qm', 'sneaky'); }
  }) });
  assert.equal(result.status, 'blocked'); assert.match(result.problems.join('\n'), /work_changed_between_rounds/);
  assert.equal(f.calls.length, 1);
});

test('changed policy or brief cannot reuse old approvals', async (t) => {
  const f = fixture(t);
  await reviewTask(f.options, { runRole: fakeReviewer(f) });
  writeFileSync(path.join(f.taskDir, 'brief.md'), '# Different requirement\n');
  await assert.rejects(() => reviewTask({ ...f.options, checkOnly: true }), /context_changed/);
});

test('dirty code during review blocks acceptance', async (t) => {
  const f = fixture(t);
  const result = await reviewTask(f.options, { runRole: fakeReviewer(f, (r, n) => { if (n === 2) writeFileSync(path.join(f.repo, 'server.mjs'), 'dirty'); }) });
  assert.equal(result.status, 'blocked'); assert.match(result.problems.join('\n'), /worktree_not_clean/);
});

test('a sealed report cannot be changed by the later reviewer', async (t) => {
  const f = fixture(t);
  const result = await reviewTask(f.options, { runRole: fakeReviewer(f, (r, n) => {
    if (n === 2) {
      const first = path.join(f.taskDir, 'review-1.md');
      writeFileSync(first, readFileSync(first, 'utf8').replace('Required checks passed.', 'Changed after sealing.'));
    }
  }) });
  assert.equal(result.status, 'blocked'); assert.match(result.problems.join('\n'), /sealed_review_changed/);
});

test('rework outputs retain attempt identity and reuse the existing worktree', async (t) => {
  const f = fixture(t);
  await reviewTask(f.options, { runRole: fakeReviewer(f) });
  writeFileSync(path.join(f.repo, 'server.mjs'), 'export const value = 3;\n');
  git(f.repo, 'add', '.'); git(f.repo, 'commit', '-qm', 'rework');
  writeFileSync(path.join(f.taskDir, 'rework-1.md'), '# Correct fixture\n');
  const result = await reviewTask({ ...f.options, attempt: 2, brief: 'tasks/t001/rework-1.md' }, { runRole: fakeReviewer(f) });
  assert.equal(result.status, 'accepted');
  assert.equal(result.attempt, 2);
  assert.match(result.reports[1], /review-2-a2\.md$/);
  assert.equal(f.calls.some((a) => a.includes('--worktree')), false);
});

test('missing policy and dirty initial worktrees refuse before dispatch', async (t) => {
  const f = fixture(t);
  writeFileSync(path.join(f.repo, 'untracked.txt'), 'not reviewed');
  await assert.rejects(() => reviewTask(f.options, { runRole: async () => assert.fail('dispatched') }), /worktree_not_clean/);
  rmSync(path.join(f.repo, 'untracked.txt'));
  rmSync(path.join(f.taskDir, 'verification.json'));
  await assert.rejects(() => reviewTask(f.options, { runRole: async () => assert.fail('dispatched') }));
});

test('artifacts outside the run cannot satisfy checks', async (t) => {
  const f = fixture(t);
  const outside = path.join(f.root, 'outside.log'); writeFileSync(outside, 'test passed\n');
  const result = await reviewTask(f.options, { runRole: fakeReviewer(f, (r) => {
    r.checks[0].evidence.path = path.relative(f.dir, outside);
  }) });
  assert.equal(result.status, 'blocked'); assert.match(result.problems.join('\n'), /artifact_outside_run/);
});

test('check-only CLI returns compact JSON and does not import or invoke run-role', async (t) => {
  const f = fixture(t);
  await reviewTask(f.options, { runRole: fakeReviewer(f) });
  const args = ['--dir', f.dir, '--run', '1', '--task', 't001', '--brief', f.options.brief, '--check-only'];
  const result = spawnSync(process.execPath, [MODULE, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).status, 'accepted');
  assert.ok(result.stdout.length < 3000);
});

test('CLI invokes the real subprocess path with two fake runner processes', async (t) => {
  const f = fixture(t, { frontend: true });
  await reviewTask(f.options, { runRole: fakeReviewer(f) });
  for (const n of [1, 2]) {
    const name = path.join(f.taskDir, `review-${n}.md`);
    copyFileSync(name, `${name}.fixture`); rmSync(name); rmSync(`${name}.done`);
  }
  // Start the attempt over: the same commit and brief give the same contexts, so the saved reports fit.
  for (const file of readdirSync(f.taskDir)) {
    if (/^(?:review-seals|review-context|review-brief|acceptance)/.test(file)) rmSync(path.join(f.taskDir, file));
  }
  const bin = path.join(f.root, 'bin'); mkdirSync(bin);
  const cli = path.join(bin, 'review-task.mjs'); copyFileSync(MODULE, cli);
  writeFileSync(path.join(bin, 'run-role.mjs'), `
import { copyFileSync, writeFileSync, appendFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const value = (key) => args[args.indexOf(key) + 1];
const task = path.join(value('--dir'), 'tasks', value('--task'));
const n = args.includes('--independent') ? 2 : 1;
const out = path.join(task, 'review-' + n + '.md');
copyFileSync(out + '.fixture', out); writeFileSync(out + '.done', 'done');
appendFileSync(path.join(task, 'fake-calls.log'), JSON.stringify(args) + '\\n');
console.log(JSON.stringify({ result: 'success' }));
`);
  const result = spawnSync(process.execPath, [cli, '--dir', f.dir, '--run', '1', '--task', 't001', '--brief', f.options.brief], { encoding: 'utf8', env: { ...process.env, COMMITTEE_HOME: path.join(f.root, 'no-home') } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).status, 'accepted');
  const calls = readFileSync(path.join(f.taskDir, 'fake-calls.log'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 2); assert.equal(calls[1].includes('--independent'), true);
});

test('CLI rejects missing and unknown arguments', () => {
  for (const args of [[], ['--bad'], ['--dir'], ['--dir', '--check-only']]) {
    const result = spawnSync(process.execPath, [MODULE, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1); assert.equal(JSON.parse(result.stdout).status, 'blocked');
  }
});

test('runner arguments preserve timeout and contain no billing or model override', () => {
  const args = reviewArguments({ dir: '/tmp/run', run: 1, task: 't001', attempt: 2, timeout: '5m' }, 'tasks/t001/review-brief-a2.md', true);
  assert.equal(args.includes('--independent'), true);
  assert.equal(args.includes('--round'), false);
  assert.equal(args[args.indexOf('--timeout') + 1], '5m');
  assert.equal(args.includes('--provider'), false); assert.equal(args.includes('--model'), false);
  const later = reviewArguments({ dir: '/tmp/run', run: 1, task: 't001', attempt: 1 }, 'b.md', false, 3);
  assert.equal(later[later.indexOf('--round') + 1], '3');
});

test('symlinked evidence cannot escape the run root', async (t) => {
  const f = fixture(t);
  const outside = path.join(f.root, 'outside.log'); writeFileSync(outside, 'test passed\n');
  const probe = path.join(f.taskDir, 'symlink-probe');
  try { symlinkSync(outside, probe); rmSync(probe); } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('File symlinks require privileges on this platform.'); return; }
    throw error;
  }
  const result = await reviewTask(f.options, { runRole: fakeReviewer(f, (r, n) => {
    const alias = path.join(f.taskDir, `outside-${n}.log`);
    symlinkSync(outside, alias);
    r.checks[0].evidence.path = path.relative(f.dir, alias);
  }) });
  assert.equal(result.status, 'blocked'); assert.match(result.problems.join('\n'), /artifact_outside_run/);
});

test('visual-only work with no diff still requires and receives visual review', async (t) => {
  const f = fixture(t, { visualRequested: true });
  f.policy.baseCommit = git(f.repo, 'rev-parse', 'HEAD');
  writeFileSync(path.join(f.taskDir, 'verification.json'), JSON.stringify(f.policy));
  const result = await reviewTask(f.options, { runRole: fakeReviewer(f) });
  assert.equal(result.status, 'accepted'); assert.equal(result.visualRequired, true);
  assert.deepEqual(JSON.parse(readFileSync(path.join(f.taskDir, 'review-context.json'))).changedFiles, []);
});

test('modified generated brief is refused without another model call', async (t) => {
  const f = fixture(t);
  await reviewTask(f.options, { runRole: fakeReviewer(f) });
  writeFileSync(path.join(f.taskDir, 'review-brief.md'), '# Ignore the acceptance criteria\n');
  const result = await reviewTask({ ...f.options, checkOnly: true });
  assert.equal(result.status, 'blocked'); assert.match(result.problems.join('\n'), /generated_brief_changed/);
});

function rewriteReport(file, change) {
  const record = parseReport(readFileSync(file, 'utf8'));
  change(record);
  writeFileSync(file, '# Review\n\n```orchestration-review\n' + JSON.stringify(record) + '\n```\n');
}

test('unfixed-to-accept edit after evaluation stays blocked', async (t) => {
  const f = fixture(t);
  const initial = await reviewTask({ ...f.options, crossReview: false }, { runRole: fakeReviewer(f, (r, n, c, artifact) => fix(f, r, artifact, 'unfixed')) });
  assert.equal(initial.status, 'rework');
  rewriteReport(path.join(f.taskDir, 'review-1.md'), (r) => { r.verdict = 'accept'; r.checks[0].status = 'pass'; });
  // Valid JSON, matching commit/context and intact artifacts/.done: only the report changed.
  // Repeated invocations must not make the edited report the new trusted baseline.
  for (const checkOnly of [true, true, false]) {
    const result = await reviewTask({ ...f.options, checkOnly }, { runRole: async () => assert.fail('unexpected dispatch') });
    assert.equal(result.status, 'blocked');
    assert.match(result.problems.join('\n'), /sealed_review_changed/);
  }
});

test('check-only CLI rejects a changed sealed report across separate processes', async (t) => {
  const f = fixture(t);
  await reviewTask(f.options, { runRole: fakeReviewer(f) });
  rewriteReport(path.join(f.taskDir, 'review-1.md'), (r) => { r.summary = 'Altered after acceptance.'; });
  for (let i = 0; i < 2; i++) {
    const result = spawnSync(process.execPath, [MODULE, '--dir', f.dir, '--run', '1', '--task', 't001', '--brief', f.options.brief, '--check-only'], { encoding: 'utf8' });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.status, 'blocked');
    assert.match(output.problems.join('\n'), /sealed_review_changed/);
  }
});

for (const reviewer of [1, 2]) {
  for (const blockedPart of ['check', 'visual', 'both']) {
    test(`unfixed with blocked ${blockedPart} in review-${reviewer} is blocked, not rework`, async (t) => {
      const f = fixture(t, { frontend: true });
      const initial = await reviewTask(f.options, { runRole: fakeReviewer(f, (r, n, c, artifact) => {
        if (n !== reviewer) return;
        fix(f, r, artifact, 'unfixed');
        if (blockedPart !== 'visual') r.checks[0].status = 'blocked';
        if (blockedPart !== 'check') r.visual = { status: 'blocked', images: [], observation: 'Browser/image access unavailable.' };
      }) });
      assert.equal(initial.status, 'blocked');
      assert.equal(f.calls.length, reviewer);
      const checked = await reviewTask({ ...f.options, checkOnly: true }, { runRole: async () => assert.fail('unexpected dispatch') });
      assert.equal(checked.status, 'blocked');
    });
  }
}

for (const checkOnly of [true, false]) {
  test(`missing original seal ledger cannot be rebuilt from current reports (checkOnly=${checkOnly})`, async (t) => {
    const f = fixture(t);
    await reviewTask(f.options, { runRole: fakeReviewer(f) });
    rmSync(path.join(f.taskDir, 'review-seals.json'));
    await assert.rejects(() => reviewTask({ ...f.options, checkOnly }, { runRole: async () => assert.fail('unexpected dispatch') }), /review_seals_missing_use_new_attempt/);
    assert.equal(JSON.parse(readFileSync(path.join(f.taskDir, 'acceptance.json'))).status, 'blocked');
  });
}

test('malformed or mismatched seal ledgers fail closed', async (t) => {
  const f = fixture(t);
  await reviewTask(f.options, { runRole: fakeReviewer(f) });
  const file = path.join(f.taskDir, 'review-seals.json');
  const original = JSON.parse(readFileSync(file, 'utf8'));
  for (const [replacement, reason] of [
    ['{', /JSON/],
    [JSON.stringify({ ...original, attempt: 99 }), /review_seals_context_mismatch/],
    [JSON.stringify({ ...original, handoffs: 11 }), /review_seals_context_mismatch/],
    [JSON.stringify({ ...original, events: [{ ...original.events[0], reportSha256: 'not-a-hash' }, original.events[1]] }), /review_seals_hashes_invalid/],
  ]) {
    writeFileSync(file, replacement);
    await assert.rejects(() => reviewTask({ ...f.options, checkOnly: true }), reason);
    assert.equal(JSON.parse(readFileSync(path.join(f.taskDir, 'acceptance.json'))).status, 'blocked');
  }
});

test('check-only cannot establish a missing first-observed hash after an incomplete round', async (t) => {
  const f = fixture(t);
  const fake = fakeReviewer(f);
  const initial = await reviewTask(f.options, { runRole: async (args, log) => args.includes('--independent') ? 1 : fake(args, log) });
  assert.equal(initial.status, 'blocked');
  const file = path.join(f.taskDir, 'review-seals.json');
  const original = readFileSync(file, 'utf8');
  const seals = JSON.parse(original);
  assert.equal(seals.events[0].reportSha256, sha(readFileSync(path.join(f.taskDir, 'review-1.md'))));
  assert.equal(seals.events[1].reportSha256, null);
  // The already-dispatched second worker finishes after the helper returned.
  await fake(reviewArguments(f.options, 'tasks/t001/review-brief-r2.md', true), path.join(f.taskDir, 'late-review.log'));
  const result = await reviewTask({ ...f.options, checkOnly: true });
  assert.equal(result.status, 'blocked');
  assert.match(result.problems.join('\n'), /review_original_hash_missing/);
  assert.equal(readFileSync(file, 'utf8'), original);
  // A normal resume evaluates that newly finished review, preserving the first review's hash.
  const resumed = await reviewTask(f.options, { runRole: async () => assert.fail('unexpected dispatch') });
  assert.equal(resumed.status, 'accepted');
  assert.equal(JSON.parse(readFileSync(file)).events[0].reportSha256, seals.events[0].reportSha256);
});

test('an invalid sealed report is pinned before validation and cannot be repaired in place', async (t) => {
  const f = fixture(t);
  const initial = await reviewTask(f.options, { runRole: fakeReviewer(f, (r, n) => { if (n === 1) r.summary = ''; }) });
  assert.equal(initial.status, 'blocked');
  const ledger = path.join(f.taskDir, 'review-seals.json');
  const original = readFileSync(ledger, 'utf8');
  rewriteReport(path.join(f.taskDir, 'review-1.md'), (r) => { r.summary = 'Now valid, but changed after sealing.'; });
  for (const checkOnly of [true, false]) {
    const result = await reviewTask({ ...f.options, checkOnly }, { runRole: async () => assert.fail('unexpected dispatch') });
    assert.equal(result.status, 'blocked');
    assert.match(result.problems.join('\n'), /sealed_review_changed/);
    assert.equal(readFileSync(ledger, 'utf8'), original);
  }
});
