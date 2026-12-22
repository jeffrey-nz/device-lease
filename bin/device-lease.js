#!/usr/bin/env node
// The lease, for any script or agent on this machine.
//
// take exits 0 when the resource is yours and 1 when someone else has it (and
// says who). Take it before you use the resource, take it again every few
// minutes while you work (that renews it), release it when you are done. It
// expires by itself after --ttl seconds, so a closed session cannot strand it.

const USAGE = `usage: device-lease take    <resource> <holder> ["what I am doing"] [--ttl s] [--wait s] [--shared] [--dir d]
       device-lease release <resource> <holder> [--force] [--dir d]
       device-lease who     <resource> [--json] [--dir d]

  take      take the resource, or renew your own lease on it
  release   give it back (--force clears someone else's wedged lease)
  who       show the current holder

  --ttl s     seconds the lease lasts without a renewal (default 300)
  --wait s    wait up to s seconds for the resource to come free
  --shared    hold it alongside other shared holders; an exclusive taker waits for all of them
  --dir d     lease directory (default: DEVICE_LEASE_DIR, else a per-user folder)

exit codes: 0 yours (or released, or shown), 1 someone else has it, 2 bad arguments`;

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}

const fail = (message) => {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
};

const VALUE_FLAGS = new Set(['ttl', 'wait', 'dir']);
const BOOLEAN_FLAGS = new Set(['shared', 'force', 'json']);
const flags = {};
const words = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (!arg.startsWith('--')) { words.push(arg); continue; }
  const name = arg.slice(2);
  if (BOOLEAN_FLAGS.has(name)) flags[name] = true;
  else if (VALUE_FLAGS.has(name)) {
    if (i + 1 >= args.length) fail(`--${name} needs a value`);
    flags[name] = args[++i];
  } else fail(`unknown option ${arg}`);
}

const [cmd, resource, holder, purpose] = words;
if (!cmd) fail('a command is required');
if (!['take', 'release', 'who'].includes(cmd)) fail(`unknown command ${cmd}`);
if (!resource) fail(`${cmd} needs a resource name`);

const seconds = (name, fallback, min) => {
  if (flags[name] === undefined) return fallback;
  const n = Number(flags[name]);
  if (!Number.isFinite(n) || n < min) fail(`--${name} must be a number of seconds`);
  return n;
};

const { DEFAULT_TTL, describe, holders, release, wait, who } = await import('../index.js');
const ttl = seconds('ttl', DEFAULT_TTL, 0.001);
const waitFor = seconds('wait', 0, 0);
const dir = flags.dir;

if (cmd === 'who') {
  const all = holders(resource, { dir });
  if (flags.json) console.log(JSON.stringify(all));
  else if (!all.length) console.log(`${resource}: held by nobody`);
  else if (all[0].mode === 'shared') console.log(`${resource}: shared by ${all.map((l) => describe(l)).join('; ')}`);
  else console.log(`${resource}: held by ${describe(who(resource, { dir }))}`);
} else if (cmd === 'take') {
  if (!holder) fail('take needs a holder name, e.g. `device-lease take phone agent-a "replying to messages"`');
  const got = await wait(resource, holder, { purpose, ttl, seconds: waitFor, shared: Boolean(flags.shared), dir });
  if (got.ok) {
    console.log(`${resource}: yours (${holder}${flags.shared ? ', shared' : ''}) for ${ttl}s. Renew with the same command; release when done.`);
  } else {
    const them = got.holders.length > 1 ? got.holders.map((l) => describe(l)).join('; ') : describe(got.lease);
    console.log(`${resource}: BUSY, held by ${them}. Do not use it.`);
    process.exit(1);
  }
} else {
  if (!holder) fail('release needs the holder name it was taken with');
  if (release(resource, holder, { force: Boolean(flags.force), dir })) {
    console.log(`${resource}: released`);
  } else {
    console.log(`${resource}: not yours, held by ${describe(who(resource, { dir }))} (use --force only for a wedged lease)`);
    process.exit(1);
  }
}
