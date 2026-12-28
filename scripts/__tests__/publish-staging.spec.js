/*
 * scripts/publish-staging.sh publishes a release's examples to staging's registry after
 * production's, and .github/workflows/publish-staging.yml is the one workflow that runs it
 * (navaris/argocd-deployment-repo#338). Against fake curl and npx: only a final release passes,
 * staging gets nothing production doesn't hold, the publish goes to staging's registry whatever
 * the environment says, and staging's copy must be production's by digest. A release candidate
 * is the other kind: X.Y.Z-rc.N, which production's registry must not hold, before or after.
 * And of the workflow files themselves: the staging workflow has no trigger of its own, joins
 * the tailnet with a pinned action and client, and runs only after production's publish has
 * succeeded, on main. What it uploads, and with which key, is staging-bucket.spec.js.
 */
const assert = require('assert/strict');
const { spawnSync } = require('child_process');
const { createHash } = require('crypto');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join, resolve } = require('path');

const HERE = __dirname;
const SCRIPT = resolve(HERE, '../publish-staging.sh');
const WORKFLOWS = resolve(HERE, '../../.github/workflows');
const STAGING = 'https://registry.staging.appshell.org';
const PRODUCTION = 'https://registry.appshell.org';

let root;
let bin;
let calls;
let packages;
let ca;

const fake = (name, body) => {
  writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "$CALLS"\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
};

const example = (directory, name, version) => {
  mkdirSync(join(packages, directory, 'dist'), { recursive: true });
  writeFileSync(join(packages, directory, 'package.json'), JSON.stringify({ name, version }));
  writeFileSync(join(packages, directory, 'dist/appshell.template.json'), '{}');
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'publish-staging-'));
  bin = join(root, 'bin');
  mkdirSync(bin);
  calls = join(root, 'calls');
  writeFileSync(calls, '');
  packages = join(root, 'apps');
  mkdirSync(packages);
  ca = join(root, 'staging-root.pem');
  writeFileSync(ca, 'a certificate');

  // curl: each registry answers with the status and digest the test sets for it.
  fake(
    'curl',
    `out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in -o) out="$2"; shift ;; http*) url="$1" ;; esac
  shift
done
case "$url" in
  ${PRODUCTION}/*) status="\${PRODUCTION_STATUS-200}"; digest="\${PRODUCTION_DIGEST-abc123}" ;;
  ${STAGING}/*) status="\${STAGING_STATUS-200}"; digest="\${STAGING_DIGEST-abc123}" ;;
  *) exit 7 ;;
esac
printf '{"digest":"%s"}' "$digest" > "$out"
printf '%s' "$status"`,
  );
  // npx: the cli, saying where it was run and for which registry.
  fake(
    'npx',
    'echo "publish-env cwd=$(basename "$PWD") registry=${APPSHELL_REGISTRY-unset} ca=${NODE_EXTRA_CA_CERTS-unset}" >> "$CALLS"\n' +
      'echo "publish-credentials $(test -e "${APPSHELL_CREDENTIALS-/}" && echo present || echo absent)" >> "$CALLS"\n' +
      'exit "${PUBLISH_EXIT-0}"',
  );
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const run = (command, env = {}, options = {}) => {
  const result = spawnSync('bash', [SCRIPT, command, options.packages ?? packages], {
    cwd: options.cwd,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      CALLS: calls,
      APPSHELL_CLI: '@appshell/cli@1.0.3',
      STAGING_CA: ca,
      ...env,
    },
    encoding: 'utf8',
  });
  return { ...result, output: result.stdout + result.stderr, calls: readFileSync(calls, 'utf8') };
};

test('finals: a final release passes', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.0.3');
  const result = run('finals');
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /appshell\/sample-mfe-ping@1\.0\.3: a final release/);
});

