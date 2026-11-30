// The teleprompter's own page. A classic script (the page's CSP only allows 'self'), so it has no
// imports. It talks to the main process only through window.stagePrompter.
{
  type PrompterState = import('../shared/contract').PrompterState
  type PrompterSource = import('../shared/contract').PrompterSource

  const NOTES_SAVE_MS = 300
  // How much of a long note one step scrolls, so the line being read stays in view.
  const SCROLL_PART = 0.8
  const NOTE_BREAK = /^[ \t]*---[ \t]*$/m

  const api = window.stagePrompter
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

  const bar = $<HTMLDivElement>('bar')
  const resize = $<HTMLDivElement>('resize')
  const moveHandle = $<HTMLDivElement>('move')
  const sourceButtons = [...document.querySelectorAll<HTMLButtonElement>('#source button')]
  const urlForm = $<HTMLFormElement>('url-form')
  const urlInput = $<HTMLInputElement>('url')
  const opacity = $<HTMLInputElement>('opacity')
  const sizeField = $<HTMLLabelElement>('size-field')
  const size = $<HTMLInputElement>('size')
  const done = $<HTMLButtonElement>('done')
  const edit = $<HTMLButtonElement>('edit')
  const editor = $<HTMLTextAreaElement>('editor')
  const view = $<HTMLElement>('view')
  const note = $<HTMLDivElement>('note')
  const empty = $<HTMLParagraphElement>('empty')
  const counter = $<HTMLSpanElement>('counter')
  const shared = $<HTMLSpanElement>('shared')

  let state: PrompterState | null = null
  let notes: string[] = []
  let index = 0
  let saveTimer: ReturnType<typeof setTimeout> | undefined

  /** The notes, split at lines of only `---`, without the empty ones. */
  const split = (text: string) =>
    text
      .split(NOTE_BREAK)
      .map((n) => n.replace(/^\s*\n|\s+$/g, ''))
      .filter((n) => n.trim() !== '')

  const setAlpha = (value: number) => document.documentElement.style.setProperty('--alpha', String(value))
  const setSize = (value: number) => document.documentElement.style.setProperty('--text-size', `${value}px`)

  // A slider's track is filled up to its thumb.
  function fill(input: HTMLInputElement): void {
    const min = Number(input.min)
    const part = (Number(input.value) - min) / (Number(input.max) - min)
    input.style.setProperty('--fill', `${Math.round(part * 1000) / 10}%`)
  }

  function saveNotes(): void {
    clearTimeout(saveTimer)
    saveTimer = undefined
    if (!api || !state) return
    state.notes = editor.value
    api.setNotes(editor.value)
  }

  function showNote(): void {
    const total = notes.length
    index = Math.min(Math.max(index, 0), Math.max(total - 1, 0))
    note.textContent = notes[index] ?? ''
    note.scrollTop = 0
    counter.textContent = total > 1 ? `${index + 1} / ${total}` : ''
  }

  function emptyText(s: PrompterState): string {
    if (s.error) return s.error
    if (s.source === 'notes') return 'Point here and click Edit to write your notes.'
    if (s.editing) return 'Enter the address of your slides below, such as their presenter view.'
    return 'Point here and click Edit to enter the address of your slides.'
  }

  function render(s: PrompterState): void {
    const was = state
    state = s
    const web = s.source === 'web'
    // Over a loaded web page this page is clear, and while editing the main process cuts it to the bar.
    document.body.classList.toggle('web', web && !!s.url)
    document.body.classList.toggle('editing', s.editing)
    setAlpha(s.opacity)
    setSize(s.textSize)
    if (document.activeElement !== opacity) opacity.value = String(Math.round(s.opacity * 100))
    if (document.activeElement !== size) size.value = String(s.textSize)
    fill(opacity)
    fill(size)
    for (const b of sourceButtons) b.setAttribute('aria-checked', String(b.dataset.source === s.source))
    urlForm.hidden = !web
    sizeField.hidden = web
    if (document.activeElement !== urlInput || !was?.editing) urlInput.value = s.url
    urlInput.toggleAttribute('aria-invalid', !!s.error)
    urlInput.title = s.error ?? ''

    shared.hidden = !s.visibleToShares
    bar.hidden = !s.editing
    const writing = s.editing && !web
    editor.hidden = !writing
    view.hidden = writing
    if (writing && !was?.editing) {
      editor.value = s.notes
      editor.focus()
    }
    if (web && s.editing && !was?.editing && !s.url) urlInput.focus()

    if (!writing) {
      const text = web ? '' : s.notes
      const next = split(text)
      // Keep the place while the same notes stay up; new notes start at the first.
      if (next.join('\n---\n') !== notes.join('\n---\n')) index = 0
      notes = next
      empty.hidden = notes.length > 0 || (web && !!s.url)
      empty.textContent = emptyText(s)
      empty.classList.toggle('error', !!s.error)
      note.hidden = notes.length === 0
      showNote()
    }
  }

  // Next or previous: scroll a note taller than the window first, then move to the next one.
  function step(delta: 1 | -1): void {
    if (!state || state.editing || state.source !== 'notes' || !notes.length) return
    const room = note.scrollHeight - note.clientHeight
    const by = Math.round(note.clientHeight * SCROLL_PART)
    if (delta > 0 && note.scrollTop < room - 1) return void note.scrollBy({ top: by, behavior: 'smooth' })
    if (delta < 0 && note.scrollTop > 1) return void note.scrollBy({ top: -by, behavior: 'smooth' })
    const next = index + delta
    if (next < 0 || next >= notes.length) return
    index = next
    showNote()
  }

  function finish(): void {
    if (!api) return
    if (saveTimer) saveNotes()
    api.done()
  }

  if (api) {
    api.onState(render)
    api.onStep(step)
    api.onHover(({ over, control }) => {
      document.body.classList.toggle('hover', over)
      // Stands in for :hover while presenting, when the page gets no mouse moves of its own.
      if (control) document.body.dataset.control = control
      else delete document.body.dataset.control
    })
    void api.getState().then((s) => !state && render(s))

    edit.addEventListener('click', () => api.edit())

    // The handle moves the window while presenting, the bar from anywhere that isn't a control while
    // editing; the corner resizes it in both.
    const drag = (kind: 'move' | 'resize') => (e: MouseEvent) => {
      if (e.button !== 0) return
      e.preventDefault()
      api.startDrag(kind)
    }
    const move = drag('move')
    bar.addEventListener('mousedown', (e) => {
      if (!(e.target as Element).closest('button, input, label, [role="button"]')) move(e)
    })
    moveHandle.addEventListener('mousedown', (e) => {
      if (e.button === 0) document.body.classList.add('moving')
      move(e)
    })
    // Option during a resize keeps the centre. Held from the start or pressed midway: a key while
    // editing, when the window has focus, or the next move of the mouse while presenting, when it can't.
    let resizing = false
    let option = false
    const setOption = (held: boolean) => {
      if (!resizing || held === option) return
      option = held
      api.dragOption(held)
    }
    resize.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return
      drag('resize')(e)
      resizing = true
      option = false
      setOption(e.altKey)
    })
    window.addEventListener('mousemove', (e) => setOption(e.altKey))
    window.addEventListener('keydown', (e) => e.key === 'Alt' && setOption(true))
    window.addEventListener('keyup', (e) => e.key === 'Alt' && setOption(false))
    const endDrag = () => {
      document.body.classList.remove('moving')
      resizing = false
      option = false
      api.endDrag()
    }
    window.addEventListener('mouseup', endDrag)
    window.addEventListener('blur', endDrag)

    for (const b of sourceButtons) b.addEventListener('click', () => api.setSource(b.dataset.source as PrompterSource))
    urlInput.addEventListener('input', () => urlInput.removeAttribute('aria-invalid'))
    urlForm.addEventListener('submit', (e) => {
      e.preventDefault()
      api.setUrl(urlInput.value)
    })
    opacity.addEventListener('input', () => {
      const value = Number(opacity.value) / 100
      fill(opacity)
      setAlpha(value)
      api.setOpacity(value)
    })
    size.addEventListener('input', () => {
      const value = Number(size.value)
      fill(size)
      setSize(value)
      if (state) state.textSize = value
      api.setTextSize(value)
    })
    editor.addEventListener('input', () => {
      clearTimeout(saveTimer)
      saveTimer = setTimeout(saveNotes, NOTES_SAVE_MS)
    })
    editor.addEventListener('blur', () => saveTimer && saveNotes())
    done.addEventListener('click', finish)
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state?.editing) {
        e.preventDefault()
        finish()
      }
    })
  }
}
