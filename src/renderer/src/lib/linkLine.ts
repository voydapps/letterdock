// The small line at the bottom left of the reading area with the real target of a link, like in a browser. One plain
// element for the whole window: the links live in message frames (other documents), and nothing has to render again.
import { linkTargetText } from './links';

let line: HTMLDivElement | null = null;
/** The link the line belongs to, so an old message that goes away does not hide the line of a new one. */
let owner: Element | null = null;

export function hideLinkTarget(of?: Element | null): void {
  if (of && owner !== of) return;
  owner = null;
  if (line) line.hidden = true;
}

/** `area`: the element whose bottom left corner is used (the scrolling message area). */
export function showLinkTarget(link: Element, href: string, area: Element | null): void {
  const text = linkTargetText(href);
  if (!text) return hideLinkTarget();
  if (!line) {
    line = document.createElement('div');
    line.className = 'linkline';
    // Screen readers already say the address of a link.
    line.setAttribute('aria-hidden', 'true');
  }
  if (!line.isConnected) document.body.append(line);
  const r = area?.getBoundingClientRect();
  // A wide message has its sideways scrollbar at the bottom edge: stay above it.
  const bar = area?.querySelector('.mbar:not([hidden])') ? 14 : 0;
  line.style.left = `${Math.max(0, r?.left ?? 0)}px`;
  line.style.bottom = `${Math.max(0, window.innerHeight - (r?.bottom ?? window.innerHeight)) + bar}px`;
  line.style.maxWidth = r && r.width > 0 ? `${Math.floor(r.width * 0.9)}px` : '90vw';
  line.textContent = text;
  line.hidden = false;
  owner = link;
}

/** A keyboard user sees the line on focus; a click with the mouse also focuses the link, but shows nothing. */
function keyboardFocused(el: Element): boolean {
  try {
    return el.matches(':focus-visible');
  } catch {
    return true;
  }
}

/** Shows the line for the links of a document (a message frame) or an element. `hrefOf` gives the address or null. */
export function watchLinks(root: Document | HTMLElement, area: () => Element | null): void {
  const linkOf = (t: EventTarget | null): Element | null => (t as Element | null)?.closest?.('a[href],area[href]') ?? null;
  const show = (a: Element) => showLinkTarget(a, a.getAttribute('href') ?? '', area());
  root.addEventListener('mouseover', (e) => {
    const a = linkOf(e.target);
    if (a) show(a);
    else hideLinkTarget();
  });
  root.addEventListener('mouseout', (e) => {
    if (!linkOf((e as MouseEvent).relatedTarget)) hideLinkTarget();
  });
  root.addEventListener('focusin', (e) => {
    const a = linkOf(e.target);
    if (a && keyboardFocused(e.target as Element)) show(a);
  });
  root.addEventListener('focusout', () => hideLinkTarget());
}
