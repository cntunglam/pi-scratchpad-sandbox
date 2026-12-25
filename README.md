# pi-scratchpad-sandbox

A [Pi](https://pi.dev) extension that lets Pi run throwaway code in a sandboxed scratchpad, without changing your normal workflow.

Each session gets its own temporary directory, and Pi is told to use it for experiments, cloned libraries and one-off scripts. Pi also gets a `scratch_bash` tool that runs commands there inside an OS sandbox: Seatbelt on macOS, bubblewrap on Linux. The regular `bash` tool keeps working as usual in your project.

## Install

```bash
pi install npm:pi-scratchpad-sandbox
```

On Linux, install bubblewrap first (`sudo apt install bubblewrap` or your distribution's package).

| Platform | Scratchpad | Sandboxed `scratch_bash` |
|---|---|---|
| macOS | Yes | Yes, with `sandbox-exec` |
| Linux | Yes | Yes, with bubblewrap (`bwrap`) |
| Windows | Yes | No. Commands there run with the regular `bash` tool, unsandboxed |

## What sandboxed commands can do

| | Rule |
|---|---|
| Write | Only the scratchpad. pnpm 12.8.2+ keeps its lock files in `$XDG_RUNTIME_DIR` inside the scratchpad; older pnpm on macOS may also write them in `/tmp/pnpm-store-operation-locks-<uid>` |
| Read | The project, system files, and common toolchains such as `~/.nvm` and `~/.pyenv` |
| Not readable | The rest of your home directory, other sessions' scratchpads, and files named `.env`, `.env.*`, `.envrc` or `.npmrc` outside the scratchpad. Templates such as `.env.example` are readable. On macOS the rule goes by the real file's name, so a `.env` that links to `config/production` is readable; on Linux that target is hidden too |
| Network | Off. Each `scratch_bash` command that sets `network` (a download or upload) opens a dialog, and your answer applies to that command only. `/scratchpad network on` or `off` overrides it for the session, and `/scratchpad network ask` restores the per-command dialogs. Without a UI (`pi -p`) it stays off |
| Environment | `PATH`, locale and terminal variables only, so API keys are not passed on |

`HOME` and `TMPDIR` point into the scratchpad, so package caches land there too. `$PI_SCRATCHPAD_DIR` holds its path. If the sandbox cannot start, the command does not run.

Two checks cover Pi's own tools, which run outside the sandbox:

- A `bash` command that names the scratchpad needs your approval. Without a UI it is blocked.
- `read`, `write` and `edit` refuse a symlink in the scratchpad that leads out of it.

## Commands

- `/scratchpad` shows the directory, its size and the sandbox state.
- `/scratchpad network on|off|ask` allows or refuses network access for this session, or asks for each command that needs it.
- `/scratchpad clean [days]` deletes scratchpads of other sessions that were last used more than `days` ago (default 7), after you confirm. A session that is still open but idle for that long counts as unused.

Nothing is deleted automatically, but the directories live in `/tmp` on macOS and the system's temporary folder elsewhere, which the system may clear.

## Limits

This limits the damage from mistakes and from running unfamiliar code. It is not a replacement for a virtual machine when you run code you know is hostile.

- Only `scratch_bash` is sandboxed. Pi's other tools, extensions and MCP servers are not.
- The `bash` check looks for the scratchpad's path in the command. It catches mistakes, not deliberate workarounds.
- Once you allow the network for a command, sandboxed code can send anything it can read, including your project's source, and can reach services on your machine and local network. One approved command can make any number of requests; the dialog approves the command, not each connection.
- Secrets in other project files are readable. On macOS the rule for `.env` goes by the real file's name, so a `.env` that links to `config/production` is readable.
- The symlink check runs before Pi starts a tool call. A `scratch_bash` command running at the same time could plant a link after it.
- The sandbox reads the git repository root when the session runs inside a repository, so git can read the whole repository. `scratch_bash` still starts in the scratchpad, so name the project path explicitly (for example `git -C <path>`).
- Some tools do not work in `scratch_bash`. On macOS: tools that start their own sandbox, such as `swift build`; `ps`; and programs that prompt through `/dev/tty`. On Linux: programs that prompt through `/dev/tty`; bubblewrap needs unprivileged user namespaces enabled, and if it cannot start, the command does not run.
- On macOS, older pnpm versions and tools that ignore `$XDG_RUNTIME_DIR` share lock files in `/tmp/pnpm-store-operation-locks-<uid>` between all your projects, so sandboxed code can make them wait or fail elsewhere. If it keeps failing after the code has stopped, delete the lock directory. Sandboxed code can also store its own files there under a `.lock` name, which other sandboxed sessions can read. It cannot delete lock files or put links there.
- Unix sockets work only inside the scratchpad, and their path must fit macOS's 104-byte limit (108 on Linux). The per-session directory name is a short hash, so this depends on the path inside the scratchpad.
- On macOS, sandboxed code can stat paths on a narrow metadata allowlist (the project, toolchains, system directories and their parent directories), but cannot stat or read other paths outside the scratchpad.
- CPU time is limited to 10 minutes per command and each written file to 2 GiB. Memory and total disk use are not limited. On macOS, background processes can outlive the command; on Linux they run in the sandbox's private PID namespace and end with it.
- Apple marks `sandbox-exec` as deprecated.

## Development

```bash
npm install --ignore-scripts
npm run check
npm test
pi -e .
```

## License

MIT
