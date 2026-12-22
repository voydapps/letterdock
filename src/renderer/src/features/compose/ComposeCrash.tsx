// What the compose window shows when its screen breaks: the text, saved to Drafts if possible,
// and ready to copy.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../../components/ui';
import { asAppError, call } from '../../lib/api';
import { rescueText, rescuedCompose } from '../../lib/composeRescue';
import { CLOSE_SAVE_TIMEOUT_MS, withTimeout } from '../../lib/draftSaver';

type Saved = { state: 'saving' } | { state: 'saved' } | { state: 'failed'; reason: string };

export function ComposeCrash() {
  const [record] = useState(rescuedCompose);
  const worthSaving = record?.worthSaving ?? false;
  const [saved, setSaved] = useState<Saved>({ state: 'saving' });
  const [copied, setCopied] = useState<string | null>(null);
  const [text] = useState(() => (record ? rescueText(record) : ''));
  const area = useRef<HTMLTextAreaElement>(null);
  const letGo = useRef(false);
  const started = useRef(false);

  const save = useCallback(async () => {
    if (!record?.worthSaving) return;
    setSaved({ state: 'saving' });
    try {
      // An older write still running must end first, or it could land after this one.
      await withTimeout(record.idle(), CLOSE_SAVE_TIMEOUT_MS);
      const r = await withTimeout(call('compose.saveDraft', record.req), CLOSE_SAVE_TIMEOUT_MS);
      setSaved(
        r === 'timeout'
          ? { state: 'failed', reason: 'Saving is taking too long.' }
          : { state: 'saved' },
      );
    } catch (e) {
      setSaved({ state: 'failed', reason: asAppError(e).message });
    }
  }, [record]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void save();
  }, [save]);

  const unsaved = worthSaving && saved.state !== 'saved';
  useEffect(() => {
    const onUnload = (e: BeforeUnloadEvent) => {
      if (!unsaved || letGo.current) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [unsaved]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied('Copied.');
    } catch {
      area.current?.select();
      setCopied(
        document.execCommand('copy') ? 'Copied.' : 'Press Ctrl+C to copy the selected text.',
      );
    }
  };

  const close = () => {
    letGo.current = true;
    window.close();
  };

  return (
    <div className="app cmp">
      <header className="titlebar ctitle">
        <b>Message</b>
      </header>
      <div className="crescue">
        <div role="alert">
          <h2>Something went wrong</h2>
          <p>
            {record
              ? 'The message screen stopped working. Your text is below.'
              : 'The message could not be shown.'}
          </p>
        </div>
        {worthSaving ? (
          <p role="status" className={saved.state === 'failed' ? 'bad' : ''}>
            {saved.state === 'saving'
              ? 'Saving to Drafts...'
              : saved.state === 'saved'
                ? 'Saved to Drafts.'
                : `This draft could not be saved. ${saved.reason}`}
          </p>
        ) : null}
        {record ? <textarea ref={area} readOnly aria-label="Your message" value={text} /> : null}
        <div className="acts">
          <span role="status">{copied}</span>
          <Button onClick={close}>{unsaved ? 'Close without saving' : 'Close'}</Button>
          {saved.state === 'failed' ? <Button onClick={() => void save()}>Try again</Button> : null}
          {record ? (
            <Button variant="primary" onClick={() => void copy()}>
              Copy my text
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
