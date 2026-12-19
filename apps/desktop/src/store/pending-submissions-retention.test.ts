// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { $queuedPromptsBySession, getQueuedPrompts } from './composer-queue'
import { journaledPendingSessions, readPendingSubmissions, reconcilePendingSubmissions } from './pending-submissions'

// The persisted per-admission key format (one key per session and admission).
const PREFIX = 'hermes.desktop.pendingSubmissions.v2:'
const journalKey = (session: string, id: string) => `${PREFIX}${JSON.stringify([session, id])}`
const DAY = 24 * 60 * 60 * 1000

// A long-lived profile's origin storage outgrows jsdom's quota, so these cases run on a Map-backed
// Storage. Installing a new view over the same Map is a renderer restart.
function installStorage(data: Map<string, string>) {
  const storage = {
    get length() { return data.size },
    key: (index: number) => [...data.keys()][index] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) },
    clear: () => data.clear()
  }

  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage })

  return storage
}

const journalKeys = (data: Map<string, string>) => [...data.keys()].filter(key => key.startsWith(PREFIX))

const real = window.localStorage

beforeEach(() => {
  real.clear()
  $queuedPromptsBySession.set({})
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  Object.defineProperty(window, 'localStorage', { configurable: true, value: real })
  real.clear()
  $queuedPromptsBySession.set({})
})

it('drops retirements that carry no time and keeps recent ones and unsettled admissions', () => {
  const data = new Map<string, string>()

  for (let session = 0; session < 3000; session += 1) {
    for (let admission = 0; admission < 20; admission += 1) {
      data.set(journalKey(`s-${session}`, `a-${admission}`), JSON.stringify({ id: `a-${admission}`, text: '', status: 'retired' }))
    }
  }

  data.set(journalKey('live', 'q'), JSON.stringify({ id: 'q', text: 'waiting', status: 'queued' }))
  data.set(journalKey('recent', 'r'), JSON.stringify({ id: 'r', text: '', status: 'retired', retiredAt: Date.now() - DAY }))
  installStorage(data)

  expect(journaledPendingSessions()).toEqual(['live'])
  expect(journalKeys(data).sort()).toEqual([journalKey('live', 'q'), journalKey('recent', 'r')].sort())
  expect(readPendingSubmissions('recent').r?.status).toBe('retired')
})

it("reconciling one session never reads another session's journal records", () => {
  const data = new Map<string, string>()
  const now = Date.now()

  for (let session = 0; session < 200; session += 1) {
    for (let admission = 0; admission < 20; admission += 1) {
      data.set(journalKey(`s-${session}`, `a-${admission}`), JSON.stringify({ id: `a-${admission}`, text: '', status: 'retired', retiredAt: now }))
    }
  }

  data.set(journalKey('target', 'q'), JSON.stringify({ id: 'q', text: 'mine', status: 'queued' }))
  const read = vi.spyOn(installStorage(data), 'getItem')

  reconcilePendingSubmissions('target', [{ admission_id: 'q', status: 'queued', user: 'mine' }])
  expect(getQueuedPrompts('target').map(({ id, text }) => [id, text])).toEqual([['q', 'mine']])
  expect(readPendingSubmissions('target').q?.status).toBe('queued')

  const foreign = read.mock.calls.map(([key]) => key).filter(key => key.startsWith(PREFIX) && !key.startsWith(`${PREFIX}["target",`))
  expect(foreign).toEqual([])
})

it('a retirement under a week old still blocks a late snapshot; an older one is dropped', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const start = new Date('2026-01-01T00:00:00Z').getTime()
  vi.setSystemTime(start)
  const data = new Map<string, string>()
  installStorage(data)

  const listed = [{ admission_id: 'a', status: 'queued', user: 'ran long ago' }]
  reconcilePendingSubmissions('chat', listed)
  reconcilePendingSubmissions('chat', [])
  reconcilePendingSubmissions('idle', [{ admission_id: 'b', status: 'queued', user: 'also ran' }])
  reconcilePendingSubmissions('idle', [])
  expect(readPendingSubmissions('chat').a?.status).toBe('retired')

  // Six days on, after a restart and its gateway open: a delayed snapshot that still lists it does
  // not bring the card back.
  vi.setSystemTime(start + 6 * DAY)
  installStorage(data)
  expect(journaledPendingSessions()).toEqual([])
  reconcilePendingSubmissions('chat', listed)
  expect(getQueuedPrompts('chat')).toEqual([])
  expect(readPendingSubmissions('chat').a?.status).toBe('retired')

  // Two weeks on: the running renderer drops it on the session's next snapshot; a session with no
  // further snapshot is dropped by the next gateway open's walk.
  vi.setSystemTime(start + 14 * DAY)
  reconcilePendingSubmissions('chat', [])
  expect(data.has(journalKey('chat', 'a'))).toBe(false)
  expect(data.has(journalKey('idle', 'b'))).toBe(true)
  installStorage(data)
  expect(journaledPendingSessions()).toEqual([])
  expect(journalKeys(data)).toEqual([])
})

// Another window's record reaches this one through shared storage before its `storage` event:
// both reads see it at once, so a newer snapshot retires it and recovery after an open finds it.
it("another window's record counts as soon as it is in storage", () => {
  const listed = [{ admission_id: 'x', status: 'queued', user: 'sent from the other window' }]
  real.setItem(journalKey('shared', 'x'), JSON.stringify({ id: 'x', text: 'sent from the other window', status: 'queued' }))

  expect(journaledPendingSessions()).toEqual(['shared'])

  // A current snapshot without it retires it; a delayed older one that still lists it stays stale.
  reconcilePendingSubmissions('shared', [], { epoch: 'e', sequence: 5 })
  reconcilePendingSubmissions('shared', listed, { epoch: 'e', sequence: 3 })
  expect(getQueuedPrompts('shared')).toEqual([])
  expect(readPendingSubmissions('shared').x?.status).toBe('retired')
  expect(journaledPendingSessions()).toEqual([])
})
