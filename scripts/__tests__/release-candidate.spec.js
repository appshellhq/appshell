/*
 * .github/workflows/release-candidate.yml cuts a release candidate of the examples,
 * X.Y.Z-rc.N, for staging and nowhere else (navaris/argocd-deployment-repo#338). Read as text,
 * and its plan job's steps run as the workflow has them: a candidate is cut by hand from main,
 * ahead of the last release and at a number not yet used; it is built with no credential,
 * against this commit's packages and with nothing published to npm; and it reaches staging
 * through publish-staging.yml as `kind: candidate`, with the last release's cli, and with no
 * job, key or address of production's anywhere in the file.
 *
 *   npx jest scripts/__tests__
 */
const assert = require('assert/strict');
const { spawnSync } = require('child_process');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join, resolve, dirname } = require('path');

const HERE = __dirname;
const WORKFLOWS = resolve(HERE, '../../.github/workflows');

const workflow = (name) => readFileSync(join(WORKFLOWS, name), 'utf8');
// A workflow without its comments, so a comment can't satisfy or fail a check.
const code = (text) =>
  text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');

// One job's body: from its key, indented by two spaces under `jobs:`, to the next job's.
const job = (text, name) => {
  const body = text.split('\njobs:\n')[1];
  const starts = [...body.matchAll(/^ {2}([A-Za-z0-9_-]+):\n/gm)];
  const index = starts.findIndex((match) => match[1] === name);
  assert.notEqual(index, -1, `no job ${name}`);
  return body.slice(
    starts[index].index,
    index + 1 < starts.length ? starts[index + 1].index : undefined,
  );
};

// One step of a job: its text, from `- name: <name>` to the next step.
const step = (text, name) => {
  const start = text.indexOf(`      - name: ${name}\n`);
  assert.notEqual(start, -1, `no step "${name}"`);
  const rest = text.slice(start + 1);
  const end = rest.search(/\n {6}- /);
  return text.slice(start, end === -1 ? undefined : start + 1 + end);
};

// A step's `run: |` script, as the runner would execute it.
const script = (stepText) => {
  const [, block] = stepText.match(/\n {8}run: \|\n((?: {10}.*\n| *\n)+)/);
  return block
    .split('\n')
    .map((line) => line.slice(10))
    .join('\n');
};

let root;
let bin;
let calls;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'release-candidate-'));
  bin = join(root, 'bin');
  mkdirSync(bin);
  calls = join(root, 'calls');
  writeFileSync(calls, '');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const fake = (directory, name, body) => {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, name), `#!/bin/sh\necho "${name} $*" >> "$CALLS"\n${body}\n`);
  chmodSync(join(directory, name), 0o755);
};

test('release-candidate.yml is cut by hand, and granted nothing by default', () => {
  const text = code(workflow('release-candidate.yml'));
  const [, triggers] = text.match(/^on:\n((?: .*\n|\n)+)/m);
  assert.deepEqual(
    triggers.match(/^ {2}\S+/gm),
    ['  workflow_dispatch:'],
    'no push, tag or schedule cuts a candidate',
  );
  assert.match(text, /^permissions: \{\}$/m);
  assert.match(
    text,
    /\nconcurrency:\n {2}group: release-candidate\n {2}cancel-in-progress: false\n/,
  );
});

test('release-candidate.yml never reaches production, or npm', () => {
  const text = code(workflow('release-candidate.yml'));
  assert.doesNotMatch(
    text,
    /environment:/,
    'no job of its own enters an environment: staging is entered by the called workflow',
  );
  assert.doesNotMatch(text, /production|appshell-prod|registry\.appshell\.org/);
  assert.doesNotMatch(
    text,
    /upload-examples|aws |appshell publish|APPSHELL_/,
    'it uploads and publishes nothing itself',
  );
  assert.doesNotMatch(
    text,
    /npm publish|lerna version|lerna publish|registry-url|NODE_AUTH_TOKEN/,
    'nothing goes to npm',
  );
  assert.doesNotMatch(
    text,
    /git push|git tag|git commit|gh release|contents: write|packages: write/,
    'and no tag, commit, release or image is made',
  );
});

