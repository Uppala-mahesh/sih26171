import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

describe('extension manifest', () => {
  const manifestPath = path.resolve(__dirname, '../../public/manifest.json')
  const iconsDir = path.resolve(__dirname, '../../public/icons')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))

  it('is manifest v3 and targets a Chrome new enough for the WebSocket keepalive', () => {
    expect(manifest.manifest_version).toBe(3)
    expect(Number(manifest.minimum_chrome_version)).toBeGreaterThanOrEqual(116)
  })

  it('matches all urls, so the content script actually fires', () => {
    expect(manifest.content_scripts[0].matches).toEqual(['<all_urls>'])
    expect(manifest.host_permissions).toEqual(['<all_urls>'])
    expect(manifest.content_scripts[0].js).toEqual(['agent-content.js'])
  })

  it('requests every permission the agent genuinely uses', () => {
    for (const p of ['tabs', 'scripting', 'storage', 'debugger', 'activeTab']) {
      expect(manifest.permissions).toContain(p)
    }
    expect(manifest.permissions).toContain('sidePanel')
    expect(manifest.permissions).not.toContain('webNavigation')
    expect(manifest.permissions).not.toContain('notifications')
    expect(manifest.permissions).not.toContain('microphone')
  })

  it('loads the microphone grant script as an extension resource, not inline code', () => {
    const page = fs.readFileSync(path.resolve(__dirname, '../../public/permission.html'), 'utf8')
    expect(page).toContain('<script src="permission.js" defer></script>')
    expect(page).not.toMatch(/<script>\s*[\s\S]*?<\/script>/i)
    expect(fs.existsSync(path.resolve(__dirname, '../../public/permission.js'))).toBe(true)
  })

  it('ships no unresolved bare ONNX WebGPU import in the local runtime bundle', () => {
    const runtime = fs.readFileSync(path.resolve(__dirname, '../../public/transformers/transformers.web.min.js'), 'utf8')
    expect(runtime).not.toContain('onnxruntime-web/webgpu')
  })

  it('opens the assistant from the toolbar in Chrome’s side panel', () => {
    expect(manifest.side_panel.default_path).toBe('index.html')
    expect(manifest.action.default_popup).toBeUndefined()
  })

  it('points at the service worker that holds the WebSocket', () => {
    expect(manifest.background.service_worker).toBe('agent-background.js')
    expect(manifest.background.type).toBe('module')
  })

  it('declares an explicit CSP restricting network access to the local server only', () => {
    const csp = manifest.content_security_policy?.extension_pages as string
    expect(csp).toBeTruthy()
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'")
    expect(csp).toContain("object-src 'self'")
    // Loopback only, any port -- covers a user-configured PORT without
    // opening connect-src to an arbitrary remote host.
    expect(csp).toContain('http://127.0.0.1:*')
    expect(csp).toContain('http://localhost:*')
    expect(csp).toContain('ws://127.0.0.1:*')
    expect(csp).toContain('ws://localhost:*')
    // No standalone "*" token in connect-src (any-host-any-port) -- only
    // host-scoped "host:*" (any-port-on-that-host) entries are allowed.
    const connectSrc = csp.split('connect-src')[1] || ''
    const tokens = connectSrc.trim().split(/\s+/)
    expect(tokens).not.toContain('*')
  })

  it('ships both agent scripts', () => {
    for (const f of ['agent-content.js', 'agent-background.js']) {
      expect(fs.existsSync(path.resolve(__dirname, '../../public', f))).toBe(true)
    }
  })

  it('has valid icon binaries at every declared size', () => {
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    for (const size of [16, 32, 48, 128]) {
      const iconPath = path.join(iconsDir, `icon-${size}.png`)
      expect(fs.existsSync(iconPath)).toBe(true)
      const buffer = fs.readFileSync(iconPath)
      expect(buffer.subarray(0, 8)).toEqual(pngSignature)
      expect(buffer.readUInt32BE(16)).toBe(size)
      expect(buffer.readUInt32BE(20)).toBe(size)
    }
  })
})

describe('service worker keepalive contract', () => {
  const bg = fs.readFileSync(
    path.resolve(__dirname, '../../public/agent-background.js'),
    'utf8',
  )

  it('pings inside the 30s window Chrome allows', () => {
    const m = bg.match(/const KEEPALIVE_MS = (\d+)/)
    expect(m).toBeTruthy()
    expect(Number(m![1])).toBeLessThan(30000)
    expect(Number(m![1])).toBeGreaterThanOrEqual(10000)
  })

  it('opens the configured side panel from the extension action', () => {
    expect(bg).toContain('chrome.action.onClicked.addListener')
    expect(bg).toContain('chrome.sidePanel.open({ windowId: tab.windowId })')
  })

  it('reconnects with a bounded backoff', () => {
    expect(Number(bg.match(/const BACKOFF_MIN_MS = (\d+)/)![1])).toBeGreaterThanOrEqual(1000)
    expect(Number(bg.match(/const BACKOFF_MAX_MS = (\d+)/)![1])).toBeLessThanOrEqual(5000)
    expect(bg).toContain('scheduleReconnect')
  })

  it('keeps one session id across reconnects', () => {
    expect(bg).toContain('agentSessionId')
    expect(bg).toContain('chrome.storage.local')
  })

  it('refuses to close a tab it did not open', () => {
    expect(bg).toContain('refusing to close a tab the agent did not open')
  })

  it('uses the canvas only to black out sensitive regions', () => {
    expect(bg).toContain("ctx.fillStyle = '#000000'")
    expect(bg).toContain('ctx.fillRect')
  })
})
