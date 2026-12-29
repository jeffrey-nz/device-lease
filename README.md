# device-lease

**Two drivers on one screen both report success.**

When two automation scripts, or two AI agents, drive the same phone, browser or desktop
at once, nothing fails loudly. Each one's tap lands in the other's window. Each one's
typed text goes into the other's field. Both finish, both say it worked, and you find out
later that a message went to the wrong chat. Checking "is another app in front?" does not
help: between its own steps the other driver looks idle and the device looks free.

`device-lease` is a small lease file that every driver takes before it touches the
resource and releases when it is done. It expires by itself, so a script that crashes or
an agent session that is closed in the middle of a task cannot strand the device. A
live holder keeps its lease by renewing it.

It works for anything several processes on one machine must not use at once: a phone on
a USB cable, a browser with a debugging port, a serial port, a GPU, a simulator.

No dependencies. Node 18+. Windows, macOS and Linux.

## Quick start

```
npm install github:jeffrey-nz/device-lease
```

From a shell (or from an agent that can run commands):

```
device-lease take phone agent-a "replying to messages" || exit 1
./drive-the-phone.sh
device-lease release phone agent-a
```

From JavaScript:

```js
import { withLease } from 'device-lease';

await withLease('phone', 'agent-a', async () => {
  await driveThePhone();               // the lease is renewed while this runs
}, { purpose: 'replying to messages', wait: 120 });
```

`phone` is the resource: any name you and the other drivers agree on. `agent-a` is the
holder: a name for this script or agent, the same one each time it renews or releases.

## The CLI

```
device-lease take    <resource> <holder> ["what I am doing"] [--ttl s] [--wait s] [--shared] [--dir d]
device-lease release <resource> <holder> [--force] [--dir d]
device-lease who     <resource> [--json] [--dir d]
```

```
$ device-lease take phone agent-a "replying to messages"
phone: yours (agent-a) for 300s. Renew with the same command; release when done.

$ device-lease take phone agent-b
phone: BUSY, held by agent-a (replying to messages), for another 287s. Do not use it.

$ device-lease who phone
phone: held by agent-a (replying to messages), for another 281s
```

| Option | Meaning |
|---|---|
| `--ttl s` | Seconds the lease lasts without a renewal. Default 300. |
| `--wait s` | Keep trying for up to `s` seconds before giving up. Default 0: try once. |
| `--shared` | Take a shared lease (see below). |
| `--force` | With `release`: clear a lease that is not yours. For a wedged lease only. |
| `--json` | With `who`: print the live leases as a JSON array. |
| `--dir d` | The lease directory. |

### Exit codes

| Code | Meaning |
|---|---|
| 0 | `take`: the resource is yours. `release`: it is released. `who`: always. |
| 1 | Someone else has it. The output says who, what they are doing, and for how long. |
| 2 | Bad arguments. Usage is printed to stderr and nothing is taken. |

`--help` prints the usage and does nothing else.

For an agent, the whole rule fits in a few lines of its instructions: run `take` before
any input to the device; on exit 1 do not touch it; run `take` again every few minutes
while working; run `release` when done.

## The API

```js
import { take, renew, release, who, holders, wait, withLease, describe } from 'device-lease';

const got = take('phone', 'agent-a', { purpose: 'replying to messages', ttl: 300 });
if (!got.ok) console.log(`busy: ${describe(got.lease)}`);   // "agent-b (a long job), for another 212s"
```

| Function | Returns | What it does |
|---|---|---|
| `take(resource, holder, opts?)` | `{ ok, lease, holders }` | Takes a free resource, or renews your own lease. When `ok` is false, `lease` is the one in your way. |
| `renew(resource, holder, opts?)` | `{ ok, lease, holders }` | Extends a lease you still hold. Unlike `take`, it never takes a free resource, so `ok: false` tells you the lease was lost. |
| `release(resource, holder, opts?)` | `boolean` | Gives it back. `false` when someone else holds it; `{ force: true }` clears it anyway. |
| `who(resource, opts?)` | `lease` or `null` | The live lease. An expired one is nobody's. |
| `holders(resource, opts?)` | `lease[]` | Every live lease: one when exclusive, several when shared. |
| `wait(resource, holder, opts?)` | `Promise<{ ok, lease, holders }>` | Tries for up to `opts.seconds`, then returns the last answer. It does not throw on a timeout. |
| `withLease(resource, holder, fn, opts?)` | `Promise<result of fn>` | Takes, runs `fn(lease, signal)`, renews on a timer while it runs, and always releases. |
| `describe(lease)` | `string` | "agent-a (replying to messages), for another 240s", or "nobody". |

Options, all optional: `purpose` (text shown to whoever is refused), `ttl` (seconds,
default 300), `shared` (boolean), `dir` (lease directory), `now` (a clock function, for
tests). `wait` adds `seconds` and `pollMs`. `withLease` adds `wait` (seconds to wait for
the resource) and `renewEvery` (seconds, default a third of the ttl).

