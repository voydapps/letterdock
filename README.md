# Letterdock

A free, open-source email client for Windows. Add as many accounts as you like. No limits, no ads, no subscription.

Website: <https://voydapps.github.io/letterdock/>

Made by voyd.

## Features

- Unlimited email accounts (IMAP/SMTP), all in one place
- One inbox for all accounts, conversations with replied and forwarded marks, search across accounts
- See pictures (PNG, JPEG, GIF, WebP) and PDF files inside the app: zoom, turn, search in a PDF, go to the next file. Nothing is downloaded before you click, and the view has no internet access
- Send later, rules that sort mail for you, and offline reading. New mail downloads in the background
- Never sends a message twice by itself, also after a broken connection. If it is not sure a message left, it tells you
- Repairs a damaged mail database, and keeps small backups on your PC to help with that
- Clean up a sender in one go, see who sends you the most, and undo it for 30 days
- Snooze, one-click unsubscribe, quick replies and a command box
- Notification buttons (Mark as read, Archive, Delete) and an unread number on the taskbar
- Open and save `.eml` files (Letterdock appears in Windows Default apps for `.eml`; it never makes itself the default)
- Keyboard shortcuts in Gmail and Outlook styles (F1 or Ctrl+/ shows the list)
- Dark mode for emails and blocked pictures until you allow them
- Automatic updates from GitHub Releases
- Your mail is stored on your own PC
- Opens `mailto:` links when you choose it as your default mail app
- Small installer, no admin rights needed

## Screenshots

<p align="center"><img src="site/screenshots/hero-dark.png" alt="Letterdock in dark mode showing one inbox with mail from four accounts, and a newsletter open on the right." width="100%"><br><em>One inbox for all your accounts, here in dark mode.</em></p>

<p align="center"><img src="site/screenshots/hero-light.png" alt="Letterdock in light mode showing one inbox with mail from four accounts, and a newsletter open on the right." width="100%"><br><em>The same window in light mode. Letterdock follows your Windows setting.</em></p>

| <img src="site/screenshots/conversations.png" alt="A thread of four replies grouped into one conversation." width="100%"> | <img src="site/screenshots/send-later.png" alt="The compose window with the Send later menu open, showing times to choose from." width="100%"> |
|:---:|:---:|
| Replies grouped into conversations | Write now, send later |

| <img src="site/screenshots/rules.png" alt="The Rules page in Settings with three rules that sort mail automatically." width="100%"> | <img src="site/screenshots/image-privacy.png" alt="A banner explaining that pictures in an email are blocked, with buttons to allow them." width="100%"> |
|:---:|:---:|
| Rules sort your mail for you | Pictures are blocked until you allow them |

| <img src="site/screenshots/email-dark.png" alt="A bright email shown in dark mode inside Letterdock." width="100%"> | <img src="site/screenshots/settings-accounts.png" alt="The Accounts page listing four email accounts and an Add account button." width="100%"> |
|:---:|:---:|
| Bright emails in dark mode | Add as many accounts as you like |

| <img src="site/screenshots/preview.png" alt="An invoice in a PDF file, shown inside Letterdock." width="100%"> | <img src="site/screenshots/senders.png" alt="The Senders page, a list of people and companies with how much mail each one sent." width="100%"> |
|:---:|:---:|
| PDF files and pictures open inside the app | See who sends you the most |

Website: <https://voydapps.github.io/letterdock/>

All pictures use made-up people and mail. Regenerate them with `npm run site:screenshots`.

## Download

Get the latest installer from the [Releases page](https://github.com/voydapps/letterdock/releases/latest). Download `Letterdock-Setup-<version>.exe` and run it.

The installer is not code-signed yet. Windows SmartScreen may show "Windows protected your PC". This is expected. Click **More info**, then **Run anyway**.

Going back to an older version is not supported.

## Gmail: use an app password

Gmail does not accept your normal password in desktop mail apps. Use an app password instead:

1. Turn on 2-Step Verification in your Google account.
2. Open <https://myaccount.google.com/apppasswords> and create an app password named "Letterdock".
3. In Letterdock, add your Gmail address and paste the 16-letter app password.

## Outlook / Microsoft accounts

"Sign in with Microsoft" needs an app registration (client ID). It is coming. Until then, other IMAP accounts work as usual.

## Build from source

You need Node.js 24 (see `.nvmrc`) and Windows.

```
npm ci
npm run dev        # start the app with hot reload
npm run typecheck
npm run lint
npm test
npm run dist       # build the installer into release/
```

Local installer builds can be blocked by Windows Smart App Control. The official installers are built by GitHub Actions: bump the version in `package.json`, commit, then push a tag like `v0.2.6`. The installer appears on the Releases page.

Set `LETTERDOCK_DATA_DIR` to run with a throwaway data folder. Set `LETTERDOCK_MS_CLIENT_ID` to test "Sign in with Microsoft" with your own app registration.

## Privacy

Letterdock has no telemetry and no analytics, and no Letterdock servers. Your mail, accounts and settings stay on your PC (in `%APPDATA%\Letterdock`). Passwords are kept in Windows protected storage (DPAPI). A file you open comes from your own mail server if it is not on your PC yet. The view that shows a picture or PDF has no internet access. The app talks to your own mail servers, to GitHub (to check for updates), to your email domain and Thunderbird's public settings list (to find server settings when you add an account), and to image servers only after you allow pictures.

## License

[MIT](LICENSE) (c) 2026 voyd
