import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { isExtensionReady } from '../../shared/api/chromeExtension'
import { createId } from '../../shared/lib/createId'
import { loadSettings, saveSettings } from '../../shared/lib/settingsStorage'
import type { PrivacyMode } from '../../shared/types/drishti'

/**
 * Drives the closed-loop agent from inside the Chrome side panel.
 *
 * The engine runs in the reasoning server and broadcasts every real event over
 * a WebSocket. This hook is the only thing that listens: it turns those events
 * into the chat thread, the status line and the masked-snapshot proof that the
 * popup already knows how to render. Nothing here invents progress — if a line
 * appears in the thread, an event produced it.
 *
 * The task itself lives in the server, not in this window. Reconnecting lets
 * the side panel replay what has happened without moving the UI to a new window.
 */

export type ChatMessage = {
  id: string
  role: 'assistant' | 'user'
  text: string
}

export type AgentEffort = 'fast' | 'balanced' | 'deep'
export type AgentMode = 'agent' | 'ask'

export const EFFORT_LABELS: Record<AgentEffort, string> = {
  fast: 'Low',
  balanced: 'Balanced',
  deep: 'High',
}

export type ChatHistoryThread = {
  id: string
  title: string
  pageUrl: string
  createdAt: string
  messages: ChatMessage[]
}

/**
 * What was hidden before the model was allowed to read anything.
 *
 * Every field here is measured, not asserted: the counts come from the
 * redactor's own tally as it ran inside the page, and `llmInputSample` is a
 * verbatim slice of the bytes the model actually received. A privacy claim
 * nobody can inspect is a privacy claim nobody should believe.
 */
export type MaskingReport = {
  byType: Record<string, number>
  piiTotal: number
  /** How many PLACES those values were hidden in. */
  occurrences: number
  /** What each blacked-out box covers: kind and position, never the value. */
  regions: { kind: string; box: number[] }[]
  maskedRegions: number
  injectionsNeutralized: number
  injections: { kind: string; text: string }[]
  llmInputSample: string
  nameNer?: { status: string; entities: number; ms?: number | null }
  /** Set when the page could only be read from a screenshot. */
  readBySight?: boolean
  /** Why that capture could or could not be masked. */
  maskNote?: string
}

export type PendingConfirmation = {
  actionId: string
  preview: string
  textPreview: string
  targetName: string
  url: string
  reason: string
  rulesFired: string[]
  screenshot: string | null
  requiresLiveHuman: boolean
}

type Envelope = {
  v: number
  type: string
  ts: string
  task_id: string | null
  step: number
  seq: number
  // Event payloads are provider-specific; individual handlers validate the
  // fields they consume before using them.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: Record<string, any>
}

type HelloPayload = {
  browser_connected?: boolean
  snapshot?: {
    last_screenshot?: string
    state?: string
    task_id?: string | null
    command?: string
  }
  replay?: Envelope[]
}

function isDetachedNow(): boolean {
  return typeof location !== 'undefined' && location.hash.startsWith('#detached')
}

const SERVER_HTTP = 'http://127.0.0.1:8787'
const SERVER_WS = 'ws://127.0.0.1:8787/ws/cockpit'
const RECONNECT_MS = 1500

/** Events worth showing a human. The rest is plumbing. */
const NARRATED = new Set([
  'PLAN_GENERATED', 'ACTION_PROPOSED', 'POLICY_DENIED', 'CONFIRMATION_REQUESTED',
  'CONFIRMATION_GRANTED', 'CONFIRMATION_DENIED', 'ACTION_VERIFIED',
  'VERIFICATION_FAILED', 'RECOVERY_COMPLETED', 'LOGIN_REQUIRED', 'LOGIN_DETECTED',
  'TASK_COMPLETED', 'TASK_FAILED', 'TASK_CANCELLED', 'ERROR',
])

