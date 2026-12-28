/*
 * Staging's registry reads its own bucket, appshell-staging, and publish-staging.yml fills it
 * (navaris/argocd-deployment-repo#338): each version's bytes, from the artifact the job already
 * holds, with production's own upload script and the `staging` environment's key. These hold
 * what that rests on:
 *
 *   - the upload step, run as the workflow has it, against a fake upload script: it writes to
 *     appshell-staging whatever the environment's variables say, and refuses when they disagree;
 *   - upload-examples.sh, against fake curl and aws: a version is written once, remoteEntry.js
 *     last, and one that is already there is skipped, never overwritten;
 *   - the workflow files, read as text: which job holds which key, and that a run publishes
 *     one kind of version, final or candidate, checked before anything is uploaded.
 *
 *   npx jest scripts/__tests__
 */
const assert = require('assert/strict');
const { spawnSync } = require('child_process');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join, resolve, dirname } = require('path');

const HERE = __dirname;
const UPLOAD = resolve(HERE, '../upload-examples.sh');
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
  root = mkdtempSync(join(tmpdir(), 'staging-bucket-'));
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

// ── The upload step, as publish-staging.yml runs it ───────────────────────────────────────────

const uploadStep = () =>
  step(
    job(code(workflow('publish-staging.yml')), 'publish'),
    "Upload each version's bytes to appshell-staging, once",
  );

// The step's own script, in a directory whose scripts/upload-examples.sh only says what it was
// given. The workflow-level env the step reads is supplied as the workflow sets it.
const runUploadStep = (env = {}) => {
  fake(
    join(root, 'scripts'),
    'upload-examples.sh',
    'echo "given BUCKET=$BUCKET READ_BASE=$READ_BASE S3_ENDPOINT=$S3_ENDPOINT VERSION=$VERSION" >> "$CALLS"',
  );
  const [, bucket] = code(workflow('publish-staging.yml')).match(/\n {2}STAGING_BUCKET: (\S+)\n/);
  const [, endpoint] = code(workflow('publish-staging.yml')).match(
    /\n {2}STAGING_ENDPOINT: (\S+)\n/,
  );
  const result = spawnSync('bash', ['-c', script(uploadStep())], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      CALLS: calls,
      STAGING_BUCKET: bucket,
      STAGING_ENDPOINT: endpoint,
      VERSION: '1.1.0',
      AWS_ACCESS_KEY_ID: 'an id',
      AWS_SECRET_ACCESS_KEY: 'a key',
      AWS_DEFAULT_REGION: 'nyc3',
      CONFIGURED_BUCKET: 'appshell-staging',
      CONFIGURED_ENDPOINT: 'https://nyc3.digitaloceanspaces.com',
      ...env,
    },
    encoding: 'utf8',
  });
  return { ...result, output: result.stdout + result.stderr, calls: readFileSync(calls, 'utf8') };
};

test("the upload step writes to appshell-staging, read as staging's registry reads it", () => {
  const result = runUploadStep();
  assert.equal(result.status, 0, result.output);
  assert.match(result.calls, /^upload-examples\.sh apps$/m, "production's script, on the artifact");
  assert.match(
    result.calls,
    /given BUCKET=appshell-staging READ_BASE=https:\/\/appshell-staging\.nyc3\.digitaloceanspaces\.com S3_ENDPOINT=https:\/\/nyc3\.digitaloceanspaces\.com VERSION=1\.1\.0$/m,
    'and held to the version the caller named, in lockstep',
  );
});

test("the upload step refuses when the environment's bucket is another, production's included", () => {
  for (const configured of ['appshell-prod', '', 'appshell-staging-2']) {
    const result = runUploadStep({ CONFIGURED_BUCKET: configured });
    assert.notEqual(result.status, 0, configured);
    assert.match(
      result.output,
      /::error::the staging environment's SPACES_BUCKET is '.*', not appshell-staging/,
    );
    assert.doesNotMatch(result.calls, /upload-examples/, 'and nothing is uploaded');
  }
});

