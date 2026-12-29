// The bundle's tests: build a fake OpenCode database, convert it, and pin the bytes.
//
//   node test/run.mjs   (or bun test/run.mjs, or sh test/run.sh)
//
// What is pinned: the mapping from OpenCode's rows to funes turns (which parts become blocks, in
// what order, with which fields — including a failed call's `state.error`), the deferral of an
// unfinished assistant message, the sweep's change detection down to part-level writes, one
// session on its own, a re-convert writing the same bytes (dedup's premise), the spool's file
// shapes, the config edit (merge, both layouts, refuse-not-replace), and the worker's selection of
// the session a turn names — the one it must not skip. The expected file is `expected.funes.jsonl`
// beside this runner.
import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { convertSession, convertTree } from "../convert.mjs";

// The test writes, so it opens the database on whichever runtime it runs on.
let Database;
let bun;
if (process.versions.bun) {
  ({ Database } = await import("bun:sqlite"));
  bun = true;
} else {
  ({ DatabaseSync: Database } = await import("node:sqlite"));
}

const run = (db, sql, params = []) => {
  const stmt = bun ? db.query(sql) : db.prepare(sql);
  return bun ? stmt.run(...params) : stmt.run(...params);
};

let failures = 0;
function fail(message) {
  console.error(`FAIL: ${message}`);
  failures++;
}

function equal(what, actual, expected) {
  if (actual !== expected) fail(`${what}\n  expected: ${expected}\n  actual:   ${actual}`);
}

// A turns file's lines as objects.
const lines = (path) => readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));

// A database with the shape OpenCode's has: three tables, the columns this bundle reads.
function makeDb(path) {
  const db = new Database(path);
  run(
    db,
    `CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT NOT NULL, parent_id TEXT,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)`,
  );
  run(
    db,
    `CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL, data TEXT NOT NULL)`,
  );
  run(
    db,
    `CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`,
  );
  return db;
}

const message = (id, session, time, data, updated) => [id, session, time, updated ?? time, JSON.stringify(data)];
const part = (id, msg, session, time, data) => [id, msg, session, time, time, JSON.stringify(data)];

// --- the fixture -----------------------------------------------------------------------------

// ses_a: a user question; a finished assistant reply with a reasoning, a text, a completed call,
// a failed call (its failure in `state.error`, as OpenCode records it) and a call still running;
// an assistant message with no parts at all; and an assistant message whose only part is still
// streaming — no `time.end` — so nothing stable to emit yet.
// ses_b: an older session whose only message holds a blank part and a real one.
// ses_c: no cwd, no model — a session whose directory was blank and whose only turn is a user one.
// ses_d: a session whose own timestamp is old but whose message was written later — the sweep must
// meet it through the message.
const FIXTURE = {
  sessions: [
    ["ses_a", "/tmp/x", null, 1000, 6000],
    ["ses_b", "/tmp/y", null, 500, 1000],
    ["ses_c", "", null, 7000, 7000],
    ["ses_d", "/tmp/z", null, 400, 1000],
  ],
  messages: [
    message("m1", "ses_a", 1000, { role: "user" }),
    message(
      "m2",
      "ses_a",
      2000,
      { role: "assistant", parentID: "m1", providerID: "anthropic", modelID: "claude", time: { created: 2000, completed: 2500 } },
    ),
    message("m3", "ses_a", 3000, { role: "assistant", time: { created: 3000 } }),
    message(
      "m6",
      "ses_a",
      4000,
      { role: "assistant", providerID: "anthropic", modelID: "claude", time: { created: 4000 } },
    ),
    message("m4", "ses_b", 500, { role: "user" }),
    message("m5", "ses_c", 7000, { role: "user" }),
    message("m7", "ses_d", 500, { role: "user" }, 5000), // written long after the session's stamp
  ],
  parts: [
    part("p1", "m1", "ses_a", 1000, { type: "text", text: "why does the build fail?" }), // a user part: no time, written whole
    part("p2", "m2", "ses_a", 2000, { type: "step-start" }),
    part("p3", "m2", "ses_a", 2001, { type: "reasoning", text: "check the target triple first", time: { start: 2001, end: 2001 } }),
    part("p4", "m2", "ses_a", 2002, { type: "text", text: "Let me look at the CI config.", time: { start: 2002, end: 2002 } }),
    part("p5", "m2", "ses_a", 2003, {
      type: "tool",
      tool: "bash",
      callID: "call_1",
      state: { status: "completed", input: { command: "cat .github/workflows/ci.yml" }, output: "runs-on: ubuntu-latest" },
    }),
    part("p6", "m2", "ses_a", 2004, {
      type: "tool",
      tool: "flaky",
      callID: "call_2",
      state: { status: "error", input: {}, error: "boom" },
    }),
    part("p7", "m2", "ses_a", 2005, {
      type: "tool",
      tool: "slow",
      callID: "call_3",
      state: { status: "running", input: {} },
    }),
    part("p8", "m2", "ses_a", 2006, { type: "step-finish", reason: "tool-calls" }),
    part("p9", "m2", "ses_a", 2007, { type: "file", filename: "ci.yml" }),
    part("p10", "m6", "ses_a", 4000, { type: "text", text: "half-written, no end yet" }), // streaming: no time.end
    part("p11", "m4", "ses_b", 500, { type: "text", text: "   ", time: { start: 500, end: 500 } }), // blank: dropped
    part("p12", "m4", "ses_b", 501, { type: "text", text: "older session", time: { start: 501, end: 501 } }),
    part("p13", "m5", "ses_c", 7000, { type: "text", text: "hello", time: { start: 7000, end: 7000 } }),
    part("p14", "m7", "ses_d", 500, { type: "text", text: "a part-level change", time: { start: 500, end: 500 } }),
  ],
};

