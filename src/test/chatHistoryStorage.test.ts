import { describe, expect, it } from 'vitest'
import { clearSavedChatHistory } from '../features/agent-runner/model'

describe('saved chat history', () => {
  it('clears only Drishti conversation storage', () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    const stored = new Map([
      ['agent.chatHistory', '[{"id":"thread"}]'],
      ['drishti_user_settings', '{"privacyMode":"strict"}'],
    ])
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        removeItem: (key: string) => stored.delete(key),
      },
    })

    try {
      clearSavedChatHistory()
      expect(stored.has('agent.chatHistory')).toBe(false)
      expect(stored.has('drishti_user_settings')).toBe(true)
    } finally {
      if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
      else delete (globalThis as { localStorage?: Storage }).localStorage
    }
  })
})
