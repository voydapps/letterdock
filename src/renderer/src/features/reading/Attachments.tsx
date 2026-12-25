import { useState } from 'react';
import type { AttachmentInfo, MessageBody } from '../../../../shared/ipc';
import { displayFileName, fileRisk } from '../../../../shared/fileName';
import { windowsExtension } from '../../../../shared/attachmentTypes';
import { canPreview, previewKind } from '../../../../shared/previewTypes';
import { Icon } from '../../components/Icon';
import { MiddleEllipsis } from '../../components/MiddleEllipsis';
import { Banner, Button, IconButton, openMenuAt, useMenu } from '../../components/ui';
import { useFileMode } from './fileMode';
import { call } from '../../lib/api';
import { fileKind, fileSize } from '../../lib/format';
import { reportActionError, toast, toastError } from '../../store/toasts';
import { copyText } from '../../lib/clipboard';
import { openPreview } from '../../store/preview';
import { SourceDialog } from './ReadingPane';

// ---------- attachments ----------
/** `sender`: the name for the bar of the preview; none in a .eml window. */
export function Attachments({ list, sender = null }: { list: AttachmentInfo[]; sender?: string | null }) {
  const file = useFileMode();
  if (list.length === 0) return null;
  const saveAll = async () => {
    if (file) {
      try {
        const r = await call('eml.saveAllAttachments', { token: file.token });
        if (r.saved > 0) toast(r.saved === 1 ? 'Saved 1 attachment.' : `Saved ${r.saved} attachments.`);
      } catch (e) {
        reportActionError(e);
      }
      return;
    }
    for (const a of list) {
      try {
        const r = await call('attachments.saveAs', { attachmentId: a.id });
        if (!r.saved) break;
      } catch (e) {
        reportActionError(e);
        break;
      }
    }
  };
  return (
    <div className="atts">
      <h4>
        ATTACHMENTS ({list.length})
        <button type="button" className="link" onClick={() => void saveAll()}>
          Save all
        </button>
      </h4>
      <div className="achips">
        {list.map((a) => (
          <AttachmentChip key={a.id} a={a} sender={sender} />
        ))}
      </div>
    </div>
  );
}

function AttachmentChip({ a, sender }: { a: AttachmentInfo; sender: string | null }) {
  const file = useFileMode();
  const [busy, setBusy] = useState(false);
  const name = displayFileName(a.filename ?? '') || 'attachment';
  const kind = fileKind(a.filename, a.contentType);
  // Only for the icon and the label: main decides again, from the real file, before anything opens.
  const risky = fileRisk(name) === 'warn';
  const open = async () => {
    setBusy(true);
    try {
      await call('attachments.open', { attachmentId: a.id });
    } catch (e) {
      reportActionError(e);
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    setBusy(true);
    try {
      if (file) await call('eml.saveAttachment', { token: file.token, attachmentId: a.id });
      else await call('attachments.saveAs', { attachmentId: a.id });
    } catch (e) {
      reportActionError(e);
    } finally {
      setBusy(false);
    }
  };
  // A picture or a PDF is shown inside Letterdock (3.17.5); main decides again from the real file.
  const shows = canPreview(a.filename);
  const show = () => openPreview(a, { sender, token: file?.token ?? null });
  // A file message never runs its attachments: Save only (DESIGN-SPEC 3.14.5).
  const items = () => [
    ...(shows ? [{ label: 'Show', icon: 'eye' as const, onSelect: show }] : []),
    ...(file ? [] : [{ label: shows ? 'Open in another program' : 'Open', ...(shows ? { icon: 'open-ext' as const } : {}), onSelect: () => void open() }]),
    { label: 'Save as...', ...(shows ? { icon: 'save' as const } : {}), onSelect: () => void save() },
    {
      label: 'Copy file name',
      ...(shows ? { icon: 'copy' as const } : {}),
      onSelect: () => void copyText(name).then((ok) => (ok ? toast('File name copied.') : toastError('Could not copy.'))),
    },
  ];
  const label = shows
    ? `Show ${name}, ${previewKind(a.filename) === 'picture' ? 'picture' : 'PDF'}, ${fileSize(a.size)}`
    : `${file ? 'Save' : 'Open'} ${name}, ${fileSize(a.size)}${risky ? ', this type of file can harm your PC' : ''}`;
  return (
    <div
      className="achip"
      onContextMenu={(e) => {
        e.preventDefault();
        useMenu.getState().open(e.clientX, e.clientY, items());
      }}
    >
      <button
        type="button"
        className={`achip-main ${shows ? 'shows' : ''}`}
        data-att={a.id}
        title={shows ? `Show ${name} here` : undefined}
        onClick={() => (shows ? show() : void (file ? save() : open()))}
        aria-label={label}
      >
        <span className={`ft ${risky ? 'risk' : kind.cls}`}>
          {busy ? <i className="spin" /> : risky ? <Icon name="warn" /> : kind.label}
          {shows ? <Icon name="eye" className="peek" /> : null}
        </span>
        <span className="tx">
          <div className="n" title={shows ? undefined : name}><MiddleEllipsis text={name} tail={Math.min(12, windowsExtension(name).length + 4)} /></div>
          <div className="z">{fileSize(a.size)}</div>
        </span>
      </button>
      <IconButton
        icon="more"
        label={`More for ${name}`}
        size="sm"
        onClick={(e) => openMenuAt(e.currentTarget, items())}
      />
    </div>
  );
}

/** Over a message that could not be read completely, or could not be saved (MessageBody.notice). */
export function MailNotice({ body }: { body: MessageBody }) {
  const [source, setSource] = useState(false);
  const incomplete = body.notice === 'incomplete';
  return (
    <div style={{ marginTop: 16 }}>
      <Banner
        tone="warning"
        actions={incomplete ? <Button size="sm" onClick={() => setSource(true)}>View source</Button> : undefined}
      >
        {incomplete
          ? 'This message could not be shown completely.'
          : 'Your disk is full, so this message could not be saved. Its attachments may be missing. Free some space, then open the message again.'}
      </Banner>
      {source ? <SourceDialog id={body.id} onClose={() => setSource(false)} /> : null}
    </div>
  );
}
