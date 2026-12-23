import { useEffect, useMemo, useRef, useState } from 'react';
import { call } from '../../lib/api';
import { useApp } from '../../store/app';
import { hideLinkTarget, watchLinks } from '../../lib/linkLine';
import { QUOTE_HIDE, QUOTE_SHOW, splitQuotedText } from '../../lib/quotes';
import { linkify } from '../../lib/linkify';
import { reportActionError } from '../../store/toasts';

/** Plain text with web addresses as links. */
function Linkified({ text }: { text: string }) {
  const parts = useMemo(() => linkify(text), [text]);
  return (
    <>
      {parts.map((p, i) =>
        typeof p === 'string' ? (
          p
        ) : (
          <a
            key={i}
            href={p.url}
            onClick={(e) => {
              e.preventDefault();
              call('app.openExternal', { url: p.url }).catch((err) => reportActionError(err));
            }}
          >
            {p.url}
          </a>
        ),
      )}
    </>
  );
}

export function TextBody({ text }: { text: string }) {
  const size = useApp((s) => s.settings?.mailTextSize ?? 14);
  const parts = useMemo(() => splitQuotedText(text), [text]);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current;
    if (el) watchLinks(el, () => el.closest('.rbody'));
    return () => hideLinkTarget();
  }, []);
  return (
    <div ref={box} style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: size, lineHeight: 1.5 }}>
      {parts.map((p, i) =>
        !p.quoted ? (
          <div key={i}>
            <Linkified text={p.text} />
          </div>
        ) : (
          <div key={i} className="tq">
            <button
              type="button"
              className="tq-btn"
              aria-expanded={open.has(i)}
              aria-label={open.has(i) ? QUOTE_HIDE : QUOTE_SHOW}
              title={open.has(i) ? QUOTE_HIDE : QUOTE_SHOW}
              onClick={() =>
                setOpen((o) => {
                  const next = new Set(o);
                  if (next.has(i)) next.delete(i);
                  else next.add(i);
                  return next;
                })
              }
            >
              {'\u2026'}
            </button>
            {open.has(i) ? (
              <div className="tq-body">
                <Linkified text={p.text} />
              </div>
            ) : null}
          </div>
        ),
      )}
    </div>
  );
}
