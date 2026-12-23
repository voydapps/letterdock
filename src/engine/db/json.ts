// JSON kept in database columns of the Outbox, the scheduled messages, drafts and rules. Every read goes
// through parseColumn(): a damaged value gives null (never an exception, never a half-valid object), and
// the caller sets that one row aside.
import { z } from 'zod';
import type { RuleCondition, SendReq } from '../../shared/ipc';
import type { OutboxMeta } from '../smtp/composeService';
import type { UndoItem } from './repos/rulesRepo';

/** The checked value of a JSON column, or null when it is missing, not JSON, or has another shape. */
export function parseColumn<T>(schema: z.ZodType<T, unknown>, text: string | null | undefined): T | null {
  if (!text) return null;
  try {
    const r = schema.safeParse(JSON.parse(text));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

const address = z
  .object({ name: z.string().nullish(), address: z.string() })
  .transform((a) => (a.name ? { name: a.name, address: a.address } : { address: a.address }));

export const addressList = z.array(address);

/** `draft_state.content_json`: what the editor held. */
export const draftContent: z.ZodType<SendReq, unknown> = z.object({
  draftId: z.string().min(1),
  accountId: z.string().min(1),
  to: addressList,
  cc: addressList,
  bcc: addressList,
  subject: z.string(),
  html: z.string(),
  attachmentTokens: z.array(z.string()),
});

/** `outbox.meta_json` and `scheduled_send.meta_json`. */
export const outboxMeta: z.ZodType<OutboxMeta, unknown> = z.object({
  scheduledId: z.number().int().optional(),
  req: draftContent,
  mode: z.enum(['new', 'reply', 'replyAll', 'forward']),
  sourceMessageId: z.number().int().nullable(),
  sourceKey: z.string().nullish(),
  messageId: z.string().min(1),
  inReplyTo: z.string().nullable(),
  references: z.string().nullable(),
});

/** Only the link to the schedule: also readable when the rest of the row is damaged. */
export const outboxLink = z.object({ scheduledId: z.number().int().optional() });

/** `rules.conditions_json`. One bad condition makes the whole rule unusable: leaving it out would match more mail. */
export const ruleConditions: z.ZodType<RuleCondition[], unknown> = z
  .array(
    z.object({
      field: z.enum(['from', 'toCc', 'subject', 'hasAttachment']),
      value: z.string().optional(),
    }),
  )
  .min(1);

/** `rule_activity.undo_json`. */
export const ruleUndo: z.ZodType<UndoItem[], unknown> = z.array(
  z.object({
    id: z.number().int(),
    key: z.string().optional(),
    fromFolderId: z.number().int(),
    movedToFolderId: z.number().int().nullable(),
    readChanged: z.boolean(),
    flagChanged: z.boolean(),
  }),
);
