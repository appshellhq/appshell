/*
 * .github/workflows/pipeline.yml grants nothing by default beyond reading the repository, and
 * a job that needs more says so itself. Granted at the top, `id-token: write` let every job
 * mint an OIDC token for any audience, a same-repository pull request's included, and
 * `contents: write` gave jobs that only build and test a token that could push
 * (navaris/argocd-deployment-repo#338). Read as text: nothing here parses YAML.
 */
const assert = require('assert/strict');
const { readFileSync } = require('fs');
const { resolve } = require('path');

const text = readFileSync(resolve(__dirname, '../../.github/workflows/pipeline.yml'), 'utf8')
  .split('\n')
  .filter((line) => !/^\s*#/.test(line))
  .join('\n');

// Each job's name and body: a job starts at a key indented by two spaces under `jobs:`.
const jobs = () => {
  const body = text.split('\njobs:\n')[1];
  const starts = [...body.matchAll(/^ {2}([A-Za-z0-9_-]+):\n/gm)];

  return starts.map((match, index) => ({
    name: match[1],
    body: body.slice(match.index, index + 1 < starts.length ? starts[index + 1].index : undefined),
  }));
};

test('the workflow grants only contents: read by default', () => {
  const [, block] = text.match(/\npermissions:\n((?: {2}\S.*\n)+)/);

  assert.equal(block, '  contents: read\n');
});

test('a job that pushes, publishes, signs in or mints a token declares its own permissions', () => {
  const needsMore = /git push|npm publish|id-token|secrets\.|docker\/login-action|environment:/;
  const found = jobs();

  assert.ok(found.length >= 8, 'every job was read');
  for (const { name, body } of found) {
    const own = /\n {4}permissions:\n/.test(body);

    assert.ok(
      own || !needsMore.test(body),
      `${name} needs more than the default and grants itself nothing`,
    );
  }
});

test('the jobs that inherit the default are the ones that only read', () => {
  const inheriting = jobs()
    .filter(({ body }) => !/\n {4}permissions:\n/.test(body))
    .map(({ name }) => name);

  assert.deepEqual(inheriting, ['build', 'example_images_matrix']);
});
