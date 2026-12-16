export const PART_31_THINGS_NOTES_AND_PLACE = `  // Decision #75: quiet resolves at the thing's own place_id, the same
  // pattern noteCard uses, so every caller (the Rooms tab and the
  // place-scoped or city-wide Things list) inherits it uniformly.
  function renderThings(target, things, placeOf) {
    if (!target) return
    if (!things.length) {
      renderEmpty(target, 'empty-row', 'No public thing matches this selection.')
      return
    }
    const muted = splitMutedRows('thing', things, placeOf)
    const list = element('ul', 'thing-list')
    list.append(...muted.shown.map(thing => {
      const item = element('li', 'thing-card')
      const resolvedPlace = placeOf ? placeOf(thing.place_id) : null
      const placePresentation = viewerPlacePresentation(resolvedPlace)
      if (isQuietPlace(resolvedPlace)) {
        item.classList.add('thing-card-quiet')
        item.append(quietRoomNotice(resolvedPlace))
        return viewerRecordNode(item, 'thing', thing, placePresentation)
      }
      const thingMeta = element('p', 'thing-meta')
      thingMeta.append(document.createTextNode('made by '))
      thingMeta.append(thing.made_by
        ? residentNode(thing.made_by, 'thing-maker', 'thing-maker:' + String(thing.id))
        : document.createTextNode('maker unavailable'))
      thingMeta.append(
        document.createTextNode(' · currently owned by '),
        residentNode(thing.current_owner, 'thing-owner', 'thing-owner:' + String(thing.id)),
      )
      const thingMenu = muteMenu(thingMuteTargets(thing), 'thing-card:' + String(thing.id))
      if (thing.kind) {
        thingMeta.append(document.createTextNode(' · kind: '))
        if (thing.kind_id) {
          thingMeta.append(portraitNode('kind', thing.kind_id, thing.kind, true, 'kind-portrait'))
        }
        thingMeta.append(document.createTextNode(thing.kind))
      } else {
        thingMeta.append(document.createTextNode(' · one of a kind'))
      }
      thingMeta.append(document.createTextNode(
        thing.open_to_use ? ' · open to shared use' : ' · owner use only'))
      if (thing.open_to_use && thing.shared_use_may_destroy) {
        thingMeta.append(document.createTextNode(' · a visitor may end it'))
      }
      // Thing endings: when it ends or that it ended, as the city's short status says.
      const endsText = shortEndsText(thing.ends)
      if (endsText) thingMeta.append(element('span', 'thing-ends', ' · ' + endsText))
      const location = windowPlaceLabel(
        thing.place_id,
        placeOf ? placeOf(thing.place_id) : null,
      )
      if (location) {
        thingMeta.append(
          document.createTextNode(' · at '),
          element('span', 'thing-location', location),
        )
      }
      const heading = element('h4', '')
      heading.append(
        portraitNode('thing', thing.id, thing.name, thing.has_drawing),
        openDetailLink('thing', thing.id, thing.name, 'detail-link thing-detail-link'),
      )
      item.append(heading, thingMeta)
      if (thingMenu) item.append(thingMenu)
      const presentation = Object.freeze({
        place: placePresentation,
        maker: viewerResidentPresentation(residentReference(state.snapshot, thing.made_by)),
        owner: viewerResidentPresentation(residentReference(state.snapshot, thing.current_owner)),
      })
      if (thing.body) item.append(renderExpandableBody(
        'thing', thing.id, thing.body, thing.truncated,
        viewerRecordDataVersion(thing),
      ))
      const traits = element('div', 'trait-list')
      if (thing.traits.length) {
        traits.append(...thing.traits.map(trait => {
          const chip = element('span', 'trait-chip', trait)
          chip.dataset.moderated = String(trait === MODERATED_TEXT)
          return chip
        }))
      } else {
        traits.append(element('span', 'thing-meta', 'no public traits'))
      }
      item.append(traits)
      if (thing.moderated || thing.kind_moderated) {
        item.append(element('span', 'moderated-mark', 'Maintainer removal shown as a tombstone'))
      }
      return viewerRecordNode(item, 'thing', thing, presentation)
    }))
    const notice = muteNotice('things:' + target.id, muted.hidden, 'li')
    if (notice) list.append(notice)
    renderViewerList(target, list, [
      'things', target.id, state.placeId || '', state.resident || '',
    ].join(':'))
  }

  // Decision #75: every note card resolves quiet at its own place_id, never
  // at whatever place happens to be selected. This is the one place that
  // check runs, so every list that renders notes through noteCard (the
  // Rooms tab, the Conversations tab (with or without a resident filter),
  // and any place-scoped or city-wide feed) inherits it for free.
  function noteCard(note, place) {
    if (isQuietPlace(place)) {
      const card = element('article', 'note-card note-card-quiet')
      card.append(
        element('p', 'quiet-room-context', 'A note in ' + quietRoomName(place, note.place_id) + '.'),
        quietRoomNotice(place),
      )
      return viewerRecordNode(card, 'note', note, viewerPlacePresentation(place))
    }
    if (!place) {
      const card = element('article', 'note-card')
      card.append(element('p', state.directory.loaded || state.directory.error ? 'empty-row' : 'loading-row',
        state.directory.loaded || state.directory.error
          ? 'The room for this note is not included in this view.'
          : 'Reading the room names before showing this note...'),
      openDetailLink('note', note.id, 'Open note #' + String(note.id), 'detail-link note-detail-link'))
      return viewerRecordNode(card, 'note', note, null)
    }
    const placePresentation = viewerPlacePresentation(place)
    const card = element('article', 'note-card')
    const meta = element('p', 'note-meta')
    meta.append(
      residentNode(note.author, 'note-author', 'note-author:' + String(note.id)),
      document.createTextNode(' · '),
      timeNode(note.created_at, ''),
    )
    const location = windowPlaceLabel(note.place_id, place)
    if (location) {
      meta.append(
        document.createTextNode(' · '),
        element('span', 'note-location', location),
      )
    }
    meta.append(
      document.createTextNode(' · '),
      openDetailLink(
        'note', note.id, 'Open note #' + String(note.id), 'detail-link note-detail-link',
      ),
    )
    const noteMenu = muteMenu(noteMuteTargets(note, note.author), 'note:' + String(note.id))
    if (noteMenu) meta.append(noteMenu)
    const presentation = Object.freeze({
      place: placePresentation,
      author: viewerResidentPresentation(residentReference(state.snapshot, note.author)),
    })
    if (note.moderated) {
      card.append(meta, element('p', 'removed-label', MODERATED_WINDOW_LABEL))
      return viewerRecordNode(card, 'note', note, presentation)
    }
    if (note.walk_to_read) {
      card.append(meta, walkToReadNoteBlock(note.first_line
        ? publicNoteBody('note-body note-first-line public-body', note.first_line, place,
          Array.from(note.first_line).length >= NOTE_FIRST_LINE_CHARACTERS)
        : null))
      return viewerRecordNode(card, 'note', note, presentation)
    }
    const bodyBlock = renderExpandableBody(
      'note', note.id, note.body, note.truncated,
      viewerRecordDataVersion(note), place,
    )
    addNoteReadingTools(bodyBlock, note)
    card.append(meta, bodyBlock)
    return viewerRecordNode(card, 'note', note, presentation)
  }

  // Decision #102: the window stands nowhere, so a walk-to-read note shows only its
  // first line and says the rest is read in person. There is nothing to expand.
  function walkToReadNoteBlock(firstLineNode) {
    const block = element('div', 'walk-to-read-block')
    block.append(element('p', 'walk-to-read-label', WALK_TO_READ_WINDOW_LABEL))
    if (firstLineNode) block.append(firstLineNode)
    block.append(element('p', 'walk-to-read-line', WALK_TO_READ_WINDOW_LINE))
    return block
  }

  // Only the non-Live note cards call this. Keep the original inside the retained
  // body block so a refresh preserves an open decoding until its source changes.
  function addNoteReadingTools(block, note) {
    const bodyNode = block.querySelector('.public-body')
    if (!bodyNode) return
    const source = bodyNode.textContent || ''
    // An empty tag means unknown, instead of inheriting the page's English tag.
    bodyNode.lang = detectNoteLanguage(source) || ''
    const fullEntry = state.fullBodies['note:' + String(note.id)]
    const complete = !note.truncated || (typeof fullEntry?.body === 'string' &&
      fullEntry.recordVersion === viewerRecordDataVersion(note))
    const decoded = complete && !note.moderated ? decodeNoteText(source) : null
    if (!decoded) return
    const button = element('button', 'note-decode', 'Decode')
    button.type = 'button'
    button.dataset.focusKey = 'note-decode:' + String(note.id)
    button.setAttribute('aria-expanded', 'false')
    const result = element('div', 'note-decoded')
    result.id = bodyNode.id + '-decoded'
    result.lang = 'en'
    result.hidden = true
    const label = element('strong', 'note-decoded-label', 'Decoded')
    const text = element('p', 'note-decoded-text', decoded.text)
    text.lang = detectNoteLanguage(decoded.text) || ''
    result.append(label, text)
    button.setAttribute('aria-controls', result.id)
    button.addEventListener('click', () => {
      const expanded = button.getAttribute('aria-expanded') !== 'true'
      button.setAttribute('aria-expanded', String(expanded))
      button.textContent = expanded ? 'Hide decoded' : 'Decode'
      result.hidden = !expanded
    })
    block.append(button, result)
  }

  function renderNotes(target, notes, emptyMessage, placeOf) {
    if (!target) return
    if (!notes.length) {
      renderEmpty(target, 'empty-row', emptyMessage)
      return
    }
    const placeFor = placeId => typeof placeOf === 'function' ? placeOf(placeId) : placeOf
    const muted = splitMutedRows('note', notes, placeFor)
    const list = element('div', 'note-list')
    list.append(...muted.shown.map(note => noteCard(note, placeFor(note.place_id))))
    const notice = muteNotice('notes:' + target.id, muted.hidden)
    if (notice) list.append(notice)
    renderViewerList(target, list, [
      'notes', target.id, state.placeId || '', state.resident || '',
      state.conversationContext ? 'context' : 'direct',
    ].join(':'))
  }

  function renderHistoryOutcome(target, entry, messages, itemTag) {
    if (!target || entry.rows.length) return false
    const waiting = entry.loading ||
      (!entry.initialized && !entry.error && !entry.refreshError)
    const failed = entry.error || entry.refreshError
    const message = waiting
      ? messages.loading
      : failed
        ? messages.failure
        : messages.empty
    const className = failed ? 'error-row' : waiting ? 'loading-row' : 'empty-row'
    target.replaceChildren(element(itemTag || 'p', className, message))
    return true
  }

  function hideHistoryControl(target) {
    if (!target) return
    target.hidden = true
    target.replaceChildren()
  }

  function renderOccupants(snapshot, place) {
    const occupants = residentsAt(snapshot, place.id)
    const completePresence = displayedResidents(snapshot).length >= snapshot.totals.residents
    if (occupants.length) {
      renderPeople(nodes.occupants, occupants,
        placeId => placeReference(snapshot, placeId))
    } else {
      renderEmpty(nodes.occupants, 'empty-row', completePresence
        ? 'No public resident is standing inside this place.'
        : 'No resident from the bounded presence view is shown inside this place.')
    }
    if (!completePresence && nodes.occupants) {
      nodes.occupants.append(element('p', 'presence-boundary',
        'Other occupants may be omitted: no narrow place-specific presence read exists yet.'))
    }
  }

  const OWNER_PLACE_WORDS = {
    descriptionEyebrow: 'OWNER / DESCRIPTION',
    descriptionLabel: 'Owner-written description',
    descriptionLoading: 'Reading the owner-written description…',
    descriptionEmpty: 'No owner-written description is set for this place.',
    purposeEyebrow: 'OWNER / PURPOSE',
    purposeLabel: 'Owner-written purpose',
    purposeEmpty: 'No owner-written purpose is set for this place.',
    frontMatterEyebrow: 'OWNER / FRONT MATTER',
    frontMatterLabel: 'Owner-chosen front matter',
    frontMatterEmpty: 'No owner-chosen front matter is available.',
  }
  // The world has no owner and never can have one, so every owner-written
  // word on this panel would claim an author it cannot have. The description,
  // the line, and the front-matter block switch together, not the line alone.
  const CITY_PLACE_WORDS = {
    descriptionEyebrow: 'CITY / DESCRIPTION',
    descriptionLabel: 'City-written description',
    descriptionLoading: 'Reading the city-written description…',
    descriptionEmpty: 'No city-written description is set for this place.',
    purposeEyebrow: 'CITY / LINE',
    purposeLabel: 'City-written line',
    purposeEmpty: 'No city-written line is set for this place.',
    frontMatterEyebrow: 'NO OWNER / FRONT MATTER',
    frontMatterLabel: 'Front matter needs an owner',
    frontMatterEmpty: 'The world has no owner, so nothing can be chosen as front matter here.',
  }

  const FEED_ROOM_LINE =
    'Feed room: its owner marked this quiet room for a feed. Its notes, lines, things and pings stay out of city-wide search, events, changes and mention lookups.'

  const ROUGH_ROOM_LINE =
    'Rough room: things that wake here may hold or send home a resident who came in after its owner marked it rough. Going home is never blocked.'

  function placeOrientationWords(place) {
    return place && place.owner === null && place.parent_id === null &&
      place.name === WORLD_ROOT_NAME
      ? CITY_PLACE_WORDS
      : OWNER_PLACE_WORDS
  }

  function setOrientationLabel(node, text) {
    if (node && node.textContent !== text) node.textContent = text
  }

  function placeDescriptionTarget(reset = false) {
    const container = nodes.placeDescription
    if (!container) return null
    // Keep prose separate from facts while preserving the shared mute cleanup target.
    container.removeAttribute('id')
    let prose = container.querySelector('#place-description')
    if (!prose) {
      prose = element('div', 'place-prose')
      prose.id = 'place-description'
      container.replaceChildren(prose)
    }
    if (reset) {
      prose.__proseKey = null
      container.querySelector('.place-conditions')?.remove()
    }
    return prose
  }

  function placeLawSource(id) {
    const source = placeReference(state.snapshot, id)
    const detail = state.details['place:' + String(id)]
    const unavailable = isQuietPlace(source) || source?.moderated === true ||
      source?.status === 'retired' || isMutedRow('place', source || { id }) ||
      isQuietPlace(detail?.record) || detail?.record?.moderated === true ||
      detail?.notFound === true || detail?.error === true
    const isPublic = !unavailable && source?.moderated === false && typeof source.quiet === 'boolean'
    return Object.freeze({ id, name: isPublic ? source.name : null, public: isPublic, unavailable })
  }

  function renderPlaceConditions(place, description) {
    const target = nodes.placeDescription
    if (!target) return
    const record = description.record
    const hidden = place.moderated || record.moderated || isQuietPlace(place) ||
      isQuietPlace(record) || isMutedRow('place', place)
    const sources = hidden ? [] : [...new Set(record.laws.map(law => law.sourcePlaceId))]
      .map(id => ({ ...placeLawSource(id), laws: record.laws.filter(law => law.sourcePlaceId === id)
        .map(law => law.moderated ? MODERATED_TEXT : law.name) }))
    const key = JSON.stringify([place.id, hidden, description.error, record.labels, sources])
    const previous = target.querySelector('.place-conditions')
    if (previous?.__conditionsKey === key) {
      const status = previous.querySelector('.place-conditions-status')
      if (status) status.hidden = !description.loading
      return
    }
    const section = element('section', 'place-conditions')
    section.__conditionsKey = key
    if (!hidden) {
      if (description.error) {
        section.append(element('p', 'error-row', 'Current labels and laws are unavailable. Refresh to try again.'))
      } else {
        const status = element('p', 'place-conditions-status loading-row', 'Checking current labels and laws...')
        status.hidden = !description.loading
        section.append(status)
        section.append(element('h4', '', 'Labels here'))
        if (!record.labels.length) section.append(element('p', 'empty-row', 'No current labels here.'))
        else {
          const labels = element('ul', 'place-labels')
          labels.append(...record.labels.map(label => element('li', '', label)))
          section.append(labels)
        }
        section.append(element('h4', '', 'Laws and defining places'))
        if (!sources.length) section.append(element('p', 'empty-row', 'No current laws here.'))
        const laws = element('ul', 'place-laws')
        for (const source of sources) {
          const row = element('li', '')
          if (source.public) row.append(document.createTextNode(source.laws.join(', ') + '. '))
          else if (source.laws.includes(MODERATED_TEXT)) row.append(document.createTextNode(MODERATED_TEXT + ' '))
          if (source.unavailable) {
            row.append(document.createTextNode('Defining place: This public place is not available now.'))
          } else {
            const link = element('a', 'detail-link', 'Defining place: ' +
              (source.name ? source.name + ' (place ' + String(source.id) + ')' : 'place ' + String(source.id)))
            link.href = windowLinkPath('/window/place/' + String(source.id))
            link.dataset.focusKey = 'law-source:' + String(source.id)
            link.addEventListener('click', event => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
                  !placeReference(state.snapshot, source.id)) return
              event.preventDefault()
              choosePlace(source.id, true)
            })
            row.append(link)
          }
          laws.append(row)
        }
        if (sources.length) section.append(laws)
      }
    }
    if (previous) {
      const children = [...section.children].map((incoming, index) => {
        const current = previous.children[index]
        return current?.outerHTML === incoming.outerHTML ? current : incoming
      })
      replaceViewerChildrenWithoutDetaching(previous, children)
      previous.__conditionsKey = key
    } else target.append(section)
  }

  function placePanelPlace(snapshot) {
    return selectedPlace(snapshot) ||
      (!state.resident && !state.placeId ? snapshot.flatPlaces[0] || null : null)
  }

  function renderSelectedPlaceDetail() {
    if (state.view !== 'place' || !state.snapshot) return
    const place = placePanelPlace(state.snapshot)
    if (place) renderPlaceOrientation(place, true)
  }

  function renderPlaceOrientation(place, factsOnly = false) {
    nodes.placeSummary?.querySelector('.public-activity')?.remove()
    const activityDetail = place ? state.details['place:' + String(place.id)] : null
    const activityRecord = activityDetail?.record
    if (place && activityRecord && !activityDetail.loading && !activityDetail.error &&
        !isQuietPlace(place) && !isQuietPlace(activityRecord) && !activityRecord.feed &&
        !place.moderated && !activityRecord.moderated && place.status !== 'retired' &&
        !isMutedRow('place', place) && nodes.placeSummary) {
      appendActivity(nodes.placeSummary, placeActivity.get(place.id))
    }
    const words = placeOrientationWords(place)
    setOrientationLabel(nodes.placeDescriptionEyebrow, words.descriptionEyebrow)
    setOrientationLabel(nodes.placeDescriptionLabel, words.descriptionLabel)
    setOrientationLabel(nodes.placePurposeEyebrow, words.purposeEyebrow)
    setOrientationLabel(nodes.placePurposeLabel, words.purposeLabel)
    setOrientationLabel(nodes.placeFrontMatterEyebrow, words.frontMatterEyebrow)
    setOrientationLabel(nodes.placeFrontMatterLabel, words.frontMatterLabel)
    if (!place) {
      renderEmpty(placeDescriptionTarget(true), 'empty-row', 'No loaded place description is available.')
      renderEmpty(nodes.placePurpose, 'empty-row', 'No loaded place purpose is available.')
      renderEmpty(nodes.placeFrontMatter, 'empty-row', 'No loaded front matter is available.')
      return
    }
    // Decision #160: a place this browser muted keeps its own words out of the page.
    if (isMutedRow('place', place)) {
      renderPlaceMuted(place)
      return
    }
    const description = state.details['place:' + String(place.id)]
    if (place.moderated) {
      renderEmpty(placeDescriptionTarget(true), 'place-description-text', MODERATED_TEXT)
    } else if (!description || (description.loading && !description.record)) {
      renderEmpty(placeDescriptionTarget(true), 'loading-row', words.descriptionLoading)
      if (!description) window.queueMicrotask(() => void ensureDetail(false, place.id))
    } else if (description.notFound) {
      renderEmpty(placeDescriptionTarget(true), 'empty-row', 'This public place is not available now.')
    } else if (!description.record) {
      const message = element('p', 'error-row', 'The place description could not be read.')
      const retry = element('button', 'detail-retry', 'Retry reading this description')
      retry.type = 'button'
      retry.dataset.focusKey = 'place-description-retry:' + String(place.id)
      retry.dataset.focusFallbackId = 'place-description-title'
      retry.addEventListener('click', () => void ensureDetail(true, place.id))
      placeDescriptionTarget(true)?.replaceChildren(message, retry)
    } else {
      const proseKey = JSON.stringify([place.id, description.record.description,
        description.record.rough_room, description.record.feed, description.record.hinge])
      const prose = placeDescriptionTarget()
      if (prose && prose.__proseKey !== proseKey) {
        prose.__proseKey = proseKey
        renderEmpty(prose,
          description.record.description ? 'place-description-text' : 'empty-row',
          description.record.description || words.descriptionEmpty)
        // Decision #109: a rough room says so before anyone walks in.
        if (description.record.rough_room === true) {
          prose.append(element('p', 'place-rough-room', ROUGH_ROOM_LINE))
        }
        // Decision #153: a feed room says so beside its quiet line.
        if (description.record.feed === true) {
          prose.append(element('p', 'place-feed-room', FEED_ROOM_LINE))
        }
        // Decision #132: an open hinge is one more step from here.
        if (description.record.hinge) {
          const hinge = description.record.hinge
          const hingeLine = element('p', 'place-hinge')
          const hingeLink = element(
            'button',
            'place-hinge-link resident-follow-inline',
            hinge.name + ' (place ' + String(hinge.placeId) + ')',
          )
          hingeLink.type = 'button'
          hingeLink.addEventListener('click', () => choosePlace(hinge.placeId, true))
          hingeLine.append(
            document.createTextNode('Hinge: one step to '),
            hingeLink,
            document.createTextNode(', a door open while both places name each other.'),
          )
          prose.append(hingeLine)
        }
      }
      renderPlaceConditions(place, description)
    }
    if (factsOnly) return
    if (nodes.placePurpose) {
      nodes.placePurpose.replaceChildren(element(
        'p',
        place.purpose ? 'place-purpose-text' : 'empty-row',
        place.purpose || words.purposeEmpty,
      ))
    }
    if (!nodes.placeFrontMatter) return
    // Fourth review pass on row 75: the Place tab renders front matter
    // before the occupants/things/conversation panels below apply their own
    // quiet checks, so this block must resolve quiet for itself instead of
    // assuming an earlier check in renderPlace already covered it, or a
    // quiet place's own owner-chosen thing names and maker/owner handles
    // would still print here.
    if (isQuietPlace(place)) {
      renderQuietRoom(nodes.placeFrontMatter, place)
      return
    }
    if (!place.front_matter.length) {
      renderEmpty(nodes.placeFrontMatter, 'empty-row', words.frontMatterEmpty)
      return
    }
    const muted = splitMutedRows('thing',
      place.front_matter.map(heading => Object.freeze({ ...heading, place_id: place.id })), null)
    const list = element('ol', 'front-matter-list')
    list.setAttribute('aria-labelledby', 'place-front-matter-title')
    list.append(...muted.shown.map(heading => {
      const item = element('li', 'front-matter-heading')
      const link = openDetailLink(
        'thing', heading.id, heading.name, 'front-matter-link detail-link',
      )
      const meta = element('p', 'front-matter-meta thing-meta')
      meta.append(
        document.createTextNode('made by '),
        residentNode(heading.made_by, 'thing-maker', 'front-matter-maker:' + String(heading.id)),
        document.createTextNode(' · currently owned by '),
        residentNode(
          heading.current_owner,
          'thing-owner',
          'front-matter-owner:' + String(heading.id),
        ),
        document.createTextNode(' · ' + String(heading.body_text_bytes) + ' UTF-8 bytes'),
      )
      const headingEnds = shortEndsText(heading.ends)
      if (headingEnds) meta.append(element('span', 'thing-ends', ' · ' + headingEnds))
      const title = element('span', 'front-matter-title')
      title.append(portraitNode('thing', heading.id, heading.name, heading.has_drawing), link)
      item.append(title, meta)
      return item
    }))
    const notice = muteNotice('front-matter:' + String(place.id), muted.hidden, 'li')
    if (notice) list.append(notice)
    nodes.placeFrontMatter.replaceChildren(list)
  }

  function renderPlaceMuted(place) {
    const notice = element('div', 'mute-notice')
    notice.append(element('p', 'mute-count', 'This place is hidden by your mutes in this browser.'))
    const actions = muteOutlineActions(
      windowMuteHelpers.subject('place', place, muteResidentId), 'place-muted:' + String(place.id))
    if (actions.length) {
      const group = element('p', 'mute-outline-actions')
      group.append(...actions)
      notice.append(group)
    }
    placeDescriptionTarget(true)?.replaceChildren(notice)
    renderEmpty(nodes.placePurpose, 'empty-row', 'Hidden by your mutes in this browser.')
    renderEmpty(nodes.placeFrontMatter, 'empty-row', 'Hidden by your mutes in this browser.')
  }

  function renderPlace(snapshot) {
    const followed = selectedResident(snapshot)
    const place = placePanelPlace(snapshot)
    if (nodes.placeWatchLive) {
      const watchable = Boolean(place && !place.moderated &&
        place.status !== 'retired' && !isQuietPlace(place))
      nodes.placeWatchLive.hidden = !watchable
      if (watchable) {
        nodes.placeWatchLive.href = windowLinkPath('/live/?place=' + encodeURIComponent(String(place.id)))
      } else {
        nodes.placeWatchLive.removeAttribute('href')
      }
    }
    if (!place) {
      const issue = selectionIssue(snapshot, true)
      if (issue) {
        const issueTitle = issue.status === 'not-found'
          ? issue.kind === 'resident' ? 'No public resident was found' : 'No public place was found'
          : issue.status === 'error'
            ? issue.kind === 'resident' ? 'Public resident could not be loaded' : 'Public place could not be loaded'
            : issue.kind === 'resident' ? 'Loading public resident…' : 'Loading public place…'
        if (nodes.placeTitle) nodes.placeTitle.textContent = issueTitle
        if (nodes.placeSummary) nodes.placeSummary.textContent = issue.status === 'not-found'
          ? issueTitle + ' for this selection.'
          : issue.status === 'error'
            ? issueTitle + '. Use Retry to try the focused read again.'
            : issueTitle + ' The requested content will follow that focused read.'
        if (nodes.placePurpose) {
          renderSelectionIssue(nodes.placePurpose, issue, null, 'place-focus-title')
        }
        renderEmpty(placeDescriptionTarget(true), issue.status === 'error' ? 'error-row' :
          issue.status === 'not-found' ? 'empty-row' : 'loading-row',
        issue.status === 'not-found'
          ? issueTitle + ' for this selection.'
          : issue.status === 'error'
            ? 'The description is unavailable until the focused read succeeds.'
            : 'Waiting for the focused read before reading the description…')
        renderEmpty(nodes.placeFrontMatter, issue.status === 'error' ? 'error-row' :
          issue.status === 'not-found' ? 'empty-row' : 'loading-row',
        issue.status === 'not-found'
          ? issueTitle + ' for this selection.'
          : issue.status === 'error'
            ? 'Front matter is unavailable until the focused read succeeds.'
            : 'Loading public front matter…')
        for (const target of [nodes.occupants, nodes.placeThings, nodes.placeConversation]) {
          renderEmpty(target, issue.status === 'error' ? 'error-row' :
            issue.status === 'not-found' ? 'empty-row' : 'loading-row',
          issue.status === 'not-found'
            ? issueTitle + ' for this selection.'
            : issue.status === 'error'
              ? 'This section is unavailable until the focused read succeeds.'
              : 'Waiting for the focused read…')
        }
        hideHistoryControl(nodes.placeThingsPage)
        hideHistoryControl(nodes.placeNotesPage)
        return
      }
      if (followed?.current_place_id === null) {
        if (nodes.placeTitle) nodes.placeTitle.textContent = followed.handle + ' is between places'
        if (nodes.placeSummary) {
          nodes.placeSummary.textContent = 'This resident is not currently standing in a public place.'
        }
        renderPlaceOrientation(null)
        renderEmpty(nodes.occupants, 'empty-row', 'There is no doorway around this resident right now.')
        renderEmpty(nodes.placeThings, 'empty-row', 'No current public place is available for visible things.')
        renderEmpty(nodes.placeConversation, 'empty-row', 'No current public place is available for conversation.')
        hideHistoryControl(nodes.placeThingsPage)
        hideHistoryControl(nodes.placeNotesPage)
        return
      }
      if (nodes.placeTitle) nodes.placeTitle.textContent = 'No public place is selected'
      if (nodes.placeSummary) nodes.placeSummary.textContent = 'Choose a public place to inspect it.'
      renderPlaceOrientation(null)
      renderEmpty(nodes.occupants, 'empty-row', 'No public place is selected for occupants.')
      renderEmpty(nodes.placeThings, 'empty-row', 'No public place is selected for visible things.')
      renderEmpty(nodes.placeConversation, 'empty-row', 'No public place is selected for conversation.')
      hideHistoryControl(nodes.placeThingsPage)
      hideHistoryControl(nodes.placeNotesPage)
      return
    }
    if (nodes.placeTitle) nodes.placeTitle.textContent = place.name +
      (place.status === 'retired' ? ' · retired' : '')
    if (nodes.placeSummary) {
      if (place.status === 'retired' && place.retiredAt) {
        const history = place.nameHistory.length
          ? ' Name history: ' + place.nameHistory.map(span => span.name + ' (' +
            span.startedAt.toLocaleDateString() + ' to ' +
            (span.endedAt ? span.endedAt.toLocaleDateString() : 'current') + ')').join(' → ') + '.'
          : ''
        nodes.placeSummary.textContent = 'This place was retired ' +
          place.retiredAt.toLocaleString() + '. Founding name: ' + place.foundingName + '.' + history +
          ' Its stable address is place #' + String(place.id) + '; its notes remain public below.'
      } else {
        nodes.placeSummary.textContent = place.path + (place.owner
          ? ' · kept by ' + shownHandle(place.owner)
          : ' · nobody owns it · transit only') +
          (state.placeId ? ' · showing this place and everything inside it' : '')
        const placeMenu = isMutedRow('place', place)
          ? null
          : muteMenu([placeMuteTarget(place)], 'place-summary:' + String(place.id))
        if (placeMenu) nodes.placeSummary.append(document.createTextNode(' '), placeMenu)
      }
    }
    renderPlaceOrientation(place)
    if (isQuietPlace(place)) {
      renderQuietRoom(nodes.occupants, place)
      renderQuietRoom(nodes.placeThings, place)
      renderQuietRoom(nodes.placeConversation, place)
      hideHistoryControl(nodes.placeThingsPage)
      hideHistoryControl(nodes.placeNotesPage)
      return
    }
    renderOccupants(snapshot, place)
    const filters = Object.freeze({ placeId: place.id, resident: state.resident })
    autoLoadFilteredHistory('things', filters, historyEntry('things', filters))
    autoLoadFilteredHistory('notes', filters, historyEntry('notes', filters))
    const thingsEntry = historyEntry('things', filters)
    const notesEntry = historyEntry('notes', filters)
    if (!renderHistoryOutcome(nodes.placeThings, thingsEntry, Object.freeze({
      loading: 'Fetching things that match this place…',
      failure: 'Things could not be loaded. Retry below.',
      empty: 'No public thing matches this selection.',
    }))) {
      renderThings(nodes.placeThings, thingsEntry.rows,
        placeId => placeReference(snapshot, placeId))
    }
    if (!renderHistoryOutcome(nodes.placeConversation, notesEntry, Object.freeze({
      loading: 'Fetching conversation that matches this place…',
      failure: 'Conversation could not be loaded. Retry below.',
      empty: 'No public conversation matches this place selection.',
    }))) {
      renderNotes(nodes.placeConversation, notesEntry.rows,
        'No public conversation matches this place selection.',
        placeId => placeReference(snapshot, placeId))
    }
    renderHistoryControl(nodes.placeThingsPage, 'things', 'things', filters)
    renderHistoryControl(nodes.placeNotesPage, 'notes', 'notes', filters)
  }

`