// A variable can't move the upload: the bucket written to is the constant, not the variable.
test('the upload step never uses the configured bucket as the bucket', () => {
  const text = script(uploadStep());
  assert.match(
    text,
    /BUCKET="\$STAGING_BUCKET" S3_ENDPOINT="\$STAGING_ENDPOINT" \\\n\s+READ_BASE="https:\/\/\$STAGING_BUCKET\.\$\{STAGING_ENDPOINT#https:\/\/\}"/,
  );
  assert.doesNotMatch(text, /BUCKET="?\$CONFIGURED_BUCKET/);
  assert.match(
    code(workflow('publish-staging.yml')),
    /\n {2}STAGING_BUCKET: appshell-staging\n/,
    'a constant',
  );
});

// Environment secrets reach a reusable workflow only if the caller passes them by name; when it
// doesn't they are empty, with no error from GitHub. The step says so instead of letting the
// aws cli look for a credential somewhere else.
test('the upload step refuses to run without a key', () => {
  for (const missing of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']) {
    const result = runUploadStep({ [missing]: '' });
    assert.notEqual(result.status, 0, missing);
    assert.match(result.output, /::error::this job has no key for appshell-staging/);
    assert.doesNotMatch(result.calls, /upload-examples/);
  }
});

// Only the scheme was checked at first, so any https host would have been sent the bytes and a
// signed request (Copilot on appshellhq/appshell#115). The endpoint is a constant, like the
// bucket, and the variable must be it.
test("the upload step refuses when the environment's endpoint is another, and never uses it", () => {
  for (const endpoint of [
    '',
    'http://nyc3.digitaloceanspaces.com',
    'https://sfo3.digitaloceanspaces.com',
    'https://nyc3.digitaloceanspaces.com.example.com',
    'https://example.com',
  ]) {
    const result = runUploadStep({ CONFIGURED_ENDPOINT: endpoint });
    assert.notEqual(result.status, 0, endpoint);
    assert.match(
      result.output,
      /::error::the staging environment's SPACES_ENDPOINT is '.*', not https:\/\/nyc3\.digitaloceanspaces\.com/,
    );
    assert.doesNotMatch(result.calls, /upload-/, 'and nothing is uploaded');
  }
  const text = script(uploadStep());
  assert.match(text, /S3_ENDPOINT="\$STAGING_ENDPOINT"/);
  assert.doesNotMatch(text, /(S3_ENDPOINT|READ_BASE)="[^"]*\$CONFIGURED_ENDPOINT/);
  assert.match(
    code(workflow('publish-staging.yml')),
    /\n {2}STAGING_ENDPOINT: https:\/\/nyc3\.digitaloceanspaces\.com\n/,
    'a constant',
  );
});

// ── upload-examples.sh, as that step runs it ───────────────────────────────────────────────────

const READ_BASE = 'https://appshell-staging.nyc3.digitaloceanspaces.com';

const upload = (env = {}) => {
  // curl: the bucket answers with the status the test sets. aws: only records what it was asked.
  fake(bin, 'curl', 'printf \'%s\' "${BUCKET_STATUS-404}"');
  fake(bin, 'aws', 'exit "${AWS_EXIT-0}"');
  const apps = join(root, 'apps');
  mkdirSync(join(apps, 'sample-mfe-ping', 'dist'), { recursive: true });
  writeFileSync(
    join(apps, 'sample-mfe-ping', 'package.json'),
    JSON.stringify({
      name: '@appshell/sample-mfe-ping',
      version: env.BUILT ?? env.VERSION ?? '1.1.0',
    }),
  );
  const result = spawnSync('bash', [UPLOAD, 'apps'], {
    cwd: root,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      CALLS: calls,
      BUCKET: 'appshell-staging',
      S3_ENDPOINT: 'https://nyc3.digitaloceanspaces.com',
      READ_BASE,
      ...env,
    },
    encoding: 'utf8',
  });
  return { ...result, output: result.stdout + result.stderr, calls: readFileSync(calls, 'utf8') };
};

