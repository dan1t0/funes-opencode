# funes's OpenCode integration on Windows: the same wiring `setup` does on Linux and macOS, in
# Windows PowerShell 5.1. funes hands it its paths spelled with `/`; everything here re-spells them
# for the platform. The data and config directories follow the XDG resolution OpenCode applies on
# every platform: `%XDG_DATA_HOME%` / `%XDG_CONFIG_HOME%` when set, else `~/.local/share` and
# `~/.config/opencode`.
$ErrorActionPreference = "Stop"

$Here = $PSScriptRoot

# The minimum funes the turns format this bundle writes needs.
$MinFunes = "1.15.0"

# Records and files written for the JS runtimes, which read UTF-8: PowerShell 5.1's Set-Content
# defaults to ANSI, and a BOM would trip JSON.parse.
function WriteText([string]$Path, [string]$Value) {
    [System.IO.File]::WriteAllText($Path, $Value, (New-Object System.Text.UTF8Encoding $false))
}

function SpoolDir {
    $Home_ = if ($env:FUNES_HOME) { $env:FUNES_HOME } else { Join-Path $HOME ".funes" }
    $Id = if ($env:FUNES_AGENT_ID) { $env:FUNES_AGENT_ID } else { "opencode" }
    return Join-Path (Join-Path $Home_ "spool") $Id
}

# Where the seq state is stashed across a full uninstall: funes's discard deletes the installation
# directory, `seq\` included, so the numbers the memory's turns already took are kept here and the
# next add puts them back.
function SeqStash {
    $Home_ = if ($env:FUNES_HOME) { $env:FUNES_HOME } else { Join-Path $HOME ".funes" }
    $Id = if ($env:FUNES_AGENT_ID) { $env:FUNES_AGENT_ID } else { "opencode" }
    return Join-Path (Join-Path $Home_ "seq-stash") $Id
}

function DataDir {
    if ($env:XDG_DATA_HOME) { return $env:XDG_DATA_HOME }
    return Join-Path $HOME ".local\share"
}

function ConfigDir {
    if ($env:XDG_CONFIG_HOME) { return (Join-Path $env:XDG_CONFIG_HOME "opencode") }
    return (Join-Path $HOME ".config\opencode")
}

# The first JS runtime on PATH: bun, then node (22.13+), then deno.
function JsRuntime {
    foreach ($js in @("bun", "node", "deno")) {
        $cmd = Get-Command $js -ErrorAction SilentlyContinue
        if ($cmd) { return $cmd.Source }
    }
    return $null
}

function RunJs([string]$Script, [string[]]$JsArgs) {
    $js = JsRuntime
    if (-not $js) { throw "no JS runtime on PATH (bun, node or deno)" }
    # PowerShell 5.1 has no Split-Path -LeafBase (6.0+).
    $name = [System.IO.Path]::GetFileNameWithoutExtension($js)
    if ($name -eq "deno") { & $js run --allow-all $Script @JsArgs }
    else { & $js $Script @JsArgs }
    if ($LASTEXITCODE -ne 0) { throw "$Script exited $($LASTEXITCODE)" }
}

function FunesVersion {
    $funes = if ($env:FUNES_BIN) { $env:FUNES_BIN } else { "funes" }
    $cmd = Get-Command $funes -ErrorAction SilentlyContinue
    if (-not $cmd) {
        $fallback = Join-Path $HOME ".local\bin\funes.exe"
        if (Test-Path $fallback) { $funes = $fallback } else { return "" }
    }
    $out = & $funes --version 2>$null | Out-String
    if ($out -match "(\d+(\.\d+)+)") { return $Matches[1] }
    return ""
}

function Older([string]$A, [string]$B) {
    $ax = $A.Split("."); $bx = $B.Split(".")
    for ($i = 0; $i -lt 3; $i++) {
        $av = [int]$ax[$i]; $bv = [int]$bx[$i]
        if ($av -lt $bv) { return $true }
        if ($av -gt $bv) { return $false }
    }
    return $false
}

