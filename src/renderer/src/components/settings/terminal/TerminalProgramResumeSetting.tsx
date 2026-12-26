import { useState } from 'react'
import type { GlobalSettings } from '#shared/settings/global-settings-types'
import { SearchableSetting } from '../section-layout/SearchableSetting'
import { SettingsSwitchRow } from '../form-controls/SettingsFormControls'
import { getTerminalProgramResumeSearchEntry } from './terminal-program-resume-search'
import type { SettingsHostScope } from '@/runtime/hosts/selection/settings-host-scope'
import {
  getHostSettingUnsupportedNote,
  getHostSettingUpdateFailedMessage,
  useHostSetting,
  useSettingsHostLabel
} from '../host-scope/use-host-setting'
import { appStoreActions } from '@/store/actions'
import { useTranslate } from '@/i18n/use-translate'

type TerminalProgramResumeSettingProps = {
  settings: Pick<GlobalSettings, 'resumeTerminalPrograms'>
  hostScope: SettingsHostScope
}

export function TerminalProgramResumeSetting({
  settings,
  hostScope
}: TerminalProgramResumeSettingProps): React.JSX.Element {
  const t = useTranslate()
  const searchEntry = getTerminalProgramResumeSearchEntry(t)
  const host = useSettingsHostLabel(hostScope.target)
  const { setting, readOnly, update } = useHostSetting({
    owner: hostScope.target,
    available: hostScope.available,
    settingKey: 'resumeTerminalPrograms',
    localSettings: settings,
    updateLocalSettings: appStoreActions.updateSettingsOrThrow,
    updateFailedMessage: getHostSettingUpdateFailedMessage(host, t)
  })
  const [pendingChecked, setPendingChecked] = useState<boolean | null>(null)
  const description =
    setting.state === 'error' || !hostScope.available
      ? t('components.settings.hostScope.loadFailed', 'Could not load settings for this host.')
      : setting.state === 'unsupported' || readOnly
        ? getHostSettingUnsupportedNote(host, t)
        : searchEntry.description

  return (
    <SearchableSetting {...searchEntry}>
      <SettingsSwitchRow
        label={searchEntry.title}
        description={description}
        checked={pendingChecked ?? (setting.state === 'ready' && setting.value)}
        disabled={
          !hostScope.available || setting.state !== 'ready' || readOnly || pendingChecked !== null
        }
        onChange={(checked) => {
          setPendingChecked(checked)
          void update(checked).finally(() => setPendingChecked(null))
        }}
      />
    </SearchableSetting>
  )
}
