# Changelog

## 0.10.0 - 2026-12-26
<!-- hero: See pictures and PDF files without leaving Letterdock. -->
### New
- See pictures (PNG, JPEG, GIF, WebP) and PDF files from a message inside Letterdock. Click the file: you can zoom, turn, search in a PDF and go to the next file. "Save as" and "Open in another program" are still there.
- Nothing is downloaded before you click. The file is shown in a locked view without internet access, and a link in a PDF always asks first and shows where it goes.
- F1 opens the list of shortcuts, the same as Ctrl+/. Both also work after you clicked inside a message.

### Changed
- When a file cannot come along in a forward or a draft, Letterdock names it and stops the first Send. Before, the message could go out without it.
- Send waits for a file that is still being added, and then the message goes out by itself. Before, it could go out without the file. Closing the window waits too, or asks.
- The question before a file is opened always shows the real ending of its name.

### Fixed
- Text from tables no longer sticks together when you reply, forward, print or paste.
- Search finds more words in newsletters, also in mail you already have. This runs by itself in the background after the update.
- After a message was stored again, one of its files could be mixed up with a file of another message. This can no longer happen.
- Files are no longer lost when you forward your own draft, or when a draft comes back from Trash after some days.
- A message you just sent no longer comes back into Drafts when you close its window right after Send.
- A file dropped on the text of a new message is added once, not twice.
- "New message" to an address with a plus sign keeps the address.
- A message with endless nested HTML no longer blocks the app when you reply to it or print it.
- Hidden marks in a sender's name or a subject can no longer turn the text around. Hebrew, Arabic and Persian still read right.

## 0.9.1 - 2026-12-24
### Fixed
- The hidden preview line of many newsletters no longer shows up in the text when you reply or forward.

## 0.9.0 - 2026-12-24
<!-- hero: A clearer list, text in messages as big as you like, and fewer waits. -->
### New
- You can make the text in messages bigger or smaller, in Settings, Reading.
- You can search in Settings, and it is sorted into more pages: Reading, Writing, Privacy and Storage.
- You can use your Windows accent color (Settings, Appearance). Letterdock makes it darker or lighter where needed, so it stays easy to read.
- Press Shift+F10 or the Menu key to open the menu of a message.
- You can delete or archive a conversation that you opened from a search result.
- If Letterdock is closed during a "Select all", it says at the next start how many messages were moved and how many stayed.

### Changed
- The message list is easier to read, with the sender's initials in a circle.
- Sent and Drafts show who the message is for when conversations are on, and no longer look unread.
- A right-click on a message no longer opens it or marks it as read. While messages are ticked, a right-click on another one acts on that one only.
- Opening a message is faster, also after a short break, and no longer waits for work in the background.
- The buttons above a message line up with it, the new message window fits small sizes, and the focus outline shows only when you use the keyboard.
- In dark mode you can switch a simple message back to its original colors.
- "Select all" shows one number, the messages that are really moved. No clean-up offer comes after it or another big delete.
- A full disk and a damaged settings file are told in a notice that stays until you close it. The one about the disk goes away as soon as new mail can be saved.
- Ctrl+Z also works on the Senders page and in History.

