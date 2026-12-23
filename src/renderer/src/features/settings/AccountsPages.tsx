import { useEffect, useRef, useState } from 'react';
import type { Account } from '../../../../shared/ipc';
import { Icon } from '../../components/Icon';
import { AccountAvatar, Banner, Button, Checkbox, SelectField, TextField } from '../../components/ui';
import { useSyncKind } from '../../components/Sync';
import { useApp } from '../../store/app';
import { useUi } from '../../store/ui';
import { useAccountColor } from '../../lib/hooks';
import { PALETTE, contrastRatio, isHexColor, resolveAccountColor } from '../../lib/colors';
import { badgeOf } from '../../lib/format';
import { call } from '../../lib/api';
import { reportActionError } from '../../store/toasts';
import { useSavedFlag, useAccountMute } from './common';
import { PasswordDialog } from './PasswordDialog';

// ---------- accounts ----------
export function AccountsList() {
  const accounts = useApp((s) => s.accounts);
  const colorOf = useAccountColor();
  return (
    <>
      <h1>Accounts</h1>
      <p className="lead">Add as many accounts as you like. It is free.</p>
      <div className="set" data-setting="add-account" style={{ marginTop: 16 }}>
        <Button variant="primary" icon="plus" onClick={() => useUi.getState().set({ addAccount: {} })}>
          Add account
        </Button>
      </div>
      {accounts.length === 0 ? <p className="hint">No accounts yet.</p> : null}
      {accounts.map((a) => (
        <AccountRow key={a.id} account={a} color={colorOf(a.id)} />
      ))}
    </>
  );
}

function AccountRow({ account: a, color }: { account: Account; color: string }) {
  const kind = useSyncKind(a.id);
  return (
    <button type="button" className="arow inset-focus" onClick={() => useUi.getState().openSettings('accounts', a.id)}>
      <AccountAvatar color={color} letter={badgeOf(a)} size={40} square8 />
      <div className="t">
        <b style={{ fontWeight: 600 }}>{a.displayName}</b>
        <small>
          {a.email} &middot; {a.authType === 'oauth2' ? 'Microsoft (OAuth)' : 'IMAP (password)'}
        </small>
      </div>
      {kind === 'auth' ? (
        <span className="bad"><Icon name="warn" />Sign in again</span>
      ) : kind === 'syncing' ? (
        <i className="spin" />
      ) : kind === 'error' ? (
        <span className="warnT" style={{ fontSize: 12 }}>Can&apos;t connect</span>
      ) : kind === 'offline' ? (
        <span className="hint">Offline</span>
      ) : (
        <span className="ok"><Icon name="check" />Connected</span>
      )}
      <Icon name="chev-r" />
    </button>
  );
}

function BackToAccounts() {
  return (
    <button
      type="button"
      className="link back-link"
      aria-label="Back to accounts"
      onClick={() => useUi.getState().openSettings('accounts', null)}
    >
      <Icon name="back" />
      Accounts
    </button>
  );
}

