import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// FUNES_BIN, the installed binary, then PATH and common install directories (an agent can run
// with a minimal PATH, launched from an IDE). A relative PATH entry names a directory of the project
// OpenCode runs in, so it is skipped. Windows lets an entry be quoted.
export function findFunes(installed) {
  const windows = process.platform === "win32";
  const bin = process.env.FUNES_BIN;
  if (bin) return bin;
  if (installed && isAbsolute(installed) && executable(installed)) return installed;
  const home = homedir();
  const dirs = (process.env.PATH ?? "")
    .split(delimiter)
    .map((dir) => (windows ? dir.replace(/^"(.*)"$/, "$1") : dir))
    .filter((dir) => isAbsolute(dir));
  dirs.push(join(home, ".local", "bin"));
  if (!windows) dirs.push("/opt/homebrew/bin", "/usr/local/bin", join(home, "go", "bin"), "/usr/bin", "/bin");
  return dirs.map((dir) => join(dir, windows ? "funes.exe" : "funes")).find(executable);
}
