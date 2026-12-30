# Program resume (OSC 7577)

Implements the terminal side of the [Program Resume Protocol](https://www.superlogical.com/rex/docs/build/program-resume), revision 0.6. A program in a pane reports the command that brings it back. When the pane's process is lost (reboot, daemon crash or restart, workspace sleep) and the pane starts again, Orca runs that command.

## Who does what

The **terminal daemon** owns the whole protocol: it starts the pane, sees every output byte whether or not an app is connected, and outlives the app. SSH hosts get the feature because their `orcad` runs the same daemon. The **app** only decides, per start, what a pane may do, with one optional `createOrAttach` field:

| `programResume`                       | Pane gets a token | Stored record                              |
| ------------------------------------- | ----------------- | ------------------------------------------ |
| absent (setting off, or an older app) | no                | deleted                                    |
| `track`                               | yes               | deleted: something else starts here        |
| `restore`                             | yes               | run in place of `command`, if there is one |

Only the main process starting a saved pane again (`pending-terminal-start.ts`) sends `restore`; every other start, including panes the window starts itself, sends `track` while the setting is on. Attaching to a running pane changes nothing. An older daemon ignores the field, so nothing resumes and nothing breaks.

## Precedence

**When an agent supports both Orca's native resume and this protocol, Orca's native resume wins.** Native resume means the hooks and `agent-resume-argv` path, which also restores the pane's account, launch settings and permissions.

| Orca has, for this pane                                                              | Start     | Result                                                                                     |
| ------------------------------------------------------------------------------------ | --------- | ------------------------------------------------------------------------------------------ |
| A resume command, saved agent record, or hook row with a provider session            | `track`   | Native resume runs. The OSC 7577 record is discarded, and the resumed agent reports again. |
| A native resume it _refused_ (for example, the conversation is open in another pane) | `track`   | The record must not bring back what Orca just declined.                                    |
| Nothing (no integration, hooks off, or a program that is not an agent)               | `restore` | The OSC 7577 record runs, also in place of relaunching the tab's agent from scratch.       |

## Token

- 32 characters of base64url from `randomBytes(24)`, new for every pane start, set last so no caller can override it.
- `OSC7577_TOKEN` inherited by an Orca process is dropped at bootstrap with the other pane identity variables.
- It lives in daemon memory and the pane's environment. The one exception is the live-handover bundle (0600, deleted on import): the running programs keep the old token, so the next daemon gets it together with the pane's records.
- No token, so no feature: when the daemon runs as root, and in the in-process PTY fallback. WSL panes of a Windows host get the token only in the Windows environment, which `wsl.exe` does not pass on, so nothing in them reports.

## Accepting a report

`program-resume-scanner` finds complete `OSC 7577` sequences in raw PTY output (body up to 8192 bytes; longer ones are ignored). It is a reduced copy of the OSC 7501 scanner's framing (`src/shared/program-status/osc-scanner.ts`), with one difference the spec requires: a frame ended by anything but BEL or ST was cut short and is dropped, where OSC 7501 follows xterm and parses it. `program-resume-report` then follows the spec's order:

1. `mac` last and correct, compared in constant time; `time` within 60 s and not older than the last accepted for that pid. Failure: **ignored**, no effect.
2. Strict grammar, `need`, `argv` xor `clear`, absolute `cwd` (on Windows a drive or UNC path), at most 256 arguments. Failure: **rejected**, the owner's record is removed.
3. The owner is alive, has our uid, and has the same controlling terminal as the pane's root process (skipped for `clear`, whose owner may already be exiting). On Windows the owner must be attached to the pane's console instead; its parents prove nothing there, because Git Bash's `exec` (as in npm's shims) leaves a program whose parent has exited. Failure: **rejected**.

Step 3 reads the process table asynchronously, so each pane handles its reports through one queue, in stream order. A pane that closes, sleeps or changes hands stops accepting reports at once, so a lookup still in flight cannot write a record back. A record keeps the owner's pid and ancestor pids, `argv`, and the folder: the `cwd` key, else the owner's folder read from the OS (not on Windows, which offers no way to read it). OSC 7 is never used. No terminal sequence other than a valid OSC 7577 changes a record.

## Storing

