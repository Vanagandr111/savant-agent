import { atom } from 'nanostores'

export const CHAT_SETTINGS_PANE_ID = 'chat-settings'

/** Visibility of the per-chat settings pane in the right side panel. */
export const $chatSettingsOpen = atom(false)

export function openChatSettings() {
  $chatSettingsOpen.set(true)
}

export function closeChatSettings() {
  $chatSettingsOpen.set(false)
}
