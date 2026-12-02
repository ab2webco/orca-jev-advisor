// ORCA-1291: a command that runs one script file, so Jev can read the script.
//
// On every lead start, `bash .claude/hooks/coordinator-sweep.sh 2>&1` and two
// other read-only watchers were advised against as impossible to undo: Jev
// read only the words `bash <file>`, never what the file does. The gate now
// hands Jev the script's text beside the command (decisions.ts's
// buildActionGateState, `scriptFile`). This module only says which file one
// command runs. It answers null for anything else, which keeps the command
// judged from its text alone, as before:
//   - more than one command (`;`, `&&`, `|`, `&`, a newline), a heredoc, an
//     input redirect, an output redirect to anything but /dev/null or a
//     descriptor (that write is the command's own, not the script's);
//   - a shell option before the file (`-c` runs text, `-s` reads stdin);
//   - an assignment or a wrapper before the shell, a shell outside the
//     system directories, a file named by a variable, a glob or a substitution;
//   - a file whose name says it may hold a secret (secret_paths.ts): `bash .env`
//     is never read, so its text never leaves the machine.
import { isAbsolute, resolve } from "node:path";

import { splitOnCommandSeparators } from "./git_discard.ts";
import { secretPathKind } from "./secret_paths.ts";
import { hasExpansion, quotingUnreadable, rawWords, wordText } from "./shell_words.ts";

/** The most of a script the gate reads for Jev: the size of the whole state Jev accepts (jev_state_cap.ts). */
export const SCRIPT_FILE_MAX_BYTES = 16_000;

const SHELL = /^(?:\/(?:usr\/(?:local\/)?)?bin\/|\/opt\/homebrew\/bin\/)?(?:ba|z|k|da)?sh$/;

/** Output thrown away or sent to another descriptor: `2>&1`, `>/dev/null`, `2> /dev/null` once joined. */
const DISCARD = /^(?:\d?>&\d|&?\d?>>?\/dev\/null)$/;

/** The file's raw rest after `~` or `$HOME` (also double-quoted), or null. */
function homeRest(raw: string): string | null {
  if (raw.startsWith("~/")) return raw.slice(1);
  for (const prefix of ['"${HOME}', '"$HOME', "${HOME}", "$HOME"]) {
    if (raw.startsWith(prefix) && raw.slice(prefix.length).startsWith("/")) return `${prefix.startsWith('"') ? '"' : ""}${raw.slice(prefix.length)}`;
  }
  return null;
}

/** The absolute path of the one script file `command` runs with a shell, from `cwd`; null when it is not that shape. */
export function scriptFileRun(command: string, cwd: string, home: string): string | null {
  if (quotingUnreadable(command) || /[\n`<]|\$\(/.test(command) || splitOnCommandSeparators(command).length !== 1) return null;
  const words = [...rawWords(command)];
  while (words.length > 2 && DISCARD.test(words.at(-1) ?? "")) words.pop();
  const [shell, file, ...args] = words;
  if (shell === undefined || file === undefined || !SHELL.test(shell)) return null;
  if (args.some((raw) => /[<>&]/.test(raw))) return null;
  const rest = homeRest(file);
  const body = rest ?? file;
  if (hasExpansion(body)) return null;
  const text = wordText(body);
  if (text.length === 0 || text.startsWith("-") || /[*?[\]]/.test(text)) return null;
  const path = rest !== null ? resolve(home, `.${text}`) : isAbsolute(text) ? resolve(text) : resolve(cwd, text);
  return secretPathKind(path) === null ? path : null;
}
