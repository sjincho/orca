import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from '@stablyai/playwright-test'
import { cleanupE2EDaemons } from '../desktop/electron-fixtures/electron-process-shutdown'
import {
  attachRepoAndOpenTerminal,
  createRestartSession
} from '../desktop/electron-fixtures/orca-restart'
import {
  ensureTerminalVisible,
  waitForActiveWorktree,
  waitForSessionReady
} from '../desktop/renderer-probes/store'
import { cleanupTestRepository } from '../global-teardown'
import { waitForActivePanePtyId } from '../terminal/input/terminal'
import { execInTerminal, sendToTerminal } from '../terminal/layout/terminal-pane-operations'
import { createSeededTestRepo } from '../workspaces/repository-fixtures/seeded-test-repo'

const STUB = path.join(process.cwd(), 'tests', 'e2e', 'fixtures', 'program-resume-stub.cjs')

type Run = { pid: number; cwd: string; args: string[]; token: string }

test('a program that reports OSC 7577 comes back after its terminals are lost', async (// oxlint-disable-next-line no-empty-pattern -- Owns its app launches through a restart session.
{}, testInfo) => {
  test.skip(process.getuid?.() === 0, 'Program resume is off for root')
  const windows = process.platform === 'win32'
  // Launches three Electron instances and kills their daemon between them.
  test.setTimeout(240_000)
  const repoPath = createSeededTestRepo({ publishPath: false })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-program-resume-e2e-'))
  const log = path.join(dir, 'runs.jsonl')
  const runs = (): Run[] =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line): Run => JSON.parse(line))
      : []
  const session = createRestartSession(testInfo)
  const records = (): string[] => {
    const store = path.join(session.userDataDir, 'daemon', 'program-resume')
    return fs.existsSync(store)
      ? fs.readdirSync(store).filter((name) => name.endsWith('.json'))
      : []
  }
  let app: Awaited<ReturnType<typeof session.launch>>['app'] | undefined
  const launch = async () => {
    const launched = await session.launch()
    app = launched.app
    await waitForSessionReady(launched.page)
    return launched.page
  }
  const loseTerminals = async () => {
    if (app) {
      await session.close(app)
      app = undefined
    }
    await cleanupE2EDaemons(session.userDataDir)
  }
  try {
    const first = await launch()
    await attachRepoAndOpenTerminal(first, repoPath)
    await waitForActiveWorktree(first)
    await ensureTerminalVisible(first)
    const firstPty = await waitForActivePanePtyId(first, 60_000)
    await execInTerminal(
      first,
      firstPty,
      // PowerShell on Windows, which quotes like sh here but has no `&&` in 5.1.
      `cd src${windows ? '; &' : ' &&'} '${process.execPath}' '${STUB}' '${log}' 'two words' '$(touch pwned)'`
    )
    await expect.poll(() => runs().length, { timeout: 30_000 }).toBe(1)
    await expect.poll(records).toHaveLength(1)
    await loseTerminals()

    const second = await launch()
    await waitForActiveWorktree(second)
    await expect.poll(() => runs().length, { timeout: 60_000 }).toBe(2)
    const [before, after] = runs()
    expect(after.args).toEqual(['two words', '$(touch pwned)'])
    expect(after.cwd).toBe(path.join(repoPath, 'src'))
    expect(after.token).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(after.token).not.toBe(before.token)
    await expect.poll(records).toHaveLength(1)

    // Quitting the program ends it for good.
    await sendToTerminal(second, await waitForActivePanePtyId(second, 60_000), '\x03')
    await expect.poll(records).toHaveLength(0)
    await loseTerminals()
    const third = await launch()
    await waitForActiveWorktree(third)
    const thirdPty = await waitForActivePanePtyId(third, 60_000)
    const marker = path.join(dir, 'prompt')
    await execInTerminal(
      third,
      thirdPty,
      windows ? `New-Item -ItemType File '${marker}' | Out-Null` : `touch '${marker}'`
    )
    await expect.poll(() => fs.existsSync(marker), { timeout: 30_000 }).toBe(true)
    expect(runs()).toHaveLength(2)
  } finally {
    await session.dispose(app)
    cleanupTestRepository(repoPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
