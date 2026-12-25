import { useEffect, useMemo, useState } from 'react';
import type { MessageBody } from '../../../../shared/ipc';
import { personAddress } from '../../../../shared/personName';
import { Icon } from '../../components/Icon';
import { Banner, Button, IconButton, Skeleton } from '../../components/ui';
import { useApp } from '../../store/app';
import { useUi } from '../../store/ui';
import { useThemeState } from '../../lib/hooks';
import { useFileMode } from './fileMode';
import { call } from '../../lib/api';
import { buildSrcdoc, cidRefs, loadTrackerLib, sanitizeEmailHtml, trackerLibIfLoaded, type SanitizedHtml, type TrackerApi } from '../../lib/sanitize';
import { planBody, type RenderPlan } from '../../lib/emailTheme';
import type { ColorInfo } from './colorChoice';
import { foldQuotedHtml } from '../../lib/quotes';
import { HtmlFrame } from './HtmlFrame';
import { TextBody } from './TextBody';
import { MailNotice } from './Attachments';

// ---------- body ----------
function toDataUrl(type: string, data: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < data.length; i += 0x8000) {
    bin += String.fromCharCode(...data.subarray(i, i + 0x8000));
  }
  return `data:${type};base64,${btoa(bin)}`;
}

const EMPTY_CID: Record<string, string> = {};