test('upload: a version staging lacks is uploaded, remoteEntry.js last', () => {
  const result = upload();
  assert.equal(result.status, 0, result.output);
  assert.match(
    result.calls,
    new RegExp(`curl .*${READ_BASE}/appshell/sample-mfe-ping/1\\.1\\.0/remoteEntry\\.js`),
  );
  const puts = result.calls.split('\n').filter((line) => line.startsWith('aws '));
  assert.equal(puts.length, 2);
  assert.match(
    puts[0],
    /s3:\/\/appshell-staging\/appshell\/sample-mfe-ping\/1\.1\.0\/ --recursive .*--exclude remoteEntry\.js/,
  );
  assert.match(
    puts[1],
    /dist\/remoteEntry\.js s3:\/\/appshell-staging\/appshell\/sample-mfe-ping\/1\.1\.0\/remoteEntry\.js/,
  );
  for (const put of puts)
    assert.match(put, /--endpoint-url https:\/\/nyc3\.digitaloceanspaces\.com/);
  assert.match(result.output, /appshell\/sample-mfe-ping\/1\.1\.0: uploaded/);
});

test('upload: a version staging already holds is skipped, and nothing is overwritten', () => {
  const result = upload({ BUCKET_STATUS: '200' });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /appshell\/sample-mfe-ping\/1\.1\.0: already there/);
  assert.doesNotMatch(result.calls, /^aws /m, 'no write at all');
});

test('upload: a candidate goes under its own version, beside no final', () => {
  const result = upload({ VERSION: '1.1.0-rc.1' });
  assert.equal(result.status, 0, result.output);
  assert.match(
    result.calls,
    /s3:\/\/appshell-staging\/appshell\/sample-mfe-ping\/1\.1\.0-rc\.1\/remoteEntry\.js/,
  );
});

// upload-examples.sh's own rule, which the staging step relies on as production's job does.
test('upload: an example at another version than the run names stops it', () => {
  const result = upload({ VERSION: '1.1.0', BUILT: '1.0.4' });
  assert.notEqual(result.status, 0);
  assert.match(
    result.output,
    /::error::@appshell\/sample-mfe-ping is at 1\.0\.4, not this release's 1\.1\.0/,
  );
  assert.doesNotMatch(result.calls, /^aws /m);
});

test('upload: an answer that is neither there nor not there writes nothing', () => {
  const result = upload({ BUCKET_STATUS: '503' });
  assert.notEqual(result.status, 0);
  assert.match(
    result.output,
    /::error::reading appshell\/sample-mfe-ping\/1\.1\.0\/remoteEntry\.js answered 503/,
  );
  assert.doesNotMatch(result.calls, /^aws /m);
});

test('upload: a failed upload fails the step before remoteEntry.js is written', () => {
  const result = upload({ AWS_EXIT: '1' });
  assert.notEqual(result.status, 0);
  assert.equal(
    result.calls.split('\n').filter((line) => line.startsWith('aws ')).length,
    1,
    'remoteEntry.js is not reached',
  );
});

// ── Which job holds which key ─────────────────────────────────────────────────────────────────

test("publish-staging.yml gives staging's key to the upload step alone", () => {
  const text = code(workflow('publish-staging.yml'));
  const upload = uploadStep();
  assert.match(upload, /AWS_ACCESS_KEY_ID: \$\{\{ secrets\.SPACES_ACCESS_KEY_ID \}\}/);
  assert.match(upload, /AWS_SECRET_ACCESS_KEY: \$\{\{ secrets\.SPACES_SECRET_ACCESS_KEY \}\}/);
  assert.match(upload, /CONFIGURED_ENDPOINT: \$\{\{ vars\.SPACES_ENDPOINT \}\}/);
  assert.match(upload, /AWS_DEFAULT_REGION: \$\{\{ vars\.SPACES_REGION \}\}/);
  assert.match(upload, /CONFIGURED_BUCKET: \$\{\{ vars\.SPACES_BUCKET \}\}/);

  const elsewhere = text.replace(upload, '');
  assert.doesNotMatch(elsewhere, /secrets\./, 'no other step, and no other job, reads a secret');
  assert.doesNotMatch(
    job(text, 'ready'),
    /environment:|secrets\.|vars\./,
    'the job outside the environment holds nothing',
  );
  assert.doesNotMatch(text, /secrets: inherit/);
});

