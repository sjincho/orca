/** A secret for one pane start: a process that inherits another pane's copy could report as it. */
export const PROGRAM_RESUME_TOKEN_ENV = 'OSC7577_TOKEN'

/**
 * What a pane start may do with the Program Resume Protocol (OSC 7577). `track`: programs may
 * report, and any stored command is dropped because something else starts here. `restore`: the stored
 * command also runs, in place of the start's own. Absent: the pane has no part in it.
 */
export type ProgramResumeMode = 'track' | 'restore'

export function isProgramResumeMode(value: unknown): value is ProgramResumeMode {
  return value === 'track' || value === 'restore'
}

/** The pane's shell family on Windows, where no one command line reads the same in every shell. */
export type ProgramResumeShell = 'posix' | 'powershell' | 'cmd'

export function isProgramResumeShell(value: unknown): value is ProgramResumeShell {
  return value === 'posix' || value === 'powershell' || value === 'cmd'
}
