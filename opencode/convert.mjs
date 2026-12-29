#!/usr/bin/env node
// Convert OpenCode's session store into funes turns files.
//
// OpenCode keeps every session in one SQLite database (`opencode.db`, in its data directory —
// `~/.local/share/opencode/opencode.db` by default). For each session_v2 row, read the current
// session_message and session_part tables and any earlier message and part rows left by upgrades.
// This writes the [funes turns format]
// (docs/funes-jsonl.md) into a spool directory, one file per session.
//
// Usage: convert.mjs <opencode.db> <spool-dir> [--since <ms>] [--session <ses_id>]
//
// Also a module: `convertTree` for a sweep of everything changed since a stamp, `convertSession` for
// one session (the one a turn just finished, say). It uses nothing but the JS runtime OpenCode
// already runs on (Bun's `bun:sqlite`, else Node's `node:sqlite`).
//
// `session_id` and `turn_uuid` are OpenCode's own ids — stable across re-emits, which is what lets
// dedup drop what a re-convert already stored.

import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Buffer } from "node:buffer";

import { Db, openDb } from "./sqlite.mjs";

const HARNESS = "opencode";
const FORMAT = 1;

// Unicode White_Space, which is what Rust's `str::trim` tests. JS's own `trim` differs on two code
// points — it trims U+FEFF and does not trim U+0085 — and a block is kept or dropped on this test.
const WS = "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const BLANK = new RegExp(`^[${WS}]*$`);

const isBlank = (s) => BLANK.test(s);
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v) => (typeof v === "string" ? v : undefined);

// Funes reserves ':' in identifiers. T3 embeds colons and literal percent escapes in some
// OpenCode ids. Escape both, and keep a session id inside one spool path component.
const wireId = (id) => id.replace(/[%:/\\]/g, (c) => encodeURIComponent(c));

/** A `text`/`thinking` block, or nothing when the text is blank. */
function textLike(blockType, text) {
  return isBlank(text) ? undefined : { block_type: blockType, text };
}

/**
 * A part's `data` as funes blocks, stopping at the first part whose content can still change.
 * OpenCode stores one part row per piece of a message — `text`, `reasoning`, `tool`, and the
 * bookkeeping kinds (`step-start`, `step-finish`, `retry`, `file`, `patch`, `agent`, `compaction`)
 * that carry no conversation. The bookkeeping kinds are skipped; a `tool` part is its call and,
 * once it has one, its result.
 *
 * Two parts are mutable until they are done, and a block stored under a position whose text later
 * changes is deduplicated away — the changed content is lost:
 * - an assistant `text`/`reasoning` part carries no `time.end` while it is still streaming;
 * - a `tool` part in flight — `pending`, `running`, no state — can still fill in its arguments
 *   and gains its result.
 * Emission stops at the first of either, *before* it: everything from the first mutable part on
 * is held back until the part is done, so each emission's blocks are a prefix of the message's
 * final blocks and the blocks already stored keep both their positions and their contents. A
 * finished call carries its failure in `state.error`, its text in `state.output`.
 *
 * A user message is the exception: its parts are written whole, when the message is — no
 * streaming, no in-flight calls — and carry no `time` at all. They are emitted as they stand.
 */
function blocksOfParts(parts, role, completedMessage = false) {
  const blocks = [];
  for (const data of parts) {
    const type = str(data.type);
    if (type === "text" || type === "reasoning") {
      const time = isObject(data.time) ? data.time : {};
      // Streaming: no end yet. Everything from here on is held back with it. A user message's
      // parts are written whole and never carry the field.
      if (role === "assistant" && !completedMessage && typeof time.end !== "number") return [blocks, true];
      const b = textLike(type === "text" ? "text" : "thinking", str(data.text) ?? "");
      if (b) blocks.push(b);
      continue;
    }
    if (type !== "tool") continue;

    const state = isObject(data.state) ? data.state : {};
    const status = str(state.status);
    // A call still in flight can still fill in its arguments: it is held back with the rest.
    if (status !== "completed" && status !== "error") return [blocks, true];

    const use = { block_type: "tool_use", text: JSON.stringify("input" in state ? state.input : {}) };
    const name = str(data.tool) ?? str(data.name);
    if (name !== undefined) use.tool_name = name;
    const callId = str(data.callID) ?? str(data.id);
    if (callId !== undefined) use.tool_use_id = callId;
    blocks.push(use);

    const text = status === "error"
      ? str(state.error) ?? str(state.error?.message)
      : str(state.output) ?? (Array.isArray(state.content)
          ? state.content.filter((item) => item?.type === "text").map((item) => str(item.text) ?? "").join("\n")
          : undefined);
    if (typeof text === "string" && !isBlank(text)) {
      const result = { block_type: "tool_result", text };
      if (name !== undefined) result.tool_name = name;
      if (callId !== undefined) result.tool_use_id = callId;
      if (status === "error") result.is_error = true;
      blocks.push(result);
    }
  }
  return [blocks, false];
}

