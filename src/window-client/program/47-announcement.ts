// The one-time owner announcement (data in src/window-client/announcement.ts,
// holder in src/window-page.ts). The server marks the holder with the running
// announcement's id; this part shows that list entry once per browser. Closing stores the
// id; without browser storage it shows once per page load.
export const PART_47_ANNOUNCEMENT = `  const announcementBox = document.getElementById('announcement')
  const announcementDialog = announcementBox ? announcementBox.querySelector('[role="dialog"]') : null
  const announcementTitle = document.getElementById('announcement-title')
  const announcementBody = document.getElementById('announcement-body')
  const announcementOk = document.getElementById('announcement-ok')
  let announcementReturnFocus = null
  const servedAnnouncement = announcementBox
    ? WINDOW_ANNOUNCEMENTS.find(announcement => announcement.id === announcementBox.dataset.announcement) ?? null
    : null

  // The server marks the holder when the window was opened from the Android app.
  const announcementFromApp = announcementBox ? announcementBox.dataset.fromApp === 'true' : false

  function announcementInline(parts) {
    return parts.filter(part => !(announcementFromApp && typeof part !== 'string' && part.hideInApp)).map(part => {
      if (typeof part === 'string') return part
      const link = document.createElement('a')
      link.href = part.href
      link.rel = 'external noopener'
      link.target = '_blank'
      link.textContent = part.text
      return link
    })
  }

  function renderAnnouncement(announcement) {
    announcementTitle.textContent = announcement.title
    announcementOk.textContent = announcement.button
    announcementBody.replaceChildren(...announcement.body.flatMap(block => {
      if (block.kind === 'ul') {
        const list = document.createElement('ul')
        list.replaceChildren(...block.items.map(item => {
          const entry = document.createElement('li')
          entry.replaceChildren(...announcementInline(item))
          return entry
        }))
        return [list]
      }
      const inline = announcementInline(block.parts)
      if (inline.length === 0) return []
      const paragraph = document.createElement('p')
      paragraph.replaceChildren(...inline)
      return [paragraph]
    }))
  }

  function closeAnnouncement() {
    if (!announcementBox || announcementBox.hidden) return
    announcementBox.hidden = true
    rememberClosedAnnouncement(servedAnnouncement.id)
    const returnTo = announcementReturnFocus && document.contains(announcementReturnFocus)
      ? announcementReturnFocus
      : tabs.find(tab => tab.getAttribute('aria-selected') === 'true')
    returnTo?.focus()
  }

  function openAnnouncement() {
    if (document.getElementById('move-in-dialog')?.open) return
    if (!announcementBox || !announcementDialog || !announcementTitle || !announcementBody || !announcementOk) return
    if (!shouldShowAnnouncement(announcementBox.dataset.announcement, servedAnnouncement, readSeenAnnouncements())) return
    renderAnnouncement(servedAnnouncement)
    const active = document.activeElement
    announcementReturnFocus = active instanceof HTMLElement && active !== document.body ? active : null
    announcementBox.hidden = false
    announcementDialog.focus()
  }

  announcementOk?.addEventListener('click', closeAnnouncement)
  announcementBox?.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault()
      closeAnnouncement()
      return
    }
    if (event.key !== 'Tab') return
    const stops = [announcementBody, ...announcementBody.querySelectorAll('a[href]'), announcementOk]
    const at = stops.indexOf(document.activeElement)
    event.preventDefault()
    const next = event.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : (at + 1) % stops.length
    stops[next].focus()
  })
  openAnnouncement()

`
