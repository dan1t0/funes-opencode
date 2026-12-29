#!/bin/sh
# The setup, end to end, against a fake machine: a temporary HOME, config and data directories, a
# fake OpenCode database, and a fake funes that only reports its version. The bundle is copied into
# the temporary directory first, so the records the setup writes land there and not in the source
# tree.
#
#   sh test/setup.sh
#   SETUP_PWSH=1 sh test/setup.sh   # exercise setup.ps1 with PowerShell on this host
#
# Four phases: add registers the MCP entry, installs the plugin (a foreign one kept aside) and
# seeds the spool; remove without a JS runtime on PATH says the entry must go by hand; remove over
# a config it cannot parse is refused, not replaced; and a clean remove hands the registration back
# to the copy taken before the first add.
set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SOURCE=$(CDPATH= cd -- "$HERE/.." && pwd)

node=${NODE:-node}
command -v "$node" >/dev/null 2>&1 || { echo "node is required to run the setup test" >&2; exit 2; }

DIR=$(mktemp -d "${TMPDIR:-/tmp}"/funes-opencode-setup-XXXXXX)
DIR=$(cd "$DIR" && pwd) # TMPDIR may end in a slash; the paths below are compared byte for byte
trap 'rm -rf "$DIR"' EXIT

# The fake machine, and the bundle under test.
mkdir -p "$DIR/home" "$DIR/config/opencode/plugins" "$DIR/data/opencode" "$DIR/bin"
cp -R "$SOURCE" "$DIR/bundle"
if [ "${SETUP_PWSH:-}" = 1 ]; then
    pwsh=$(command -v pwsh)
    printf '#!/bin/sh\nexec "%s" -NoProfile -File "%s" "$@"\n' "$pwsh" "$DIR/bundle/setup.ps1" >"$DIR/bundle/setup"
fi
FAKE="$DIR/bin/funes"
printf '#!/bin/sh\n[ "$1" = "--version" ] && echo "funes 1.15.0" && exit 0\necho "funes $*" >> "%s/fakes.log"\nexit 0\n' "$DIR" >"$FAKE"
chmod +x "$FAKE"

# A foreign plugin can have exactly the same id.
printf 'export default { id: "funes", other: true };\n' >"$DIR/other.ts"
cp "$DIR/other.ts" "$DIR/config/opencode/plugins/funes.ts"

# A config with a server of its own and a theme to keep.
valid_config() {
    printf '{\n  "theme": "x",\n  "mcp": {\n    "other": { "type": "remote", "url": "https://example.com" }\n  }\n}\n'
}
valid_config >"$DIR/config/opencode/opencode.json"

# The fake store: one session, one user turn.
"$node" -e '
let Database;
if (process.versions.bun) ({ Database } = await import("bun:sqlite"));
else ({ DatabaseSync: Database } = await import("node:sqlite"));
const bun = Boolean(process.versions.bun);
const db = new Database(process.argv[1]);
const run = (sql, p) => (bun ? db.query(sql) : db.prepare(sql)).run(...p);
run(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT NOT NULL, parent_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)`, []);
run(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`, []);
run(`CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`, []);
run(`INSERT INTO session_v2 VALUES ('"'"'ses_t'"'"', '"'"'/tmp/t'"'"', NULL, 1000, 1000)`, []);
run(`INSERT INTO message VALUES ('"'"'m1'"'"', '"'"'ses_t'"'"', 1000, 1000, '"'"'{"role":"user"}'"'"')`, []);
run(`INSERT INTO part VALUES ('"'"'p1'"'"', '"'"'m1'"'"', '"'"'ses_t'"'"', 1000, 1000, '"'"'{"type":"text","text":"seeded","time":{"start":1000,"end":1000}}'"'"')`, []);
db.close();
' "$DIR/data/opencode/opencode.db"

# Run the bundle's setup on the fake machine.
export HOME="$DIR/home"
export XDG_CONFIG_HOME="$DIR/config"
export XDG_DATA_HOME="$DIR/data"
export FUNES_HOME="$DIR/funeshome"
export FUNES_AGENT_ID=opencode
export FUNES_BIN="$FAKE"
export PATH="$DIR/bin:$PATH"

