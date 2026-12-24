// One flag for the whole window (DESIGN-SPEC 0.9 D1): `html[data-kb]` is set while the keyboard is in use,
// so the focus ring of a list row or a conversation card does not show after a mouse click.
export function installKeyboardFlag(doc: Document = document): () => void {
  const root = doc.documentElement;
  const onKey = (e: KeyboardEvent) => {
    // A held modifier alone (Ctrl+click, Shift+click) is not keyboard use.
    if (e.key === 'Control' || e.key === 'Shift' || e.key === 'Alt' || e.key === 'Meta' || e.key === 'AltGraph') return;
    root.setAttribute('data-kb', '1');
  };
  const onPointer = () => root.removeAttribute('data-kb');
  doc.addEventListener('keydown', onKey, true);
  doc.addEventListener('pointerdown', onPointer, true);
  return () => {
    doc.removeEventListener('keydown', onKey, true);
    doc.removeEventListener('pointerdown', onPointer, true);
  };
}