test('publish-staging.yml declares the two secrets its callers must pass, and no other', () => {
  const text = code(workflow('publish-staging.yml'));
  const [, declared] = text.match(/\n {4}secrets:\n((?: {6}.*\n)+)/);
  assert.deepEqual(
    declared.match(/^ {6}\S+(?=:)/gm).map((name) => name.trim()),
    ['SPACES_ACCESS_KEY_ID', 'SPACES_SECRET_ACCESS_KEY'],
  );
  assert.equal(
    [...declared.matchAll(/required: true/g)].length,
    2,
    'a caller that passes neither fails',
  );
});

test('publish-staging.yml uploads after the kind and registry checks, and before the tailnet is joined', () => {
  const text = job(code(workflow('publish-staging.yml')), 'publish');
  const order = [
    "Each version is of this run's kind, and production's registry agrees",
    "Upload each version's bytes to appshell-staging, once",
    'Join the tailnet',
    'Publish each version to staging',
    "Staging's registry holds each version, as its kind requires",
  ].map((name) => text.indexOf(`- name: ${name}\n`));
  assert.ok(
    order.every((at) => at > 0),
    'every step is there',
  );
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );
});

test('publish-staging.yml takes one kind a run, final unless the caller says candidate', () => {
  const text = code(workflow('publish-staging.yml'));
  assert.match(
    text,
    /\n {6}kind:\n(?: {8}.*\n)*? {8}type: string\n(?: {8}.*\n)*? {8}default: final\n/,
  );
  assert.match(
    text,
    /\n {2}KIND: \$\{\{ inputs\.kind \}\}\n/,
    'read from the environment, never written into a script',
  );
  assert.match(text, /\n {2}VERSION: \$\{\{ inputs\.version \}\}\n/);
  assert.match(text, /\n {2}CLI_VERSION: \$\{\{ inputs\.cli-version \|\| inputs\.version \}\}\n/);
  assert.doesNotMatch(
    text.split('\njobs:\n')[1],
    /\$\{\{ inputs\./,
    'and no job or step is written with an input',
  );

  const checks = script(
    step(
      job(text, 'publish'),
      "Each version is of this run's kind, and production's registry agrees",
    ),
  );
  assert.match(
    checks,
    /final\)\n[\s\S]*?scripts\/publish-staging\.sh finals apps\n\s+scripts\/publish-staging\.sh preflight apps\n\s+;;/,
  );
  assert.match(
    checks,
    /candidate\)\n\s+scripts\/publish-staging\.sh candidates apps\n\s+scripts\/publish-staging\.sh unreleased apps\n\s+;;/,
  );
  assert.match(checks, /\*\)\n\s+echo "::error::.*\n\s+exit 1/, 'anything else stops it');

  const verify = script(
    step(job(text, 'publish'), "Staging's registry holds each version, as its kind requires"),
  );
  assert.match(verify, /final\) scripts\/publish-staging\.sh verify apps ;;/);
  assert.match(verify, /candidate\) scripts\/publish-staging\.sh verify-candidate apps ;;/);
  assert.match(verify, /\*\) exit 1 ;;/);
});

