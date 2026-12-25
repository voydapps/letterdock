// Shows a PDF with PDF.js. What keeps a hostile file harmless is mostly outside (sandbox, session without network,
// CSP: see src/main/preview), but this file must keep these choices:
//  - no scripts of the PDF (there is no scripting part in this build at all), no XFA forms, form fields only as pictures,
//    no editor, no download manager;
//  - a click on a link never goes anywhere by itself: main asks the user (`onLink`).
import * as pdfjs from 'pdfjs-dist';
import rendererUrl from './pdfRenderer?worker&url';
import { EventBus, FindState, LinkTarget, PDFFindController, PDFLinkService, PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs';
import 'pdfjs-dist/web/pdf_viewer.css';
import { PREVIEW_MAX_PIXELS } from '../../shared/previewTypes';
import { LEFT_OUT } from './leftOut';
import { nextStep, scrollArea, type Fit, type Shown, type Tell } from './shown';

/**
 * One picture in a PDF. Bigger ones are left out, and the page says so. The same limit as for picture files. (Measured:
 * a page with one of 100 megapixels makes the app take 2.5 to 3.2 GB for some seconds. A4 at 600 dpi has 35.)
 */
const MAX_IMAGE_PIXELS = PREVIEW_MAX_PIXELS;
/**
 * A picture with more bytes than this (33 megapixels) is made smaller by PDF.js before it is kept. A3 at 400 dpi is just
 * below it and stays sharp at 400 %; A4 at 600 dpi keeps 260 dpi. (Measured: with half of this limit the fine lines of
 * the A3 scan are gone; with a little more, a JPEG 2000 of 600 dpi does not fit into the memory limit of the page.)
 */
const MAX_IMAGE_BYTES = 2 ** 27;
/** One page on the screen (64 MB). Above that PDF.js draws the visible part sharp and the rest softer. */
const MAX_CANVAS_PIXELS = 2 ** 24;
const AUTO_MAX = 1.25;
/** Room left and right of the pages (page.css). */
const SIDE = 32;

export interface PdfOptions {
  area: HTMLDivElement;
  data: Uint8Array;
  name: string;
  tell: Tell;
  /** `again`: the last one was wrong. */
  onPassword: (answer: (password: string) => void, again: boolean) => void;
  onLink: (url: string) => void;
}

export async function showPdf(o: PdfOptions): Promise<{ shown: Shown; painted: Promise<void> }> {
  const options = pdfjs.GlobalWorkerOptions as unknown as { workerPort: Worker; rendererSrc: string };
  const worker = new Worker(new URL('./pdfWorker.ts', import.meta.url), { type: 'module' });
  // PDF.js draws one page after the other, so a picture that is left out belongs to the page it is working on.
  const tooBig = new Set<number>();
  let drawing = 1;
  worker.addEventListener('message', (e) => e.data === LEFT_OUT && tooBig.add(drawing));
  options.workerPort = worker;
  options.rendererSrc = rendererUrl;
  const here = new URL('./pdfjs/', location.href).href;
  const task = pdfjs.getDocument({
    data: o.data,
    cMapUrl: `${here}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${here}standard_fonts/`,
    wasmUrl: `${here}wasm/`,
    useWasm: true, // (the picture decoders; PDF.js also uses it for the colour formulas of a file)
    canvasMaxAreaInBytes: MAX_IMAGE_BYTES,
    enableXfa: false,
    disableAutoFetch: true,
    maxImageSize: MAX_IMAGE_PIXELS,
    useSystemFonts: true,
    verbosity: pdfjs.VerbosityLevel.WARNINGS, // (pdfWorker.ts listens to them)
  } as Parameters<typeof pdfjs.getDocument>[0]);
  task.onPassword = (answer: (p: string) => void, reason: number) => o.onPassword(answer, reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD);
  const doc = await task.promise;

  const { area, tell } = o;
  const pagesDiv = document.createElement('div');
  pagesDiv.className = 'pdfViewer';
  area.append(pagesDiv);
  const bus = new EventBus();
  const links = new PDFLinkService({ eventBus: bus, externalLinkTarget: LinkTarget.BLANK, externalLinkRel: 'noopener noreferrer nofollow', ignoreDestinationZoom: true });
  const finder = new PDFFindController({ eventBus: bus, linkService: links });
  const viewer = new PDFViewer({
    container: area,
    viewer: pagesDiv,
    eventBus: bus,
    linkService: links,
    findController: finder,
    annotationMode: pdfjs.AnnotationMode.ENABLE,
    annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE,
    removePageBorders: true,
    supportsPinchToZoom: false, // (main.ts does it)
    maxCanvasPixels: MAX_CANVAS_PIXELS,
  } as unknown as ConstructorParameters<typeof PDFViewer>[0]);
  links.setViewer(viewer);

  // ---- zoom ----
  let fit: Fit = 'auto';
  let strip = 0;
  const views = () => (viewer as unknown as { _pages: { width: number; height: number; scale: number }[] })._pages;
  const fitted = (how: Exclude<Fit, null>): number => {
    const wide = Math.max(...views().map((p) => p.width / p.scale));
    const width = Math.max(50, area.clientWidth - SIDE) / wide;
    if (how === 'width') return Math.min(4, width);
    if (how === 'auto') return Math.min(AUTO_MAX, width);
    const now = views()[viewer.currentPageNumber - 1] ?? views()[0]!;
    return Math.min(4, width, Math.max(50, area.clientHeight + strip - SIDE) / (now.height / now.scale));
  };
  const said = () => tell('zoom', { percent: viewer.currentScale * 100, fit });
  const zoom = (scale: number, at?: { x: number; y: number }, wait?: number) => {
    const box = area.getBoundingClientRect();
    const origin = at ? [at.x, at.y] : [box.left + area.clientWidth / 2, box.top + area.clientHeight / 2];
    viewer.updateScale({ drawingDelay: wait, scaleFactor: scale / viewer.currentScale, origin } as Parameters<typeof viewer.updateScale>[0]);
    said();
  };
  const refit = () => {
    if (fit === null || views().length === 0) return;
    const scale = Math.max(0.1, fitted(fit));
    if (Math.abs(scale / viewer.currentScale - 1) > 0.002) viewer.currentScale = scale;
    said();
  };

  // ---- pages ----
  let noFirstPage: (e: unknown) => void;
  const painted = new Promise<void>((resolve, reject) => {
    bus.on('pagerendered', () => resolve());
    noFirstPage = reject;
  });
  bus.on('pagesinit', () => {
    refit();
    area.scrollTop = 0; // (PDF.js puts the edge of the paper at the top: without the room above it)
    // Not before: the first size it hears about is the one that was just used.
    let [w, h] = [area.clientWidth, area.clientHeight + strip];
    new ResizeObserver(() => {
      const [w2, h2] = [area.clientWidth, area.clientHeight + strip];
      if (w2 === w && h2 === h) return;
      [w, h] = [w2, h2];
      refit();
    }).observe(area);
    tell('page', { page: 1, count: doc.numPages });
  });
  bus.on('pagesloaded', refit); // (now the widest page is known)
  bus.on('pagechanging', (e: { pageNumber: number }) => tell('page', { page: e.pageNumber, count: doc.numPages }));

  type PageEvent = { pageNumber: number; error?: unknown; source: { div: HTMLElement; pdfPage?: pdfjs.PDFPageProxy; textLayer?: { div: HTMLElement } } };
  bus.on('pagerendered', (e: PageEvent) => {
    const { div } = e.source;
    div.setAttribute('role', 'group');
    if (!div.hasAttribute('aria-label')) div.setAttribute('aria-label', `Page ${e.pageNumber} of ${doc.numPages}`);
    div.querySelector('.pageProblem')?.remove();
    const text = e.error ? 'This page cannot be shown.' : tooBig.has(e.pageNumber) ? 'A picture on this page is too large to show here.' : '';
    if (!text) return;
    const p = document.createElement('p');
    p.className = 'pageProblem';
    p.textContent = text;
    div.append(p);
  });
  bus.on('pagerender', (e: PageEvent) => (drawing = e.pageNumber));
  bus.on('textlayerrendered', (e: PageEvent) => {
    const layer = e.source.textLayer?.div;
    if (!layer) return;
    layer.tabIndex = -1; // Tab goes to the links, not to every page
    const empty = !layer.textContent?.trim();
    e.source.div.setAttribute('aria-label', `Page ${e.pageNumber} of ${doc.numPages}${empty ? ', picture only, no text' : ''}`);
  });

  // ---- links ----
  /** Links of kinds that PDF.js does not make clickable (file:, javascript:, programs ...), by the id of the annotation. */
  const refused = new Map<string, string>();
  bus.on('annotationlayerrendered', (e: PageEvent) => {
    void e.source.pdfPage?.getAnnotations().then((all: { id: string; url?: string; unsafeUrl?: string }[]) => {
      for (const a of all) if (!a.url && a.unsafeUrl) refused.set(a.id, a.unsafeUrl);
    });
  });
  const addressOf = (t: EventTarget | null): string | null => {
    const el = t instanceof Element ? t : null;
    const a = el?.closest('a[href]');
    if (a) return a.getAttribute('href')!.startsWith('#') || !a.getAttribute('href') ? null : (a as HTMLAnchorElement).href;
    const box = el?.closest('.linkAnnotation');
    return box ? (refused.get(box.getAttribute('data-annotation-id') ?? '') ?? null) : null;
  };
  const chosen = (ev: Event) => {
    const url = addressOf(ev.target);
    if (ev.target instanceof Element && (ev.target.closest('a') || url)) ev.preventDefault();
    if (url) {
      ev.stopPropagation();
      o.onLink(url);
    }
  };
  area.addEventListener('click', chosen, true);
  area.addEventListener('auxclick', chosen, true);
  area.addEventListener('dragstart', (ev) => ev.preventDefault());
  area.addEventListener('mouseover', (ev) => tell('link', addressOf(ev.target)));
  area.addEventListener('mouseleave', () => tell('link', null));
  area.addEventListener('focusin', (ev) => tell('link', addressOf(ev.target)));
  area.addEventListener('focusout', () => tell('link', null));

  // ---- search ----
  let looking = '';
  let counts = { current: 0, total: 0 };
  let searching = false;
  const sayFind = () => {
    const texts = (finder as unknown as { _pageContents?: string[] })._pageContents ?? [];
    const noText = !searching && counts.total === 0 && texts.length === doc.numPages && texts.every((t) => !t?.trim());
    if (looking) tell('find', { ...counts, searching, noText });
  };
  bus.on('updatefindmatchescount', (e: { matchesCount: typeof counts }) => {
    counts = e.matchesCount;
    sayFind();
  });
  bus.on('updatefindcontrolstate', (e: { state: number; matchesCount: typeof counts }) => {
    searching = e.state === FindState.PENDING;
    counts = e.matchesCount;
    sayFind();
  });
  const find = (type: '' | 'again', back = false) =>
    bus.dispatch('find', { source: finder, type, query: looking, caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: back, matchDiacritics: false });

  links.setDocument(doc);
  viewer.setDocument(doc);
  finder.setDocument(doc);
  // When the first page cannot be read at all, there is nothing to show.
  (viewer as unknown as { firstPagePromise: Promise<unknown> }).firstPagePromise.catch((e) => noFirstPage(e));

  const shown: Shown = {
    kind: 'pdf',
    pages: doc.numPages,
    width: 0,
    height: 0,
    moves: false,
    zoomTo(percent, at) {
      fit = null;
      zoom(percent / 100, at, at ? 200 : undefined);
    },
    zoomStep(up, at) {
      shown.zoomTo(nextStep(viewer.currentScale * 100, up), at);
    },
    fit(how) {
      fit = how;
      refit();
    },
    zoomReset() {
      shown.fit('auto');
    },
    rotate(clockwise) {
      viewer.pagesRotation = (viewer.pagesRotation + (clockwise ? 90 : 270)) % 360;
      refit();
    },
    goToPage(n) {
      if (Number.isFinite(n)) viewer.currentPageNumber = Math.min(doc.numPages, Math.max(1, Math.round(n)));
    },
    find(text) {
      looking = text;
      counts = { current: 0, total: 0 };
      searching = text !== '';
      if (text) find('');
      else bus.dispatch('findbarclose', { source: finder });
    },
    findNext(back) {
      if (looking) find('again', back);
    },
    play() {},
    scroll: (key) => scrollArea(area, key),
    selectPage() {
      const layer = area.querySelector(`.page[data-page-number="${viewer.currentPageNumber}"] .textLayer`);
      if (layer) getSelection()?.selectAllChildren(layer);
    },
    strip: (height) => void (strip = height),
  };
  return { shown, painted };
}