### Fixed
- A full disk no longer closes Letterdock. Waiting changes go on by themselves when there is space again, snoozed mail that came back is marked as unread then, and a star, "read" or snooze is never done only by half.
- With a full disk, sending is safe: no message stays stuck in the Outbox after a restart, a sent scheduled message does not come back as failed, and "Send later" and "Cancel send" never lose a message or send it twice.
- A draft opens only once and is sent or scheduled only once. "Cancel send" keeps a newer draft of the same message, and no extra copy stays on the server.
- Passwords and settings stay safe when their file is in use, the disk is full or the power goes out. A setting changed right after the start no longer resets others.
- A lost connection no longer keeps you waiting for 90 seconds: opening, search and sync go on much sooner. "Send again" tells you when the Sent folder could not be checked.
- "Load older messages" no longer stops too early, also finds mail that was copied into the folder later, and needs much less data. Large drafts are saved on slow connections too.
- Pins, snoozes and stars stay with their message when the server refuses a move or renumbers a folder, and after Undo.
- Before a message is opened or deleted for good, Letterdock checks that it is the right one. A message without an ID no longer shows the text of another one, and mail you took out of Trash is safe from other mail programs.
- Folders the server refuses to rename or delete keep all their mail, and a new folder that just got mail can be deleted right away.
- On Gmail, a clean-up also removes the label Archive.
- The first new mail of a new account is announced, and "Save as" works however long you take to choose the folder.
- Letterdock closes within about 10 seconds, also when something hangs, and a slow start after an update is no longer shown as an error.

## 0.8.0 - 2026-12-24
<!-- hero: Clean up a sender in one go, select a whole folder, and undo what you did. -->
### New
- "Clean up this sender" moves all mail of a sender to Trash. You see the exact number first. Flagged, pinned and snoozed messages stay, and Sent, Drafts and Spam are never touched. It can also unsubscribe and look for older mail on the server.
- A Senders page shows who sends you the most, what you never open, and your newsletters. Clean up or unsubscribe from many at once.
- Choose what happens with new mail of a sender: always to Trash, keep only the newest, or to Trash after 3, 7 or 30 days. Your choices are listed in Automatic. They pause when you write to that person.
- History shows for 30 days what was cleaned up, with Undo.
- When you delete 3 unopened messages of one sender, Letterdock offers to clean up the rest, at most once a day. You can turn this off in Settings, Mail.
- Select all messages of a folder or a search, not only the ones on screen. Press Ctrl+A twice, or use the box above the list. Big actions show their progress, can be stopped, and have one Undo.

### Changed
- One Undo message that counts along, with "Undo all". Ctrl+Z goes back up to 20 steps, for 10 minutes instead of 1.
- Undo says what really came back, and what is still in Trash.
- After you delete the open message, you stay on the list. You can choose to open the next message in Settings.
- Mail that opens by itself is no longer marked as read.
- Delete is the first button and shows its word.
- Ticking messages is easier: the area is bigger, and you can drag over several.
- Letterdock asks before it deletes more than 100 messages. You can keep the flagged and pinned ones.

### Fixed
- Deleting a folder no longer deletes mail in it that you have not seen, or that could not be moved out first.
- If the server refused to move a message out of a folder while you deleted that folder or emptied Trash or Spam, the message could be deleted for good. It now stays.
- If you took a message out of Trash or Spam, emptied the folder and then moved the message again before the server had caught up, the message could be deleted for good. It is now safe.
- A message moved out of Trash or Spam into a folder could be deleted for good if you then deleted that folder and emptied Trash or Spam right after. It now stays.
- A new folder with the same name as a folder you just deleted could stay closed, or was not made on the server.
- A folder you just made could disappear until the next sync.
- After a mail server gave the messages in a folder new numbers, Undo could connect a message to the wrong one. Deleting it then removed another message.
- Pressing Delete twice quickly could delete a message for good instead of moving it to Trash.
- Empty Trash no longer deletes mail that came in after you pressed it, or that you had just taken out.
- One change that the mail server refuses for a while no longer holds up all the others.
- Folders that you create, rename or delete without a connection now end up right, also when you use a name again.
- The preview line in the mail list no longer shows codes such as `&zwnj;` or `&rsquo;`. You see the real text of the mail, and old previews are repaired by themselves.
- Two messages with the same ID are no longer mixed up.
- On mail servers that cannot move mail directly, a message no longer shows up twice while it is being moved.
- New mail is now announced on some mail servers where notifications never came.
- One message that the server cannot give out no longer stops a search on the server.

