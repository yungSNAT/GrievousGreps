# Changelog

## Unreleased

### Fixed

- **`install.sh` refuses a release archive without `bin/gg-docs`** before replacing anything, so the previous install keeps working; `trail docs` would have refused to run. Its tests now cover setgid files and sticky folders as well as setuid files.
- **A release tag no longer adds archives to a release that is already published.** The release workflow uploads only to the tag's draft release, or creates a draft, and its dry run on a pull request now follows every file the archives are built from.

## GrievousGreps 0.28.0+gg

Built on Trail-Code 0.28.0. Sections below this one are upstream's.

### Added

- **Release archives with the `gg-docs` binary.** A `v*` tag builds one `grievousgreps-<target>.tar.gz` for each of Linux x86_64 and aarch64 (static musl), macOS x86_64 and Apple silicon, and Windows x86_64, each holding the Node bundle and `bin/gg-docs` from the same commit, and uploads them with `SHA256SUMS`, build provenance and SBOM attestations to the tag's release, or to a new draft release. `install.sh` now also requires each `gg-*` binary in an archive to report the same version as `trail` before it replaces anything, keeps file times when it copies the bundle (so the installed `trail --version` still names its commit), extracts every archive as the installing user with no set-id or group or world write bits and refuses setuid, setgid or sticky entries, and builds `gg-docs` in a source install when `cargo` is available. `trail docs` finds `gg-docs` through one lookup: `TRAIL_DOCS_BIN` (an absolute path), else `bin/gg-docs` in its own install, which must report `trail`'s version, commit included; `rust/gg-docs/prebuilt/` and `rust/gg-docs/target/release/` are no longer searched, and in a checkout `npm run build:native` builds it into `bin/`. macOS binaries are not notarised and the Windows binary is not signed.
- **`trail gate` checks path-glob architecture rules against the wiring graph, with a baseline ratchet.** Rules in `trail.gate.json` (`{ rules: [{ name, from, to, relations?, allowConfidence? }] }`) match edges between repository paths. Definite edges (`extracted`, `lsp_resolved`, `lsp_dispatch`) fail by default; `likely` and `inferred` edges are reported separately as warnings unless the rule sets `allowConfidence`. Accepted violations live in `trail.gate.baseline.json` keyed by `(rule, sourceId, targetId)` without line numbers so edits above a symbol keep passing whilst symbol renames surface as new violations. `--update-baseline` writes the current failing violations, `--update-baseline --ratchet` removes only resolved entries without accepting new ones, `--format text|json|markdown` selects the report format, and a missing or stale graph exits 2 instead of rebuilding.
- **A `likely` edge grade between definite and `inferred`.** A link to another file that a receiver's stated type, an import path, a Rust crate or a base class found by its unique name picked is now `likely`, marked `[likely]` in `callers` text; a link by name alone stays `inferred`. In a judged sample of our own edges on 26 November 2026, 96 of 99 of the first kind were right against 13 of 48 of the second; the README gives the method. Only Python, TypeScript, JavaScript and Rust edges take the grade. In Python, TypeScript and JavaScript a receiver's type or a base class must be imported, through any re-exports, from the file that declares the target; a namesake imported from a package, or a global such as the platform's `Response` or `Error` where the repository declares its own, stays `inferred`. A call in a Rust macro body is at most `likely`. `--json` adds `confidence` to every `callers` hit and removes nothing: `inferred: true` stays on `likely` hits too, and means 'not proven'. `--provenance` can report `likely` as `weakestConfidence` and tags such hits `[INFERRED · likely]`. `blast` treats `likely` edges as leads, as it does `inferred` ones. `gg-query` reads, ranks and prints the grade the same way. The stored value is new, with no version bump: an older `trail` or `gg-query` reads `likely` as `inferred`, and a repository that commits its graph and runs `check` sees it out of date once, until it rebuilds.
- **`callers` lists production callers before test callers.** Each definition's hits now come in the order internal, test (a file under `test/`, `tests/`, `__tests__/` or `spec/`, or named `*.test.*`, `*.spec.*`, `*_test.*`, `test_*.py` or `conftest.py`), then external (an unresolved import). When more than one of these is present, each opens with a `[internal: 2]`-style line giving its hit count; a report with one scope looks as before, and `--provenance` keeps walk order. `--json` adds `scope` (`internal`, `test` or `external`) to every hit and removes nothing; `--provenance --json` keeps its own fields. The MCP `graft_trace_calls` tool and `gg-query` print the same.
- **Edge provenance, hub orientation, `Cargo.lock` dependency lookup and polyglot build audit.** `callers --provenance` (and MCP `graft_trace_calls` with `provenance: true`) tags every hit as `EXTRACTED` or `INFERRED` and rates multi-hop paths by their weakest hop whilst leaving default output unchanged. `hubs` (and MCP `graft_repo_map` with `mode: "hubs"`) surfaces top connected symbols by PageRank and walk-edge degree in compact, bounded output. `crate-source <crate>` resolves a Rust dependency's exact version from `Cargo.lock` to its local Cargo registry, git checkout or workspace path directory (read-only and fail-closed). `build` and `init` now report detected languages and warn about skipped or unindexed source-code extensions.
- **`ask --max-tokens` and `graft_find_code`'s `max_tokens` fit an answer to a token budget.** Ranking is unchanged. The top hit keeps its whole definition when it fits; later hits are folded to their signature and the lines that make calls, each elided run shown as `⋯ N lines`; a hit that no longer fits is listed by its pointer, and the rest are left out. A footer gives the estimated tokens used (4 ASCII characters a token and 1 for each other character, kept to 85% of the budget) and how many hits were folded, cut to pointers or left out. `--json` gains a `budget` field. Without the option, answers are as before.
- **Every answer says whether its graph is current.** Each MCP tool answer from a graph opens with `index: fresh`, or `index: stale (...)` with the reason and the number of files changed since the last build when the graph could not be brought up to date (a rebuild already in flight, a failed refresh, or refresh turned off). The CLI prints the stale line on stderr, and a query's `--json` object gains an `index` field. With `--no-refresh` or `GRAFT_NO_REFRESH`, a read-only check still decides the state; a graph with no build fingerprint is reported stale. When 2 installed versions share a repository's graph, the check uses the record of whichever built it last. The state covers the whole repository, whatever `--in` says.
- **Terraform blocks in the graph.** Each top-level `resource`, `data` and `module` block in a `.tf` file is a `resource` node named by its address (`aws_lambda_function.api`, `data.archive_file.api`, `module.net`, signature `terraform <kind> <type>`) with `references` edges to the blocks its expressions name in the same module, to a local module's `.tf` files, to the files a `source_dir`, `source_file` or `file()`-family path written as `"${path.module}/..."` reads, and an inferred edge to the compose service that builds an image it names as a plain string. No link, and a `trail build` report, for an indexed or splat reference, a reference to a block with `count` or `for_each`, a `dynamic` block, a module from a registry or Git or outside the repository, a path not written from `${path.module}`, an image named by an expression, an address declared in more than one file of a module and another state's outputs; reports stop at 20 for one file and count the rest. Not read: `.tf.json` files and attribute values.
- **Kustomize structure in the graph.** Each `kustomization.yaml`, `kustomization.yml` or `Kustomization` file is a `resource` node (`Kustomization <folder>` or `Component <folder>`) with `references` edges to the objects in the files it lists, the kustomizations in the folders it lists (`resources`, `bases`, `components`), the objects in the patch files it lists, and a name-only node for each `configMapGenerator` and `secretGenerator` entry. Names are not resolved: `namespace`, `namePrefix`, `nameSuffix`, `images`, generator name hashes and patches are not applied to references, which link objects as written, exactly as without the kustomization; `trail build` reports each kustomization that uses them. A remote, missing or outside include, an include listed twice, a cycle, a folder with two kustomization files, and the fields the graph does not follow (`helmCharts`, `generators`, `transformers`, `replacements`, `vars`, `crds`, `configurations`, `commonLabels`, `labels`) are reported too. Not read: generator values and patch contents.
- **Kustomize reports cover two more cases.** A listed patch file that exists but holds no objects is reported, and a file holding several YAML documents is reported as a kustomization of more than one document only when one of them reads as a kustomization.
- **A workload links to the Kustomize generator its reference names in a standalone leaf build.** In a `kustomize.config.k8s.io/v1beta1` `Kustomization` that uses only `apiVersion`, `kind`, `namespace`, `namePrefix`, `nameSuffix`, `resources`, `bases`, `configMapGenerator` and `secretGenerator`, lists only complete manifest files with regular-file paths inside its own folder (no `List`, empty namespaces, non-manifest documents, escaping symlinks or `internal.config.kubernetes.io/`/`config.kubernetes.io/` annotations), holds each object once with zero collisions anywhere in the build, and uses non-empty-named `create`/default generators with valid `literals` and existing regular local `files` only (no `options`, `envs` or `merge`/`replace`), a workload's ConfigMap or Secret reference (`envFrom`, `valueFrom`, volumes, projected sources, `imagePullSecrets`) links to the `configMapGenerator` or `secretGenerator` entry of that name as `kustomize build` on that folder renames it: only when that standalone build holds no other ConfigMap or Secret of the same name and namespace (none or an empty one reads as `default`; the kustomization's `namespace` replaces every object's) and that generator node id is not repeated across namespaces. Enclosing overlays can still rewrite references after accumulation. A link the graph already gave to a ConfigMap or Secret of that name elsewhere, as written, stays beside it. A colliding name or repeated generator node id is reported instead. Builds that include components, or folders other than such leaves, still link references as written.
- **A workload links to its overlay's Kustomize generator.** In a kustomization meeting the leaf rules above except that its `resources` or `bases` may also list folders holding such leaves, each once and none holding the overlay, a workload in a listed leaf or in its own files links to the overlay's `configMapGenerator` or `secretGenerator` entry its reference names, as `kustomize build` on the overlay renames it: only when the build holds no other generator or object of that kind, name and namespace (the overlay's `namespace` replaces every leaf's and object's). A `namePrefix` or `nameSuffix` on the overlay or a leaf changes no link, as Kustomize matches references by the names as written before it renames. A base's own generators keep their links. A name the build holds twice, whether in a base and the overlay or in 2 bases, and whether as written or as a leaf's prefix or suffix renames it, links nothing and is reported, as Kustomize refuses that build.
- **HTTP routes, and the Ingress paths that reach them.** A FastAPI, Flask, Express or Go `net/http` route whose full path its own file, or the files that import and mount its router, show is a `resource` node (`<METHODS> <path>`, origin `ast`) with a `references` edge to its handler when that is a named function, and each `Exact` or `Prefix` Ingress rule path has an inferred `references` edge to the routes it can match, by that framework's converters and wildcards, in the files its Service's image ships when one compose service builds that image. A mount whose import does not resolve to one router (a CommonJS module that forwards another's export without importing Express, or whose exports are set other than by plain top-level assignments; a Python name that the module it comes from binds more than once or can bind at run time), prefixes past the first 8 for one router, a Go mux handed to another file's function, a path that is not a plain string, a name bound more than once in its scope, a Go pattern with a host, a test file, an `ImplementationSpecific` path, an Ingress that rewrites paths and the default backend give no route link. Code that rewrites a module's names or exports from another module (`pkg.views.bp = x`, `sys.modules[...]`, `require.cache`, `module.parent.exports`) is not seen; in the module itself, reflective rewriting (`exec`, `eval`, `globals()`, `sys.modules`, `Function`) gives its names no route link.
- **Dockerfiles, compose files and Kubernetes manifests in the graph.** Each stage, compose service, volume and network, and each manifest object, is a `resource` node, linked by `references` edges to the source files a stage copies or a service bind-mounts, between stages, from a compose service to what it builds and depends on, from a workload to the ConfigMaps, Secrets, claims and service account it names, from a Service to the workloads its selector picks, from an Ingress to its Services, and, marked inferred, from a workload to the compose service that builds its image. `blast` and `callers --depth` above 1 walk from a symbol to the resources that ship its file; `callers` at depth 1 is unchanged. No environment value or ConfigMap or Secret data is stored, and `ask --source` does not inline deployment files. A file that does not parse, a template or a field of the wrong type is skipped and listed by `trail build`. Graphs gain the node kind `resource` and the origin `deploy`. Adds the `yaml` package.
- **Caller resolution** for Python, TypeScript and Rust, with fixes ported from upstream pull requests and other forks. The README's Credits section names their authors.
- **`benchmark/`**, which measures `callers` recall on 21 pinned public repositories. Its runner and scorer are `gg-bench`, a Rust binary in `rust/gg-bench`.
- **Julia, PowerShell, GLSL and Bash files, and Svelte and Astro components**, ported from upstream pull requests, so the graph covers the 28 languages upstream's `main` does. Bash gives function symbols only. Calls into and out of a Vue, Svelte or Astro component now resolve only within TypeScript and JavaScript, the language of its script blocks; a call from Python could reach a component's function before.
- **Perl, Objective-C, GDScript, ReScript, Groovy, Elm and Fortran files**, with definitions and the calls between them, so the graph covers 35 languages. Groovy calls can reach Java, Kotlin, Scala and Clojure, and Objective-C calls C and C++. A call that names a module or package (`List.map`, `Foo::bar()`) or a code reference stays unresolved rather than guessed.
- **Haskell files** (`.hs`), with functions, value bindings, data types, newtypes, type synonyms and classes, and the unqualified calls between them, so the graph covers 36 languages and `trail ask` can find Haskell code. A function written as several equations is one definition. A call through a module (`Map.lookup`) or an operator stays unresolved rather than guessed.
- **`trail docs`** (`search`, `get`, `status` and `update`): ranked search over a repository's Markdown and text, showing each file's best section, refreshed before every answer. The new `gg-docs` Rust binary in `rust/gg-docs` answers it. Its `--json` answers carry a protocol number the CLI checks.
- **`blast` names the callers a declaration change left behind.** When the diff changes a symbol's declaration, from its first line to the end of its signature, each direct caller with a call the diff did not edit is listed at that call's line: in a warning in the text and Markdown reports, and in a `leftBehind` field in the JSON report, whose seeds gain `declarationChanged`. A declaration only reflowed or moved, or a body edit on the signature's line, does not count. A call counts as edited when any line up to its closing parenthesis changed, and each call is checked, so a caller that updated one call but not another is listed. A changed `constructor` or `__init__` counts the calls that construct its class. Calls match by name and edits by line, with `//`, `/* */`, `#` or `--` comments skipped as the file's extension uses them; regex literals, strings over several lines and other comment forms are read as code. So a listed caller is a lead to check. The GitHub App's comment reads the checkout the same way. A caller still naming a symbol the diff removed or renamed is not found, as the graph is built after the change.
- **`blast --tests`** lists the test files a change reaches, over the full closure whatever `--depth` says, with each one's depth and reached symbols; a test file the diff edits is listed at depth 0. The JSON report gains a `tests` field. A test that runs the code through a CLI or a spawned process has no edge, so it is not listed.
- **`trail ask` ranks by meaning as well as by words, on by default.** The package carries a static embedding model of 33.5 MB, potion-code-16M-v2 (MIT), in `models/`, and runs it in Node with no download or network. `trail build` writes chunk vectors to `.cache/ask-vectors.bin`, embedding only files that changed since the last build, and `ask` merges its word ranking with the files nearest the question by reciprocal rank. On semble's benchmark on 19 November 2026 (UTC), NDCG@10 rose from 0.750 by words only to 0.793 with semantic ranking, both at `ebef20c` ([with](benchmark/results/2026-11-19/ask-semantic-on.md) and [without](benchmark/results/2026-11-19/ask-semantic-off.md)). `TRAIL_SEMANTIC=0` ranks by words only and the next build removes the vectors. A query from a folder of several repositories ranks by words only.

### Changed

- **A relative output directory with more than one component is no longer doubled.** The graph writer resolved a relative context directory such as `sub/nested/graft` against its own parent, writing `sub/nested/sub/nested/graft/.graph/wiring.json`; it now writes `sub/nested/graft/.graph/wiring.json`, and reads the graph back from there. The CLI already passes an absolute directory, so its output is unchanged.
- **2 name-only guesses for calls are gone.** A bare Python call now reaches only what its file defines once or imports (star imports included, unless a parameter, a local or the module rebinds the name), so builtin `open()` and a local alias no longer link to another file's function of that name; neither does a class the file never imports. A Rust method call on a receiver of no known type no longer links to the repository's one method of that name (`.clone()`, `.as_ref()`); a generic parameter still does. In samples from rich and ripgrep these edges were right 0 of 12 and 1 of 10.
- **Package renamed to `@yungsnat/grievousgreps` and Node requirement aligned on `>=22.3.0`.** `package.json`, `src/brand.ts` and the generated Claude hook shims now use `@yungsnat/grievousgreps`, and `engines.node`, `README.md` and the Node badge align on Node 22.3+ after Node 20's end of life. Both names install `trail` and `graft`, so uninstall `@equitybot/grievousgreps` before installing this one, then run `trail init` again in each repository that uses it: its hooks look for the package by name. `trail` now refuses Node 20 at start, as `engines` does.
- **`callers` prints a file's path once for its hits.** In the text report and the MCP `graft_trace_calls` tool, a definition's hits are grouped by file, relation and `[inferred]` mark, in the order found, so a file appears once a group: a file whose hits have no quoted call site is one line (`tests/test_api.py: test_get L8, test_post L20`), and a quoted caller is listed under its file at the line of its call (`request L812: return get(url)`) instead of at its own span. A relation every hit shares is named once after the header (`get · function · httpx/_api.py:L174-L207 · calls ←`); an inferred hit's group carries the `[inferred]` mark after its path. A path or name holding `: `, `, ` or ` [` is printed in double quotes. Hits now give their first line only. `--json` is unchanged.
- **28 upstream source files match upstream byte for byte again.** They differed only by `NOSONAR` comments, which conflicted at each sync; `.sonarcloud.properties` now leaves them out of SonarCloud's analysis instead.
- **`callers --in` from a folder of several repositories takes a path from that folder**, as `grep` and `ask` do there, in the CLI and the MCP `graft_trace_calls` tool: `--in repoA/src` searches `src` in `repoA` only. It was applied inside every repository, so it failed with 'nothing indexed under' whenever one of them lacked the path. The old form `--in src` now exits 1 with `no workspace repo "src"`, naming the repositories: write `--in <repository>/src` instead.
- **Merged upstream's `main` up to `ca672c1` (16 November 2026)**, so the upstream changes listed under Unreleased below are in this build too: Go, Kotlin, Elixir, PHP and TypeScript interface resolution, `build --strict` and `--include-dir`, `trail share-session` and the Pi host among them. The fork's own rules hold where the two differ: writes stay inside the repository's real folders, `share-session` adds its hook to `~/.claude/settings.json` only with `--global`, network features stay off until asked for, and TypeScript calls through an import still resolve by the fork's import walk rather than upstream's named-import shortcut. Upstream's committed `.claude/settings.json` and `.trail/hook.cjs` are left out.
- **`trail init` and `trail login` write outside the repository only with `--global`.** Upkeep replays the same choice.
- **Usage stats, the update check and workspace background reads are off** until you ask for them.
- **Writes refuse a symlink** planted in a repository or output folder.
- **Trail no longer reads the working folder's `.env`.** Upstream loaded it into trail's environment, so a checkout's `.env` could set `GIT_CONFIG_*` and make your git run the checkout's script, or set `NODE_OPTIONS` for the Node programs trail starts. Set the provider and key for `build --deep` and area naming (`GRAFT_PROVIDER`, `GRAFT_API_KEY`, `OPENROUTER_API_KEY` and the rest), and any other trail variable such as `GRAFT_DIR`, in your shell's environment instead.
- **CI tests Node 22 and 26.** Node 20 reached end of life on 30 April 2026 and is no longer tested.
- **In a Git repository, the graph indexes folders whose names start with a dot**, such as `.storybook` or trpc's `examples/.test`, when Git lists their files. Caches, environments and tool state such as `.venv`, `.next`, `.cache` and `.trail` are still skipped, as are files whose names start with a dot. Outside Git every dot folder is still skipped.
- **`trail mcp` and `graft mcp`** are what agents' MCP entries run. Nothing launches through `npx`.
- **`trail version`** prints the local version and compares nothing.
- **`callers` names a shared name's definitions without callers once.** Those with callers come first; the rest share one block with up to 3 headers, a count and one undercount note, instead of a note under each, and a caller in a test file gets no quoted call line. In a 30-symbol benchmark sample the repeated note was 40% of answer tokens and the test quotes 8%. With the short savings line below, that sample's answers fall from 28,029 to 11,762 tokens (140 to 59 a correct caller) at the same 200 of 208 callers found.
- **The tokens-saved line is one short upper bound by default**, with no request to report a running total and no dollar value. `TRAIL_SAVINGS_DETAIL=1` restores the long line.
- **The blast radius after an edit is shown once per file per session**, not on every edit to the same file. A session remembers its last 40 files; without a session id it is shown every time. On Windows it now appears at all: a path with backslashes never matched the graph's paths.
- **Agent guidance no longer steers every task through a graph call.** It says when an answer replaces reading (callers, a file's API, unfamiliar code) and that a file you will edit still needs reading.
- **`blast` separates leads from definite dependents.** A dependent reached only through an inferred edge carries the `[inferred]` mark `callers` prints, in the text, Markdown and JSON reports and in the blast radius after an edit. The summary counts them, and at each depth they follow the definite ones.
- **`callers` (`--direction out` and workspace callers included), its MCP tool and `gg-query` take a node id as the symbol.** A query holding `#` is an id as `callers --json` prints it (`pkg/util.py#helper`, or `pkg\util.py#helper` with Windows separators), or its tail from a path segment on (`util.py#helper`), matched case-insensitively, with every `~2` ordinal or none. A tail must start at a path segment: `py#helper` and `v2/mod.py#run` (for `pkg.v2/mod.py#run`) found a node before and now find nothing. Such a query no longer falls back to every symbol named after its last dot-segment (`pkg/nope.py#Cls.get` returned every `get`), so a stale id finds nothing; a query without `#` keeps that fallback. `callers --help` and the MCP tool's description say so.
- **A workspace counts a repository once.** A linked worktree is no longer a second child: the main checkout stands for its repository, or the first worktree when the main checkout is elsewhere.
- **A running build keeps its lock.** A lock past 5 minutes is taken over only once its owner has gone, or at 15 minutes whoever holds it, so a slow first build no longer gets a second build beside it. `sync-run` names itself in the lock it is handed.
- **`trail docs` says when it left files out.** The refresh before each answer counts the files and folders it could not read, or whose path is not UTF-8. `update` reports the count; `search` and `status` print `gg-docs: skipped unreadable N` on stderr when it is not 0, so a short answer is not taken for a complete one. Their standard output, `--json` included, is unchanged.
- **Commands start faster.** `trail`, `graft` and the MCP server load the LLM provider SDKs only when a command first uses a model, not at start-up: `trail --version` fell from a median 427 ms to 288 ms on one Linux machine. A missing or broken provider SDK now fails at first use rather than at start-up.
- **Every hook stops waiting on a stdin the host never closes**, as `pre-bash` already did: after 2 seconds it exits silently instead of running until the host kills it. A payload slower than that, or over 64 MiB, is dropped.
- **`--version` names the commit a build came from**, as SemVer build metadata: `0.28.0+gg.ab677e3df962`, with `-dirty` when tracked files had changes. `trail version` prints the same. A run from `src`, or a build whose stamp is missing or older than the running code, prints the bare version.
- **Python follows a method call through a typed attribute**, such as `app.config.from_mapping()` where `app` is a `Flask` and the class gives `config` a type. The type comes from an annotation in the class body, or from an assignment to `self.config` that is annotated, creates a class instance or calls one of the class's methods whose return annotation names a class. Parent classes are searched up to 3 levels. An attribute also given another type or a value of no known type is left alone, as is a type that is also a Python function's name; where 2 Python classes share a name, the one the calling file imports is read. These edges are marked inferred. A local such as `x = factory.Store()` is no longer taken for a `Store` when a Python function has that name, unless the calling file defines or imports the class.
- **`blast` counts calls to a changed symbol that did not resolve**, instead of leaving them out silently. The text and Markdown reports name them in a warning, the JSON report gains an `unresolved` field and the note after an edit gives their number. With no resolved dependents the Markdown headline reads 'No resolved dependents.', or gives the number of unresolved calls when there are some, rather than 'Nothing outside this diff depends on it.': the graph does not record every unresolved call.
- **Rust reads the items inside item macros, and follows a path through glob imports.** The functions, `use` lines and calls inside a wrapper macro such as tokio's `cfg_rt! { … }` are now read as items, where before they were invisible, so `tokio::spawn` reaches its definition. A body that does not parse as items, such as `cfg_if!`'s, stays a macro, and the items of a macro the repository defines with an arm that drops what it captures, or names it only in a string, a comment or `stringify!`, are left out. A path such as `subscriber::mock()` under `use tracing_mock::*;` now reaches the module the glob brings in, when exactly one function fits. On the benchmark, tokio's recall rose from 0.33 to 0.87 and tracing's from 0.57 to 0.97, with no other row changed.
- **Rust counts a call whose function carries a turbofish**, such as `mpsc::channel::<u8>(1)` or `parse::<u8>()`, which the graph skipped before. On the benchmark, tokio's recall rose from 0.87 to 0.93 and axum's from 0.98 to 0.99, with no other row changed.
- **A Rust call reaches a function defined once in each `#[cfg(...)]` arm**, such as tracing's `get_default`, with an edge to each arm, where it was dropped as ambiguous. Functions of one name in a file count as arms only when each carries a `cfg` attribute or sits in an item macro, all share one inline `mod` (or none is in one), and, for a call through a path, no `pub use` in that file also names it. **A path through `pub extern crate x as y;`** now reaches crate `x` (or this crate's root for `self`), where it reached a local item of the same name or nothing.
- **A Rust path under `use super::*` reads the `use` lines of the file that declares the module.** In a test binary whose `main.rs` declares `mod option;` and imports `use tracing_mock::{expect, layer};`, a call to `expect::event()` in `option.rs` now reaches tracing-mock's `event`, where it reached nothing. A parent that names the path's first segment, or a glob that fits once, decides it; when 2 parents answer differently the call stays unresolved. A file Cargo builds as its own test, example or bench target counts as a crate root, not as another file's module. Those targets come from each `Cargo.toml`, parsed as TOML (a new dependency, `smol-toml`); where a manifest leaves them unknown, the call stays unresolved and the build names the manifest. On the benchmark, tracing's recall rose from 744 to all 749 calls, with no other Rust row changed.

### Removed

- **`trail upgrade`**, which would have installed upstream's package over this build, now refuses.
- **Upstream's deployment, blast workflows and branding images.** `.github/upstream-removed.txt` lists them.
- **`scripts/graph-quality.mjs`.** `gg-bench graph-quality [<wiring.json | repository>] [--json] [--strict]` in `rust/gg-bench` prints the same reports and exit codes for a graph of objects, and exits 1 on a graph the script threw on (a file holding `null`, a `nodes` or `edges` that is not a list, or a `null` element). It also exits 1 on any other element that is not an object, which the script counted as a node or edge with no fields. An unknown argument now exits 2.
- **`scripts/tally-audit.mjs`.** `gg-bench tally-audit [<transcripts folder>] [--json]` in `rust/gg-bench` prints the same report and JSON, and exits 1 on a missing or unreadable folder as the script did. An unknown or extra argument now exits 2 (the script ignored an extra one), `--help` prints usage, and a transcript line holding `null` is skipped where the script threw. It also counts `[trail]` footers and `trail saved` tallies, which the script missed, so a session run as `trail` no longer reads as 0 turns. Its default folder now turns every character of the current directory that is not an ASCII letter or digit into '-', as Claude Code names its folders; the script turned only '/' and '.', so it missed the folder on Windows and for any path holding '_' or a space.

### Fixed

- **`gg-query blast` orders its report as `trail blast` does.** Modules that tie on size and label keep the order the walk found them in, instead of a random one; names and paths sort with punctuation before digits before letters, as JavaScript's `localeCompare` does (so `test_echo_via_pager.py` comes before `test_echo.py`), which also changes tie order in `gg-query`'s other commands that sort by name; and a `--json` test entry puts `inferred` after `symbols`. Found by running both over the same graphs and diffs.
- **`gg-query` keeps CRLF inside multi-line literal strings in `Cargo.toml`.** `parse_ml_literal_string` converted `\r\n` inside `'''...'''` to `\n`, whilst TOML 1.0 leaves multi-line literal string content unmodified after trimming an opening newline; it now preserves `\r\n` verbatim, matching `smol-toml`.
- **`gg-query` passes over Yarn's own bin folder and the working folders by their real path as written.** A `BERRY_BIN_FOLDER` or working folder spelt with `..` after a link now resolves as the system resolves it, as the TypeScript lookup does, instead of from the path cleaned as text.
- **`gg-query blast` shortens names and spots test files as `trail blast` does.** A long concept name is cut at its first clause break, counted in UTF-16 units and with JavaScript's whitespace (tab, no-break space, U+2028, U+3000, U+FEFF) read as spaces, so a trailing U+0085 is now kept; `Concept:` after leading spaces is kept; a directory with a doubled trailing slash keeps its parent; and `.test.cjsx`, `.mjsx`, `.ctsx` and `.mtsx` files count as tests.
- **`gg-query blast` reads commit dates as `trail blast` does when it names owners and reviewers.** A commit whose author date git prints with an impossible offset (`+25:00`, `+00:99`, `+100:39`), a 60th second, a signed field or an empty fraction was credited by `gg-query` and skipped by `trail`; it is now skipped by both, and `24:00:00` reads as the end of the day in both.
- **A Rust `self.f()` in a trait impl no longer links to its own `f` when another file defines an `f` of the type.** Rust takes the type's inherent `f` before a trait's, and the index cannot tell whether the namesake in the other file is that one, so the call is left unresolved rather than graded `extracted`.
- **A Go bare call to a name a parameter or local hides no longer links to the package function.** `New := func() {}; New()` and `func f(New func()) { New() }` give no edge to a package-level `New`, nor do a range or type-switch variable, a named result or a receiver of the name. Only a binding in scope at the call hides it, so a call before the declaration or after its block still links.
- **A Go local assigned from another typed local or from a call chain is typed like it.** `e := base` takes the type of `base`, and `b := New().With()` the result of the chain's last method, so later calls on them (`e.WithField(…)`, `b.Info()`) reach their methods. A variable or chain whose type cannot be read gives no edge.
- **Go calls through an embedded type, and on another call's result, resolve.** A struct or interface has the methods of the types it embeds, so a call on an `ArrayEncoder` that embeds `PrimitiveArrayEncoder` reaches the embedded interface's declaration. The method taken is the one at the shallowest depth that has the name, as in Go, down to 3 embeddings. A call on a call's result (`New().With("a").Log()`, `pkg.NewEntry(l).WithField(…)`) is typed step by step from each function's or method's first result. These edges are `inferred`. No edge is made when that depth holds 2 methods of the name (2 embedded types', or a type's own declared once per platform file), when it has a field of the name, or when a shallower embedded type is one the index cannot read (a type of another module, a generic type or an alias); nor for a step with no stated result. A package-level function literal now has the locals of its own, so its parameter hides an import of the same name; the edges `main` emitted through it to that import are gone.
- **A Rust `self.f()` call in an impl block reaches that block's `f`.** In `impl Tr for &'a mut T<R>` the methods' owner was recorded as `T<R>`, so a `self.f()` call there linked to the trait's declaration of `f` rather than the impl's own. Such an impl is now owned by `T`. And where several impls of one type in a file each define `f` (`impl Tr for V` and `impl Tr for &V`), `self.f()` now reaches the one in its own block instead of being dropped as ambiguous; a trait impl's call still drops when an inherent `impl` of the type in that file also defines `f`, which Rust would choose first.
- **A TypeScript class field holding a function is a method, and `O.f()` follows a module's `const O = { f }`.** A field such as `request = (…) => …` minted no node, so the calls in its body were credited to the class and `this.request()` had nothing to reach; it is now a method of the class. A call through an imported `const` object (`export const Jwt = { sign, verify }`, then `Jwt.verify(…)`) now reaches the function the key names, through imports, renames and `export *`. A key holding an inline function, a `let` or `var` object, and a call to an object in its own module are still not followed.
- **UNC and network paths named or symlinked inside a repository are skipped cleanly.** File guards, directory walkers, `.git` worktree/commondir readers, deployment extractors, `crate-source`, freshness checks and `gg-docs` slice reads refuse `//server/share`, `\\server\share`, mixed-slash, `\\.\`, `\??\`, `smb://`, `cifs://`, `nfs://` and non-local `file://` targets before following link targets on disk, whilst rejecting `..` traversals and out-of-root drive escapes and preserving user-supplied same-share roots.
- **A `Cargo.toml` or `Cargo.lock` with a 64-bit integer past 2^53-1 is read again.** Such a value in `[package.metadata]` or `[workspace.metadata]` (a seed or build id) made the whole manifest unreadable, so its crate's name, targets and `crate-source` lookup were lost. The 64-bit signed integers Cargo reads are now read; larger ones are accepted too, though Cargo refuses them.
- **Two Rust name-only call links are now graded or dropped.** A method call on a receiver of no known type or a generic parameter (`n.clone()` on a String, `x.clone()` on a `T`) links to a method of that name as `inferred`, never `extracted`, even in its own file; one of no known type still links only within its file. A macro call (std's `matches!`) no longer links to a `macro_rules!` of that name inside a function, const, static or inline module of another file, unless that file is a child module file of the macro's module in the default layout, `#[macro_use]` sits on each module the macro is in, the macro carries `#[macro_export]`, or a `use` beside it holds its name, whatever that `use` imports (`pub(crate) use m;`, but also `use crate::error::Error;` beside `macro_rules! error`); the call's own path is not read, so such links are `inferred`. A call in the macro's own file outside its block links to it as `inferred`. Known limits: a crate root other than `lib.rs`, `main.rs` or `mod.rs` (`tests/it.rs`, `src/bin/tool.rs`, `examples/`, `benches/`, `build.rs`) is read as a non-root file, so its child module files lose the link; `#[path]` is read on no module, nor for a file loaded through one; `#[cfg_attr(…, macro_export)]`, `#[cfg_attr(…, macro_use)]` and an inner `#![macro_use]` are not read, so those macros stay scoped; and definition order is not read, so a child module declared before the macro still links.
- **Swift calls resolve when they omit default arguments or use variadic arguments.** The overload picker now counts only the required parameters as its lower bound on a call's arguments.
- Gleam resolves direct calls, pipelines and callbacks through renamed imports and respects local bindings with the same name.
- **`blast` module labels no longer cut an emoji in half.** A long concept name with no word break cut at 30 UTF-16 units could end in a lone surrogate or split a flag or skin-toned emoji; the cut now falls on a character boundary before the limit.
- **The MCP tools refuse a workspace whose index lists a linked child.** When a child folder named in `workspace.json` has become a symlink, every MCP tool now answers 'refusing to follow a symlink' with the child's name, instead of 'no wiring graph' from the parent's own graph.
- **The CLI refuses a workspace whose index lists a linked child too.** `ask`, `skeleton`, `check`, `callers`, `grep`, `map`, `build` and `init` now stop with 'refusing to follow a symlink' and the child's name, instead of answering from or building the folder's own graph. A folder with no `workspace.json` works as before.
- **The skill's `callers` section names the node id form.** It listed bare, qualified and package-qualified symbols only, though `callers` has accepted a `path#symbol` node id since #174.
- **A `..` after a link is taken as the system takes it when trail picks a program to start.** A working folder written as `lk/../wk` is now also known by its real folder's identity, so a bind mount of that folder on PATH is passed over; and an absolute program path such as `r/lk/../.bin/tool` is judged by the folder it really opens, so a `node_modules/.bin` or Yarn bin folder reached that way is refused.
- A language server that never answers can no longer extend the readiness wait past its configured deadline.
- **`blast`'s collapsed inventory counts the symbols it leaves out.** It said '…0 further symbols not listed.' when exactly 60 filled it, and one short when a single area held more than 60.
- **PHP group `use` imports and 2 R extraction checks now match the language rules.** Depth extraction now keeps the group namespace prefix on `use App\Models\{User, Post};` import specifiers (including nested qualified clauses), ignores `UseMethod()` calls without a string-literal `generic` argument when collecting S3 generics, and skips plain `#` comment lines instead of ending a preceding roxygen block.
- **`wiring.json` is written in the same order on every host.** Nodes and edges were sorted in the host's locale, so a Danish or Swedish machine ordered ids holding `aa` or `ä` differently; they are now sorted by English collation everywhere, as before on an English host.
- **`callers` quotes the call, not the import, for a name imported under another name.** For a caller whose file imports the definition, as `from pkg.util import helper as h` or `import { helper as h } from "./util"`, the quoted line was the import line, or nothing when the caller was a function that calls `h(...)`. It is now the first line in the caller that uses the name or its alias outside an import, in `trail callers` and `gg-query callers`; the import line is quoted only when no other line uses it.
- **Following nested repositories or submodules looks Git up once, against the top folder.** Each child looked it up again with only itself as the working folder, so a `git` on PATH elsewhere in the top tree could run.
- Workspace `skeleton` and `graft_file_api` preserve candidate paths containing a comma and space in their ambiguity messages.
- **`gg-query` takes a `..` after a link in a program's path as the system does.** An absolute path such as `r/lk/../.bin/tool`, with `lk` a link into `node_modules`, is now judged by the folder the system opens, as `trail` judges it.
- **`skeleton` and the MCP `graft_file_api` tool now route by child path prefix in a workspace.** From a folder of several repositories, both previously fell back to a single-repository lookup at the parent where no `wiring.json` exists. Passing `<repo>/<file>` now routes into that child's graph, prefixes returned paths with `<repo>/` and rejects path traversal, absolute paths and symlinks outside the child repository. A workspace whose index lists a symlinked child folder is not read as a workspace, so `skeleton` answers that there is no wiring graph.
- **Call evidence reads 2 more JavaScript lines right.** In a `.js`, `.mjs` or `.cjs` file, a boolean JSX attribute named like a keyword (`<Fade in />`) of a tag opened on the same line now closes the tag instead of opening a regex. After a one-line `if`, `for`, `while`, `switch`, `catch`, `else`, `do`, `try` or `finally` block (`if (ok) { done(); } /"/.test(s)`), a regex is read as a regex again, not a division. Either could hide a later call on the line from `callers` and `blast`. A block whose `{` is on an earlier line, a class body and a block after `case` are still read as values.
- **`map --json` answers from a folder of several repositories.** It exited with 'no graph' there whilst the plain `map` printed a section for each repository. It now prints `{"repos": [{"repo": "<folder>", "map": ...}], "missing": [...]}`: each `map` is that repository's own `map --json`, with every directory and hub path prefixed with its folder, and `missing` lists the repositories without a graph, which are also named on stderr.
- **From a folder of several repositories, `ask --in <repo>/<path>` exits 1 when nothing is indexed under the path**, as `grep` and `callers` do, and the MCP `graft_find_code` tool returns an error. Both answered with no hits and exit 0, so a mistyped path read as an empty answer.
- **The MCP `graft_trace_calls` tool refuses a `direction` other than `"in"` or `"out"`.** It read any other value, such as `"callees"` or `"OUT"`, as `"in"` and answered with callers; it now returns an error naming the value, as the CLI's `--direction` exits 1, in a single repository and a folder of several.
- **A `go.mod`, `pnpm-workspace.yaml`, `pyproject.toml` or `setup.cfg` built to make its regexes backtrack no longer stalls indexing, and nor does a long message read as an answer to an offer.** Long runs of blank lines in `go.mod`, `pnpm-workspace.yaml`, `pyproject.toml` or `setup.cfg`, and long runs of spaces or punctuation in a message read as an answer, took time that grew with the square of their length: 200,000 blank lines in `pyproject.toml` and `setup.cfg` took 351 seconds to read, and a message holding 200,000 spaces 173 seconds to classify. So did a `pyproject.toml` list or table that never closes. Each of these patterns now runs in linear time and keeps its matches, except that a `where`, `pythonpath` or `packages` list holding `[`, or a `package-dir` table holding `{` before its `""` key, is no longer read.
- **Rust files, git configs, Makefiles, CI and compose files, session text and command output built to make a pattern backtrack no longer stall Trail.** 25 more patterns took time that grew with the square or a higher power of their input: a Rust `use` holding a 100,000-character name took 77 seconds to read, and session text of 200,000 address characters 83 seconds to scrub. Each now runs in linear time with the same results, except that an email address is matched from at most 64 characters before its `@`, and a git remote whose `url =` holds only whitespace is not read.
- **`grep --json` from a folder of several repositories names any repository without a graph on stderr**, as the text output and `callers --json` do, so a JSON reader can tell a repository was not searched.
- **`callers --json` answers from a folder of several repositories.** It exited with 'no graph found' there whilst the plain query searched every repository. It now gives the single-repository JSON shape, each path prefixed with its repository's folder, and names any repository without a graph on stderr.
- **From a folder of several repositories, `callers` checks `--direction` and `--depth`, and the MCP `graft_trace_calls` tool walks `depth: "all"`.** A bad `--direction` or `--depth` there now exits 1, as in a single repository, instead of being read as `in` or depth 1; the tool took `"all"` as depth 1.
- **A Go method call resolves when its receiver is a parameter or holds a function's result.** `func f(l *log.Logger) { l.SetLevel(1) }`, `l := log.New()` and `var std = New()` gave the receiver no type, so a method sharing its name with a function or another type's method had no callers there. The receiver now takes the parameter's type, or the first result the called function declares.
- **Each Go func literal types its own parameters, and a result of another package's type is read.** 2 func literals in one function whose parameters share a name with different types gave that name no type in either; each literal's parameters now type only its own body, and a local it declares does so unless the function around it gives the name another type. A function whose first result is another package's type, such as `func NewNullLogger() (*logrus.Logger, *Hook)`, now types the receiver holding that result, read through the declaring file's imports. A call in a `_test.go` file no longer reaches a method declared in another package's test files, which its build does not include.
- **3 Go guesses no longer make false edges.** A func literal's parameter or local named like its method's receiver, as in `func (l *Logger) F() { run(func(l *Entry) { l.SetLevel(1) }) }`, kept the receiver's type, so the call reached `Logger.SetLevel`; the literal's own name now hides the receiver where Go puts it in scope: a parameter in the whole literal, a local from the end of its declaration to the end of its block, case clause or `if`, `for` or `switch` statement, and a type switch's alias in its clauses. `var a, l *Entry` now types both names. A name a literal declares with no type the graph can read (`l []Entry`, `for _, l := range xs`) gives a call there no type, whatever the function around it calls that name, before the literal or after it. A type parameter, as in `func Wrap[T any](v T) T`, was read as the package's own type `T` where one exists; it now names no type. An import without an alias was named by its path's last segment, so where a folder's package is named otherwise (`example.com/app/util/log` holding `package logger`) a `log.` call could reach it; such an import now reaches nothing through that name, unless one of the folder's built files (not its tests or a `//go:build ignore` generator) declares that package.
- **Trail finds each program it starts only through PATH's absolute folders outside the working folder, and runs it by its absolute path.** On Windows, Node looks for a program named without a path, such as `git`, in the working folder before PATH, so a `git.exe` committed to a repository ran in place of your git whenever trail or one of its hooks started git there; `gh`, `claude` and `npm` were open the same way. A relative PATH entry such as `.` did the same on any system. With `ComSpec` unset, the `cmd.exe` that runs a shell command was looked up the same way, and a relative `ComSpec` such as `.\cmd.exe` named the checkout's. Trail now starts each program by its absolute path from PATH's absolute folders, passing over the working folder and any folder under it (when the working folder is the home folder or a drive or filesystem root, only that folder itself), any `node_modules/.bin` folder (which `npx` and package scripts put first) and Yarn's own bin folder (each also as its real path, so a folder link to one is passed over too), and refusing a program whose path or real target passes through the working folder or a folder under it by a link. The shell follows the same rules: looked up by name, or, when `ComSpec` or the caller names it by a path, refused if that path is relative or in a folder passed over. A relative program path is refused. On Windows the update check makes `npm.cmd`'s choice of Node and of npm's `npm-cli.js` itself (the one under your configured global prefix, else the one beside it, with the prefix read in npm's own folder in global mode, so no project's `.npmrc` can name it) and runs them with no shell, under the same rules; a `.cmd` npm that hands on to another program, such as mise's shims, is not run. `trail build --lsp` therefore no longer uses a language server installed only as the project's dependency; the build names it and says where to install it. The generated Claude hook shim's `npm root -g` finds npm the same way, except that it follows no links and passes nothing over when the working folder is the home folder or a root. Each of those folders is also matched by identity (its volume and file number), so a PATH entry or working folder named through a share such as `\\localhost\C$\...`, or through a bind mount of the working folder or a folder above it, still counts as the working folder's; a share on the working folder's volume that is not that volume's root is passed over, as its path cannot show where it stands, and so is every share when a working folder's identity cannot be read. Not covered: what a started program looks up itself; a bind mount of a folder inside the working folder, which only the mount table places. Trail no longer reads the working folder's `.env` (above).
- **A user-level hook shim runs no code the project supplies.** The shims in `~/.claude`, `~/.codex` and `~/.pi` run in every project the agent opens, and they loaded a copy of this package from the project's `node_modules` when its version was highest, or the project's own `dist/claude` when nothing else was found, so a checkout could commit either and have your hook run it. They now take no copy from inside the project or the working folder (a remembered install, a `trail` command on PATH or npm's global folder included; named through a share such as `\\localhost\C$\...` too), follow no `trail` command in a `node_modules/.bin` folder and run no npm from the project, by the rules trail uses for the programs it starts; the writer marks a shim as user-level, so this holds when the home folder is the project too, where the home folder's own `node_modules` counts as the project's. The shim a repository holds in `.claude/helpers`, `.trail` or `.cursor` still uses the project's own copy, as a dev dependency installs it, and still finds trail through any `trail` command on PATH.
- **An install from GitHub names its commit in `--version`.** npm builds a GitHub install from an archive with no `.git`, so it printed the bare `0.28.0+gg`. The archive now carries the commit in `scripts/archive-commit.txt`, which `git archive` fills in.
- **A Rust crate's name and dependencies are read from the parsed `Cargo.toml`.** They were read line by line, so a crate named under `[project]`, by a dotted key (`package.name = ...`), a quoted key or with a comment after it was no crate, and calls through its name stayed unresolved; a dependency named by a dotted or quoted key was taken for the repository's own code.
- **A cached parse is replayed only when it describes its own file.** The extraction cache in the output folder could come with a clone, and an entry whose node named a path outside the repository was replayed as it stood, so `trail build --lsp` read that file and sent it to the language server. Such an entry, or a malformed one, is now dropped and its file parsed again.
- **The skill says the commands are free instead of `$0`.** Claude Code reads `$0` in a skill as the first argument, so `/trail <words>` replaced it with the first word.
- **A PHP group `use` no longer imports its functions and constants as class files.** `use App\{Widget, function helper, const READY};` gave imports of `App\function helper` and `App\const READY`; it now gives `App\Widget` alone. Names are read from the syntax tree, so `USE … AS` in any case, comments inside a name and PHP 8 names such as `function\Widget` are read as PHP reads them.
- **A Python function with `@overload` stubs now has callers.** Each stub followed in its block by the implementation counted as a definition of its own, so every call to the name was dropped as ambiguous, as for flask's `stream_with_context` and click's `prompt`. Python binds the name to the implementation, and the graph now does too. Overloads with no implementation after them, as in a stub file or a Protocol, stay.
- **Restoring a skill version brings back its lessons when the skill already has a `lessons/` folder.** The restore reported success but copied none of the archived lessons; it now copies each one the skill lacks and leaves a current lesson of the same file name alone.
- **The note after an agent's `trail forget` keeps its restoration step whole under a long Trail home.** The step named the full path and was cut off at 200 characters; it now names the file's place inside your Trail home.
- **Teammates' branches refresh after a fetch or push in any linked worktree or submodule.** A `.git` file whose `gitdir:` is relative, as `git worktree add` writes with `worktree.useRelativePaths`, or a worktree whose `commondir` is absolute, was read against the wrong folder, so a fetch or push never refreshed the cached list before it expired.
- **A Python decorator written without arguments is a call.** `@stream_with_context` or `@rich.repr.auto` above a definition calls the decorator from the scope the definition sits in, as Python does, so the decorator now shows that caller. Only decorators with arguments, such as `@route("/")`, counted before.
- **`trail build --lsp` asks the language server about the function itself.** It took the first place the name appeared near the definition, even inside another word, so `port` was queried inside `éport` or `portExtra` in a comment before it and its calls were lost. It now takes the first whole identifier.
- **Python calls on the instance reach a generic base's method, and the instance may have any name.** A base written as a subscript (`class String(Field[str])`) is the class it subscripts, so `self.make_error()` in `String` reaches `Field.make_error`, and a subclass's own override still wins. A method's first parameter is the instance whatever its name (`def info(__self, …)`), as is the same name in a function nested in it unless that function's own parameter hides it; a `staticmethod`'s first parameter and a splat (`*args`) are not. A base reached through a module (`typing.Generic[T]`, `models.Model`) still gives no edge.
- **`callers` and `blast` quote a line that uses the symbol, not one that only mentions it.** A caller's quoted line, and the line a `blast` report shows for a dependent, was the first in its span holding the name anywhere, so `print("Please install click")` could stand for a call to `install`. A name in a string or a comment no longer counts: `//`, `/* */`, `#` and `--` comments as the file's extension uses them, quoted strings, JavaScript and TypeScript regex literals (`/>/g` included, except in `.jsx` and `.tsx` files, where `/>` closes a tag), and triple-quoted, backtick and Rust strings across lines. Where only a string or a comment names it, no line is quoted. A `blast` note names the symbol the quoted line uses; it named the first symbol anywhere on that line. A name inside a template literal's `${}` or a Python f-string's braces is read as string, so such a call is not quoted.

- `viz --export` and `blast --export-viz` now find the built viewer when run from a source checkout. Both commands write a self-contained HTML page.

## Unreleased

### Added

- **`gg-query` Stage 2 parity and security hardening.** Added `--no-refresh` and JSON `index` freshness reporting, `ask --max-tokens` budget fitting, full `blast` (`--base`, `--tests`, `--no-owners`, diff hunks, `leftBehind`, `unresolved`, `inferred`, modules and reviewer suggestions) and dynamic `trail`/`graft` branding, consolidated shared TOML parsing across `crate_source`, and hardened `reference_line` path resolution, `codeOf` non-code blanking, `.tf`/`Kustomization` deploy filtering and safe external `git` lookup.

- **Structural graph failures can now fail the build command with `--strict`**
  instead of printing a successful wiring banner. Partial graph artifacts remain
  available, workspace builds report failed children, and `--allow-partial`
  continues to waive only incomplete LLM meaning passes.

- **`graft build --include-dir` can opt a named hidden directory into the
  repo-root walk** (#221). Default is unchanged: `.github`, `.vscode`, `.kb`
  and every other dot-directory stay skipped. Pass `--include-dir .kb` (a
  bare name, same switch as `build/` / `vendor/`) and the walk descends into
  that directory so its nodes land on the same root graph the MCP server and
  hooks already point at. The choice persists in `.graft/config.json`, so a
  later no-flag build still includes it. `.git`, `.trail` and `.graft` are
  never overridable: the CLI rejects them with a non-zero exit. Git's ignore
  rules stay authoritative; the flag only lifts graft's own skip.

### Fixed

- Prevent telemetry helpers from repeatedly starting new copies when a sandbox
  blocks writes to the telemetry state. Internal flush commands skip startup
  upkeep, and background flushes require a saved timestamp before spawning.

- **Elixir remote calls resolve through `alias`** (#351) in the generic tree-sitter tier, so
  `graft callers` and `graft_trace_calls` work on Elixir. `Cart.total(x)` used to be
  captured as a bare `total` and dropped as ambiguous the moment another `total` existed
  anywhere in the repo — which in Elixir is always. A per-file `defmodule`/`alias` scope
  pass now emits the call receiver-typed (`alias A.B.C`, `as:`, `alias A.{B, C}`,
  `__MODULE__`, nested-module auto-aliases, `defmodule` under an aliased prefix,
  `&Mod.fun/N`, pipes), stamps defs with their module and arity, and resolves through the
  existing owner-qualified index. A bare `foo()` in Elixir is same-file only; a call to a
  macro-generated function (`use Ecto.Repo`) lands on the module node instead of vanishing;
  multi-clause heads collapse to one target. Measured on a 219-file app against
  `mix xref graph`: cross-file call-edge precision 0.38 → 0.93, recall 0.41 → 0.64.

## 0.28.0

### Added

- **Learnings arrive before an edit.** Just before Claude edits a file, it
  gets the learnings on that file, instead of after (#708).
- **A check before you commit.** Before `git commit`, `git push` or
  `gh pr create`, trail runs `trail check`. When the change goes against a
  learning, Claude is told which one and the command still runs. For now it
  warns rather than stops, because the check can flag a word match that isn't
  a real conflict (#708).
- **One laptop, several workspaces.** Each repo goes to one Trail workspace,
  and a laptop can be signed in to several. `trail workspace` lists them,
  `trail workspace add --to <slug>` picks one, and
  `trail logout --workspace <slug>` drops one (#708).

### Fixed

- **Agents get Trail's tools after a sign-in run through npx.** On a laptop
  without `trail` installed, `npx -y @trailhq/trail-code login --code …`
  signed in but pointed Claude Code, Codex and Cursor at a `trail` command
  that wasn't there, so they got no tools. They now start Trail through npx.
- **The check before a commit runs in Claude Code's hooks.** It only ran
  when the `trail` command had started the process, which Claude Code's hooks
  never do. It now runs in any repo set up for Trail, and it also spots
  commits written as `git -C <folder> commit` or `git -c … commit`.
- Signing out of the last workspace with `trail logout --workspace` now
  removes Cursor's Trail entry too, as `trail logout` does.

## 0.27.0

### Added

- **Sign in from your coding agent, with no browser step.** Trail's page
  copies a prompt with a one-time code; your agent runs
  `trail login --code TRL-…` and the laptop is signed in. The code works
  once and for 15 minutes.
- **One sign-in sets up every agent.** Once a laptop is signed in, Claude
  Code, Codex and Cursor on it all get the workspace's brand, skills and
  learnings in every project, with nothing more to run.
- **`trail login` works when an agent runs it.** It prints the sign-in link
  for the agent to show and finishes in the background instead of waiting.
  `--workspace <name>` opens the sign-in page on that workspace.
- **Teammates are offered the sign-in.** A signed-in laptop writes
  `.trail/workspace.json` when it shares a repo. A teammate who pulls it and
  isn't signed in gets one offer from their agent to sign in to the same
  workspace.
- **Setup learns from your past work.** Setup now learns from your past
  Claude Code sessions and your team's pull requests, with titles a teammate
  can read (#701).
- **Learnings show up as they're found.** Each learning shows up the moment
  it's found, in the terminal and on Trail's page (#703).
- **The code map builds itself.** The first `trail` query in a repo without
  a code map builds one (#704).

### Changed

- Messages about a laptop that isn't signed in now say `trail login`.

## 0.26.0

### Added

- **One setup for every agent.** `trail init --agents auto` sets Trail up
  without asking. It writes the repo files for Claude Code, Cursor, Codex and
  OpenCode, so a teammate on one of them is covered once you commit, and this
  laptop's settings only for the agents installed here, plus the one running
  it. The Trail page now gives everyone the same setup prompt and says which
  agents were set up.
- **The first setup finds what reviewers flagged.** When a coding agent runs
  the setup prompt from Trail's page, Trail now reads the repo's merged PR
  reviews too, so the page shows real learnings on the first run instead of
  none.
- **Claude Code gets the workspace connector.** Once a laptop is paired,
  `trail mcp` passes the workspace's tools, skill prompts and instructions
  through to Claude Code, the same ones Claude.ai gets. No second sign-in.
  Your repo's own tools still win on a name clash, and if Trail can't be
  reached the repo tools keep working.
- **Always follow.** `trail note --always-follow` marks a learning your agent
  holds to even when asked otherwise. It says which learning it is and who
  added it. An agent can only set it when you said so in this session.

### Changed

- Everything you read says **learnings, always follow and skills**. Files on
  disk are unchanged.
- The old brain tools that went through `/api/v1/mcp` are gone; the workspace
  connector replaces them.

### Fixed

- The setup prompt runs as Trail even when it's started as `graft`, which an
  agent does when installing `@trailhq/trail-code` fails. It used to skip
  everything Trail does. If the `trail` command is missing, setup says how to
  install it.
- A repo skill's description reaches the onboarding review, so it no longer
  shows "No description yet" on Trail.
- A setup that stops never leaves Trail's page waiting. Run from the home
  folder, in a folder that isn't a git repo, with an agent list it doesn't
  know, or stopped part way, `trail init --pair` tells the page why and how to
  fix it. It no longer sets up a folder that isn't a git repo.
- A setup that can't reach Trail stops before changing anything and says to
  run it again with network access. Codex runs commands with the network off
  unless asked.
- A laptop whose person connects late (a join approved after an hour, the
  page reopened, the laptop restarted) is connected by the next `trail`
  command, which says so once.
- A broken pairing file no longer crashes `trail mcp`; the repo is treated as
  not paired.
- `TRAIL_MCP_URL` is only used for the paired Trail or a local server, so the
  laptop's token is never sent anywhere else.

## 0.25.0

### Added

- **Skills, on by default.** When you do the same job on a few different days
  (a release, a deploy, test and lint before a commit), Trail offers once to
  save it as a skill. It saves only when you type yes. The next time you ask
  for that job, your agent gets the exact steps you used. A step that can't be
  undone, like a push to prod, asks you first.
- **Lessons on a skill.** When you correct a run ("you skipped lint"), Trail
  offers to add that to the skill, so the next run does it.
- **Guardrails.** A command you've said never to run is stopped before it runs.
- **`trail init` looks back** through your own past sessions in the repo, finds
  what came up on two or more days (preferences, guardrails, repeated jobs) and
  lists them for you to keep. Nothing is kept unless you pick it. No model call.
- **Known error fixes.** When a command fails the way it failed before, your
  agent gets the fix that worked last time.
- **One install, all your repos.** After `trail init --pair` connects the
  first repo, the Trail page lists the other repos Claude Code ran in on this
  laptop (names only, never paths). Tick the ones you want and each is set up
  and added to your workspace.
- **Skills go up as folders.** A repo skill reaches Trail with the files it
  points to (references, scripts, templates), not just its steps.
- **Skill runs from your coding agent.** When Claude Code uses one of the
  repo's skills (on its own, or because you typed `/name`), the Skills page
  counts it as a run. Only the skill's name is sent, never the task.
- The token card on the Trail page measures your last merged PR, not one
  lookup.

### Changed

- Learnings and skills don't repeat each other. Each hook gives your agent one
  answer, and at the end of a turn the skill offer comes before the ask to save
  a learning.
- `trail init --pair` lists the skills init found on the Trail page by name and
  day count, marked as kept on this machine. Their steps stay on your machine.
- `--server <url>` is the only way to point Trail at a self-hosted server;
  `TRAIL_URL` is no longer read.
- Uploads send only learnings committed at HEAD, and only the current repo.
- A learning or skill deleted at HEAD comes down from Trail at the next sync.
  Switching branches never takes anything down.
- Learnings, skill runs and searches sync at the end of each turn, not only
  when a session starts.

### Fixed

- Python test runs count as tests: `.venv/bin/pytest`, `uv run`, `poetry run`,
  `tox`, `nox` and `python -m unittest`.
- The ask to save a learning comes once per fail-then-pass, not again on every
  rerun.
- A long preference is kept whole; only its title is shortened.
- Codex users are always told to trust Trail's hooks in `/hooks`.
- Windows: sessions in a git worktree are found as the repo's, and paths in
  shell edits, skill steps and the `cp` line read correctly.
- `trail grep` refuses a pattern whose repeat repeats inside it, like `(a+)+`,
  which could hang the search on one long line.
- Windows: a skill update no longer fails while another process lets go of
  the skills lock.

## 0.24.1

### Added

- **`trail init --pair <code>`**: set up from the Trail web app at
  team.trailhq.com. The setup prompt there carries a pair code; with it, init
  streams its steps (map, PR reviews, past sessions, learnings) to the live
  onboarding page, which shows the tokens one lookup on the map saved and
  teammates' open branches that touch your files, then hands the repo's
  learnings and skills over for you to review before anything is uploaded.
  A learning you drop there stays dropped.
- **`trail init --connect <code>`**: connects this machine to your Trail
  workspace with the one-time code from team.trailhq.com (the token goes where
  `trail login` keeps it) and sends one summary of the repo: what a lookup on
  the code map saved, the learnings' titles, and teammates' recently pushed
  branches that change the files you work on. Titles, counts and names only;
  never code, diffs or session text.
- **`--server <url>`** (or `TRAIL_URL`) points `--pair` and `--connect` at a
  self-hosted Trail. Offline, init says so once and prints the exact command
  to connect later.
- **Workspace brains in your agents**: once connected, `trail mcp` also serves
  the workspace's `list_brains`, `get_context`, `search_rules` and `get_rules`,
  passed to the workspace with your token; the repo tools keep working
  offline. Claude Code gets one user-level `trail` entry that serves just
  those (`trail mcp --brains`); `trail logout` takes it out.
- `trail init` writes a skill when your past sessions repeat a procedure.

### Changed

- Trail cloud now defaults to https://team.trailhq.com.

### Fixed

- The agent picker no longer leaves a stray title behind in an 80-column
  terminal.

## 0.24.0

### Added

- **`trail init` offers what your teammates' Claude doesn't know yet** (#662):
  what reviewers flagged on merged PRs, and Claude Code's memory of the repo.
  Every team row names real code, and anything CLAUDE.md, AGENTS.md or a
  learning already says is dropped. What you told Claude more than once is now
  offered as personal only.
- **Learnings are asked for on real signals** (#663): a check that failed, then
  passed after an edit; a correction followed by code work; a commit, push or
  PR after edits; a long read that found where something lives. The ask names
  what happened.
- **`trail note` checks a team learning before saving it**: it must name a file
  or function in the repo, give a reason, and not repeat an existing learning.
  `--replaces <file>` supersedes an old one, and `--anyway` skips the checks.
- **Shell parsing and command risk checks** behind trail's hooks, and new
  learning fields (#654).
- **Gleam support** (#408).

### Fixed

- Language servers are found and started on Windows (#579), and child
  processes no longer flash console windows there (#631).
- Update checks honor `DO_NOT_TRACK` (#651).
- `--no-gitignore` is kept when build options are saved (#413), and `/graft/`
  isn't added to `.gitignore` when git already ignores the folder (#622).
- Unchanged cards aren't rewritten on every build (#472).
- Background task notifications no longer trigger retrieval in the prompt hook
  (#551).
- Deep builds: stringified concept-pass nodes are read, empty batches don't
  tick (#395), and concept batches run in parallel (#521).
- LLM providers: a 200 carrying an error is retried, a forced `tool_choice`
  that isn't honoured falls back (#502), and structured message content from
  OpenAI-compatible providers is read (#479).
- The viewer keeps the selection after a pan (#630).

## 0.23.1

### Fixed

- **Learnings reach Claude when it opens the file they're about** (#642). When
  Claude reads or edits a file, it gets the learnings whose `touches` name that
  file, at most two, once a session, without calling trail first.
- **A learning's `touches` come from what the session did**: files edited, then
  files named in the learning, then files read. They no longer list whatever
  untracked files sat in the repo.
- **An empty `trail grep` names the git-ignored code it didn't search.**
- **Exploratory turns are asked for a learning too**, when trail's answers
  saved 30k+ tokens of reading.
- **`trail init` refuses your home folder**, and outside git it says the
  learnings stay on this machine.
- **The shared hook reads single-quoted learning titles** (#626), as Prettier
  writes them, so teammates without trail see clean titles. `.trail/hook.cjs`
  is updated at the next session; commit it once.

## 0.23.0

### Changed

- **One shared folder** (#619): `trail init` now shares `.trail/hook.cjs` and
  one SessionStart line in `.claude/settings.json`. Everything else is
  personal: `.claude/settings.local.json`, and the skill in `~/.claude`. Repos
  set up the old way move over by themselves at the next session; commit
  `.trail/` and `.claude/settings.json` once after that.
- **The code map lives in `.trail/cache/`** in a repo on trail, kept out of git
  by `.trail/.gitignore`. An existing `graft/` map is moved there, not rebuilt.
- **No MCP server for Claude Code.** init stops adding it and removes the one
  an older init added. Cursor keeps its server.
- **Overlap shows up after an edit, per function** (#617): a teammate's open
  branch is mentioned only when you both change the same function, and merged
  or closed branches no longer count.
- **A learning's cost counts from where its work began** (#620), not from the
  start of a long session.

### Fixed

- A fresh `trail init` no longer leaves an untracked `graft/` folder behind.

## 0.22.1

### Added

- **Teammates without trail still get the learnings** (#611): in a repo with
  committed `.trail/`, Claude reads the newest learnings, credits the one it
  used, and then offers once to install trail.
- **`trail init` lets you tick which learnings to keep**, and says how many
  sessions each one came from.
- **`trail init` learns from PR review comments**: things reviewers flagged on
  2 or more of the last 50 merged PRs become team learnings.
- **`trail check` flags edits to a teammate's learning.**

### Fixed

- **`trail init` finds Claude Code installed only as a VS Code or Cursor
  extension**, so it no longer skips past sessions without a word. Run
  `trail init` again to get the learnings it missed.

### Removed

- The GitHub App's brain build (#613).

## 0.22.0

graft is now **Trail-code**. The same build ships as two packages:
`@trailhq/trail-code` (the `trail` command) and `@nanonets/graft` (the `graft`
command, unchanged). Both keep getting every release.

### Added

- **`npm install -g @trailhq/trail-code`** gives you the `trail` command: the
  code map plus learnings your team shares in `.trail/`.
- **`graft upgrade` adds `trail` alongside graft**, and the next Claude Code
  session in a graft-wired repo moves it to trail by itself.
- **The agent passes the news on**: on a machine with graft and no trail,
  Claude Code is told once a week to mention that `graft upgrade` adds trail.

### Fixed

- **Each Claude Code hook answers once**, not from both the repo's and
  `~/.claude`'s copies, so learnings no longer arrive twice per prompt.
- **Hook shims find `@trailhq/trail-code`**, and `trail` warns in a repo whose
  older graft hooks can't reach it.
- **No crash on npm 12**, which skips the grammars' install scripts: grammars
  load per language and fall back to WASM.
- The package points at `github.com/trailhq/Trail-Code`.

## 0.19.0

### Added

- **Push a repo's brain from the terminal** (#422): a loopback handoff hands the
  browser a finished brain instead of a half-built one — the push waits for the
  build, then lands the browser on the result.
- **A public repo can be read without installing the App** (#349): access is
  answered on its own, without first reading the repo.

### Fixed

- **The finished push lands in Trail** (#417), not on a local page, and signup
  goes to Trail's own front end rather than the shared agents host.
- **A repo read runs in a child process** so the app keeps answering while it
  works, and the digest finishes sending before the child disconnects.
- **Public reads borrow an installation token** instead of falling back to the
  anonymous rate limit.

## 0.18.0

### Added

- **Trail Brain integration** (#322): graft can build a *brain* from a repo and
  carry its rules into every `ask` — a two-way link, so retrieval is shaped by
  the team context a brain accumulates, not the code graph alone.
- **A brain verifies the checkout before it mines** (#344): graft checks the
  working copy against the repo a brain expects, so rules are never mined from
  the wrong tree.

### Fixed

- **A brain refreshes its rules from upkeep** (#343), so a single empty pull no
  longer leaves it stuck without rules.

## 0.17.0

### Added

- **Claude Code sessions now report the dollar value of what graft saved** (#282),
  not just the token count — the running total on the statusline is priced, so
  the payoff of routing a lookup through the graph instead of reading files whole
  is visible in the terminal.
- **`graft init` also writes the Claude Code wiring into `~`** (#276), so
  worktrees and fresh shells created off the same home keep graft available
  instead of losing the hooks and statusline the moment you leave the repo root.

### Fixed

- The **PR-review GitHub App** keeps its review pages on disk (#278) so posted
  links survive a restart, reviews **merged and closed PRs** via the head ref
  diffed against the merge base (#279, #280) so a merged PR keeps a working graph
  link, and **runs each review in its own process** (#281) so one slow review no
  longer blocks the server.
- **Green main** (#277): the telemetry test clears every CI environment variable
  before asserting, and the CodeQL action pins are realigned.

## 0.16.0

### Added

- **`graft init --no-statusline`** (and `GRAFT_NO_STATUSLINE=1`) skips writing
  Claude Code's `statusLine` / `subagentStatusLine`. A custom bar — in the
  project's `.claude/settings.json` or in `~/.claude/settings.json` — stays in
  front: a project-level field would otherwise hide the user-level one. The
  choice is recorded in the wiring stamp, so a later session refresh cannot
  put Graft's bar back. Graft still recognises its own helper
  (`graft-statusline.cjs`) and will update that command on re-init.

## 0.15.0

### Added

- **Swift gets full-fidelity (depth-tier) extraction**, promoted from the
  breadth tier the same way Kotlin was (#130) — whose swift tags query had no
  call captures at all, so Swift repos indexed symbols with zero wiring.
  `tree-sitter-swift` (native, `^0.7.1` — the first release whose install
  compiles the shipped parser instead of regenerating it, which broke under
  npm's hoisting; a root `overrides` entry pins its `tree-sitter` peer for dev
  installs) parses `.swift`. One `class_declaration` node covers `class` /
  `struct` / `enum` / `actor` / `extension`, told apart by their own keyword:
  class and actor → `class`, struct → `struct`, enum → `enum`, `protocol` →
  `interface`, `typealias` → `type`, top-level `let`/`var` → `variable`. An
  `extension Point` node takes the extended type's own name, so its members
  mint as Point methods and member calls on a Point receiver resolve to them.
  The extension node itself is kind `module`, not a second same-named class —
  otherwise every `Point()` call and `: Point` heritage target would go
  ambiguous and drop. `init` becomes a method named after its type (like a
  Java constructor); `func` is a method inside any type and a function
  elsewhere. Calls resolve via `call_expression` with `navigation_expression`
  / `self` / `super` receivers. A bare lowercase call inside a type body is
  ONE edge carrying both of its readings in Swift's own inner-scope-first
  order: the member reading first (owner-qualified index + the in-repo
  ancestor chain — a stdlib call like `contains` inside `extension Set`
  drops instead of binding to an unrelated type's only same-named method, a
  false positive dogfooding on swift-composable-architecture caught), then
  the free-function reading only when no member exists on the chain — so a
  name defined as both yields the member edge alone, as Swift dispatches it.
  `super.method()` resolves against the declaration's own superclass (the
  first `:` entry, which Swift's grammar puts before any protocol), climbing
  past the current class's override. Overloads disambiguate by declared
  arity vs call-site argument count (Java's exact mechanism — defaults and
  variadics make the arity a minimum); an overload set arity can't split
  (`save(Int)` vs `save(String)`) DROPS rather than taking the same-file
  tiebreak, which would stamp whichever overload appears first `extracted`.
  An initializer call (`Animal(legs: 4)` — an ordinary call node, no `new`)
  falls back to class/struct/enum targets once functions find nothing,
  Python's constructor-fallback shape. The `:` inheritance clause yields `extends`
  edges (bare names — Swift can't say syntactically which specifier is the
  superclass), `import` declarations yield module-path import edges, and
  visibility maps to `exported` as only `private`/`fileprivate` hidden —
  Swift's default `internal` is module-wide, which for a one-module repo is
  the API surface. A Swift bindings collector types receivers from the
  confident, syntax-local clues: typed parameters (`func feed(animal:
  Animal)`, argument labels handled), typed properties, initializer-call
  assignments (`let vet = Vet()` — UpperCamelCase callee, the same convention
  trust as Go's `NewX`), and fields bound both bare and `self.`-prefixed —
  so `vet.check()`, `keeper.wave()`, `self.repo.save()`, and type-member
  calls (`Animal.census()`) all resolve through the owner-qualified method
  index. A receiver with no local clue (a chained call's result) stays
  unresolved rather than guessed.
### Fixed

- **`allowScripts` now names R by the identity npm actually matches on.** The
  entry was `tree-sitter-r@1.3.0`, the alias in `dependencies`, but npm derives
  the identity from the resolved package in the lockfile —
  `@davisvaughan/tree-sitter-r@1.3.0`. The old key matched nothing, so the
  grammar's install script counted as unreviewed and was blocked;
  `npm ci --strict-allow-scripts` failed on it. Harmless in practice only
  because the package ships prebuilds for every supported platform. Note the
  `overrides` key must stay the alias — the two fields key differently.
- **`graft check` no longer reports every container-tier node as `removed`.**
  `checkGraph` branched on the depth and breadth tiers but never on the container
  tier the build uses for `.vue`, so `genericLangOf` returned null, a `generic!`
  assertion threw, and the catch swallowed it as a parse failure — every `.vue`
  node fell through to `removed` on a clean build, and the `graft build` the
  check told you to run had already written them. The check now mirrors the
  build's three-way branch, warms the container grammars alongside the generic
  ones, and treats "no tier claims this file" as an explicit case rather than a
  non-null assertion, so the next tier added fails in the type checker instead of
  silently reporting drift. ([#236](https://github.com/trailhq/Graft/issues/236))

### Added

- **Telemetry can now tell "graft saved tokens" apart from "the user was told".**
  `saved_tokens_bucket` counted what graft *computed* — every
  `[graft] tokens saved ≈ N` footer the PostToolUse accumulator swept up — so a
  turn that saved 20,000 tokens in silence and a turn that saved nothing were the
  same number. `session_summary` now also carries `graft_turns_bucket` and
  `reported_turns_bucket`: of the turns that used graft, how many closed with the
  one-line tally `SKILL.md` and `SAVINGS_TURN_NUDGE` both ask for.

  The agent's own prose lives in one place a hook can reach, so at the end of a
  turn that used graft the Stop hook reads the tail of the host transcript named
  on its stdin and checks the reply for a "graft saved ~N tokens" line. Only a
  count of turns is kept, and only as a bucket — no reply, no fragment, not even a
  length. `TELEMETRY.md` documents the local read in full.

  A turn that can't be checked — a host whose Stop hook names no transcript, an
  unreadable file, a Stop racing the transcript write — is counted in *neither*
  total, so the ratio means "of the turns we could read" rather than deflating to
  zero on every editor but Claude Code. One reply is one turn however often Stop
  fires, guarded by the id of the last reply examined.

- **`scripts/tally-audit.mjs`**, the same ratio offline and at full resolution:
  which turns were silent, whether the number the agent reported matched graft's
  own footers, and whether it named the call count. Run it when the aggregate says
  something surprising. It also flags per-turn savings estimates large enough to be
  artifacts rather than savings.


- **`graft init` converges instead of accumulating, and `graft uninstall` removes
  graft entirely.** `init` wrote the files the selected agents needed and never
  looked at the rest, so a repo wired by an older version — or by the same version
  with different `--agents` — kept that run's files forever, and the session-start
  refresh then kept them *up to date*. `init` now retracts every agent it isn't
  about to write, and `graft uninstall` retracts the lot.

  Only graft's own contribution is touched: inside a shared file just the
  marker-fenced block, inside a config just the `graft` key — foreign MCP servers,
  hooks, statuslines and ignore entries survive byte for byte. A file left holding
  nothing is deleted rather than truncated to an empty shell, and the directories
  that empties are pruned. An unparseable config is reported and left alone.
  `uninstall` is dry-run until `-y`.

  The target list is derived from the same registries `init` writes through, so a
  host added later is retractable for free; only a host *removed* from the registry
  needs a hand-written entry, and `LEGACY_TARGETS` says so. Exclusion is by path as
  well as by host id: three hosts write `AGENTS.md`, and keeping any one of them has
  to spare that block.

### Fixed

- **A stale `[mcp_servers.graft]` is now replaced instead of skipped.** The TOML
  writer returned early the moment the header existed, which froze the launch
  command at whatever the first `init` wrote — a repo wired when graft wasn't on
  `PATH` kept the slow `npx` form forever, and no upgrade could correct it. Codex
  and Grok both went through that path. Foreign tables are untouched either way.

- **`.claude/settings.json` no longer accumulates graft's own entries.** The
  allowlist and `footerLinksRegexes` were append-only, so a renamed invocation form
  stayed in the user's settings beside its replacement with nothing able to remove
  it. Both now drop graft's prior entries before adding the current set, the same
  way the hooks merge already did. Scoped to the forms graft is actually invoked as,
  so a hand-written `Bash(graft-mytool:*)` survives.

- **`graft blast` suggests who to tag.** The comment already named the areas a
  diff changes and the areas it can affect; it now names the people behind them,
  read from git history with no API call and no config file. One `git log` per
  area over that area's own files, weighted towards recent work (120-day
  half-life), with areas the diff only *reaches* counted at 0.6 against a changed
  area's 1.0 — the person whose code your change can break is exactly the
  reviewer the diff alone would never surface. The markdown report gains a `Tag:`
  line under the tests line and a collapsed `Who knows this code` table; the
  exported page gains initials badges on each bubble, a *Who knows this* block in
  the detail panel, and a `people` legend toggle.

  A handle is never guessed: only a GitHub noreply commit address resolves to
  `@mention`, and anyone else is printed as a plain unlinked name, because a
  guessed mention pings a stranger. A repo can fix that for good with a
  `.mailmap` entry, which git applies to the names `blast` reads. Merge commits,
  bots, everyone who authored a commit in the diff range, and — for a local run
  with no `--base` — your own git identity are all excluded. `--no-owners` turns
  the layer off; `--pr-author <who...>` takes logins, names or emails; the
  bundled action gains a `suggest-reviewers` input, defaulting true.

## 0.13.0

### Added

- **Grok (xAI) is a first-class `graft init` host.** Detects `~/.grok` or a
  repo `.grok/` and writes `.grok/skills/graft/SKILL.md` plus a repo-level
  `[mcp_servers.graft]` block in `.grok/config.toml` (Grok's MCP config).
  Select it with `graft init --agents grok`.
- **R language support.** `tree-sitter-r` (`npm:@davisvaughan/tree-sitter-r`;
  the unscoped npm name is a squatted placeholder) parses `.R`/`.r` files.
  Plain functions: every `name <- function(...)` / `name = function(...)` /
  `function(...) -> name` assignment becomes a `function` node (the grammar's
  `function_definition` has no name field, so the name comes from the
  enclosing assignment; right-assign has its own AST shape). Classes — R's
  class systems are library convention, not syntax, so they are recognised by
  call idiom: **R6** (`R6::R6Class(...)` — the class node, `public =`/
  `private =`/`active =` entries as methods, `inherit =` heritage, and `self$`/
  `private$`/`super$` calls resolving to the class or its parent), **S4**
  (`setClass()`/`setMethod()` with `contains =` heritage), **S3**
  (`generic.Class <- function()` only when `generic` is registered locally via
  `UseMethod()` or is one of a small curated base-R set — false negatives over
  false positives), and plain-list mixin bundles (`Foo <- list(public =
  list(...), ...)`) that are spliced across classes instead of inherited. An
  untyped `obj$method()` resolves by bare name to a uniquely-named method
  (ambiguous drops). Visibility: a roxygen `#' @export` tag wins; a roxygen
  block without it means "not exported"; no roxygen falls back to the
  leading-dot convention; R6 `private =` members are unexported.
  `library()`/`require()`/`source()` calls are the import edges. Known gaps:
  S3 generics registered in another file aren't seen (per-file pass); S4
  `signature()` multiple dispatch isn't handled; R6 active bindings are
  ordinary methods.
- **Resumable `graft build --deep`.** The concept phase now checkpoints
  summaries to disk atomically as it runs, so a build interrupted by a session
  or rate limit resumes where it stopped on the next run (content-hash cached,
  no repeated LLM cost) instead of restarting from zero.
- **Kotlin gets full-fidelity (depth-tier) extraction**, and **Lua** and **Nix**
  join the breadth tier. **Dart** now indexes top-level functions and consts.
- **Hermes Agent** is a first-class `graft init` host.
- **Every reported edge quotes the source line** where the call or reference
  happens, in the PR comment, the CLI, and one shared helper.

### Fixed

- **PHP.** Enums with array consts stay in the graph; trait-inherited method
  calls (`$this->traitMethod()`) resolve through the `implements` edge;
  attribute usage is wired as `references` edges; anonymous classes are minted
  as nodes with their `implements` edges.
- **Java.** Generic type arguments (`Base<Item>`) no longer become bogus
  `extends`/`implements` edges or poison call resolution; anonymous-class
  methods no longer take the enclosing type's owner, so calls resolve to the
  real method.
- **Python.** Constructor calls (`Foo()`) resolve to the class instead of being
  dropped.
- **Deep tier.** An empty meaning reply is no longer cached as a permanent
  `pending` state, and per-file failures surface instead of the build exiting
  successfully.
- **`graft ask`.** Distinct files are ranked ahead of one file's sibling spans
  under bounded output, and multi-scope workspaces score comparably across
  scopes.
- **Claude hooks, sync-run, and statusline respect `GRAFT_DIR`**, and the hook
  timeout is also read from user-level settings.
- **Ingest** skips the `_build/` directory (the underscore spelling of a build
  tree).

## 0.12.0

### Added

- **Kotlin moves to full-fidelity extraction.** `.kt` and `.kts` files are now
  parsed by a hand-written tree-sitter extractor — the same tier as TypeScript,
  Python, Go, and Java — instead of the generic breadth grammar, so Kotlin
  symbols, call edges, heritage, and imports resolve with scope awareness. The
  kind mapping now matches tree-sitter-kotlin's real node types (the earlier
  attempt reused Java's, which do not exist in the Kotlin grammar and emitted no
  symbols at all): `class_declaration` is re-read off its own keyword into
  class / interface / enum / annotation, `object` and `companion object` become
  classes, secondary constructors and member functions become methods,
  `typealias` becomes a type, and top-level `val`/`var` become variables.
- **Kotlin edges.** Calls resolve through `call_expression` (member calls via
  `navigation_expression`, with `this`/`super` receivers), the `:` heritage
  clause yields `extends` edges, `import_header` yields import edges, and
  `internal`/`private`/`protected` visibility maps to the exported flag.
### Changed

- **graft now collects anonymous usage stats, and the README no longer says it
  doesn't.** We had no way to tell whether a repo ever got past `graft build`,
  or whether an agent reaches for graft over grep once it has — npm downloads
  answer neither. Six events, all buckets and fixed enums: `first_run`,
  `init_completed`, `build_completed`, `build_failed`, `query`,
  `session_summary`. Never your code, file paths, repo name, symbols, queries,
  prompts, or error messages — [`TELEMETRY.md`](TELEMETRY.md) is the complete
  contract and `src/telemetry/contract.ts` enforces it as a hard allowlist, so
  a property that is not in the document cannot be sent even by accident.

  Identity is two random UUIDs (one per machine, one per checkout), derived from
  nothing; events are anonymous in PostHog with no person profile. Nothing is
  sent from a command you run — events queue locally and a detached process
  posts them at most once a day, so no query ever waits on the network.

  Off if you uncheck the box in `graft init`, run `graft telemetry disable`, set
  `DO_NOT_TRACK`, are in CI, or built from source (the key is stamped in only at
  publish time, so forks never send). `graft telemetry debug` prints the exact
  batch your machine would send, and sends nothing.

## 0.11.0

### Fixed

- **Node 24 no longer aborts breadth-tier builds with `Fatal process out of
  memory: Zone`.** The broader `tree-sitter-wasm` grammar bundle avoids the V8
  Turboshaft failure triggered by the previous bundle. CI now exercises every
  breadth grammar under Node 24 to keep that runtime compatibility pinned
  ([#122]).
- **`npm install -g @nanonets/graft@latest` could silently do nothing.** The
  generated shims (`.claude/helpers/graft-*.cjs`, and Codex's
  `~/.codex/hooks/graft/`) locate the installed package at runtime from four
  candidates, and took the *first* one that existed. The first is the absolute
  `dist/claude` path graft happened to be running from when `graft init` ran, so
  switching Node versions (nvm/volta) or moving the install left that directory
  on disk — still first, still winning — and the upgrade replaced a directory
  the shim never looked at. The upgrade appeared to succeed and changed nothing.
  The shims now read each candidate's `package.json` and load the
  **highest-versioned** one. The `npm root -g` subprocess is still reached only
  when all three cheap candidates miss, so hook latency is unchanged.

### Added

- **The wiring now follows the binary.** `graft init` writes files *into* a repo
  (hooks, shims, skill, rule files) and into `~/.codex`; upgrading the npm
  package replaced the binary and touched none of them, so a repo wired by 0.7
  kept 0.7's prompts and 0.7's hook timeouts indefinitely — and nothing
  agent-facing ever mentions `graft init`, so no agent would think to re-run it.
  `graft init` now records a stamp (version, hosts, flags) in
  `graft/.cache/wiring-stamp.json`; every entry point compares it against the
  running binary and re-runs the writes on a mismatch. Hosts come from the union
  of the stamp and what's on disk, so a rule file that went missing is restored
  rather than dropped from all future refreshes. The init flags are replayed, so
  a repo wired with `--no-global` or `--no-hooks` keeps that choice. The refresh
  never builds the graph (it runs at session start, where a rebuild would stall
  the first turn) and is fail-soft throughout.
- **An upgrade nudge.** A machine-global 24h cache
  (`~/.graft/update-check.json` — one registry request a day per machine, not
  per repo), filled by a detached `graft _update-check` child, feeds a one-line
  "newer version available" notice. Hooks only ever *read* that cache; the CLI
  and the MCP server are the fillers, because a hook that shelled out to
  `npm view` would spend its whole timeout on the network.
- Both run from one shared code path, called at three entry points so no host
  is left out: Claude Code's `SessionStart` hook, the MCP server's `initialize`
  (the only channel that reaches Cursor, which has no hooks — the lines ride in
  `instructions`, since stdout carries protocol messages only), and a CLI
  `preAction` hook for every command except `version`, `upgrade`, `mcp` and
  `_update-check`.

## 0.9.0

### Added

- **`graft build --include-dir <name>`** — an explicit, persisted override for
  `SKIP_DIRS` (repeatable: `--include-dir build --include-dir tools`). Some
  ecosystems keep genuine hand-written source under a directory name graft
  otherwise treats as build output (e.g. a `build/` that isn't generated).
  The override is persisted per repo in Git-ignored `.graft/config.json`: set
  it once and every later no-flag `graft build`, plus the hooks/refresh path
  (which never sees CLI flags at all), include it identically. It lifts only
  graft's own skip list — in a
  Git repository, Git's ignore rules stay authoritative, so a directory that
  is both skip-listed and gitignored needs un-ignoring (or `git add -f`) too,
  the same contract indexing already applies to tracked-but-ignored files.
  Dot-directories are never overridable. Reaches the wiring graph, the Tier-2
  markdown/concept pipeline, Go module discovery, and workspace child builds
  alike, and is validated up front (a bare directory name only — no paths, no
  dot-prefixes).

### Fixed

- **`graft map` no longer promotes unrelated methods into hubs and hotspots.**
  A member call with an unknown receiver could be wired to the repository's
  only method with the same bare name, so built-ins such as `Map.set()` inflated
  an unrelated user-defined `set` method. Member calls now require an
  owner-qualified receiver-type match; unresolved calls are dropped rather
  than guessed ([#35]).

- **Indexing now respects `.gitignore`.** In Git repositories, graft indexes
  tracked files plus untracked files that Git does not ignore, so generated
  output such as `Scripts/bundles/` and `Scripts/transpiled/` is no longer
  parsed merely because its extension is supported. Nested ignore files,
  negations, and global Git excludes follow Git's own rules; non-Git directories
  retain the existing filesystem walk and built-in skip list ([#39]).

- **`graft ask` no longer lets normalization undo test-file de-ranking.** Test
  files were penalized before lexical scores were normalized, but the strongest
  test match was still normalized back to the maximum score. The test prior now
  also applies to the final lexical/graph blend, while test-seeking queries keep
  the existing unpenalized behavior ([#37]).

- **`callers` now includes imported functions used as values.** Named imports that
  are passed, returned, or stored are reported as weaker `references` edges,
  while direct invocations remain `calls` ([#34]).

- **The build banner and repo map now name the language, not its parser.** JavaScript
  files (`.js`, `.mjs`, `.cjs`) use the TypeScript grammar internally, and `.jsx`
  uses the TSX grammar, but reporting those parser names made indexed files look
  absent. Coverage now reports `javascript` and `jsx` alongside the existing
  `typescript`, `tsx`, `python`, and `go` labels ([#36]).

- **README: `init` does not write a `CLAUDE.md` section.** Claude Code receives the
  wholly-owned `.claude/skills/graft/SKILL.md`; existing `CLAUDE.md` content is
  never touched ([#36]).

- **Windows: `graft upgrade` no longer reinstalls over an npx run.** The npx-cache check
  matched `/_npx/` against a path that arrives with the platform separator, so it was
  always false on Windows and `graft upgrade` ran `npm install -g` instead of explaining
  that npx already fetches the latest build on every run.

- **Windows: a git worktree kept the graph it was seeded with, but not the record that
  makes it cheap.** The seed's copy filter dropped every sidecar next to the graph — the
  freshness fingerprint included — so the query right behind the seed found no
  fingerprint, could not diff against the parent checkout, and re-parsed the whole repo.
  It answered correctly the whole time, which is why nothing reported it; the only
  visible trace was a `(? files changed)` note instead of a count.

- **`graft init` printed one path with two separators** on Windows (`~\.codex/`), from a
  `/` concatenated onto an otherwise native display path.

- The `windows-latest` CI leg now **gates** rather than merely reporting. The 21 failures
  it shipped with are resolved: two were the real bugs above, most of the rest were tests
  asserting `/` in paths that are deliberately printed with the native separator or
  pointing a child process at `HOME` (Windows reads `USERPROFILE`), and four are now
  explicit named skips — nothing in Node's `fs` can deny a *read* on Windows, and there
  is no exec bit or `SIGTERM` to test.

- **Windows: path scoping and `map` work again.** graft stores a repo-relative path
  for every indexed file — in node ids, `node.path`, the extract cache, the freshness
  fingerprint — and it was produced with `relative()`, which returns the *platform*
  separator. So on Windows every stored path was `src\gate.ts`, while the query layer
  parses those strings with `/` by hand. Nothing errored; it just matched nothing:

  - `ask --in <path>` reported `nothing indexed under "…"` for **every** prefix,
    making path scoping unusable on the platform ([#33]).
  - `map` saw one path segment instead of several, so it emitted one single-file
    "directory" per file — on a large repo spending its whole token budget describing
    ~16 arbitrary files instead of the repo's shape ([#35]).
  - `callers <file.ts>`-style filename lookups missed.

  Repo-relative paths are now normalized to posix once, where they are created
  (`src/util/paths.ts`), instead of defensively at each consumer. Mac and Linux are
  unaffected — the conversion is the identity there, and existing graphs are
  byte-identical. **On Windows every cache key changes**, so the first `graft build`
  after upgrading re-parses the repo once and `graft check` may report drift until it
  runs. One-time, and `graft/` is a local gitignored cache — nothing to migrate.

  CI now runs a `windows-latest` leg, because this whole class of bug is invisible to
  a posix-only matrix.

### Changed

- **`--in` means the same thing on every command.** `ask --in` matched a segment-aware
  path prefix while `grep --in` and `callers --in` matched a bare substring, so
  `grep --in src` also swept up `lib/mysrc/`. All three now use the prefix rule, and
  all three accept either separator (`--in server\src\gpu` works on Windows). A prefix
  matching nothing indexed is now a loud error on all three rather than — for `grep`
  and `callers` — empty output the caller had to interpret.

  This is stricter: a mid-path fragment like `--in gpu` for `server/src/gpu` no longer
  matches. Pass a real prefix (`--in server/src/gpu`), a full file path
  (`--in src/a.ts`), or use `grep`'s pattern to match on content.

- **Duplicate-named definitions no longer silently collide onto one graph node
  id.** A branch-guarded redeclaration, a reopened class, or any other same-name
  definition within a file used to mint the exact same node id as an earlier
  definition, so the second one silently overwrote the first in every id-keyed
  lookup (`callers`, `ask`, MCP tools). Every definition now mints a unique id
  (`~2`, `~3`, ... on a document-order duplicate), and a qualified query
  (`Class.method`) now matches every duplicate, not just the first.

- **UTF-16LE source is now decoded consistently everywhere graft reads repo
  source.** `graft build`'s parse, `check`'s and `fingerprint`'s drift hashes,
  the context summarizer's input, `ask --source`'s span slicer, and `grep` each
  read files with their own `readFileSync(file, "utf8")` — hashing what the
  parser actually sees wasn't guaranteed, and a UTF-16LE file (the common
  encoding Windows tooling writes) got silently mojibake'd by some readers and
  not others. All of them now share one `readSourceFile`, so a file decodes
  identically no matter which command reads it. UTF-16BE, unsupported by
  Node's built-in decoders, is a clean skip (an empty entry) rather than a
  mojibake read.

- **`graft callers`'s zero-hit note now says when the query name itself is
  ambiguous.** When a symbol name is defined more than once, name resolution
  drops a cross-file call to it rather than guessing which definition it means
  — so a zero-hit result could really mean "something calls this, but the edge
  was dropped for being ambiguous." The note now states how many definitions
  share the name.

[#33]: https://github.com/NanoNets/Graft/issues/33
[#34]: https://github.com/NanoNets/Graft/issues/34
[#35]: https://github.com/NanoNets/Graft/issues/35
[#36]: https://github.com/NanoNets/Graft/issues/36
[#37]: https://github.com/NanoNets/Graft/issues/37
[#39]: https://github.com/NanoNets/Graft/issues/39

## 0.8.2

### Fixed

- **`graft ask` no longer buries source under test files on pytest-style repos.** The
  test-de-rank (`isTestPath`) matched test directories (`tests/`, `spec/`) and suffix
  names (`_test`, `.test`, `.spec`) but missed Python's dominant `test_*.py` filename
  **prefix** and `conftest.py`. On repos whose tests live outside a `tests/`-named
  directory (e.g. a `t/unit/` layout), tests were not de-ranked and swamped `ask`
  results. The prefix and `conftest.py` are now recognized.

## 0.8.1

### Changed

- **Every graft query now refreshes the graph before it answers.** Freshness used to be the
  `Stop` hook's job — it rebuilt once the turn had ended — so every query an agent made
  between its first edit and the end of that turn answered from a graph that no longer
  matched the file it had just changed, and it stayed that way indefinitely if the
  background sync failed. Edits made outside the agent (your editor, a branch switch, a
  stash) set no flag at all, so the statusline read `✓ synced` while the graph was behind.

  `ask`, `grep`, `callers`, `skeleton` and `map` now stat the working tree against the last
  build's fingerprint (~3ms) and rebuild only if something moved. `check` is exempt — it is
  the drift report, and refreshing first would make it always say OK.

  A refresh writes only what a query reads: the wiring graph, the `ask` sidecar, and the
  freshness record. It does **not** rewrite the markdown cards, `INDEX.md`, or your
  `.gitignore` — a query is a read, and those stay the job of an explicit `graft build`
  (which is what the Claude Code `Stop` hook already runs at the end of a turn). So the
  retrieval tools are always current, while the markdown you might `grep` by hand can lag
  an edit until the turn ends.

  The refresh is structural and `$0`: it never calls the LLM, so `graft check` still reports
  concept-node drift and stale summaries until you run `graft build --deep` yourself. A
  refresh that fails answers from the graph on disk rather than failing the query.

  ```bash
  graft ask "..." --no-refresh     # answer from the graph exactly as it is on disk
  GRAFT_NO_REFRESH=1               # same, for every command in the process
  ```

### Added

- **Incremental extraction.** `graft build` memoizes each file's parse under `graft/.cache/`
  and replays the files whose bytes have not moved, so a rebuild costs roughly the files
  that changed: on this repo (124 files) **0.74s cold against 0.18s after one edit**. Output
  is byte-identical to a cold build. The memo is discarded automatically when the extraction
  code or the graft version changes, so a stale parse can't outlive an upgrade. `graft build`
  now reports `parsed: N of M files (K replayed from cache)`, and `graft build --no-reuse`
  forces a cold parse of everything.

  Only the *parse* is skipped — every file is still read and hashed on every build. A stat
  may decide whether a query bothers rebuilding; it may not decide what the rebuild itself
  looks at, or `graft check` (which always re-hashes) could report drift that the `graft
  build` it recommends refuses to repair.

- **`GRAFT_REFRESH=hash`** — confirm every file by hashing its contents instead of trusting
  size and mtime, for tooling that rewrites files while preserving both.

### Fixed

- **A git worktree is no longer blind.** `graft/` is gitignored, so `git worktree add`
  never checks it out — and the graph is the only thing the MCP tools read. Every tool in
  a fresh worktree answered `no matching nodes` / `no graph found` for the whole session,
  and `INDEX.md` and the cards were missing too, so `grep` and the repo map came up empty.

  A query in a worktree now copies the parent checkout's graph and query sidecars in, then
  treats the difference between the two checkouts as ordinary drift. The worktree's `.git`
  is a file naming its parent, so there is nothing to configure; the copy is $0 and
  offline, and the Tier-2 meaning layer survives it (a cold rebuild would have thrown away
  every summary you paid for and re-parsed the repo). `graft build` in a worktree starts
  from the same copy, so it is incremental too — and it is what writes the worktree's
  cards and `INDEX.md`, generated from *this* checkout's code rather than copied from the
  parent's branch. A query still writes only what a query reads.

  Reads the parent, never writes to it. No-ops unless there is genuinely a built parent
  checkout on disk — a fresh clone, CI, or a cloned (rather than worktree'd) cloud session
  behaves exactly as before. `GRAFT_NO_SEED=1` turns it off.

## 0.8.0

### Changed

- **`graft init` now asks which agents to wire, instead of writing files for every
  agent it detects.** Detection keyed off directories in `$HOME`, so anyone who had
  tried several coding CLIs got instruction files and MCP configs for all of them —
  plain `graft init` effectively behaved like `--all-agents`. On a terminal it now
  shows every known agent, which ones were detected, and the exact files each would
  write, and wires only what you select (Claude Code pre-selected).

  **Migration —** `graft init` in CI, a Dockerfile, or any non-interactive shell now
  writes **nothing** and prints the command to run instead. Add `--yes` for the old
  behaviour, or `--agents <ids>` to be explicit:

  ```bash
  graft init --yes                  # wire every detected agent (pre-0.8 default)
  graft init --agents claude        # or name them
  ```

### Added

- **`graft init --dry-run`** — print every path `init` would touch, then exit without
  writing. Out-of-repo writes get their own section.
- **`graft init --no-global`** — skip every write outside the repo. Selecting the
  `agents` host writes to `~/.codex/config.toml`, `~/.codex/hooks.json`, and
  `~/.codex/hooks/graft/`; those are user-level and apply to every repo you open with
  Codex, and previously nothing suppressed the `config.toml` write (`--no-hooks` only
  covered the other two). These are now labelled `machine-wide` in the picker.
- **`graft init --yes`** — wire every detected agent without prompting.

## 0.7.0

### Changed

- **`graft/` is now a local, git-ignored cache, not a committed artifact.** Every
  `graft build` adds `graft/` to the repo's `.gitignore` itself, so the graph is
  regenerated locally (like `node_modules`) rather than shared through git. Commit
  `.claude/` (hooks, skill, statusline, `.mcp.json`) so teammates' agents pick graft
  up; each teammate runs `graft build` for their own graph. `graft check` is now a
  local freshness signal rather than a CI merge gate.

### Removed

- The `bench/` benchmark harness is no longer part of the published repo.

## 0.6.0

Consolidates the structural-traversal surface and wires the MCP server into
Claude Code. **Breaking** — see migration below.

### Breaking

- **Removed `graft callees` and `graft impact`.** Both fold into `graft callers`:
  - `graft callees <symbol>` → `graft callers <symbol> --direction out`
  - `graft impact <symbol> -d N` → `graft callers <symbol> --depth N`
  - `graft callers` with no new flags is unchanged (defaults `--direction in --depth 1`).
- **Removed MCP tools `graft_callees` and `graft_blast_radius`.** The `graft_callers`
  tool now takes optional `direction` (`in`|`out`, default `in`) and `depth`
  (default `1`) parameters covering both:
  - callees → `graft_callers { direction: "out" }`
  - blast radius → `graft_callers { depth: N }` (accepts a file path or symbol,
    same file-seed aggregation the old `graft_blast_radius` did).

  Rationale: a coding-agent tool-selection experiment showed agents never picked
  `graft_blast_radius`/`impact` (they reconstructed it by calling `callers`
  repeatedly) and never picked `callees` (they read the named file instead). One
  well-named command with flags is selected more reliably than three.

### Added

- `graft callers --direction <in|out>` — walk incoming (callers, default) or
  outgoing (callees) edges.
- `graft callers --depth <n>` — walk transitively out to depth N for the full
  blast radius (default 1 = direct edges only). For a file seed at depth >1 the
  walk aggregates over the symbols the file defines.
- `graft init` now registers the graft MCP server in the project's `.mcp.json`
  for Claude Code (previously Claude Code got only hooks + statusline + skill).
  Restart Claude Code to load it. Existing `.mcp.json` servers are preserved.

### Changed

- `graft mcp --help` and docs now list the full tool set
  (`graft_ask`, `graft_callers`, `graft_grep`, `graft_skeleton`, `graft_map`,
  `graft_check`) instead of only three.
- The bundled Claude Code skill and other-agent instructions document the
  consolidated `callers` flags.
