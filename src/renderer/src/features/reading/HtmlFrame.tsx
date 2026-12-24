import { useEffect, useRef, useState } from 'react';
import { Button, Dialog } from '../../components/ui';
import { call } from '../../lib/api';
import { showClippedContent } from '../../lib/frameFit';
import { isLinkMismatch, linkTargetText, safeHref, shortenMiddle } from '../../lib/links';
import { hideLinkTarget, watchLinks } from '../../lib/linkLine';
import { stripInvisible } from '../../../../shared/safety';
import { verifyContrast, type RenderPlan } from '../../lib/emailTheme';
import { QUOTE_TOGGLE_ATTR, setQuoteOpen } from '../../lib/quotes';
import { reportActionError } from '../../store/toasts';
import { matchShortcut, type ShortcutId } from '../../lib/shortcuts';
import { fittingZoom } from '../../lib/fittingZoom';
import { activePreset, useApp } from '../../store/app';
import { releaseAutoOpen } from '../../lib/autoOpen';

const MIN_FRAME_HEIGHT = 24;

// Wide messages and the width of their column. A conversation has many frames in one column: each one says how wide
// it needs the column to be (0 = the readable width is enough), and the column takes the widest, up to the pane.
const columnNeeds = new WeakMap<HTMLElement, Map<HTMLElement, number>>();

function setColumnNeed(col: HTMLElement, root: HTMLElement, frame: HTMLElement, need: number): void {
  let m = columnNeeds.get(col);
  if (!m) columnNeeds.set(col, (m = new Map()));
  if (need > 0) m.set(frame, need);
  else m.delete(frame);
  const avail = paneWidth(root);
  const widest = Math.max(0, ...m.values());
  const base = col.style.maxWidth;
  col.style.maxWidth = '';
  const readable = col.getBoundingClientRect().width;
  const want = Math.min(avail, widest);
  if (want > readable + 1) {
    col.style.maxWidth = `${want}px`;
    col.dataset.grown = '1';
  } else {
    col.dataset.grown = '';
    if (base && !want) col.style.maxWidth = '';
  }
}

function dropColumnNeed(col: HTMLElement | null, root: HTMLElement | null, frame: HTMLElement): void {
  if (col && root && columnNeeds.get(col)?.has(frame)) setColumnNeed(col, root, frame, 0);
}

const FRAME_KEYS: ShortcutId[] = ['back', 'closeWindow', 'print', 'reply', 'replyAll', 'forward', 'delete', 'archive', 'markUnread', 'move', 'nextPane', 'prevPane'];

/**
 * "Text size of messages": the whole message is zoomed, so mail with fixed pixel sizes grows too, with its pictures
 * and tables. The document is not built again. Normal leaves it untouched.
 */
function setZoom(doc: Document, zoom: number): void {
  if (zoom === 1) doc.body?.style.removeProperty('zoom');
  else doc.body?.style.setProperty('zoom', String(zoom));
}

/** The width between the margins of the pane: the most a message column may take. */
function paneWidth(root: HTMLElement): number {
  const cs = getComputedStyle(root);
  return root.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
}

/** Message documents whose links are taken care of (a document is prepared once, before or when it has loaded). */
const linkDocs = new WeakSet<Document>();