## 0.7.0 - 2026-12-23
<!-- hero: Finds emails it missed before, sends each email once, and repairs itself. -->
### New
- Letterdock finds messages that an earlier version missed and adds them quietly, with their own date. It keeps checking from time to time.
- If the mail database is damaged, Letterdock offers to repair it. Accounts, rules, drafts, pins, snoozes and scheduled mail are kept as far as they can be read. Your mail downloads again.
- Small backups on your PC of your accounts (without passwords), rules, contacts and draft texts.
- See where a link goes: point at it and the address appears at the bottom left. Letterdock asks before it opens a link that shows one website but goes to another.
- Safer attachments. Common files open with one click, Letterdock asks before it opens unknown files, and dangerous files can only be saved. Word and Excel open files from emails in Protected View.

### Changed
- Letterdock never sends a message twice by itself. If the connection breaks at the last moment, Letterdock checks your Sent folder instead of sending again. If it is still not sure, it asks you.
- Quitting waits for your open drafts and for messages that are still inside the "Undo send" time. Without a connection, Letterdock tells you and sends them next time.
- Ticking a box no longer opens a message or marks it as read. The message you are reading stays on screen, and actions apply to the ticked messages.
- After deleting, archiving or moving several messages, you stay at the same place in the list.
- Images from "always load" senders wait for your click when the message is clearly not from them.
- Recent mail in Sent now downloads in the background like new mail in the Inbox, so it opens at once.
- Accounts reconnect right after sleep, after unlocking the PC and when the network returns. Letterdock signs in to your mail server far less often.
- Newer built-in browser and libraries, with their security fixes.
- If you use Letterdock on more than one PC, update all of them. An older version can still replace newer draft text.

### Fixed
- A message you send now appears in the Sent folder by itself, usually within seconds, also with Gmail and Outlook. Before, it could appear only after the next sync.
- Opening a message no longer hangs for a long time on a lost connection.
- An email that arrived at the exact moment Letterdock was checking a folder could stay missing from the list. The same problem could overwrite a draft you had just changed on another PC.
- Mail could disappear from the list when the connection broke while a folder was being read.
- An account could stay disconnected for days after the mail server refused a correct password by mistake. Letterdock now keeps trying by itself.
- A quick network drop could leave an account offline until the next restart.
- Changes such as read, move or delete are no longer taken back when the server is slow.
- A message you are writing is no longer lost if it cannot be saved. The window stays open and asks what to do.
- "Undo send" keeps your text in Drafts, also if you just close the window.
- Attachments of older drafts are no longer deleted.
- A draft changed on another PC opens with the newest text.
- A single broken or hostile email can no longer freeze Letterdock. If the part that handles your mail stops answering, it restarts by itself.
- When your disk is full, new messages still open, and Letterdock tells you why they were not saved.
- When the mail server refuses a new message for a short time, it still comes in with its notification.
- "Undo send" keeps its waiting time when the clock of the PC is changed.
- Old notifications can no longer act on a different message.
- The preview line no longer changes to capital letters or picture code after you open a message.
- Messages written in Word and Outlook keep their fonts and spacing.
- Clickable pictures in newsletters work like normal links, and links in plain text no longer include the full stop or bracket after them.
- Pinned and snoozed messages stay pinned and snoozed when the mail server rebuilds a folder.
- Uninstalling also removes Letterdock's entries for email links, start at sign-in and notifications.

## 0.6.20 - 2026-10-24
<!-- hero: New mail downloads in the background, so it opens at once. -->
### New
- New mail is downloaded in the background, so it opens at once. Choose how far back in Settings, Mail. Pictures from the internet still load only when you allow them.
### Fixed
- Fixed a rare crash in the background part of Letterdock when older mail was loaded while an account was still downloading for the first time.

## 0.6.19 - 2026-10-19
### Fixed
- Letterdock's icons (next to the clock, in the title bar and in the Start menu and shortcuts) are sharp on screens with scaling above 100%.

