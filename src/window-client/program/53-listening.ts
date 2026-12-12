export const PART_53_LISTENING = `  // Decision 215: the Place view's listening ear. While the Place view is open and the tab
  // is visible, the window checks GET /api/talk/now on Talk's schedule (the served interval
  // plus a random wait, the same back-off after a failure, the same idle slow-down) and keeps
  // only its listening list. It reads no lines and never refreshes the city view the way Talk
  // does (decision 129). Quiet rooms are left out of the list and their residents show only
  // the quiet notice; a resident this browser muted has no row to carry an ear.
  const NO_LISTENING = Object.freeze([])
  // A cue ends within minutes; a later time still re-checks at least this often.
  const LISTENING_END_WAIT_MAX_MS = 600000
  const SVG_NS = 'http://www.w3.org/2000/svg'
  let listeningRevision = 0
  let listeningTimer = 0
  let listeningEndTimer = 0
  let listeningChecking = false
  let listeningFailures = 0
  let listeningCheckMs = TALK_CHECK_MS
  let listeningDelayIsIdle = false
  // The ears the last drawing from here could show, as listeningEarKey gives them.
  let listeningDrawnKey = ''

  function listeningEarActive() {
    return state.view === 'place' && !document.hidden
  }

  function nextListeningCheckDelay() {
    return talkCheckDelay({
      failures: listeningFailures,
      idleMs: Date.now() - state.talk.lastInputAt,
      checkMs: listeningCheckMs,
      retryMaxMs: TALK_RETRY_MAX_MS,
      idleAfterMs: TALK_IDLE_MS,
      idleCheckMs: TALK_IDLE_CHECK_MS,
      jitterMaxMs: TALK_CHECK_JITTER_MS,
      random: Math.random(),
    })
  }

  function scheduleListeningCheck(delay) {
    window.clearTimeout(listeningTimer)
    listeningTimer = 0
    listeningDelayIsIdle = false
    if (!listeningEarActive()) return
    listeningDelayIsIdle = listeningFailures === 0 && TALK_IDLE_MS > 0 &&
      Date.now() - state.talk.lastInputAt >= TALK_IDLE_MS
    listeningTimer = window.setTimeout(() => {
      listeningTimer = 0
      listeningDelayIsIdle = false
      void checkListening()
    }, delay)
  }

  // Keeps the cues, takes each ear away when its listening_until passes, and draws the page
  // again only when the set of ears a human could see changes.
  function setListening(rows) {
    state = { ...state, listening: rows }
    window.clearTimeout(listeningEndTimer)
    listeningEndTimer = 0
    const endMs = nextListeningEndMs(rows, Date.now())
    if (endMs !== null) {
      listeningEndTimer = window.setTimeout(() => {
        listeningEndTimer = 0
        setListening(Object.freeze(state.listening.filter(row => row.untilMs > Date.now())))
      }, Math.min(LISTENING_END_WAIT_MAX_MS, Math.max(0, endMs - Date.now()) + 1))
    }
    const shownKey = listeningEarKey(rows, Date.now())
    if (shownKey === listeningDrawnKey) return
    listeningDrawnKey = shownKey
    renderAll()
  }

  async function checkListening() {
    if (!listeningEarActive() || listeningChecking) return
    const revision = ++listeningRevision
    listeningChecking = true
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    const body = await readTalkNowJson(controller.signal)
    window.clearTimeout(timeout)
    if (revision !== listeningRevision) return
    listeningChecking = false
    const head = normalizeTalkNow(body, { minMs: TALK_CHECK_MIN_MS, maxMs: TALK_CHECK_MAX_MS })
    const rows = head ? normalizeListening(body) : null
    // A failed check removes every ear, so none can stay after its cue may have ended.
    if (!rows) {
      listeningFailures += 1
      scheduleListeningCheck(nextListeningCheckDelay())
      setListening(NO_LISTENING)
      return
    }
    listeningFailures = 0
    listeningCheckMs = head.checkMs
    scheduleListeningCheck(nextListeningCheckDelay())
    setListening(rows)
  }

  // Called on every render: starts the check on the Place view, and anywhere else (or in a
  // hidden tab) stops it and forgets every cue, so returning never shows an old ear.
  function syncListeningTimer() {
    if (listeningEarActive()) {
      if (!listeningTimer && !listeningChecking) void checkListening()
      return
    }
    window.clearTimeout(listeningTimer)
    window.clearTimeout(listeningEndTimer)
    listeningTimer = 0
    listeningEndTimer = 0
    listeningDelayIsIdle = false
    if (listeningChecking) {
      listeningRevision += 1
      listeningChecking = false
    }
    if (state.listening.length || listeningDrawnKey) {
      state = { ...state, listening: NO_LISTENING }
      listeningDrawnKey = ''
      window.queueMicrotask(renderAll)
    }
  }

  function noteListeningInput() {
    if (!listeningDelayIsIdle) return
    scheduleListeningCheck(nextListeningCheckDelay())
  }

  // One still glyph in the page's ink colour with a text label; no animation, no link.
  function listeningEarNode(resident) {
    if (!listeningEarActive() ||
        !listeningEarShows(state.listening, resident.id, resident.current_place_id, Date.now())) return null
    const ear = element('span', 'listening-ear')
    ear.setAttribute('role', 'img')
    ear.setAttribute('aria-label', 'Listening')
    ear.title = 'Listening'
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', '0 0 16 16')
    svg.setAttribute('aria-hidden', 'true')
    svg.setAttribute('focusable', 'false')
    for (const shape of [
      'M4.5 6.5a3.75 3.75 0 0 1 7.5 0c0 2.1-1.6 2.7-2.3 3.8-.6 1-.5 2.5-1.9 3-1.1.4-2.1-.2-2.5-1.1',
      'M6.6 6.6a1.7 1.7 0 0 1 3.3-.4c.2 1-.5 1.5-1.2 1.9',
    ]) {
      const path = document.createElementNS(SVG_NS, 'path')
      path.setAttribute('d', shape)
      svg.append(path)
    }
    ear.append(svg)
    return ear
  }

`;
