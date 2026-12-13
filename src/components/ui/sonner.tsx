import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { Toaster as Sonner, type ToasterProps } from 'sonner';

/**
 * Toasts.
 *
 * shadcn ships this wired to `next-themes`, which is a Next.js package this
 * project has no use for. The theme is read from the `dark` class on
 * `<html>` instead — the same signal Tailwind uses — so there is one source of
 * truth for the theme and one fewer dependency.
 */
const Toaster = ({ ...props }: ToasterProps) => {
  const theme: ToasterProps['theme'] =
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
      ? 'dark'
      : 'light';

  return (
    <Sonner
      theme={theme}
      className="toaster group"
      position="bottom-center"
      // Clear of the bottom navigation bar on mobile.
      offset={{ bottom: '5.5rem' }}
      icons={{
        success: <CircleCheckIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <TriangleAlertIcon className="size-4" />,
        error: <OctagonXIcon className="size-4" />,
        loading: <Loader2Icon className="size-4 animate-spin" />,
      }}
      style={
        {
          '--normal-bg': 'var(--popover)',
          '--normal-text': 'var(--popover-foreground)',
          '--normal-border': 'var(--border)',
          '--border-radius': 'var(--radius)',
        } as React.CSSProperties
      }
      {...props}
    />
  );
};

export { Toaster };
