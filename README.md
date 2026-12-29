# Funes for OpenCode

This standalone plugin gives OpenCode access to your [Funes](https://github.com/huggingface/funes) memory over MCP.
It imports existing conversations and indexes new turns when OpenCode finishes a run.
It works with the standard Funes binary. All runtime files are in [opencode/](opencode/).

## Install

1. Install [Funes](https://github.com/huggingface/funes#get-funes) 1.15.0 or newer and a supported [JavaScript runtime](#compatibility).
2. Run these commands in a terminal. Review the publisher and setup path when Funes asks for confirmation.

   ```bash
   git clone https://github.com/dan1t0/funes-opencode.git
   funes add opencode --from ./funes-opencode/opencode
   funes index --harness opencode --yes
   ```

3. Restart OpenCode so it loads the plugin. Open a new session and ask it to recall a phrase from an earlier conversation using Funes.

The first install needs `--from` because this bundle is distributed separately from the official catalog.
On an existing installation, `funes add opencode` runs the installed copy again.
To update it, pull this checkout and repeat the command with `--from`. If you installed the
previous bundle from the same publisher, this also moves you to the standalone version in place.
If another publisher's bundle already owns the same id, review that installation before using
`funes remove opencode` to switch publishers.

**Where your data goes.** The integration follows the host's Funes binding. With a local memory,
conversations stay local. If you have bound Funes to a remote memory, the worker can publish to
it on startup and periodically after turns. This includes reasoning and tool input and output.
Check `funes status` before installing. [Binding a memory](https://github.com/huggingface/funes/blob/main/docs/add.md#binding-a-memory)
affects every installed agent.

## Verify

Replace the quoted text with a phrase from a previous OpenCode prompt.

```bash
funes recall --memory local --harness opencode --oneline -k 1 --candidates 1 "a phrase from an earlier prompt"
```

For a new installation with no conversations yet, finish one OpenCode turn first.
Funes limits the first automatic index and can skip it when you already have a memory.
The explicit index command above processes the full backlog.
For troubleshooting, check `~/.funes/agents/opencode/scripts/funes-sync.log`.
An `index[opencode]: ok` line after a `convert:` line confirms the worker ran for a session.

## Compatibility

- **OpenCode v2.** Tested end to end on macOS with OpenCode 2.6.7 and Funes 1.15.0.
  Requires `session_v2` and either `session_message` or the earlier `message` and `part` tables.
  Both inline assistant content and separate `session_part` rows are supported.
  The converter also handles upgraded databases where both generations coexist.
- **JavaScript.** Install Bun, Node.js 22.13+ or Deno with `node:sqlite` support on your PATH.
  The worker prefers Bun. The standalone OpenCode binary by itself cannot run these scripts.
- **Platforms.** The installer and converter tests passed on macOS and in Linux containers
  (Alpine and Debian). The PowerShell installer was tested on macOS. Native Windows remains unverified.

## How it works

The installer registers `funes mcp` in `~/.config/opencode/opencode.json`. OpenCode discovers
the read tools directly from that server. A sibling `opencode.jsonc` is left alone. An existing
`opencode.json` must be valid JSON. The installer respects `XDG_CONFIG_HOME` and `XDG_DATA_HOME`.

The plugin at `~/.config/opencode/plugins/funes.ts` launches a detached worker on startup and on
session completion, failure, interruption or idle. It reads OpenCode's SQLite store
(`~/.local/share/opencode/opencode.db`), converts the named session and any changes since the last
sweep into [Funes turns](https://github.com/huggingface/funes/blob/main/docs/funes-jsonl.md), then runs `funes index --harness opencode`.
The next sweep picks up changes from missed events.

The worker writes one file per session under `$FUNES_HOME/spool/opencode` (default
`~/.funes/spool/opencode`). Funes drains these files after indexing. A separate SQLite database
assigns stable turn numbers, including when a message finishes late. The converter keeps the
original block order for messages that appear in both schemas. Already indexed positions are
append-only, so subsequent edits and deletions in OpenCode do not rewrite your memory.

## Remove

Run `funes remove opencode` and restart OpenCode. Removal restores a previous MCP registration
and plugin when the installed copies are still in place. It removes the spool and leaves indexed
history in Funes. A snapshot of the sequence database under `$FUNES_HOME/seq-stash/opencode`
preserves numbering across reinstalls. If the snapshot fails, the installer warns that a later
install can renumber turns. Keep a JavaScript runtime on PATH for the snapshot and config edit.

## Tests

From the repository root, run the following commands. The tests use temporary stores and configuration.

```bash
cd opencode
sh test/run.sh
sh test/setup.sh
SETUP_PWSH=1 sh test/setup.sh  # optional, requires pwsh
```

The tests cover fresh and upgraded stores, streaming and tool results, concurrent conversions,
failed writes, per-turn indexing, config permissions, and plugin restoration.

## Support

[Open an issue in dan1t0/funes-opencode](https://github.com/dan1t0/funes-opencode/issues) with your OS, OpenCode,
Funes and runtime versions and the smallest sanitized example that reproduces the problem.
Keep private prompts, credentials and database files out of the report.

## Credits

The installer and worker adapt the [Funes integration for pi](https://github.com/huggingface/funes-integrations/tree/main/pi)
to OpenCode's events and SQLite storage. See the [Apache 2.0 license](LICENSE).
