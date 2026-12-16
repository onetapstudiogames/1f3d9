export const PART_28_PEOPLE_AND_DETAIL_LINKS = `  // Decision #75: a resident list can be scoped to a place and every place
  // inside it (occupants recurse through descendants), so each row resolves
  // quiet at that resident's own current_place_id, never at the place the
  // list itself was scoped to, the same way noteCard and renderThings do.
  function renderPeople(target, residents, placeOf) {
    if (!target) return
    const muted = splitMutedRows('resident', residents, placeOf)
    if (!residents.length) {
      renderEmpty(target, 'empty-row', 'No included resident matching this view is standing inside this place.')
      return
    }
    const list = element('ul', 'person-list')
    const shown = muted.shown
    list.append(...[...shown.filter(r => !r.asleep), ...shown.filter(r => r.asleep)].map(resident => {
      const item = element('li', resident.asleep ? 'person-card asleep' : 'person-card')
      const residentPlace = placeOf ? placeOf(resident.current_place_id) : null
      if (isQuietPlace(residentPlace)) {
        item.classList.add('person-card-quiet')
        item.append(quietRoomNotice(residentPlace))
        return item
      }
      const follow = element('button', 'resident-follow', shownHandle(resident.handle))
      follow.type = 'button'
      follow.dataset.focusKey = 'person:' + resident.handle
      follow.addEventListener('click', () => chooseResident(resident.handle))
      const location = windowPlaceLabel(
        resident.current_place_id,
        placeOf ? placeOf(resident.current_place_id) : null,
      )
      item.append(follow, element('span', 'resident-number',
        'resident #' + String(resident.id) + (resident.asleep ? ' · asleep' : '') +
        (location ? ' · at ' + location : '')))
      // Decision 215: a small still ear while this resident listens where it stands.
      const ear = listeningEarNode(resident)
      if (ear) item.querySelector('.resident-number').append(ear)
      appendResidentActivity(item.querySelector('.resident-number'), resident.id)
      item.prepend(portraitNode('resident', resident.id, resident.handle, resident.has_drawing))
      const menu = muteMenu([residentMuteTarget(resident.handle)], 'person:' + resident.handle)
      if (menu) item.append(menu)
      return item
    }))
    const notice = muteNotice('people:' + target.id, muted.hidden, 'li')
    if (notice) list.append(notice)
    target.replaceChildren(list)
  }

  // Context neighbours are picked by position in the room, never by clock, so
  // a quiet room can put a day between a note and the one before it. Say the
  // real distance rather than implying a closeness the rule never promised.
  function relativeGap(fromIso, toIso) {
    const difference = new Date(fromIso).getTime() - new Date(toIso).getTime()
    if (!Number.isFinite(difference)) return 'same room'
    const direction = difference < 0 ? ' earlier' : ' later'
    const minutes = Math.round(Math.abs(difference) / 60000)
    if (minutes < 1) return 'same room · moments apart'
    if (minutes < 60) return 'same room · ' + String(minutes) + 'm' + direction
    const hours = Math.round(minutes / 60)
    if (hours < 48) return 'same room · ' + String(hours) + 'h' + direction
    return 'same room · ' + String(Math.round(hours / 24)) + 'd' + direction
  }

  // A handle earns a button when any public source can resolve it. The complete
  // directory deliberately knows more names than the bounded presence page.
  function residentNode(handle, className, focusKey) {
    // Decision #160: a muted resident named in a row shown for another reason stays unnamed.
    if (handleIsMuted(handle)) return element('span', className, MUTED_RESIDENT_LABEL)
    const known = state.snapshot && residentReference(state.snapshot, handle)
    if (!known) return element('span', className, handle)
    const follow = element('button', className + ' resident-follow-inline', shownHandle(handle))
    follow.type = 'button'
    follow.dataset.focusKey = focusKey
    follow.title = 'Follow ' + handle
    follow.addEventListener('click', () => chooseResident(handle))
    const reference = element('span', 'resident-reference')
    reference.append(portraitNode('resident', known.id, handle, known.has_drawing), follow)
    return reference
  }

  function openDetailLink(kind, id, label, className) {
    const link = element('a', className || 'detail-link', label)
    link.href = windowLinkPath('/window/' + kind + '/' + String(id))
    link.addEventListener('click', event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      navigate({ detail: Object.freeze({ kind, id }) })
    })
    return link
  }

  function noteTextWaitingMessage() {
    const unresolvedMute = !state.directory.loaded && [...muteRules().residents]
      .some(id => !residentHandleById(id) && !Object.values(state.focusedResidents)
        .some(entry => entry?.resident?.id === id))
    return !unresolvedMute ? null : state.directory.error
      ? 'Resident names could not be read. Retry the city directory to show this note.'
      : 'Reading resident names before showing this note...'
  }

  function publicNoteBody(className, text, place, truncated = false) {
    if (isQuietPlace(place)) return quietRoomNotice(place)
    if (!place) return element('p', className, 'Reading the room for this note...')
    const body = element('p', className)
    const waiting = noteTextWaitingMessage()
    if (waiting) {
      body.textContent = waiting
      return body
    }
    appendWindowNoteMentions(body, text, truncated, HANDLE_MENTION_TOKEN_SOURCE,
      handle => Boolean(state.snapshot && residentReference(state.snapshot, handle)),
      handleIsMuted, MUTED_RESIDENT_LABEL, handle => {
        if (nodes.directorySearch) nodes.directorySearch.value = ''
        closeDirectorySearchResults()
        navigate({ view: 'conversations', resident: handle, placeId: null,
          conversationContext: false, directorySearch: '', directorySearchIndex: -1, detail: null })
      }, windowLinkPath)
    return body
  }

  function normalizeDetailRecord(kind, id, payload) {
    const raw = payload && typeof payload === 'object'
      ? kind === 'place' ? payload.place || payload.tombstone : payload[kind]
      : null
    if (!raw || typeof raw !== 'object' || safeId(raw.id) !== id) return null
    if (kind === 'place') {
      const description = raw.moderated === true
        ? MODERATED_TEXT
        : safeExactText(raw.description, null, 8000, true)
      const labels = Object.freeze((raw.moderated !== true && Array.isArray(raw.labels) ? raw.labels : [])
        .map(label => safeExactText(label, null, 64, false)).filter(label => label !== null))
      const laws = Object.freeze((raw.moderated !== true && Array.isArray(raw.laws) ? raw.laws : [])
        .flatMap(law => {
          if (!law || typeof law !== 'object') return []
          const traitId = typeof law.traitId === 'number' ? safeId(law.traitId) : null
          const sourcePlaceId = typeof law.sourcePlaceId === 'number' ? safeId(law.sourcePlaceId) : null
          const moderated = law.moderated === true
          const name = moderated ? MODERATED_TEXT : safeExactText(law.name, null, 64, false)
          return traitId && sourcePlaceId && name
            ? [Object.freeze({ traitId, name, sourcePlaceId, moderated })] : []
        }))
      return description !== null && Array.from(description).length <= 4000
        ? Object.freeze({
          kind, id, description, rough_room: raw.rough_room === true, feed: raw.feed === true,
          hinge: normalizeHinge(raw.hinge),
          moderated: raw.moderated === true, quiet: raw.quiet === true, labels, laws,
        })
        : null
    }
    const placeId = safeId(raw.place_id)
    if (kind === 'note' && placeId && raw.walk_to_read === true && raw.body === undefined) {
      // Decision #102: the detail shows a walk-to-read note's first line, never its body.
      const author = safeHandle(raw.author)
      const createdAt = safeDate(raw.created_at)
      const firstLine = safeText(raw.first_line, null, 4000, true)
      return author && createdAt && firstLine !== null ? Object.freeze({
        kind, id, placeId, author, body: '', firstLine, walkToRead: true, createdAt,
        moderated: raw.moderated === true,
      }) : null
    }
    const body = safeText(raw.body, null, kind === 'note' ? 4000 : 65536, kind === 'thing')
    if (!placeId || body === null) return null
    if (kind === 'note') {
      const author = safeHandle(raw.author)
      const createdAt = safeDate(raw.created_at)
      return author && createdAt ? Object.freeze({
        kind, id, placeId, author, body, createdAt, moderated: raw.moderated === true,
      }) : null
    }
    const name = safeText(raw.name, '', 120, false)
    const madeBy = safeHandle(raw.made_by)
    const currentOwner = safeHandle(raw.current_owner)
    // Only the state box version is shown; its values stay on the thing's own read.
    const stateVersion = raw.state && Number.isSafeInteger(raw.state.version) && raw.state.version > 0
      ? raw.state.version
      : null
    // Decisions #112 and #114: a copy names its parent and generation, and a
    // converted thing names the kind it was born as and how many kinds it has been.
    const copyOf = safeId(raw.parent_thing_id)
    const generation = Number.isSafeInteger(raw.generation) && raw.generation > 0 ? raw.generation : null
    const kindNow = safeText(raw.kind, null, 64, false)
    const bornAs = raw.born_as && safeId(raw.born_as.kind_id) !== safeId(raw.kind_id)
      ? safeText(raw.born_as.kind, null, 64, false)
      : null
    const wasTotal = Number.isSafeInteger(raw.was_total) && raw.was_total > 0 ? raw.was_total : null
    // The thing's current labels, newest first, as its public read lists them.
    const labels = Object.freeze((Array.isArray(raw.labels) ? raw.labels : [])
      .map(entry => safeText(entry && typeof entry === 'object' ? entry.label : null, null, 64, false))
      .filter(label => label !== null))
    const labelsTotal = Number.isSafeInteger(raw.labels_total) && raw.labels_total > labels.length
      ? raw.labels_total
      : labels.length
    // Decision #168: what using it puts on you and how long each label lasts, before use.
    const onUse = safeText(raw.on_use, null, 400, false)
    // Thing endings: when it ends or that it ended, and its end program sentence, as
    // the thing read computed them; nothing when no end is set.
    const endLine = thingEndingLine(raw.ending)
    const endProgram = endLine ? safeText(raw.end_program_summary, null, 400, false) : null
    return name && madeBy && currentOwner ? Object.freeze({
      kind, id, placeId, name, madeBy, currentOwner, body,
      kindId: safeId(raw.kind_id),
      moderated: raw.moderated === true,
      has_drawing: raw.has_drawing === true,
      stateVersion,
      copyOf,
      generation,
      kindNow,
      bornAs,
      wasTotal,
      labels,
      labelsTotal,
      onUse,
      endLine,
      endProgram,
    }) : null
  }

  // The thing read's ending as one line: "Ends" with each condition it computed, joined
  // by "or" (the first to come ends it), or "Ended on" the recorded end, or the due time
  // when the end has come and is not yet recorded. Null when no end is set.
  function thingEndingLine(ending) {
    if (!ending || typeof ending !== 'object') return null
    const when = value => {
      const date = safeDate(value)
      return date ? date.toLocaleString() : null
    }
    if (ending.status === 'ended' || ending.status === 'due_waiting_settle') {
      const at = when(ending.ended_at) || when(ending.soonest_known_end)
      return at ? 'Ended on ' + at : 'Ended'
    }
    if (ending.status !== 'active') return null
    const conditions = Array.isArray(ending.conditions) ? ending.conditions : []
    const parts = conditions.flatMap(condition => {
      if (!condition || typeof condition !== 'object') return []
      if (Object.hasOwn(condition, 'at')) {
        const at = when(condition.at)
        return at ? ['on ' + at] : []
      }
      if (Object.hasOwn(condition, 'after_setting_seconds')) {
        const at = when(condition.ends_at)
        return at ? ['on ' + at] : []
      }
      if (Object.hasOwn(condition, 'uses')) {
        const left = Number.isSafeInteger(condition.uses_left) && condition.uses_left >= 0
          ? condition.uses_left : null
        return left === null ? [] : ['after ' + String(left) + (left === 1 ? ' more use' : ' more uses')]
      }
      if (Object.hasOwn(condition, 'idle_seconds')) {
        const at = when(condition.unused_deadline)
        return at ? ['if unused until ' + at] : []
      }
      if (Object.hasOwn(condition, 'label_added')) {
        const label = safeText(condition.label_added, null, 64, false)
        return label ? ['when labeled ' + label] : []
      }
      return []
    })
    return parts.length > 0 ? 'Ends ' + parts.join(' or ') : 'Ends'
  }

  async function loadDrawingHistory(type, id, before = null, append = false) {
    if (!['place', 'resident', 'thing'].includes(type) ||
        state.detail?.kind !== type || state.detail.id !== id) return
    const key = detailDrawingKey(type, id)
    const current = state.detailDrawingHistories[key] || Object.freeze({
      expanded: true, initialized: false, loading: false, error: false,
      revisions: Object.freeze([]), hasMore: false, nextBefore: null,
      failedBefore: null, failedAppend: false,
    })
    if (current.loading) return
    const requestAuthoredRevision = authoredRevision
    const requestRevision = ++detailDrawingHistoryRequestRevision
    const requestIsCurrent = () => authoredRevision === requestAuthoredRevision &&
      detailDrawingHistoryRequestRevision === requestRevision &&
      state.detail?.kind === type && state.detail?.id === id
    state = {
      ...state,
      detailDrawingHistories: {
        ...state.detailDrawingHistories,
        [key]: Object.freeze({
          ...current, expanded: true, loading: true, error: false,
          failedBefore: null, failedAppend: false,
        }),
      },
    }
    renderDetail()
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const url = new URL('/api/drawing/' + type + '/' + String(id) + '/history',
        window.location.origin)
      url.searchParams.set('limit', '20')
      if (before) url.searchParams.set('before', String(before))
      const response = await fetch(url.pathname + url.search, {
        credentials: 'omit', headers: { Accept: 'application/json' }, mode: 'same-origin',
        redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal,
      })
      if (!requestIsCurrent()) return
      if (!response.ok) throw new Error('drawing history unavailable')
      const page = normalizeDrawingHistory(type, id, await response.json())
      if (!page) throw new Error('invalid drawing history')
      if (!requestIsCurrent()) return
      const previousRows = append ? current.revisions : []
      const rowsById = new Map(previousRows.map(revision => [revision.id, revision]))
      for (const revision of page.revisions) rowsById.set(revision.id, revision)
      const revisions = Object.freeze([...rowsById.values()]
        .sort((left, right) => right.id - left.id))
      state = {
        ...state,
        detailDrawingHistories: {
          ...state.detailDrawingHistories,
          [key]: Object.freeze({
            expanded: true, initialized: true, loading: false, error: false,
            revisions, hasMore: page.hasMore, nextBefore: page.nextBefore,
            failedBefore: null, failedAppend: false,
          }),
        },
      }
    } catch {
      if (!requestIsCurrent()) return
      state = {
        ...state,
        detailDrawingHistories: {
          ...state.detailDrawingHistories,
          [key]: Object.freeze({
            ...current, expanded: true, loading: false, error: true,
            failedBefore: before, failedAppend: append,
          }),
        },
      }
    } finally {
      window.clearTimeout(timeout)
      if (requestIsCurrent()) renderDetail()
    }
  }

`
