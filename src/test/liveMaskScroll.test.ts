import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const source = readFileSync(path.resolve(__dirname, '../../public/agent-content.js'), 'utf8')

function loadSyncLiveMasks(targets: Array<{ target: { isConnected: boolean; getBoundingClientRect: () => DOMRect }; mask: { style: Record<string, string>; remove: () => void } }>, viewport: { innerWidth: number; innerHeight: number }) {
  const start = source.indexOf('function syncLiveMasks() {')
  const end = source.indexOf("document.addEventListener('scroll', syncLiveMasks, true)", start)
  if (start < 0 || end < 0) throw new Error('scroll-aware mask synchronizer was not found')
  const implementation = source.slice(start, end)
  return new Function('targets', 'viewport', `let liveMaskTargets = targets; const window = viewport; ${implementation}; return syncLiveMasks;`)(targets, viewport) as () => void
}

describe('live redaction mask scroll synchronization', () => {
  it('repositions masks from their source element rect after an inner panel scroll', () => {
    let rect = { left: 24, top: 40, width: 140, height: 22, right: 164, bottom: 62 }
    const mask = { style: {} as Record<string, string>, remove: () => undefined }
    const target = {
      isConnected: true,
      getBoundingClientRect: () => rect as DOMRect,
    }
    const sync = loadSyncLiveMasks([{ target, mask }], { innerWidth: 900, innerHeight: 700 })

    sync()
    expect(mask.style).toMatchObject({ left: '24px', top: '40px', width: '140px', height: '22px' })

    rect = { ...rect, top: 175, bottom: 197 }
    sync()
    expect(mask.style.top).toBe('175px')
    expect(mask.style.display).toBe('flex')
  })

  it('hides a mask when its source element scrolls outside the viewport', () => {
    const target = {
      isConnected: true,
      getBoundingClientRect: () => ({ left: 4, top: 810, width: 120, height: 20, right: 124, bottom: 830 }) as DOMRect,
    }
    const mask = { style: {} as Record<string, string>, remove: () => undefined }
    const sync = loadSyncLiveMasks([{ target, mask }], { innerWidth: 900, innerHeight: 700 })

    sync()
    expect(mask.style.display).toBe('none')
  })
})
