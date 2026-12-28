/*
 * scripts/backfill-staging-bucket.cjs copies versions production's bucket holds into staging's,
 * and .github/workflows/backfill-staging-bucket.yml is the workflow that runs it
 * (navaris/argocd-deployment-repo#338). Against two buckets held in memory, which answer the
 * requests Spaces answers (a paged listing, GET and HEAD) and take uploads as `aws s3 cp`
 * makes them: it copies exactly production's bytes and Content-Types with remoteEntry.js last,
 * skips what already verifies, completes what is partial, never overwrites, and stops on
 * anything it couldn't check. And of what it is given: a pasted list is read as versions and
 * nothing else, however it is written.
 *
 *   npx jest scripts/__tests__
 */
const assert = require('assert/strict');
const { spawnSync } = require('child_process');
const { createHash } = require('crypto');
const { mkdtempSync, readdirSync, readFileSync, statSync } = require('fs');
const { tmpdir } = require('os');
const { join, resolve, dirname, relative, sep } = require('path');

const {
  main,
  parsePins,
  parseCommit,
  ownPackages,
  PRODUCTION,
  STAGING,
  ENDPOINT,
} = require('../backfill-staging-bucket.cjs');

const HERE = __dirname;
const SCRIPT = resolve(HERE, '../backfill-staging-bucket.cjs');
const WORKFLOW = readFileSync(
  resolve(HERE, '../../.github/workflows/backfill-staging-bucket.yml'),
  'utf8',
);
const COMMIT = '0dcd88db3f1c2a4b5e6d7f8091a2b3c4d5e6f708';

// ── Two buckets, in memory ────────────────────────────────────────────────────────────────────

const md5 = (bytes) => createHash('md5').update(bytes).digest('hex');
const object = (text, type, extra = {}) => ({ bytes: Buffer.from(text), type, ...extra });

// One version as production holds it: more objects than a page of the listing, in directories,
// of several Content-Types.
const version = (prefix, salt = '') => ({
  [`${prefix}144.a26f.js`]: object(`chunk ${salt}`, 'text/javascript'),
  [`${prefix}144.a26f.js.LICENSE.txt`]: object('licence', 'text/plain'),
  [`${prefix}appshell.manifest.json`]: object(`{"m":"${salt}"}`, 'application/json'),
  [`${prefix}icons/a-arrow-down.svg`]: object('<svg/>', 'image/svg+xml'),
  [`${prefix}icons/a-arrow-up.svg`]: object('<svg>up</svg>', 'image/svg+xml'),
  [`${prefix}remoteEntry.js`]: object(`entry ${salt}`, 'text/javascript'),
  [`${prefix}types/index.d.ts`]: object('export {};', 'application/octet-stream'),
});

const WORKSPACE = 'appshell/workspace/0.6.6/';
const CATALOG = 'appshell/catalog/0.3.1/';
// Stand-ins for this repository's own packages: what is copied doesn't depend on which they are.
const OWN = ['appshell/catalog', 'appshell/workspace'];
const PINS = `appshell/console\tappshell/catalog@0.3.1\nappshell/console\tappshell/workspace@0.6.6\n`;