function FunesCommand {
    if ($env:FUNES_BIN) {
        $cmd = Get-Command $env:FUNES_BIN -ErrorAction SilentlyContinue
        if ($cmd) { return $cmd.Source }
    }
    $cmd = Get-Command funes -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return (Join-Path $HOME ".local\bin\funes.exe")
}

# Compare against the installed bytes, or on upgrade from 0.1.0 its known file and spool record.
function OwnsPlugin([string]$Path) {
    $record = Join-Path $Here "installed-plugin"
    $hash = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
    if (Test-Path $record) { return $hash -eq (Get-FileHash -LiteralPath $record -Algorithm SHA256).Hash }
    return (Test-Path (Join-Path $Here "spool")) -and $hash -eq "9ae7839f18efa71e4212a537b0368f274905d076af07d9623d32354cfe92f6e8"
}

$Action = $args[0]
if ($Action -eq "add") {
    # Refuse before touching anything rather than convert sessions into turns funes would refuse.
    # A funes that reports no version is let through. Only the install checks: an uninstall must
    # work with whatever binary is at hand.
    $found = FunesVersion
    if ($found -and (Older $found $MinFunes)) {
        throw "funes $found is too old for this integration: its turns need funes $MinFunes or newer. Run ``funes update``, then ``funes add opencode`` again."
    }

    $Memory = if ($args.Count -gt 1) { $args[1] } else { "" }
    $Db = Join-Path (Join-Path (DataDir) "opencode") "opencode.db"
    $ConfigDir_ = ConfigDir
    $PluginDir = Join-Path $ConfigDir_ "plugins"
    $Plugin = Join-Path $PluginDir "funes.ts"
    $Config = Join-Path $ConfigDir_ "opencode.json"

    $Foreign = (Test-Path $Plugin) -and -not (OwnsPlugin $Plugin)
    if ($Foreign -and (Test-Path "$Plugin.pre-funes")) {
        throw "cannot replace $Plugin because a previous backup already exists at $Plugin.pre-funes"
    }

    # Stage the seed before editing OpenCode or changing a running worker's records. The
    # spool record's mtime is the first sweep's lower bound, so take it before the conversion.
    $Spool = SpoolDir
    $stash = SeqStash
    $Stage = Join-Path (Split-Path (Split-Path $Spool)) (".opencode-seed-" + [Guid]::NewGuid())
    New-Item -ItemType Directory -Path $Stage -Force | Out-Null
    try {
        WriteText (Join-Path $Stage "spool") $Spool
        if (-not (Test-Path (Join-Path $Here "seq\seq.sqlite")) -and (Test-Path (Join-Path $stash "seq.sqlite"))) {
            New-Item -ItemType Directory -Force -Path (Join-Path $Here "seq") | Out-Null
            Copy-Item (Join-Path $stash "seq.sqlite") (Join-Path $Here "seq")
        }
        if (Test-Path $Db) {
            RunJs (Join-Path $Here "convert.mjs") @($Db, $Stage, "--state", (Join-Path $Here "seq")) | Out-Null
        }

        # Both the worker and the MCP server use this binary, including on GUI launches.
        $Binary = FunesCommand
        $cfgArgs = @("add", $Config, $Binary)
        if ($Memory) { $cfgArgs += "--memory=$Memory" }
        if ($env:FUNES_HOME) { $cfgArgs += "--home=$($env:FUNES_HOME)" }
        RunJs (Join-Path $Here "scripts\config.mjs") $cfgArgs | Out-Null

        New-Item -ItemType Directory -Force -Path $Spool | Out-Null
        Get-ChildItem -Path $Stage -Filter "*.funes.jsonl" -File | Move-Item -Destination $Spool -Force
        Copy-Item -Force (Join-Path $Stage "spool") (Join-Path $Here "spool")
    } finally {
        Remove-Item -Recurse -Force $Stage
    }
    if ($Memory) { WriteText (Join-Path $Here "memory") $Memory }
    else { Remove-Item -Force (Join-Path $Here "memory") -ErrorAction SilentlyContinue }
    WriteText (Join-Path $Here "binary") $Binary
    WriteText (Join-Path $Here "storage") $Db
    if ($env:FUNES_HOME) { WriteText (Join-Path $Here "home") $env:FUNES_HOME }
    else { Remove-Item -Force (Join-Path $Here "home") -ErrorAction SilentlyContinue }

    New-Item -ItemType Directory -Force -Path $PluginDir | Out-Null
    if ($Foreign) {
        Move-Item $Plugin "$Plugin.pre-funes"
        Write-Warning "an existing $Plugin was not funes's - kept aside at $Plugin.pre-funes"
    }
    Copy-Item -Force (Join-Path $Here "plugin\funes.ts") $Plugin
    Copy-Item -Force (Join-Path $Here "plugin\funes.ts") (Join-Path $Here "installed-plugin")
    if (Test-Path $stash) { Remove-Item -Recurse -Force $stash }

    Write-Output "installed funes into OpenCode - recall over MCP, per-turn indexing, and the plugin at $Plugin (restart OpenCode if it's running)."
}
elseif ($Action -eq "remove") {
    # The seq state is stashed before it goes: funes's discard deletes this directory, and the
    # numbers the memory's turns took must outlive a full uninstall.
    if (Test-Path (Join-Path $Here "seq\seq.sqlite")) {
        $stash = SeqStash
        # A consistent snapshot: a detached worker may be writing, and copying the database and
        # its journals file by file is not one instant. VACUUM INTO writes the committed state,
        # whole. No runtime to ask, or a snapshot that will not come: the numbers do not ride
        # along — the next add renumbers — and the removal says so.
        if (Test-Path $stash) { Remove-Item -Recurse -Force $stash }
        New-Item -ItemType Directory -Force -Path $stash | Out-Null
        $snapshot = Join-Path $Here "scripts\seq-snapshot.mjs"
        $stashed = $false
        if ((JsRuntime) -and (Test-Path $snapshot)) {
            try {
                RunJs $snapshot @((Join-Path $Here "seq\seq.sqlite"), (Join-Path $stash "seq.sqlite")) | Out-Null
                $stashed = $true
            } catch {}
        }
        if (-not $stashed) {
            Remove-Item -Recurse -Force $stash -ErrorAction SilentlyContinue
            Write-Warning "the seq state could not be snapshotted - a reinstall renumbers the sessions it served"
        }
    }
    Remove-Item -Recurse -Force (SpoolDir) -ErrorAction SilentlyContinue
    foreach ($name in @("swept", "pushed")) {
        Remove-Item -Force (Join-Path $Here "scripts\$name") -ErrorAction SilentlyContinue
    }

    $ConfigDir_ = ConfigDir
    $Plugin = Join-Path $ConfigDir_ "plugins\funes.ts"
    # A changed plugin and its backup are the user's to reconcile.
    if ((Test-Path $Plugin) -and (OwnsPlugin $Plugin)) {
        if (Test-Path "$Plugin.pre-funes") { Move-Item -Force "$Plugin.pre-funes" $Plugin }
        else { Remove-Item -Force $Plugin }
    }
    foreach ($name in @("memory", "spool", "storage", "home", "binary", "installed-plugin")) {
        Remove-Item -Force (Join-Path $Here $name) -ErrorAction SilentlyContinue
    }
    $Config = Join-Path $ConfigDir_ "opencode.json"
    $dropped = "the plugin and the extracted files"
    if (Test-Path $Config) {
        if (JsRuntime) {
            try { RunJs (Join-Path $Here "scripts\config.mjs") @("remove", $Config) | Out-Null }
            catch { $dropped = "the plugin and the extracted files - the MCP entry in $Config could not be edited ($_); remove its ``funes`` entry by hand" }
        }
        else {
            $dropped = "the plugin and the extracted files - no JS runtime on PATH to edit $Config; remove its ``funes`` MCP entry by hand"
        }
    }
    Write-Output "removed funes from OpenCode - $dropped."
}
else {
    [Console]::Error.WriteLine("usage: setup.ps1 add [MEMORY] | setup.ps1 remove")
    exit 2
}
