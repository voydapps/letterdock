import { useEffect, useRef, useState } from 'react';
import type { OAuthSettings } from '../../../../shared/ipc';
import { Icon } from '../../components/Icon';
import { Button, Checkbox, SelectField, TextField } from '../../components/ui';
import { useApp } from '../../store/app';
import { asAppError, call } from '../../lib/api';
import { reportActionError, toastError } from '../../store/toasts';
import { Setting, useSetting, useSavedFlag } from './common';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------- Advanced ----------
export function Advanced() {
  const oauth = useApp((s) => s.oauth);
  const settings = useApp((s) => s.settings);
  const set = useSetting();
  const [id, setId] = useState(oauth?.microsoft.clientIdOverride ?? '');
  const [tenant, setTenant] = useState(oauth?.microsoft.tenant ?? 'common');
  const [saved, flashSaved] = useSavedFlag();
  const first = useRef(true);

  const idErr = id && !GUID.test(id.trim()) ? 'This does not look like a full ID (36 characters, like xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).' : null;
  const tenantTrim = tenant.trim();
  const tenantErr = !tenantTrim
    ? 'Enter a tenant, like common.'
    : ['common', 'consumers', 'organizations'].includes(tenantTrim.toLowerCase()) ||
        GUID.test(tenantTrim) ||
        /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(tenantTrim)
      ? null
      : 'Use common, organizations, consumers, a tenant ID, or a domain like contoso.com.';

  // Save automatically (500 ms after the last edit) when valid.
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if ((id && idErr) || tenantErr) return;
    const h = setTimeout(() => {
      call('oauth.setSettings', { microsoft: { clientIdOverride: id.trim(), tenant: tenant.trim() } })
        .then((o: OAuthSettings) => {
          useApp.getState().setOAuth(o);
          flashSaved();
        })
        .catch((e) => toastError(asAppError(e).message));
    }, 500);
    return () => clearTimeout(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, tenant]);

  if (!oauth || !settings) return null;
  const usingBuiltIn = !oauth.microsoft.clientIdOverride && !!oauth.microsoft.builtInClientId;
  return (
    <>
      <h1>Advanced</h1>
      <p className="lead">Most people never need to change these.</p>
      <h2>MICROSOFT SIGN-IN KEY</h2>
      <p className="hint set-lead">
        Letterdock has its own key for &ldquo;Sign in with Microsoft&rdquo;. If you registered your own app, you can use its key instead. Your key stays on this PC.
      </p>
      {usingBuiltIn ? (
        <div style={{ marginBottom: 12 }}>
          <span className="chipsm">Using built-in key</span>
        </div>
      ) : null}
      {!oauth.microsoft.effectiveClientId ? (
        <div className="bad" style={{ marginBottom: 12 }}><Icon name="warn" />No key is set, so Microsoft sign-in will not work yet.</div>
      ) : null}
      <Setting id="microsoft-key">
        <TextField
          label="Application (client) ID"
          mono
          value={id}
          placeholder={oauth.microsoft.builtInClientId ?? 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'}
          onChange={(e) => setId(e.target.value)}
          error={idErr}
          hint={undefined}
        />
        {id && !idErr ? <div className="ok field-ok"><Icon name="check" />Looks good</div> : null}
      </Setting>
      <div className="set" data-setting="tenant" style={{ maxWidth: 260 }}>
        <SelectField
          label="Tenant"
          value={['common', 'consumers', 'organizations'].includes(tenant) ? tenant : 'custom'}
          onChange={(e) => setTenant(e.target.value === 'custom' ? '' : e.target.value)}
        >
          <option value="common">common</option>
          <option value="organizations">organizations</option>
          <option value="consumers">consumers</option>
          <option value="custom">Other (ID or domain)</option>
        </SelectField>
        {!['common', 'consumers', 'organizations'].includes(tenant) ? (
          <TextField label="Tenant ID or domain" mono value={tenant} onChange={(e) => setTenant(e.target.value)} error={tenantErr} />
        ) : null}
      </div>
      <div className="btn-row" style={{ marginTop: 8 }}>
        <Button onClick={() => { setId(''); setTenant('common'); }}>Reset to defaults</Button>
        <span className="saved" role="status" style={{ opacity: saved ? 1 : 0 }}><Icon name="check" />Saved</span>
      </div>
      <h2>LOGGING</h2>
      <Setting id="verbose-logs">
        <Checkbox checked={settings.verboseLogging} label="Write detailed logs (for troubleshooting)" onChange={(v) => void set({ verboseLogging: v })} />
      </Setting>
      <Setting id="log-folder">
        <Button onClick={() => void call('app.openLogs').catch((e) => reportActionError(e))}>Open log folder</Button>
      </Setting>
    </>
  );
}