One file per pane in `<userData>/daemon/program-resume/` (folder 0700, files 0600, atomic writes; on Windows the user's own profile folder keeps them private), written on every change because a crash gives no chance to save. Each pane's reads and writes run asynchronously in one queue. A failed write is logged and costs that resume, never a terminal.

| Event                                                                                              | Record            |
| -------------------------------------------------------------------------------------------------- | ----------------- |
| `clear`, or a rejected report                                                                      | removed now       |
| Pane closed (`kill`)                                                                               | removed now       |
| Workspace sleep (`kill` with `keepProgramResume`)                                                  | kept              |
| Owner exits, or the shell exits normally                                                           | removed 2 s later |
| Shell killed by a signal or for an unknown cause (macOS `login` hides it), daemon stops or crashes | kept              |

The 2 s delay is the spec's "exited shortly before the terminal ended": at shutdown programs die before the daemon, and the daemon's own stop cancels pending removals. Owner exit is noticed with `kill(pid, 0)` within 1 s of the pane's next output while it has records: whatever runs next, the shell's prompt first, writes to the terminal, so nothing polls an idle pane. Files untouched for 90 days are deleted when a daemon starts.

## Restoring

1. Read the file and delete it before starting anything, so a resume that fails or crashes Orca is not retried. The program's own report renews it. Only when no shell could be started at all is the record put back, because the command was never tried.
2. Discard it if the writer differs (uid, or the user name on Windows), or if a folder from the `cwd` key is gone.
3. Choose one record: drop any whose ancestor also has one, then take the most recently accepted.
4. Start the user's normal shell in the program's folder, so hooks such as direnv prepare the right environment, and once it is ready type one line:
   - **Plain command:** if every argument is made only of ASCII letters, digits and `_ . / : @ + , = -` (no leading `=`), the command itself, such as `agent --resume 1234`, as Orca's native resume does. It reads naturally and its shell history entry can be run again. On Windows the set must hold for cmd, PowerShell and Git Bash at once: no `\`, `,` or `@`, and a leading `-` only on a bare flag name, because Windows PowerShell splits `-a.b` and drops `--`.
   - **Anything else on Windows:** cmd and PowerShell parse every line as source, so each argument is quoted for the pane's shell family (cmd, PowerShell or Git Bash), which Orca's spawn passes as `programResumeShell`, with Orca's startup quoting (`buildShellCommandFromArgv`). Windows PowerShell 5.1 mangles an empty argument, a `"` or a trailing `\`, and hands an unspaced argument to a `.cmd` shim such as npm's unquoted, where cmd runs `& | < > ^` and expands `%`; a command with any of those is not resumed in PowerShell and the pane starts a plain shell.
   - **Anything else elsewhere:** `/bin/sh '<dir>/run.sh' <id>`. Orca first writes `<id>.argv`: the folder, then one argument per line. Control characters are refused at parse time, so lines are unambiguous. `run.sh` reads the file into `"$@"`, deletes it, enters the folder and `exec`s. The pane first shows the command, with non-printable and direction-changing characters escaped.

**Deviation from the spec:** it says a terminal must not build shell source from any part of an argument. Plain commands do, limited to characters that no supported shell expands, splits or quotes, and so do quoted commands on Windows, which offers no other way; on macOS and Linux no other argument ever becomes shell source. An alias or function named like the program applies to a plain command, as when the user types it.

Either way the program sees the environment the shell's startup files made, and it is the shell's foreground job, so Ctrl-Z and exit return to a prompt.

## User control

`resumeTerminalPrograms`, a host-owned setting, on by default, in Settings > Terminal.

## Known limits

- A folder that the program did not name and that is gone falls back to the shell's own. On Windows a program that does not send `cwd` resumes in the pane's folder.
- On Windows a command with an empty argument, a `"`, a trailing `\` or one of `& | < > ^ %` does not resume in PowerShell.
- An agent whose folder Orca's launch refuses (such as a drive root) is not resumed.
- A command run through `run.sh` skips Orca's `claude` and `codex` shell functions. Agents that Orca resumes itself are not affected.
- A pane's session keeps the agent identity and environment of the tab it belongs to, as it had before the restart, whatever program resumes in it.
- A pane closed before it ever started again sends no `kill`, so its file stays until the 90-day cleanup.
- The last accepted times are not handed over, so for up to 60 s after a live handover an older report could replace a newer one.
- A report split across the instant of a live handover is lost, as the spec asks of an incomplete report.