const world = ({ production = {}, staging = {}, page = 3 } = {}) => {
  const buckets = {
    [new URL(PRODUCTION.origin).host]: {
      name: PRODUCTION.bucket,
      objects: new Map(Object.entries(production)),
    },
    [new URL(STAGING.origin).host]: {
      name: STAGING.bucket,
      objects: new Map(Object.entries(staging)),
    },
  };
  const requests = [];
  const uploads = [];
  const lines = [];
  const summaries = [];
  const hooks = {};

  const fetch = async (address, { method = 'GET' } = {}) => {
    const url = new URL(address);
    const bucket = buckets[url.host];
    requests.push(`${method} ${address}`);
    if (!bucket) throw new Error(`a request left for ${url.host}`);
    if (hooks.fetch) {
      const answer = hooks.fetch(method, url, bucket);
      if (answer) return answer;
    }

    if (url.pathname === '/') {
      assert.equal(url.searchParams.get('list-type'), '2');
      const prefix = url.searchParams.get('prefix');
      const after = url.searchParams.get('continuation-token');
      const keys = [...bucket.objects.keys()]
        .filter((key) => key.startsWith(prefix))
        .sort()
        .filter((key) => !after || key > after);
      const shown = keys.slice(0, page);
      const more = keys.length > page;
      const contents = shown
        .map((key) => {
          const { bytes, etag } = bucket.objects.get(key);
          return `<Contents><Key>${key}</Key><ETag>&quot;${etag ?? md5(bytes)}&quot;</ETag><Size>${
            bytes.length
          }</Size></Contents>`;
        })
        .join('');
      return new Response(
        `<?xml version="1.0"?><ListBucketResult><Name>${bucket.name}</Name><Prefix>${prefix}</Prefix>` +
          `<IsTruncated>${more}</IsTruncated>${contents}` +
          `${
            more ? `<NextContinuationToken>${shown.at(-1)}</NextContinuationToken>` : ''
          }</ListBucketResult>`,
        { status: 200 },
      );
    }

    const found = bucket.objects.get(decodeURIComponent(url.pathname.slice(1)));
    if (!found) return new Response(null, { status: 404 });
    return new Response(method === 'HEAD' ? null : found.bytes, {
      status: 200,
      headers: { 'content-type': found.type, etag: `"${md5(found.bytes)}"`, ...found.headers },
    });
  };

  // As `aws s3 cp <directory>/ s3://<bucket>/<prefix> --recursive --content-type <type>` does:
  // every file under the directory, at the prefix plus its path, with the one Content-Type.
  const upload = ({ directory, bucket, prefix, type }) => {
    assert.equal(bucket, STAGING.bucket, "only staging's bucket is ever written to");
    const target = buckets[new URL(STAGING.origin).host].objects;
    const walk = (at) =>
      readdirSync(at).flatMap((name) =>
        statSync(join(at, name)).isDirectory() ? walk(join(at, name)) : [join(at, name)],
      );
    for (const file of walk(directory)) {
      const key = prefix + relative(directory, file).split(sep).join('/');
      assert.ok(!target.has(key), `${key} would be overwritten`);
      const stored = hooks.upload
        ? hooks.upload(key, readFileSync(file), type)
        : { bytes: readFileSync(file), type };
      if (stored) target.set(key, stored);
      uploads.push(key);
    }
  };

  const deps = {
    fetch,
    upload,
    log: (line) => lines.push(line),
    sleep: async () => {},
    scratch: () => mkdtempSync(join(tmpdir(), 'backfill-test-')),
    ownPackages: () => OWN,
    summarize: (text) => summaries.push(text),
  };
  const env = {
    PINS,
    ARGOCD_COMMIT: COMMIT,
    S3_ENDPOINT: ENDPOINT,
    AWS_ACCESS_KEY_ID: 'an id',
    AWS_SECRET_ACCESS_KEY: 'a key',
  };
  const run = async (command, overrides = {}) => {
    const status = await main(command, { ...env, ...overrides }, deps);
    return { status, output: lines.join('\n') };
  };
  return {
    run,
    hooks,
    fetch,
    requests,
    uploads,
    summaries,
    production: buckets[new URL(PRODUCTION.origin).host].objects,
    staging: buckets[new URL(STAGING.origin).host].objects,
  };
};

const both = () => ({ ...version(WORKSPACE, 'w'), ...version(CATALOG, 'c') });
const same = (a, b) =>
  assert.deepEqual(
    [...a].map(([key, { bytes, type }]) => [key, md5(bytes), type]).sort(),
    [...b].map(([key, { bytes, type }]) => [key, md5(bytes), type]).sort(),
  );

// ── The list ──────────────────────────────────────────────────────────────────────────────────

test('the pasted list is read as versions, once each, whatever separates them', () => {
  const pasted =
    'appshell/appshell-example\tappshell/sample-mfe-ping@1.0.0-alpha.137\n' +
    'appshell/console\tappshell/workspace@0.6.6\n' +
    'appshell/workspace-preview\tappshell/sample-mfe-ping@1.0.0-alpha.137\r\n' +
    'appshell/starter\tappshell/workspace@0.6.0\n';
  const expected = [
    'appshell/sample-mfe-ping@1.0.0-alpha.137',
    'appshell/workspace@0.6.0',
    'appshell/workspace@0.6.6',
  ];
  assert.deepEqual(
    parsePins(pasted).versions.map(({ id }) => id),
    expected,
  );
  assert.equal(parsePins(pasted).pasted, true);
  // The form's one-line field turns the newlines and tabs into spaces.
  assert.deepEqual(
    parsePins(pasted.replace(/\s+/g, ' ')).versions.map(({ id }) => id),
    expected,
  );
  assert.deepEqual(parsePins(pasted).versions[0], {
    id: expected[0],
    scope: 'appshell',
    name: 'sample-mfe-ping',
    version: '1.0.0-alpha.137',
  });
});

// The registry's own grammar, which navaris/argocd-deployment-repo holds staging's pins to: a
// name may hold an underscore or a dot, and a version build metadata. A narrower one here would
// refuse a list that repository rendered (Copilot on navaris/argocd-deployment-repo#464).
test('every pin the registry takes is read as one', () => {
  const { versions } = parsePins(
    'app_shell/console.next\tapp_shell/work.space_2@1.2.3-rc.1+build.7\n',
  );
  assert.deepEqual(
    { ...versions[0] },
    {
      id: 'app_shell/work.space_2@1.2.3-rc.1+build.7',
      scope: 'app_shell',
      name: 'work.space_2',
      version: '1.2.3-rc.1+build.7',
    },
  );
});

