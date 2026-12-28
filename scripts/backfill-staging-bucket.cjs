#!/usr/bin/env node
/*
 * backfill-staging-bucket.cjs plan|copy — give staging's bucket the bytes production's holds.
 *
 * Staging's registry reads each version's bundles from appshell-staging, production's from
 * appshell-prod. A release puts a final in both, from one artifact. This is for a version
 * production already holds and staging lacks: the versions staging pinned before its bucket
 * existed, and a release whose staging upload never ran. It copies exactly what production's
 * public bucket serves, never a rebuild, and it only ever reads production's bucket.
 *
 *   plan   reads both buckets, anonymously, and says what a copy would do. Writes nothing and
 *          needs no key: this is the dry run.
 *   copy   the same, then copies what staging lacks and checks it.
 *
 * What it is given (.github/workflows/backfill-staging-bucket.yml), in the environment:
 *
 *   PINS           the output of navaris/argocd-deployment-repo's
 *                  `scripts/package-pins.py list . staging`, pasted as it is: one
 *                  `application<TAB>scope/name@version` a line. A version on its own,
 *                  `scope/name@version`, is taken too, for one the pins don't name. Only the
 *                  versions are used, and only this repository's own packages: the rest are
 *                  listed as ignored, since the other repository's workflow copies those.
 *   ARGOCD_COMMIT  the commit of navaris/argocd-deployment-repo the list was read at, in full.
 *                  Required with a pasted list, and recorded: nothing here can read that
 *                  repository, so its `staging artifacts present` check is what proves the
 *                  list was whole.
 *   S3_ENDPOINT, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_DEFAULT_REGION
 *                  staging's bucket key, for copy alone.
 *
 * For each version, in this order:
 *
 *   - Production's listing, every page of it, must hold the version: its remoteEntry.js, which
 *     an upload writes last. One of this repository's own that production lacks fails the run,
 *     before anything is written for any version.
 *   - Staging's listing is compared with it by key, size and ETag. An ETag here is the MD5 of
 *     the bytes, since each object was one PUT; one that isn't is refused, as nothing could
 *     check it. Staging holding a key production doesn't, or other bytes under one it does,
 *     is a mismatch: the run fails and nothing is overwritten, ever.
 *   - What staging lacks is fetched from production, checked against the ETag, and uploaded
 *     with production's Content-Type. remoteEntry.js goes last, and only once everything
 *     before it is in staging's listing as production's: so a version whose remoteEntry.js
 *     answers is complete, and a copy cut short is finished by the next run, not skipped.
 *   - Then staging's listing must equal production's, and each Content-Type production's.
 *
 * So a second run skips a version that already verifies, completes a partial one, and fails
 * on a mismatch. "Never overwritten" is of what staging held when the run looked, and it looks
 * again before each upload; a release uploading the same version at the same moment is the
 * one thing that could still cross it, so don't copy a version while its release is running.
 * Both buckets are constants: nothing in the environment can make this read
 * another bucket as production's, or write to one that isn't staging's.
 */
'use strict';

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ENDPOINT = 'https://nyc3.digitaloceanspaces.com';
const PRODUCTION = {
  bucket: 'appshell-prod',
  origin: 'https://appshell-prod.nyc3.digitaloceanspaces.com',
};
const STAGING = {
  bucket: 'appshell-staging',
  origin: 'https://appshell-staging.nyc3.digitaloceanspaces.com',
};

// The examples pipeline.yml publishes: each app under examples/appshell-react-host/apps, by its
// package.json name. The components package beside them is private and never published.
const ownPackages = (root) => {
  const apps = path.join(root, 'examples', 'appshell-react-host', 'apps');
  return fs
    .readdirSync(apps)
    .filter((directory) => fs.existsSync(path.join(apps, directory, 'package.json')))
    .map(
      (directory) =>
        JSON.parse(fs.readFileSync(path.join(apps, directory, 'package.json'), 'utf8')).name,
    )
    .map((name) => name.replace(/^@/, ''))
    .sort();
};

// ── What was asked for ────────────────────────────────────────────────────────────────────────

