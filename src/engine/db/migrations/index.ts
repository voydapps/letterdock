import init from './001_init.sql?raw';
import m2m3 from './002_m2_m3.sql?raw';
import snippetChecked from './003_snippet_checked.sql?raw';
import resetHeaderSnippets from './004_reset_header_snippets.sql?raw';
import contacts from './005_contacts.sql?raw';
import localDrafts from './006_local_drafts.sql?raw';
import conversations from './007_conversations.sql?raw';
import scheduledSend from './008_scheduled_send.sql?raw';
import rules from './009_rules.sql?raw';
import uniqueIdsResume from './010_unique_ids_resume.sql?raw';
import rawSource from './011_raw_source.sql?raw';
import draftTombstone from './012_draft_tombstone.sql?raw';
import lightFeatures from './013_light_features.sql?raw';
import accountInUnified from './014_account_in_unified.sql?raw';
import forwardedFlag from './015_forwarded_flag.sql?raw';
import resetCodeSnippets from './016_reset_code_snippets.sql?raw';
import resetHtmlSnippets from './017_reset_html_snippets.sql?raw';
import resetUrlSnippets from './018_reset_url_snippets.sql?raw';
import bodyOpenedAt from './019_body_opened_at.sql?raw';
import sendOnce from './020_send_once.sql?raw';
import senders from './023_senders.sql?raw';

export interface Migration {
  version: number;
  sql: string;
}

/** Append new migrations here; never edit an applied one. */
export const MIGRATIONS: Migration[] = [
  { version: 1, sql: init },
  { version: 2, sql: m2m3 },
  { version: 3, sql: snippetChecked },
  { version: 4, sql: resetHeaderSnippets },
  { version: 5, sql: contacts },
  { version: 6, sql: localDrafts },
  { version: 7, sql: conversations },
  { version: 8, sql: scheduledSend },
  { version: 9, sql: rules },
  { version: 10, sql: uniqueIdsResume },
  { version: 11, sql: rawSource },
  { version: 12, sql: draftTombstone },
  { version: 13, sql: lightFeatures },
  { version: 14, sql: accountInUnified },
  { version: 15, sql: forwardedFlag },
  { version: 16, sql: resetCodeSnippets },
  { version: 17, sql: resetHtmlSnippets },
  { version: 18, sql: resetUrlSnippets },
  { version: 19, sql: bodyOpenedAt },
  { version: 20, sql: sendOnce },
  { version: 23, sql: senders }, // 021 and 022 are on another branch
];

/** The database version this app makes (`PRAGMA user_version`). */
export const LATEST_VERSION = Math.max(...MIGRATIONS.map((m) => m.version));
