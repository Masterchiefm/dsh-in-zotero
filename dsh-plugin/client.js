// Browser half of dsh-in-zotero. The dsh web UI runs inside a REMOTE
// (out-of-process) Zotero browser, so the Zotero side cannot touch page
// globals. Control flows through two same-origin channels instead:
//
//   * navigation: the Zotero side loads `<url>#session=<id>`; this plugin
//     watches the hash (initial load + hashchange) and drives the native
//     uiWorkspace.openSession() — a hash-only change does not reload the SPA.
//   * observation: this plugin reports the session-id list to the host half's
//     /api/zotero/rpc route every 2s, which the Zotero side polls (new-session
//     detection for per-article rebinding).
//
// Loaded as a classic script via window.__ModuleLoader__ (the harness's client
// module system); platform services are injected by the shell, so nothing is
// bundled.

window.__ModuleLoader__.load({
  id: 'dsh-in-zotero',
  factory: (require) => {
    const module = { exports: {} }

    module.exports.name = 'dsh-in-zotero'
    module.exports.inject = []

    module.exports.apply = function apply(ctx) {
      let openNativeSession
      let sessionsApi

      ctx.effect(() => ctx.inject(['uiWorkspace'], (scoped) => {
        openNativeSession = (sessionId) => scoped.uiWorkspace.openSession(sessionId)
        return () => { openNativeSession = undefined }
      }), 'dsh-in-zotero: uiWorkspace bridge')

      ctx.effect(() => ctx.inject(['sessions'], (scoped) => {
        sessionsApi = scoped.sessions
        return () => { sessionsApi = undefined }
      }), 'dsh-in-zotero: sessions bridge')

      const snapshot = () => {
        try {
          const s = sessionsApi?.list?.getSnapshot?.()
          if (!s) return []
          return (s.ids ?? Object.keys(s.byId ?? {})).map(String)
        }
        catch (error) {
          return []
        }
      }

      // -- hash navigation -----------------------------------------------------
      const openFromHash = () => {
        const match = /(?:^|[#&])session=([A-Za-z0-9-]+)/.exec(window.location.hash || '')
        if (match && openNativeSession) {
          try {
            openNativeSession(match[1])
            window.__dshInZoteroLastNav = match[1]
            console.info('[dsh-in-zotero] openSession via hash:', match[1])
          }
          catch (error) {
            console.warn('[dsh-in-zotero] openSession failed', error)
          }
        }
      }
      window.addEventListener('hashchange', openFromHash)
      ctx.effect(() => () => { window.removeEventListener('hashchange', openFromHash) }, 'dsh-in-zotero: hash nav')
      // The SPA may mount the workspace UI long after we run; keep retrying
      // the pending hash target (up to ~5 min) until one openSession lands.
      const pendingHash = () => /(?:^|[#&])session=([A-Za-z0-9-]+)/.exec(window.location.hash || '')?.[1] ?? null
      const hashTimer = setInterval(() => {
        const target = pendingHash()
        if (!target) clearInterval(hashTimer)
        else if (window.__dshInZoteroLastNav !== target) openFromHash()
        void applyAsk()
      }, 1000)

      // -- ask prefill (「问 AI」 from the Zotero translate popup) ---------------
      // `#session=<id>&ask=<urlencoded>&n=<nonce>` opens the session AND types
      // the text into the composer WITHOUT sending — the user completes the
      // question and presses send themselves. The nonce makes every ask (even
      // a repeated identical one) count as a new instruction.
      let appliedAskNonce = null
      let askInFlight = false

      const parseAsk = () => {
        const hash = window.location.hash || ''
        return {
          session: /(?:^|[#&])session=([A-Za-z0-9-]+)/.exec(hash)?.[1] ?? null,
          ask: /(?:^|[#&])ask=([^&]+)/.exec(hash)?.[1] ?? null,
          nonce: /(?:^|[#&])n=([A-Za-z0-9-]+)/.exec(hash)?.[1] ?? null,
        }
      }

      const findComposer = () => {
        // The dsh composer is a Lexical rich-text editor (contenteditable
        // with data-lexical-editor). Prefer that, then explicit composer
        // hooks, then the bottom-most visible editor on screen.
        const visible = (el) => el.offsetParent !== null || el === document.activeElement
        const lexical = [...document.querySelectorAll('[data-lexical-editor="true"]')].filter(visible)
        if (lexical.length) {
          lexical.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)
          return lexical[0]
        }
        const direct = document.querySelector('[data-testid="composer-text"], [class*="composer"] textarea, [class*="composer"] [contenteditable="true"]')
        if (direct && visible(direct)) return direct
        const editors = [...document.querySelectorAll('textarea, [contenteditable="true"]')]
          .filter((el) => visible(el))
        if (!editors.length) return null
        editors.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)
        return editors[0]
      }

      const setComposerText = (el, text) => {
        el.focus()
        if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
          // React-controlled inputs ignore direct value writes; the native
          // setter + bubbling input event is the standard way through.
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
          if (setter) setter.call(el, text)
          else el.value = text
          el.dispatchEvent(new Event('input', { bubbles: true }))
          return
        }
        // Contenteditable (Lexical): drive the BROWSER's input pipeline —
        // Lexical handles beforeinput/input itself and reverts any direct
        // DOM writes through its mutation observer. select-all-then-insert
        // replaces a previous ask; on an empty editor it just inserts.
        const sel = window.getSelection()
        const range = document.createRange()
        range.selectNodeContents(el)
        sel.removeAllRanges()
        sel.addRange(range)
        let inserted = false
        try { inserted = document.execCommand('insertText', false, text) } catch { inserted = false }
        if (!inserted) {
          el.textContent = text
          el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }))
        }
      }

      const applyAsk = async () => {
        if (askInFlight) return
        const { session, ask, nonce } = parseAsk()
        if (!session || !ask || !nonce || nonce === appliedAskNonce) return
        askInFlight = true
        try {
          let text = ask
          try { text = decodeURIComponent(ask) } catch { /* keep raw */ }
          if (openNativeSession) {
            try {
              openNativeSession(session)
              window.__dshInZoteroLastNav = session
            }
            catch (error) {
              console.warn('[dsh-in-zotero] openSession (ask) failed', error)
            }
          }
          // The freshly opened session view mounts asynchronously — poll for
          // its composer before typing (~15 s budget).
          let el = null
          for (let i = 0; i < 30 && !el; i++) {
            el = findComposer()
            if (!el) await new Promise((resolve) => setTimeout(resolve, 500))
          }
          // Fill, then verify on the LIVE composer: the session view may
          // remount mid-fill and replace the editor node, so re-query and
          // re-fill until the content actually sticks (≤3 attempts).
          let ok = false
          let filledLen = null
          let fillEl = el
          if (fillEl) {
            for (let attempt = 0; attempt < 3 && !ok; attempt++) {
              try { setComposerText(fillEl, text) }
              catch (error) {
                console.warn('[dsh-in-zotero] composer fill failed', error)
                break
              }
              await new Promise((resolve) => setTimeout(resolve, 300))
              fillEl = findComposer() ?? fillEl
              const len = (fillEl instanceof HTMLTextAreaElement || fillEl instanceof HTMLInputElement)
                ? fillEl.value.length
                : (fillEl.textContent ?? '').length
              if (len > 0) {
                ok = true
                filledLen = len
              }
            }
          }
          appliedAskNonce = nonce
          window.__dshInZoteroLastAsk = {
            nonce,
            session,
            ok,
            filledLen,
            composer: fillEl ? `${fillEl.tagName.toLowerCase()}${fillEl.getAttribute('data-lexical-editor') ? '/lexical' : ''}${fillEl.className ? `.${String(fillEl.className).split(/\s+/).join('.')}` : ''}` : null,
          }
          console.info('[dsh-in-zotero] ask applied:', nonce, ok ? `typed (${filledLen} chars in composer)` : 'composer not found')
        }
        finally {
          askInFlight = false
        }
      }

      // -- state reporting -----------------------------------------------------
      const report = () => {
        try {
          fetch('/api/zotero/rpc', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              op: 'ui.report',
              payload: {
                sessionIds: snapshot(),
                lastNav: window.__dshInZoteroLastNav ?? null,
                lastAsk: window.__dshInZoteroLastAsk ?? null,
                href: window.location.href,
              },
            }),
          }).catch(() => { /* offline tab */ })
        }
        catch (error) { /* ignore */ }
      }
      const reportTimer = setInterval(report, 2000)
      report()
      ctx.effect(() => () => { clearInterval(reportTimer); clearInterval(hashTimer) }, 'dsh-in-zotero: report loop')

      // -- read answers from their first line ---------------------------------
      // dsh's Chat follows the tail while a Turn runs. In the embedded window
      // that pushes the opening lines of a long answer out of view before the
      // reader can finish them. Pin the newest visible Assistant reply instead:
      // scroll only as far as keeping its first line at the top of the Chat
      // scrollport, and hand control back to the native follow policy as soon
      // as the reader scrolls, jumps, or starts the next message. This is a
      // page-level shim (the remote browser exposes no plugin API for Chat's
      // scroll controller), keyed on the data attributes Chat itself uses for
      // scroll ownership and turn state.
      const PIN_MARGIN = 12
      const READ_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])
      const pinStates = new Map()
      const scrollTopDescriptor = typeof Element !== 'undefined'
        ? Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop') : null
      const nativeScrollTopGet = scrollTopDescriptor?.get
      const nativeScrollTopSet = scrollTopDescriptor?.set
      const scrollTopOf = (el) => (nativeScrollTopGet ? nativeScrollTopGet.call(el) : el.scrollTop)
      const rowKey = (row) => row.dataset.chatFlowKey ?? row.dataset.chatNodeKey ?? ''

      // The outer Chat column (groups carry their own nested [data-chat-flow]).
      const answerRows = (scroller) => {
        const flows = [...scroller.querySelectorAll('[data-chat-flow]')]
        const flow = flows.find((el) => !el.closest('[data-step-process-content]'))
        if (!flow) return []
        const rows = []
        for (const row of flow.querySelectorAll('[data-chat-flow-kind="assistant-step"]')) {
          // A step's reasoning half lives inside the process group's own
          // scroller; only the reply row outside it is the answer to read.
          if (row.closest('[data-step-process-content]')) continue
          if (row.getBoundingClientRect().height <= 4) continue
          rows.push(row)
        }
        return rows
      }

      const createPinState = (scroller) => {
        const state = {
          scroller, locked: false, row: null, raf: null, bypass: false,
          running: false, session: null, baseline: new Set(), seen: new Set(),
        }

        // Block the native tail-follow's downward scroll writes while pinned.
        // Our own pin writes travel through the saved native accessors.
        if (nativeScrollTopGet && nativeScrollTopSet) {
          Object.defineProperty(scroller, 'scrollTop', {
            configurable: true,
            get() { return nativeScrollTopGet.call(this) },
            set(value) {
              const current = nativeScrollTopGet.call(this)
              if (state.locked && !state.bypass && Number(value) > current + 0.5) return
              nativeScrollTopSet.call(this, value)
            },
          })
        }
        const nativeScrollTo = scroller.scrollTo
        if (typeof nativeScrollTo === 'function') {
          scroller.scrollTo = function guardedScrollTo(...args) {
            if (state.locked && !state.bypass) {
              const first = args[0]
              const target = first && typeof first === 'object' ? first.top : args[1]
              if (typeof target === 'number' && target > scrollTopOf(this) + 0.5) return
            }
            return nativeScrollTo.apply(this, args)
          }
        }

        const release = () => {
          if (!state.locked) return
          state.locked = false
          state.row = null
          if (state.raf !== null) {
            cancelAnimationFrame(state.raf)
            state.raf = null
          }
        }
        state.release = release

        const frame = () => {
          state.raf = null
          if (!state.locked) return
          const row = state.row
          if (!row || !row.isConnected) {
            release()
            return
          }
          if (scroller.clientHeight > 0) {
            const floor = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
            const top = scrollTopOf(scroller)
            const delta = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - PIN_MARGIN
            const target = Math.max(0, Math.min(floor, top + delta))
            if (Math.abs(target - top) > 0.5) {
              state.bypass = true
              try {
                if (nativeScrollTopSet) nativeScrollTopSet.call(scroller, target)
                else scroller.scrollTop = target
              }
              catch { /* detached */ }
              finally { state.bypass = false }
            }
          }
          if (state.locked) state.raf = requestAnimationFrame(frame)
        }
        state.schedule = () => {
          if (state.locked && state.raf === null) state.raf = requestAnimationFrame(frame)
        }
        state.engage = (row) => {
          state.locked = true
          state.row = row
          // Cancel an in-flight smooth tail scroll before taking the position over.
          const top = scrollTopOf(scroller)
          state.bypass = true
          try {
            if (typeof Element !== 'undefined' && typeof Element.prototype.scrollTo === 'function') {
              Element.prototype.scrollTo.call(scroller, { top, behavior: 'instant' })
            }
          }
          catch { /* detached */ }
          finally { state.bypass = false }
          state.schedule()
        }

        // Any real reading gesture returns ownership to the native follow policy.
        // Clicking inside the reply text (selection, links, copy buttons) does not.
        const onTakeover = () => release()
        const onWheel = () => release()
        const onPointerDown = (event) => {
          if (event.target === scroller) release()
        }
        const onKeyDown = (event) => {
          if (!state.locked) return
          const target = event.target
          const inComposer = target?.closest?.('[data-composer-seat]') != null
          if (READ_KEYS.has(event.key) && !inComposer) release()
          else if (event.key === 'Enter' && !event.shiftKey && inComposer) release()
        }
        const onClick = (event) => {
          if (!state.locked) return
          const target = event.target
          const control = target?.closest?.('button, [role="button"], a[href]')
          if (!control || control.closest('[data-chat-flow]')) return
          release()
        }
        scroller.addEventListener('wheel', onWheel, { capture: true, passive: true })
        scroller.addEventListener('touchstart', onTakeover, { capture: true, passive: true })
        scroller.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true })
        scroller.addEventListener('keydown', onKeyDown, true)
        scroller.addEventListener('click', onClick, true)

        state.sync = () => {
          if (!scroller.isConnected) {
            release()
            return false
          }
          const content = scroller.closest('[data-conversation-content]')
          const session = content?.getAttribute('data-conversation-session') ?? null
          const running = scroller.querySelector('[data-chat-running]:not([data-holding])') !== null
          const rows = answerRows(scroller)
          const keys = rows.map(rowKey)
          if (session !== state.session) {
            state.session = session
            release()
            state.running = running
            state.baseline = new Set(keys)
            state.seen = new Set(keys)
            return true
          }
          if (!running) {
            state.running = false
            state.baseline = new Set(keys)
            return true
          }
          if (!state.running) {
            state.running = true
            state.seen = new Set(state.baseline)
          }
          let newest = null
          for (const row of rows) {
            const key = rowKey(row)
            if (state.seen.has(key)) continue
            state.seen.add(key)
            newest = row
          }
          if (newest !== null) state.engage(newest)
          return true
        }
        state.dispose = () => {
          release()
          scroller.removeEventListener('wheel', onWheel, true)
          scroller.removeEventListener('touchstart', onTakeover, true)
          scroller.removeEventListener('pointerdown', onPointerDown, true)
          scroller.removeEventListener('keydown', onKeyDown, true)
          scroller.removeEventListener('click', onClick, true)
        }
        return state
      }

      const releaseAllPins = () => {
        for (const state of pinStates.values()) state.release()
      }
      const syncPins = () => {
        for (const scroller of document.querySelectorAll('[data-conversation-scroll]')) {
          let state = pinStates.get(scroller)
          if (!state) {
            state = createPinState(scroller)
            pinStates.set(scroller, state)
          }
          state.sync()
        }
        for (const [scroller, state] of [...pinStates]) {
          if (scroller.isConnected) continue
          state.dispose()
          pinStates.delete(scroller)
        }
      }
      const pinTimer = setInterval(syncPins, 120)
      window.addEventListener('hashchange', releaseAllPins)
      syncPins()
      ctx.effect(() => () => {
        clearInterval(pinTimer)
        window.removeEventListener('hashchange', releaseAllPins)
        for (const state of pinStates.values()) state.dispose()
        pinStates.clear()
      }, 'dsh-in-zotero: reading pin')

      // Kept for diagnostics in a normal browser (same-process embeds).
      const bridge = {
        version: '0.4.0',
        getState() {
          return { ready: true, sessionIds: snapshot(), lastNav: window.__dshInZoteroLastNav ?? null }
        },
        openSession(sessionId) {
          if (!openNativeSession) return false
          try {
            openNativeSession(String(sessionId))
            window.__dshInZoteroLastNav = String(sessionId)
            return true
          }
          catch (error) {
            console.warn('[dsh-in-zotero] openSession failed', error)
            return false
          }
        },
      }
      try {
        Object.defineProperty(window, '__dshInZotero', { value: bridge, configurable: true })
      }
      catch (error) {
        window.__dshInZotero = bridge
      }
      console.info('[dsh-in-zotero] client bridge ready (hash-nav + ui.report)')
    }

    return Object.defineProperty({ ...module.exports }, Symbol.toStringTag, { value: 'Module' })
  },
})
