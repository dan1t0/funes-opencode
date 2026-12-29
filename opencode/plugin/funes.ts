// funes-owned OpenCode plugin: keep the memory current from OpenCode's own events.
//
// OpenCode has an MCP client, so the read tools are not registered here — `setup add` registers
// `funes mcp` as an MCP server in OpenCode's config, and the tools come from there, whatever
// `tools/list` returns. What the plugin does is the automation: when a session finishes it starts
// the worker beside the bundle detached, and the worker converts that session plus every other
// session changed since the last sweep into the spool and runs `funes index --harness opencode`.
// A session whose idle never fired is caught at the next one.
//
// At load — once per OpenCode process, the one start with no shutdown behind it — the worker runs
// at a boundary too: it catches up whatever a process that never shut down cleanly left
// unpublished, and with a memory bound it publishes.
//
// The records a running plugin needs — the spool, the memory, the store — are read from the bundle
// `funes add opencode` installed into, which is the agent registry at `~/.funes/agents/opencode`:
// fixed, not under `$FUNES_HOME`, which names the memory the install serves, not where it lives.
// The memory record is read per event, not cached: a rebind while OpenCode stays loaded must reach
// the next turn. A bundle without the records starts nothing.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

import { Plugin } from "@opencode/plugin";

// The bundle `funes add opencode` installed: the registry root is fixed at ~/.funes/agents.
const BUNDLE = join(homedir(), ".funes", "agents", "opencode");
const WORKER = join(BUNDLE, "scripts", "funes-index.mjs");

function record(name: string): string {
  try {
    return readFileSync(join(BUNDLE, name), "utf8").trim();
  } catch {
    return "";
  }
}

// A JS runtime to run the worker on: the worker needs SQLite, which Bun and Node (22.13+) both
// carry unflagged. OpenCode itself is Bun, but a compiled OpenCode is not a general Bun
// interpreter, so the runtimes on PATH are looked for rather than `process.execPath`. Deno runs a
// script with `run --allow-all`.
function findRuntime(): { cmd: string; args: string[] } {
  const windows = process.platform === "win32";
  const dirs = (process.env.PATH ?? "")
    .split(delimiter)
    .map((dir) => (windows ? dir.replace(/^"(.*)"$/, "$1") : dir))
    .filter((dir) => isAbsolute(dir));
  if (!windows) dirs.push("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin");
  const home = homedir();
  dirs.push(join(home, ".bun", "bin"), join(home, ".local", "bin"));
  const runtimes: Array<[string, string[]]> = windows
    ? [
        ["bun.exe", []],
        ["node.exe", []],
        ["deno.exe", ["run", "--allow-all"]],
      ]
    : [
        ["bun", []],
        ["node", []],
        ["deno", ["run", "--allow-all"]],
      ];
  for (const [name, args] of runtimes) {
    for (const dir of dirs) {
      const path = join(dir, name);
      try {
        if (existsSync(path)) return { cmd: path, args };
      } catch {}
    }
  }
  return { cmd: runtimes[0][0], args: runtimes[0][1] }; // a bare name: PATH may still resolve it
}

// Run the worker detached and forget it: no failure of its is worth disturbing the session with.
function runWorker(...args: string[]) {
  const spool = record("spool");
  if (!spool || !existsSync(WORKER)) return;
  const runtime = findRuntime();
  try {
    const child = spawn(runtime.cmd, [...runtime.args, WORKER, ...args], {
      cwd: process.platform === "win32" ? undefined : join(BUNDLE, "scripts"),
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

export default Plugin.define({
  id: "funes",
  async setup(ctx) {
    // A boundary once per process start, as above.
    runWorker("--publish", ...(record("memory") ? [record("memory")] : []));

    const abort = new AbortController();
    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: abort.signal })) {
        // Standalone runs may shut down immediately after execution, without a session.idle.
        if (
          event.type !== "session.idle" &&
          event.type !== "session.execution.succeeded" &&
          event.type !== "session.execution.failed" &&
          event.type !== "session.execution.interrupted"
        ) continue;
        // OpenCode v2 uses data. Older clients put the payload in properties.
        const idle = event as { data?: { sessionID?: string }; properties?: { sessionID?: string } };
        const sessionID = idle.data?.sessionID ?? idle.properties?.sessionID;
        if (!sessionID) continue;
        const memory = record("memory");
        runWorker(sessionID, ...(memory ? [memory] : []));
      }
    })().catch(() => {});

    return () => abort.abort();
  },
});
