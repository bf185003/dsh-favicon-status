/**
 * DOM controller for the tab indicator: subscribes to the ui-session status
 * snapshot, swaps the document favicon for the painted ring, spins it while
 * any session runs, and restores the original icon on idle and on dispose
 * (HMR safety). Timer ticks compute the rotation from the wall clock, so a
 * throttled background tab still advances the spin on every allowed tick.
 *
 * Hidden tabs are throttled to roughly one timer tick per second, so the spin
 * period stretches while the page is hidden: each allowed tick then advances
 * about 72° instead of aliasing into a crawl. The slow period applies only
 * while the page is hidden.
 *
 * The monitor also tracks running→idle transitions: a session that finished
 * while the user watched (so the kernel never armed its completion reminder)
 * stays shown green for the done-visibility window, then fades back to the
 * default favicon when nothing else indicates. The window is a background
 * reminder only: returning to the page clears it immediately, and the states
 * coexist in the ring, so a finished session beside a running one paints a
 * green wedge next to the spinning blue one.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { FaviconRenderer } from './favicon.ts'
import type { TabCounts } from './status.ts'
import { aggregateTabCounts, EMPTY_TAB_COUNTS, isEmptyTabCounts } from './status.ts'

/** Monitor tuning; every field optional so the defaults stay deployment-tunable through Config. */
export interface TabStatusOptions {
  /** Full ring rotation period in ms while any session runs (default 1200). */
  spinMs?: number
  /** Animation tick in ms (default 150; browsers throttle background ticks). */
  tickMs?: number
  /** How long a running→idle transition stays shown green, in ms (default 30000). */
  doneVisibleMs?: number
}

/** The running monitor handle: re-read the status source and tear down. */
export interface TabStatusMonitor {
  /** Re-evaluate from the latest status snapshot (initial paint included). */
  sync(): void
  /** Stop animating and restore the original favicon. */
  dispose(): void
}

/**
 * The observable status source the monitor subscribes to. The kernel's
 * `UiSession.sessionStatus` satisfies it structurally, so the monitor needs no
 * dependency on the ui-slots observable types.
 */
export interface TabStatusSource {
  /** @returns the current per-session status snapshot. */
  getSnapshot(): SessionStatusSnapshot
  /**
   * @param listener - called after every published snapshot change.
   * @returns the disposer removing the listener.
   */
  subscribe(listener: () => void): () => void
}

const DEFAULT_SPIN_MS = 1200
const DEFAULT_TICK_MS = 150
const DEFAULT_DONE_VISIBLE_MS = 30_000

/** Find the document's primary tab favicon link (rel containing "icon"). */
function faviconLink(doc: Document): HTMLLinkElement | null {
  return doc.querySelector<HTMLLinkElement>('link[rel~="icon"]')
}

/**
 * Create the tab-status monitor over the ui-session status snapshot, which
 * carries every session fact the indicator reads: running, the effective
 * pending interaction, and the background-completion reminder. The monitor
 * subscribes itself: a status change repaints immediately, and dispose tears
 * the subscription down with the favicon restore.
 * @param doc - document whose favicon link is swapped.
 * @param sessionStatus - the ui-session status snapshot source
 * (`ctx.uiSession.sessionStatus`).
 * @param renderer - frame painter (canvas-based in the browser, fake in specs).
 * @param options - spin/tick tuning.
 * @returns the monitor handle.
 */
