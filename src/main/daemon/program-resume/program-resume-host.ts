import { randomBytes } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { buildShellCommandFromArgv } from '#shared/agent-launch/startup/tui-agent-startup-shell'
import {
  PROGRAM_RESUME_TOKEN_ENV,
  type ProgramResumeMode,
  type ProgramResumeShell
} from '#shared/terminal/pty/program-resume-mode'
import { isUnsafeAgentStartupCwd } from '../../providers/working-directory/default-cwd'
import type { TerminalExitCause } from '#shared/terminal/pty/lifecycle/terminal-exit-cause'
import {
  EXIT_GRACE_MS,
  ProgramResumePane,
  type ProgramResumePaneState
} from './program-resume-pane'
import { ProgramResumeStore, type ProgramResumeRecord } from './program-resume-store'

type StartOptions = {
  sessionId: string
  cwd?: string
  env?: Record<string, string>
  command?: string
  startupNotice?: string
  shellReadySupported?: boolean
  programResume?: ProgramResumeMode
  programResumeShell?: ProgramResumeShell
}

type ProgramResumeStart<T> = {
  opts: T
  /** Undefined when this pane may not report. */
  pane?: ProgramResumePane
  /** Nothing was started, so the command was never tried and may run on the next start. */
  undo: () => void
}

/** The record to run: an ancestor brings back what it started, then the latest report wins. */
export function chooseProgramResumeRecord(
  records: readonly ProgramResumeRecord[]
): ProgramResumeRecord | undefined {
  const owners = new Set(records.map((record) => record.pid))
  return records.findLast((record) => !record.ancestors.some((pid) => owners.has(pid)))
}