for (const version of [
  '1.0.3-rc.1',
  '1.0.0-alpha.137',
  '1.0.3+build.1',
  '1.0',
  'v1.0.3',
  '01.0.3',
]) {
  test(`finals: ${version} is refused`, () => {
    example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.0.3');
    example('sample-mfe-pong', '@appshell/sample-mfe-pong', version);
    const result = run('finals');
    assert.notEqual(result.status, 0);
    assert.match(result.output, /::error::appshell\/sample-mfe-pong@.* isn't a final release/);
  });
}

test('with nothing to publish, every command fails', () => {
  for (const command of [
    'finals',
    'candidates',
    'preflight',
    'unreleased',
    'publish',
    'verify',
    'verify-candidate',
  ]) {
    const result = run(command);
    assert.notEqual(result.status, 0, command);
    assert.match(result.output, /no package in/);
  }
});

test('candidates: X.Y.Z-rc.N passes', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.1.0-rc.1');
  example('sample-mfe-pong', '@appshell/sample-mfe-pong', '1.1.0-rc.12');
  const result = run('candidates');
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /appshell\/sample-mfe-ping@1\.1\.0-rc\.1: a release candidate/);
});

// A final among candidates would reach staging without production's digest to be held to; the
// other shapes are prereleases nobody cuts here, and ones argocd's pin rule wouldn't recognise.
for (const version of [
  '1.1.0',
  '1.1.0-rc.0',
  '1.1.0-rc.01',
  '1.1.0-rc1',
  '1.1.0-rc',
  '1.1.0-RC.1',
  '1.1.0-rc.1.2',
  '1.1.0-rc.1+build',
  '1.0.0-alpha.137',
  '1.1.0-beta.1',
  'v1.1.0-rc.1',
]) {
  test(`candidates: ${version} is refused`, () => {
    example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.1.0-rc.1');
    example('sample-mfe-pong', '@appshell/sample-mfe-pong', version);
    const result = run('candidates');
    assert.notEqual(result.status, 0);
    assert.match(result.output, /::error::appshell\/sample-mfe-pong@.* isn't a release candidate/);
  });
}

test('preflight: production holds each version, read anonymously', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.0.3');
  const result = run('preflight');
  assert.equal(result.status, 0, result.output);
  assert.match(
    result.calls,
    /curl .*https:\/\/registry\.appshell\.org\/v1\/packages\/appshell\/sample-mfe-ping\?version=1\.0\.3/,
  );
  assert.doesNotMatch(
    result.calls,
    /Authorization|--cacert|-H |-d |-X /,
    'no credential, header, body or method',
  );
  assert.doesNotMatch(result.calls, /staging/, 'and staging is not asked');
});

test('preflight: a version production does not hold stops it', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.0.3');
  const result = run('preflight', { PRODUCTION_STATUS: '404' });
  assert.notEqual(result.status, 0);
  assert.match(
    result.output,
    /production's registry doesn't hold appshell\/sample-mfe-ping@1\.0\.3, so staging doesn't get it/,
  );
});

test('preflight: an answer that is neither there nor not there stops it', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.0.3');
  const result = run('preflight', { PRODUCTION_STATUS: '503' });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /answered 503 for appshell\/sample-mfe-ping@1\.0\.3/);
});

test("unreleased: production's registry holds no candidate, read anonymously", () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.1.0-rc.1');
  const result = run('unreleased', { PRODUCTION_STATUS: '404' });
  assert.equal(result.status, 0, result.output);
  assert.match(
    result.output,
    /appshell\/sample-mfe-ping@1\.1\.0-rc\.1: not in production's registry/,
  );
  assert.match(
    result.calls,
    /curl .*https:\/\/registry\.appshell\.org\/v1\/packages\/appshell\/sample-mfe-ping\?version=1\.1\.0-rc\.1/,
  );
  assert.doesNotMatch(
    result.calls,
    /Authorization|--cacert|-H |-d |-X /,
    'no credential, header, body or method',
  );
  assert.doesNotMatch(result.calls, /staging/, 'and staging is not asked');
});

test('unreleased: a candidate production holds stops it', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.1.0-rc.1');
  const result = run('unreleased');
  assert.notEqual(result.status, 0);
  assert.match(
    result.output,
    /production's registry holds appshell\/sample-mfe-ping@1\.1\.0-rc\.1 \(abc123\)/,
  );
});