# An assertion helper shared by every phase.
asserts() {
    "$node" -e '
const { readFileSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const [dir, bundle, script] = [process.argv[1], process.argv[2], process.argv[3]];
let bad = 0;
globalThis.equal = (what, actual, expected) => {
  if (actual !== expected) { console.error(`FAIL: ${what}\n  expected: ${expected}\n  actual:   ${actual}`); bad++; }
};
globalThis.finish = () => process.exit(bad ? 1 : 0);
eval(readFileSync(script, "utf8"));
' "$DIR" "$DIR/bundle" "$1"
}

cat >"$DIR/assert-add.mjs" <<'EOF'
const { readFileSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const dir = process.argv[1];
const bundle = process.argv[2];
equal("theme kept", JSON.parse(readFileSync(join(dir, "config/opencode/opencode.json"), "utf8")).theme, "x");
const config = JSON.parse(readFileSync(join(dir, "config/opencode/opencode.json"), "utf8"));
equal("other server kept", config.mcp.other.url, "https://example.com");
equal("funes entry", config.mcp.funes.command.join(" "), `${dir}/bin/funes mcp`);
equal("funes enabled", config.mcp.funes.enabled, true);
equal("custom home forwarded", config.mcp.funes.environment?.FUNES_HOME, join(dir, "funeshome"));
equal("plugin installed", readFileSync(join(dir, "config/opencode/plugins/funes.ts"), "utf8"), readFileSync(join(bundle, "plugin/funes.ts"), "utf8"));
equal("foreign plugin kept aside", readFileSync(join(dir, "config/opencode/plugins/funes.ts.pre-funes"), "utf8"), readFileSync(join(dir, "other.ts"), "utf8"));
equal("spool seeded", existsSync(join(dir, "funeshome/spool/opencode", "ses_t.funes.jsonl")), true);
const turn = JSON.parse(readFileSync(join(dir, "funeshome/spool/opencode/ses_t.funes.jsonl"), "utf8").trim());
equal("seeded turn", `${turn.session_id}/${turn.role}/${turn.blocks[0].text}`, "ses_t/user/seeded");
equal("storage record", readFileSync(join(bundle, "storage"), "utf8").trim(), join(dir, "data/opencode/opencode.db"));
equal("binary record", readFileSync(join(bundle, "binary"), "utf8").trim(), join(dir, "bin/funes"));
equal("home record", readFileSync(join(bundle, "home"), "utf8").trim(), join(dir, "funeshome"));
// The seed converts under the bundle's own seq state, so the first worker keeps the numbers the
// seeded turns already carry.
equal("seed kept seq state", existsSync(join(bundle, "seq", "seq.sqlite")), true);
finish();
EOF

cat >"$DIR/assert-remove.mjs" <<'EOF'
const { readFileSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const dir = process.argv[1];
const config = JSON.parse(readFileSync(join(dir, "config/opencode/opencode.json"), "utf8"));
// The foreign entry the add copied aside comes back; what changed since the add stays.
equal("foreign entry handed back", config.mcp.funes.url, "https://someone.else");
equal("theme change kept", config.theme, "y");
equal("later server kept", config.mcp.later?.type, "remote");
equal("plugin restored", readFileSync(join(dir, "config/opencode/plugins/funes.ts"), "utf8"), readFileSync(join(dir, "other.ts"), "utf8"));
equal("spool gone", existsSync(join(dir, "funeshome/spool/opencode")), false);
equal("records gone", existsSync(join(process.argv[2], "storage")), false);
equal("binary record gone", existsSync(join(process.argv[2], "binary")), false);
equal("plugin record gone", existsSync(join(process.argv[2], "installed-plugin")), false);
finish();
EOF

# --- phase A: add --------------------------------------------------------------------------
"$DIR/bundle/setup" add >/dev/null
asserts "$DIR/assert-add.mjs"
# A refresh sees the old installed copy even if the bundle now carries a newer plugin.
printf '\n// updated plugin\n' >>"$DIR/bundle/plugin/funes.ts"
"$DIR/bundle/setup" add >/dev/null
asserts "$DIR/assert-add.mjs"
echo "ok — setup add and refresh"

# A state with the counter already at 7 stands in for what a live install's memory holds — turns
# numbered past the point a fresh conversion would reach — so phase D can prove the reinstall
# keeps these numbers rather than renumbering.
"$node" -e '
let Database;
if (process.versions.bun) ({ Database } = await import("bun:sqlite"));
else ({ DatabaseSync: Database } = await import("node:sqlite"));
const bun = Boolean(process.versions.bun);
const db = new Database(process.argv[1]);
const run = (sql) => (bun ? db.query(sql) : db.prepare(sql)).run();
run(`DELETE FROM seq WHERE turn_uuid = '"'"'m1'"'"'`);
run(`INSERT INTO counter (session_id, next) VALUES ('"'"'ses_t'"'"', 7)
     ON CONFLICT (session_id) DO UPDATE SET next = 7`);
db.close();
' "$DIR/bundle/seq/seq.sqlite"

# --- phase B: remove with no JS runtime on PATH ----------------------------------------------
# The entry cannot be edited, so the message says so — and the plugin, restored from the copy kept
# for it, does not stay deleted. The PATH holds the handful of commands removal needs and no
# runtime: a fixed `/usr/bin:/bin` would carry node on Linux boxes that install it there, and a
# link to every system command is slower than the removal it is meant to be.
mkdir -p "$DIR/emptybin"
for cmd in sh cat cp mv rm mkdir ls grep sed printf date chmod head tail readlink dirname cmp cksum; do
    p=$(command -v "$cmd") && ln -sf "$p" "$DIR/emptybin/$cmd"
done
out=$(env PATH="$DIR/emptybin" HOME="$DIR/home" XDG_CONFIG_HOME="$DIR/config" XDG_DATA_HOME="$DIR/data" \
    FUNES_HOME="$DIR/funeshome" FUNES_AGENT_ID=opencode FUNES_BIN="$FAKE" sh "$DIR/bundle/setup" remove)
case "$out" in
*"by hand"*) : ;;
*) echo "FAIL: remove without a runtime should say the entry goes by hand, said: $out" >&2; exit 1 ;;
esac
[ -f "$DIR/config/opencode/plugins/funes.ts.pre-funes" ] && { echo "FAIL: backup should have been restored" >&2; exit 1; }
grep -q "funes" "$DIR/config/opencode/opencode.json" || { echo "FAIL: entry should still be there" >&2; exit 1; }
[ -f "$DIR/bundle/storage" ] && { echo "FAIL: the records should have been removed" >&2; exit 1; }
[ -d "$DIR/funeshome/seq-stash/opencode" ] && { echo "FAIL: no runtime to snapshot with — no stash should be left" >&2; exit 1; }
echo "ok — setup remove, no runtime"

# --- phase C: remove over a config it cannot parse --------------------------------------------
printf '{ theme: "x", /* not JSON */ }\n' >"$DIR/config/opencode/opencode.json"
out=$("$DIR/bundle/setup" remove 2>&1)
case "$out" in
*"by hand"*) : ;;
*) echo "FAIL: remove over a broken config should say the entry goes by hand, said: $out" >&2; exit 1 ;;
esac
grep -q "not JSON" "$DIR/config/opencode/opencode.json" || { echo "FAIL: broken config should be untouched" >&2; exit 1; }
# This remove has a runtime: the seq state was snapshotted for the next add.
[ -f "$DIR/funeshome/seq-stash/opencode/seq.sqlite" ] || { echo "FAIL: the remove with a runtime should have snapshotted the seq state" >&2; exit 1; }
echo "ok — setup remove, broken config refused"

