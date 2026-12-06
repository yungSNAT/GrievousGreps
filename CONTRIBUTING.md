# Contributing

Report GrievousGreps bugs and request features in
[GitHub issues](https://github.com/yungSNAT/GrievousGreps/issues), using a
public repository to show the problem. For Trail-Code itself, use
[trailhq/Trail-Code](https://github.com/trailhq/Trail-Code). For a suspected
security vulnerability, follow [SECURITY.md](SECURITY.md) instead of opening an
issue.

## Pull requests

Propose changes as a pull request against `main`. A change lands on `main` only
when these checks from [ci.yml](.github/workflows/ci.yml) pass:
`test (ubuntu-latest, Node 22)`, `test (ubuntu-latest, Node 26)`,
`test (windows-latest, Node 26, part 1 of 2)`,
`test (windows-latest, Node 26, part 2 of 2)`, `gg-docs (ubuntu-latest)`,
`gg-docs (windows-latest)` and `Node 24 WASM regression`, with `changelog line`
from [changelog.yml](.github/workflows/changelog.yml). Windows on Node 22 runs
after the merge, on the push to `main`.

Run what CI runs before opening one, with Node 22.3 or later:

```bash
npm ci
npx tsc --noEmit -p tsconfig.json
npx tsc --noEmit -p viewer/tsconfig.json
npm test
node --test benchmark/test/tsc-truth.test.mjs
shellcheck -s sh install.sh scripts/test-install.sh
(cd rust/gg-install-tests && cargo test)
sh scripts/test-install.sh
```

New functionality and bug fixes come with automated tests in `test/`, run by
`npm test` in CI.

`rust/gg-docs`, the binary behind `trail docs`, has its own CI jobs,
`gg-docs (ubuntu-latest)` and `gg-docs (windows-latest)`. For a change there,
run in that folder:

```bash
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked --release
```

Then run `GG_DOCS_E2E=require node --import tsx --test test/docs-cli.test.ts`
from the repository root, which runs the docs commands on that build.

`rust/gg-bench`, the caller benchmark's runner and scorer, has its own CI jobs,
`gg-bench (ubuntu-latest)` and `gg-bench (windows-latest)`. For a change there,
run the same 4 `cargo` commands in that folder. Its tests start Node and git.

Use public repositories or fabricated fixtures only, never private code,
credentials or `.env` content.
