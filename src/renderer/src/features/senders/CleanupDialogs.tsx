// The one place that shows a clean-up dialog. Loaded the first time one is opened.
import { useEffect } from 'react';
import { useCleanup, type CleanupDialogRequest } from '../../store/cleanup';
import { AlwaysDialog, BulkMoveDialog, UnsubscribeDialog } from './BulkDialogs';
import { CleanupDialog } from './CleanupDialog';

export default function CleanupDialogs({ req }: { req: CleanupDialogRequest }) {
  const close = () => useCleanup.getState().close();
  // The menu entry that opened the dialog is gone: give the keyboard back to the list.
  useEffect(
    () => () => {
      setTimeout(() => {
        if (document.activeElement && document.activeElement !== document.body) return;
        document
          .querySelector<HTMLElement>('#pane-list [role=listbox], .snd-page [role=grid]')
          ?.focus({ preventScroll: true });
      }, 0);
    },
    [],
  );
  switch (req.kind) {
    case 'one':
      return <CleanupDialog key={req.address} req={req} onClose={close} />;
    case 'move':
      return <BulkMoveDialog req={req} onClose={close} />;
    case 'unsubscribe':
      return <UnsubscribeDialog req={req} onClose={close} />;
    case 'always':
      return <AlwaysDialog req={req} onClose={close} />;
  }
}