function seed(path) {
  const db = makeDb(path);
  for (const [id, directory, parent, created, updated] of FIXTURE.sessions) {
    run(db, `INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?)`, [id, directory, parent, created, updated]);
  }
  for (const [id, session, time, updated, data] of FIXTURE.messages) {
    run(db, `INSERT INTO message VALUES (?, ?, ?, ?, ?)`, [id, session, time, updated, data]);
  }
  for (const [id, msg, session, time, updated, data] of FIXTURE.parts) {
    run(db, `INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)`, [id, msg, session, time, updated, data]);
  }
  db.close();
}

// --- the cases -------------------------------------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), "funes-opencode-test-"));
try {
  const dbPath = join(dir, "opencode.db");
  seed(dbPath);
  const spool = join(dir, "spool");

  // 1. The whole tree, byte for byte.
  const { written, failed } = await convertTree(dbPath, spool);
  equal("files written", written.length, 4);
  equal("sessions failed", failed.length, 0);
  const names = readdirSync(spool).sort();
  equal(
    "spool contents",
    names.join(","),
    "ses_a.funes.jsonl,ses_b.funes.jsonl,ses_c.funes.jsonl,ses_d.funes.jsonl",
  );

  const golden = readFileSync(new URL("./expected.funes.jsonl", import.meta.url), "utf8");
  const actual = readFileSync(join(spool, "ses_a.funes.jsonl"), "utf8");
  equal("ses_a turns", actual, golden);

  // ses_b: the blank part is dropped, the real one kept.
  const sesB = lines(join(spool, "ses_b.funes.jsonl"));
  equal("ses_b turn count", sesB.length, 1);
  equal("ses_b block count", sesB[0].blocks.length, 1);
  equal("ses_b block text", sesB[0].blocks[0].text, "older session");

  // ses_c: a blank directory is no cwd at all, and a user turn names no model.
  const sesC = lines(join(spool, "ses_c.funes.jsonl"));
  equal("ses_c has no cwd", "cwd" in sesC[0], false);
  equal("ses_c turn count", sesC.length, 1);
  equal("ses_c harness", sesC[0].harness, "opencode");

  // ses_d: reached through its message's timestamp, not the session's.
  equal("ses_d turn count", lines(join(spool, "ses_d.funes.jsonl")).length, 1);

  // 2. A re-convert writes the same bytes — dedup's premise.
  await convertTree(dbPath, spool);
  equal("ses_a re-convert", readFileSync(join(spool, "ses_a.funes.jsonl"), "utf8"), golden);

  // 3. The sweep's filter: sessions changed after the stamp, through session, message or part.
  const swept = join(dir, "spool-swept");
  const only = await convertTree(dbPath, swept, 2000);
  equal(
    "sweep writes",
    only.written.map((p) => basename(p)).sort().join(","),
    "ses_a.funes.jsonl,ses_c.funes.jsonl,ses_d.funes.jsonl",
  );

  // 4. One session on its own.
  const one = await convertSession(dbPath, join(dir, "spool-one"), "ses_a");
  equal("convertSession path", one, join(dir, "spool-one", "ses_a.funes.jsonl"));
  equal("convertSession bytes", readFileSync(one, "utf8"), golden);
  equal("convertSession of an unknown session", await convertSession(dbPath, join(dir, "spool-one"), "ses_nope"), "");

  // 5. A missing store is named, not created.
  let named = "";
  try {
    await convertTree(join(dir, "no-such.db"), join(dir, "spool-none"));
  } catch (error) {
    named = error.message;
  }
  equal("missing database named", named, `no OpenCode database at ${join(dir, "no-such.db")}`);

  // 6. The stamped mtime is the session's own time, so funes drains newest first.
  const stamped = statSync(join(spool, "ses_a.funes.jsonl")).mtimeMs;
  equal("ses_a mtime", stamped, 6000);

  // 7. The converter CLI: one session by name, and the whole store.
  const convert = fileURLToPath(new URL("../convert.mjs", import.meta.url));
  const cli = (args) => execFileSync(process.execPath, [convert, ...args], { encoding: "utf8" }).trim();
  equal("CLI --session", cli([dbPath, join(dir, "spool-cli"), "--session", "ses_a"]), "1");
  equal("CLI --session bytes", readFileSync(join(dir, "spool-cli", "ses_a.funes.jsonl"), "utf8"), golden);
  equal("CLI whole store", cli([dbPath, join(dir, "spool-cli2")]), "4");
  if (process.platform !== "win32") {
    const alias = join(dir, "linked-bundle");
    symlinkSync(fileURLToPath(new URL("../", import.meta.url)), alias, "dir");
    const args = [join(alias, "convert.mjs"), dbPath, join(dir, "spool-linked")];
    if (process.versions.deno) args.unshift("run", "--allow-all");
    equal("CLI via symlink", execFileSync(process.execPath, args, { encoding: "utf8" }).trim(), "4");
  }

  // 8. The config edit: merged into what is there, in both layouts; refused, not replaced; a
  //    foreign entry copied aside and handed back entry-level; a refresh never backs up its own.
  const configMjs = fileURLToPath(new URL("../scripts/config.mjs", import.meta.url));
  const configOf = (args) => execFileSync(process.execPath, [configMjs, ...args], { encoding: "utf8", stdio: "pipe" });
  const { chmodSync } = await import("node:fs");
  const checkMode = (what, path, expected) => {
    if (process.platform !== "win32") equal(what, statSync(path).mode & 0o777, expected);
  };

  // A fresh machine: no config at all.
  const fresh = join(dir, "opencode-fresh.json");
  configOf(["add", fresh, "/funes/funes"]);
  checkMode("fresh config private", fresh, 0o600);
  checkMode("sidecar private", `${fresh}.funes-entry`, 0o600);
  equal(
    "fresh config created",
    JSON.parse(readFileSync(fresh, "utf8")).mcp.funes.command.join(" "),
    "/funes/funes mcp",
  );

  const legacy = join(dir, "opencode.json");
  writeFileSync(
    legacy,
    JSON.stringify({ theme: "x", mcp: { other: { type: "remote", url: "https://example.com" } } }, null, 2),
  );
  chmodSync(legacy, 0o600);
  configOf(["add", legacy, "/funes/funes", "--memory=org/repo"]);
  checkMode("add keeps private config", legacy, 0o600);
  const merged = JSON.parse(readFileSync(legacy, "utf8"));
  equal("config keeps theme", merged.theme, "x");
  equal("config keeps other server", merged.mcp.other.url, "https://example.com");
  equal(
    "config funes entry",
    JSON.stringify(merged.mcp.funes),
    JSON.stringify({ type: "local", command: ["/funes/funes", "mcp", "org/repo"], enabled: true }),
  );
  configOf(["remove", legacy]);
  checkMode("remove keeps private config", legacy, 0o600);
  const dropped = JSON.parse(readFileSync(legacy, "utf8"));
  equal("config drops funes", "funes" in dropped.mcp, false);
  equal("config keeps the rest after remove", dropped.mcp.other.url, "https://example.com");

  const native = join(dir, "opencode-v2.json");
  writeFileSync(native, JSON.stringify({ mcp: { servers: { ctx7: { type: "remote" } } } }, null, 2));
  chmodSync(native, 0o640);
  configOf(["add", native, "/funes/funes"]);
  checkMode("add preserves group read", native, 0o640);
  const nativeEntry = JSON.parse(readFileSync(native, "utf8")).mcp.servers.funes;
  equal("native layout entry", nativeEntry.command.join(" "), "/funes/funes mcp");
  equal("native layout carries no enabled", "enabled" in nativeEntry, false);
  configOf(["remove", native]);
  checkMode("remove preserves group read", native, 0o640);
  equal("native remove keeps sibling", JSON.parse(readFileSync(native, "utf8")).mcp.servers.ctx7.type, "remote");

  const broken = join(dir, "opencode-broken.json");
  const expectRefusal = (what, path) => {
    const before = readFileSync(path, "utf8");
    let status;
    try {
      configOf(["add", path, "/funes/funes"]);
    } catch (error) {
      status = error.status;
    }
    equal(`${what} refused`, status, 1);
    equal(`${what} untouched`, readFileSync(path, "utf8"), before);
  };
  writeFileSync(broken, "{ not json, just comments }");
  expectRefusal("broken config", broken);
  for (const mcp of [null, [], false, { servers: [] }, { funes: false }, { servers: { funes: "" } }, { funes: {}, servers: {} }]) {
    writeFileSync(broken, JSON.stringify({ mcp }));
    expectRefusal(`invalid mcp ${JSON.stringify(mcp)}`, broken);
  }
  equal("invalid mcp created no sidecar", existsSync(`${broken}.funes-entry`), false);
  equal("invalid mcp created no backup", existsSync(`${broken}.pre-funes`), false);

  // A foreign entry — another integration's — is copied aside, and remove hands that entry back
  // into the config as it stands by then: one entry, not the file.
  const foreign = join(dir, "opencode-foreign.json");
  writeFileSync(
    foreign,
    JSON.stringify({ theme: "x", mcp: { funes: { type: "remote", url: "https://someone.else" } } }, null, 2),
  );
  configOf(["add", foreign, "/funes/funes"]);
  equal("foreign backup taken", existsSync(`${foreign}.pre-funes`), true);
  checkMode("foreign backup private", `${foreign}.pre-funes`, 0o600);
  equal("foreign entry replaced", JSON.parse(readFileSync(foreign, "utf8")).mcp.funes.type, "local");
  // A refresh replaces its own without backing itself up, and the copy stays the foreign one.
  configOf(["add", foreign, "/funes/funes", "--memory=team/mem"]);
  equal(
    "refresh keeps the foreign copy",
    JSON.parse(readFileSync(`${foreign}.pre-funes`, "utf8")).mcp.funes.url,
    "https://someone.else",
  );
  // Settings changed since the add survive the remove; the foreign entry comes back.
  const grown = JSON.parse(readFileSync(foreign, "utf8"));
  const previous = readFileSync(`${foreign}.pre-funes`, "utf8");
  writeFileSync(foreign, JSON.stringify({ mcp: { funes: { type: "remote", url: "https://new.example" } } }));
  expectRefusal("second foreign registration with existing backup", foreign);
  equal("earlier backup intact", readFileSync(`${foreign}.pre-funes`, "utf8"), previous);
  grown.theme = "y";
  grown.mcp.later = { type: "remote" };
  writeFileSync(foreign, JSON.stringify(grown, null, 2));
  configOf(["remove", foreign]);
  const handed = JSON.parse(readFileSync(foreign, "utf8"));
  equal("foreign entry handed back", handed.mcp.funes.url, "https://someone.else");
  equal("theme change kept", handed.theme, "y");
  equal("later server kept", handed.mcp.later.type, "remote");
  equal("backup consumed", existsSync(`${foreign}.pre-funes`), false);

  // Removing twice must not eat what removing once handed back: the restored entry is no longer
  // this install's own — the sidecar is gone with the removal — so the second remove leaves it.
  configOf(["remove", foreign]);
  equal("second remove leaves the restored entry", JSON.parse(readFileSync(foreign, "utf8")).mcp.funes.url, "https://someone.else");
  equal("second remove leaves the sidecar gone", existsSync(`${foreign}.funes-entry`), false);

  // A remove against a config that is not there writes nothing.
  const noConfig = join(dir, "opencode-nowhere.json");
  configOf(["remove", noConfig]);
  equal("remove without config writes nothing", existsSync(noConfig), false);

  // Without the sidecar there is no proof of ownership: a manually configured funes mcp server —
  // shaped exactly like this bundle's — survives a remove, as a foreign one does.
  const manual = join(dir, "opencode-manual.json");
  writeFileSync(manual, JSON.stringify({ mcp: { funes: { type: "local", command: ["/funes/funes", "mcp"] } } }, null, 2));
  configOf(["remove", manual]);
  equal("remove without sidecar leaves the entry", JSON.parse(readFileSync(manual, "utf8")).mcp.funes.type, "local");

  // 9. The worker: the session a turn names is converted; the sweep spares it and skips what did
  //    not change. A fake funes records its arguments.
  const bundle = join(dir, "bundle");
  mkdirSync(join(bundle, "scripts"), { recursive: true });
  for (const file of ["convert.mjs", "sqlite.mjs", "funes-bin.mjs"]) {
    copyFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), join(bundle, file));
  }
  copyFileSync(fileURLToPath(new URL("../scripts/funes-index.mjs", import.meta.url)), join(bundle, "scripts", "funes-index.mjs"));
  const workerSpool = join(dir, "worker-spool");
  writeFileSync(join(bundle, "storage"), dbPath);
  writeFileSync(join(bundle, "spool"), workerSpool);

  const fakeLog = join(dir, "fake-funes.log");
  const fakeBin = join(dir, "bin", "funes");
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(fakeBin, `#!/bin/sh\necho "funes $@" >> "${fakeLog}"\nexit 0\n`);
  execFileSync("chmod", ["+x", fakeBin]);

  const worker = join(bundle, "scripts", "funes-index.mjs");
  const runWorker = (args) =>
    execFileSync(process.execPath, [worker, ...args], {
      encoding: "utf8",
      env: { ...process.env, FUNES_BIN: fakeBin },
    });

  runWorker(["ses_a"]);
  equal("worker converted the named session", readFileSync(join(workerSpool, "ses_a.funes.jsonl"), "utf8"), golden);
  equal("worker swept nothing else", readdirSync(workerSpool).sort().join(","), "ses_a.funes.jsonl");
  const workerLog = readFileSync(join(bundle, "scripts", "funes-sync.log"), "utf8");
  equal("worker indexed", readFileSync(fakeLog, "utf8").includes("funes index --harness opencode"), true);
  equal("worker converted ses_a", workerLog.includes("convert: ses_a"), true);

  // A second turn on an unchanged store: the sweep skips everything, the named session re-emits
  // the same bytes.
  runWorker(["ses_a"]);
  equal("worker re-emits the same bytes", readFileSync(join(workerSpool, "ses_a.funes.jsonl"), "utf8"), golden);
  equal("worker still swept nothing else", readdirSync(workerSpool).sort().join(","), "ses_a.funes.jsonl");

  // 10. The identity of a message that finishes late: user A, an assistant reply still in
  //     flight — a call running, its arguments empty, a text after it — and user C arriving
  //     before it finishes. The first conversion emits A and C, holding B back entirely; when
  //     the reply finishes, its call's arguments have filled in, and it takes the next number:
  //     C keeps the one it was stored under.
  const lifeDb = join(dir, "life.db");
  {
    const db = makeDb(lifeDb);
    run(db, `INSERT INTO session_v2 VALUES ('ses_r', '/tmp/r', NULL, 1000, 3000)`, []);
    run(db, `INSERT INTO message VALUES ('rA', 'ses_r', 1000, 1000, ?)`, [JSON.stringify({ role: "user" })]);
    run(
      db,
      `INSERT INTO message VALUES ('rB', 'ses_r', 2000, 2000, ?)`,
      [JSON.stringify({ role: "assistant", time: { created: 2000 } })],
    );
    run(db, `INSERT INTO message VALUES ('rC', 'ses_r', 2500, 2500, ?)`, [JSON.stringify({ role: "user" })]);
    run(db, `INSERT INTO part VALUES ('rP1', 'rA', 'ses_r', 1000, 1000, ?)`, [
      JSON.stringify({ type: "text", text: "A", time: { start: 1000, end: 1000 } }),
    ]);
    run(db, `INSERT INTO part VALUES ('rP2', 'rB', 'ses_r', 2000, 2000, ?)`, [
      JSON.stringify({ type: "tool", tool: "slow", callID: "c1", state: { status: "running", input: {} } }),
    ]);
    run(db, `INSERT INTO part VALUES ('rP3', 'rB', 'ses_r', 2001, 2001, ?)`, [
      JSON.stringify({ type: "text", text: "held back", time: { start: 2001, end: 2001 } }),
    ]);
    run(db, `INSERT INTO part VALUES ('rP4', 'rC', 'ses_r', 2500, 2500, ?)`, [
      JSON.stringify({ type: "text", text: "C", time: { start: 2500, end: 2500 } }),
    ]);
    db.close();
  }

  const lifeSpool = join(dir, "life-spool");
  const lifeState = join(dir, "life-state");
  await convertTree(lifeDb, lifeSpool, 0, "", lifeState);
  const first = lines(join(lifeSpool, "ses_r.funes.jsonl"));
  equal("life: B in flight stores nothing", first.length, 2);
  equal("life: A's seq while B is in flight", first[0].seq, 0);
  equal("life: C's seq while B is in flight", first[1].seq, 1);
  equal("life: C's id while B is in flight", first[1].turn_uuid, "rC");

  // B finishes: its call's arguments fill in, it gains its result and the held-back text.
  {
    const db = new Database(lifeDb);
    const stmt = bun ? db.query(`UPDATE message SET data = ? WHERE id = 'rB'`) : db.prepare(`UPDATE message SET data = ? WHERE id = 'rB'`);
    stmt.run(
      JSON.stringify({
        role: "assistant",
        time: { created: 2000, completed: 2600 },
      }),
    );
    const part = bun ? db.query(`UPDATE part SET data = ? WHERE id = 'rP2'`) : db.prepare(`UPDATE part SET data = ? WHERE id = 'rP2'`);
    part.run(
      JSON.stringify({
        type: "tool",
        tool: "slow",
        callID: "c1",
        state: { status: "completed", input: { command: "echo done" }, output: "done" },
      }),
    );
    db.close();
  }
  await convertTree(lifeDb, lifeSpool, 0, "", lifeState);
  const second = lines(join(lifeSpool, "ses_r.funes.jsonl"));
  equal("life: three turns once B finishes", second.length, 3);
  equal("life: B's turn is between A and C", second[1].turn_uuid, "rB");
  equal("life: B takes the next number", second[1].seq, 2);
  equal("life: C keeps its number", second[2].seq, 1);
  equal("life: C keeps its id", second[2].turn_uuid, "rC");
  equal("life: B's arguments are the filled-in ones", second[1].blocks[0].text, JSON.stringify({ command: "echo done" }));
  equal("life: B's final blocks", second[1].blocks.length, 3);

  // 11. A seed that lost a session says so: the CLI's exit names the failures.
  const notADirectory = join(dir, "spool-is-a-file");
  writeFileSync(notADirectory, "");
  let seedExit = 0;
  let seedErr = "";
  try {
    cli([dbPath, notADirectory]);
  } catch (error) {
    seedExit = error.status;
    seedErr = String(error.stderr);
  }
  equal("seed exit", seedExit, 1);
  equal("seed failure named", /4 failed/.test(seedErr), true);

  // 12. A message whose first content arrives after a later message was emitted: its text is
  //     still streaming at the first conversion, so nothing of it is stored; when the text
  //     settles, the turn appears at the next free number and the later turn keeps its own —
  //     dense, assigned once, never reassigned, exactly what the format's contract asks for.
  const lateDb = join(dir, "late.db");
  {
    const db = makeDb(lateDb);
    run(db, `INSERT INTO session_v2 VALUES ('ses_m', '/tmp/m', NULL, 1000, 4000)`, []);
    run(db, `INSERT INTO message VALUES ('nX', 'ses_m', 1000, 1000, ?)`, [JSON.stringify({ role: "user" })]);
    run(db, `INSERT INTO message VALUES ('nY', 'ses_m', 2000, 2000, ?)`, [
      JSON.stringify({ role: "assistant", time: { created: 2000 } }),
    ]);
    run(db, `INSERT INTO message VALUES ('nZ', 'ses_m', 3000, 3000, ?)`, [JSON.stringify({ role: "user" })]);
    run(db, `INSERT INTO part VALUES ('nQ1', 'nX', 'ses_m', 1000, 1000, ?)`, [
      JSON.stringify({ type: "text", text: "X", time: { start: 1000, end: 1000 } }),
    ]);
    run(db, `INSERT INTO part VALUES ('nQ2', 'nY', 'ses_m', 2000, 2000, ?)`, [
      JSON.stringify({ type: "text", text: "streaming…" }), // no time.end yet
    ]);
    run(db, `INSERT INTO part VALUES ('nQ3', 'nZ', 'ses_m', 3000, 3000, ?)`, [
      JSON.stringify({ type: "text", text: "Z", time: { start: 3000, end: 3000 } }),
    ]);
    db.close();
  }

  const lateSpool = join(dir, "late-spool");
  const lateState = join(dir, "late-state");
  await convertTree(lateDb, lateSpool, 0, "", lateState);
  const late1 = lines(join(lateSpool, "ses_m.funes.jsonl"));
  equal("late: streaming text stores nothing", late1.length, 2);
  equal("late: X keeps its number", late1[0].seq, 0);
  equal("late: Z takes the next number", late1[1].seq, 1);

  {
    const db = new Database(lateDb);
    const stmt = bun ? db.query(`UPDATE part SET data = ? WHERE id = 'nQ2'`) : db.prepare(`UPDATE part SET data = ? WHERE id = 'nQ2'`);
    stmt.run(JSON.stringify({ type: "text", text: "streaming… done", time: { start: 2000, end: 2600 } }));
    db.close();
  }
  await convertTree(lateDb, lateSpool, 0, "", lateState);
  const late2 = lines(join(lateSpool, "ses_m.funes.jsonl"));
  equal("late: three turns once it settles", late2.length, 3);
  equal("late: Y takes the next number", late2[1].seq, 2);
  equal("late: Y's text", late2[1].blocks[0].text, "streaming… done");
  equal("late: Z keeps its number", late2[2].seq, 1);
  equal("late: Z keeps its id", late2[2].turn_uuid, "nZ");

  // 13. The state the session's numbers live in is one SQLite database. A corrupt one fails the
  //     sessions it serves — no renumbering, nothing published — and a healthy one is created
  //     from nothing.
  const guardSpool = join(dir, "guard-spool");
  const guardState = join(dir, "guard-state");
  mkdirSync(guardState, { recursive: true });
  writeFileSync(join(guardState, "seq.sqlite"), "{ not a database");
  const guard = await convertTree(dbPath, guardSpool, 0, "", guardState);
  equal("guard: corrupt state fails every session", guard.failed.sort().join(","), "ses_a,ses_b,ses_c,ses_d");
  equal("guard: nothing published", existsSync(join(guardSpool, "ses_a.funes.jsonl")), false);

  const freshState = join(dir, "fresh-state");
  const freshRun = await convertTree(dbPath, join(dir, "fresh-spool"), 0, "", freshState);
  equal("fresh: every session converts", freshRun.failed.length, 0);
  equal("fresh: the state database is there", existsSync(join(freshState, "seq.sqlite")), true);

  // A counter that refuses the new numbers: the commit fails, the session fails with it, no
  // assignment is stored and no turns file is published — a failed commit does not slip past
  // into the spool.
  const vetoState = join(dir, "veto-state");
  mkdirSync(vetoState, { recursive: true });
  const vetoDb = new Database(join(vetoState, "seq.sqlite"));
  run(vetoDb, `CREATE TABLE seq (session_id TEXT NOT NULL, turn_uuid TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (turn_uuid))`);
  run(vetoDb, `CREATE TABLE counter (session_id TEXT PRIMARY KEY, next INTEGER NOT NULL CHECK (next < 1))`);
  vetoDb.close();
  const veto = await convertTree(dbPath, join(dir, "veto-spool"), 0, "", vetoState);
  equal("veto: every session fails", veto.failed.sort().join(","), "ses_a,ses_b,ses_c,ses_d");
  equal("veto: nothing published", existsSync(join(dir, "veto-spool", "ses_a.funes.jsonl")), false);
  const vetoDb2 = new Database(join(vetoState, "seq.sqlite"));
  const vetoStmt = bun ? vetoDb2.query(`SELECT count(*) AS n FROM seq`) : vetoDb2.prepare(`SELECT count(*) AS n FROM seq`);
  const vetoRows = vetoStmt.all();
  vetoDb2.close();
  equal("veto: nothing stored", Number(vetoRows[0].n), 0);

  // 14. Two workers converting the same session at once: the allocation is one IMMEDIATE
  //     transaction, so the second either sees the first's numbers or takes its own turn at the
  //     counter — both exit clean, and the numbers are unique and dense.
  const raceSpool = join(dir, "race-spool");
  const raceState = join(dir, "race-state");
  const races = await Promise.all(
    [0, 1].map(
      () =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [convert, dbPath, raceSpool, "--session", "ses_a", "--state", raceState]);
          let err = "";
          child.stderr.on("data", (d) => (err += d));
          child.on("close", (code) => resolve({ code, err }));
          child.on("error", reject);
        }),
    ),
  );
  equal("race: both workers exit clean", races.map((r) => r.code).join(","), "0,0");
  equal("race: nothing failed", races.map((r) => r.err).join(""), "");
  const raceDb = new Database(join(raceState, "seq.sqlite"));
  const raceStmt = bun ? raceDb.query(`SELECT turn_uuid, seq FROM seq WHERE session_id = 'ses_a' ORDER BY seq`) : raceDb.prepare(`SELECT turn_uuid, seq FROM seq WHERE session_id = 'ses_a' ORDER BY seq`);
  const raceRows = raceStmt.all();
  raceDb.close();
  const raceTurns = lines(join(raceSpool, "ses_a.funes.jsonl"));
  equal("race: one number per emitted turn", raceRows.length, raceTurns.length);
  const raceSpoolSeqs = new Map(raceTurns.map((t) => [t.turn_uuid, t.seq]));
  equal("race: the stored numbers are the spool's", raceRows.every((r) => raceSpoolSeqs.get(r.turn_uuid) === r.seq), true);
  const raceSeqs = raceRows.map((r) => r.seq);
  equal("race: numbers unique", new Set(raceSeqs).size, raceSeqs.length);
  equal("race: dense from 0", raceSeqs.join(","), raceSeqs.map((_, i) => i).join(","));

  // 15. A fresh OpenCode 2.6.7 store has no message or part tables. The user text lives on
  // session_message. Assistant parts have ordinals, not ids, and text has no time.end.
  const modernPath = join(dir, "current.db");
  const modernSpool = join(dir, "current-spool");
  const modernState = join(dir, "current-state");
  const modern = new Database(modernPath);
  modern.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, time_updated INTEGER);
    INSERT INTO session_v2 VALUES ('ses_v2', '/work', 101);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
      time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, time_updated INTEGER,
      data TEXT, PRIMARY KEY (message_id, ordinal));
  `);
  const addMessage = (id, type, seq, data) =>
    run(modern, "INSERT INTO session_message VALUES (?, 'ses_v2', ?, ?, 100, 101, ?)", [id, type, seq, JSON.stringify(data)]);
  const addPart = (ordinal, data) =>
    run(modern, "INSERT INTO session_part VALUES ('reply', 'ses_v2', ?, 101, ?)", [ordinal, JSON.stringify(data)]);
  addMessage("turn:1", "user", 5, { text: "question", files: [] });
  addMessage("reply", "assistant", 6, { time: { created: 100 }, content: [] });
  addMessage("status", "idle", 8, { outcome: "succeeded" });
  addPart(3, { type: "text", text: "incomplete" });
  addPart(2, { type: "tool", name: "test", id: "c2", state: { status: "error", error: { message: "failed" } } });
  addPart(1, { type: "tool", name: "test", id: "c1", state: {
    status: "completed", input: { n: 1 }, content: [{ type: "text", text: "one" }, { type: "text", text: "two" }],
  } });
  addPart(0, { type: "reasoning", text: "thinking" });
  const modernFile = await convertSession(modernPath, modernSpool, "ses_v2", modernState);
  equal("v2: defer streaming reply", lines(modernFile).length, 1);
  equal("v2: user text", lines(modernFile)[0].blocks[0].text, "question");
  equal("v2: escape colon in turn id", lines(modernFile)[0].turn_uuid, "turn%3A1");
  run(modern, "UPDATE session_message SET data = ?, time_updated = 201 WHERE id = 'reply'", [
    JSON.stringify({ model: { providerID: "local", id: "mini" }, time: { completed: 201 }, content: [] }),
  ]);
  run(modern, "UPDATE session_part SET data = ? WHERE ordinal = 3", [JSON.stringify({ type: "text", text: "finished" })]);
  const recent = await convertTree(modernPath, modernSpool, 200, "", modernState);
  equal("v2: message-only change triggers sweep", recent.written.length, 1);
  const reply = lines(modernFile)[1];
  equal("v2: model", reply.model, "local/mini");
  equal("v2: ordinal order and complete output", reply.blocks.map((b) => b.text).join("|"), 'thinking|{"n":1}|one\ntwo|{}|failed|finished');
  equal("v2: preserve call id", reply.blocks[2].tool_use_id, "c1");
  equal("v2: failure", reply.blocks[4].is_error, true);
  run(modern, "UPDATE session_part SET time_updated = 301 WHERE ordinal = 3");
  equal("v2: part-only change triggers sweep", (await convertTree(modernPath, modernSpool, 300, "", modernState)).written.length, 1);

  // Upgrades keep migrated copies and older inline content. A turn in both layouts is one
  // turn. Old numbers stay fixed even when a newly discovered turn has an earlier timestamp.
  modern.exec(`
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    INSERT INTO message VALUES ('turn:1', 'ses_v2', 80, 80, '{"role":"user"}');
    INSERT INTO part VALUES ('p', 'turn:1', 'ses_v2', 80, 80, '{"type":"text","text":"question"}');
  `);
  addMessage("turn%3A1", "assistant", 7, { time: { completed: 101 }, content: [{ type: "text", text: "inline" }] });
  modern.close();
  await convertTree(modernPath, modernSpool, 0, "", modernState);
  const upgraded = lines(modernFile);
  equal("mixed: no duplicate migrated turn", upgraded.length, 3);
  equal("mixed: identities remain distinct", upgraded.map((t) => t.turn_uuid).join(","), "turn%3A1,reply,turn%253A1");
  equal("mixed: inline text", upgraded[2].blocks[0].text, "inline");
  equal("mixed: original sequence", upgraded.map((t) => t.seq).join(","), "0,1,2");

  // A GUI launch can have a smaller PATH than the terminal that ran setup.
  writeFileSync(join(bundle, "binary"), fakeBin);
  execFileSync(process.execPath, [worker, "ses_a"], { env: { ...process.env, PATH: "", FUNES_BIN: "" } });
  equal("worker honors installed binary", readFileSync(fakeLog, "utf8").trim().split("\n").length, 3);

  // A bad named session does not block the rest of the sweep or advance the watermark.
  const damaged = new Database(modernPath);
  damaged.exec(`
    INSERT INTO session_v2 VALUES ('bad', '/work', 101);
    INSERT INTO session_message VALUES ('broken', 'bad', 'user', 1, 100, 101, '{');
    UPDATE session_v2 SET time_updated = 5000;
  `);
  damaged.close();
  const stamp = join(bundle, "scripts", "swept");
  const backlog = join(dir, "backlog");
  writeFileSync(join(bundle, "storage"), modernPath);
  writeFileSync(join(bundle, "spool"), backlog);
  utimesSync(stamp, 1, 1);
  const before = statSync(stamp).mtimeMs;
  runWorker(["bad"]);
  equal("worker still sweeps healthy sessions", lines(join(backlog, "ses_v2.funes.jsonl")).length, 3);
  equal("worker retains watermark on failure", statSync(stamp).mtimeMs, before);
  equal("worker names failed session", readFileSync(join(bundle, "scripts", "funes-sync.log"), "utf8").includes("FAILED bad"), true);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exitCode = 1;
} else {
  console.log("ok — funes opencode integration tests passed");
}
