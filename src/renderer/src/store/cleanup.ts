// "Clean up" (DESIGN-SPEC 0.8 C1 to C4): what is open, the quiet offer and today's count. Small on
// purpose: the dialogs and the Senders page load only when they are used.
import { create } from 'zustand';
import type { AccountId, SenderChoiceMode, SenderPeriod, SenderRow } from '../../../shared/ipc';
import { useApp } from './app';
import { useList, type ListItem } from './list';

export type CleanupDialogRequest =
  | { kind: 'one'; address: string; name: string | null; preset?: SenderChoiceMode }
  /** Ticked rows of the list or of the Senders page: one question for all of them. */
  | { kind: 'move'; addresses: string[]; period: SenderPeriod }
  | { kind: 'unsubscribe'; rows: SenderRow[]; period: SenderPeriod }
  | { kind: 'always'; rows: SenderRow[]; period: SenderPeriod };

export type SendersTab = 'senders' | 'auto' | 'history';

export interface CleanupOffer {
  address: string;
  name: string | null;
  count: number;
  accountId: AccountId;
}

interface CleanupState {
  dialog: CleanupDialogRequest | null;
  offer: CleanupOffer | null;
  /** "12 cleaned today". */
  today: number;
  /** The tab of the Senders page. */
  tab: SendersTab;
  open: (d: CleanupDialogRequest) => void;
  close: () => void;
  setOffer: (o: CleanupOffer | null) => void;
}

export const useCleanup = create<CleanupState>((set) => ({
  dialog: null,
  offer: null,
  today: 0,
  tab: 'senders',
  open: (dialog) => set({ dialog }),
  close: () => set({ dialog: null }),
  setOffer: (offer) => set({ offer }),
}));

/** At most one offer a day. The day of the last one, kept on this PC. */
const OFFER_DAY = 'letterdock.offerDay';

export function showOffer(offer: CleanupOffer): void {
  const today = new Date().toDateString();
  if (localStorage.getItem(OFFER_DAY) === today) return;
  localStorage.setItem(OFFER_DAY, today);
  useCleanup.getState().setOffer(offer);
}

/** The deletes were undone right after: the offer does not count. */
export function withdrawOffer(address: string): void {
  if (useCleanup.getState().offer?.address !== address) return;
  useCleanup.getState().setOffer(null);
  localStorage.removeItem(OFFER_DAY);
}

export function isOwnAddress(address: string): boolean {
  const a = address.toLowerCase();
  return useApp.getState().accounts.some((x) => x.email.toLowerCase() === a);
}

/** Open the dialog for one sender. Own addresses are never offered. */
export function cleanUpSender(
  address: string,
  name: string | null,
  preset?: SenderChoiceMode,
): void {
  if (isOwnAddress(address)) return;
  useCleanup
    .getState()
    .open({ kind: 'one', address: address.toLowerCase(), name, ...(preset ? { preset } : {}) });
}

export interface Sender {
  address: string;
  name: string | null;
}

/**
 * The sender a list row stands for: for a conversation the newest one who is not you. None for
 * mail of Sent and Drafts and for your own addresses.
 */
export function senderOfRow(m: ListItem): Sender | null {
  const role = useApp.getState().folders.find((f) => f.id === m.folderId)?.role;
  if (m.draft || role === 'sent' || role === 'drafts') return null;
  let from = m.from;
  if (m.conv && m.conv.latest.fromMe) {
    const other = m.conv.participants.find((p) => !p.isMe);
    from = other ? { address: other.address, ...(other.name ? { name: other.name } : {}) } : null;
  }
  if (!from?.address || isOwnAddress(from.address)) return null;
  return { address: from.address.toLowerCase(), name: from.name ?? null };
}

/** The senders of these rows, each once. */
export function sendersOfRows(ids: number[]): Sender[] {
  const wanted = new Set(ids);
  const out = new Map<string, Sender>();
  for (const m of useList.getState().items) {
    if (!wanted.has(m.id)) continue;
    const s = senderOfRow(m);
    if (s && !out.has(s.address)) out.set(s.address, s);
  }
  return [...out.values()];
}

/** "Clean up" for the ticked or open rows: one sender opens its dialog, more open the shared one. */
export function cleanUpRows(ids: number[]): void {
  const senders = sendersOfRows(ids);
  if (senders.length === 1) cleanUpSender(senders[0]!.address, senders[0]!.name);
  else if (senders.length > 1) {
    useCleanup
      .getState()
      .open({ kind: 'move', addresses: senders.map((s) => s.address), period: 'all' });
  }
}
