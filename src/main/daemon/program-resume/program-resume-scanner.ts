import { ownRetainedString } from '#shared/text/own-retained-string'
import { PROGRAM_RESUME_MAX_BODY_LENGTH } from './program-resume-report'

const PREFIX = '\x1b]7577;'

/** Longest suffix of `data` that could still grow into the prefix. */
function prefixCarry(data: string): string {
  const esc = data.lastIndexOf('\x1b')
  const suffix = esc === -1 ? '' : data.slice(esc)
  return suffix.length < PREFIX.length && PREFIX.startsWith(suffix) ? suffix : ''
}

/** Yields each complete OSC 7577 body in one PTY stream, however its chunks were split. */
export function createProgramResumeScanner(): (data: string) => string[] {
  let pending = ''

  return (data) => {
    if (pending === '' && !data.includes(PREFIX)) {
      pending = prefixCarry(data)
      return []
    }
    const input = pending + data
    pending = ''
    const bodies: string[] = []
    let cursor = 0
    for (;;) {
      const start = input.indexOf(PREFIX, cursor)
      if (start === -1) {
        pending = prefixCarry(input.slice(cursor))
        return bodies
      }
      const bodyStart = start + PREFIX.length
      const limit = Math.min(input.length, bodyStart + PROGRAM_RESUME_MAX_BODY_LENGTH + 1)
      let end = bodyStart
      // Any C0 byte ends the frame; only BEL or ST completes it.
      while (end < limit && input.charCodeAt(end) >= 0x20) {
        end += 1
      }
      const endsInput = end === input.length || (input[end] === '\x1b' && end + 1 === input.length)
      if (endsInput && end - bodyStart <= PROGRAM_RESUME_MAX_BODY_LENGTH) {
        pending = ownRetainedString(input.slice(start))
        return bodies
      }
      const complete = input[end] === '\x07' || input.startsWith('\x1b\\', end)
      if (complete && end - bodyStart <= PROGRAM_RESUME_MAX_BODY_LENGTH) {
        bodies.push(input.slice(bodyStart, end))
      }
      cursor = end
    }
  }
}
