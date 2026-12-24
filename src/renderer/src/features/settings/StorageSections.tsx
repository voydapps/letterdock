import { useEffect, useState } from 'react';
import type { AppSettings } from '../../../../shared/ipc';
import { Button, SelectField } from '../../components/ui';
import { useApp } from '../../store/app';
import { fileSize, megabytes } from '../../lib/format';
import { asAppError, call } from '../../lib/api';
import { toast, toastError } from '../../store/toasts';
import { Setting, useSetting } from './common';

const fmtBytes = fileSize;

// ---------- Storage ----------
export function Storage() {
  return (
    <>
      <h1>Storage</h1>
      <MailStorage />
      <ImageCache />
    </>
  );
}

function MailStorage() {
  const settings = useApp((s) => s.settings);
  const set = useSetting();
  if (!settings) return null;
  const sizes = [256, 512, 1024, 2048];
  if (!sizes.includes(settings.maxBodyCacheMB)) sizes.push(settings.maxBodyCacheMB);
  sizes.sort((a, b) => a - b);
  return (
    <>
      <h2>DOWNLOADED MAIL</h2>
      <Setting id="mail-cache-size">
        <SelectField
          label="Largest size of downloaded mail on this PC"
          value={String(settings.maxBodyCacheMB)}
          onChange={(e) => void set({ maxBodyCacheMB: Number(e.target.value) })}
          style={{ maxWidth: 260 }}
          help="Downloaded mail is removed from this PC, oldest opened first, when it passes this size. It downloads again when you open it."
        >
          {sizes.map((mb) => (
            <option key={mb} value={mb}>{megabytes(mb)}</option>
          ))}
        </SelectField>
      </Setting>
      <Setting id="prefetch">
        <SelectField
          label="Download new mail in the background"
          value={String(settings.prefetchDays)}
          onChange={(e) => void set({ prefetchDays: Number(e.target.value) as AppSettings['prefetchDays'] })}
          style={{ maxWidth: 260 }}
          helpId="prefetch-days-help"
          help="Mail in the Inbox and in Sent is downloaded ahead of time so it opens at once and can be searched without a connection. Uses space from the limit above."
        >
          <option value="0">Off</option>
          <option value="7">Last 7 days</option>
          <option value="30">Last 30 days</option>
          <option value="90">Last 90 days</option>
          <option value="-1">All mail</option>
        </SelectField>
      </Setting>
    </>
  );
}

function ImageCache() {
  const settings = useApp((s) => s.settings);
  const set = useSetting();
  const [info, setInfo] = useState<{ bytes: number; files: number } | null>(null);
  const [clearing, setClearing] = useState(false);
  const reload = () => {
    call('images.cacheInfo')
      .then(setInfo)
      .catch(() => setInfo(null));
  };
  useEffect(reload, []);
  if (!settings) return null;
  const sizes = [100, 250, 500, 1024];
  if (!sizes.includes(settings.imageCacheMaxMb)) sizes.push(settings.imageCacheMaxMb);
  const ageOpts = [7, 30, 90];
  if (!ageOpts.includes(settings.imageCacheMaxAgeDays)) ageOpts.push(settings.imageCacheMaxAgeDays);
  ageOpts.sort((a, b) => a - b);
  return (
    <>
      <h2>IMAGE CACHE</h2>
      <p className="hint set-lead">
        Images you load are saved on this PC, so they open faster next time. Images not viewed for{' '}
        {settings.imageCacheMaxAgeDays} days are removed automatically.
      </p>
      <p className="hint set-lead">
        {info ? `${fmtBytes(info.bytes)} used, ${info.files} ${info.files === 1 ? 'image' : 'images'}` : 'Size unknown'}
      </p>
      <Setting id="image-cache-size">
        <SelectField
          label="Largest size of the image cache"
          value={String(settings.imageCacheMaxMb)}
          onChange={(e) => void set({ imageCacheMaxMb: Number(e.target.value) })}
          style={{ maxWidth: 260 }}
        >
          {sizes.sort((a, b) => a - b).map((mb) => (
            <option key={mb} value={mb}>{megabytes(mb)}</option>
          ))}
        </SelectField>
      </Setting>
      <Setting id="image-cache-age">
        <SelectField
          label="Remove images not viewed for"
          value={String(settings.imageCacheMaxAgeDays)}
          onChange={(e) => void set({ imageCacheMaxAgeDays: Number(e.target.value) })}
          style={{ maxWidth: 260 }}
        >
          {ageOpts.map((d) => (
            <option key={d} value={d}>{d} days</option>
          ))}
        </SelectField>
      </Setting>
      <Setting id="clear-images">
        <Button
          loading={clearing}
          disabled={clearing}
          onClick={() => {
            setClearing(true);
            call('images.clearCache')
              .then(() => {
                toast('Cache cleared.');
                reload();
              })
              .catch((e) => toastError(asAppError(e).message))
              .finally(() => setClearing(false));
          }}
        >
          Clear image cache
        </Button>
      </Setting>
    </>
  );
}
