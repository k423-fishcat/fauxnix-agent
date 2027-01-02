# RFC: execute redirects where their command runs

## Why

Dropping an expansion from a filename can overwrite a different file. A
branch must not report a successful write when it only printed to stdout.
Reading stdin as lines also loses CRLF and the final newline.

## Contract

- Preserve literal and escaped text. Expand ordinary shell variables in
  file targets at execution, before opening the file. Reject unsupported
  target expressions rather than turning them into partial paths.
- Prepare a nested redirect only when its command runs. Restore the
  surrounding streams on success or failure. Keep left-to-right descriptor
  semantics, including discard, append and stderr duplication.
- Preserve the exact text of redirected input for byte-sensitive consumers.
  A native child that stops reading early still owns its exit status.
- Count file line feeds as bytes. Byte slices use file bytes or UTF-8
  pipeline bytes; the shell result remains text, not a binary transport.
- Multi-argument CLI calls keep empty arguments. Codex launcher upgrades
  must not consume neighboring settings or service tables.

## Tests

Exercise skipped branches, setup failures, quoted and dynamic filenames,
CRLF, multibyte text and early readers on Windows. Check the resulting
files and argv, not just translated source. Compare large file counts
and warm-session timings against the previous engine.