A lease is `{ mode, holder, purpose, resource, since, expires, pid }`, with `since` and
`expires` in milliseconds. `take`, `renew`, `release` and `who` are synchronous.

`withLease` rejects with a `LeaseBusyError` (`err.code === 'ELEASEBUSY'`, `err.lease`
is the holder's) when it cannot take the resource, and does not run `fn`. If `fn`
throws, the lease is released and the error is passed on. The `signal` it hands to `fn`
aborts if a renewal finds the lease gone, which means the process was stalled past the
expiry and someone else may be using the resource: stop sending input.

Types are included (`index.d.ts`).

## Expiry and renewal

A lease is a claim until a time, written in the file: `expires`. Nobody has to clean up
after a dead holder. Once the time passes the lease is nobody's and the next `take`
gets the resource.

- Taking again with the same holder name renews: the expiry moves to now plus the ttl.
  The `since` time and the purpose are kept unless you give a new purpose.
- Pick a ttl longer than the longest gap between your renewals, and renew well inside
  it. With the default 300 seconds, renewing every minute or two is comfortable.
  `withLease` does this for you, every third of the ttl.
- The ttl is also how long everyone else waits when a holder dies without releasing.
  A short ttl frees the resource sooner; a long one forgives a slow holder.
- A holder is a name, not a process. Any process that knows the name can renew or
  release the lease, which is what lets a shell script take in one command and release
  in another. It also means two drivers must not share a name.
- A holder that stalls for longer than its ttl (a suspended laptop, a debugger
  breakpoint) loses the lease without being told. `renew` answers `ok: false` then, and
  `withLease` aborts its signal.

## The race guarantee, and its limits

When several processes take a free or expired resource at the same instant, exactly
one gets `ok: true`. The others get `ok: false` and the winner's lease.

How: every change to a lease file happens inside a guard, a second file created with
the operating system's create-only-if-absent call, which is atomic. Inside the guard
the taker reads the lease, decides, writes the new lease to a temporary file and
renames it into place, then reads it back and answers from what is on disk. Readers
never see half a file. The guard is held for a few milliseconds and is not the lease:
if a process dies inside it, the others clear it after ten seconds.

The test suite starts eight processes at once against one resource and checks that one
wins, thirty times over, for a free resource and again for an expired one. The CI
workflow runs it on Linux, Windows and macOS.

The limits:

- **One machine, one local filesystem.** This is not a network lock. Do not put the
  lease directory on a network share or a synced folder: create-if-absent and rename
  are not reliably atomic there, and two machines' clocks do not agree.
- **Cooperative.** It only works while every driver takes the lease. It cannot see or
  stop a program that uses the resource without asking.
- **A lease is a promise about time, not a lock on the device.** A holder that stalls
  past its expiry and then carries on is acting without a lease. Renew inside the ttl,
  and check the answer.
- **The clock matters.** Expiry compares the system clock with the time in the file. A
  large clock jump can end a lease early or keep it late.
- **Names are flattened.** Characters outside letters, digits, `_`, `.` and `-` become
  `_` in the file name, so `usb:1` and `usb_1` are the same resource.
- **A file that cannot be read is free.** A missing, empty or corrupt lease file, or
  one with no expiry, counts as no lease, and the next `take` overwrites it. This
  package never writes such a file; it would have to come from something else.

## Shared and exclusive

The default lease is **exclusive**: one holder, everyone else refused.

A **shared** lease (`--shared`, or `{ shared: true }`) is for a resource that many can
use at once but that must not be pulled out from under them. Several scripts each
drive their own tab of one browser; a maintenance job wants to restart that browser.
The scripts take shared leases, each with its own expiry. The maintenance job takes an
exclusive one, and is refused until no shared holder remains.

```
device-lease take browser scraper-1 "page 4 of 9" --shared
device-lease take browser scraper-2 --shared            # also yours
device-lease take browser restarter --wait 600          # waits for both to finish or expire
```

- A shared taker is refused only while someone else's exclusive lease is live.
- An exclusive taker is refused while anyone else holds a lease of either kind.
- Each shared holder renews, expires and releases by itself. Releasing one leaves the
  others.
- Your own lease never blocks you: a lone shared holder can take the exclusive lease,
  and an exclusive holder can step down to shared.
- There is no queue. A waiting exclusive taker does not stop new shared holders from
  joining, so a steady stream of them can keep it waiting. Give `--wait` a limit.

## Where the files live

One JSON file per resource, in the first of:

1. the `dir` option, or `--dir`;
2. the `DEVICE_LEASE_DIR` environment variable;
3. `%LOCALAPPDATA%\device-lease` on Windows, `~/.local/state/device-lease` elsewhere.

Every driver must use the same directory. The files are plain JSON and safe to read;
to clear a wedged lease use `release --force`, or delete the file.

## License

MIT
