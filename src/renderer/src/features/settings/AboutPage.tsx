import { useEffect, useState } from 'react';
import { Button } from '../../components/ui';
import { call } from '../../lib/api';
import { reportActionError, toast, toastError } from '../../store/toasts';
import { copyText } from '../../lib/clipboard';
import { Setting } from './common';

// ---------- About ----------
export function About() {
  const [info, setInfo] = useState<{ version: string; dbPath: string; electron: string } | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    call('app.info').then(setInfo).catch(() => undefined);
  }, []);
  return (
    <>
      <h1>About</h1>
      <p className="lead">Letterdock is a free, open-source email client for Windows. Unlimited accounts. Your mail stays on your PC.</p>
      <Setting id="version">
        {info ? (
          <dl className="rdetails" style={{ fontSize: 13 }}>
            <dt>Version</dt><dd>{info.version}</dd>
            <dt>Electron</dt><dd>{info.electron}</dd>
            <dt>Data file</dt>
            <dd>
              <span className="copy-row">
                <span style={{ fontFamily: 'var(--mono)', overflowWrap: 'anywhere' }}>{info.dbPath}</span>
                <Button
                  size="sm"
                  icon={copied ? 'check' : 'copy'}
                  aria-label="Copy the data file path"
                  onClick={() => {
                    void copyText(info.dbPath).then((ok) => {
                      if (!ok) return toastError('Could not copy.');
                      setCopied(true);
                      setTimeout(() => setCopied(false), 2000);
                      toast('Path copied.');
                    });
                  }}
                >
                  {copied ? 'Copied' : 'Copy'}
                </Button>
              </span>
            </dd>
          </dl>
        ) : null}
      </Setting>
      <p style={{ marginTop: 16, fontSize: 13 }}>
        Letterdock is made by voyd.{' '}
        <a href="https://github.com/voydapps/letterdock" target="_blank" rel="noreferrer">Source code and issues</a>
        {' · '}
        <a href="https://voydapps.github.io/letterdock/" target="_blank" rel="noreferrer">Website</a>
      </p>
      <Setting id="about-logs">
        <Button onClick={() => void call('app.openLogs').catch((e) => reportActionError(e))}>Open log folder</Button>
      </Setting>
    </>
  );
}
