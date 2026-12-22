// A real race: separate processes, started together, all taking one resource.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { holders, leaseFile } from '../index.js';

const INDEX = pathToFileURL(fileURLToPath(new URL('../index.js', import.meta.url))).href;

// Each racer loads the module, says it is ready, spins until the starting gun
// (a file) appears, then takes once and prints the outcome.
const RACER = `
import { existsSync } from 'node:fs';
import { take } from ${JSON.stringify(INDEX)};
const [dir, gun, holder, mode] = process.argv.slice(1);
process.stdout.write('ready\\n');
while (!existsSync(gun)) { /* spin */ }
const got = take('device', holder, { dir, shared: mode === 'shared', ttl: 60 });
process.stdout.write(got.ok ? 'won\\n' : 'lost ' + (got.lease ? got.lease.holder : 'nobody') + '\\n');
`;

function racer(dir, gun, holder, mode) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', RACER, dir, gun, holder, mode], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  let onReady;
  const ready = new Promise((r) => { onReady = r; });
  child.stdout.on('data', (d) => { out += d; if (out.includes('ready')) onReady(); });
  child.stderr.on('data', (d) => { err += d; });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`racer ${holder} exited ${code}: ${err}`));
      else resolve({ holder, result: out.replace('ready', '').trim() });
    });
  });
  return { ready, done };
}

async function round(dir, n, i, { mode = 'exclusive', before } = {}) {
  rmSync(dir, { recursive: true, force: true });
  if (before) before();
  const gun = join(dir, '..', `gun-${process.pid}-${mode}-${i}`);
  const racers = Array.from({ length: n }, (_, k) => racer(dir, gun, `racer-${k}`, mode));
  await Promise.all(racers.map((r) => r.ready));
  writeFileSync(gun, '');
  try {
    return await Promise.all(racers.map((r) => r.done));
  } finally {
    rmSync(gun, { force: true });
  }
}

const ROUNDS = 30;
const RACERS = 8;

test(`exactly one of ${RACERS} processes takes a free resource, ${ROUNDS} times over`, { timeout: 240_000 }, async (t) => {
  const dir = join(mkdtempSync(join(tmpdir(), 'device-lease-race-')), 'leases');
  t.after(() => rmSync(join(dir, '..'), { recursive: true, force: true }));
  for (let i = 0; i < ROUNDS; i++) {
    const results = await round(dir, RACERS, i);
    const winners = results.filter((r) => r.result === 'won').map((r) => r.holder);
    assert.equal(winners.length, 1, `round ${i}: winners ${JSON.stringify(winners)}`);
    // Every loser was told the name of the one winner, and the file agrees.
    for (const r of results) if (r.result !== 'won') assert.equal(r.result, `lost ${winners[0]}`, `round ${i}`);
    assert.deepEqual(holders('device', { dir }).map((l) => l.holder), winners);
    assert.deepEqual(readdirSync(dir), ['device.json'], 'no guard or temp file left behind');
  }
});

test(`exactly one of ${RACERS} processes takes over an expired lease, ${ROUNDS} times over`, { timeout: 240_000 }, async (t) => {
  const dir = join(mkdtempSync(join(tmpdir(), 'device-lease-race-')), 'leases');
  t.after(() => rmSync(join(dir, '..'), { recursive: true, force: true }));
  for (let i = 0; i < ROUNDS; i++) {
    const results = await round(dir, RACERS, i, {
      before: () => {
        // A lease whose holder died a second ago, or a file cut off mid-write.
        mkdirSync(dir, { recursive: true });
        writeFileSync(leaseFile('device', { dir }), i % 2
          ? JSON.stringify({ holder: 'dead', purpose: '', since: 1, expires: Date.now() - 1000, pid: 1 })
          : '{ "holder": "dead", "exp');
      },
    });
    const winners = results.filter((r) => r.result === 'won');
    assert.equal(winners.length, 1, `round ${i}: ${JSON.stringify(results)}`);
  }
});

test(`all ${RACERS} processes get a shared lease at once, and none is lost`, { timeout: 240_000 }, async (t) => {
  const dir = join(mkdtempSync(join(tmpdir(), 'device-lease-race-')), 'leases');
  t.after(() => rmSync(join(dir, '..'), { recursive: true, force: true }));
  for (let i = 0; i < 10; i++) {
    const results = await round(dir, RACERS, i, { mode: 'shared' });
    assert.deepEqual(results.map((r) => r.result), Array(RACERS).fill('won'), `round ${i}`);
    // Without the guard, two read-modify-writes would drop a holder here.
    assert.equal(holders('device', { dir }).length, RACERS, `round ${i}`);
  }
});
