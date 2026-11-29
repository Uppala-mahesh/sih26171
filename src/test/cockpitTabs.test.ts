import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const root = path.resolve(__dirname, '../..')
const cockpit = fs.readFileSync(path.join(root, 'server/templates/cockpit.html'), 'utf8')
const contentScript = fs.readFileSync(path.join(root, 'public/agent-content.js'), 'utf8')

describe('cockpit detail tabs', () => {
  it('provides separate accessible panels for plans, actions, decisions, screenshots, and page state', () => {
    for (const name of ['plan', 'actions', 'decisions', 'screenshots', 'perception', 'observation']) {
      expect(cockpit).toContain(`data-detail-tab="${name}"`)
      expect(cockpit).toContain(`data-detail-panel="${name}"`)
    }
    expect(cockpit).toContain('role="tablist" aria-label="Task details"')
    expect(cockpit).toContain('role="tabpanel"')
  })

  it('switches tabs with click and arrow/home/end keyboard navigation', () => {
    expect(cockpit).toContain('function activateDetailTab(name, focusTab)')
    expect(cockpit).toContain("event.key === 'ArrowRight'")
    expect(cockpit).toContain("event.key === 'ArrowLeft'")
    expect(cockpit).toContain("event.key === 'Home'")
    expect(cockpit).toContain("event.key === 'End'")
    expect(cockpit).toContain('resetTaskPanels()')
    expect(cockpit).toContain('renderAction(e)')
  })
})

describe('content-script reinjection safety', () => {
  it('keeps declarations scoped and unregisters old listeners when a new build replaces them', () => {
    expect(contentScript).toContain(';(function agentContentEntry() {')
    expect(contentScript).toContain('previousInstallation.build === AGENT_BUILD')
    expect(contentScript).toContain('previousInstallation.dispose()')
    expect(contentScript).toContain('chrome.runtime.onMessage.removeListener(onAgentRuntimeMessage)')
  })
})