export function HtmlFrame({
  html,
  plan,
  verifiedSender,
  onReject,
}: {
  html: string;
  plan: RenderPlan;
  /** Domain of the sender when the mail server confirmed it. */
  verifiedSender: string | null;
  onReject: () => void;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  // Wide email: a scrollbar pinned to the bottom of the visible pane (the wrapper's own bar sits at the end of the message).
  const barRef = useRef<HTMLDivElement>(null);
  const barInnerRef = useRef<HTMLDivElement>(null);
  const [confirmLink, setConfirmLink] = useState<{ url: string; text: string } | null>(null);
  const planRef = useRef(plan);
  const rejectRef = useRef(onReject);
  const senderRef = useRef(verifiedSender);
  const textSize = useApp((s) => s.settings?.mailTextSize ?? 14);
  const textSizeRef = useRef(textSize);
  const resizeRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    textSizeRef.current = textSize;
    resizeRef.current?.();
  }, [textSize]);
  // Quotes the reader opened (by their number). The frame is built again when images load or the theme
  // changes; the quotes stay open then. State is per message because a message has its own frame.
  const openQuotes = useRef<Set<string>>(new Set());
  // Keep the latest values for the load handler (runs before the frame effect below).
  useEffect(() => {
    planRef.current = plan;
    rejectRef.current = onReject;
    senderRef.current = verifiedSender;
  });

  useEffect(() => {
    const frame = ref.current;
    if (!frame) return;
    let ro: ResizeObserver | null = null;
    let revealTimer: ReturnType<typeof setTimeout> | undefined;
    let measureNow: () => void = () => undefined;
    // The "..." button of a quoted part: the frame has no scripts, so this window opens and closes it.
    const toggleQuote = (btn: Element) => {
      const idx = btn.getAttribute(QUOTE_TOGGLE_ATTR) ?? '';
      if (setQuoteOpen(btn)) openQuotes.current.add(idx);
      else openQuotes.current.delete(idx);
      measureNow();
    };
    // Every click on a link or on a part of a picture (image map) comes here: nothing in the frame navigates.
    const onClick = (ev: MouseEvent) => {
      const target = ev.target as Element | null;
      const quoteBtn = target?.closest?.(`[${QUOTE_TOGGLE_ATTR}]`);
      if (quoteBtn) {
        ev.preventDefault();
        if (ev.type === 'click') toggleQuote(quoteBtn);
        return;
      }
      const link = target?.closest?.('a,area');
      if (!link) return;
      if (ev.type === 'auxclick' && ev.button !== 1) return; // the right button opens nothing
      ev.preventDefault();
      const href = safeHref(link.getAttribute('href'));
      if (href === null) return;
      const text = stripInvisible((link.tagName.toUpperCase() === 'AREA' ? link.getAttribute('alt') : link.textContent) ?? '').trim();
      if (isLinkMismatch(text, href, senderRef.current)) setConfirmLink({ url: href, text });
      else call('app.openExternal', { url: href }).catch((e) => reportActionError(e));
    };
    const bindLinks = (doc: Document) => {
      if (linkDocs.has(doc)) return;
      linkDocs.add(doc);
      doc.addEventListener('click', onClick);
      doc.addEventListener('auxclick', onClick);
      watchLinks(doc, () => frame.closest('.rbody') ?? frame);
    };
    // The load event waits for every picture. The text can be read (and clicked) before that, so the links are
    // prepared as soon as the document is there.
    const early = setInterval(() => {
      const doc = frame.contentDocument;
      if (doc?.URL === 'about:srcdoc' && doc.body) bindLinks(doc);
    }, 50);
    const reveal = () => {
      frame.style.visibility = '';
      if (revealTimer) clearTimeout(revealTimer);
    };
    // Colors are checked after load; keep the frame hidden meanwhile so nothing flashes.
    const p0 = planRef.current;
    if (p0.verify !== 'none') {
      frame.style.visibility = 'hidden';
      revealTimer = setTimeout(reveal, 1500);
    } else frame.style.visibility = '';
    const attach = () => {
      clearInterval(early);
      const doc = frame.contentDocument;
      if (!doc) return;
      bindLinks(doc);
      // The frame follows the content in both directions (DESIGN-SPEC 3.6.1 G). Height: shrink to 0, measure, set.
      // Width: a very wide email (a statement with fixed 1000 px tables) cannot fit the pane, and the frame
      // cannot scroll by itself. So the frame gets the width of its content and the wrapper (.mscroll)
      // around it scrolls sideways. A normal email keeps width:100% and no scrollbar.
      const wrap = frame.parentElement?.classList.contains('mscroll') ? frame.parentElement : null;
      const docEl = doc.documentElement;
      const syncBar = () => {
        const bar = barRef.current;
        const inner = barInnerRef.current;
        if (!wrap || !bar || !inner) return;
        const wide = wrap.scrollWidth > wrap.clientWidth + 1;
        wrap.classList.toggle('wide', wide);
        bar.hidden = !wide;
        if (wide) {
          inner.style.width = `${wrap.scrollWidth}px`;
          if (bar.scrollLeft !== wrap.scrollLeft) bar.scrollLeft = wrap.scrollLeft;
        }
        // Right-edge hint: more content to the right.
        (wrap.parentElement as HTMLElement).dataset.more = wide && wrap.scrollLeft + wrap.clientWidth < wrap.scrollWidth - 1 ? '1' : '';
      };
      // A message wider than the readable column makes the whole column (header and body) wider, up to the free
      // width of the pane or window. The column stays centred, so the left and right margins stay equal.
      const growCol = frame.closest('.rin') as HTMLElement | null;
      const growRoot = frame.closest('.rbody') as HTMLElement | null;
      // What the last measure was based on: the observer also reports sizes that measure() set itself.
      const sizes = () =>
        [wrap?.clientWidth, growRoot?.clientWidth, docEl.scrollWidth, docEl.scrollHeight, doc.body?.offsetWidth, doc.body?.offsetHeight].join(' ');
      let measured = '';
      const measure = () => {
        // Judge the message at the readable column width every time (the grown size must not feed the decision,
        // or it would flip back and forth), so a pane that gets wider or narrower is measured fresh.
        const keepLeft = wrap?.scrollLeft ?? 0;
        if (growCol) growCol.style.maxWidth = '';
        if (frame.style.width) frame.style.width = '';
        frame.style.height = '0px';
        // A zoomed body ("Text size of messages") reports its sizes before the zoom, so only the document counts then.
        const contentWidth = () => Math.max(docEl.scrollWidth, doc.body?.style.zoom ? 0 : (doc.body?.scrollWidth ?? 0));
        const chosen = textSizeRef.current / 14;
        setZoom(doc, chosen);
        let sw = contentWidth();
        // A larger size never makes a mail scroll sideways that fits at Normal. Mail that wraps keeps the full size.
        if (chosen > 1 && sw > (wrap ?? docEl).clientWidth + 1) {
          const free = Math.floor(growCol && growRoot && wrap ? paneWidth(growRoot) - (growCol.getBoundingClientRect().width - wrap.clientWidth) : (wrap ?? docEl).clientWidth);
          const zoom = fittingZoom(chosen, sw, free);
          if (zoom !== chosen) {
            setZoom(doc, zoom);
            sw = contentWidth();
            // Something that does not scale evenly still sticks out: back to Normal.
            if (zoom > 1 && sw > free + 1) {
              setZoom(doc, 1);
              sw = contentWidth();
            }
          }
        }
        const body = doc.body?.style.zoom ? null : doc.body;
        let need = 0;
        if (growCol && wrap && sw > wrap.clientWidth + 1) {
          need = Math.ceil(sw) + (growCol.getBoundingClientRect().width - wrap.clientWidth); // plus card border and padding
        }
        if (growCol && growRoot) setColumnNeed(growCol, growRoot, frame, need);
        // Still wider than the free width: the wrapper scrolls it sideways.
        if (wrap ? sw > wrap.clientWidth + 1 : sw > docEl.clientWidth + 1) frame.style.width = `${Math.ceil(sw)}px`;
        if (wrap && keepLeft) wrap.scrollLeft = keepLeft;
        const h = Math.max(docEl.scrollHeight, body?.scrollHeight ?? 0);
        frame.style.height = `${Math.max(MIN_FRAME_HEIGHT, Math.ceil(h))}px`;
        syncBar();
        measured = sizes();
      };
      measureNow = measure;
      for (const idx of openQuotes.current) {
        const t = doc.querySelector(`[${QUOTE_TOGGLE_ATTR}="${idx}"]`);
        if (t) setQuoteOpen(t, true);
      }
      const p = planRef.current;
      if (p.verify !== 'none') {
        const r = verifyContrast(doc, { strict: p.verify === 'full', spentMs: p.transformMs });
        if (r.reject) {
          rejectRef.current();
          return;
        }
        reveal();
      }
      showClippedContent(doc);
      resizeRef.current = measure;
      measure();
      ro?.disconnect();
      ro = new ResizeObserver(() => {
        if (sizes() !== measured) measure();
      });
      ro.observe(doc.documentElement);
      if (doc.body) ro.observe(doc.body);
      // The pane width changes the wrapper, not the (fixed width) frame: measure again then.
      if (wrap) ro.observe(wrap);
      // The free width of the pane (window resize, sidebar, splitter) decides how far a wide message may grow.
      if (growRoot) ro.observe(growRoot);
      // Images change the height when they finish loading (load/error do not bubble: use capture).
      doc.addEventListener('load', measure, true);
      doc.addEventListener('error', measure, true);
      // Arrow keys inside the frame scroll the wrapper sideways when the email is wider than the pane.
      doc.addEventListener('keydown', (ev) => {
        if ((ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') || ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return;
        if (!wrap || wrap.scrollWidth <= wrap.clientWidth + 1) return;
        ev.preventDefault();
        wrap.scrollLeft += ev.key === 'ArrowLeft' ? -40 : 40;
      });
      doc.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        const btn = (ev.target as Element | null)?.closest?.(`[${QUOTE_TOGGLE_ATTR}]`);
        if (!btn) return;
        ev.preventDefault();
        ev.stopPropagation();
        toggleQuote(btn);
      });
      // Keys typed inside the message frame never reach the window. The message window forwards its own
      // shortcuts (reply, print, close...) so they work while the body has focus.
      if (document.documentElement.dataset.window === 'message') {
        doc.addEventListener('keydown', (ev) => {
          const sc = matchShortcut(ev, activePreset());
          if (!sc || !FRAME_KEYS.includes(sc.id)) return;
          ev.preventDefault();
          window.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: ev.key,
              ctrlKey: ev.ctrlKey,
              shiftKey: ev.shiftKey,
              altKey: ev.altKey,
              metaKey: ev.metaKey,
              bubbles: true,
              cancelable: true,
            }),
          );
        });
      }
    };
    frame.addEventListener('load', attach);
    // The wrapper and the pinned bar scroll together.
    const wrapEl = frame.parentElement;
    const barEl = barRef.current;
    const onWrapScroll = () => {
      if (barEl && barEl.scrollLeft !== wrapEl!.scrollLeft) barEl.scrollLeft = wrapEl!.scrollLeft;
      (wrapEl!.parentElement as HTMLElement).dataset.more =
        wrapEl!.scrollLeft + wrapEl!.clientWidth < wrapEl!.scrollWidth - 1 && wrapEl!.classList.contains('wide') ? '1' : '';
    };
    const onBarScroll = () => {
      if (wrapEl && barEl && wrapEl.scrollLeft !== barEl.scrollLeft) wrapEl.scrollLeft = barEl.scrollLeft;
    };
    // Focus ring: drawn on the wrapper (the frame can be wider than the pane). Only for keyboard focus, as before:
    // the browser does not match :focus-visible on a frame that holds a document, so the last input is tracked.
    let lastWasKey = false;
    const onKey = () => (lastWasKey = true);
    const onMouse = () => {
      lastWasKey = false;
      if (wrapEl) delete wrapEl.dataset.kb;
    };
    const onFrameFocus = () => {
      if (lastWasKey && wrapEl && !frame.hasAttribute('data-autofocus')) wrapEl.dataset.kb = '1';
    };
    const onFrameBlur = () => {
      if (wrapEl) delete wrapEl.dataset.kb;
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('mousedown', onMouse, true);
    frame.addEventListener('focus', onFrameFocus);
    frame.addEventListener('blur', onFrameBlur);
    const onDocInput = (ev: Event) => (ev.type === 'keydown' ? onKey() : onMouse());
    const onDocUse = (ev: Event) => releaseAutoOpen(ev);
    const bindDoc = () => {
      const d = frame.contentDocument;
      d?.addEventListener('keydown', onDocInput, true);
      d?.addEventListener('mousedown', onDocInput, true);
      d?.addEventListener('keydown', onDocUse, true);
      d?.addEventListener('mousedown', onDocUse, true);
      d?.addEventListener('wheel', onDocUse, { capture: true, passive: true });
      // Focus that moves into the frame fires on its window, not on the iframe element.
      d?.defaultView?.addEventListener('focus', onFrameFocus);
      d?.defaultView?.addEventListener('blur', onFrameBlur);
    };
    frame.addEventListener('load', bindDoc);
    wrapEl?.addEventListener('scroll', onWrapScroll, { passive: true });
    barEl?.addEventListener('scroll', onBarScroll, { passive: true });
    return () => {
      clearInterval(early);
      hideLinkTarget();
      wrapEl?.removeEventListener('scroll', onWrapScroll);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('mousedown', onMouse, true);
      frame.removeEventListener('focus', onFrameFocus);
      frame.removeEventListener('blur', onFrameBlur);
      frame.removeEventListener('load', bindDoc);
      barEl?.removeEventListener('scroll', onBarScroll);
      frame.removeEventListener('load', attach);
      resizeRef.current = null;
      dropColumnNeed(frame.closest('.rin'), frame.closest('.rbody'), frame);
      ro?.disconnect();
      if (revealTimer) clearTimeout(revealTimer);
    };
  }, [html]);

  const iframe = (
    <div className="mscroll-box">
    <div className="mscroll">
    <iframe
      ref={ref}
      className={plan.scheme === 'dark' ? 'themed' : undefined}
      title="Message body"
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      srcDoc={html}
      tabIndex={0}
    />
    </div>
    <div className="mfade" aria-hidden="true" />
    </div>
  );
  return (
    <>
      {plan.card ? <div className="mcard">{iframe}</div> : iframe}
      <div className="mbar" ref={barRef} hidden aria-hidden="true" tabIndex={-1}>
        <div ref={barInnerRef} />
      </div>
      {confirmLink ? (
        <Dialog title="Open this link?" size="sm" onClose={() => setConfirmLink(null)} initialFocus=".foot .btn:not(.primary)">
          <p>The link says it goes to a different place than it really does.</p>
          <p style={{ marginTop: 8, overflowWrap: 'anywhere' }}>It says: <b>{shortenMiddle(confirmLink.text, 200)}</b></p>
          <p style={{ overflowWrap: 'anywhere' }}>It goes to: <b>{linkTargetText(confirmLink.url, 300)}</b></p>
          <div className="foot">
            <Button onClick={() => setConfirmLink(null)}>Cancel</Button>
            <Button
              variant="primary"
              onClick={() => {
                const url = confirmLink.url;
                setConfirmLink(null);
                call('app.openExternal', { url }).catch((e) => reportActionError(e));
              }}
            >
              Open anyway
            </Button>
          </div>
        </Dialog>
      ) : null}
    </>
  );
}
