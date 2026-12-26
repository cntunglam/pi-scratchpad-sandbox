---
name: scratchpad
description: Use the session scratchpad and scratch_bash for throwaway scripts, benchmarks, prototypes, and inspecting external repositories without touching the project.
---

# Scratchpad workflow

The session's scratchpad directory is shown in the `<scratchpad>` system-prompt section. Use it for anything temporary so the project tree stays clean.

## Basics

- Run scratch commands with `scratch_bash` (not the regular `bash`): it starts in the scratchpad, can read the project, and writes only inside the scratchpad.
- Name files with absolute paths inside the scratchpad (for example `$PI_SCRATCHPAD_DIR/probe.mjs`).
- Copy a result into the project with the `write` tool, not by writing through the sandbox.
- Call `scratch_status` if you need the current limits, readable paths, secret patterns, or network rules.

## Inspecting an external repository

```bash
# scratch_bash with network: true
git clone --depth 1 https://github.com/example/repo "$PI_SCRATCHPAD_DIR/repo"
cd "$PI_SCRATCHPAD_DIR/repo" && ls && rg "pattern"
```

Do not use `fetch_content` or similar web tools to clone repositories for inspection; their caches live outside the scratchpad. Use web tools only for pages or READMEs you will not inspect as a tree.

## Running a benchmark or prototype

```bash
mkdir -p "$PI_SCRATCHPAD_DIR/bench" && cd "$PI_SCRATCHPAD_DIR/bench"
echo 'const t = performance.now(); /* ... */ console.log(performance.now() - t)' > bench.mjs
node bench.mjs
```

Keep the scripts and results in the scratchpad; copy only the final code or report into the project with `write`.

## Network and limits

- Set `network: true` only when the command downloads or uploads (`git clone`, `npm install`, `pip install`, `curl`).
- The user approves network per command unless `/scratchpad network on` was set; configured allowed domains can skip the prompt, and denied domains are blocked.
- Defaults: 10 minutes of CPU and ~2 GiB per written file. The sandbox is not a security boundary; do not rely on it for hostile code.
- Cleanup of old scratchpads from other sessions is `/scratchpad clean [days]` (default 7).