// "Doesn't hold it" is a 404 and nothing else: an answer that didn't arrive proves nothing.
test('unreleased: an answer that is neither there nor not there stops it', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.1.0-rc.1');
  const result = run('unreleased', { PRODUCTION_STATUS: '503' });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /answered 503 for appshell\/sample-mfe-ping@1\.1\.0-rc\.1/);
});

test("publish: each example goes to staging's registry, whatever the environment says", () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.0.3');
  example('sample-mfe-pong', '@appshell/sample-mfe-pong', '1.0.3');
  const result = run('publish', { APPSHELL_REGISTRY: PRODUCTION });
  assert.equal(result.status, 0, result.output);
  assert.match(
    result.calls,
    /npx --yes @appshell\/cli@1\.0\.3 publish --template dist\/appshell\.template\.json/,
  );
  const published = result.calls.split('\n').filter((line) => line.startsWith('publish-env'));
  assert.equal(published.length, 2, 'one publish an example');
  for (const line of published) {
    assert.match(line, new RegExp(`registry=${STAGING} ca=${ca}$`), line);
  }
  assert.match(result.calls, /cwd=sample-mfe-ping/);
  assert.match(result.calls, /cwd=sample-mfe-pong/);
  assert.doesNotMatch(result.calls, /--force/, 'never forced');
});

// The workflow gives the root as a path relative to the repository, and the publish runs from
// each example's directory, where Node would look for it and not find it.
test('publish: a relative staging root reaches the cli as an absolute path', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.0.3');
  const result = run(
    'publish',
    { STAGING_CA: 'staging-root.pem' },
    { cwd: root, packages: 'apps' },
  );
  assert.equal(result.status, 0, result.output);
  const [, given] = result.calls.match(/ ca=(\S+)/);
  assert.match(given, /^\/.*\/staging-root\.pem$/, 'absolute');
  assert.equal(readFileSync(given, 'utf8'), 'a certificate', 'and the file it names is the root');
});

// Copilot on #111: the cli presents a stored sign-in before the job's token.
test('publish: a stored sign-in is never presented', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.0.3');
  const stored = join(root, 'credentials');
  writeFileSync(stored, 'a stored sign-in');
  const result = run('publish', { APPSHELL_CREDENTIALS: stored });
  assert.equal(result.status, 0, result.output);
  assert.match(result.calls, /publish-credentials absent/, 'the cli is pointed at no credential');
  assert.doesNotMatch(result.calls, /publish-credentials present/);
});

test('publish: a token in the environment is refused', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.0.3');
  const result = run('publish', { APPSHELL_TOKEN: 'x' });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /APPSHELL_TOKEN is set/);
  assert.doesNotMatch(result.calls, /npx/);
});

test('publish: without the staging root nothing is published', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.0.3');
  const result = run('publish', { STAGING_CA: join(root, 'missing.pem') });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /no staging root/);
  assert.doesNotMatch(result.calls, /npx/);
});

test('publish: a refusal from the registry fails the step', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.0.3');
  const result = run('publish', { PUBLISH_EXIT: '1' });
  assert.notEqual(result.status, 0);
});

test("verify: staging holds production's digest, read under the staging root", () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.0.3');
  const result = run('verify');
  assert.equal(result.status, 0, result.output);
  assert.match(
    result.output,
    /appshell\/sample-mfe-ping@1\.0\.3: in staging's registry, as production's \(abc123\)/,
  );
  const staging = result.calls.split('\n').filter((line) => line.includes(STAGING));
  assert.equal(staging.length, 1);
  assert.match(staging[0], new RegExp(`--cacert ${ca} `));
});

test('verify: a different digest on staging fails', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.0.3');
  const result = run('verify', { STAGING_DIGEST: 'def456' });
  assert.notEqual(result.status, 0);
  assert.match(
    result.output,
    /appshell\/sample-mfe-ping@1\.0\.3 is def456 in staging's registry and abc123 in production's/,
  );
});

test('verify: a version staging does not hold fails', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.0.3');
  const result = run('verify', { STAGING_STATUS: '404' });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /staging's registry doesn't hold appshell\/sample-mfe-ping@1\.0\.3/);
});

