// infrastructure/src/dynamo.ts is read as text: every table goes through one constructor call that carries Pulumi's
// `protect: true` and DynamoDB's `deletionProtectionEnabled: true`, with no conditional that could scope either one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DYNAMO = readFileSync(resolve(__dirname, '../../infrastructure/src/dynamo.ts'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/[^\n]*/g, '');

const CONDITIONAL_TOKENS = [/\bstack\b/, /\bisProd\b/, /\?\s*[^:]+:/, /\bnamePrefix\s*===/];

function slice(from, to) {
  const at = DYNAMO.indexOf(from);
  assert.notEqual(at, -1, `dynamo.ts must contain ${from}`);
  const end = DYNAMO.indexOf(to, at);
  assert.notEqual(end, -1);
  return DYNAMO.slice(at, end);
}

test('every table is declared with both deletion guards, unconditionally', () => {
  assert.equal(DYNAMO.match(/new aws\.dynamodb\.Table\(/g)?.length, 1, 'one constructor call, inside the factory');
  const call = slice('new aws.dynamodb.Table(', ');');
  assert.match(call, /protect:\s*true\s*[,}]/);
  // Spread after the per-table args, so no table can override a shared setting.
  assert.match(call, /\.\.\.args,\s*\.\.\.commonArgs\(enablePitr\)/);

  const shared = slice('function commonArgs(', '\n}\n');
  assert.match(shared, /deletionProtectionEnabled:\s*true\s*,/);

  for (const declaration of [shared, slice('const table = (', '\n  };')]) {
    for (const token of CONDITIONAL_TOKENS) assert.doesNotMatch(declaration, token);
  }
});
