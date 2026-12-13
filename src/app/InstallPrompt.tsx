import { useEffect, useState } from 'react';
import { Download, X } from 'lucide-react';
import { Button } from '@/components/ui/button';

/**
 * Offer to install the app.
 *
 * Installing matters more here than for most web apps: an installed PWA gets
 * its own icon and launches without a browser, which is the difference between
 * "a site I visit" and "the app I open at the restaurant table". It is also
 * what makes the offline behaviour discoverable — a tab can be closed and
 * forgotten; a home-screen icon cannot.
 *
 * ## Restraint
 *
 * The prompt appears once, is dismissible, and stays dismissed. An install
 * banner that reappears every visit is the single most disliked pattern on the
 * mobile web, and nagging someone into installing an expense splitter is not
 * worth the irritation. Chrome also requires the deferred event to be used
 * inside a user gesture, which is why this renders a button rather than
 * calling `prompt()` on a timer.
 */

/** The non-standard event Chromium fires instead of installing immediately. */
interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const DISMISSED_KEY = 'splitsync.install-dismissed';

function wasDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function remember(): void {
  try {
    localStorage.setItem(DISMISSED_KEY, '1');
  } catch {
    // Non-fatal; the prompt simply reappears next session.
  }
}

export function InstallPrompt() {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null);
  const [hidden, setHidden] = useState(() => wasDismissed());

  useEffect(() => {
    const onBeforeInstall = (event: Event) => {
      // Chromium would otherwise show its own mini-infobar; taking the event
      // lets the offer appear in context instead, below the groups list.
      event.preventDefault();
      setDeferred(event as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setDeferred(null);
      remember();
    };

    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  // Nothing to offer: either already installed, dismissed, or a browser that
  // does not support programmatic install (Safari, where the user installs
  // from the share sheet and a banner would just be noise).
  if (deferred === null || hidden) {
    return null;
  }

  return (
    <div className="border-border bg-secondary/50 flex items-center gap-3 rounded-xl border p-3">
      <span
        aria-hidden="true"
        className="bg-primary text-primary-foreground grid size-9 shrink-0 place-items-center rounded-lg"
      >
        <Download className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">Install SplitSync</p>
        <p className="text-muted-foreground text-xs">Opens like an app and works offline.</p>
      </div>
      <Button
        type="button"
        size="sm"
        onClick={() => {
          void (async () => {
            await deferred.prompt();
            const { outcome } = await deferred.userChoice;
            if (outcome === 'accepted') {
              remember();
            }
            // The event is single-use either way: Chromium will fire a fresh
            // one on a later visit if the app is still not installed.
            setDeferred(null);
          })();
        }}
      >
        Install
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label="Not now"
        onClick={() => {
          remember();
          setHidden(true);
        }}
      >
        <X aria-hidden="true" className="size-4" />
      </Button>
    </div>
  );
}
