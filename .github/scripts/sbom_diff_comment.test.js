const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  BOT_MARKER,
  MAX_REPORT_BYTES,
  postSbomDiffComment,
  readReport,
  validateCommentTarget,
} = require('./sbom_diff_comment.js');

const repository = { owner: 'Neziahtech', repo: 'streampay' };
const run = {
  id: 100,
  event: 'pull_request',
  head_sha: 'a'.repeat(40),
  repository: { full_name: 'Neziahtech/streampay' },
  head_repository: { full_name: 'contributor/streampay' },
  pull_requests: [{ number: 7 }],
};
const pullRequest = {
  number: 7,
  state: 'open',
  base: { repo: { full_name: 'Neziahtech/streampay' } },
  head: {
    sha: 'a'.repeat(40),
    repo: { full_name: 'contributor/streampay' },
  },
};

function harness(reportBody, existingComments = []) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sbom-comment-'));
  const originalCwd = process.cwd();
  const writes = [];
  if (reportBody !== null) {
    fs.mkdirSync(path.join(temp, 'artifacts'));
    fs.writeFileSync(path.join(temp, 'artifacts', 'sbom_diff.md'), reportBody);
  }
  process.chdir(temp);
  const github = {
    rest: {
      pulls: { get: async () => ({ data: pullRequest }) },
      issues: {
        listComments: async () => ({ data: existingComments }),
        createComment: async args => writes.push(['create', args]),
        updateComment: async args => writes.push(['update', args]),
      },
    },
    paginate: async (_method, args) => (await github.rest.issues.listComments(args)).data,
  };
  const context = { repo: repository, payload: { workflow_run: run } };
  const core = { warning: () => {} };
  return {
    writes,
    async run() {
      try {
        await postSbomDiffComment({ github, context, core });
      } finally {
        process.chdir(originalCwd);
        fs.rmSync(temp, { recursive: true, force: true });
      }
    },
  };
}

test('a matching run and current fork PR head is the only accepted target', () => {
  assert.equal(validateCommentTarget(run, pullRequest, repository), 7);
});

test('a non-PR workflow run is rejected', () => {
  assert.throws(() => validateCommentTarget({ ...run, event: 'push' }, pullRequest, repository), /not a pull-request/);
});

test('a stale head SHA is rejected', () => {
  assert.throws(() => validateCommentTarget(run, { ...pullRequest, head: { ...pullRequest.head, sha: 'b'.repeat(40) } }, repository), /head SHA/);
});

test('a closed PR is rejected', () => {
  assert.throws(() => validateCommentTarget(run, { ...pullRequest, state: 'closed' }, repository), /no longer open/);
});

test('a first summary creates one sticky comment on the run PR', async () => {
  const h = harness(`${BOT_MARKER}\n## Dependency diff\n\n1 added`);
  await h.run();
  assert.deepEqual(h.writes.map(([kind, args]) => [kind, args.issue_number]), [['create', 7]]);
});

test('a re-push updates the existing sticky comment in place', async () => {
  const existing = [{ id: 42, user: { login: 'github-actions[bot]' }, body: `${BOT_MARKER}\nold` }];
  const h = harness(`${BOT_MARKER}\n## Dependency diff\n\n2 added`, existing);
  await h.run();
  assert.deepEqual(h.writes.map(([kind, args]) => [kind, args.comment_id]), [['update', 42]]);
});

test('no dependency changes creates no comment', async () => {
  const h = harness(`${BOT_MARKER}\n## Dependency diff\n\nNo dependency changes in this pull request.`);
  await h.run();
  assert.deepEqual(h.writes, []);
});

test('no dependency changes clears a stale sticky comment', async () => {
  const existing = [{ id: 42, user: { login: 'github-actions[bot]' }, body: `${BOT_MARKER}\nold diff` }];
  const h = harness(`${BOT_MARKER}\n## Dependency diff\n\nNo dependency changes in this pull request.`, existing);
  await h.run();
  assert.deepEqual(h.writes.map(([kind, args]) => [kind, args.comment_id]), [['update', 42]]);
});

test('a missing report skips all comment writes', async () => {
  const h = harness(null);
  await h.run();
  assert.deepEqual(h.writes, []);
});

test('report validation rejects empty, oversized, binary and unmarked content', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sbom-comment-report-'));
  const reportPath = path.join(temp, 'report.md');
  try {
    fs.writeFileSync(reportPath, '');
    assert.throws(() => readReport(reportPath), /nonempty/);
    fs.writeFileSync(reportPath, `${BOT_MARKER}\n${'x'.repeat(MAX_REPORT_BYTES)}`);
    assert.throws(() => readReport(reportPath), /at most/);
    fs.writeFileSync(reportPath, `${BOT_MARKER}\n\0binary`);
    assert.throws(() => readReport(reportPath), /valid bot report/);
    fs.writeFileSync(reportPath, 'untrusted report without marker');
    assert.throws(() => readReport(reportPath), /valid bot report/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
