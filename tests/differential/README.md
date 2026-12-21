# Debugger differential test

From the repository root, with Node.js 22+ and `wat2wasm` on `PATH`:

```sh
npm install --prefix tests/differential --no-package-lock --ignore-scripts
node tests/differential/run.cjs /path/to/v0.8.2/wdcli /path/to/refactor/wdcli
```

If you're already in `tests/differential/`, use paths relative to that directory:

```sh
npm install --no-package-lock --ignore-scripts
node run.cjs ./wdcli /path/to/refactor/wdcli
```

In this example, `./wdcli` is the release executable.

Use separate emulator builds (`cmake -DBUILD_EMULATOR=ON`), one from the `v0.8.2`
tag and one from the refactor revision under test. `WAT2WASM` can override the
compiler path. The runner compiles the three fixtures once and runs the same
debugger commands over TCP against both binaries. Latch supplies only the
protobuf codec and framer.

The runner detects each executable's protocol in a separate session. Pass the
same executable twice for a control run: all four scenarios should match.

Each phase must emit the same notifications in the same order. Checkpoint and
snapshot payloads are compared in the release's representation, including
instruction counts, PC, primitive words, selected state, and memory contents.
The comparator translates wire formats, omits protobuf-only snapshot fields
that have no release equivalent (`state`, `functions`, `locals`), and ignores
the release's `Interrupt:` command echo. A successful protobuf breakpoint
acknowledgement corresponds to the release's `BP <address>!`; the later
breakpoint hit must still report the same address. Extra notifications and
checkpoint changes fail the comparison. Snapshot requests at stopped boundaries
mark the end of phases so late notifications are included in the comparison.

A mismatch exits with status 1.
