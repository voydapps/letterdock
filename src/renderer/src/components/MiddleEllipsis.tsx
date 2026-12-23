/** A file name with the end kept visible: the start shrinks with "..." and the last characters (with the extension) stay. */
export function MiddleEllipsis({ text, tail = 10 }: { text: string; tail?: number }) {
  const cut = text.length > tail * 2 ? text.length - tail : 0;
  return (
    <span className="mid">
      <span className="mid-head">{cut ? text.slice(0, cut) : text}</span>
      {cut ? <span className="mid-tail">{text.slice(cut)}</span> : null}
    </span>
  );
}