// A pin as the registry takes one, and as navaris/argocd-deployment-repo's package-pins.py
// reads one: scope/name, then semver.org's own pattern, build metadata included. Neither half
// can be `..` or hold a `/`, so a pin can't name a prefix outside its own.
const SCOPE = '[a-z0-9][a-z0-9_-]*';
const NAME = '[a-z0-9][a-z0-9._-]*';
const NUMBER = '(?:0|[1-9][0-9]*)';
const IDENTIFIER = '(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
const VERSION =
  `${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-${IDENTIFIER}(?:\\.${IDENTIFIER})*)?` +
  '(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?';
const APPLICATION = new RegExp(`^${SCOPE}/${NAME}$`);
const PIN = new RegExp(`^(${SCOPE})/(${NAME})@(${VERSION})$`);
// X.Y.Z-rc.N, as publish-staging.sh's `candidates` has it. Production never holds one.
const CANDIDATE = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}-rc\\.[1-9][0-9]*$`);
const COMMIT = /^[0-9a-f]{40}$/;
const MAX_INPUT = 32768;
const MAX_VERSIONS = 200;

class Refusal extends Error {}

// The pasted list, as versions. Nothing in it is ever run or used as a path before it has
// matched one of two exact shapes, and anything else stops the run before a request is made.
const parsePins = (text) => {
  if (typeof text !== 'string' || !text.trim())
    throw new Refusal('no versions were given (PINS is empty)');
  if (text.length > MAX_INPUT)
    throw new Refusal(`the list is ${text.length} characters, more than ${MAX_INPUT}`);
  if (!/^[A-Za-z0-9@/._+\s-]*$/.test(text)) {
    throw new Refusal(
      'the list has a character that no application or version is written with: paste the output of ' +
        '`scripts/package-pins.py list . staging` as it is',
    );
  }

  const versions = new Map();
  let applications = 0;
  text
    .trim()
    .split(/\s+/)
    .forEach((token, index) => {
      const pin = PIN.exec(token);
      if (pin) {
        versions.set(token, { id: token, scope: pin[1], name: pin[2], version: pin[3] });
      } else if (APPLICATION.test(token)) {
        applications += 1;
      } else {
        throw new Refusal(
          `entry ${
            index + 1
          } of the list, '${token}', is neither an application nor scope/name@version`,
        );
      }
    });

  if (!versions.size) throw new Refusal('the list names no version');
  if (versions.size > MAX_VERSIONS)
    throw new Refusal(`the list names ${versions.size} versions, more than ${MAX_VERSIONS}`);
  return {
    versions: [...versions.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
    pasted: applications > 0,
  };
};

const parseCommit = (commit, pasted) => {
  const given = (commit || '').trim();
  if (!given) {
    if (pasted) {
      throw new Refusal(
        'a pasted list needs ARGOCD_COMMIT, the navaris/argocd-deployment-repo commit it was read at',
      );
    }
    return '';
  }
  if (!COMMIT.test(given))
    throw new Refusal('ARGOCD_COMMIT is a full commit, 40 hexadecimal characters');
  return given;
};

// ── Reading a bucket, anonymously ─────────────────────────────────────────────────────────────

const RETRIES = 4;
const TIMEOUT = 30000;
const CONCURRENT = 16;

// One answer, or an error after four tries. A 5xx or a 429 says nothing about what the bucket
// holds, and neither does a request that didn't finish, so each is asked again, more slowly.
const request = async (deps, url, method = 'GET') => {
  let last;
  for (let attempt = 1; attempt <= RETRIES; attempt += 1) {
    try {
      const response = await deps.fetch(url, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT),
      });
      if (response.status !== 429 && response.status < 500) return response;
      last = new Error(`${method} ${url} answered ${response.status}`);
    } catch (error) {
      last = new Error(`${method} ${url} failed: ${error.message}`);
    }
    if (attempt < RETRIES) await deps.sleep(500 * 2 ** (attempt - 1));
  }
  throw last;
};

const pooled = async (items, work) => {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENT, items.length) }, worker));
  return results;
};

const unescapeXml = (text) =>
  text.replace(/&(amp|lt|gt|quot|apos|#x[0-9A-Fa-f]+|#[0-9]+);/g, (_, entity) => {
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[entity];
    if (named) return named;
    return String.fromCodePoint(
      entity[1] === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10),
    );
  });

const element = (xml, tag) => {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return match ? unescapeXml(match[1]) : undefined;
};

const url = (where, key) => `${where.origin}/${key.split('/').map(encodeURIComponent).join('/')}`;

// Every object under a prefix, as {key: {etag, size}}: each page of the listing, since one
// page holds a thousand keys and one version of the workspace has more than two.
const listing = async (deps, where, prefix) => {
  const objects = new Map();
  let token;
  for (let page = 1; ; page += 1) {
    if (page > 1000) throw new Error(`${where.bucket}'s listing of ${prefix} doesn't end`);
    const query = new URLSearchParams({ 'list-type': '2', prefix });
    if (token) query.set('continuation-token', token);
    const response = await request(deps, `${where.origin}/?${query}`);
    if (response.status !== 200)
      throw new Error(`listing ${where.bucket}/${prefix} answered ${response.status}`);
    const xml = await response.text();

    // The bucket and prefix asked for, so another bucket's answer can't stand in.
    if (element(xml, 'Name') !== where.bucket || element(xml, 'Prefix') !== prefix) {
      throw new Error(`listing ${where.bucket}/${prefix} answered for something else`);
    }
    let entries = 0;
    for (const [, contents] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      entries += 1;
      const key = element(contents, 'Key');
      const etag = (element(contents, 'ETag') || '').replace(/^"|"$/g, '');
      const size = Number(element(contents, 'Size'));
      if (!key || !key.startsWith(prefix) || !Number.isSafeInteger(size)) {
        throw new Error(`listing ${where.bucket}/${prefix} has an entry that can't be read`);
      }
      objects.set(key, { etag, size });
    }

    // A page is whole only if it says so: it ends as a listing ends, it holds the number of
    // keys it claims, and it says outright whether another follows. A page that says neither
    // true nor false is not taken for the last, or a version would be copied and then
    // checked against the same short list.
    const count = element(xml, 'KeyCount');
    const more = element(xml, 'IsTruncated');
    if (
      !/<\/ListBucketResult>\s*$/.test(xml) ||
      (count !== undefined && Number(count) !== entries) ||
      (more !== 'true' && more !== 'false')
    ) {
      throw new Error(`listing ${where.bucket}/${prefix} answered with a page that isn't whole`);
    }
    if (more === 'false') return objects;
    token = element(xml, 'NextContinuationToken');
    if (!token)
      throw new Error(`listing ${where.bucket}/${prefix} is cut short and names no next page`);
  }
};

