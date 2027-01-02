# Native binary example

A ping/pong bot compiled to a native executable with
[`@scriptc-fork/scriptc`](https://github.com/vinikjkkj/scriptc). The machine that runs
it needs neither Node.js nor `node_modules`.

> **This uses a fork, not the official scriptc.** The fork is maintained by the author of
> `zapo-js` and is independent of the original project,
> [`vercel-labs/scriptc`](https://github.com/vercel-labs/scriptc). Do not report problems
> with this example there. In this document, "scriptc" always means the fork.

**Experimental.** The bot is ordinary `zapo-js` code: it runs unchanged on
Node.js, which stays the supported runtime.

## Requirements

- Node.js 22 to run the compiler.
- A C compiler: `clang`, or [zig](https://ziglang.org/download/) 0.16.0 with
  `SCRIPTC_CC=zigcc`. Use zig on Windows and for cross-compiling.
- About 10 GB of free memory and 15 minutes or more per build.
- To run the result on x86-64, a CPU with SSE4.2 and POPCNT (x86-64-v2).

Install `@scriptc-fork/scriptc`, not `scriptc`: the second is the official package and
does not have the fork's changes. Both install a command named `scriptc`, so do not
install them in the same project.

## Build

Copy this folder out of the repository, then:

```bash
npm install
npm start           # try the bot on Node.js first
npm run build       # writes build/bot
./build/bot
```

On Windows (PowerShell), with zig 0.16.0 on `PATH`:

```powershell
$env:SCRIPTC_CC = 'zigcc'
$env:SCRIPTC_TARGET = 'x86_64-windows-gnu'
npm run build
```

To build for another platform, set `SCRIPTC_CC=zigcc` and `SCRIPTC_TARGET` to its
triple, for example `aarch64-linux-gnu.2.36`.

The session is saved in `.auth/` under the directory you start the binary from.
Node.js and the binary use the same file, so you pair only once. Never run both
at the same time.

## In your own project

```bash
npm install --save-dev @scriptc-fork/scriptc
npx scriptc coverage app.ts --provenance-sources   # what compiles, what does not
npx scriptc build app.ts --provenance-sources -o app
```

- Keep `--provenance-sources`. It compiles each package from the TypeScript source
  its npm release was built from, instead of the published JavaScript.
- Keep your lockfile. Packages without a provenance attestation are checked against it.
- The compiler reads the **installed release**. Local changes to a linked or
  workspace copy of `zapo-js` do not reach the binary, and nothing warns you.
- If the compiler runs out of memory, set `NODE_OPTIONS=--max-old-space-size=8192`.
- With `@zapo-js/store-mysql`, add `--npm-static mysql2`.

## Performance

The binary always uses much less memory. It uses less CPU when messages are spread
out, and **more CPU than Node.js in bursts and large backlogs**.

Measured on GitHub's Linux runners with `zapo-js` 1.14.0 against the fake server, with
Node.js on the same runner. These are results of a test load, not a promise for your bot.

### One message per second

Medians of 3 runs, one-to-one chats, binary / Node.js:

| Store    | CPU per send (ms) | CPU per receive (ms) | Memory while sending (MB) | Memory after 60 s idle (MB) | Peak memory (MB) |
| -------- | ----------------- | -------------------- | ------------------------- | --------------------------- | ---------------- |
| Memory   | 1.12 / 3.62       | 0.85 / 2.61          | 19 / 209                  | 11 / 161                    | 23 / 226         |
| SQLite   | 2.00 / 4.32       | 1.24 / 3.43          | 21 / 228                  | 12 / 168                    | 26 / 238         |
| Postgres | 2.53 / 4.54       | 2.17 / 3.88          | 22 / 192                  | 11 / 165                    | 27 / 237         |
| Redis    | 3.03 / 4.96       | 1.88 / 3.22          | 26 / 213                  | 14 / 168                    | 34 / 291         |
| MySQL    | 6.92 / 6.88       | 2.16 / 3.85          | 27 / 269                  | 14 / 173                    | 32 / 299         |

Memory is resident memory, and the last three columns come from the send runs. This
table was measured on 2026-12-29 with a compiler build that preceded scriptc 0.3.0,
using its C backend (0.3.0 uses LLVM by default). Node.js ran the TypeScript through
`tsx`, which adds to its memory.

### Bursts

CPU per message in ms with 50 messages in flight, binary / Node.js:

| Store    | Send 1:1    | Receive 1:1 | Send to group | Receive from group |
| -------- | ----------- | ----------- | ------------- | ------------------ |
| Redis    | 1.02 / 0.69 | 0.59 / 0.29 | 3.83 / 2.85   | 0.78 / 0.82        |
| Postgres | 1.45 / 1.06 | 0.66 / 0.43 | 4.30 / 2.92   | 0.78 / 0.78        |

LLVM backend, 9 paired runs, scriptc 0.3.0 plus one later fix. Start-up is excluded.

### Starting with a backlog

Total CPU to start and receive the waiting one-to-one messages, SQLite store, LLVM
backend, 5 runs, on a compiler build from 2026-12-29. Node.js started through `tsx`,
which adds to its start-up cost:

| Waiting messages | Binary (s) | Node.js (s) |
| ---------------- | ---------- | ----------- |
| 100              | 0.25       | 1.15        |
| 1,000            | 0.56       | 1.57        |
| 5,000            | 2.03       | 2.60        |
| 20,000           | 7.36       | 6.14        |
| 100,000          | 35.3       | 20.2        |

## Limits

- **Some code can behave differently from Node.js without a warning.** For example,
  passing an object where a narrower type is expected can copy it and drop the
  extra fields. Read the `SC6004` notes the build prints, the known limits in the
  [fork's changelog](https://github.com/vinikjkkj/scriptc/blob/main/CHANGELOG.md),
  and test the binary itself before you deploy it.
- `@zapo-js/native` is not loaded; crypto uses the JavaScript implementation,
  compiled.
- `@zapo-js/voip` and `@zapo-js/media-utils` are not covered by this example. They
  rely on native addons or external programs.

If the bot works on Node.js but not as a binary, open an
[issue](https://github.com/vinikjkkj/zapo/issues) with the fork's version, the
target, and the build output.