/** An epoch-ms timestamp as the format wants it: RFC 3339 in UTC, `Z` suffix. */
function timestamp(ms) {
  return typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : "";
}

// Upgraded stores can retain the old tables long after OpenCode stopped updating them.
// session_message initially stored assistant content inline. Newer stores split it by ordinal.
function layoutOf(db) {
  const tables = new Set(db.all("SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row.name));
  const legacy = tables.has("message") && tables.has("part");
  const current = tables.has("session_message");
  const split = current && tables.has("session_part");
  if (!tables.has("session_v2") || !(legacy || current)) {
    throw new Error("unsupported OpenCode database: expected session_v2 and session_message or message + part");
  }
  const changes = legacy ? ["message", "part"] : [];
  if (current) changes.push("session_message");
  if (split) changes.push("session_part");
  return { legacy, current, split, changes };
}

function readRows(db, sessionId, layout) {
  const messages = [];
  const partsByMessage = new Map();
  function readParts(sql, skip) {
    for (const row of db.all(sql, [sessionId])) {
      if (skip?.has(row.message_id)) continue;
      const part = JSON.parse(row.data);
      const list = partsByMessage.get(row.message_id);
      if (list) list.push(part);
      else partsByMessage.set(row.message_id, [part]);
    }
  }
  if (layout.legacy) {
    messages.push(...db.all("SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id", [sessionId]));
    readParts("SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created, id");
  }
  if (layout.current) {
    // A migrated message can exist in both schemas. Keep its original block positions, so
    // re-indexing does not duplicate tool output or move a turn the memory already knows.
    const legacyIds = new Set(messages.map((row) => row.id));
    const rows = db.all(
      "SELECT id, type, time_created, data FROM session_message WHERE session_id = ? AND type IN ('user','assistant') ORDER BY seq",
      [sessionId],
    );
    if (layout.split) {
      readParts("SELECT message_id, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal", legacyIds);
    }
    for (const row of rows) {
      if (legacyIds.has(row.id)) continue;
      const data = JSON.parse(row.data);
      if (row.type === "user") {
        partsByMessage.set(row.id, [{ type: "text", text: data.text }]);
      } else {
        // A v2 text part has no end timestamp, even after streaming finishes. The containing
        // message marks completion, and until then even a seemingly complete text may grow.
        if (typeof data.time?.completed !== "number") continue;
        if (!partsByMessage.has(row.id) && Array.isArray(data.content)) partsByMessage.set(row.id, data.content);
      }
      messages.push({ ...row, data });
    }
    if (legacyIds.size) messages.sort((a, b) => a.time_created - b.time_created);
  }
  return { messages, partsByMessage };
}

/**
 * The turns of one session's messages and parts, both already ordered by `(time_created, id)`.
 *
 * A turn's `seq` is assigned once and never reassigned, dense from 0 in the order turns are
 * emitted — the order the format's contract asks for. A message that gains its first stable
 * blocks after a later message was already emitted (a part-first write, a reply finishing late,
 * a call still filling in) takes the next free number when it settles, and the later turns keep
 * theirs — which only holds when the numbers already given are remembered, in the seq state the
 * caller keeps.
 *
 * A message contributes its blocks while they are stable (see `blocksOfParts`): stopped before
 * the first part still streaming or a call still in flight. A message with no stable block yet
 * contributes no turn until one settles.
 *
 * `allocate`, when given, is the caller's number for a turn: `(turn_uuid) => seq`. Without one —
 * a first conversion, with nothing stored to stay consistent with — the numbers are dense over
 * the turns emitted.
 */
export function turnsOf(messages, partsByMessage, sessionId, cwd, allocate) {
  const turns = [];
  let seq = 0;
  for (const row of messages) {
    const data = typeof row.data === "string" ? JSON.parse(row.data) : row.data;
    if (!isObject(data)) continue;
    const role = row.type ?? str(data.role);
    if (role !== "user" && role !== "assistant") continue;

    const [blocks] = blocksOfParts(partsByMessage.get(row.id) ?? [], role, row.type === "assistant");
    if (blocks.length === 0) continue;

    const ordinal = allocate ? allocate(str(row.id) ?? "") : seq++;

    // Field order is the wire order of funes's own Turn.
    const turn = { format: FORMAT, session_id: wireId(sessionId) };
    if (cwd !== undefined) turn.cwd = cwd;
    turn.turn_uuid = wireId(str(row.id) ?? "");
    const parent = str(data.parentID);
    if (parent !== undefined && parent !== "") turn.parent_uuid = wireId(parent);
    turn.seq = ordinal;
    turn.ts = timestamp(row.time_created);
    turn.role = role;
    // The model the provider answered with, as OpenCode recorded it on the message.
    if (role === "assistant") {
      const provider = str(data.providerID) ?? str(data.model?.providerID);
      const model = str(data.modelID) ?? str(data.model?.id);
      if (provider && model && !isBlank(`${provider}/${model}`)) turn.model = `${provider}/${model}`;
    }
    turn.blocks = blocks;
    turn.harness = HARNESS;
    turns.push(turn);
  }
  return turns;
}

const encode = (turns) => Buffer.from(turns.map((t) => JSON.stringify(t) + "\n").join(""));

// A session's turns file, `body`, at `<spool>/<sessionId>.funes.jsonl`; returns the path written.
function writeTurns(sessionId, spool, body, atMs) {
  const out = join(spool, `${wireId(sessionId)}.funes.jsonl`);
  // Atomic, and the temporary name is not a `.jsonl` one, so a concurrent `funes index` over the
  // spool never lists it.
  const tmp = `${out}.tmp${process.pid}`;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(tmp, body);
  // Stamped with the session's own time, so funes drains the spool newest session first.
  if (typeof atMs === "number" && Number.isFinite(atMs)) {
    const at = new Date(atMs);
    utimesSync(tmp, at, at);
  }
  renameSync(tmp, out);
  return out;
}

// The seq state lives in one SQLite database, `<dir>/seq.sqlite`, beside the spool: a turn's
// number is assigned once and kept, and the assignment is a transaction. Two workers converting
// the same session serialize inside SQLite — `BEGIN IMMEDIATE` makes the read of the counter and
// the write of the new numbers one atomic step — instead of arbitrating a lock file, and a crash
// mid-conversion rolls back instead of stranding a half-written file. A turn discovered late
// takes the next number; the turns already stored keep theirs.
function openSeqState(dir) {
  if (!dir) return undefined;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "seq.sqlite");
  // A missing file is created, not refused — unlike OpenCode's store, this one is ours to make.
  // Exclusively, so two workers initializing at once cannot truncate the one that got there
  // first; a zero-byte file is an empty database, and one that is not is a failure of the session
  // it serves.
  try {
    writeFileSync(path, "", { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const db = new Db(path);
  // Two workers converting one session: the second waits for the first's IMMEDIATE transaction
  // instead of failing the conversion with SQLITE_BUSY.
  db.exec("PRAGMA busy_timeout = 10000");
  db.exec("CREATE TABLE IF NOT EXISTS seq (session_id TEXT NOT NULL, turn_uuid TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (turn_uuid))");
  db.exec("CREATE TABLE IF NOT EXISTS counter (session_id TEXT PRIMARY KEY, next INTEGER NOT NULL)");
  // A number handed out twice is a defect, not a row: unique per session. The index also serves
  // the reads, which all lead with session_id.
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS seq_session_seq ON seq (session_id, seq)");
  return db;
}

// One session's allocation, inside one IMMEDIATE transaction: the numbers the session's turns
// already hold are read once, a new turn takes the counter's number, and every new number is
// written as it is taken. `commit` raises the counter and commits — the whole session's
// assignments become visible together, so a concurrent conversion sees all of them or none.
function beginSeqAllocation(db, sessionId) {
  db.exec("BEGIN IMMEDIATE");
  const known = new Map();
  for (const row of db.all("SELECT turn_uuid, seq FROM seq WHERE session_id = ?", [sessionId])) known.set(row.turn_uuid, row.seq);
  const [counter] = db.all("SELECT next FROM counter WHERE session_id = ?", [sessionId]);
  let next = counter ? counter.next : 0;
  return {
    allocate: (uuid) => {
      if (known.has(uuid)) return known.get(uuid);
      const ordinal = next++;
      known.set(uuid, ordinal);
      db.run("INSERT INTO seq (session_id, turn_uuid, seq) VALUES (?, ?, ?)", [sessionId, uuid, ordinal]);
      return ordinal;
    },
    commit: () => {
      db.run("INSERT INTO counter (session_id, next) VALUES (?, ?) ON CONFLICT (session_id) DO UPDATE SET next = excluded.next", [
        sessionId,
        next,
      ]);
      db.exec("COMMIT");
    },
  };
}

/** One session, whole, into the spool; returns the path written, or "" when it holds no turns. */
export async function convertSession(dbPath, spool, sessionId, stateDir) {
  const db = await openDb(dbPath);
  try {
    const [session] = db.all("SELECT id, directory, time_updated FROM session_v2 WHERE id = ?", [sessionId]);
    if (!session) return "";
    return convertRows(db, session, spool, stateDir, layoutOf(db));
  } finally {
    db.close();
  }
}

// One session's rows into turns and into the spool; the shared body of `convertSession` and
// `convertTree`. The messages and parts are read inside one transaction, so a session converted
// while OpenCode writes it sees one snapshot, not a message before a write and its parts after.
function convertRows(db, session, spool, stateDir, layout) {
  const seq = openSeqState(stateDir);
  let turns;
  try {
    db.exec("BEGIN");
    let rows;
    try {
      rows = readRows(db, session.id, layout);
    } finally {
      db.exec("COMMIT");
    }
    const cwd = str(session.directory);
    const alloc = seq ? beginSeqAllocation(seq, session.id) : undefined;
    turns = turnsOf(rows.messages, rows.partsByMessage, session.id, cwd && !isBlank(cwd) ? cwd : undefined, alloc?.allocate);
    // A turn is never published before its assignment is durable.
    alloc?.commit();
  } catch (error) {
    // A read can fail before allocation even started. Keep the original error.
    try {
      seq?.exec("ROLLBACK");
    } catch {}
    throw error;
  } finally {
    seq?.close();
  }
  if (turns.length === 0) return "";
  return writeTurns(session.id, spool, encode(turns), session.time_updated);
}

/**
 * Every session under the database into the spool — with `since` (epoch ms), only those changed
 * after it, and never `except`. A session counts as changed when it, or any of its messages or
 * parts, was written after the stamp: OpenCode does not always bump the session's own timestamp
 * when a part lands. Returns `{ written, failed }`; one session that cannot be read costs its own
 * capture, not everyone's — it is named in `failed`, and a sweep that keeps the stamp when any
 * session failed meets it again. With `stateDir`, each session's seq state is kept there.
 */
export async function convertTree(dbPath, spool, since = 0, except = "", stateDir) {
  const written = [];
  const failed = [];
  const db = await openDb(dbPath);
  try {
    const layout = layoutOf(db);
    const where = [];
    const params = [];
    if (since) {
      const changed = ["time_updated > ?"];
      for (const table of layout.changes) {
        changed.push(`EXISTS (SELECT 1 FROM ${table} t WHERE t.session_id = session_v2.id AND t.time_updated > ?)`);
      }
      where.push(`(${changed.join(" OR ")})`);
      params.push(...changed.map(() => since));
    }
    if (except) {
      where.push("id != ?");
      params.push(except);
    }
    const sql = `SELECT id, directory, time_updated FROM session_v2${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY time_updated, id`;
    for (const session of db.all(sql, params)) {
      try {
        const out = convertRows(db, session, spool, stateDir, layout);
        if (out) written.push(out);
      } catch (error) {
        failed.push(session.id);
        console.error(`convertTree: ${session.id}: ${error?.message ?? error}`);
      }
    }
  } finally {
    db.close();
  }
  return { written, failed };
}

/** OpenCode's database at its default location, or "" when neither the directory nor the file is
 * there. `XDG_DATA_HOME` when set, else `~/.local/share`, the one data directory OpenCode uses. */
export function defaultDbPath() {
  const base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  const path = join(base, "opencode", "opencode.db");
  try {
    return statSync(path).isFile() ? path : "";
  } catch {
    return "";
  }
}

// A compiled host can put a virtual path in argv[1]. Other filesystem errors must still fail.
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    // Deno can retain a symlink in the URL (including /var on macOS).
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

if (invokedDirectly()) {
  const args = process.argv.slice(2);
  const positional = [];
  let since = 0;
  let session = "";
  let stateDir = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--since") since = Number(args[++i]) || 0;
    else if (args[i] === "--session") session = args[++i] ?? "";
    else if (args[i] === "--state") stateDir = args[++i] ?? "";
    else positional.push(args[i]);
  }
  const [db, spool] = positional;
  if (!db || !spool) {
    console.error("usage: convert.mjs <opencode.db> <spool-dir> [--since <ms>] [--session <ses_id>] [--state <dir>]");
    process.exit(2);
  }
  let written;
  let failed = [];
  if (session) written = (await convertSession(db, spool, session, stateDir || undefined)) ? 1 : 0;
  else {
    const result = await convertTree(db, spool, since, "", stateDir || undefined);
    written = result.written.length;
    failed = result.failed;
  }
  console.log(written);
  // A session that failed costs its own capture; the count goes to the log and the exit says so,
  // so a seed that lost one does not pass as whole — `setup` runs this under `set -e`.
  if (failed.length) {
    console.error(`converted ${written}; ${failed.length} failed: ${failed.join(", ")}`);
    process.exit(1);
  }
}
