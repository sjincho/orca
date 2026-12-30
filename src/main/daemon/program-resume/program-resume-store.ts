import { createHash, randomUUID } from 'node:crypto'
import { readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import * as z from 'zod'
import { quoteStartupArg } from '#shared/agent-launch/startup/tui-agent-startup-shell'
import { lazyZodSchema } from '#shared/schema/lazy-zod-schema'
import {
  ensurePrivateDirAsync,
  PRIVATE_FILE_MODE
} from '../endpoint/publication/daemon-private-file-modes'

const RECORD_SUFFIX = '.json'
const ARGUMENTS_SUFFIX = '.argv'
const RUN_SCRIPT = 'run.sh'
const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000

// Reads the command as data: no part of a reported argument is ever shell source. `exec` also skips
// aliases, functions and builtins of the same name.
const RUN_SCRIPT_SOURCE = `file="\${0%/*}/$1${ARGUMENTS_SUFFIX}"
set --
{
  IFS= read -r dir || exit 1
  while IFS= read -r arg; do set -- "$@" "$arg"; done
} < "$file" || exit 1
rm -f -- "$file"
[ -z "$dir" ] || cd -- "$dir" || exit 1
exec "$@"
`

const RecordSchema = lazyZodSchema(() =>
  z.object({
    pid: z.number().int().positive(),
    ancestors: z.array(z.number().int()),
    argv: z.array(z.string()).min(1),
    cwd: z.string().optional(),
    /** The program named the folder itself, so the command must not run without it. */
    cwdRequired: z.boolean()
  })
)
const FileSchema = lazyZodSchema(() =>
  z.object({
    version: z.literal(1),
    /** The writer: its uid, or on Windows, which has none, its user name. */
    uid: z.union([z.number().int(), z.string()]),
    /** Oldest accepted first. */
    records: z.array(RecordSchema)
  })
)

export type ProgramResumeRecord = z.infer<typeof RecordSchema>

/**
 * One private file per pane, written on every change because a crash gives no chance to save.
 * Each pane's operations run in call order; a failed write costs a resume, never a terminal.
 */
export class ProgramResumeStore {
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(private readonly dir: string) {}

  read(sessionId: string): Promise<ProgramResumeRecord[]> {
    return this.enqueue(sessionId, async () => {
      try {
        const file = FileSchema.parse(
          JSON.parse(await readFile(this.path(sessionId, RECORD_SUFFIX), 'utf8'))
        )
        return file.uid === currentUser() ? file.records : []
      } catch {
        return []
      }
    })
  }

  write(sessionId: string, records: readonly ProgramResumeRecord[]): void {
    const path = this.path(sessionId, RECORD_SUFFIX)
    this.enqueue(sessionId, () =>
      records.length === 0
        ? rm(path, { force: true })
        : this.publish(path, JSON.stringify({ version: 1, uid: currentUser(), records }))
    ).catch((error: unknown) => console.warn('[program-resume] saving failed:', error))
  }

  /** Hands the command to `run.sh` and returns the fixed line that runs it from any shell. */
  stageCommand(sessionId: string, { argv, cwd = '' }: ProgramResumeRecord): Promise<string> {
    return this.enqueue(sessionId, async () => {
      const script = join(this.dir, RUN_SCRIPT)
      await this.publish(script, RUN_SCRIPT_SOURCE)
      await this.publish(
        this.path(sessionId, ARGUMENTS_SUFFIX),
        [cwd, ...argv].map((line) => `${line}\n`).join('')
      )
      return `/bin/sh ${quoteStartupArg(script, 'posix')} ${fileId(sessionId)}`
    })
  }

  discardStagedCommand(sessionId: string): void {
    this.enqueue(sessionId, () =>
      rm(this.path(sessionId, ARGUMENTS_SUFFIX), { force: true })
    ).catch((error: unknown) => console.warn('[program-resume] cleanup failed:', error))
  }

  /** Arguments may hold secrets, so files of panes that never came back do not stay forever. */
  async prune(now = Date.now()): Promise<void> {
    for (const name of await readdir(this.dir).catch(() => [])) {
      const path = join(this.dir, name)
      try {
        if (name !== RUN_SCRIPT && now - (await stat(path)).mtimeMs > MAX_AGE_MS) {
          await rm(path, { force: true })
        }
      } catch {
        // Another daemon sharing this folder removed it first.
      }
    }
  }

  private enqueue<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(sessionId) ?? Promise.resolve()).then(work)
    const settled = result
      .catch(() => {})
      .then(() => {
        if (this.queues.get(sessionId) === settled) {
          this.queues.delete(sessionId)
        }
      })
    this.queues.set(sessionId, settled)
    return result
  }

  private async publish(path: string, content: string): Promise<void> {
    await ensurePrivateDirAsync(this.dir)
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, content, { flag: 'wx', mode: PRIVATE_FILE_MODE })
      await rename(temporary, path)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  }

  private path(sessionId: string, suffix: string): string {
    return join(this.dir, `${fileId(sessionId)}${suffix}`)
  }
}

function currentUser(): number | string {
  return process.getuid?.() ?? userInfo().username
}

function fileId(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 32)
}