// What an object is served with, beyond its bytes. Content-Type is copied. The rest production
// doesn't set today; one that appears would be dropped by this copy, so it stops it instead.
const CARRIED_BY_NOTHING = [
  'cache-control',
  'content-disposition',
  'content-encoding',
  'content-language',
  'expires',
  'x-amz-website-redirect-location',
];

const servedWith = (response) => {
  const other = [];
  response.headers.forEach((value, name) => {
    if (CARRIED_BY_NOTHING.includes(name) || name.startsWith('x-amz-meta-'))
      other.push(`${name}: ${value}`);
  });
  return { type: response.headers.get('content-type') || '', other: other.sort() };
};

const served = async (deps, where, key) => {
  const response = await request(deps, url(where, key), 'HEAD');
  if (response.status !== 200)
    throw new Error(`${where.bucket}/${key} answered ${response.status}`);
  return servedWith(response);
};

// ── One version ───────────────────────────────────────────────────────────────────────────────

const MD5 = /^[0-9a-f]{32}$/;
// `aws s3 cp` sends anything from 8 MiB in parts, and a multipart ETag isn't an MD5.
const SINGLE_PUT = 8 * 1024 * 1024;
const SEGMENT = /^[A-Za-z0-9_.~@+=,()!-]+$/;
const CONTENT_TYPE = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:; ?charset=[A-Za-z0-9_-]+)?$/;

const prefixOf = ({ scope, name, version }) => `${scope}/${name}/${version}/`;