## 0.6.18 - 2026-10-16
### Fixed
- In Unread, an email you open now stays in the list while you read it. It leaves the list when you move to another email.

## 0.6.17 - 2026-10-16
### Fixed
- The preview line no longer starts with a long web address (for example in Amazon emails). It shows the first real sentence instead.

## 0.6.16 - 2026-10-14
### Fixed
- Some emails (for example from PayPal) still showed HTML code in the preview line. New and existing previews now show the real text.

## 0.6.15 - 2026-10-14
### Fixed
- After you enter a new password for an account, Letterdock connects again right away and the 'sign in again' message goes away.
- The sign-in and change-password windows now say "Connecting..." until the account is really connected, instead of saying "connected" too early.

## 0.6.14 - 2026-10-13
### Changed
- Wide emails now use all the free width of the reading pane, so a whole table is shown when it fits. You only scroll sideways when the window is too narrow.

## 0.6.13 - 2026-10-12
### Fixed
- Very wide emails (for example account statements) were cut off on the right. You can now scroll them sideways.

## 0.6.12 - 2026-10-12
### Fixed
- Some newsletters showed code instead of text in the preview line of the message list. The preview now shows the real text, also for mail already downloaded.
- Tables in some emails (for example GitHub notifications) were squeezed so that words broke into one letter per line. They now keep their normal width.

## 0.6.11 - 2026-10-12
### New
- Replied and forwarded marks: a small arrow next to the date shows mail you replied to or forwarded, also from other apps.
### Changed
- The buttons on a message in the list (Delete, Archive, Flag, Mark as read) now show only while the mouse is over it, not on the selected message.

## 0.6.10 - 2026-10-12
### Fixed
- The unread number shows again on a Letterdock button that is pinned to the taskbar, and it is drawn at your screen's size, so it is sharp.

## 0.6.9 - 2026-10-12
### Fixed
- The unread number is now part of the Letterdock icon on the taskbar, drawn with a real font at your screen's size, so it is sharp. It also shows in Alt+Tab.

## 0.6.8 - 2026-10-11
### New
- The buttons on new-mail notifications (Mark as read, Archive, Delete) now have small icons.
- A "Show a test notification" button in Settings, Notifications. It shows a sample notification so you can see how the buttons and icons look. Its buttons do nothing to your mail.
### Fixed
- A notification no longer repeats the subject in the preview line, and long subjects are no longer cut in the middle of a word.

## 0.6.7 - 2026-10-11
### Fixed
- Mark as unread now stays on the message you are reading. Before, it was marked read again after a moment.

## 0.6.6 - 2026-10-11
### New
- Unread count on the taskbar: the Letterdock button now shows a red number with your unread mail, and the tray icon gets a red dot. You can turn each one off in Settings, Notifications.
- Hide an account from All inboxes: right-click the account, or use its settings. Its mail stays in its own folders, and it does not count in the unread badge or send notifications.

## 0.6.5 - 2026-10-11
### Fixed
- Mail that comes back from snooze now sits in one "Back from snooze" group at the top of your list. Before, it could split the "Today" group in two, so hiding "Today" hid only part of it. This also works with conversations and in the Unread view.
- If you start Letterdock with several .eml files and more than one cannot be opened, one window now lists every file with its reason. Before, only the first problem was shown.
- Reopening .eml files after Letterdock restarts its mail engine no longer lets more than 15 windows stay open.
- The shortcut list now calls Ctrl+O "Open .eml file", like the command box.

## 0.6.4 - 2026-10-11
### New
- Open .eml files: double-click a saved message, use Open with, or drag it onto Letterdock. Letterdock now appears in Windows Default apps for .eml; it never makes itself the default.
### Fixed
- No more white frame around a message when its window opens.
- Replies and forwards no longer quote the web addresses of hidden pictures. Headings also keep their capital letters.