test("verify-candidate: staging holds it, under the staging root, and production doesn't", () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.1.0-rc.1');
  const result = run('verify-candidate', { PRODUCTION_STATUS: '404', STAGING_DIGEST: 'def456' });
  assert.equal(result.status, 0, result.output);
  assert.match(
    result.output,
    /appshell\/sample-mfe-ping@1\.1\.0-rc\.1: in staging's registry \(def456\), and not in production's/,
  );
  const staging = result.calls.split('\n').filter((line) => line.includes(STAGING));
  assert.equal(staging.length, 1);
  assert.match(staging[0], new RegExp(`--cacert ${ca} `));
});

test('verify-candidate: a candidate that reached production fails', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.1.0-rc.1');
  const result = run('verify-candidate');
  assert.notEqual(result.status, 0);
  assert.match(
    result.output,
    /production's registry holds appshell\/sample-mfe-ping@1\.1\.0-rc\.1 \(abc123\), and a candidate must never reach it/,
  );
});

test('verify-candidate: a candidate staging does not hold fails', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.1.0-rc.1');
  const result = run('verify-candidate', { PRODUCTION_STATUS: '404', STAGING_STATUS: '404' });
  assert.notEqual(result.status, 0);
  assert.match(
    result.output,
    /staging's registry doesn't hold appshell\/sample-mfe-ping@1\.1\.0-rc\.1/,
  );
});

// A 200 whose record has no digest is not "production hasn't it": taken as that, a candidate
// production does hold would pass `unreleased` (Copilot on appshellhq/appshell-mfe#118).
test('a record with no digest is an answer about nothing, whichever command asks', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.1.0-rc.1');
  for (const command of ['unreleased', 'preflight', 'verify-candidate', 'verify']) {
    const result = run(command, { PRODUCTION_DIGEST: '' });
    assert.notEqual(result.status, 0, command);
    assert.match(
      result.output,
      /::error::https:\/\/registry\.appshell\.org answered 200 for appshell\/sample-mfe-ping@1\.1\.0-rc\.1 with no digest/,
      command,
    );
  }
  const staging = run('verify', { STAGING_DIGEST: '' });
  assert.notEqual(staging.status, 0);
  assert.match(
    staging.output,
    /registry\.staging\.appshell\.org answered 200 for appshell\/sample-mfe-ping@1\.1\.0-rc\.1 with no digest/,
  );
});

test('an unknown command is refused', () => {
  example('sample-mfe-ping', '@appshell/sample-mfe-ping', '1.0.3');
  assert.notEqual(run('upload').status, 0);
});

// ── The workflow files ────────────────────────────────────────────────────────────────────────
// Read as text: what matters here is what a reviewer would look for, and nothing parses YAML
// without a dependency.
const workflow = (name) => readFileSync(join(WORKFLOWS, name), 'utf8');
// A workflow without its comments, so a comment can't satisfy or fail a check.
const code = (text) =>
  text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');

test('publish-staging.yml has no trigger of its own', () => {
  const text = code(workflow('publish-staging.yml'));
  assert.match(
    text,
    /^on:\n {2}workflow_call:\n {4}inputs:\n {6}version:\n/m,
    'on: workflow_call, and nothing else',
  );
  assert.equal(
    [...text.matchAll(/^ {2}[a-z_]+:$/gm)].filter(([key]) =>
      /^ {2}(push|pull_request|pull_request_target|workflow_dispatch|schedule|workflow_run):$/.test(
        key,
      ),
    ).length,
    0,
  );
  assert.doesNotMatch(text, /pull_request|workflow_dispatch|^\s+push:|schedule:/m);
});

test('publish-staging.yml publishes in the staging environment, granted nothing by default', () => {
  const text = code(workflow('publish-staging.yml'));
  assert.match(text, /\n {4}environment: staging\n/);
  assert.equal(
    [...text.matchAll(/environment:/g)].length,
    1,
    'one job enters an environment, and it is staging',
  );
  assert.match(text, /^permissions: \{\}$/m, 'nothing is granted by default');
  assert.doesNotMatch(text, /continue-on-error/, 'a failure is a red run');
  assert.match(text, /\n {4}timeout-minutes: 10\n/);
});