test('a version on its own is taken too, and is not a pasted list', () => {
  const { versions, pasted } = parsePins(' appshell/workspace@0.7.0 ');
  assert.deepEqual(
    versions.map(({ id }) => id),
    ['appshell/workspace@0.7.0'],
  );
  assert.equal(pasted, false);
});

for (const [why, text] of [
  ['nothing', ''],
  ['only spaces', ' \n\t '],
  ['a command substitution', 'appshell/console\tappshell/workspace@0.6.6$(id)'],
  ['backticks', 'appshell/workspace@`id`'],
  ['a second command', 'appshell/workspace@0.6.6; rm -rf /'],
  ['a quote', 'appshell/workspace@0.6.6"'],
  ['a workflow command', '::error::appshell/workspace@0.6.6'],
  ['a path that climbs', 'appshell/../workspace@0.6.6'],
  ['a path that climbs, in the version', 'appshell/workspace@../../x'],
  ['an option', '--recursive appshell/workspace@0.6.6'],
  ['a word that is neither', 'appshell/console workspace@0.6.6'],
  ['a range', 'appshell/workspace@^0.6.6'],
  ['two numbers', 'appshell/workspace@0.6'],
  ['a leading zero', 'appshell/workspace@0.06.6'],
  ['an upper-case name', 'appshell/Workspace@0.6.6'],
  ['a name that starts with a dot', 'appshell/.workspace@0.6.6'],
  ['an empty prerelease part', 'appshell/workspace@0.6.6-rc..1'],
  ['a version that ends in a plus', 'appshell/workspace@0.6.6+'],
  ['a URL', 'https://example.com/appshell/workspace@0.6.6'],
  ['only applications', 'appshell/console appshell/starter'],
  ['a list too long to be one', `${'appshell/workspace@0.6.6 '.repeat(1400)}`],
]) {
  test(`the list is refused when it holds ${why}`, () => {
    assert.throws(
      () => parsePins(text),
      (error) => !/uid=/.test(error.message),
    );
  });
}

test('a pasted list needs the commit it was read at, in full', () => {
  assert.equal(parseCommit(COMMIT, true), COMMIT);
  assert.equal(parseCommit(` ${COMMIT}\n`, true), COMMIT);
  assert.throws(() => parseCommit('', true), /needs ARGOCD_COMMIT/);
  assert.equal(parseCommit('', false), '', 'a version typed by hand has none');
  for (const commit of [
    '0dcd88db',
    'main',
    `${COMMIT}0`,
    COMMIT.toUpperCase(),
    `${COMMIT.slice(0, 39)}g`,
    '$(id)',
  ]) {
    assert.throws(() => parseCommit(commit, true), /full commit/);
  }
});

test("this repository's packages are the examples pipeline.yml publishes", () => {
  const own = ownPackages(resolve(HERE, '../..'));
  // Copied into this realm: jest runs a test in its own, where another's array is no Array.
  assert.deepEqual(
    [...own],
    ['appshell/sample-mfe-container', 'appshell/sample-mfe-ping', 'appshell/sample-mfe-pong'],
  );
  assert.ok(
    !own.some((name) => /components/.test(name)),
    'the private components package is not one',
  );
});

// ── A dry run ─────────────────────────────────────────────────────────────────────────────────

test('plan says what a copy would do, and writes nothing', async () => {
  const w = world({ production: both() });
  const { status, output } = await w.run('plan', {
    PINS: `${PINS}appshell/appshell-example\tappshell/sample-mfe-ping@1.0.0-alpha.137\nappshell/console\tappshell/workspace@0.7.0-rc.1\n`,
    // A dry run is given no key.
    S3_ENDPOINT: '',
    AWS_ACCESS_KEY_ID: '',
    AWS_SECRET_ACCESS_KEY: '',
  });
  assert.equal(status, 0, output);
  assert.match(
    output,
    new RegExp(`The list was read at navaris/argocd-deployment-repo ${COMMIT}\\.`),
  );
  assert.match(
    output,
    /appshell\/sample-mfe-ping@1\.0\.0-alpha\.137: ignored, not this repository's package/,
  );
  assert.match(output, /appshell\/workspace@0\.7\.0-rc\.1: ignored, a release candidate/);
  assert.match(
    output,
    /appshell\/catalog@0\.3\.1: appshell-prod holds 7 objects \(\d+ bytes\); appshell-staging holds none; 7 to copy/,
  );
  assert.match(output, /appshell\/workspace@0\.6\.6: appshell-prod holds 7 objects .* 7 to copy/);
  assert.match(
    output,
    /Dry run: nothing was written\. A copy would write 14 objects, for 2 of 2 versions\./,
  );

  assert.deepEqual(w.uploads, []);
  assert.equal(w.staging.size, 0);
  assert.ok(w.requests.length > 0);
  for (const request of w.requests)
    assert.match(
      request,
      /^(GET|HEAD) https:\/\/appshell-(prod|staging)\.nyc3\.digitaloceanspaces\.com\//,
    );
  assert.ok(
    !w.requests.some((request) => /sample-mfe-ping|0\.7\.0-rc\.1/.test(request)),
    'what is ignored is not asked about',
  );
  assert.match(w.summaries.join('\n'), /\| `appshell\/catalog@0\.3\.1` \| 7 \| 0 \| 7 to copy \|/);
});

