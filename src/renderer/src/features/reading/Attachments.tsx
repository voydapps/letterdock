import { useState } from 'react';
import type { AttachmentInfo, MessageBody } from '../../../../shared/ipc';
import { displayFileName, fileRisk } from '../../../../shared/fileName';
import { windowsExtension } from '../../../../shared/attachmentTypes';
import { Icon } from '../../components/Icon';
import { MiddleEllipsis } from '../../components/MiddleEllipsis';
import { Banner, Button, IconButton, openMenuAt, useMenu } from '../../components/ui';
import { useFileMode } from './fileMode';
import { call } from '../../lib/api';
import { fileKind, fileSize } from '../../lib/format';
import { reportActionError, toast, toastError } from '../../store/toasts';
import { copyText } from '../../lib/clipboard';
import { SourceDialog } from './ReadingPane';

// ---------- attachments ----------
export function Attachments({ list }: { list: AttachmentInfo[] }) {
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
          <AttachmentChip key={a.id} a={a} />
        ))}
      </div>
    </div>
  );
}

function AttachmentChip({ a }: { a: AttachmentInfo }) {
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
  // A file message never runs its attachments: Save only (DESIGN-SPEC 3.14.5).
  const items = () => [
    ...(file ? [] : [{ label: 'Open', onSelect: () => void open() }]),
    { label: 'Save as...', onSelect: () => void save() },
    {
      label: 'Copy file name',
      onSelect: () => void copyText(name).then((ok) => (ok ? toast('File name copied.') : toastError('Could not copy.'))),
    },
  ];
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
        style={{ display: 'flex', alignItems: 'center', gap: 10, flex: 1, minWidth: 0, textAlign: 'left', height: '100%' }}
        onClick={() => void (file ? save() : open())}
        aria-label={`${file ? 'Save' : 'Open'} ${name}, ${fileSize(a.size)}${risky ? ', this type of file can harm your PC' : ''}`}
      >
        <span className={`ft ${risky ? 'risk' : kind.cls}`}>
          {busy ? <i className="spin" /> : risky ? <Icon name="warn" /> : kind.label}
        </span>
        <span className="tx">
          <div className="n" title={name}><MiddleEllipsis text={name} tail={Math.min(12, windowsExtension(name).length + 4)} /></div>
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
