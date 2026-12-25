// Shows a picture: a still one in an <img> (the browser turns it the way the camera held it), a moving GIF or WebP
// frame by frame on a canvas, so that it can be paused.
import { nextStep, scrollArea, type Fit, type Shown, type Tell } from './shown';

const PADDING = 16;
/** Some GIFs say 0: browsers take a tenth of a second then. */
const MIN_FRAME_MS = 20;

export interface PictureOptions {
  area: HTMLDivElement;
  data: Uint8Array<ArrayBuffer>;
  type: string;
  name: string;
  tell: Tell;
}

interface Drawn {
  element: HTMLElement;
  width: number;
  height: number;
  play: ((on: boolean) => void) | null;
}

async function still(o: PictureOptions): Promise<Drawn> {
  const img = new Image();
  const url = URL.createObjectURL(new Blob([o.data], { type: o.type }));
  img.src = url;
  img.draggable = false;
  try {
    await img.decode();
  } finally {
    URL.revokeObjectURL(url);
  }
  return { element: img, width: img.naturalWidth, height: img.naturalHeight, play: null };
}

/** Null: it does not move. */
async function moving(o: PictureOptions): Promise<Drawn | null> {
  if (o.type !== 'image/gif' && o.type !== 'image/webp') return null;
  const decoder = new ImageDecoder({ data: o.data, type: o.type, preferAnimation: true });
  let first: VideoFrame;
  try {
    await decoder.completed;
    await decoder.tracks.ready; // (without it there is no track yet, and nothing would be seen to move)
    const track = decoder.tracks.selectedTrack;
    if (!track || track.frameCount < 2) {
      decoder.close();
      return null;
    }
    first = (await decoder.decode({ frameIndex: 0 })).image;
  } catch {
    decoder.close();
    return null; // the <img> says whether it can be shown
  }
  const { frameCount, repetitionCount } = decoder.tracks.selectedTrack!;
  const canvas = document.createElement('canvas');
  canvas.width = first.displayWidth;
  canvas.height = first.displayHeight;
  canvas.setAttribute('role', 'img');
  const c = canvas.getContext('2d')!;
  const draw = (f: VideoFrame): number => {
    c.clearRect(0, 0, canvas.width, canvas.height);
    c.drawImage(f, 0, 0);
    const ms = (f.duration ?? 0) / 1000;
    f.close();
    return ms < MIN_FRAME_MS ? 100 : ms;
  };
  let wait = draw(first);
  let index = 0;
  let rounds = 0;
  let run = 0;
  const go = async (mine: number) => {
    while (mine === run) {
      const until = performance.now() + wait;
      let next = index + 1;
      if (next >= frameCount) {
        if (++rounds > repetitionCount) {
          rounds = 0;
          index = -1; // "Play" starts it from the beginning
          o.tell('playing', false);
          return;
        }
        next = 0;
      }
      let frame: VideoFrame;
      try {
        frame = (await decoder.decode({ frameIndex: next })).image;
      } catch {
        o.tell('playing', false);
        return; // the rest is damaged: what was there stays
      }
      await new Promise((r) => setTimeout(r, Math.max(0, until - performance.now())));
      if (mine !== run) return frame.close();
      wait = draw(frame);
      index = next;
    }
  };
  const play = (on: boolean) => {
    run++;
    o.tell('playing', on);
    if (on) void go(run);
  };
  return { element: canvas, width: canvas.width, height: canvas.height, play };
}

