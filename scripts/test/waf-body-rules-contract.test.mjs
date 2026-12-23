// The web ACL's two body-size rules, read from cloudfront.ts, and the guard that the API's largest non-push request
// still fits the inspection size. Nothing local runs these rules: a wrong one first shows on a stack with the firewall.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function read(path) {
  return readFileSync(resolve(REPO_ROOT, path), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

const EDGE = read('infrastructure/src/cloudfront.ts');

function slice(from, to) {
  const start = EDGE.indexOf(from);
  assert.notEqual(start, -1, `cloudfront.ts must contain ${from}`);
  const end = EDGE.indexOf(to, start);
  assert.notEqual(end, -1, `${from} must be followed by ${to}`);
  return EDGE.slice(start, end);
}

const oversizedBody = () => slice('const oversizedBody = {', '\n};');
const syncPushPath = () => slice('const syncPushPath = {', '\n};');
const blockRule = () => slice('name: "OversizedBody"', 'visibilityConfig');
const rateRule = () => slice('name: "OversizedPushRateLimit"', 'visibilityConfig');
const webAcl = () => slice('const webAcl = enableWaf', ': undefined;');

test('the block rule matches an unreadable remainder and exempts only the exact push path', () => {
  assert.match(oversizedBody(), /body:\s*\{\s*oversizeHandling:\s*"MATCH"\s*\}/);
  assert.match(oversizedBody(), /comparisonOperator:\s*"GT"/);
  assert.match(syncPushPath(), /fieldToMatch:\s*\{\s*uriPath:\s*\{\}\s*\}/);
  assert.match(syncPushPath(), /positionalConstraint:\s*"EXACTLY"/);
  assert.match(syncPushPath(), /textTransformations:\s*\[\{\s*priority:\s*0,\s*type:\s*"NONE"\s*\}\]/);
  assert.match(
    blockRule(),
    /statement:\s*\{\s*andStatement:\s*\{\s*statements:\s*\[oversizedBody,\s*\{\s*notStatement:\s*\{\s*statement:\s*syncPushPath\s*\}\s*\}\],?\s*\},?\s*\},/,
  );
  assert.match(blockRule(), /action:\s*\{\s*block:\s*\{\s*customResponse:\s*\{\s*responseCode:\s*413\s*\}/);
});

test('the rate rule counts per address only oversized requests to the push path, and blocks them', () => {
  assert.match(rateRule(), /rateBasedStatement:/);
  assert.match(rateRule(), /aggregateKeyType:\s*"IP"/);
  assert.match(
    rateRule(),
    /scopeDownStatement:\s*\{\s*andStatement:\s*\{\s*statements:\s*\[oversizedBody,\s*syncPushPath\]\s*\},?\s*\}/,
  );
  assert.match(rateRule(), /limit:\s*OVERSIZED_PUSH_LIMIT,/);
  assert.match(rateRule(), /evaluationWindowSec:\s*OVERSIZED_PUSH_WINDOW_SEC,/);
  assert.match(rateRule(), /action:\s*\{\s*block:\s*\{\s*customResponse:\s*\{\s*responseCode:\s*429\s*\}/);
});

test("the rate limit leaves three times a household's daily quota in full pushes", () => {
  const constant = (source, name) =>
    Number(source.match(new RegExp(`const ${name} = ([\\d_]+);`))?.[1].replaceAll('_', ''));
  const perPush = constant(read('packages/contracts/src/sync-envelopes.ts'), 'MAX_PUSH_MUTATIONS');
  const daily = constant(read('apps/api/src/sync/push.service.ts'), 'MAX_DAILY_MUTATIONS');
  assert.ok(constant(EDGE, 'OVERSIZED_PUSH_LIMIT') * perPush >= 3 * daily);
});

test("the rules share the web client's push path and the inspection size the ACL sets", () => {
  const client = read('apps/web/src/sync/sync-client.ts');
  const posted = client.match(/request<PushResponseBody>\('POST', '([^']+)'/)?.[1];
  assert.equal(EDGE.match(/const SYNC_PUSH_PATH = "([^"]+)";/)?.[1], posted);
  assert.match(syncPushPath(), /searchString:\s*SYNC_PUSH_PATH,/);

  assert.match(EDGE, /const BODY_INSPECTION_KB = (32|48|64);/);
  assert.match(EDGE, /const BODY_INSPECTION_BYTES = BODY_INSPECTION_KB \* 1024;/);
  assert.match(oversizedBody(), /size:\s*BODY_INSPECTION_BYTES,/);
  assert.match(webAcl(), /cloudfront:\s*\{\s*defaultSizeInspectionLimit:\s*`KB_\$\{BODY_INSPECTION_KB\}`/);
});

test('the enableWaf ACL holds five rules at distinct priorities and still only counts SizeRestrictions_BODY', () => {
  assert.match(webAcl(), /\.\.\.bodySizeRules,/);
  const rules = webAcl() + slice('const bodySizeRules', '\n];');
  const priorities = [...rules.matchAll(/^\s*priority:\s*(\d+),/gm)].map(([, priority]) => priority);
  assert.equal(priorities.length, 5);
  assert.equal(new Set(priorities).size, 5);
  assert.match(webAcl(), /name:\s*"SizeRestrictions_BODY",\s*actionToUse:\s*\{\s*count:/);
});

// Fields with no cap of their own, bounded only by the API's body limit, so left out of the measure.
const UNCAPPED = new Set(['transports', 'clientExtensionResults']);
// Allowance for a value that carries no length cap: a number of 16 digits, a boolean, an enum or a date.
const SCALAR_BYTES = 16;

/**
 * Bytes of the largest compact JSON body any request DTO in `sources` accepts, at one byte per character. The ids, keys
 * and salts that fill the largest bodies are ASCII; `@MaxLength` does not require it, so other text can come out larger.
 */
function largestBody(sources) {
  const classes = new Map(
    [...sources.matchAll(/^(?:export )?class (\w+)[^\n]*\{\n([\s\S]*?)^\}/gm)].map(([, name, body]) => [name, body]),
  );
  const number = (token) =>
    Number(/^\d+$/.test(token) ? token : sources.match(new RegExp(`const ${token} = (\\d+);`))?.[1]);

  function size(name) {
    // Alternates a property's decorators with its name.
    const parts = classes.get(name).split(/^ {2}(\w+)[!?]: .*;$/m);
    let bytes = 2;
    for (let i = 1; i < parts.length; i += 2) {
      const [decorators, property] = [parts[i - 1], parts[i]];
      if (UNCAPPED.has(property)) continue;
      const nested = decorators.match(/@Type\(\(\) => (\w+)\)/)?.[1];
      const cap = decorators.match(/@MaxLength\((\w+)/)?.[1];
      const items = decorators.match(/@ArrayMaxSize\((\w+)\)/)?.[1];
      let value = SCALAR_BYTES;
      if (nested) value = size(nested);
      else if (cap) value = number(cap) + 2;
      else if (/@Is(String|Base64)\(/.test(decorators) && !/@Equals\(/.test(decorators)) value = Infinity;
      if (/@IsArray\(/.test(decorators)) value = items ? number(items) * (value + 1) + 1 : Infinity;
      bytes += property.length + 4 + value;
    }
    return bytes;
  }

  return Math.max(...[...classes.keys()].map(size));
}

test("the largest non-push request the API's field caps allow fits the inspection size", () => {
  const sources = readdirSync(resolve(REPO_ROOT, 'apps/api/src'), { recursive: true })
    .filter((file) => file.endsWith('.dto.ts') && !file.endsWith('push.dto.ts'))
    .map((file) => read(`apps/api/src/${file}`))
    .concat(read('packages/contracts/src/key-envelope-types.ts'))
    .join('\n');
  const inspected = Number(EDGE.match(/const BODY_INSPECTION_KB = (\d+);/)?.[1]) * 1024;

  const largest = largestBody(sources);
  assert.ok(largest <= inspected, `the firewall would block a ${largest}-byte request the API accepts`);

  // The measure follows the constants behind the two largest bodies.
  for (const name of ['MAX_KEY_ENVELOPE_BLOB_LEN', 'MAX_AUTH_FIELD_LENGTH']) {
    const raised = sources.replace(new RegExp(`const ${name} = \\d+;`), `const ${name} = 8192;`);
    assert.ok(largestBody(raised) > inspected, `raising ${name} must grow the measure past the inspection size`);
  }
});
