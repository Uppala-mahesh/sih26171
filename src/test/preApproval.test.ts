import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const root = path.resolve(__dirname, '../..')
const chatShell = fs.readFileSync(path.join(root, 'src/widgets/chat-shell/ChatShell.tsx'), 'utf8')
const popupPage = fs.readFileSync(path.join(root, 'src/pages/popup/PopupPage.tsx'), 'utf8')
const runner = fs.readFileSync(path.join(root, 'src/features/agent-runner/model.ts'), 'utf8')

describe('standing approval control', () => {
  it('binds the visible checkbox to persisted state and the task-create payload', () => {
    expect(chatShell).toContain('checked={preApprove}')
    expect(chatShell).toContain('onPreApproveChange?.(event.target.checked)')
    expect(popupPage).toContain('onPreApproveChange={agent.setPreApprove}')
    expect(runner).toContain('chrome.storage?.local?.get(PRE_APPROVE_KEY')
    expect(runner).toContain('chrome.storage?.local?.set({ [PRE_APPROVE_KEY]: value })')
    expect(runner).toContain('pre_approved: agentMode === \'agent\' && preApprove')
  })

  it('clears standing approval when switching to read-only Ask mode', () => {
    expect(runner).toContain("if (value === 'ask') {")
    expect(runner).toContain('savePreApprove(false)')
  })
})
