# Changelog

## [0.2.0] - 2026-12-26

### Added

- Linux sandbox using bubblewrap (`bwrap`).
- Per-command network approval with configurable allowed and denied domains, and session/project domain grants.
- Global and project configuration files for extra readable paths, environment names, secret patterns, CPU/file limits, enable toggle and network policy.
- CPU time and file size limits, plus background process cleanup on macOS.
- `/scratchpad` settings menu, status output, `enable`/`disable`, `network on|off|ask`, `--no-scratchpad` and argument completions.
- `scratch_status` tool, bundled `scratchpad` skill and an extension status line.
- Gallery preview image and README preview.

### Fixed

- Block `.env` symlink targets on macOS.
- Use the git repository root when the session starts in a subdirectory.
- Shorten scratch directory names for Unix socket path limits.
- Isolate pnpm lock files on macOS and narrow metadata reads to an allowlist.

## [0.1.1]

### Added

- Link to the source repository in the package metadata.

## [0.1.0]

### Added

- Per-session scratchpad directory, described to the model in the system prompt.
- `scratch_bash` tool that runs commands sandboxed in the scratchpad on macOS, with network access on approval.
- `/scratchpad` command to show the scratchpad and delete unused ones.