export function createTabStatusMonitor(
  doc: Document,
  sessionStatus: TabStatusSource,
  renderer: FaviconRenderer,
  options: TabStatusOptions = {},
): TabStatusMonitor {
  const spinMs = options.spinMs ?? DEFAULT_SPIN_MS
  const tickMs = options.tickMs ?? DEFAULT_TICK_MS
  const doneVisibleMs = options.doneVisibleMs ?? DEFAULT_DONE_VISIBLE_MS
  const originalLink = faviconLink(doc)
  // Raw attribute, not the resolved property: restoring setAttribute keeps the
  // document's original relative URL exactly as authored.
  const originalHref = originalLink?.getAttribute('href')
  let ownLink: HTMLLinkElement | null = null
  let timer: number | undefined
  let counts: TabCounts = EMPTY_TAB_COUNTS
  /** Sessions whose running→idle transition is still shown green: id → expiry. */
  const doneUntil = new Map<SessionId, number>()
  /** Running sessions as of the previous snapshot, for transition detection. */
  let previousRunning = new Set<SessionId>()
  /** Dispose already ran: late image loads must not repaint a torn-down monitor. */
  let disposed = false

  const activeLink = (): HTMLLinkElement | null => {
    if (originalLink !== null) return originalLink
    if (ownLink !== null) return ownLink
    const created = doc.createElement('link')
    created.rel = 'icon'
    created.type = 'image/png'
    doc.head.appendChild(created)
    ownLink = created
    return created
  }

  const stop = (): void => {
    if (timer === undefined) return
    window.clearInterval(timer)
    timer = undefined
  }

  const restore = (): void => {
    stop()
    if (originalLink !== null) {
      if (originalHref !== null && originalHref !== undefined) {
        originalLink.setAttribute('href', originalHref)
      }
    } else if (ownLink !== null) {
      ownLink.remove()
      ownLink = null
    }
  }

  const paint = (rotation: number): void => {
    const dataUrl = renderer.render(counts, rotation)
    if (dataUrl === null) {
      restore()
      return
    }
    const link = activeLink()
    if (link !== null) link.href = dataUrl
  }

  /**
   * Hidden tabs get roughly one timer tick per second; a fivefold slower
   * period keeps each sampled tick at ~72°, a legible clockwise rotation
   * instead of an aliased crawl. The factor applies only while hidden.
   */
  const HIDDEN_SPIN_FACTOR = 5
  let activeSpinMs = doc.visibilityState === 'visible' ? spinMs : spinMs * HIDDEN_SPIN_FACTOR
  const rotationOf = (): number => ((Date.now() % activeSpinMs) / activeSpinMs) * Math.PI * 2

  /**
   * Full re-evaluation: detect running→idle transitions, prune expired done
   * windows, re-aggregate counts, and repaint. Runs on every status change and
   * every animation tick, so an expiring done window restores the favicon even
   * when the snapshot itself has not changed.
   */
  const evaluate = (): void => {
    const statuses = sessionStatus.getSnapshot()
    const now = Date.now()
    // Mark sessions that just stopped running: shown green briefly even when
    // the kernel's completion reminder was never armed (the user was watching
    // this session finish). The window is armed unconditionally, not only when
    // `completionUnread` is absent: the kernel clears that reminder when the
    // user acknowledges the session, and the window then keeps the green
    // visible for its full duration instead of dropping it the moment the
    // reminder clears.
    const runningIds = new Set<SessionId>()
    for (const [id, status] of statuses) {
      if (status.running === true) runningIds.add(id)
    }
    for (const id of previousRunning) {
      if (runningIds.has(id)) continue
      const status = statuses.get(id)
      if (status !== undefined && status.pendingInteraction === undefined) {
        doneUntil.set(id, now + doneVisibleMs)
      }
    }
    previousRunning = runningIds
    for (const [id, until] of doneUntil) {
      if (until <= now) doneUntil.delete(id)
    }
    // The done window participates in the counts even while another session
    // runs: the ring splits (green wedge next to the spinning blue), so the
    // tab reports partial completion instead of hiding it.
    const recentlyDone = doneUntil.size > 0 ? new Set(doneUntil.keys()) : undefined
    counts = aggregateTabCounts(statuses, recentlyDone)
    if (isEmptyTabCounts(counts)) {
      restore()
      return
    }
    if (counts.running > 0 || doneUntil.size > 0) start()
    else stop()
    paint(counts.running > 0 ? rotationOf() : 0)
  }

  const start = (): void => {
    if (timer !== undefined) return
    timer = window.setInterval(evaluate, tickMs)
  }

  const unsubscribeStatus = sessionStatus.subscribe(evaluate)
  // Hidden tabs switch to the slow spin period (the browser throttles their
  // timers); visible tabs return to the configured period and drop the done
  // window, since the user now sees the UI itself.
  const onVisibilityChange = (): void => {
    const hidden = doc.visibilityState !== 'visible'
    activeSpinMs = hidden ? spinMs * HIDDEN_SPIN_FACTOR : spinMs
    if (!hidden) doneUntil.clear()
    evaluate()
  }

  doc.addEventListener('visibilitychange', onVisibilityChange)
  evaluate()
  // Load the document's original favicon graphic (the whale) into the ring's
  // hole; a missing or failed icon leaves the ring hollow. The document's own
  // icon is same-origin, so no crossOrigin attribute is needed.
  if (originalHref !== null && originalHref !== undefined) {
    const image = new Image()
    image.onload = () => {
      if (disposed) return
      renderer.setCenter(image)
      evaluate()
    }
    image.onerror = () => { /* keep the ring hollow */ }
    image.src = originalHref
  }
  return {
    sync: evaluate,
    dispose() {
      disposed = true
      unsubscribeStatus()
      doc.removeEventListener('visibilitychange', onVisibilityChange)
      restore()
    },
  }
}
