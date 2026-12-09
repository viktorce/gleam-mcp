# Serena vs Gleam MCP on Lustre

The benchmark uses [Lustre v5.8.0](https://github.com/lustre-labs/lustre/tree/43d50c6b75a71b04622b3e944a33d720e55b472e), a Gleam web framework. The pinned checkout includes the main library and its tests. Example apps are outside the workload. Both arms use Gleam 1.19.2 and the same downloaded packages, including Lustre's vendored path dependency. Serena 2.1.0 runs directly with its Gleam LSP adapter and rename enabled.

## Prepare the fixture

Use an existing local installation of Serena 2.1.0, Gleam 1.19.2, Node.js, and, for the agent suite, an authenticated Claude Code CLI. The harness installs nothing. Build this project's MCP server with `npm run build` before running it.

Create a disposable directory outside your checkout. Clone Lustre at the pinned revision with an empty Git configuration and a scratch home. Fetch only the packages in Lustre's checked-in manifest, then check both targets offline.

```sh
scratch=$(mktemp -d /private/tmp/gleam-lustre.XXXXXXXX)
mkdir -p "$scratch/home" "$scratch/tmp"
gleam_bin=$(command -v gleam)
serena_bin=$(command -v serena)
test -x "$gleam_bin" && test -x "$serena_bin" || exit 1

env -i PATH=/usr/bin:/bin HOME="$scratch/home" GIT_CONFIG_NOSYSTEM=1 \
  GIT_CONFIG_GLOBAL=/dev/null /usr/bin/git -c core.hooksPath=/dev/null clone \
  --depth 1 --branch v5.8.0 https://github.com/lustre-labs/lustre.git "$scratch/lustre"
test "$(git -C "$scratch/lustre" rev-parse HEAD)" = 43d50c6b75a71b04622b3e944a33d720e55b472e || exit 1
(
  cd "$scratch/lustre" &&
    env -i PATH=/opt/homebrew/bin:/usr/bin:/bin HOME="$scratch/home" \
      TMPDIR="$scratch/tmp" "$gleam_bin" deps download
)
test -z "$(git -C "$scratch/lustre" status --porcelain)" || exit 1
```

Pass a macOS `sandbox-exec` profile to the runner. It should block network access and user data, allow reads for the installed tools and this repository, and limit writes to the disposable directory. For example, start with this profile and substitute absolute, canonical paths. Allow read access to the Node or Serena installation if it lives inside your real home directory. Do not include credentials or other repositories.

```scheme
(version 1)
(allow default)
(deny network*)
(deny file-read* (subpath "/Users/your-name"))
(allow file-read-metadata (subpath "/Users/your-name"))
(allow file-read* (subpath "/absolute/path/to/gleam-mcp")
                  (subpath "/absolute/path/to/serena-installation"))
(deny file-write*)
(allow file-write* (subpath "/private/tmp/gleam-lustre.your-suffix") (literal "/dev/null"))
```

Save it as `$scratch/offline.sb`. Warm the compiler cache outside the timed runs.

```sh
(
  cd "$scratch/lustre" || exit 1
  for target in erlang javascript; do
    env -i PATH=/opt/homebrew/bin:/usr/bin:/bin HOME="$scratch/home" TMPDIR="$scratch/tmp" \
      /usr/bin/sandbox-exec -f "$scratch/offline.sb" "$gleam_bin" check --target "$target" || exit 1
  done
)
```

## Run and render

```sh
node benchmarks/run.mjs --fixture "$scratch/lustre" --serena "$serena_bin" \
  --gleam "$gleam_bin" --scratch "$scratch" --sandbox "$scratch/offline.sb" --repeat 5

node benchmarks/run.mjs --fixture "$scratch/lustre" --serena "$serena_bin" \
  --gleam "$gleam_bin" --scratch "$scratch" --sandbox "$scratch/offline.sb" \
  --claude "$(command -v claude)" --repeat 3

node benchmarks/render.mjs reports/lustre
```

Open `reports/lustre/report.html`. The output folder must be ignored by Git. Add `--only rename-function` with `--repeat 1` to try one pair. Each Claude Code session costs up to its $0.50 budget, plus any overrun on the turn that crosses the limit. The runner uses an existing CLI account, Claude Code's restricted mode, a narrow set of built-in file tools, and only the arm's MCP server. Compiler and MCP subprocesses get a scratch home, a scrubbed environment, and the offline profile. The harness runs the compiler after the model exits.

## What is measured

- **Agent sessions.** Three rename tasks test a cross-file function, a function name shared by other modules, and an opaque type variant. Each arm gets the same prompt, model, effort, and built-in tools. Each starts in a fresh copy of the fixture. The outer harness checks the exact expected diff and checks both Gleam targets. It records solve rate, wall time, cost, turns, tool calls, server calls, changed files, API retries, and token usage. The reported cost is Claude Code's estimate.
- **Direct MCP calls.** Document symbols, workspace search, typed signatures, references, go-to-definition, package API search, and the same renames. Initialization and listing are timed separately from the tool response. The first symbol call includes lazy LSP startup. The remaining read probes share that session. Each rename gets a fresh server. Exact reference-site coverage, serialized response size, and compiler-verified edits are recorded where applicable.
- **Presentation.** The report uses the paired bars, light and dark palette, cards, tables, and tooltip code adapted from the local Elm LSP benchmark. The two suites separate repeatable tool behavior from the model's task choices. The measurements pertain to this commit, toolchain, machine, model, and configuration.

The direct Serena arm uses its standard tool context. The agent arm exposes Serena's symbol navigation, rename and diagnostics tools. Both MCP processes have no network access. The agent cannot run shell commands through either arm.
