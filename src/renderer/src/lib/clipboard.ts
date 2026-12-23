// Copy to the clipboard. Main denies every permission request, which can make
// `navigator.clipboard.writeText` reject; the older copy command needs only the user's click.

function copyWithCommand(text: string): boolean {
  const before = document.activeElement as HTMLElement | null;
  // Inside an open dialog, or its focus trap would take the focus away.
  const host = before?.closest('[role="dialog"]') ?? document.body;
  const box = document.createElement('textarea');
  box.value = text;
  box.readOnly = true;
  box.setAttribute('aria-hidden', 'true');
  box.style.position = 'fixed';
  box.style.opacity = '0';
  host.appendChild(box);
  try {
    box.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    box.remove();
    before?.focus?.({ preventScroll: true });
  }
}

/** Resolves to whether the text is on the clipboard. Never rejects. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return copyWithCommand(text);
  }
}
