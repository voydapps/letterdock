import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AppSettings } from '../../../../shared/ipc';
import { useApp } from '../../store/app';
import { asAppError } from '../../lib/api';
import { toastError } from '../../store/toasts';

// ---------- helpers ----------
/** One setting: the control with its help text under it. `data-setting` is what the Settings search jumps to. */
export function Setting({ id, children }: { id: string; children: ReactNode }) {
  return (
    <div className="set" data-setting={id}>
      {children}
    </div>
  );
}

export function useSetting() {
  const update = useApp((s) => s.updateSettings);
  return (patch: Partial<AppSettings>) => update(patch).catch((e) => toastError(asAppError(e).message));
}

export function useSavedFlag(): [boolean, () => void] {
  const [saved, setSaved] = useState(false);
  const t = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (t.current) clearTimeout(t.current); }, []);
  return [
    saved,
    () => {
      setSaved(true);
      if (t.current) clearTimeout(t.current);
      t.current = setTimeout(() => setSaved(false), 2000);
    },
  ];
}

/** Mute or unmute new-mail notifications for one account (Settings > Notifications and account page). */
export function useAccountMute(accountId: string): [boolean, (muted: boolean) => void] {
  const settings = useApp((s) => s.settings);
  const set = useSetting();
  const n = settings?.notifications;
  const muted = !!n?.mutedAccountIds.includes(accountId);
  return [
    muted,
    (next) => {
      if (!n) return;
      const rest = n.mutedAccountIds.filter((id) => id !== accountId);
      void set({ notifications: { ...n, mutedAccountIds: next ? [...rest, accountId] : rest } });
    },
  ];
}
