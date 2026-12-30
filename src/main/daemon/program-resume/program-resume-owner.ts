import { readFile } from 'node:fs/promises'
import { runProcess } from '@orca/process-host'
import { hasControllingTty } from '#shared/terminal/pty/native-process/posix-controlling-terminal'
import { readWindowsConsoleAttachedProcessIds } from '../../providers/foreground/windows/console-attached-processes'
import { readWindowsProcessIdentityTableFresh } from '../../windows/windows-process-table'

type ProcessRow = { ppid: number; uid: number; tty: string }

const MAX_ANCESTORS = 64
const PS_TIMEOUT_MS = 2_000
const PS_MAX_BYTES = 4 * 1024 * 1024
// One -o per column: macOS reads `-o pid=,ppid=` as pid titled ",ppid=".
const PS_ARGS = ['-ax', ...['pid', 'ppid', 'uid', 'tty'].flatMap((c) => ['-o', `${c}=`])]

async function readLinuxProcess(pid: number): Promise<ProcessRow | null> {
  try {
    const [stat, status] = await Promise.all([
      readFile(`/proc/${pid}/stat`, 'utf8'),
      readFile(`/proc/${pid}/status`, 'utf8')
    ])
    // Fields after the parenthesised comm, which may itself hold spaces: state is index 0.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const uid = /^Uid:\s+\d+\s+(\d+)/m.exec(status)?.[1]
    return uid === undefined || fields[0] === 'Z'
      ? null
      : { ppid: Number(fields[1]), uid: Number(uid), tty: fields[4] }
  } catch {
    return null
  }
}

async function readPsProcesses(): Promise<Map<number, ProcessRow>> {
  const result = await runProcess({
    program: 'ps',
    args: PS_ARGS,
    env: { ...process.env, LC_ALL: 'C' },
    timeoutMs: PS_TIMEOUT_MS,
    maxOutputBytes: PS_MAX_BYTES
  })
  const rows = new Map<number, ProcessRow>()
  for (const line of result.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line)
    if (match) {
      const [, pid, ppid, uid, tty] = match
      rows.set(Number(pid), { ppid: Number(ppid), uid: Number(uid), tty })
    }
  }
  return rows
}

/**
 * The owner's known ancestors, nearest first and no further than the pane's root process, or null
 * unless the owner is a live process of this user on the pane's terminal.
 */
export async function findProgramResumeOwnerAncestors(
  pid: number,
  paneRootPid: number
): Promise<number[] | null> {
  if (process.platform === 'win32') {
    return findWindowsOwnerAncestors(pid, paneRootPid)
  }
  let read: (pid: number) => Promise<ProcessRow | null> = readLinuxProcess
  if (process.platform !== 'linux') {
    const rows = await readPsProcesses()
    read = async (wanted) => rows.get(wanted) ?? null
  }
  const [owner, root] = await Promise.all([read(pid), read(paneRootPid)])
  if (
    !owner ||
    !root ||
    owner.uid !== process.getuid?.() ||
    !hasControllingTty(owner.tty) ||
    owner.tty !== root.tty
  ) {
    return null
  }
  const ancestors: number[] = []
  let current: ProcessRow | null = pid === paneRootPid ? null : owner
  while (current && current.ppid > 1 && ancestors.length < MAX_ANCESTORS) {
    ancestors.push(current.ppid)
    current = current.ppid === paneRootPid ? null : await read(current.ppid)
  }
  return ancestors
}

/** The pane's console stands in for its controlling terminal. */
async function findWindowsOwnerAncestors(
  pid: number,
  paneRootPid: number
): Promise<number[] | null> {
  const attached = await readWindowsConsoleAttachedProcessIds(paneRootPid)
  if (!attached?.has(pid)) {
    return null
  }
  const table = await readWindowsProcessIdentityTableFresh().catch(() => [])
  const rows = new Map(table.map((row) => [row.pid, row] as const))
  const ancestors: number[] = []
  let current = rows.get(pid)
  while (current && current.pid !== paneRootPid && ancestors.length < MAX_ANCESTORS) {
    const parent = rows.get(current.ppid)
    // Git Bash's exec leaves a program whose parent is gone, and a parent younger than its child is
    // a reused pid. Either way the known ancestors end here.
    if (
      !parent ||
      (parent.creationTimeMs !== undefined &&
        current.creationTimeMs !== undefined &&
        parent.creationTimeMs > current.creationTimeMs)
    ) {
      break
    }
    ancestors.push(parent.pid)
    current = parent
  }
  return ancestors
}

export function isProgramResumeOwnerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    // EPERM too: our own process cannot refuse us, so the pid went to someone else's.
    return false
  }
}
