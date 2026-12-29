#!/usr/bin/env node
// Register (or drop) funes's MCP server in OpenCode's config: one entry named `funes`, running
// `$FUNES_BIN mcp [MEMORY]` as a local server. OpenCode is its own MCP client, so this is the
// whole of wiring the read tools — `tools/list` decides what the agent gets.
//
//   config.mjs add <config-path> <funes-bin> [--memory=MEMORY] [--home=FUNES_HOME]
//   config.mjs remove <config-path>
//
// The flags are `--flag=value` so a shell that drops empty positional arguments (Windows PowerShell
// 5.1 does) cannot shift one into the other's place.
//
// The entry goes where the config already keeps its servers: under `mcp.servers` when the file
// uses that (native V2) layout, else directly under `mcp` (the layout OpenCode documents and
// reads on every version). A custom funes home rides in the entry's `environment`, so the server
// reads the memory this install serves whichever home OpenCode was launched with.
//
// An existing file is parsed and rewritten with two-space indentation, atomically; a config that
// cannot be parsed is refused, not replaced — only a missing file starts empty. A `.jsonc`
// sibling is left alone; `setup` points here at `opencode.json`.
//
// Ownership: the entry this install wrote is remembered in a sidecar, `<config>.funes-entry` —
// the entry exactly as written. An entry that matches it is this bundle's: replaced in place on a
// refresh, removed or handed back on a remove. An entry that does not match is another
// registration's, whatever it looks like: copied, entry and all, to `<config>.pre-funes` before
// it is replaced, and a remove hands that one entry back into the config as it stands — the rest
// of the file, changed however it changed since, is left alone. A remove meets a registration
// that is not its own and leaves it: removing twice must not eat what removing once restored.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const NAME = "funes";
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function load(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null; // no config yet
    console.error(`config.mjs: cannot read ${path}: ${error.message}`);
    process.exit(1); // unreadable: refused, not replaced
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    console.error(`config.mjs: ${path} is not valid JSON: ${error.message}`);
    process.exit(1); // comments, trailing commas: refused, not replaced
  }
  if (!isObject(parsed)) {
    console.error(`config.mjs: ${path} does not hold a JSON object`);
    process.exit(1);
  }
  // Only an absent container can be created safely. Refuse an ambiguous mix of both layouts.
  const { mcp } = parsed;
  for (const [key, value] of [
    ["mcp", mcp],
    ["mcp.servers", mcp?.servers],
    ["mcp.funes", mcp?.funes],
    ["mcp.servers.funes", mcp?.servers?.funes],
  ]) {
    if (value !== undefined && !isObject(value)) {
      console.error(`config.mjs: ${key} in ${path} must be a JSON object`);
      process.exit(1);
    }
  }
  if (mcp?.servers && mcp.funes) {
    console.error(`config.mjs: ${path} mixes mcp.funes with mcp.servers — choose one MCP layout`);
    process.exit(1);
  }
  return parsed;
}

