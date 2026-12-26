# RFC: awk next in record actions

Tracking: [#118](https://github.com/20000419/fauxnix/issues/118), awk control flow
follow-up to [#258](https://github.com/20000419/fauxnix/issues/258).

## Why

Agents filtering logs or sectioned files use `/pattern/ { next } { print }`.
Guarding just the current action with an if does not skip later rules.

## Contract

Accept a standalone `next` in a record action. Continue the labeled input
loop, even from a nested if, while or for. Keep earlier output and variable
updates, advance NR normally, and still run END. Reject next in BEGIN or
END at translation time, including inside nested statements.

## Non-goals

No nextfile, changes to file loading, or new shell control statements.

## Tests

Check statement boundaries and invalid contexts at translation time.
Compare skipped rules, nested loops, NR and END with Git Bash awk on Windows.
