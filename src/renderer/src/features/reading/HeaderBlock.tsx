import type { Account, MessageBody, MessageHeader } from '../../../../shared/ipc';
import { personAddress } from '../../../../shared/personName';
import { AccountBadge, Initials } from '../../components/ui';
import { fullDate, senderName } from '../../lib/format';
import { canMakeRuleFrom } from '../rules/ruleActions';
import { AddressButton, AddressLinks } from '../../components/ContactPopover';
import { UnsubscribeButton, type UnsubscribeState } from './notices';

export function HeaderBlock({
  header,
  body,
  account,
  folderName,
  color,
  details,
  onToggle,
  unsub,
}: {
  header: MessageHeader;
  unsub: UnsubscribeState | null;
  body: MessageBody | null;
  account: Account | undefined;
  folderName: string;
  color: string;
  details: boolean;
  onToggle: () => void;
}) {
  const from = header.from;
  const name = senderName(from);
  const address = from ? personAddress(from.address) : '';
  const allowRule = canMakeRuleFrom(header);
  return (
    <div className="rhead">
      <Initials name={from ? name : ''} className="lg" />
      <div className="who">
        <div>
          {from ? (
            <AddressButton address={from} accountId={header.accountId} allowRule={allowRule}>
              <span className="nm">{name}</span>
              {name !== address ? <span className="ad"> &lt;{address}&gt;</span> : null}
            </AddressButton>
          ) : (
            <span className="nm">{name}</span>
          )}
        </div>
        <div className="cap">
          To: {header.to.length ? <AddressLinks list={header.to} max={3} accountId={header.accountId} allowRule={allowRule} /> : '(no recipients)'} &nbsp;
          <button type="button" className="link plain" aria-expanded={details} onClick={onToggle}>
            {details ? 'Hide details' : 'Details'}
          </button>
        </div>
        {details ? (
          <dl className="rdetails">
            <dt>From</dt>
            <dd>{from ? <AddressLinks list={[from]} full accountId={header.accountId} allowRule={allowRule} /> : 'Unknown'}</dd>
            <dt>To</dt>
            <dd>{header.to.length ? <AddressLinks list={header.to} full accountId={header.accountId} allowRule={allowRule} /> : '-'}</dd>
            {header.cc.length ? (<><dt>Cc</dt><dd><AddressLinks list={header.cc} full accountId={header.accountId} allowRule={allowRule} /></dd></>) : null}
            {body && body.bcc.length ? (<><dt>Bcc</dt><dd><AddressLinks list={body.bcc} full accountId={header.accountId} allowRule={allowRule} /></dd></>) : null}
            {body && body.replyTo.length ? (<><dt>Reply-To</dt><dd><AddressLinks list={body.replyTo} full accountId={header.accountId} allowRule={allowRule} /></dd></>) : null}
            <dt>Date</dt>
            <dd>{fullDate(header.date)}</dd>
          </dl>
        ) : null}
        {account ? (
          <div className="acct-row">
            <div className="acct-chip">
              <AccountBadge color={color} name={account.displayName} letter={account.badge} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {account.displayName}{' '}
                {folderName ? <span style={{ color: 'var(--t3)' }}>&middot; {folderName}</span> : null}
              </span>
            </div>
            {unsub ? <UnsubscribeButton header={header} u={unsub} /> : null}
          </div>
        ) : null}
      </div>
      <div className="dt">
        {fullDate(header.date)}
      </div>
    </div>
  );
}
