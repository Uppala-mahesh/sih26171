import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const background = fs.readFileSync(
  path.resolve(__dirname, '../../public/agent-background.js'),
  'utf8',
)

describe('extension tab reuse', () => {
  it('routes model-requested open_tab through the current tab by default', () => {
    const start = background.indexOf("case 'open_tab': {")
    const end = background.indexOf("case 'switch_tab':", start)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    const implementation = background.slice(start, end)

    expect(implementation).toContain('if (args.reuse_current)')
    expect(implementation).toContain('chrome.tabs.update(tabId, { url: args.url || \'about:blank\' })')
    expect(implementation).toContain('chrome.tabs.create({ url: args.url || \'about:blank\', active: true })')
  })
})
