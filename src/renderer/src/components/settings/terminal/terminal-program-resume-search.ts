import type { SettingsSearchEntry } from '../search/settings-search'
import { searchKeywords } from '../search/settings-search-keywords'
import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'

export function getTerminalProgramResumeSearchEntry(t: Translate = translate): SettingsSearchEntry {
  return {
    title: t('components.settings.terminal.programResume.title', 'Resume terminal programs'),
    description: t(
      'components.settings.terminal.programResume.description',
      "After a restart or sleep, reopen programs that support the Program Resume Protocol. Orca's own agent resume comes first. Applies to new terminals."
    ),
    keywords: searchKeywords(
      [
        [
          'components.settings.terminal.programResume.search.resume',
          'resume',
          { aliases: ['resumeTerminalPrograms', 'OSC 7577'] }
        ],
        ['components.settings.terminal.programResume.search.restore', 'restore'],
        ['components.settings.terminal.programResume.search.restart', 'restart']
      ],
      t
    )
  }
}