/** Folders may be gone by now: only one that the program named itself is worth losing the resume. */
async function withPresentFolders(
  records: readonly ProgramResumeRecord[]
): Promise<ProgramResumeRecord[]> {
  const checked = await Promise.all(
    records.map(async ({ cwd, ...record }): Promise<ProgramResumeRecord | null> => {
      if (cwd !== undefined && (await isDirectory(cwd))) {
        return { ...record, cwd }
      }
      return record.cwdRequired ? null : record
    })
  )
  return checked.filter((record) => record !== null)
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/** Program Resume (OSC 7577) for every pane of one daemon. See README.md. */
export class ProgramResumeHost {
  private readonly store: ProgramResumeStore | null
  private readonly panes = new Map<string, ProgramResumePane>()
  private readonly removals = new Map<string, NodeJS.Timeout>()

  constructor(dir: string | undefined) {
    // A root daemon would hand its rights to any program that kept the token.
    const supported = process.getuid?.() !== 0
    this.store = dir && supported ? new ProgramResumeStore(dir) : null
    void this.store?.prune()
  }

  /** Settles what a new pane process gets; its stored record is spent whatever the answer. */
  async beginStart<T extends StartOptions>(opts: T): Promise<ProgramResumeStart<T>> {
    const { sessionId } = opts
    const { store } = this
    if (!store) {
      return { opts, undo: () => {} }
    }
    const stored = await store.read(sessionId)
    this.discard(sessionId)
    const undo = (): void => {
      this.discard(sessionId)
      store.write(sessionId, stored)
    }
    if (!opts.programResume) {
      return { opts, undo }
    }
    const chosen =
      opts.programResume === 'restore'
        ? chooseProgramResumeRecord(await withPresentFolders(stored))
        : undefined
    // The shell launch refuses an agent in such a folder outright, which would leave no terminal.
    const folder = chosen?.cwd ?? opts.cwd
    const record =
      chosen && folder !== undefined && isUnsafeAgentStartupCwd(folder, chosen.argv.join(' '))
        ? undefined
        : chosen
    const typed =
      record &&
      (typedCommand(record) ??
        (process.platform === 'win32'
          ? quotedWindowsCommand(record, opts.programResumeShell)
          : undefined))
    const command = record && (typed ?? (await this.stage(sessionId, record)))
    const token = randomBytes(24).toString('base64url')
    const pane = new ProgramResumePane(token, [], (records) => store.write(sessionId, records))
    this.panes.set(sessionId, pane)
    const started: T = { ...opts, env: { ...opts.env, [PROGRAM_RESUME_TOKEN_ENV]: token } }
    if (record && command) {
      started.command = command
      if (record.cwd) {
        // Folder-bound shell hooks such as direnv must see the program's folder before it runs.
        started.cwd = record.cwd
      }
      if (typed === undefined) {
        started.startupNotice = `\r\n[orca] Resuming: ${describeCommand(record.argv)}\r\n`
      }
      started.shellReadySupported = true
    }
    return { opts: started, pane, undo }
  }

  /** A live pane handed over by another daemon keeps its token, because its programs hold it. */
  adopt(
    sessionId: string,
    { token, records }: ProgramResumePaneState
  ): ProgramResumePane | undefined {
    const { store } = this
    if (!store) {
      return undefined
    }
    const pane = new ProgramResumePane(token, records, (next) => store.write(sessionId, next))
    this.panes.set(sessionId, pane)
    return pane
  }

  exportState(sessionId: string): ProgramResumePaneState | undefined {
    return this.panes.get(sessionId)?.exportState()
  }

  /** The user closed the pane. */
  discard(sessionId: string): void {
    this.keep(sessionId)
    this.store?.write(sessionId, [])
    this.store?.discardStagedCommand(sessionId)
  }

  /** The pane stops but may come back with what it was running. */
  keep(sessionId: string): void {
    this.panes.get(sessionId)?.freeze()
    this.panes.delete(sessionId)
    clearTimeout(this.removals.get(sessionId))
    this.removals.delete(sessionId)
  }

  onSessionExit(sessionId: string, cause: TerminalExitCause | undefined): void {
    if (!this.panes.has(sessionId)) {
      return
    }
    this.keep(sessionId)
    this.store?.discardStagedCommand(sessionId)
    if (cause?.kind === 'exited') {
      const timer = setTimeout(() => this.discard(sessionId), EXIT_GRACE_MS)
      this.removals.set(sessionId, timer.unref())
    }
  }

  private async stage(sessionId: string, record: ProgramResumeRecord): Promise<string | undefined> {
    if (process.platform === 'win32') {
      return undefined
    }
    try {
      return await this.store?.stageCommand(sessionId, record)
    } catch (error) {
      console.warn('[program-resume] resume skipped:', error)
      return undefined
    }
  }

  /** The daemon stops or hands its panes over: every record outlives it. */
  dispose(): void {
    for (const sessionId of [...this.panes.keys(), ...this.removals.keys()]) {
      this.keep(sessionId)
    }
  }
}

/** The command as the user would type it, when no shell reads anything but plain words in it. */
export function typedCommand(
  { argv }: ProgramResumeRecord,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  const [program, ...args] = argv
  const plain =
    platform === 'win32'
      ? // One set for cmd, PowerShell and Git Bash: no backslash (bash escape), `,` or `@` (PowerShell
        // arrays and splatting), and flags as bare names because Windows PowerShell splits `-a.b`
        // and drops `--`.
        /^[A-Za-z0-9_][A-Za-z0-9_./:+-]*$/.test(program) &&
        args.every(
          (arg) =>
            /^--?[A-Za-z0-9][A-Za-z0-9-]*$/.test(arg) ||
            /^[A-Za-z0-9_][A-Za-z0-9_./:+=-]*$/.test(arg)
        )
      : /^[A-Za-z0-9_/][A-Za-z0-9_./+-]*$/.test(program) &&
        args.every((arg) => /^[A-Za-z0-9_./:@+,-][A-Za-z0-9_./:@+,=-]*$/.test(arg))
  return plain ? argv.join(' ') : undefined
}

/**
 * cmd and PowerShell parse every line as source, so on Windows the arguments are quoted for the
 * pane's shell. Windows PowerShell 5.1 mangles an empty argument, a `"` or a trailing `\`, and
 * hands an unspaced argument to a `.cmd` shim such as npm's unquoted, where cmd runs `& | < > ^` and expands `%`.
 */
export function quotedWindowsCommand(
  { argv }: ProgramResumeRecord,
  shell: ProgramResumeShell | undefined
): string | undefined {
  const [program, ...args] = argv
  if (!shell || (shell === 'powershell' && args.some((arg) => /^$|["&|<>^%]|\\$/.test(arg)))) {
    return undefined
  }
  // Git Bash reads a backslash as an escape; Windows takes either separator.
  return buildShellCommandFromArgv(
    [shell === 'posix' ? program.replaceAll('\\', '/') : program, ...args],
    shell
  )
}

/** Shown before the command runs, so nothing in it may hide or reorder what the user reads. */
function describeCommand(argv: readonly string[]): string {
  return argv
    .map((arg) => {
      const visible = arg.replace(
        /[\p{C}\p{Zl}\p{Zp}]/gu,
        (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`
      )
      return /^[\p{L}\p{N}_.,:/@%+=-]+$/u.test(visible)
        ? visible
        : `'${visible.replaceAll("'", `'\\''`)}'`
    })
    .join(' ')
}
