import { readProcessCwd } from '../../providers/working-directory/process-cwd'
import { parseProgramResumeReport, type ProgramResumeReport } from './program-resume-report'
import { findProgramResumeOwnerAncestors, isProgramResumeOwnerAlive } from './program-resume-owner'
import { createProgramResumeScanner } from './program-resume-scanner'
import type { ProgramResumeRecord } from './program-resume-store'

const OWNER_CHECK_DELAY_MS = 1_000
/** At shutdown programs die before the terminal does, so an owner's exit is not final at once. */
export const EXIT_GRACE_MS = 2_000
const MAX_RECORDS = 32
// oxlint-disable-next-line no-control-regex -- a folder is stored as one line of the argument file
const CONTROL_RE = /[\u0000-\u001f\u007f]/

export type ProgramResumePaneState = { token: string; records: ProgramResumeRecord[] }

type ProvenReport = Exclude<ProgramResumeReport, { kind: 'ignored' }>

/** The records of one running pane, kept in step with its reports and its owners' lives. */
export class ProgramResumePane {
  private readonly scan = createProgramResumeScanner()
  private readonly lastTimeByPid = new Map<number, number>()
  private readonly exitTimers = new Map<number, NodeJS.Timeout>()
  private ownerCheck: NodeJS.Timeout | undefined
  private queue: Promise<void> = Promise.resolve()
  private rootPid: number | undefined
  private frozen = false

  constructor(
    readonly token: string,
    private records: ProgramResumeRecord[],
    private readonly save: (records: readonly ProgramResumeRecord[]) => void
  ) {}

  start(rootPid: number): void {
    this.rootPid = rootPid
  }

  /** What a daemon that takes this pane over needs. */
  exportState(): ProgramResumePaneState {
    return { token: this.token, records: this.records }
  }

  observe(data: string): void {
    if (this.frozen) {
      return
    }
    if (this.records.length > 0) {
      // Whatever runs after an owner exits, the shell's prompt first, writes to the terminal.
      this.ownerCheck ??= setTimeout(() => this.checkOwners(), OWNER_CHECK_DELAY_MS).unref()
    }
    for (const body of this.scan(data)) {
      const report = parseProgramResumeReport(body, this.token)
      if (report.kind !== 'ignored') {
        // One at a time, in stream order: a slow owner lookup must not land after a later clear.
        this.queue = this.queue
          .then(() => this.apply(report))
          .catch((error: unknown) => console.warn('[program-resume] report failed:', error))
      }
    }
  }

  /** The pane is ending or changing hands: what is stored now stands. */
  freeze(): void {
    this.frozen = true
    clearTimeout(this.ownerCheck)
    for (const timer of this.exitTimers.values()) {
      clearTimeout(timer)
    }
    this.exitTimers.clear()
  }

  private async apply(report: ProvenReport): Promise<void> {
    const { pid } = report
    if (this.frozen || pid === null || report.time < (this.lastTimeByPid.get(pid) ?? 0)) {
      return
    }
    const record =
      report.kind === 'command' ? await this.createRecord(pid, report.command) : undefined
    if (this.frozen) {
      return
    }
    if (record || report.kind === 'clear') {
      this.lastTimeByPid.set(pid, report.time)
    }
    clearTimeout(this.exitTimers.get(pid))
    this.exitTimers.delete(pid)
    const others = this.records.filter((existing) => existing.pid !== pid)
    this.update(record ? [...others, record].slice(-MAX_RECORDS) : others)
    if (record && !this.frozen) {
      // The owner may already have exited, with the prompt it left behind seen before this record.
      this.ownerCheck ??= setTimeout(() => this.checkOwners(), OWNER_CHECK_DELAY_MS).unref()
    }
  }

  private async createRecord(
    pid: number,
    command: { argv: string[]; cwd?: string }
  ): Promise<ProgramResumeRecord | undefined> {
    const ancestors =
      this.rootPid === undefined ? null : await findProgramResumeOwnerAncestors(pid, this.rootPid)
    if (!ancestors) {
      return undefined
    }
    // Windows offers no way to read another process's folder.
    const cwd = command.cwd ?? (process.platform === 'win32' ? '' : await readProcessCwd(pid))
    return {
      pid,
      ancestors,
      argv: command.argv,
      ...(cwd && !CONTROL_RE.test(cwd) ? { cwd } : {}),
      cwdRequired: command.cwd !== undefined
    }
  }

  private update(records: ProgramResumeRecord[]): void {
    this.records = records
    this.save(records)
  }

  private checkOwners(): void {
    this.ownerCheck = undefined
    for (const { pid } of this.records) {
      if (!this.exitTimers.has(pid) && !isProgramResumeOwnerAlive(pid)) {
        const timer = setTimeout(() => {
          this.exitTimers.delete(pid)
          this.lastTimeByPid.delete(pid)
          this.update(this.records.filter((record) => record.pid !== pid))
        }, EXIT_GRACE_MS)
        this.exitTimers.set(pid, timer.unref())
      }
    }
  }
}