// Where a version stands: what production holds, what staging lacks, and anything that stops
// a copy. Reads only.
const inspect = async (deps, version) => {
  const prefix = prefixOf(version);
  const entry = `${prefix}remoteEntry.js`;
  const production = await listing(deps, PRODUCTION, prefix);
  // `headers` remembers how production serves each object once it has been asked: a version
  // there never changes, and one of the workspace's is more than two thousand objects.
  const report = {
    ...version,
    prefix,
    entry,
    production,
    headers: new Map(),
    problems: [],
    missing: [],
    bytes: 0,
    held: 0,
  };

  if (!production.has(entry)) {
    report.problems.push(`${PRODUCTION.bucket} doesn't hold ${version.id}: there is no ${entry}`);
    return report;
  }
  for (const [key, { etag, size }] of production) {
    report.bytes += size;
    const relative = key.slice(prefix.length).split('/');
    if (
      !relative.every((segment) => SEGMENT.test(segment) && segment !== '.' && segment !== '..')
    ) {
      report.problems.push(`${key} has a name this copy won't carry`);
    } else if (!MD5.test(etag)) {
      report.problems.push(
        `${key}'s ETag in ${PRODUCTION.bucket} isn't an MD5 (${etag}), so a copy of it couldn't be checked`,
      );
    } else if (size >= SINGLE_PUT) {
      report.problems.push(
        `${key} is ${size} bytes, too large to upload as the one PUT whose ETag can be checked`,
      );
    }
  }

  const staging = await listing(deps, STAGING, prefix);
  report.held = staging.size;
  for (const [key, { etag, size }] of staging) {
    const original = production.get(key);
    if (!original) {
      report.problems.push(`${STAGING.bucket} holds ${key}, which ${PRODUCTION.bucket} doesn't`);
    } else if (original.etag !== etag || original.size !== size) {
      report.problems.push(
        `${key} is ${etag} (${size} bytes) in ${STAGING.bucket} and ${original.etag} (${original.size} bytes) in ${PRODUCTION.bucket}`,
      );
    }
  }
  report.missing = [...production.keys()].filter((key) => !staging.has(key));
  if (report.problems.length) return report;

  // What staging already holds is served as production's is, too.
  report.problems.push(...(await differences(deps, report, [...staging.keys()])));
  return report;
};

// Each key's Content-Type in staging against production's, and anything either is served with
// that a copy doesn't carry.
const differences = async (deps, report, keys) => {
  const found = await pooled(keys, async (key) => {
    if (!report.headers.has(key)) report.headers.set(key, await served(deps, PRODUCTION, key));
    const original = report.headers.get(key);
    const copy = await served(deps, STAGING, key);
    if (original.other.length)
      return `${key} is served by ${PRODUCTION.bucket} with ${original.other.join(
        ', ',
      )}, which this copy doesn't carry`;
    if (copy.other.length)
      return `${key} is served by ${STAGING.bucket} with ${copy.other.join(', ')}, which ${
        PRODUCTION.bucket
      }'s isn't`;
    if (original.type !== copy.type)
      return `${key} is ${copy.type || 'untyped'} in ${STAGING.bucket} and ${
        original.type || 'untyped'
      } in ${PRODUCTION.bucket}`;
    return null;
  });
  return found.filter(Boolean);
};