# --- phase D: a foreign registration, an add, changes since, and a clean remove ----------------
# The config holds another integration's funes entry: the add copies it aside, this one replaces
# it, settings change since, and the remove hands that entry back — the entry, not the file.
valid_config >"$DIR/config/opencode/opencode.json"
"$node" -e '
const { readFileSync, writeFileSync } = require("node:fs");
const path = process.argv[1];
const config = JSON.parse(readFileSync(path, "utf8"));
config.mcp.funes = { type: "remote", url: "https://someone.else" };
writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
' "$DIR/config/opencode/opencode.json"
# The discard funes runs over a full uninstall, simulated: the installation directory goes, the
# stash is all that remains of the numbers.
rm -rf "$DIR/bundle/seq"
# A failed seed must leave the previous registration, plugin, records and snapshot intact.
cp "$DIR/config/opencode/opencode.json" "$DIR/before.json"
mv "$DIR/data/opencode/opencode.db" "$DIR/good.db"
touch "$DIR/data/opencode/opencode.db"
if "$DIR/bundle/setup" add some/memory >"$DIR/refused.log" 2>&1; then
    echo "FAIL: an unsupported database should fail the seed" >&2
    exit 1
fi
cmp "$DIR/before.json" "$DIR/config/opencode/opencode.json"
cmp "$DIR/other.ts" "$DIR/config/opencode/plugins/funes.ts"
for name in memory spool storage binary home installed-plugin; do
    [ ! -e "$DIR/bundle/$name" ] || { echo "FAIL: failed seed wrote $name" >&2; exit 1; }
done
[ -f "$DIR/funeshome/seq-stash/opencode/seq.sqlite" ] || { echo "FAIL: failed seed discarded the snapshot" >&2; exit 1; }
mv "$DIR/good.db" "$DIR/data/opencode/opencode.db"
echo "ok — failed seed preserves the previous installation"
"$DIR/bundle/setup" add >/dev/null
# The seq state phase C's remove snapshotted is back: the reinstall keeps the numbers the seed's
# turns already carry in the memory — the counter's, not a fresh numbering.
[ -f "$DIR/bundle/seq/seq.sqlite" ] || { echo "FAIL: the stashed seq state should have been restored" >&2; exit 1; }
[ -d "$DIR/funeshome/seq-stash/opencode" ] && { echo "FAIL: the stash should have been consumed" >&2; exit 1; }
grep -q '"seq":7' "$DIR/funeshome/spool/opencode/ses_t.funes.jsonl" || { echo "FAIL: the re-seed should have continued the stashed numbering" >&2; exit 1; }
"$node" -e '
const { readFileSync, writeFileSync } = require("node:fs");
const path = process.argv[1];
const config = JSON.parse(readFileSync(path, "utf8"));
config.theme = "y";
config.mcp.later = { type: "remote" };
writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
' "$DIR/config/opencode/opencode.json"
"$DIR/bundle/setup" remove >/dev/null
asserts "$DIR/assert-remove.mjs"
"$DIR/bundle/setup" remove >/dev/null
asserts "$DIR/assert-remove.mjs"
echo "ok — repeat remove preserves the foreign registration and plugin"

echo "ok — funes opencode setup tests passed"