test('publish-staging.yml joins the tailnet with a pinned action and client, and leaves DNS alone', () => {
  const text = code(workflow('publish-staging.yml'));
  const uses = [...text.matchAll(/uses: (\S+)/g)].map(([, action]) => action);
  assert.ok(uses.some((action) => action.startsWith('tailscale/github-action@')));
  for (const action of uses) {
    assert.match(action, /@[0-9a-f]{40}$/, `${action} is pinned by commit`);
  }
  assert.match(text, /\n {10}tags: tag:staging-publish\n/);
  assert.match(text, /\n {10}version: \d+\.\d+\.\d+\n/, 'the client is at an exact version');
  assert.match(text, /\n {10}sha256sum: [0-9a-f]{64}\n/, 'with its checksum');
  assert.match(text, /\n {10}args: --accept-dns=false\n/);
  assert.match(text, /\n {10}use-cache: 'false'\n/);
  assert.match(text, /\n {10}audience: api\.tailscale\.com\/\$\{\{ env\.TAILNET_CLIENT_ID \}\}\n/);
  assert.doesNotMatch(text, /authkey|oauth-secret/, 'no stored tailnet credential');
});

test('publish-staging.yml pins the staging root it commits', () => {
  const text = code(workflow('publish-staging.yml'));
  const [, path] = text.match(/\n {2}STAGING_CA: (\S+)\n/);
  const [, pinned] = text.match(/\n {2}STAGING_CA_SHA256: (\S+)\n/);
  const pem = readFileSync(resolve(WORKFLOWS, '../..', path), 'utf8');
  assert.equal((pem.match(/BEGIN CERTIFICATE/g) || []).length, 1, 'one certificate');
  assert.doesNotMatch(pem, /PRIVATE KEY/, 'and no key');
  const der = Buffer.from(pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''), 'base64');
  const fingerprint = createHash('sha256')
    .update(der)
    .digest('hex')
    .toUpperCase()
    .match(/../g)
    .join(':');
  assert.equal(fingerprint, pinned);
});

test('pipeline.yml publishes to staging only after production, on main, through publish-staging.yml', () => {
  const text = code(workflow('pipeline.yml'));
  const [, job] = text.match(/\n {2}publish_examples_staging:\n([\s\S]*?)\n {2}examples_e2e:\n/);
  assert.match(job, /\n {4}needs: \[publish_npm_packages, publish_examples\]\n/);
  assert.match(
    job,
    /if: \$\{\{ !cancelled\(\) && needs\.publish_examples\.result == 'success' && github\.ref == 'refs\/heads\/main' \}\}/,
  );
  assert.match(job, /\n {4}uses: \.\/\.github\/workflows\/publish-staging\.yml\n/);
  assert.match(job, /\n {6}version: \$\{\{ needs\.publish_npm_packages\.outputs\.version \}\}\n/);
  assert.match(job, /\n {6}kind: final\n/, 'as finals');
  assert.doesNotMatch(job, /continue-on-error/);
  assert.equal(
    [...text.matchAll(/environment: staging/g)].length,
    0,
    'pipeline.yml itself never enters the staging environment',
  );
});

test("pipeline.yml publishes to production's registry from main only, and final releases only", () => {
  const text = code(workflow('pipeline.yml'));
  const [, job] = text.match(
    /\n {2}publish_examples:\n([\s\S]*?)\n {2}publish_examples_staging:\n/,
  );
  assert.match(
    job,
    /\n {4}if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}\n/,
    'main, and no other branch',
  );
  assert.doesNotMatch(
    text,
    /feat\/registry-composition/,
    'the branch that published prereleases is gone',
  );
  const guard = job.indexOf('scripts/publish-staging.sh finals apps');
  const upload = job.indexOf('scripts/upload-examples.sh apps');
  assert.ok(guard > 0 && upload > 0 && guard < upload, 'the guard comes before the upload');
});