test('every page of a listing is read', async () => {
  const w = world({ production: both(), page: 2 });
  const { status, output } = await w.run('plan');
  assert.equal(status, 0, output);
  assert.match(output, /appshell\/workspace@0\.6\.6: appshell-prod holds 7 objects/);
  const pages = w.requests.filter(
    (request) =>
      request.includes('appshell-prod') &&
      request.includes('prefix=appshell%2Fworkspace%2F0.6.6%2F'),
  );
  assert.equal(pages.length, 4, '7 objects, 2 a page');
  assert.equal(pages.filter((request) => request.includes('continuation-token=')).length, 3);
});

test("a version of this repository's that production lacks fails, before anything is written", async () => {
  const production = both();
  delete production[`${CATALOG}remoteEntry.js`]; // an upload that never finished
  const w = world({ production });
  for (const command of ['plan', 'copy']) {
    const { status, output } = await w.run(command);
    assert.equal(status, 1, command);
    assert.match(
      output,
      /::error::appshell-prod doesn't hold appshell\/catalog@0\.3\.1: there is no appshell\/catalog\/0\.3\.1\/remoteEntry\.js/,
    );
    assert.match(output, /Nothing was written/);
  }
  assert.deepEqual(w.uploads, [], 'not even the version production does hold');
});

