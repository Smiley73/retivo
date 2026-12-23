// Reads the infrastructure sources as text and pins that retivo:signupsOpen defaults to closed and that it and retivo:signupDailyLimit reach the api Lambda.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const INFRA = resolve(__dirname, '../../infrastructure');
const CONFIG = readFileSync(resolve(INFRA, 'src/config.ts'), 'utf8');
const LAMBDA = readFileSync(resolve(INFRA, 'src/lambda.ts'), 'utf8');
const INDEX = readFileSync(resolve(INFRA, 'index.ts'), 'utf8');

test('an unset retivo:signupsOpen is closed', () => {
  assert.match(CONFIG, /const signupsOpen = cfg\.getBoolean\("signupsOpen"\) \?\? false;/);
});

test('the setting reaches the api Lambda as an explicit SIGNUPS_OPEN', () => {
  assert.match(INDEX, /signupsOpen: cfg\.signupsOpen,/);
  const apiEnv = LAMBDA.slice(LAMBDA.indexOf('const apiEnv'), LAMBDA.indexOf('const api = new aws.lambda.Function'));
  assert.match(apiEnv, /SIGNUPS_OPEN: signupsOpen \? "true" : "false",/);
});

test('retivo:signupDailyLimit is parsed and reaches the api Lambda as SIGNUP_DAILY_LIMIT', () => {
  assert.match(CONFIG, /const signupDailyLimit = parseSignupDailyLimit\(rawGet\);/);
  assert.match(INDEX, /signupDailyLimit: cfg\.signupDailyLimit,/);
  const apiEnv = LAMBDA.slice(LAMBDA.indexOf('const apiEnv'), LAMBDA.indexOf('const api = new aws.lambda.Function'));
  assert.match(apiEnv, /SIGNUP_DAILY_LIMIT: String\(signupDailyLimit\),/);
});
