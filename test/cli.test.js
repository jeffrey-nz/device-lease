import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/device-lease.js', import.meta.url));

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'device-lease-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (args, env = {}) => {
    const r = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env, DEVICE_LEASE_DIR: '', ...env } });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  return { dir, run };
}

test('take, who, a refused second holder, release', (t) => {
  const { dir, run } = setup(t);
  assert.deepEqual(run(['who', 'phone', '--dir', dir]), { code: 0, out: 'phone: held by nobody', err: '' });

  const took = run(['take', 'phone', 'agent-a', 'replying to messages', '--ttl', '120', '--dir', dir]);
  assert.equal(took.code, 0);
  assert.equal(took.out, 'phone: yours (agent-a) for 120s. Renew with the same command; release when done.');

  const whoNow = run(['who', 'phone', '--dir', dir]);
  assert.equal(whoNow.code, 0);
  assert.match(whoNow.out, /^phone: held by agent-a \(replying to messages\), for another 1[12]\ds$/);

  const busy = run(['take', 'phone', 'agent-b', '--dir', dir]);
  assert.equal(busy.code, 1);
  assert.match(busy.out, /^phone: BUSY, held by agent-a \(replying to messages\), for another 1[12]\ds\. Do not use it\.$/);

  assert.equal(run(['take', 'phone', 'agent-a', '--dir', dir]).code, 0, 'the holder renews');

  const notYours = run(['release', 'phone', 'agent-b', '--dir', dir]);
  assert.equal(notYours.code, 1);
  assert.match(notYours.out, /^phone: not yours, held by agent-a/);

  assert.deepEqual(run(['release', 'phone', 'agent-a', '--dir', dir]), { code: 0, out: 'phone: released', err: '' });
  assert.equal(run(['take', 'phone', 'agent-b', '--dir', dir]).code, 0);
  assert.equal(run(['release', 'phone', 'agent-a', '--force', '--dir', dir]).code, 0);
  assert.deepEqual(readdirSync(dir), []);
});

test('who --json prints the live leases', (t) => {
  const { dir, run } = setup(t);
  assert.equal(run(['who', 'phone', '--json', '--dir', dir]).out, '[]');
  run(['take', 'phone', 'agent-a', 'job', '--dir', dir]);
  const [lease] = JSON.parse(run(['who', 'phone', '--json', '--dir', dir]).out);
  assert.equal(lease.holder, 'agent-a');
  assert.equal(lease.purpose, 'job');
  assert.equal(lease.mode, 'exclusive');
});

test('--wait gives up after its seconds with exit 1, and succeeds when the lease runs out', (t) => {
  const { dir, run } = setup(t);
  run(['take', 'phone', 'agent-a', '--dir', dir]);
  const started = Date.now();
  assert.equal(run(['take', 'phone', 'agent-b', '--wait', '0.5', '--dir', dir]).code, 1);
  assert.ok(Date.now() - started >= 450);

  run(['take', 'phone', 'agent-a', '--ttl', '0.5', '--dir', dir]);
  assert.equal(run(['take', 'phone', 'agent-b', '--wait', '10', '--dir', dir]).code, 0);
});

test('--shared lets several hold it and keeps an exclusive taker out', (t) => {
  const { dir, run } = setup(t);
  assert.equal(run(['take', 'browser', 'a', 'scraping', '--shared', '--dir', dir]).code, 0);
  assert.equal(run(['take', 'browser', 'b', '--shared', '--dir', dir]).code, 0);
  const busy = run(['take', 'browser', 'restart', '--dir', dir]);
  assert.equal(busy.code, 1);
  assert.match(busy.out, /^browser: BUSY, held by /);
  assert.match(busy.out, /\ba \(scraping\), for another \d+s/);
  assert.match(busy.out, /\bb, for another \d+s/);
  assert.match(run(['who', 'browser', '--dir', dir]).out, /^browser: shared by /);
  run(['release', 'browser', 'a', '--dir', dir]);
  run(['release', 'browser', 'b', '--dir', dir]);
  assert.equal(run(['take', 'browser', 'restart', '--dir', dir]).code, 0);
});

test('the directory can come from DEVICE_LEASE_DIR', (t) => {
  const { dir, run } = setup(t);
  assert.equal(run(['take', 'phone', 'agent-a'], { DEVICE_LEASE_DIR: dir }).code, 0);
  assert.ok(existsSync(join(dir, 'phone.json')));
});

test('--help prints usage and does nothing else, wherever it appears', (t) => {
  const { dir, run } = setup(t);
  for (const args of [['--help'], ['-h'], ['take', 'phone', 'agent-a', '--help', '--dir', dir], ['release', 'phone', 'agent-a', '--force', '--dir', dir, '--help']]) {
    const r = run(args);
    assert.equal(r.code, 0);
    assert.match(r.out, /^usage: device-lease take/);
    assert.equal(r.err, '');
  }
  assert.deepEqual(readdirSync(dir), [], 'nothing was taken');
});

test('bad arguments exit 2 with usage on stderr and take nothing', (t) => {
  const { dir, run } = setup(t);
  for (const args of [[], ['grab', 'phone'], ['take'], ['take', 'phone'], ['release', 'phone'], ['take', 'phone', 'a', '--ttl'], ['take', 'phone', 'a', '--ttl', 'soon'], ['take', 'phone', 'a', '--ttl', '0'], ['take', 'phone', 'a', '--bogus']]) {
    const r = run([...args, ...(args.includes('--ttl') && args.length === 4 ? [] : ['--dir', dir])]);
    assert.equal(r.code, 2, JSON.stringify(args));
    assert.equal(r.out, '');
    assert.match(r.err, /usage: device-lease take/);
  }
  assert.deepEqual(readdirSync(dir), []);
});