## 0.6.2 - 2026-10-11
### New
- Delete button on the Windows notification for one new message. It moves the message to Trash. It is hidden when notifications show New mail only.

## 0.6.1 - 2026-10-11
### Fixed
- Manage quick replies, in the new email window, now opens Settings right at the Quick replies section.
- Mail that comes back from snooze now has its own group, Back from snooze, at the top of the list. It no longer pulls other emails with it.

## 0.6.0 - 2026-10-11
### New
- Unsubscribe: mailing-list mail now has an Unsubscribe button. It shows only when Letterdock can check that the sender is real. It never runs by itself. It asks you before it sends an email or opens a web page, and it remembers the lists you left.
- Snooze: hide a message until later (a toolbar button, or the H key). It comes back unread, at the top of your inbox. Snooze works on this PC only.
- Notification buttons: Mark as read and Archive on the Windows notification for one new message. You can turn them off in Settings, Notifications.
- Quick replies: save text you write often and add it from the Quick replies button when you write a message. Up to 50.
- Command box: press Ctrl+K, then type a folder or a command.
- Pin a message to the top of a folder (up to 10 per folder).
- Mute a conversation: new replies go straight to Archive without a notification.
- Tracker notice: Letterdock tells you when a message has known tracking pictures. They stay blocked, even after you allow pictures.
- A notification tells you when snoozed mail comes back. You can turn it off in Settings.
### Faster
- Search is much faster on big mailboxes. In our test with 50,000 emails it went from 1 to 57 seconds to under a tenth of a second.
- The conversation list opens much faster. In our test with 50,000 emails it took 14 ms instead of 134 ms.
- Start-up is about twice as fast. In our test with 50,000 emails Letterdock was ready in 54 ms instead of 108 ms.
- Closing Letterdock is cleaner: it no longer leaves a background timer running.

## 0.5.4 - 2026-10-10
### Changed
- New app icon, with more blue around the artwork.

## 0.5.3 - 2026-10-10
### Changed
- Letterdock no longer moves data over from the old app, Mailroom. If you still use Mailroom, add your accounts again in Letterdock.

## 0.5.0 to 0.5.2 - 2026-10-10
### New
- Sort the message list by date, sender or subject, in both directions.
- Keyboard shortcuts in the Gmail style (j and k, e, r, and more) next to the Outlook ones. See Settings, Shortcuts.
- Save a message as an .eml file, also when you are offline. A Show in folder button opens the file.
- Delete a message for good, also in Gmail.
- Click a sender to see their address and details. Long quoted text in replies is folded.
- Undo works from the message window.
### Changed
- The publisher name is now voyd. Update and website links moved to github.com/voydapps/letterdock.
### Fixed
- Send later: a message whose time has already passed is sent right away.
- Sending a saved draft no longer leaves a copy of the draft on the server, also when you are offline or restart the app.
- The address popup no longer offers to remove your own addresses from suggestions.

## 0.4.0 to 0.4.2 - 2026-10-09
### New
- Conversations: one row for each conversation, and a stacked reading pane. Turn it on in Settings, Mail.
- Send later: a split Send button, a Scheduled view, and a status bar item. Letterdock must be running to send.
- Rules: a Settings page and editor. Run a rule now, see what it did, and undo it.
- A website and a download page.
### Fixed
- The Send later menu no longer cuts off times.

## 0.3.0 - 2026-10-09
### Changed
- Mailroom is now called Letterdock. Your accounts, mail and settings move over by themselves.
### Fixed
- Folder changes you make offline are queued and sent when you are back online.
- When the server refuses to move or delete a message, Letterdock now finds out why before it undoes the change.

## 0.2.5 to 0.2.9 - 2026-10-09
### New
- Automatic updates from GitHub, and update checks that always ask for the newest version.
- A status bar at the bottom: sync, updates, outbox.
### Fixed
- The installer carries on when the old uninstaller fails (for example with Smart App Control).
