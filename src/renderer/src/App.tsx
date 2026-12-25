import { Suspense, lazy, useEffect, type ReactNode } from 'react';
import { TitleBar } from './features/shell/TitleBar';
import { MailPanes } from './features/shell/AppShell';
import { WelcomeScreen } from './features/shell/Welcome';
// Settings is a big page that most sessions never open: it loads the first time it is shown.
const SettingsPage = lazy(() => import('./features/settings/SettingsPage').then((m) => ({ default: m.SettingsPage })));
import { AddAccountDialog } from './features/account/AddAccountDialog';
import { CheatsheetDialog, FolderDialogHost, RemoveAccountDialogHost } from './features/dialogs/Dialogs';
import { MailDialogsHost } from './features/dialogs/MailDialogs';
import { ScheduledDialogsHost } from './features/scheduled/ScheduledPane';
import { RuleEditorHost } from './features/rules/RuleEditorDialog';
import { RunRuleHost } from './features/rules/RunRuleDialog';
import { LightHosts } from './features/light/LightHosts';
import { CleanupHost } from './features/senders/CleanupHost';
import { EmlDropOverlay } from './features/shell/EmlDropOverlay';
import { useGlobalShortcuts } from './features/shell/useGlobalShortcuts';
import { Banner, Button, MenuHost } from './components/ui';
import { ToastStack, UndoDock, useUndoToastOpen } from './features/shell/UndoToast';
import { ContactPopoverHost } from './components/ContactPopover';
import { useApp } from './store/app';
import { useUi } from './store/ui';
import { UpdateBanner } from './features/shell/UpdateBanner';
import { Notices } from './features/shell/Notices';
import { StatusBar, useStatusBarVisible } from './features/shell/StatusBar';
import { useAppEvents, useLayoutModeEffect, useThemeEffect } from './lib/hooks';
import { loadErrorNotice } from './lib/loadError';
import { PreviewHost } from './features/preview/PreviewHost';

export function App() {
  useThemeEffect();
  useLayoutModeEffect();
  useAppEvents();
  useGlobalShortcuts();

  const loaded = useApp((s) => s.loaded);
  const loadError = useApp((s) => s.loadError);
  const accountCount = useApp((s) => s.accounts.length);
  const page = useUi((s) => s.page);
  const addAccount = useUi((s) => s.addAccount);
  const statusBar = useStatusBarVisible();
  const toastOn = useUndoToastOpen();

  // Keep the page title useful for screen readers.
  useEffect(() => {
    document.title = 'Letterdock';
  }, []);

  let body: ReactNode;
  if (!loaded) body = <div className="wel" aria-busy="true"><i className="spin big" /></div>;
  else if (loadError) {
    const notice = loadErrorNotice(loadError);
    body = (
      <div className="err-boundary">
        <Banner
          tone={notice.tone}
          actions={
            <>
              {notice.retry ? <Button size="sm" onClick={() => void useApp.getState().loadAll()}>Retry</Button> : null}
              <button type="button" className="link" onClick={() => void window.api.invoke('app.openLogs')}>Open log folder</button>
            </>
          }
        >
          {notice.text}
        </Banner>
      </div>
    );
  }
  else if (page === 'settings')
    body = (
      <Suspense fallback={<div className="wel" aria-busy="true"><i className="spin big" /></div>}>
        <SettingsPage />
      </Suspense>
    );
  else if (accountCount === 0) body = <WelcomeScreen />;
  else body = <MailPanes />;

  return (
    <div className={`app ${statusBar ? 'has-sbar' : ''} ${toastOn ? 'has-toast' : ''}`}>
      {/* "Skip to message list" lands here, before everything else (MailPanes fills it). */}
      <div id="skip-slot" />
      <TitleBar />
      <UpdateBanner />
      <Notices />
      <PreviewHost>
        {body}
        <UndoDock />
      </PreviewHost>
      {statusBar ? <StatusBar /> : null}
      {addAccount ? <AddAccountDialog request={addAccount} /> : null}
      <FolderDialogHost />
      <RemoveAccountDialogHost />
      <CheatsheetDialog />
      <MailDialogsHost />
      <ScheduledDialogsHost />
      <RuleEditorHost />
      <RunRuleHost />
      <LightHosts />
      <CleanupHost />
      <MenuHost />
      <ContactPopoverHost />
      <ToastStack />
      <EmlDropOverlay />
    </div>
  );
}