// The cli is npx'd at a version an input names, so the step holds it to a release's shape, and a
// final to its own, before anything could run it. With a fake publish-staging.sh that passes.
test("the kind step refuses a cli version that isn't a release, and a final published with another's", () => {
  const check = script(
    step(
      job(code(workflow('publish-staging.yml')), 'publish'),
      "Each version is of this run's kind, and production's registry agrees",
    ),
  );
  fake(join(root, 'scripts'), 'publish-staging.sh', '');
  const run = (env) =>
    spawnSync('bash', ['-c', check], {
      cwd: root,
      env: { PATH: process.env.PATH, CALLS: calls, ...env },
      encoding: 'utf8',
    });
  assert.equal(run({ KIND: 'final', VERSION: '1.1.0', CLI_VERSION: '1.1.0' }).status, 0);
  assert.equal(run({ KIND: 'candidate', VERSION: '1.1.0-rc.1', CLI_VERSION: '1.0.4' }).status, 0);
  assert.match(
    readFileSync(calls, 'utf8'),
    /publish-staging\.sh finals apps\npublish-staging\.sh preflight apps\npublish-staging\.sh candidates apps\npublish-staging\.sh unreleased apps\n$/,
  );
  writeFileSync(calls, '');
  for (const env of [
    { KIND: 'final', VERSION: '1.1.0', CLI_VERSION: '1.0.4' },
    { KIND: 'candidate', VERSION: '1.1.0-rc.1', CLI_VERSION: '1.1.0-rc.1' },
    { KIND: 'candidate', VERSION: '1.1.0-rc.1', CLI_VERSION: 'latest' },
    {
      KIND: 'candidate',
      VERSION: '1.1.0-rc.1',
      CLI_VERSION: '1.0.4 --registry=https://example.com',
    },
    { KIND: 'candidate', VERSION: '1.1.0-rc.1', CLI_VERSION: '' },
    { KIND: 'both', VERSION: '1.1.0', CLI_VERSION: '1.1.0' },
  ]) {
    const result = run(env);
    assert.notEqual(result.status, 0, JSON.stringify(env));
    assert.match(result.stdout, /::error::/);
  }
  assert.equal(readFileSync(calls, 'utf8'), '', 'and nothing was asked of either registry');
});

test('the job outside the environment refuses a kind that is neither', () => {
  const check = script(
    step(
      job(code(workflow('publish-staging.yml')), 'ready'),
      'Check the caller and the tailnet identity',
    ),
  );
  for (const [kind, status] of [
    ['final', 0],
    ['candidate', 0],
    ['', 1],
    ['finals', 1],
    ['final; id', 1],
  ]) {
    const result = spawnSync('bash', ['-c', check], {
      env: {
        PATH: process.env.PATH,
        GITHUB_REF: 'refs/heads/main',
        KIND: kind,
        TAILNET_CLIENT_ID: 'abc',
        GITHUB_OUTPUT: '/dev/null',
        GITHUB_STEP_SUMMARY: '/dev/null',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, status, `kind '${kind}': ${result.stdout}${result.stderr}`);
  }
});

// The caller passes the two secrets by name and nothing more, from a job that names no
// environment, so what arrives in the called job is the staging environment's.
test("pipeline.yml calls publish-staging.yml as final, passing staging's two secrets by name", () => {
  const text = job(code(workflow('pipeline.yml')), 'publish_examples_staging');
  assert.match(text, /\n {4}uses: \.\/\.github\/workflows\/publish-staging\.yml\n/);
  assert.match(
    text,
    /\n {4}with:\n {6}version: \$\{\{ needs\.publish_npm_packages\.outputs\.version \}\}\n {6}kind: final\n/,
  );
  assert.doesNotMatch(
    text,
    /cli-version/,
    "a final is published with its own cli, the workflow's default",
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

test("pipeline.yml's production job is the only one with production's key, and never staging's bucket", () => {
  const text = code(workflow('pipeline.yml'));
  const production = job(text, 'publish_examples');
  assert.match(production, /\n {4}environment: production\n/);
  assert.match(production, /BUCKET: \$\{\{ vars\.SPACES_BUCKET \}\}/);
  assert.doesNotMatch(text, /appshell-staging/, "pipeline.yml never names staging's bucket");
  const names = [...text.split('\njobs:\n')[1].matchAll(/^ {2}([A-Za-z0-9_-]+):\n/gm)].map(
    ([, name]) => name,
  );
  assert.ok(names.length >= 8, 'every job was read');
  for (const name of names.filter(
    (name) => !['publish_examples', 'publish_examples_staging'].includes(name),
  )) {
    assert.doesNotMatch(job(text, name), /SPACES_/, `${name} holds no bucket key`);
  }
  // The pull-request check uploads to a stand-in bucket inside the job, with made-up credentials.
  assert.match(job(text, 'examples_e2e'), /AWS_ACCESS_KEY_ID: e2e\n/);
  assert.equal(
    [...text.matchAll(/environment: staging/g)].length,
    0,
    'pipeline.yml itself never enters the staging environment',
  );
});