function describe(e: Envelope): string | null {
  const p = e.payload
  switch (e.type) {
    case 'PLAN_GENERATED': {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const steps = (p.steps || []).map((step: any, i: number) => `${i + 1}. ${step.goal}`).join('\n')
      return `${p.replanned ? 'Rewrote the plan now that I know the task' : 'Plan'}: ${p.objective}\n${steps}`
    }
    case 'ACTION_PROPOSED':
      return `Action: ${p.preview || p.action}\nReasoning: ${p.reason || ''}`.trim()
    case 'POLICY_DENIED':
      return `Refused: ${p.decision?.reason || 'blocked by policy'}`
    case 'CONFIRMATION_REQUESTED':
      return `Waiting for your approval: ${p.preview}`
    case 'CONFIRMATION_GRANTED':
      return `Approved — ${p.preview}`
    case 'CONFIRMATION_DENIED':
      return `You declined. ${p.reason || ''}`.trim()
    case 'ACTION_VERIFIED':
      return `Done: ${p.action}`
    case 'VERIFICATION_FAILED':
      return p.counted_as_strike === false ? null : `That did not take effect — trying another way.`
    case 'RECOVERY_COMPLETED':
      return p.handled ? `Recovered: ${p.detail}` : null
    case 'LOGIN_REQUIRED':
      return `Sign-in needed on ${p.app}. ${p.hint} I will carry on by myself once you are in.`
    case 'LOGIN_DETECTED':
      return `Signed in. Continuing where I left off.`
    case 'TASK_COMPLETED':
      return p.summary || 'Done.'
    case 'TASK_FAILED':
      return `Stopped: ${p.error}`
    case 'TASK_CANCELLED':
      return `Cancelled. ${p.reason || ''}`.trim()
    case 'ERROR':
      return p.error
    default:
      return null
  }
}

/**
 * The standing authorisation, remembered.
 *
 * Chrome destroys the popup constantly, so a choice held only in component
 * state is a choice you have to make again every single time you open it --
 * which is exactly the "why is it asking me again?" that made this setting
 * useless. It belongs in storage, not in a React hook.
 */
const PRE_APPROVE_KEY = 'agent.preApprove'
const EFFORT_KEY = 'agent.effort'
const CHAT_HISTORY_KEY = 'agent.chatHistory'
const MAX_HISTORY_THREADS = 20

function loadEffort(apply: (value: AgentEffort) => void) {
  try {
    chrome.storage?.local?.get(EFFORT_KEY, (bag) => {
      if (chrome.runtime?.lastError) return
      const value = bag?.[EFFORT_KEY]
      if (value === 'fast' || value === 'balanced' || value === 'deep') apply(value)
    })
  } catch {
    /* not running as an extension; the default stands */
  }
}

function saveEffort(value: AgentEffort) {
  try {
    chrome.storage?.local?.set({ [EFFORT_KEY]: value })
  } catch {
    /* nothing to persist to */
  }
}

