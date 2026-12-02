// Unit tests for script_file_run.ts -- pure text in, a path out. Run with:
//   node --test --experimental-strip-types src/core/script_file_run.test.ts

import assert from "node:assert/strict";
import test from "node:test";

import { scriptFileRun } from "./script_file_run.ts";

const CWD = "/work/repo";
const HOME = "/home/someone";

test("ORCA-1291: the lead's watchers run a script file, whose path is read", () => {
  assert.equal(scriptFileRun("bash .claude/hooks/coordinator-sweep.sh 2>&1", CWD, HOME), "/work/repo/.claude/hooks/coordinator-sweep.sh");
  assert.equal(scriptFileRun("bash ~/orca/lead-watch/pr-queue-watch.sh 2>&1", CWD, HOME), "/home/someone/orca/lead-watch/pr-queue-watch.sh");
  assert.equal(scriptFileRun('bash "$HOME/orca/lead-watch/fleet-watch.sh"', CWD, HOME), "/home/someone/orca/lead-watch/fleet-watch.sh");
});

test("ORCA-1291: any shell, a system shell path, arguments and output thrown away still run the one file", () => {
  for (const [command, path] of [
    ["sh /opt/w.sh", "/opt/w.sh"],
    ["zsh ./w.sh --once", "/work/repo/w.sh"],
    ["/bin/bash w.sh", "/work/repo/w.sh"],
    ["/usr/bin/env bash w.sh", null],
    ["/opt/homebrew/bin/bash 'my w.sh' 2>/dev/null", "/work/repo/my w.sh"],
    ["bash w.sh >/dev/null 2>&1", "/work/repo/w.sh"],
    // A quoted `~` is literal: the shell runs ./~/w.sh.
    ["bash '~/w.sh'", "/work/repo/~/w.sh"],
  ] as const) {
    assert.equal(scriptFileRun(command, CWD, HOME), path, command);
  }
});

test("ORCA-1291: anything else is not read as one script file, so it is judged from its text as before", () => {
  for (const command of [
    "bash",
    "bash -c 'rm -rf x'",
    "bash -x w.sh",
    "bash -- w.sh",
    "bash w.sh && git push",
    "bash w.sh | tail -3",
    "bash w.sh; rm x",
    "bash w.sh &",
    "bash < w.sh",
    "bash w.sh > out.log",
    "bash $SCRIPT",
    "bash \"$DIR/w.sh\"",
    "bash $(which w.sh)",
    "bash w.sh $(rm -rf x)",
    "bash w.sh `rm -rf x`",
    "bash *.sh",
    "X=1 bash w.sh",
    "sudo bash w.sh",
    "python3 w.py",
    "./w.sh",
    "/opt/tools/bash w.sh",
    "bash w.sh <<'EOF'\nrm -rf x\nEOF",
    "bash 'w.sh",
    "bash .env",
    "bash ~/.npmrc",
  ]) {
    assert.equal(scriptFileRun(command, CWD, HOME), null, command);
  }
});
