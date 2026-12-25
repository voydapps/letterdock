const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;

/** A file name with the end kept visible: the start shrinks with "..." and the last characters (with the extension) stay. */
export function MiddleEllipsis({ text, tail = 10 }: { text: string; tail?: number }) {
  // Each half is laid out by itself, so a right-to-left name cut in the middle of its words would read wrong. There
  // the cut is before the extension: the name reads right and the extension stays at the end.
  const cut = RTL.test(text) ? Math.max(0, text.lastIndexOf('.')) : text.length > tail * 2 ? text.length - tail : 0;
  return (
    <span className="mid">
      <span className="mid-head">{cut ? text.slice(0, cut) : text}</span>
      {cut ? <span className="mid-tail">{text.slice(cut)}</span> : null}
    </span>
  );
}