function loadChatHistory(): ChatHistoryThread[] {
  try {
    const raw = localStorage.getItem(CHAT_HISTORY_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function saveChatHistory(threads: ChatHistoryThread[]) {
  try {
    localStorage.setItem(CHAT_HISTORY_KEY, JSON.stringify(threads.slice(0, MAX_HISTORY_THREADS)))
  } catch {
    /* history is a convenience; the task itself still runs */
  }
}

export function clearSavedChatHistory() {
  try {
    localStorage.removeItem(CHAT_HISTORY_KEY)
  } catch {
    /* history is local convenience data */
  }
}

function loadPreApprove(apply: (value: boolean) => void) {
  try {
    chrome.storage?.local?.get(PRE_APPROVE_KEY, (bag) => {
      if (chrome.runtime?.lastError) return
      apply(Boolean(bag?.[PRE_APPROVE_KEY]))
    })
  } catch {
    /* not running as an extension; the default stands */
  }
}

function savePreApprove(value: boolean) {
  try {
    chrome.storage?.local?.set({ [PRE_APPROVE_KEY]: value })
  } catch {
    /* nothing to persist to */
  }
}

export function useAgentRunner() {
  const [mode, setMode] = useState<PrivacyMode>('balanced')
  const [task, setTask] = useState('')
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [history, setHistory] = useState<ChatHistoryThread[]>(loadChatHistory)
  const [maskedScreenshot, setMaskedScreenshot] = useState<string | null>(null)
  const [maskedCount, setMaskedCount] = useState(0)
  const [masking, setMasking] = useState<MaskingReport | null>(null)
  const [blocked, setBlocked] = useState<string[]>([])
  const [statusText, setStatusText] = useState('')
  const [error, setError] = useState('')
  const [isRunning, setIsRunning] = useState(false)
  const [connected, setConnected] = useState(false)
  const [browserLinked, setBrowserLinked] = useState(false)
  const [authToken, setAuthToken] = useState('')
  const [pending, setPending] = useState<PendingConfirmation | null>(null)
  const [preApprove, setPreApproveState] = useState(false)
  const [effort, setEffortState] = useState<AgentEffort>('balanced')
  const [agentMode, setAgentModeState] = useState<AgentMode>('agent')
  // Which page the agent would act on. Empty means there is none.
  const [targetPage, setTargetPage] = useState<string | null>(null)

  const [localModelStatus, setLocalModelStatus] = useState<string | null>(null)
  const [reasoningProvider, setReasoningProvider] = useState<string | null>(null)
  const [reasoningModel, setReasoningModel] = useState<string | null>(null)
  const [modelChain, setModelChain] = useState<string[]>([])
  const [modelOnline, setModelOnline] = useState<boolean | null>(null)
  const lastTargetPageRef = useRef<string | null>(null)
  const messagesRef = useRef<ChatMessage[]>([])
  const isRunningRef = useRef(false)

  useEffect(() => {
    messagesRef.current = messages
  }, [messages])

  useEffect(() => {
    isRunningRef.current = isRunning
  }, [isRunning])

  useEffect(() => {
    saveChatHistory(history)
  }, [history])

  useEffect(() => {
    let alive = true
    void loadSettings().then((settings) => {
      if (alive) setMode(settings.privacyMode)
    })
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    let alive = true
    const refreshModelStatus = async () => {
      const controller = new AbortController()
      const timeout = window.setTimeout(() => controller.abort(), 3000)
      try {
        const settings = await loadSettings()
        const response = await fetch(settings.serverUrl, {
          cache: 'no-store',
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`Health check returned ${response.status}`)
        const result: unknown = await response.json()
        const health = result && typeof result === 'object'
          ? result as Record<string, unknown>
          : {}
        if (!alive) return
        setReasoningProvider(
          typeof health.reasoning_provider === 'string' ? health.reasoning_provider : null,
        )
        setReasoningModel(
          typeof health.reasoning_model === 'string' ? health.reasoning_model : null,
        )
        setModelChain(
          Array.isArray(health.model_chain)
            ? health.model_chain.filter((item): item is string => typeof item === 'string')
            : [],
        )
        setModelOnline(true)
      } catch {
        if (!alive) return
        setReasoningProvider(null)
        setReasoningModel(null)
        setModelChain([])
        setModelOnline(false)
      } finally {
        window.clearTimeout(timeout)
      }
    }

    void refreshModelStatus()
    const interval = window.setInterval(() => void refreshModelStatus(), 30000)
    return () => {
      alive = false
      window.clearInterval(interval)
    }
  }, [])
  /**
   * Ask the worker what page it can see, and keep asking.
   *
   * "There is no web page open" is something you need while you are writing the
   * command, not after a plan has been made and thrown away -- which is exactly
   * what "explain this page" did when the only windows open were the agent's
   * own and chrome://extensions, neither of which an extension can read.
   */
  useEffect(() => {
    let alive = true
    const poll = () => {
      try {
        chrome.runtime?.sendMessage({ type: 'AGENT_STATUS' }, (reply) => {
          if (!alive || chrome.runtime?.lastError || !reply) return
          const targetUrl = typeof reply.target_url === 'string' ? reply.target_url : ''
          const authToken = typeof reply.auth_token === 'string' ? reply.auth_token : ''
          setTargetPage(targetUrl)
          if (authToken) setAuthToken(authToken)
        })
        chrome.storage?.local?.get('local_model_status', (data) => {
          if (!alive || chrome.runtime?.lastError) return
          setLocalModelStatus(
            typeof data.local_model_status === 'string' ? data.local_model_status : null,
          )
        })
      } catch {
        /* not running as an extension */
      }
    }
    poll()
    const timer = setInterval(poll, 4000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [])

  // Restore the operator's standing answer before anything can ask them again.
  useEffect(() => {
    loadPreApprove(setPreApproveState)
    loadEffort(setEffortState)
  }, [])

  const setPreApprove = useCallback((value: boolean) => {
    setPreApproveState(value)
    savePreApprove(value)
  }, [])

  const setEffort = useCallback((value: AgentEffort) => {
    setEffortState(value)
    saveEffort(value)
  }, [])

  const setPrivacyMode = useCallback((value: PrivacyMode) => {
    setMode(value)
    void saveSettings({ privacyMode: value })
  }, [])

  const clearHistory = useCallback(() => {
    setHistory([])
    clearSavedChatHistory()
  }, [])

  const setAgentMode = useCallback((value: AgentMode) => {
    setAgentModeState(value)
    // Ask mode never needs a standing approval; keep the two controls from
    // contradicting each other in the UI.
    if (value === 'ask') {
      setPreApproveState(false)
      savePreApprove(false)
    }
  }, [])

  const dismissError = useCallback(() => setError(''), [])

  const socketRef = useRef<WebSocket | null>(null)
  // runAgent is declared before detach, so reach it through a ref.
  const taskIdRef = useRef<string | null>(null)
  const seenRef = useRef<Set<number>>(new Set())
  const announcedCommandsRef = useRef<Set<string>>(new Set())
  const extensionReady = isExtensionReady()

  const push = useCallback((role: ChatMessage['role'], text: string) => {
    setMessages((current) => {
      const last = current[current.length - 1]
      if (last && last.role === role && last.text === text) return current
      return [...current, { id: createId('msg'), role, text }]
    })
  }, [])

  const archiveCurrentChat = useCallback((reason: 'new-chat' | 'new-page' | 'new-task') => {
    const current = messagesRef.current
    if (current.length === 0) return
    const firstUser = current.find((message) => message.role === 'user')?.text
    const pageUrl = lastTargetPageRef.current || targetPage || ''
    const title = firstUser
      ? firstUser.slice(0, 70)
      : reason === 'new-page'
        ? 'Chat from previous page'
        : 'Previous chat'
    const thread: ChatHistoryThread = {
      id: createId('hist'),
      title,
      pageUrl,
      createdAt: new Date().toISOString(),
      messages: current,
    }
    setHistory((existing) => [thread, ...existing].slice(0, MAX_HISTORY_THREADS))
  }, [targetPage])

  useEffect(() => {
    const previous = lastTargetPageRef.current
    if (previous === null) {
      lastTargetPageRef.current = targetPage
      return
    }
    if (!targetPage || targetPage === previous) return
    if (isRunningRef.current || messagesRef.current.length === 0) {
      lastTargetPageRef.current = targetPage
      return
    }
    archiveCurrentChat('new-page')
    lastTargetPageRef.current = targetPage
    setMessages([])
    messagesRef.current = []
    seenRef.current = new Set()
    setMaskedScreenshot(null)
    setMaskedCount(0)
    setMasking(null)
    setBlocked([])
    setPending(null)
    setStatusText('')
    taskIdRef.current = null
  }, [archiveCurrentChat, targetPage])

  const startNewChat = useCallback(() => {
    if (isRunningRef.current) return
    archiveCurrentChat('new-chat')
    setError('')
    setMessages([])
    messagesRef.current = []
    seenRef.current = new Set()
    setMaskedScreenshot(null)
    setMaskedCount(0)
    setMasking(null)
    setBlocked([])
    setPending(null)
    setStatusText('')
    taskIdRef.current = null
  }, [archiveCurrentChat])

  const handle = useCallback((e: Envelope) => {
    // The server replays history on reconnect; do not narrate it twice.
    if (e.seq) {
      if (seenRef.current.has(e.seq)) return
      seenRef.current.add(e.seq)
    }
    const p = e.payload || {}
    if (e.task_id) taskIdRef.current = e.task_id
    if (e.type === 'TASK_CREATED' && e.task_id && typeof p.command === 'string') {
      announcedCommandsRef.current.add(`${e.task_id}\u0000${p.command}`)
    }

    switch (e.type) {
      case 'STATE_CHANGED': {
        const done = ['COMPLETED', 'FAILED', 'CANCELLED'].includes(p.state)
        setIsRunning(!done)
        setStatusText(p.detail ? `${p.state} — ${p.detail}` : String(p.state).toLowerCase())
        break
      }
      case 'OBSERVATION_RECEIVED': {
        setStatusText(`Looking at ${String(p.url || '').slice(0, 60)}`)
        // The masked snapshot is proof of what was blacked out before anything
        // left the machine. Only replace it when a new one actually arrives.
        if (p.screenshot) setMaskedScreenshot(`data:image/jpeg;base64,${p.screenshot}`)
        break
      }
      case 'MASKING_APPLIED': {
        const byType = (p.pii_redactions || {}) as Record<string, number>
        const occ = Object.values(p.pii_occurrences || {})
          .reduce((a: number, b: unknown) => a + Number(b || 0), 0)
        setMasking({
          byType,
          occurrences: occ,
          regions: p.regions || [],
          piiTotal: Number(p.pii_total || 0),
          maskedRegions: Number(p.masked_regions || 0),
          injectionsNeutralized: Number(p.injections_neutralized || 0),
          injections: p.injections || [],
          llmInputSample: String(p.llm_input_sample || ''),
          nameNer: p.name_ner && typeof p.name_ner === 'object'
            ? {
                status: String(p.name_ner.status || 'unknown'),
                entities: Number(p.name_ner.entities || 0),
                ms: p.name_ner.ms != null && Number.isFinite(Number(p.name_ner.ms))
                  ? Number(p.name_ner.ms)
                  : null,
              }
            : undefined,
        })
        // The badge counts everything withheld: values replaced in the text and
        // regions blacked out of the screenshot.
        setMaskedCount(Number(p.pii_total || 0) + Number(p.masked_regions || 0))
        break
      }
      case 'PAGE_READ_BY_SIGHT':
        // A page the browser forbids content scripts on. Masking needs that
        // script, so say plainly whether the capture was redacted -- claiming
        // privacy that did not happen is worse than admitting the gap.
        setMasking((current) => ({
          byType: { ...(current?.byType || {}), ...(p.redacted_after_reading || {}) },
          piiTotal: Object.values(p.redacted_after_reading || {})
            .reduce((a: number, b: unknown) => a + Number(b || 0), 0),
          maskedRegions: current?.maskedRegions || 0,
          occurrences: current?.occurrences || 0,
          regions: current?.regions || [],
          injectionsNeutralized: current?.injectionsNeutralized || 0,
          injections: current?.injections || [],
          llmInputSample: current?.llmInputSample || '',
          nameNer: current?.nameNer,
          readBySight: true,
          maskNote: String(p.mask_note || ''),
        }))
        break
      case 'SECURITY_BLOCKED':
        setBlocked((current) => [...current.slice(-4), String(p.reason || '')])
        break
      case 'CONFIRMATION_REQUESTED':
        setPending({
          actionId: p.action_id,
          preview: p.preview || '',
          textPreview: p.text_preview || '',
          targetName: p.target_name || '',
          url: p.url || '',
          reason: p.reason || '',
          rulesFired: p.decision?.rules_fired || [],
          screenshot: p.screenshot ? `data:image/jpeg;base64,${p.screenshot}` : null,
          requiresLiveHuman: !!p.requires_live_human,
        })
        break
      case 'CONFIRMATION_GRANTED':
      case 'CONFIRMATION_DENIED':
        setPending(null)
        break
      case 'TASK_COMPLETED':
      case 'TASK_FAILED':
      case 'TASK_CANCELLED':
        setIsRunning(false)
        setPending(null)
        if (e.type === 'TASK_FAILED') setError(p.error || '')
        break
      case 'WS_CONNECTED':
        setBrowserLinked(true)
        break
      case 'WS_DISCONNECTED':
        setBrowserLinked(false)
        break
      case 'ERROR':
        setError(p.error || '')
        break
    }

    if (NARRATED.has(e.type)) {
      const line = describe(e)
      if (line) push('assistant', line)
    }
  }, [push])

  // -- transport ------------------------------------------------------------
  useEffect(() => {
    if (!authToken) return
    let closed = false
    let retry: ReturnType<typeof setTimeout> | null = null

    const connect = () => {
      if (closed) return
      let ws: WebSocket
      try {
        ws = new WebSocket(SERVER_WS, ['drishti.v1', `auth.${authToken}`])
      } catch {
        retry = setTimeout(connect, RECONNECT_MS)
        return
      }
      socketRef.current = ws

      ws.onopen = () => {
        setConnected(true)
        setError('')
      }
      ws.onclose = () => {
        setConnected(false)
        socketRef.current = null
        if (!closed) retry = setTimeout(connect, RECONNECT_MS)
      }
      ws.onmessage = (event) => {
        let msg: { type?: string; payload?: HelloPayload }
        try {
          msg = JSON.parse(event.data) as { type?: string; payload?: HelloPayload }
        } catch {
          return
        }
        if (msg.type === 'HELLO') {
          setBrowserLinked(!!msg.payload?.browser_connected)
          // A browser-action popup is destroyed the moment it loses focus, and
          // the agent takes focus every time it opens a tab. So on every mount
          // we rebuild from the server: the snapshot restores the last masked
          // shot and any pending approval, and the replay refills the thread.
          const snap = msg.payload?.snapshot
          if (snap) {
            if (snap.last_screenshot) {
              setMaskedScreenshot(`data:image/jpeg;base64,${snap.last_screenshot}`)
            }
            const live = !['COMPLETED', 'FAILED', 'CANCELLED'].includes(snap.state ?? '')
            setIsRunning(live)
            if (snap.task_id) taskIdRef.current = snap.task_id
            if (snap.command) {
              const commandKey = `${snap.task_id || ''}\u0000${snap.command}`
              if (!announcedCommandsRef.current.has(commandKey)) {
                announcedCommandsRef.current.add(commandKey)
                push('user', snap.command)
              }
            }
            if (snap.state) setStatusText(String(snap.state).toLowerCase())
          }
          // Replay only THIS task. The event bus keeps one ring buffer for the
          // whole server, so an unfiltered replay refills the thread with the
          // previous task's narration -- and since the snapshot's command is
          // pushed first, the message you just sent ends up buried above the
          // old task's output instead of sitting at the end where you wrote it.
          const current = snap?.task_id
          ;(msg.payload?.replay || [])
            .filter((ev: Envelope) => !current || ev.task_id === current)
            .forEach((ev: Envelope) => handle(ev))
          return
        }
        if (msg.type === 'PONG') return
        handle(msg as Envelope)
      }
    }

    connect()
    const ping = setInterval(() => {
      const ws = socketRef.current
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ v: 1, type: 'PING', payload: {} }))
      }
    }, 25000)

    return () => {
      closed = true
      clearInterval(ping)
      if (retry) clearTimeout(retry)
      socketRef.current?.close()
    }
  }, [authToken, handle, push])

  const send = useCallback((type: string, payload: Record<string, unknown>) => {
    const ws = socketRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setError('Not connected to the reasoning server. Start it with: npm run server')
      return false
    }
    ws.send(JSON.stringify({ v: 1, type, ts: new Date().toISOString(), payload }))
    return true
  }, [])

  const statusLine = useMemo(() => {
    if (!connected) return 'Connecting to the reasoning server…'
    if (!browserLinked) return 'Waiting for the extension to attach — open any normal web page.'
    if (pending) return 'Waiting for your approval.'
    return statusText
  }, [connected, browserLinked, pending, statusText])

  // A page it can read, the host it would act on, or nothing at all.
  const pageLine = useMemo(() => {
    if (targetPage === null) return ''
    if (!targetPage) return 'No web page open — open a normal http(s) tab first.'
    try {
      return 'Working on ' + new URL(targetPage).hostname
    } catch {
      return 'Working on ' + targetPage.slice(0, 40)
    }
  }, [targetPage])

  function updateTask(next: string) {
    setTask(next)
  }

  function runAgent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const command = task.trim()
    if (!command || isRunning) return

    setError('')
    archiveCurrentChat('new-task')
    setMessages([])
    messagesRef.current = []
    seenRef.current = new Set()
    setMaskedScreenshot(null)
    setMaskedCount(0)
    setMasking(null)
    setBlocked([])
    push('user', command)

    if (send('TASK_CREATE', {
      command,
      pre_approved: agentMode === 'agent' && preApprove,
      privacy_mode: mode,
      effort,
      answer_only: agentMode === 'ask',
    })) {
      setIsRunning(true)
      setStatusText(agentMode === 'ask' ? 'Reading the page…' : 'Planning…')
      setTask('')
    }
  }

  const approve = useCallback(() => {
    send('CONFIRMATION_GRANTED', { task_id: taskIdRef.current, scope: 'once' })
    setPending(null)
  }, [send])

  /**
   * Answer for the rest of this task, not just for this one action.
   *
   * Being asked separately about every message in a run is what stops a task
   * finishing: the window loses focus, nobody answers, and the send is dropped.
   * The policy layer still classifies and logs every action, and an
   * authentication code still stops for a person regardless of this.
   */
  const approveAll = useCallback(() => {
    setPreApprove(true)
    send('CONFIRMATION_GRANTED', { task_id: taskIdRef.current, scope: 'task' })
    setPending(null)
  }, [send, setPreApprove])

  const deny = useCallback(() => {
    send('CONFIRMATION_DENIED', { task_id: taskIdRef.current })
    setPending(null)
  }, [send])

  const cancel = useCallback(() => {
    send('TASK_CANCEL', { task_id: taskIdRef.current })
  }, [send])

  /**
   * Reopen this same UI as a standalone window.
   *
   * Chrome destroys a browser-action popup as soon as it loses focus, and the
   * agent takes focus every time it opens a tab -- so watching a task from the
   * popup means watching it vanish. A detached window survives, and you can
   * put it beside the tab the agent is driving.
   */
  /**
   * Reopen this UI as a standalone window, where the popup already is.
   *
   * Chrome anchors the popup under the extension icon and destroys it the
   * moment focus moves -- and the agent takes focus every time it opens a tab.
   * The window replaces it in the same spot so nothing appears to jump.
   */
  const detach = useCallback(() => {
    try {
      // Close this popup only once the new window actually exists. Closing
      // first races the creation and can leave you with neither.
      chrome.windows.create(
        {
          url: chrome.runtime.getURL('index.html') + '#detached',
          type: 'popup',
          // The popup body is 390x600. chrome.windows.create sizes the OUTER
          // window, frame included, so ask for a little more or the content is
          // clipped. In detached mode the layout also stretches to fill,
          // so resizing the window works properly from here on.
          width: 406,
          height: 648,
          // Put it exactly where the popup is standing, so it reads as the
          // same panel staying put rather than a new window appearing
          // somewhere else on the screen.
          left: Math.max(0, Math.round(window.screenX)),
          top: Math.max(0, Math.round(window.screenY)),
        },
        (created?: unknown) => {
          if (created) window.close()
          else setError('Could not open a separate window.')
        },
      )
    } catch {
      setError('Could not open a separate window.')
    }
  }, [])

  const isDetached = isDetachedNow()

  return {
    error,
    extensionReady: extensionReady && browserLinked,
    isRunning,
    messages,
    mode,
    statusText: statusLine,
    pageLine,
    hasPage: targetPage === null || Boolean(targetPage),
    task,
    maskedScreenshot,
    maskedCount,
    masking,
    blocked,
    connected,
    browserLinked,
    history,
    clearHistory,
    pending,
    preApprove,
    setPreApprove,
    effort,
    setEffort,
    agentMode,
    setAgentMode,
    dismissError,
    approve,
    approveAll,
    deny,
    cancel,
    startNewChat,
    runAgent,
    setMode: setPrivacyMode,
    updateTask,
    detach,
    isDetached,
    serverUrl: SERVER_HTTP,
    localModelStatus,
    reasoningProvider,
    reasoningModel,
    modelChain,
    modelOnline,
  }
}
