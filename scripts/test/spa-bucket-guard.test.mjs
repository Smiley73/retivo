// infrastructure/src/spa-hosting.ts and s3.ts are read as text: the SPA and snapshots buckets declare `protect: true` and
// `forceDestroy: false`, and the snapshots bucket its versioning, with nothing that could scope them to one stack.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SPA_HOSTING = readFileSync(resolve(__dirname, '../../infrastructure/src/spa-hosting.ts'), 'utf8');
const S3 = readFileSync(resolve(__dirname, '../../infrastructure/src/s3.ts'), 'utf8');

/** Strip comments: a declaration's own prose says "every stack" and quotes `protect: true`. */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

/** A resource's own `new ...(...)` call, from its name token through the closing `);`, comments stripped. */
function declaration(source, marker) {
  const code = stripComments(source);
  const at = code.indexOf(marker);
  assert.notEqual(at, -1, `the resource named ${marker} must exist`);
  const end = code.indexOf(');', at);
  assert.notEqual(end, -1, `the declaration of ${marker} must close with a \`);\``);
  return code.slice(at, end);
}

const spaBucketDeclaration = () => declaration(SPA_HOSTING, '`${namePrefix}-spa`');

/** The `new` call holding `marker` is a statement of its own in the function body: no `if`, ternary or `&&` around it. */
function assertAlwaysRuns(source, marker) {
  const code = stripComments(source);
  const before = code.slice(code.indexOf('export function'), code.lastIndexOf('new ', code.indexOf(marker))).trimEnd();
  assert.equal(before.split('{').length - before.split('}').length, 1, `${marker} must not sit inside a block`);
  assert.match(before, /[;{}]$/, `${marker} must not be the body or operand of a condition`);
}

// A conditional token on any of these would scope the guard to one stack (e.g. `protect: stack === "prod"`).
const CONDITIONAL_TOKENS = [/\bstack\b/, /\bisProd\b/, /\?\s*[^:]+:/, /&&/, /\bnamePrefix\s*===/];

function assertUnconditional(slice, label) {
  for (const re of CONDITIONAL_TOKENS) {
    assert.doesNotMatch(
      slice,
      re,
      `${label} must be declared unconditionally — no stack/isProd/ternary/namePrefix-comparison token near it (found ${re})`,
    );
  }
}

test('the SPA bucket declares protect: true', () => {
  const decl = spaBucketDeclaration();
  assert.match(decl, /protect:\s*true/, '`protect: true` must be present in the SPA bucket declaration');
});

test('the SPA bucket declares forceDestroy: false', () => {
  const decl = spaBucketDeclaration();
  assert.match(decl, /forceDestroy:\s*false/, '`forceDestroy: false` must be present in the SPA bucket declaration');
});

test('protect: true is unconditional — no stack/isProd/ternary/namePrefix gate anywhere in the declaration', () => {
  // The whole declaration, not just around `protect:`: a gate elsewhere in the same options object would still defeat it.
  assertUnconditional(spaBucketDeclaration(), 'protect: true');
});

test('forceDestroy: false is unconditional — no stack/isProd/ternary/namePrefix gate anywhere in the declaration', () => {
  assertUnconditional(spaBucketDeclaration(), 'forceDestroy: false');
});

test('the aliases entry survives in the same resource-options object', () => {
  const decl = spaBucketDeclaration();
  assert.match(
    decl,
    /aliases:\s*\[\s*\{\s*type:\s*"aws:s3\/bucketV2:BucketV2"\s*\}\s*\]/,
    'the v6→v7 BucketV2 alias must still be present — dropping it would destroy and recreate the live bucket',
  );
});

// The closing backtick matters: `-snapshots` is a prefix of the other resource names in s3.ts.
test('the snapshots bucket is protected, not force-destroyable and keeps its alias, on every stack', () => {
  const decl = declaration(S3, '`${namePrefix}-snapshots`');
  assert.match(decl, /protect:\s*true/);
  assert.match(decl, /forceDestroy:\s*false/);
  assert.match(decl, /aliases:\s*\[\s*\{\s*type:\s*"aws:s3\/bucketV2:BucketV2"\s*\}\s*\]/);
  assertUnconditional(decl, 'the snapshots bucket');
});

test('snapshots bucket versioning is Enabled and cannot be skipped', () => {
  const marker = '`${namePrefix}-snapshots-versioning`';
  const decl = declaration(S3, marker);
  assert.match(decl, /\bbucket:\s*bucket\.id\b/);
  assert.match(decl, /versioningConfiguration:\s*\{\s*status:\s*"Enabled"\s*\}/);
  assertAlwaysRuns(S3, marker);
});

test('the noncurrent-version rule is a literal part of the snapshots lifecycle configuration', () => {
  const marker = '`${namePrefix}-snapshots-lifecycle`';
  const decl = declaration(S3, marker);
  assert.match(decl, /\bbucket:\s*bucket\.id\b/);
  assert.match(
    decl,
    /id:\s*"expire-noncurrent-snapshot-versions",\s*status:\s*"Enabled",\s*filter:\s*\{\},\s*noncurrentVersionExpiration:\s*\{\s*noncurrentDays:\s*NONCURRENT_VERSION_EXPIRATION_DAYS,?\s*\},\s*expiration:\s*\{\s*expiredObjectDeleteMarker:\s*true\s*\}/,
  );
  assert.match(S3, /const NONCURRENT_VERSION_EXPIRATION_DAYS = 90;/);
  assertUnconditional(decl, 'the snapshots lifecycle configuration');
  assertAlwaysRuns(S3, marker);
});

test('no backups-derived switch reaches the snapshots bucket module', () => {
  assert.doesNotMatch(stripComments(S3), /enableVersioning|enableBackups/);
});