export function BodyView({
  body,
  imagesLoaded,
  bannerDismissed,
  senderAddress,
  onLoadImages,
  onAlways,
  onDismiss,
  colorOverride,
  autoFallback,
  onAutoFallback,
  onColorInfo,
  onToggleColors,
  printRef,
  toggleLabel,
  notices = null,
  trackerNote = false,
}: {
  body: MessageBody;
  imagesLoaded: boolean;
  bannerDismissed: boolean;
  senderAddress: string | null;
  onLoadImages: () => void;
  onAlways: () => void;
  onDismiss: () => void;
  colorOverride: 'original' | 'dark' | null;
  autoFallback: boolean;
  onAutoFallback: () => void;
  onColorInfo: (info: ColorInfo | null) => void;
  onToggleColors: (() => void) | null;
  printRef: React.MutableRefObject<() => string | undefined | null>;
  toggleLabel: { label: string; icon: 'sun' | 'moon' } | null;
  /** Lines under the images banner: "You unsubscribed...", "You muted...". */
  notices?: React.ReactNode;
  /** Show the "Blocked N trackers" line (not for Sent and Drafts). */
  trackerNote?: boolean;
}) {
  const file = useFileMode();
  const darkTheme = useThemeState((s) => s.dark);
  const textSize = useApp((s) => s.settings?.mailTextSize ?? 14);
  const showTrackerNotice = useApp((s) => s.settings?.showTrackerNotice ?? true);
  const remoteImages = useApp((s) => s.settings?.remoteImages ?? 'block');
  // The tracker list loads the first time an HTML message opens (DESIGN-SPEC 3.13.7). Until then the message waits a moment.
  const [trk, setTrk] = useState<TrackerApi | null>(trackerLibIfLoaded);
  useEffect(() => {
    if (trk || !body.html) return;
    let alive = true;
    void loadTrackerLib().then((lib) => alive && setTrk(lib));
    return () => {
      alive = false;
    };
  }, [trk, body.html]);
  const emailDarkMode = useUi((s) => s.emailDarkMode);
  const refs = useMemo(() => (body.html ? cidRefs(body.html) : []), [body.html]);
  const [fetched, setFetched] = useState<{ body: MessageBody; map: Record<string, string> } | null>(null);
  const cidReady = refs.length === 0 || fetched?.body === body;
  const cid = refs.length === 0 || !fetched ? EMPTY_CID : fetched.map;

  // Fetch small inline images referenced with cid: (max 2 MB each).
  useEffect(() => {
    if (refs.length === 0) return;
    let alive = true;
    const byCid = new Map(
      body.attachments.filter((a) => a.contentId).map((a) => [a.contentId!.replace(/^<|>$/g, '').toLowerCase(), a]),
    );
    void Promise.all(
      refs.map(async (r) => {
        const att = byCid.get(r);
        if (!att || att.size > 2 * 1024 * 1024) return null;
        try {
          const res = file
            ? await call('eml.cidData', { token: file.token, contentId: att.contentId! })
            : await call('attachments.cidData', { messageId: body.id, contentId: att.contentId! });
          if (!res || res.data.length > 2 * 1024 * 1024) return null;
          return [r, toDataUrl(res.contentType, res.data)] as const;
        } catch {
          return null;
        }
      }),
    ).then((pairs) => {
      if (!alive) return;
      setFetched({ body, map: Object.fromEntries(pairs.filter((p): p is readonly [string, string] => p !== null)) });
    });
    return () => {
      alive = false;
    };
  }, [body, refs, file]);

  const sanitized: SanitizedHtml | null = useMemo(
    () => (body.html && cidReady && trk ? sanitizeEmailHtml(body.html, cid, trk) : null),
    [body.html, cid, cidReady, trk],
  );

  const imagesOn = imagesLoaded;
  const plan: RenderPlan | null = useMemo(
    () =>
      sanitized
        ? planBody(
            {
              html: imagesOn ? sanitized.allowed : sanitized.blocked,
              kind: sanitized.classification.kind,
              darkAware: sanitized.darkAware,
            },
            { dark: darkTheme, setting: emailDarkMode, override: colorOverride, autoFallback },
          )
        : null,
    [sanitized, imagesOn, darkTheme, emailDarkMode, colorOverride, autoFallback],
  );
  // Quoted parts of replies sit behind a "..." button (DESIGN-SPEC 3.6, 3.10.4).
  const frameHtml = useMemo(
    () =>
      plan
        ? buildSrcdoc(foldQuotedHtml(plan.html).html, imagesLoaded, { css: plan.css, scheme: plan.scheme, bodyPadding: plan.bodyPadding })
        : '',
    [plan, imagesLoaded],
  );
  const verifiedSender = body.senderAuth === 'verified' ? (body.header.from?.address.split('@').pop() ?? null) : null;
  // Print always uses the light variant, never the dark-theme transform.
  useEffect(() => {
    printRef.current = () => {
      if (body.truncated) return undefined;
      if (!body.html) return undefined;
      if (!sanitized) return null;
      return imagesLoaded ? sanitized.allowed : sanitized.blocked;
    };
  }, [printRef, body, sanitized, imagesLoaded]);
  const designedInDark = !!plan && darkTheme && plan.kind === 'designed';
  const colorsDark = !!plan && (plan.variant === 'transform' || plan.variant === 'darkaware');
  // Simple mail gets the choice too, unless Settings already keep every mail on a light background.
  const simpleInDark = !!plan && darkTheme && plan.kind === 'simple' && emailDarkMode !== 'light';
  const simpleDark = plan?.variant === 'simple';
  useEffect(() => {
    onColorInfo(
      designedInDark ? { dark: colorsDark, kind: 'designed' } : simpleInDark ? { dark: simpleDark, kind: 'simple' } : null,
    );
  }, [designedInDark, colorsDark, simpleInDark, simpleDark, onColorInfo]);

  if (body.truncated) {
    return (
      <>
        <div style={{ marginTop: 16 }}>
          <Banner tone="warning">
            This message is too large to show here (over 25 MB). You can still open its attachments.
          </Banner>
        </div>
        {notices}
      </>
    );
  }

  const showBanner = !!sanitized?.hasRemote && !imagesLoaded && !bannerDismissed;
  // The sender is on the "always load" list, but the mail server says the message is not from them.
  const heldBack = !!body.imagesHeldBack && !!senderAddress && remoteImages === 'allowKnownSenders';
  const trackerText = trk && trackerNote && showTrackerNotice && sanitized ? trk.trackerNoticeText(sanitized.trackers) : '';
  const trackerLine = trackerText ? (
    <span className="rtxt" title={sanitized!.trackers.domains.join(', ') || undefined}>
      {trackerText}
    </span>
  ) : null;
  return (
    <>
      {showBanner ? (
        <div className="rbanner" role="status">
          <span className="ic"><Icon name="info" size={20} /></span>
          <div style={{ flex: 1 }}>
            <div>
              {heldBack
                ? `This message may not really be from ${personAddress(senderAddress)}, so its images did not load by themselves.`
                : 'Images in this message are blocked to protect your privacy.'}
            </div>
            <div className="acts">
              <Button size="sm" variant="primary" onClick={onLoadImages}>Load images</Button>
              {senderAddress && !heldBack ? (
                <button type="button" className="link" onClick={onAlways}>
                  Always load from {personAddress(senderAddress)}
                </button>
              ) : null}
            </div>
            {trackerLine ? (
              <div className="trk">
                <Icon name="shield" />
                {trackerLine}
              </div>
            ) : null}
          </div>
          <IconButton icon="x" label="Dismiss" size="sm" onClick={onDismiss} />
        </div>
      ) : trackerLine ? (
        <div className="rnotice">
          <Icon name="shield" />
          {trackerLine}
        </div>
      ) : null}
      {body.notice ? <MailNotice body={body} /> : null}
      {notices}
      <div className="mbody">
        {body.html ? (
          plan ? (
            <>
              {toggleLabel && onToggleColors ? (
                <div className="mtoggle">
                  <button type="button" onClick={onToggleColors}>
                    <Icon name={toggleLabel.icon} size={16} />
                    {toggleLabel.label}
                  </button>
                </div>
              ) : null}
              <HtmlFrame
                html={frameHtml}
                plan={plan}
                verifiedSender={verifiedSender}
                onReject={onAutoFallback}
              />
            </>
          ) : (
            <Skeleton h={120} />
          )
        ) : body.text ? (
          <TextBody text={body.text} />
        ) : (
          <p style={{ color: 'var(--t3)', fontSize: textSize, lineHeight: 1.5 }}>(This message has no text.)</p>
        )}
      </div>
    </>
  );
}
