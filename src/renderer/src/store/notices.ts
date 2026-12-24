// Notices that stay until the user closes them (full disk, damaged settings file).
import { create } from 'zustand';
import type { AppEvent } from '../../../shared/ipc';

type NoticeEvent = Extract<AppEvent, { type: 'ui:notice' | 'ui:noticeGone' }>;
type Notice = Omit<Extract<AppEvent, { type: 'ui:notice' }>, 'type'>;

export const useNotices = create<{ items: Notice[]; close: (id: Notice['id']) => void }>((set) => ({
  items: [],
  close: (id) => set((s) => ({ items: s.items.filter((n) => n.id !== id) })),
}));

export function handleNoticeEvent(e: NoticeEvent): void {
  useNotices.getState().close(e.id);
  if (e.type === 'ui:notice')
    useNotices.setState((s) => ({ items: [...s.items, { id: e.id, message: e.message }] }));
}
