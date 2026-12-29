// OpenCode's automation: convert the store into the spool, index it, and at a session boundary
// publish it. The plugin converts nothing itself — a session that just went idle names it here, and
// this worker converts that session plus every other session changed since the last sweep, so one a
// turn's plugin never fired for (a killed host, a missed event) is caught at the next turn.
//
//   funes-index.mjs <ses_id> [MEMORY]            a turn: convert, index, then push to MEMORY once
//                                                the last push is `PUSH_EVERY_MS` old
//   funes-index.mjs --publish [MEMORY]           a boundary: convert everything changed, index
//                                                (waiting out a turn's run that holds the memory
//                                                lock), then push to MEMORY
//
// No locking: `funes` serializes local-memory writes itself. A per-turn run that loses the lock
// exits non-zero and is logged, and the next turn re-sweeps the same content (indexing is
// idempotent).
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { convertSession, convertTree } from "../convert.mjs";
import { findFunes } from "../funes-bin.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BUNDLE = dirname(HERE);
const LOG = join(HERE, "funes-sync.log");
// When the last push after a successful index started.
const PUSHED = join(HERE, "pushed");
// The previous sweep's stamp: sessions changed since it are swept again.
const SWEPT = join(HERE, "swept");
// What `setup add` recorded beside the bundle: the store, the spool, the memory, and the funes
// home this install serves (a custom one, else the default — forwarded so `funes index` reads the
// memory the spool was converted for, whichever home OpenCode was launched with).
const DB = readRecord("storage");
const SPOOL = readRecord("spool");
const HOME = readRecord("home");
// The session seq state: the seq each emitted turn took, kept so a turn that settles late takes
// the next free number and the later turns keep theirs.
const STATE = join(BUNDLE, "seq");
const HARNESS = "opencode";
// How old the last push gets before a turn pushes too. A push compacts the remote once enough rows
// sit unindexed there, so many small pushes compact it more often than a few large ones.
const PUSH_EVERY_MS = 60 * 60 * 1000;