function save(path, config, permissions = 0o600) {
  // Start private and preserve an existing config's mode, even under a different umask.
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.funes-tmp${process.pid}`;
  writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  try {
    if (process.platform !== "win32") chmodSync(tmp, permissions);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

// The object servers live in: `mcp.servers` when the config uses that layout, else `mcp` itself.
function serversOf(config) {
  const mcp = config.mcp ?? {};
  const native = mcp.servers !== undefined;
  return { mcp, target: native ? mcp.servers : mcp, native };
}

// The entry, wherever it lives, or undefined.
function entryOf(config) {
  const { target } = serversOf(config);
  const entry = target[NAME];
  return entry && typeof entry === "object" ? entry : undefined;
}

// The entry this install wrote, from its sidecar, or undefined.
function installedEntry(path) {
  try {
    const saved = JSON.parse(readFileSync(`${path}.funes-entry`, "utf8"));
    return saved && typeof saved === "object" ? saved : undefined;
  } catch {
    return undefined;
  }
}

// Structured equality, independent of object-key order: a formatter that sorts the config's keys
// must not read as a registration this install never wrote.
function sameValue(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, i) => sameValue(value, b[i]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => k in b && sameValue(a[k], b[k]));
  }
  return false;
}

// --- arguments -------------------------------------------------------------------------------

const [mode, path, ...rest] = process.argv.slice(2);
if (!path || !["add", "remove"].includes(mode ?? "")) {
  console.error(
    "usage: config.mjs add <config-path> <funes-bin> [--memory=MEMORY] [--home=FUNES_HOME] | config.mjs remove <config-path>",
  );
  process.exit(2);
}

let bin = "";
let memory = "";
let funesHome = "";
if (mode === "add") {
  for (const arg of rest) {
    if (arg.startsWith("--memory=")) memory = arg.slice("--memory=".length);
    else if (arg.startsWith("--home=")) funesHome = arg.slice("--home=".length);
    else if (!bin) bin = arg;
    else {
      console.error(`config.mjs: unexpected argument ${arg}`);
      process.exit(2);
    }
  }
  if (!bin) {
    console.error("config.mjs: add needs the funes command to run");
    process.exit(2);
  }
}

// --- add / remove --------------------------------------------------------------------------------

const config = load(path);
const permissions = config === null ? 0o600 : statSync(path).mode & 0o777;
const backup = `${path}.pre-funes`;

// --- remove ------------------------------------------------------------------------------------

if (mode === "remove") {
  // A config that is not there has nothing to take out of it: nothing is written.
  if (config === null) {
    console.log(path);
    process.exit(0);
  }
  const current = entryOf(config);
  const installed = installedEntry(path);
  // The registration in place is this install's own — the sidecar's copy says so. Anything else
  // is another registration's — a foreign one, a manually configured one, or one an earlier
  // remove restored — and is left where it is: removing twice must not eat what removing once
  // handed back, and the shape a command runs proves nothing by itself.
  const own = current !== undefined && installed !== undefined && sameValue(current, installed);
  if (!own) {
    console.log(path);
    process.exit(0);
  }

  const sidecar = `${path}.funes-entry`;

  if (existsSync(backup)) {
    // A foreign entry was copied aside at the add: that entry goes back into the config as it
    // stands — one entry, not the whole file.
    const before = load(backup);
    const foreign = before === null ? undefined : entryOf(before);
    const { target: targetNow } = serversOf(config);
    if (foreign) targetNow[NAME] = foreign;
    else delete targetNow[NAME];
    save(path, config, permissions);
    rmSync(backup);
  } else {
    const { target: targetGone } = serversOf(config);
    delete targetGone[NAME];
    save(path, config, permissions);
  }
  // The sidecar goes only once the config edit has been saved: a removal that failed halfway
  // leaves the registration installed, and the evidence that it is this install's with it.
  rmSync(sidecar, { force: true });
  console.log(path);
  process.exit(0);
}

// --- add -----------------------------------------------------------------------------------------

// A missing config starts empty — a fresh install creates one.
const effective = config ?? {};
const { mcp, target, native } = serversOf(effective);
const existing = entryOf(effective);
const installed = installedEntry(path);
// The registration in place is this install's own — the sidecar says so — or it is another
// registration's, copied aside, entry and all, before it is replaced: once, so a refresh never
// backs up its own.
const own = existing !== undefined && installed !== undefined && sameValue(existing, installed);
if (!own && existsSync(backup)) {
  console.error(`config.mjs: an earlier backup already exists at ${backup} — reconcile it with ${path} before installing`);
  process.exit(1);
}
if (existing && !own) {
  writeFileSync(backup, readFileSync(path), { flag: "wx", mode: 0o600 });
  console.error(`config.mjs: a foreign funes entry was replaced — the config before it is at ${path}.pre-funes`);
}

const command = [bin, "mcp"];
if (memory) command.push(memory);
const entry = { type: "local", command };
// The legacy layout spells "on" as `enabled: true`; the native V2 one defaults to on and knows
// no such field.
if (!native) entry.enabled = true;
const defHome = join(homedir(), ".funes");
if (funesHome && funesHome !== defHome) entry.environment = { FUNES_HOME: funesHome };
target[NAME] = entry;
effective.mcp = mcp;

save(path, effective, permissions);
// The entry as written: the proof a later remove checks against.
save(`${path}.funes-entry`, entry);
console.log(path);