export async function showPicture(o: PictureOptions): Promise<{ shown: Shown; painted: Promise<void> }> {
  const { area, tell } = o;
  const drawn = (await moving(o)) ?? (await still(o));
  const { element, width, height } = drawn;
  if (!width || !height) throw new Error('an empty picture');
  const paper = document.createElement('div');
  paper.className = 'picture';
  const label = `${o.name}, picture, ${width} by ${height}`;
  if (element instanceof HTMLImageElement) element.alt = label;
  else element.setAttribute('aria-label', label);
  paper.append(element);
  area.append(paper);

  let fit: Fit = 'fit';
  let scale = 1;
  let turn = 0;
  let strip = 0;
  const across = () => (turn % 180 === 0 ? [width, height] : [height, width]) as [number, number];

  /** `at`: this point of the window keeps showing the same point of the picture. */
  const put = (next: number, at?: { x: number; y: number }) => {
    const box = area.getBoundingClientRect();
    const p = at ?? { x: box.left + area.clientWidth / 2, y: box.top + area.clientHeight / 2 };
    const before = paper.getBoundingClientRect();
    const [fx, fy] = [(p.x - before.left) / (before.width || 1), (p.y - before.top) / (before.height || 1)];
    scale = next;
    const [w, h] = across();
    paper.style.width = `${w * scale}px`;
    paper.style.height = `${h * scale}px`;
    element.style.width = `${width * scale}px`;
    element.style.height = `${height * scale}px`;
    element.style.transform = `translate(-50%, -50%) rotate(${turn}deg)`;
    const after = paper.getBoundingClientRect();
    area.scrollLeft += after.left + fx * after.width - p.x;
    area.scrollTop += after.top + fy * after.height - p.y;
    area.classList.toggle('movable', area.scrollWidth > area.clientWidth + 1 || area.scrollHeight > area.clientHeight + 1);
    tell('zoom', { percent: scale * 100, fit });
  };
  const refit = () => {
    if (fit === null) return put(scale);
    const box = area.getBoundingClientRect(); // (without scroll bars: they go away when it fits)
    const [w, h] = across();
    put(Math.min(1, Math.max(1, box.width - 2 * PADDING) / w, Math.max(1, box.height + strip - 2 * PADDING) / h));
  };
  refit();
  let seen = [area.offsetWidth, area.offsetHeight + strip];
  new ResizeObserver(() => {
    const now = [area.offsetWidth, area.offsetHeight + strip];
    if (now[0] === seen[0] && now[1] === seen[1]) return;
    seen = now;
    refit();
  }).observe(area);

  // Move it with the mouse.
  let from: { x: number; y: number; left: number; top: number } | null = null;
  area.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.pointerType === 'touch' || !area.classList.contains('movable') || e.offsetX > area.clientWidth || e.offsetY > area.clientHeight) return;
    from = { x: e.clientX, y: e.clientY, left: area.scrollLeft, top: area.scrollTop };
    area.setPointerCapture(e.pointerId);
    area.classList.add('moving');
  });
  area.addEventListener('pointermove', (e) => {
    if (!from) return;
    area.scrollLeft = from.left + from.x - e.clientX;
    area.scrollTop = from.top + from.y - e.clientY;
  });
  const drop = () => {
    from = null;
    area.classList.remove('moving');
  };
  area.addEventListener('pointerup', drop);
  area.addEventListener('pointercancel', drop);
  area.addEventListener('dblclick', (e) => {
    if (fit === null && Math.round(scale * 100) === 100) shown.fit('fit');
    else shown.zoomTo(100, { x: e.clientX, y: e.clientY });
  });

  const shown: Shown = {
    kind: 'picture',
    pages: 0,
    width,
    height,
    moves: drawn.play !== null,
    zoomTo(percent, at) {
      fit = null;
      put(percent / 100, at);
    },
    zoomStep(up, at) {
      shown.zoomTo(nextStep(scale * 100, up), at);
    },
    fit() {
      fit = 'fit';
      refit();
    },
    zoomReset() {
      shown.fit('fit');
    },
    rotate(clockwise) {
      turn += clockwise ? 90 : -90;
      refit();
    },
    goToPage() {},
    find() {},
    findNext() {},
    play: (on) => drawn.play?.(on),
    scroll: (key) => scrollArea(area, key),
    selectPage() {},
    strip: (px) => void (strip = px),
  };
  if (drawn.play && !matchMedia('(prefers-reduced-motion: reduce)').matches) drawn.play(true);
  return { shown, painted: Promise.resolve() };
}