function readRecord(name) {
  try {
    return readFileSync(join(BUNDLE, name), "utf8").trim();
  } catch {
    return "";
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The local time and its UTC offset, as every bundle's log stamps its lines.
function now() {
  const date = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const zone = `${offset < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(offset) / 60))}${pad(Math.abs(offset) % 60)}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${zone}`;
}

function log(message) {
  try {
    appendFileSync(LOG, `${now()} ${message}\n`);
  } catch {}
}

const FUNES = findFunes(readRecord("binary"));

// Run funes with an empty standard input (given a terminal, funes asks and waits), its output
// appended to the log. Settles on its exit code, or on why it did not start.
function funes(...args) {
  return new Promise((resolve) => {
    try {
      const env = HOME ? { ...process.env, FUNES_HOME: HOME } : process.env;
      const child = spawn(FUNES, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env });
      const keep = (chunk) => {
        try {
          appendFileSync(LOG, chunk);
        } catch {}
      };
      child.stdout?.on("data", keep);
      child.stderr?.on("data", keep);
      child.on("error", (error) => resolve(error.code ?? error.message));
      child.on("close", (code, signal) => resolve(code ?? signal));
    } catch (error) {
      resolve(error.code ?? error.message);
    }
  });
}

// Convert the session this turn names, then every session changed since the last sweep — the ones
// a turn's plugin never fired for. The stamp is taken before the sweep, so a session written while
// it runs is swept again next turn; and it is kept when any session failed to convert, so a
// transient error meets the same session again instead of skipping it forever.
async function sweep(sessionId = "") {
  if (!DB || !SPOOL) return;
  let since = 0;
  try {
    since = existsSync(SWEPT) ? statSync(SWEPT).mtimeMs : statSync(join(BUNDLE, "spool")).mtimeMs;
  } catch {}
  const nowMs = Date.now() / 1000;
  let clean = true;
  try {
    if (sessionId) {
      try {
        if (await convertSession(DB, SPOOL, sessionId, STATE)) log(`convert: ${sessionId}`);
      } catch (error) {
        // Keep the watermark for a retry, but let the other sessions through now.
        clean = false;
        log(`convert: FAILED ${sessionId} — ${error?.message ?? error}`);
      }
    }
    const { written, failed } = await convertTree(DB, SPOOL, since, sessionId, STATE);
    if (written.length) log(`sweep: converted ${written.length} session(s)`);
    for (const id of failed) {
      clean = false;
      log(`sweep: FAILED to convert ${id} — retried next turn`);
    }
    if (clean) {
      writeFileSync(SWEPT, "");
      utimesSync(SWEPT, nowMs, nowMs);
    }
  } catch (error) {
    log(`sweep: ${error?.message ?? error}`);
  }
}

// Index the spool. Settles on what funes answered: `"ok"`, `"busy"` (exit 75, EX_TEMPFAIL — the
// contract's "another funes holds the memory", no failure, the next turn catches up), or `"failed"`.
async function index() {
  log(`index[${HARNESS}]: start`);
  const code = await funes("index", "--harness", HARNESS);
  if (code === 0) {
    log(`index[${HARNESS}]: ok`);
    return "ok";
  }
  if (code === 75) {
    log(`index[${HARNESS}]: busy (exit 75) — the next turn catches up`);
    return "busy";
  }
  log(`index[${HARNESS}]: FAILED (exit ${code})`);
  return "failed";
}

// Push what the local memory holds to `memory`. A first push to a memory this index shares no
// chunks with is refused off a terminal. funes does it once, interactively, when it binds the
// memory.
async function push(memory) {
  log(`push: start (${memory})`);
  const code = await funes("push", memory);
  if (code === 0) log("push: ok");
  else if (code === 2) log("push: WARN — secrets held back; run `funes scrub`, then it publishes next run");
  else log(`push: FAILED (exit ${code})`);
}

// Mark a push as started now.
function stamp() {
  const time = new Date();
  writeFileSync(PUSHED, "");
  utimesSync(PUSHED, time, time);
}

function pushedRecently() {
  try {
    return Date.now() - statSync(PUSHED).mtimeMs < PUSH_EVERY_MS;
  } catch {
    return false;
  }
}

// A session boundary: convert everything, index, retrying while a turn's run holds the memory
// lock, then push to `memory`. A push after a failed index misses the last turns, so it leaves the
// `pushed` stamp alone, and the next turn that indexes pushes them.
async function boundary(memory) {
  await sweep();
  let indexed = false;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const result = await index();
    if (result === "ok") {
      log(`index[${HARNESS}]: ok (before push)`);
      indexed = true;
      break;
    }
    // Busy is the one state waiting pays off: a turn's run lets go within seconds. Failed is
    // worth another look too.
    log(`index[${HARNESS}]: ${result}, retry ${attempt}`);
    await sleep(2000);
  }
  if (!memory) {
    log("push: skipped (no memory bound)");
    return;
  }
  if (indexed) stamp();
  await push(memory);
}

// A turn: convert the session and the sweep, index, then push to `memory` once the last push is
// `PUSH_EVERY_MS` old, as a session can stop without its end firing (a process killed, a host
// disconnected).
// - No push after a failed index: it would miss this turn.
// - The `pushed` stamp is taken whatever the push's outcome, so a failed push waits too.
// - Two runs may both push: funes lets one through.
async function turn(sessionId, memory) {
  await sweep(sessionId);
  if ((await index()) !== "ok" || !memory || pushedRecently()) return;
  stamp();
  await push(memory);
}

// Entry point: `--publish [MEMORY]` is a boundary, anything else a turn.
if (!FUNES) log("index ABORT: funes not found; skipping.");
else if (!DB || !SPOOL) log(`index ABORT: no storage/spool record beside ${BUNDLE}; run \`funes add opencode\`.`);
else if (process.argv[2] === "--publish") await boundary(process.argv[3]);
else await turn(process.argv[2], process.argv[3]);
