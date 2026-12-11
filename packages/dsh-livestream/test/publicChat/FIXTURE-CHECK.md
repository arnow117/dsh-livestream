# TEST_ONLY fixture checks

These checks use synthetic identities and loopback fixtures. Run them only inside
an independently enforced task-directory-only write and loopback-only network
sandbox. They do not authorize a real account, platform connection, installation,
or execution of the production helper or native registration asset.

After unpacking the candidate, rebuild from its `source` and `fixed-raw` into
`rebuilt` using the fixed Node/Go versions and offline dependencies. Generate
the sender manifest in that directory: its absolute paths bind it to this unpack.
The verification entry expects this layout:

```text
source/packages/dsh-livestream/node_modules/  fixed test/build dependencies
rebuilt/session-fixture.test                 go test -c test-only binary
rebuilt/sender/sender.mjs                    freshly rebuilt sender
rebuilt/sender/manifest.json                 freshly generated sender manifest
rebuilt/sender/node_modules/                 fixed sender runtime dependencies
rebuilt/plugin/                              freshly built plugin
rebuilt/sdk/node_modules/                    declared SDK and peer fixture
fixed-raw/                                   verified fixed raw export
test-prerequisites/synthetic-qr.png          synthetic QR fixture
```

With an absolute candidate path containing no whitespace, the single entry
supplies these paths and executes the selected 21-file Vitest suite with one
worker. It includes both healthy and corrupt real-loader cases:

```sh
node source/packages/dsh-livestream/test/publicChat/fixture-runner.cjs "$CANDIDATE" vitest
```

The same entry executes source and built at each viewport in four sequential
single-target browser runs, with one worker and no retries:

```sh
node source/packages/dsh-livestream/test/publicChat/fixture-runner.cjs "$CANDIDATE" e2e "$HEADLESS_SHELL"
```

`HEADLESS_SHELL` must be the fixed headless-shell 157 binary whose hash is
checked by the existing E2E configuration. The browser's `--no-sandbox` flags
are used only inside the external OS isolation above; they are not a production
browser security configuration. The runner starts child processes with a fixed
PATH and task-local temporary/home paths, and preloads the Node guard. A missing
final counter or unjoined fixture is unknown, never a zero count. The E2E cache
is read-only and strict; no model or TTS calls are part of this test selection.
