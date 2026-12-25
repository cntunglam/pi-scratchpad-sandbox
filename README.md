# pi-scratchpad-sandbox

A [Pi](https://pi.dev) extension that lets Pi run throwaway code in a sandboxed scratchpad, without changing your normal workflow.

Each session gets its own temporary directory, and Pi is told to use it for experiments, cloned libraries and one-off scripts. On macOS, Pi also gets a `scratch_bash` tool that runs commands there inside an OS sandbox. The regular `bash` tool keeps working as usual in your project.

## Install

```bash
pi install npm:pi-scratchpad-sandbox
```

| Platform | Scratchpad | Sandboxed `scratch_bash` |
|---|---|---|
| macOS | Yes | Yes, with `sandbox-exec` |
| Linux, WSL, Windows | Yes | No. Commands there run with the regular `bash` tool, unsandboxed |

## What sandboxed commands can do

| | Rule |
|---|---|
| Write | Only the scratchpad, plus the lock files of pnpm 12 in `/tmp/pnpm-store-operation-locks-<uid>` |
| Read | The project, system files, and common toolchains such as `~/.nvm` and `~/.pyenv` |
| Not readable | The rest of your home directory, other sessions' scratchpads, and files named `.env`, `.env.*`, `.envrc` or `.npmrc` outside the scratchpad. Templates such as `.env.example` are readable |
| Network | Off. The first command that asks for it opens a dialog, and your answer applies until the session ends or Pi reloads. `/scratchpad network on` or `off` changes it for commands started afterwards. Without a UI (`pi -p`) it stays off |
| Environment | `PATH`, locale and terminal variables only, so API keys are not passed on |

`HOME` and `TMPDIR` point into the scratchpad, so package caches land there too. `$PI_SCRATCHPAD_DIR` holds its path. If the sandbox cannot start, the command does not run.

Two checks cover Pi's own tools, which run outside the sandbox:

- A `bash` command that names the scratchpad needs your approval. Without a UI it is blocked.
- `read`, `write` and `edit` refuse a symlink in the scratchpad that leads out of it.

## Commands

- `/scratchpad` shows the directory, its size and the sandbox state.
- `/scratchpad network on|off` allows or refuses network access for this session.
- `/scratchpad clean [days]` deletes scratchpads of other sessions that were last used more than `days` ago (default 7), after you confirm. A session that is still open but idle for that long counts as unused.

Nothing is deleted automatically, but the directories live in `/tmp` on macOS and the system's temporary folder elsewhere, which the system may clear.

## Limits

This limits the damage from mistakes and from running unfamiliar code. It is not a replacement for a virtual machine when you run code you know is hostile.

- Only `scratch_bash` is sandboxed. Pi's other tools, extensions and MCP servers are not.
- The `bash` check looks for the scratchpad's path in the command. It catches mistakes, not deliberate workarounds.
- Once you allow the network, sandboxed code can send anything it can read, including your project's source, and can reach services on your machine and local network.
- Secrets in other project files are readable. The rule for `.env` goes by the real file's name, so a `.env` that links to `config/production` is readable.
- The symlink check runs before Pi starts a tool call. A `scratch_bash` command running at the same time could plant a link after it.
- Only the session's own directory counts as the project. In a subdirectory of a repository, git does not find the repository from `scratch_bash`.
- Some tools do not work in `scratch_bash`: tools that start their own sandbox, such as `swift build`; `ps`; and programs that prompt through `/dev/tty`.
- pnpm 12 shares its lock files between all your projects, so sandboxed code can make pnpm 12 wait or fail elsewhere. If it keeps failing after the code has stopped, delete the lock directory. Sandboxed code can also store its own files there under a `.lock` name, which other sandboxed sessions can read. It cannot delete lock files or put links there.
- Unix sockets work only inside the scratchpad. A long custom session id can push their paths over macOS's 104-byte limit.
- Sandboxed code can learn file names and sizes outside the scratchpad, but not contents.
- There is no limit on CPU, memory or disk use, and background processes can outlive the command. They stay sandboxed.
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
