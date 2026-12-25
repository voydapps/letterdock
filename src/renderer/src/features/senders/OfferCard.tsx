// The quiet offer after the third deleted mail that was never opened (DESIGN-SPEC 0.8 C4). It never
// takes the focus, and part of the main bundle: it is only a few lines.
import { useEffect, useState } from 'react';
import { personAddress, personName } from '../../../../shared/personName';
import { IconButton } from '../../components/ui';
import { cleanUpSender, useCleanup, type CleanupOffer } from '../../store/cleanup';
import { useApp } from '../../store/app';
import { useUi } from '../../store/ui';
import { reportActionError } from '../../store/toasts';

export const OFFER_MS = 30_000;
const OFF_MS = 6_000;

/** True while there is a card to show: never beside a dialog. */
export function useOfferOpen(): boolean {
  const offer = useCleanup((s) => s.offer !== null);
  const dialog = useCleanup((s) => s.dialog !== null);
  return offer && !dialog;
}

export function OfferCard() {
  const offer = useCleanup((s) => s.offer);
  const dialog = useCleanup((s) => s.dialog !== null);
  // Each offer starts fresh (timer, "offers are off").
  return offer && !dialog ? <Card key={offer.address} offer={offer} /> : null;
}

function Card({ offer }: { offer: CleanupOffer }) {
  const [off, setOff] = useState(false);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const close = () => useCleanup.getState().setOffer(null);
  const name = personName(offer);

  useEffect(() => {
    if (!off && (hover || focus)) return;
    const h = setTimeout(close, off ? OFF_MS : OFFER_MS);
    return () => clearTimeout(h);
  }, [off, hover, focus]);
  // Another view: the moment has passed.
  useEffect(
    () => useUi.subscribe((s, p) => (s.view !== p.view || s.page !== p.page) && close()),
    [],
  );

  return (
    <div
      className="toast offer"
      role="region"
      aria-label="Messages and offers"
      tabIndex={-1}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setFocus(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocus(false);
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        close();
        document.querySelector<HTMLElement>('#pane-list [role=listbox]')?.focus();
      }}
    >
      {off ? (
        <span className="tx" role="status">
          Offers are off. You can turn them on in Settings &gt; Mail.
        </span>
      ) : (
        <>
          <div className="offer-top">
            <span className="tx" role="status">
              <b title={personAddress(offer.address)}>
                You deleted {offer.count} messages from {name}
              </b>
              <span> without opening them.</span>
              <span className="sr-only"> Clean up is available.</span>
            </span>
            <IconButton icon="x" label="Close" size="xs" onClick={close} />
          </div>
          <div className="offer-actions">
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                close();
                cleanUpSender(offer.address, offer.name, 'trash');
              }}
            >
              Clean up...
            </button>
            <button
              type="button"
              className="link"
              onClick={() => {
                setOff(true);
                useApp.getState().updateSettings({ offerCleanup: false }).catch(reportActionError);
              }}
            >
              Turn off these offers
            </button>
          </div>
        </>
      )}
    </div>
  );
}
