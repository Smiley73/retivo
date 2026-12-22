// destroy-stack.sh switches DynamoDB deletion protection off for the stack's tables, only after the confirmation.
// Runs a copy of the real script under bash with stub `aws` and `pulumi` on PATH, so no real infrastructure/ file is edited.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = resolve(__dirname, '../../infrastructure/scripts');

// The script requires jq. CI must run these tests; a local machine without jq may skip them.
const skip =
  !process.env.CI && spawnSync('jq', ['--version']).status !== 0 && 'jq is not on PATH (destroy-stack.sh needs it)';

// $ST/tables/<name> holds the table's deletion protection flag, or "denied"; no file means the table is gone.
const AWS_STUB = `#!/usr/bin/env bash
ST="$STUB_DIR"
echo "aws $*" >> "$ST/calls.log"
case "$1 $2" in
  "sts get-caller-identity") echo 111122223333 ;;
  "ssm get-parameter") echo "An error occurred (ParameterNotFound)" >&2; exit 254 ;;
  "s3api head-bucket") ;;
  "s3api list-object-versions")
    if [[ -e "$ST/emptied" ]]; then echo '{"Objects": []}'; else echo '{"Objects": [{"Key": "k", "VersionId": "v"}]}'; fi ;;
  "s3api delete-objects") touch "$ST/emptied"; echo '{}' ;;
  "dynamodb describe-table")
    f="$ST/tables/$4"
    if [[ ! -e "$f" ]]; then echo "An error occurred (ResourceNotFoundException) when calling the DescribeTable operation" >&2; exit 254; fi
    if [[ "$(cat "$f")" == denied ]]; then echo "An error occurred (AccessDeniedException) when calling the DescribeTable operation" >&2; exit 254; fi
    cat "$f" ;;
  "dynamodb update-table") echo '{}' ;;
  "dynamodb wait") ;;
  *) echo "aws stub: unhandled $*" >&2; exit 99 ;;
esac
`;

const PULUMI_STUB = `#!/usr/bin/env bash
ST="$STUB_DIR"
echo "pulumi $*" >> "$ST/calls.log"
case "$1 $2" in
  "login "* | "stack select" | "state unprotect" | "destroy "* | "stack rm") ;;
  "config get") echo us-west-2 ;;
  "stack export") cat "$ST/export.json" ;;
  *) echo "pulumi stub: unhandled $*" >&2; exit 99 ;;
esac
`;

/** Run destroy-stack.sh for `dev`, answering its prompt with `input`. `tables` maps a name in state to its stub flag (null: gone). */
function destroy(tables, input = 'dev\n') {
  const dir = mkdtempSync(join(tmpdir(), 'destroy-stack-'));
  const st = join(dir, 'st');
  const bin = join(dir, 'bin');
  const infra = join(dir, 'infrastructure');
  for (const d of [bin, join(st, 'tables'), join(infra, 'scripts/lib')]) mkdirSync(d, { recursive: true });
  for (const file of ['destroy-stack.sh', 'lib/deploy-common.sh']) {
    copyFileSync(join(SCRIPTS, file), join(infra, 'scripts', file));
  }
  writeFileSync(join(infra, 'Pulumi.dev.yaml'), 'config:\n  aws:region: us-west-2\n');
  for (const [name, body] of [['aws', AWS_STUB], ['pulumi', PULUMI_STUB]]) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  const resources = [{ type: 'aws:s3/bucket:Bucket', outputs: { bucket: 'retivo-dev-spa' } }];
  for (const [name, flag] of Object.entries(tables)) {
    resources.push({ type: 'aws:dynamodb/table:Table', outputs: { name } });
    if (flag !== null) writeFileSync(join(st, 'tables', name), flag);
  }
  writeFileSync(join(st, 'export.json'), JSON.stringify({ deployment: { resources } }));

  const res = spawnSync('bash', [join(infra, 'scripts/destroy-stack.sh'), 'dev'], {
    encoding: 'utf8',
    input,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: dir,
      STUB_DIR: st,
      PULUMI_BACKEND_URL: 's3://stub-state?region=us-west-2',
      PULUMI_CONFIG_PASSPHRASE: 'stub',
    },
  });
  const calls = readFileSync(join(st, 'calls.log'), 'utf8').split('\n').filter(Boolean);
  return { ...res, calls };
}

const updates = (calls) => calls.filter((c) => c.startsWith('aws dynamodb update-table'));
const disable = (table) =>
  `aws dynamodb update-table --table-name ${table} --no-deletion-protection-enabled --region us-west-2`;

test('a confirmed teardown unprotects every table in state, once each, before the destroy', { skip }, () => {
  const r = destroy({ 'retivo-dev-user': 'true', 'retivo-dev-passkey': 'true' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(updates(r.calls), [disable('retivo-dev-user'), disable('retivo-dev-passkey')]);
  const reads = r.calls.filter((c) => c.startsWith('aws dynamodb describe-table'));
  assert.equal(reads.length, 2);
  assert.ok(reads.every((c) => c.includes('--region us-west-2')), reads.join('\n'));
  const destroyAt = r.calls.findIndex((c) => c.startsWith('pulumi destroy'));
  for (const table of ['retivo-dev-user', 'retivo-dev-passkey']) {
    const waitAt = r.calls.indexOf(`aws dynamodb wait table-exists --table-name ${table} --region us-west-2`);
    assert.ok(r.calls.indexOf(disable(table)) < waitAt && waitAt < destroyAt, `${table} is ACTIVE before the destroy`);
  }
});

test('a declined confirmation changes nothing', { skip }, () => {
  for (const input of ['', '\n', 'prod\n']) {
    const r = destroy({ 'retivo-dev-user': 'true' }, input);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /Aborted; nothing was changed/);
    assert.deepEqual(
      r.calls.filter((c) => /update-table|state unprotect|delete-objects|pulumi destroy/.test(c)),
      [],
      `answer ${JSON.stringify(input)}`,
    );
  }
});

test('a re-run skips gone and already unprotected tables and still destroys', { skip }, () => {
  const r = destroy({ 'retivo-dev-gone': null, 'retivo-dev-off': 'false', 'retivo-dev-on': 'true' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(updates(r.calls), [disable('retivo-dev-on')]);
  assert.ok(r.calls.some((c) => c.startsWith('pulumi destroy')));
});

test('a table that cannot be read stops the teardown before the destroy', { skip }, () => {
  const r = destroy({ 'retivo-dev-user': 'denied' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /AccessDeniedException/);
  assert.deepEqual(r.calls.filter((c) => c.startsWith('pulumi destroy')), []);
});