test("a list with none of this repository's packages fails", async () => {
  const w = world({ production: both() });
  const { status, output } = await w.run('plan', {
    PINS: 'appshell/appshell-example\tappshell/sample-mfe-ping@1.0.0-alpha.137',
  });
  assert.equal(status, 1);
  assert.match(output, /ignored, not this repository's package/);
  assert.match(
    output,
    /::error::the list names no version of this repository's packages \(appshell\/catalog, appshell\/workspace\) to copy/,
  );
  assert.deepEqual(w.requests, []);
});

test('a refused list stops the run before any request', async () => {
  const w = world({ production: both() });
  const { status, output } = await w.run('copy', { PINS: 'appshell/workspace@0.6.6; id' });
  assert.equal(status, 1);
  assert.match(output, /::error::the list has a character/);
  assert.deepEqual(w.requests, []);
  assert.deepEqual(w.uploads, []);
});

// ── A copy ────────────────────────────────────────────────────────────────────────────────────

test("copy gives staging exactly production's objects and Content-Types, remoteEntry.js last", async () => {
  const w = world({ production: both(), page: 2 });
  const { status, output } = await w.run('copy');
  assert.equal(status, 0, output);
  same(w.staging, w.production);
  assert.equal(w.uploads.length, 14);
  for (const prefix of [CATALOG, WORKSPACE]) {
    const mine = w.uploads.filter((key) => key.startsWith(prefix));
    assert.equal(
      mine.at(-1),
      `${prefix}remoteEntry.js`,
      'remoteEntry.js is the last object of its version',
    );
  }
  assert.ok(
    w.uploads.indexOf(`${CATALOG}remoteEntry.js`) < w.uploads.indexOf(`${WORKSPACE}144.a26f.js`),
    'one version at a time',
  );
  assert.match(
    output,
    /appshell\/workspace@0\.6\.6: copied 7 objects; appshell-staging's listing and Content-Types are appshell-prod's/,
  );
  assert.match(output, /Copied 14 objects, for 2 of 2 versions\. Every version verifies\./);
  assert.ok(
    !w.requests.some((request) => !/^(GET|HEAD) /.test(request)),
    'production is only read',
  );
});

test('a second run skips what already verifies', async () => {
  const w = world({ production: both() });
  assert.equal((await w.run('copy')).status, 0);
  const copied = w.uploads.length;
  const { status, output } = await w.run('copy');
  assert.equal(status, 0, output);
  assert.equal(w.uploads.length, copied, 'nothing is uploaded twice');
  assert.match(
    output,
    /appshell\/catalog@0\.3\.1: appshell-staging holds all 7 objects as appshell-prod does \(\d+ bytes\): nothing to copy/,
  );
  assert.match(output, /Copied 0 objects, for 0 of 2 versions\. Every version verifies\./);
});

test('a copy cut short is completed, and what was there is left alone', async () => {
  const production = both();
  const half = Object.fromEntries(
    Object.entries(version(WORKSPACE, 'w')).filter(([key]) => /144|manifest/.test(key)),
  );
  const w = world({ production, staging: half });
  const plan = await w.run('plan');
  assert.match(
    plan.output,
    /appshell\/workspace@0\.6\.6: appshell-prod holds 7 objects \(\d+ bytes\); appshell-staging holds 3 of them; 4 to copy/,
  );
  const { status, output } = await w.run('copy');
  assert.equal(status, 0, output);
  same(w.staging, w.production);
  assert.deepEqual(
    w.uploads.filter((key) => key.startsWith(WORKSPACE)),
    [
      `${WORKSPACE}icons/a-arrow-down.svg`,
      `${WORKSPACE}icons/a-arrow-up.svg`,
      `${WORKSPACE}types/index.d.ts`,
      `${WORKSPACE}remoteEntry.js`,
    ],
  );
});

for (const [why, change, message] of [
  [
    'other bytes under a key',
    (staging) => {
      staging[`${WORKSPACE}144.a26f.js`] = object('rebuilt', 'text/javascript');
    },
    /appshell\/workspace\/0\.6\.6\/144\.a26f\.js is [0-9a-f]{32} \(7 bytes\) in appshell-staging and [0-9a-f]{32} \(7 bytes\) in appshell-prod/,
  ],
  [
    'a rebuilt remoteEntry.js',
    (staging) => {
      staging[`${WORKSPACE}remoteEntry.js`] = object('entry rebuilt', 'text/javascript');
    },
    /remoteEntry\.js is [0-9a-f]{32} .* in appshell-staging and [0-9a-f]{32} .* in appshell-prod/,
  ],
  [
    "a key production doesn't hold",
    (staging) => {
      staging[`${WORKSPACE}extra.js`] = object('x', 'text/javascript');
    },
    /appshell-staging holds appshell\/workspace\/0\.6\.6\/extra\.js, which appshell-prod doesn't/,
  ],
  [
    'another Content-Type',
    (staging) => {
      staging[`${WORKSPACE}icons/a-arrow-up.svg`].type = 'binary/octet-stream';
    },
    /icons\/a-arrow-up\.svg is binary\/octet-stream in appshell-staging and image\/svg\+xml in appshell-prod/,
  ],
  [
    "a header production's copy isn't served with",
    (staging) => {
      staging[`${WORKSPACE}remoteEntry.js`].headers = { 'cache-control': 'max-age=60' };
    },
    /remoteEntry\.js is served by appshell-staging with cache-control: max-age=60, which appshell-prod's isn't/,
  ],
]) {
  test(`staging holding ${why} is a mismatch: the run fails and overwrites nothing`, async () => {
    const staging = version(WORKSPACE, 'w');
    change(staging);
    const w = world({ production: both(), staging });
    const before = new Map(w.staging);
    for (const command of ['plan', 'copy']) {
      const { status, output } = await w.run(command);
      assert.equal(status, 1, `${command}: ${output}`);
      assert.match(output, message);
    }
    assert.deepEqual(w.uploads, [], 'and the version that could be copied waits too');
    assert.deepEqual([...w.staging], [...before]);
  });
}

for (const [why, change, message] of [
  [
    'an ETag that is not an MD5',
    (production) => {
      production[`${WORKSPACE}144.a26f.js`].etag = 'd41d8cd98f00b204e9800998ecf8427e-2';
    },
    /144\.a26f\.js's ETag in appshell-prod isn't an MD5 \(d41d8cd98f00b204e9800998ecf8427e-2\)/,
  ],
  [
    'an object too large for one PUT',
    (production) => {
      production[`${WORKSPACE}144.a26f.js`] = object(
        'x'.repeat(8 * 1024 * 1024),
        'text/javascript',
      );
    },
    /144\.a26f\.js is 8388608 bytes, too large/,
  ],
  [
    'a key that could leave its directory',
    (production) => {
      production[`${WORKSPACE}../../../etc/x`] = object('x', 'text/plain');
    },
    /has a name this copy won't carry/,
  ],
  [
    'a key with a character a path could misread',
    (production) => {
      production[`${WORKSPACE}a b$c.js`] = object('x', 'text/javascript');
    },
    /has a name this copy won't carry/,
  ],
]) {
  test(`production holding ${why} stops the copy`, async () => {
    const production = both();
    change(production);
    const w = world({ production });
    const { status, output } = await w.run('copy');
    assert.equal(status, 1, output);
    assert.match(output, message);
    assert.deepEqual(w.uploads, []);
  });
}

for (const [why, extra, message] of [
  [
    'a Cache-Control',
    { headers: { 'cache-control': 'public, max-age=31536000, immutable' } },
    /served by appshell-prod with cache-control: public, max-age=31536000, immutable, which this copy doesn't carry/,
  ],
  [
    'a Content-Encoding',
    { headers: { 'content-encoding': 'gzip' } },
    /with content-encoding: gzip, which this copy doesn't carry/,
  ],
  ['its own metadata', { headers: { 'x-amz-meta-build': '42' } }, /with x-amz-meta-build: 42/],
  ['a Content-Type that is not one', { type: 'text/javascript\r\nx-evil: 1' }, null],
]) {
  test(`an object production serves with ${why} is not copied without it`, async () => {
    const production = both();
    Object.assign(production[`${WORKSPACE}144.a26f.js`], extra);
    const w = world({ production });
    let result;
    try {
      result = await w.run('copy', { PINS: 'appshell/workspace@0.6.6', ARGOCD_COMMIT: '' });
    } catch (error) {
      // Node refuses to build such a response at all, which is as good.
      assert.match(String(error), /header|Invalid/i);
      return;
    }
    assert.equal(result.status, 1, result.output);
    if (message) assert.match(result.output, message);
    assert.ok(!w.staging.has(`${WORKSPACE}remoteEntry.js`), 'the version is never sealed');
  });
}

test('bytes that arrive other than the listing names are not uploaded', async () => {
  const w = world({ production: both() });
  w.hooks.fetch = (method, url) =>
    method === 'GET' && url.pathname.endsWith('/appshell/workspace/0.6.6/appshell.manifest.json')
      ? new Response('truncated', { status: 200, headers: { 'content-type': 'application/json' } })
      : null;
  const { status, output } = await w.run('copy');
  assert.equal(status, 1, output);
  assert.match(
    output,
    /appshell-prod\/appshell\/workspace\/0\.6\.6\/appshell\.manifest\.json arrived as other bytes than its listing names/,
  );
  assert.match(output, /safe to run again/);
  assert.equal(
    w.uploads.filter((key) => key.startsWith(WORKSPACE)).length,
    0,
    'nothing of that version',
  );
});

for (const [why, stored, message] of [
  [
    'other bytes',
    (key, bytes, type) =>
      key.endsWith('.svg') ? { bytes: Buffer.from('mangled'), type } : { bytes, type },
    /is [0-9a-f]{32} in appshell-staging after its upload and [0-9a-f]{32} in appshell-prod/,
  ],
  [
    'another Content-Type',
    (key, bytes, type) => ({ bytes, type: key.endsWith('.json') ? 'text/plain' : type }),
    /appshell\.manifest\.json is text\/plain in appshell-staging and application\/json in appshell-prod/,
  ],
  [
    'nothing at all',
    (key, bytes, type) => (key.endsWith('.d.ts') ? null : { bytes, type }),
    /types\/index\.d\.ts isn't in appshell-staging's listing after its upload/,
  ],
]) {
  test(`an upload that stored ${why} is caught before remoteEntry.js says the version is complete`, async () => {
    const w = world({ production: both() });
    w.hooks.upload = stored;
    const { status, output } = await w.run('copy', {
      PINS: 'appshell/workspace@0.6.6',
      ARGOCD_COMMIT: '',
    });
    assert.equal(status, 1, output);
    assert.match(output, message);
    assert.match(output, /the copy stopped short of production's\. Nothing was overwritten\./);
    assert.ok(
      !w.staging.has(`${WORKSPACE}remoteEntry.js`),
      'so the registry never serves it, and no upload skips it as done',
    );
  });
}

// `aws s3 cp` replaces what is at a key, so the listing is read again before each upload: a key
// that arrived since the run first looked, as a release's staging upload of the same version
// would put it there, stops the copy instead of being overwritten.
test('a key another run writes while this one is copying is not overwritten', async () => {
  const w = world({ production: both() });
  const theirs = object('a rebuild', 'text/javascript');
  w.hooks.fetch = (method, url) => {
    if (method === 'GET' && url.pathname.endsWith('/appshell/workspace/0.6.6/remoteEntry.js')) {
      w.staging.set(`${WORKSPACE}144.a26f.js`, theirs);
    }
    return null;
  };
  const { status, output } = await w.run('copy', {
    PINS: 'appshell/workspace@0.6.6',
    ARGOCD_COMMIT: '',
  });
  assert.equal(status, 1, output);
  assert.match(
    output,
    /144\.a26f\.js appeared in appshell-staging while this run was copying, so another run is writing appshell\/workspace@0\.6\.6\. It was not overwritten/,
  );
  assert.equal(
    w.staging.get(`${WORKSPACE}144.a26f.js`),
    theirs,
    'what the other run wrote is still there',
  );
  assert.ok(!w.uploads.includes(`${WORKSPACE}144.a26f.js`));
  assert.ok(
    !w.uploads.includes(`${WORKSPACE}remoteEntry.js`),
    'and this run never says the version is complete',
  );
});

test("a remoteEntry.js another run writes first is left as that run's", async () => {
  const w = world({ production: both() });
  const theirs = object('entry, rebuilt', 'text/javascript');
  let raced = false;
  w.hooks.upload = (key, bytes, type) => {
    if (!raced) {
      raced = true;
      w.staging.set(`${WORKSPACE}remoteEntry.js`, theirs);
    }
    return { bytes, type };
  };
  const { status, output } = await w.run('copy', {
    PINS: 'appshell/workspace@0.6.6',
    ARGOCD_COMMIT: '',
  });
  assert.equal(status, 1, output);
  assert.match(output, /remoteEntry\.js appeared in appshell-staging while this run was copying/);
  assert.equal(w.staging.get(`${WORKSPACE}remoteEntry.js`), theirs);
  assert.ok(!w.uploads.includes(`${WORKSPACE}remoteEntry.js`));
});

test('an answer that says nothing about the bucket is asked for again', async () => {
  const w = world({ production: both() });
  let refused = 0;
  w.hooks.fetch = (method, url) => {
    if (url.pathname === '/' && refused < 2) {
      refused += 1;
      return new Response('slow down', { status: refused === 1 ? 503 : 429 });
    }
    return null;
  };
  const { status, output } = await w.run('copy');
  assert.equal(status, 0, output);
  same(w.staging, w.production);
});

test('a bucket that keeps failing stops the run, with nothing half-decided', async () => {
  const w = world({ production: both() });
  w.hooks.fetch = (method, url, bucket) =>
    bucket.name === STAGING.bucket && url.pathname === '/'
      ? new Response('', { status: 500 })
      : null;
  const { status, output } = await w.run('copy');
  assert.equal(status, 1);
  assert.match(
    output,
    /::error::GET https:\/\/appshell-staging\.nyc3\.digitaloceanspaces\.com\/\?.* answered 500/,
  );
  assert.deepEqual(w.uploads, []);
});

test("a listing that answers for another bucket isn't believed", async () => {
  const w = world({ production: both() });
  w.hooks.fetch = (method, url, bucket) =>
    bucket.name === STAGING.bucket && url.pathname === '/'
      ? new Response(
          `<ListBucketResult><Name>appshell-prod</Name><Prefix>${url.searchParams.get(
            'prefix',
          )}</Prefix><IsTruncated>false</IsTruncated></ListBucketResult>`,
        )
      : null;
  const { status, output } = await w.run('copy');
  assert.equal(status, 1);
  assert.match(
    output,
    /listing appshell-staging\/appshell\/catalog\/0\.3\.1\/ answered for something else/,
  );
  assert.deepEqual(w.uploads, []);
});

// Copilot on appshellhq/appshell#116: a page with no IsTruncated was taken for the last one, so
// a version could be copied, and then verified, against a list that stopped early.
for (const [why, mangle] of [
  [
    'does not say whether another follows',
    (xml) => xml.replace(/<IsTruncated>[a-z]*<\/IsTruncated>/, ''),
  ],
  [
    'says neither true nor false',
    (xml) => xml.replace(/<IsTruncated>[a-z]*<\/IsTruncated>/, '<IsTruncated>maybe</IsTruncated>'),
  ],
  [
    'holds fewer keys than it claims',
    (xml) => xml.replace('</ListBucketResult>', '<KeyCount>99</KeyCount></ListBucketResult>'),
  ],
  ['stops before its end', (xml) => xml.replace('</ListBucketResult>', '')],
]) {
  test(`a page of a listing that ${why} is not taken for a whole one`, async () => {
    const w = world({ production: both(), page: 3 });
    const real = w.hooks.fetch;
    let pages = 0;
    w.hooks.fetch = (method, url, bucket) => {
      if (url.pathname !== '/' || bucket.name !== 'appshell-prod' || w.hooks.inside)
        return real ? real(method, url, bucket) : null;
      pages += 1;
      if (pages !== 2) return null;
      // The second page of production's listing, as the bucket would have answered, then mangled.
      w.hooks.inside = true;
      return w.fetch(url.href).then(async (response) => {
        w.hooks.inside = false;
        return new Response(mangle(await response.text()), { status: 200 });
      });
    };
    const { status, output } = await w.run('copy', {
      PINS: 'appshell/workspace@0.6.6',
      ARGOCD_COMMIT: '',
    });
    assert.equal(status, 1, output);
    assert.match(
      output,
      /listing appshell-prod\/appshell\/workspace\/0\.6\.6\/ answered with a page that isn't whole/,
    );
    assert.deepEqual(w.uploads, [], 'nothing is copied from a list that may be short');
  });
}

test('copy refuses another endpoint, and to run without a key', async () => {
  for (const [overrides, message] of [
    [
      { S3_ENDPOINT: 'https://sfo3.digitaloceanspaces.com' },
      /S3_ENDPOINT is 'https:\/\/sfo3\.digitaloceanspaces\.com', not https:\/\/nyc3\.digitaloceanspaces\.com/,
    ],
    [{ S3_ENDPOINT: '' }, /S3_ENDPOINT is ''/],
    [{ AWS_ACCESS_KEY_ID: '' }, /there is no key for appshell-staging/],
    [{ AWS_SECRET_ACCESS_KEY: '' }, /there is no key for appshell-staging/],
  ]) {
    const w = world({ production: both() });
    const { status, output } = await w.run('copy', overrides);
    assert.equal(status, 1);
    assert.match(output, message);
    assert.deepEqual(w.requests, []);
  }
});

test('only plan and copy are commands', async () => {
  const w = world({ production: both() });
  for (const command of [undefined, 'mirror', 'delete']) {
    const { status } = await w.run(command);
    assert.equal(status, 1);
  }
  assert.deepEqual(w.requests, []);
});

// ── As a program ──────────────────────────────────────────────────────────────────────────────

const cli = (command, env) =>
  spawnSync(process.execPath, [SCRIPT, command], {
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
    timeout: 20000,
  });

test('run as the workflow runs it, a refused list exits 1 with an annotation, and runs nothing', () => {
  const marker = join(mkdtempSync(join(tmpdir(), 'backfill-cli-')), 'ran');
  for (const pins of [
    `appshell/workspace@0.6.6$(touch ${marker})`,
    `appshell/workspace@0.6.6; touch ${marker}`,
    '',
  ]) {
    const result = cli('plan', { PINS: pins, ARGOCD_COMMIT: COMMIT });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /^::error::/m);
  }
  assert.throws(() => statSync(marker), 'nothing in the list was run');
  const noCommit = cli('plan', { PINS });
  assert.equal(noCommit.status, 1);
  assert.match(noCommit.stdout, /::error::a pasted list needs ARGOCD_COMMIT/);
});

// ── The workflow ──────────────────────────────────────────────────────────────────────────────

const code = WORKFLOW.split('\n')
  .filter((line) => !/^\s*#/.test(line))
  .join('\n');

test('the workflow is run by hand, a dry run unless told otherwise', () => {
  const [, triggers] = code.match(/^on:\n((?: .*\n|\n)+)/m);
  assert.deepEqual(triggers.match(/^ {2}\S+/gm), ['  workflow_dispatch:']);
  assert.match(code, /\n {6}dry-run:\n(?: {8}.*\n)*? {8}type: boolean\n {8}default: true\n/);
  assert.match(code, /\n {6}pins:\n(?: {8}.*\n)*? {8}required: true\n/);
  assert.match(code, /^permissions: \{\}$/m);
  assert.match(
    code,
    /\nconcurrency:\n {2}group: backfill-staging-bucket\n {2}cancel-in-progress: false\n/,
  );
});

test('the workflow runs in the staging environment, from main only', () => {
  const [, guard, job] = code.match(/\n {2}main-only:\n([\s\S]*)\n {2}backfill:\n([\s\S]*)$/);
  assert.match(guard, /"\$GITHUB_REF" != "refs\/heads\/main"[\s\S]*exit 1/);
  assert.doesNotMatch(guard, /environment:|secrets\.|vars\./, 'the guard holds nothing');
  assert.match(job, /\n {4}needs: main-only\n {4}if: github\.ref == 'refs\/heads\/main'\n/);
  assert.match(job, /\n {4}environment: staging\n/);
  assert.match(job, /\n {4}permissions:\n {6}contents: read\n(?! {6})/);
  assert.match(job, /\n {4}timeout-minutes: \d+\n/);
  assert.doesNotMatch(
    code,
    /environment: production|appshell-prod|id-token|secrets: inherit/,
    "nothing of production's",
  );
});

test("the workflow gives staging's key to the copy step alone, and a dry run skips it", () => {
  const steps = code.split(/\n {6}- /).slice(1);
  const copy = steps.filter((step) => /secrets\./.test(step));
  assert.equal(copy.length, 1, 'one step reads a secret');
  assert.match(copy[0], /^name: Copy what staging lacks.*\n {8}if: \$\{\{ !inputs\.dry-run \}\}\n/);
  assert.match(copy[0], /node scripts\/backfill-staging-bucket\.cjs copy\n/);
  assert.match(
    copy[0],
    /"\$CONFIGURED_BUCKET" != "appshell-staging"[\s\S]*exit 1[\s\S]*backfill-staging-bucket\.cjs copy/,
    'the bucket is checked first',
  );
  const plan = steps.find((step) => /backfill-staging-bucket\.cjs plan/.test(step));
  assert.doesNotMatch(plan, /secrets\.|vars\.|if:/, 'the plan always runs, and holds nothing');
  assert.ok(steps.indexOf(plan) < steps.indexOf(copy[0]));
});

test('the workflow hands the list to the script through its environment, never into a command', () => {
  assert.match(
    code,
    /\n {6}PINS: \$\{\{ inputs\.pins \}\}\n {6}ARGOCD_COMMIT: \$\{\{ inputs\.argocd-commit \}\}\n/,
  );
  const runs = [...code.matchAll(/\n {8}run: (?:\|\n((?: {10}.*\n| *\n)+)|(.*)\n)/g)].map(
    ([, block, line]) => block ?? line,
  );
  assert.equal(runs.length, 3);
  for (const run of runs) assert.doesNotMatch(run, /\$\{\{|\$PINS|\$ARGOCD_COMMIT/);
  const uses = [...code.matchAll(/uses: (\S+)/g)].map(([, action]) => action);
  for (const action of uses)
    assert.match(action, /@[0-9a-f]{40}$/, `${action} is pinned by commit`);
  assert.match(code, /persist-credentials: false/);
});