test('release-candidate.yml builds with no credential, and hands on what the example job does', () => {
  const text = code(workflow('release-candidate.yml'));
  for (const name of ['plan', 'build']) {
    const body = job(text, name);
    assert.match(
      body,
      /\n {4}permissions:\n {6}contents: read\n(?! {6})/,
      `${name} only reads the repository`,
    );
    assert.doesNotMatch(body, /secrets\.|id-token|vars\./, `${name} holds nothing`);
    assert.match(body, /persist-credentials: false/);
  }
  const build = job(text, 'build');
  const order = [
    'npm run build',
    'npm pack --pack-destination "$RUNNER_TEMP/packs"',
    'npm install --no-save "$RUNNER_TEMP"/packs/*.tgz',
    'Version the examples as the candidate',
    'Build and test the examples',
    'actions/upload-artifact@',
  ].map((marker) => build.indexOf(marker));
  assert.ok(order.every((at) => at > 0));
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
    "this commit's packages, packed; then the examples, versioned, built and tested",
  );

  // The artifact pipeline.yml's example job hands on, which publish-staging.yml downloads.
  const released = job(code(workflow('pipeline.yml')), 'example');
  const artifact =
    /\n {10}name: examples\n {10}path: \|\n {12}examples\/appshell-react-host\/apps\/\*\/dist\n {12}examples\/appshell-react-host\/apps\/\*\/package\.json\n/;
  assert.match(released, artifact);
  assert.match(build, artifact);
  assert.match(build, /retention-days: 7/);

  const uses = [...text.matchAll(/uses: (\S+)/g)]
    .map(([, action]) => action)
    .filter((action) => !action.startsWith('./'));
  assert.ok(uses.length >= 4);
  for (const action of uses)
    assert.match(action, /@[0-9a-f]{40}$/, `${action} is pinned by commit`);
});