export function AccountSettings({ accountId }: { accountId: string }) {
  const account = useApp((s) => s.accounts.find((a) => a.id === accountId));
  const folders = useApp((s) => s.folders);
  const notifyOn = useApp((s) => s.settings?.notifications.enabled ?? true);
  const kind = useSyncKind(accountId);
  const [name, setName] = useState(account?.displayName ?? '');
  const [signature, setSignature] = useState(account?.signature ?? '');
  const isCustom = !!account?.color && !PALETTE.some((p) => p.light.toLowerCase() === account.color!.toLowerCase());
  const [hex, setHex] = useState(isCustom ? (account?.color ?? '') : '');
  const [saved, flashSaved] = useSavedFlag();
  const [pwDialog, setPwDialog] = useState(false);
  const [muted, setMuted] = useAccountMute(accountId);
  const loadedFor = useRef(accountId);

  useEffect(() => {
    if (loadedFor.current !== accountId) {
      loadedFor.current = accountId;
      setName(account?.displayName ?? '');
      setSignature(account?.signature ?? '');
      setHex(isCustom ? (account?.color ?? '') : '');
    }
  }, [accountId, account, isCustom]);

  if (!account) {
    return (
      <>
        <BackToAccounts />
        <p style={{ marginTop: 12 }}>This account is no longer there.</p>
      </>
    );
  }

  const save = async (patch: Parameters<typeof call<'accounts.update'>>[1]['patch']) => {
    try {
      await call('accounts.update', { accountId, patch });
      await useApp.getState().refetchAccounts();
      flashSaved();
    } catch (e) {
      reportActionError(e);
    }
  };

  const dark = document.documentElement.dataset.theme === 'dark';
  const autoColor = account.color === null;
  const current = account.color?.toLowerCase() ?? null;
  const hexLow = isHexColor(hex) && contrastRatio(hex, '#FFFFFF') < 3;
  const color = resolveAccountColor(account.color, dark, 0);
  const specials = folders.filter((f) => f.accountId === accountId && f.role);

  return (
    <>
      <BackToAccounts />
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', margin: '16px 0 8px' }}>
        <AccountAvatar color={color} letter={badgeOf(account)} size={40} round />
        <div>
          <div style={{ fontSize: 20, lineHeight: '28px', fontWeight: 600 }}>{account.displayName}</div>
          <div className="hint">
            {account.email} &middot; {account.authType === 'oauth2' ? 'Microsoft (OAuth)' : 'Password'} &middot;{' '}
            {kind === 'auth' ? 'Needs sign-in' : kind === 'error' ? "Can't connect" : kind === 'offline' ? 'Offline' : 'Connected'}
          </div>
        </div>
        <span className="saved" role="status" style={{ marginLeft: 'auto', opacity: saved ? 1 : 0 }}>
          <Icon name="check" />
          Saved
        </span>
      </div>
      {kind === 'auth' ? (
        <Banner tone="danger" actions={<Button size="sm" onClick={() => useUi.getState().set({ addAccount: { reauthAccountId: accountId } })}>Sign in again</Button>}>
          This account needs you to sign in again.
        </Banner>
      ) : null}

      <h2>GENERAL</h2>
      <div data-setting="account-name">
        <TextField
          label="Account name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => {
            const v = name.trim();
            if (v && v !== account.displayName) void save({ displayName: v });
            else setName(account.displayName);
          }}
        />
      </div>
      <BadgeField
        key={account.badge}
        value={account.badge}
        fallback={badgeOf({ displayName: account.displayName, email: account.email })}
        onSave={(badge) => save({ badge })}
      />
      <div className="field">
        <span className="lbl" id="color-lbl">Color</span>
        <div className="swatches" role="radiogroup" aria-labelledby="color-lbl">
          <button
            type="button"
            role="radio"
            aria-checked={autoColor}
            aria-label="Automatic"
            title="Automatic: Letterdock picks a color"
            className={`swatch auto ${autoColor ? 'sel' : ''}`}
            style={{ ['--ac' as string]: 'var(--ctrl)' }}
            onClick={() => {
              setHex('');
              void save({ color: null });
            }}
          >
            Auto
          </button>
          {PALETTE.map((p) => {
            const sel = current === p.light.toLowerCase();
            const c = dark ? p.dark : p.light;
            return (
              <button
                key={p.name}
                type="button"
                role="radio"
                aria-checked={sel}
                aria-label={p.name}
                title={p.name}
                className={`swatch ${sel ? 'sel' : ''}`}
                style={{ ['--ac' as string]: c, color: dark ? '#0b0b0b' : '#fff' }}
                onClick={() => {
                  setHex('');
                  void save({ color: p.light });
                }}
              >
                {sel ? <Icon name="check" /> : null}
              </button>
            );
          })}
        </div>
        <div className="custom-color">
          <label htmlFor="custom-color" className="cc-lbl">Custom color</label>
          <input
            id="custom-color"
            className="inp mono"
            style={{ width: 120 }}
            placeholder="#RRGGBB"
            value={hex}
            aria-invalid={hex && !isHexColor(hex) ? true : undefined}
            onChange={(e) => setHex(e.target.value)}
            onBlur={() => {
              if (isHexColor(hex) && hex.toUpperCase() !== (account.color ?? '').toUpperCase()) void save({ color: hex.toUpperCase() });
            }}
          />
          {hex && !isHexColor(hex) ? <span className="bad"><Icon name="warn" />Use six digits, like #0F6CBD</span> : null}
          {hexLow ? <span className="warnT" style={{ fontSize: 12 }}>This color may be hard to see on white.</span> : null}
        </div>
      </div>

      <h2>SIGNATURE</h2>
      <div className="field" data-setting="signature">
        <label htmlFor="sig">Signature (plain text)</label>
        <textarea
          id="sig"
          className="inp"
          style={{ height: 96, padding: 8, resize: 'vertical' }}
          value={signature}
          onChange={(e) => setSignature(e.target.value)}
          onBlur={() => {
            if ((account.signature ?? '') !== signature) void save({ signature: signature || null });
          }}
        />
        <div className="hint">Added to new messages, replies and forwards written from this account.</div>
      </div>

      <h2>SYNC</h2>
      <SelectField
        label="Keep mail on this PC for"
        value={String(account.syncDays)}
        onChange={(e) => void save({ syncDays: Number(e.target.value) })}
        style={{ maxWidth: 240 }}
        help="Older mail is removed from this PC only. It stays on the server. Use 'Search on server' to find it."
      >
        {[30, 90, 180, 365].map((d) => (
          <option key={d} value={d}>{d === 365 ? '1 year' : `${d} days`}</option>
        ))}
        {![30, 90, 180, 365].includes(account.syncDays) ? <option value={account.syncDays}>{account.syncDays} days</option> : null}
      </SelectField>
      <Checkbox
        checked={account.enabled}
        label="Check this account for new mail"
        onChange={(v) => void save({ enabled: v })}
      />
      <Checkbox
        checked={account.inUnified}
        label="Include in All inboxes"
        onChange={(v) => void save({ inUnified: v })}
      />
      <p className="hint indent">
        Unchecked: this account's mail stays in its own folders but not in All inboxes, Unread or Flagged. It does not
        count in the unread badge and sends no notifications.
      </p>

      <h2>NOTIFICATIONS</h2>
      <Checkbox
        checked={!muted}
        disabled={!notifyOn}
        label="Show a notification for new mail in this account"
        onChange={(v) => setMuted(!v)}
      />
      {!notifyOn ? <p className="hint indent">Notifications are turned off for all accounts in Settings, Notifications.</p> : null}

      {specials.length > 0 ? (
        <>
          <h2>FOLDERS</h2>
          <p className="hint">Special folders found on the server: {specials.map((f) => f.name).join(', ')}.</p>
        </>
      ) : null}

      <h2>SERVER</h2>
      {account.authType === 'oauth2' ? (
        <p>Signed in with Microsoft.</p>
      ) : (
        <>
          <div className="cpy" style={{ marginBottom: 8 }}>
            Incoming: {account.imap.host}:{account.imap.port} {account.imap.security === 'ssl' ? 'SSL/TLS' : 'STARTTLS'}
          </div>
          <div className="cpy" style={{ marginBottom: 8 }}>
            Outgoing: {account.smtp.host}:{account.smtp.port} {account.smtp.security === 'ssl' ? 'SSL/TLS' : 'STARTTLS'}
          </div>
          <div className="hint" style={{ marginBottom: 8 }}>User name: {account.username}</div>
          <div data-setting="password">
            <Button onClick={() => setPwDialog(true)}>Change password</Button>
          </div>
        </>
      )}

      <div className="danger-zone">
        <h2>DANGER ZONE</h2>
        <Button variant="danger" onClick={() => useUi.getState().set({ removeAccountId: accountId })}>
          Sign out and remove account...
        </Button>
      </div>
      {pwDialog ? <PasswordDialog accountId={accountId} onClose={() => setPwDialog(false)} /> : null}
    </>
  );
}

function BadgeField({
  value,
  fallback,
  onSave,
}: {
  value: string;
  fallback: string;
  onSave: (badge: string) => Promise<void>;
}) {
  const [text, setText] = useState(value);
  const clean = Array.from(text.trim()).slice(0, 2).join('');
  return (
    <div className="field">
      <label htmlFor="badge">Badge (1 or 2 characters)</label>
      <input
        id="badge"
        className="inp"
        style={{ width: 96 }}
        maxLength={4}
        value={text}
        placeholder={fallback}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          if (!clean) setText(value);
          else if (clean !== value) void onSave(clean);
          else setText(clean);
        }}
      />
      <div className="hint">Shown on the account tile in the sidebar.</div>
    </div>
  );
}
