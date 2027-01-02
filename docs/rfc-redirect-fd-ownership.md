# RFC: per-stage redirection ownership

Follow-up to [#131](https://github.com/20000419/fauxnix/issues/131) item 2.
Foundational contracts (#129 host, #130 CommandSpec) have landed; this is the
focused implementation RFC the audit asked for.

## Why

Applying one segment-level redirect list to the whole pipeline can send the
right bytes to the wrong command or file.

Two independently reproduced failures (fixed in #147):

| Command | bash | fauxnix before #147 |
|---|---|---|
| `echo hi >/dev/null` | no output | prints `hi` (`devNull` is set and never applied) |
| `printf x \| cat < README.md \| head -1` | first line of README | `x` (`<` is fed to stage 0) |

A correct model is bash's: each pipeline stage owns its fds. A stdin redirect
on a middle stage **replaces** the pipe, it does not move to the first stage.
`>/dev/null` discards that stage's stdout; for a one-command segment that is
the caller's stdout.

#147 applied last-stage output and per-stage `<`. That made a previously
accidental identity-pipe look wrong (`echo hi >f | cat` truncated `f` empty
and printed `hi`). C-6 first slice (#157): **fail loud** at translate time
for non-last `>` `>>` `&>` `&>>` (#175). A non-last stage now owns its
stderr discard and merge operations directly.

## Contract

- These ownership rules apply to [expanded targets and nested commands](rfc-redirect-input-fidelity.md) at the point of execution.
- Prep walks file redirects left-to-right (failed earlier `>` must not
  truncate a later file). Missing `<` targets still fail before the command.
- **Output apply** is local to each stage. A final `2>`, `2>>`, `2>&1` or
  combined redirect cannot capture diagnostics from an earlier stage. If
  upstream stderr still goes to the caller, prepare the final descriptors
  in the shell before execution, then switch stderr on entry to the last
  stage. The executor cannot separate the streams after capture.
- **Stdin feed** (`FAUXNIX_STDIN_FILE`) uses the **first** stage's `<` only.
- A non-first stage with `< file` or `<<EOF` reads its own input instead of
  the pipe (the previous stage still runs). The last heredoc wins. Combining
  a heredoc and a file on the same stage fails before execution.
- `< /dev/null` on any stage is empty input. `>/dev/null` / `&>/dev/null` on
  the last stage discards captured stdout (and stderr for `&>`).
- Successive stdout redirects last-win: `>/dev/null >file` writes the command
  output to `file`; `>file >/dev/null` truncates `file` and discards output.
  `2>/dev/null` must not undo a prior `>/dev/null`.
- Before a pipe, `2>/dev/null` discards that stage's diagnostics and `2>&1`
  sends them to the next stage. The last of those two redirects wins.
  Put `< file` first; input setup errors happen before the stage runs.
- For a native command with `2>&1`, the child inherits one shared output
  handle so stdout and stderr writes retain their order. The host restores its
  handles immediately after launch. Pipeline stages still buffer text before
  the next command consumes it.
- Non-last file redirects (`>`, `>>`, `2>file`, `2>>`, `&>`, `&>>`) and
  `1>&2` still fail at translation time.

## Non-goals

- Process substitution, `n>` for fds other than 1/2.
- Job-object / Linux hosts.
- Version bump / npm publish.

## Tests

- `echo hi >/dev/null` → empty stdout, no `NUL` file in cwd.
- `echo hi >/dev/null > lastwins.txt` → file contains `hi`.
- `cat missing.txt &>/dev/null` → empty stderr.
- `printf x | cat < fruits.txt | head -1` → `apple`.
- `printf x | cat <<EOF > result` writes the heredoc body, not `x`.
- `cat missing | cat 2>/dev/null` still reports the first stage's error.
- `cat missing | cat other 2>err` sends only the second error to `err`.
- Existing `> >> 2>/dev/null 2>&1` and failed-`>` order tests stay green.
- `echo hi >f | cat` → translate-time `FauxnixParseError` (C-6 first slice).
- `cat missing 2>&1 | grep missing` → diagnostic on stdout, status 0.
- `cat missing 2>/dev/null | grep missing` → no output, status 1.
- `cat missing 2>e | cat`, `2>>` and `1>&2` on any non-last stage →
  operation-specific translate-time `FauxnixParseError`.
- `echo hi >f` and last-stage `echo hi | cat >f` still write.
- Last-stage `2>` `2>>` `2>&1` `1>&2` still execute and match Git Bash.
