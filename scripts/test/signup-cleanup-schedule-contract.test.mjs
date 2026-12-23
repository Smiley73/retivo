// infrastructure/src/signup-cascade.ts is read as text: the daily clean-up of lapsed sign-ups has a schedule that is on for
// every stack, may be invoked by it, and gained only a Scan of the User table. The emulators enforce neither.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Block comments only where they open a line: the stream ARN holds a `/*`.
const CODE = readFileSync(resolve(__dirname, '../../infrastructure/src/signup-cascade.ts'), 'utf8')
  .replace(/^\s*\/\*[\s\S]*?\*\//gm, '')
  .replace(/\/\/[^\n]*/g, '');

/** A resource's own `new ...(...)` call, from its name token through the closing `);`. */
function declaration(marker) {
  const at = CODE.indexOf(marker);
  assert.notEqual(at, -1, `the resource named ${marker} must exist`);
  return CODE.slice(at, CODE.indexOf(');', at));
}

const RULE = '`${namePrefix}-signup-cascade-schedule`';
const TARGET = '`${namePrefix}-signup-cascade-target`';
const PERMISSION = '`${namePrefix}-signup-cascade-event-perm`';
const policy = () =>
  CODE.slice(CODE.indexOf('const cascadePolicy'), CODE.indexOf('new aws.iam.RolePolicy(`'));

test('the clean-up has a daily cron rule that nothing can switch off', () => {
  const rule = declaration(RULE);
  assert.match(rule, /scheduleExpression:\s*"cron\(\d{1,2} \d{1,2} \* \* \? \*\)"/);
  assert.doesNotMatch(rule, /\bstate\b|\bisEnabled\b|\bstack\b|\?\s*[^\s*]+\s*:|&&/);
});

test('the rule, its target and its permission are created on every stack', () => {
  for (const marker of [RULE, TARGET, PERMISSION]) {
    // A statement of its own in the function body: no `if`, ternary or `&&` around it, and no early return above it.
    const before = CODE.slice(CODE.indexOf('export function'), CODE.lastIndexOf('new ', CODE.indexOf(marker)))
      .replace(/const \w+ =\s*$/, '')
      .trimEnd();
    assert.equal(before.split('{').length - before.split('}').length, 1, `${marker} must not sit inside a block`);
    assert.match(before, /[;{}]$/, `${marker} must not be the body or operand of a condition`);
    assert.doesNotMatch(before, /\breturn\b/, `${marker} must not be skipped by an early return`);
  }
});

test('the rule targets the cascade function with the event EventBridge itself sends', () => {
  const target = declaration(TARGET);
  assert.match(target, /\brule:\s*cleanupSchedule\.name\b/);
  assert.match(target, /\barn:\s*fn\.arn\b/);
  // The handler recognises a scheduled run by that event.
  assert.doesNotMatch(target, /\binput/);
});

test('EventBridge may invoke the function, for that rule only', () => {
  const permission = declaration(PERMISSION);
  assert.match(permission, /action:\s*"lambda:InvokeFunction"/);
  assert.match(permission, /\bfunction:\s*fn\.name\b/);
  assert.match(permission, /principal:\s*"events\.amazonaws\.com"/);
  assert.match(permission, /sourceArn:\s*cleanupSchedule\.arn\b/);
});

test('dynamodb:Scan is granted once, on the User table alone', () => {
  assert.equal(CODE.split('dynamodb:Scan').length - 1, 1);
  const statement = policy()
    .split(/\bsid:/)
    .find((s) => s.includes('"dynamodb:Scan"'));
  assert.ok(statement, 'Scan must be in a statement of the cascade policy');
  assert.match(statement, /resources:\s*\[\s*tables\.user\.arn,?\s*\]/);
});

test('the cascade policy grants no action beyond its closed set', () => {
  const actions = [...policy().matchAll(/actions:\s*\[([^\]]*)\]/g)].flatMap((m) =>
    [...m[1].matchAll(/"([^"]+)"/g)].map((a) => a[1]),
  );
  assert.deepEqual(actions.sort(), [
    'dynamodb:ConditionCheckItem',
    'dynamodb:DeleteItem',
    'dynamodb:DescribeStream',
    'dynamodb:GetItem',
    'dynamodb:GetRecords',
    'dynamodb:GetShardIterator',
    'dynamodb:ListStreams',
    'dynamodb:PutItem',
    'dynamodb:Scan',
  ]);
});