test('release-candidate.yml writes no input into a script', () => {
  const text = code(workflow('release-candidate.yml'));
  const runs = [...text.matchAll(/\n {8}run: (?:\|\n((?: {10}.*\n| *\n)+)|(.*)\n)/g)].map(
    ([, block, line]) => block ?? line,
  );
  assert.ok(runs.length >= 8);
  for (const run of runs)
    assert.doesNotMatch(run, /\$\{\{/, 'every value reaches a script through its environment');
});

test("release-candidate.yml reaches staging through publish-staging.yml, as a candidate, with the last release's cli", () => {
  const text = job(code(workflow('release-candidate.yml')), 'publish-staging');
  assert.match(text, /\n {4}needs: \[plan, build\]\n/);
  assert.match(text, /\n {4}uses: \.\/\.github\/workflows\/publish-staging\.yml\n/);
  assert.match(
    text,
    /\n {4}with:\n {6}version: \$\{\{ needs\.plan\.outputs\.version \}\}\n {6}kind: candidate\n {6}cli-version: \$\{\{ needs\.plan\.outputs\.released \}\}\n/,
  );
  const [, passed] = text.match(/\n {4}secrets:\n((?: {6}.*\n?)+)/);
  assert.deepEqual(
    passed
      .trimEnd()
      .split('\n')
      .map((line) => line.trim()),
    [
      'SPACES_ACCESS_KEY_ID: ${{ secrets.SPACES_ACCESS_KEY_ID }}',
      'SPACES_SECRET_ACCESS_KEY: ${{ secrets.SPACES_SECRET_ACCESS_KEY }}',
    ],
  );
  assert.doesNotMatch(text, /secrets: inherit|environment:|continue-on-error/);
  assert.match(text, /github\.ref == 'refs\/heads\/main'/);
});

// The first step of the plan job, run as the workflow has it.
const planCheck = (candidate, ref = 'refs/heads/main') =>
  spawnSync(
    'bash',
    [
      '-c',
      script(
        step(
          job(code(workflow('release-candidate.yml')), 'plan'),
          "Check the ref and the candidate's version",
        ),
      ),
    ],
    {
      env: { PATH: process.env.PATH, GITHUB_REF: ref, CANDIDATE: candidate },
      encoding: 'utf8',
    },
  );

test('a candidate is X.Y.Z-rc.N, and cut from main', () => {
  assert.equal(planCheck('1.1.0-rc.1').status, 0);
  assert.equal(planCheck('2.0.0-rc.12').status, 0);
  assert.notEqual(planCheck('1.1.0-rc.1', 'refs/heads/feat/x').status, 0, 'not from a branch');
  for (const name of [
    '1.1.0',
    '1.1.0-rc.0',
    '1.1.0-rc1',
    '1.1.0-alpha.1',
    'v1.1.0-rc.1',
    '1.1.0-rc.1; id',
    '$(id)',
    '1.1.0-rc.1\nx',
    '',
  ]) {
    const result = planCheck(name);
    assert.notEqual(result.status, 0, JSON.stringify(name));
    assert.doesNotMatch(result.stdout + result.stderr, /uid=/, 'and nothing in it runs');
  }
});

// The second, against this repository's own lerna.json and examples.
const resolveCandidate = (candidate) => {
  const output = join(root, 'output');
  writeFileSync(output, '');
  const result = spawnSync(
    'bash',
    [
      '-c',
      script(
        step(
          job(code(workflow('release-candidate.yml')), 'plan'),
          'Resolve the last release and the examples',
        ),
      ),
    ],
    {
      cwd: resolve(HERE, '../..'),
      env: {
        PATH: process.env.PATH,
        CANDIDATE: candidate,
        GITHUB_OUTPUT: output,
        GITHUB_SHA: 'abc',
      },
      encoding: 'utf8',
    },
  );
  return {
    ...result,
    output: result.stdout + result.stderr,
    outputs: readFileSync(output, 'utf8'),
  };
};

test('a candidate is ahead of the last release, whose cli publishes it', () => {
  const { version } = JSON.parse(readFileSync(resolve(HERE, '../../lerna.json'), 'utf8'));
  const [major, minor] = version.split('.').map(Number);
  const next = `${major}.${minor + 1}.0`;

  const result = resolveCandidate(`${next}-rc.2`);
  assert.equal(result.status, 0, result.output);
  assert.equal(
    result.outputs,
    `version=${next}-rc.2\nreleased=${version}\nnames=@appshell/sample-mfe-container @appshell/sample-mfe-ping @appshell/sample-mfe-pong\n`,
  );

  const behind = resolveCandidate(`${version}-rc.1`);
  assert.notEqual(behind.status, 0, 'a candidate of the version already released');
  assert.match(behind.output, /is not ahead of it/);
  assert.notEqual(resolveCandidate('0.0.1-rc.1').status, 0, 'or of an older one');
  assert.equal(behind.outputs, '', 'and nothing is handed to the build');
});

// The third: a number with any bytes in the bucket can't be built again.
const LISTING = (count, bucket = 'appshell-staging') =>
  `<?xml version="1.0"?><ListBucketResult><Name>${bucket}</Name><Prefix>p</Prefix><MaxKeys>1</MaxKeys>` +
  `${
    count ? '<Contents><Key>k</Key></Contents>' : ''
  }<KeyCount>${count}</KeyCount></ListBucketResult>`;

// curl answers as `-w '\n%{http_code}'` makes it: the body, then the status on its own line.
// Each call takes the next answer in the list, one a line as `status body`.
const numberFree = (answers) => {
  writeFileSync(calls, '');
  writeFileSync(
    join(root, 'answers'),
    `${answers.map(([status, body]) => `${status} ${body}`).join('\n')}\n`,
  );
  fake(
    bin,
    'curl',
    `n=$(grep -c '^curl ' "$CALLS"); line=$(sed -n "\${n}p" "${join(
      root,
      'answers',
    )}"); printf '%s\\n%s' "\${line#* }" "\${line%% *}"`,
  );
  const result = spawnSync(
    'bash',
    [
      '-c',
      script(
        step(
          job(code(workflow('release-candidate.yml')), 'plan'),
          "The candidate's number hasn't been used",
        ),
      ),
    ],
    {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        CALLS: calls,
        NAMES: '@appshell/sample-mfe-container @appshell/sample-mfe-ping @appshell/sample-mfe-pong',
        VERSION: '1.1.0-rc.1',
        STAGING_BUCKET_URL: 'https://appshell-staging.nyc3.digitaloceanspaces.com',
      },
      encoding: 'utf8',
    },
  );
  return { ...result, output: result.stdout + result.stderr, calls: readFileSync(calls, 'utf8') };
};

test("a candidate's number is free only when staging's bucket lists nothing under any example", () => {
  const free = numberFree([
    ['200', LISTING(0)],
    ['200', LISTING(0)],
    ['200', LISTING(0)],
  ]);
  assert.equal(free.status, 0, free.output);
  for (const name of ['sample-mfe-container', 'sample-mfe-ping', 'sample-mfe-pong']) {
    assert.match(
      free.calls,
      new RegExp(
        `https://appshell-staging\\.nyc3\\.digitaloceanspaces\\.com/\\?list-type=2&max-keys=1&prefix=appshell/${name}/1\\.1\\.0-rc\\.1/$`,
        'm',
      ),
    );
  }
  assert.doesNotMatch(free.calls, /Authorization|-H |-X |-d /, 'asked anonymously, and only asked');
});

// Copilot on #116: asking for remoteEntry.js alone took a version cut short, which has every
// object but that one, for a number nobody had used.
test("a candidate's number is taken by any object of any example, a finished upload or not", () => {
  const taken = numberFree([
    ['200', LISTING(0)],
    ['200', LISTING(1)],
    ['200', LISTING(0)],
  ]);
  assert.notEqual(taken.status, 0);
  assert.match(
    taken.output,
    /already holds bytes of @appshell\/sample-mfe-ping@1\.1\.0-rc\.1.*cut the next candidate/,
  );
});

test('an answer that says neither is not a yes', () => {
  assert.notEqual(
    numberFree([
      ['200', LISTING(0)],
      ['200', LISTING(0)],
      ['503', LISTING(0)],
    ]).status,
    0,
    'not a 200',
  );
  assert.notEqual(
    numberFree([['200', '<Error><Code>SlowDown</Code></Error>']]).status,
    0,
    'not a listing',
  );
  assert.notEqual(
    numberFree([['200', LISTING(0, 'appshell-prod')]]).status,
    0,
    "another bucket's listing",
  );
});