// Fetches what staging lacks from production, each object checked against its ETag, into one
// directory per Content-Type, laid out as the keys are. Returns the uploads to make, with
// remoteEntry.js apart.
const fetchMissing = async (deps, report, scratch) => {
  const groups = new Map();
  await pooled(report.missing, async (key) => {
    const response = await request(deps, url(PRODUCTION, key));
    if (response.status !== 200)
      throw new Error(`${PRODUCTION.bucket}/${key} answered ${response.status}`);
    const { type, other } = servedWith(response);
    report.headers.set(key, { type, other });
    if (other.length)
      throw new Refusal(
        `${key} is served by ${PRODUCTION.bucket} with ${other.join(
          ', ',
        )}, which this copy doesn't carry`,
      );
    if (!CONTENT_TYPE.test(type))
      throw new Refusal(
        `${key} is served by ${PRODUCTION.bucket} as '${type}', not a Content-Type this copy knows`,
      );
    const bytes = Buffer.from(await response.arrayBuffer());
    const { etag, size } = report.production.get(key);
    if (bytes.length !== size || createHash('md5').update(bytes).digest('hex') !== etag) {
      throw new Error(`${PRODUCTION.bucket}/${key} arrived as other bytes than its listing names`);
    }

    const group = key === report.entry ? 'entry' : type;
    if (!groups.has(group)) {
      groups.set(group, {
        type,
        directory: path.join(scratch, String(groups.size)),
        last: key === report.entry,
        keys: [],
      });
    }
    const { directory, keys } = groups.get(group);
    const file = path.join(directory, ...key.slice(report.prefix.length).split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    keys.push(key);
  });
  return [...groups.values()];
};

// Staging's listing against production's, for the keys named (all of them when none are).
const listed = async (deps, report, keys) => {
  const staging = await listing(deps, STAGING, report.prefix);
  const problems = [];
  for (const key of keys || report.production.keys()) {
    const original = report.production.get(key);
    const copy = staging.get(key);
    if (!copy) problems.push(`${key} isn't in ${STAGING.bucket}'s listing after its upload`);
    else if (copy.etag !== original.etag || copy.size !== original.size) {
      problems.push(
        `${key} is ${copy.etag} in ${STAGING.bucket} after its upload and ${original.etag} in ${PRODUCTION.bucket}`,
      );
    }
  }
  if (!keys) {
    for (const key of staging.keys()) {
      if (!report.production.has(key))
        problems.push(`${STAGING.bucket} holds ${key}, which ${PRODUCTION.bucket} doesn't`);
    }
  }
  return problems;
};

const copyVersion = async (deps, report, scratch) => {
  const uploads = await fetchMissing(deps, report, scratch);
  const rest = uploads.filter((upload) => !upload.last);
  const entry = uploads.find((upload) => upload.last);

  // Staging's listing is read again just before each write. `aws s3 cp` replaces whatever is
  // at a key, so a key another run has written since this one looked (a release's staging
  // upload of the same version) stops the copy here, where it would otherwise be overwritten.
  // It narrows that window to one upload; it can't close it, and the workflow says not to
  // copy a version while a release of it is running.
  const write = async (upload) => {
    const now = await listing(deps, STAGING, report.prefix);
    const taken = upload.keys.filter((key) => now.has(key));
    if (taken.length) {
      return taken.map(
        (key) =>
          `${key} appeared in ${STAGING.bucket} while this run was copying, so another run is ` +
          `writing ${report.id}. It was not overwritten: run this again once that run has finished`,
      );
    }
    await deps.upload({ ...upload, bucket: STAGING.bucket, prefix: report.prefix });
    return [];
  };

  for (const upload of rest) {
    const refused = await write(upload);
    if (refused.length) return refused;
  }

  // Everything but remoteEntry.js is there, as production's, before remoteEntry.js says so.
  // The listing first: a key it lacks has no Content-Type to ask about. What staging held
  // before this run was held to production's Content-Types when the version was inspected.
  const others = [...report.production.keys()].filter((key) => key !== report.entry);
  let problems = await listed(deps, report, others);
  if (!problems.length)
    problems = await differences(
      deps,
      report,
      rest.flatMap((upload) => upload.keys),
    );
  if (problems.length) return problems;

  if (entry) {
    const refused = await write(entry);
    if (refused.length) return refused;
  }
  problems = await listed(deps, report);
  return problems.length || !entry ? problems : differences(deps, report, entry.keys);
};

// ── The run ───────────────────────────────────────────────────────────────────────────────────

const main = async (command, env, deps) => {
  const { log } = deps;
  const summary = [];
  const fail = (lines) => {
    for (const line of lines) log(`::error::${line}`);
    return 1;
  };

  try {
    if (command !== 'plan' && command !== 'copy')
      throw new Refusal('usage: backfill-staging-bucket.cjs plan|copy');
    const { versions, pasted } = parsePins(env.PINS);
    const commit = parseCommit(env.ARGOCD_COMMIT, pasted);
    if (command === 'copy') {
      if (env.S3_ENDPOINT !== ENDPOINT)
        throw new Refusal(
          `S3_ENDPOINT is '${env.S3_ENDPOINT || ''}', not ${ENDPOINT}, where ${STAGING.bucket} is`,
        );
      if (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY)
        throw new Refusal(`there is no key for ${STAGING.bucket} in the environment`);
    }

    const own = new Set(deps.ownPackages());
    const mine = versions.filter(({ scope, name }) => own.has(`${scope}/${name}`));
    const others = versions.filter(({ scope, name }) => !own.has(`${scope}/${name}`));
    const candidates = mine.filter(({ version }) => CANDIDATE.test(version));
    const wanted = mine.filter(({ version }) => !CANDIDATE.test(version));

    if (commit) log(`The list was read at navaris/argocd-deployment-repo ${commit}.`);
    for (const { id } of others) log(`${id}: ignored, not this repository's package`);
    for (const { id } of candidates)
      log(
        `${id}: ignored, a release candidate: release-candidate.yml uploads it, and production never holds one`,
      );
    if (!wanted.length)
      throw new Refusal(
        `the list names no version of this repository's packages (${[...own].join(', ')}) to copy`,
      );

    // Every version is read before anything is written for any of them.
    const reports = [];
    for (const version of wanted) reports.push(await inspect(deps, version));
    const problems = reports.flatMap((report) => report.problems);
    for (const report of reports) {
      const { id, production, held, missing, bytes } = report;
      if (report.problems.length) {
        log(`${id}: ${report.problems.length} problem(s), below`);
        summary.push(`| \`${id}\` | ${production.size} | ${held} | refused |`);
      } else if (!missing.length) {
        log(
          `${id}: ${STAGING.bucket} holds all ${production.size} objects as ${PRODUCTION.bucket} does (${bytes} bytes): nothing to copy`,
        );
        summary.push(`| \`${id}\` | ${production.size} | ${held} | nothing to copy |`);
      } else {
        const state = held ? `holds ${held} of them` : 'holds none';
        log(
          `${id}: ${PRODUCTION.bucket} holds ${production.size} objects (${bytes} bytes); ${STAGING.bucket} ${state}; ${missing.length} to copy`,
        );
        summary.push(`| \`${id}\` | ${production.size} | ${held} | ${missing.length} to copy |`);
      }
    }
    if (problems.length) {
      log("Nothing was written: a version that can't be copied exactly stops them all.");
      return fail(problems);
    }

    const pending = reports.filter((report) => report.missing.length);
    const objects = pending.reduce((sum, report) => sum + report.missing.length, 0);
    if (command === 'plan') {
      log(
        `Dry run: nothing was written. A copy would write ${objects} objects, for ${pending.length} of ${reports.length} versions.`,
      );
      return 0;
    }

    for (const report of pending) {
      const scratch = deps.scratch();
      try {
        const after = await copyVersion(deps, report, scratch);
        if (after.length) {
          log(`${report.id}: the copy stopped short of production's. Nothing was overwritten.`);
          return fail(after);
        }
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
      log(
        `${report.id}: copied ${report.missing.length} objects; ${STAGING.bucket}'s listing and Content-Types are ${PRODUCTION.bucket}'s`,
      );
    }
    log(
      `Copied ${objects} objects, for ${pending.length} of ${reports.length} versions. Every version verifies.`,
    );
    return 0;
  } catch (error) {
    if (error instanceof Refusal) return fail([error.message]);
    return fail([`${error.message}. Nothing is overwritten by a run, so it is safe to run again.`]);
  } finally {
    if (summary.length) {
      deps.summarize(
        [
          `| Version | In ${PRODUCTION.bucket} | In ${STAGING.bucket} before | ${
            command === 'plan' ? 'A copy would' : 'This run'
          } |`,
          '| --- | --- | --- | --- |',
          ...summary,
        ].join('\n'),
      );
    }
  }
};

// `aws s3 cp`, as upload-examples.sh uploads: one directory, one Content-Type, public-read.
// Run without a shell, so no key or type is ever read as anything but an argument.
const upload = ({ directory, bucket, prefix, type }) => {
  const result = spawnSync(
    'aws',
    [
      's3',
      'cp',
      `${directory}/`,
      `s3://${bucket}/${prefix}`,
      '--recursive',
      '--acl',
      'public-read',
      '--content-type',
      type,
      '--endpoint-url',
      ENDPOINT,
      '--only-show-errors',
    ],
    { stdio: 'inherit' },
  );
  if (result.error) throw new Error(`aws could not be run: ${result.error.message}`);
  if (result.status !== 0)
    throw new Error(`aws s3 cp to ${bucket}/${prefix} exited ${result.status}`);
};

module.exports = { main, parsePins, parseCommit, ownPackages, PRODUCTION, STAGING, ENDPOINT };

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  main(process.argv[2], process.env, {
    fetch: (...args) => fetch(...args),
    upload,
    log: (line) => console.log(line),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    scratch: () => fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-')),
    ownPackages: () => ownPackages(root),
    summarize: (text) => {
      if (process.env.GITHUB_STEP_SUMMARY)
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
    },
  }).then(
    // Not process.exit: the last lines of output are still on their way to a pipe.
    (status) => {
      process.exitCode = status;
    },
    (error) => {
      console.log(`::error::${error.message}`);
      process.exitCode = 1;
    },
  );
}
