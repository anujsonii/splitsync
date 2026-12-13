import { useEffect, useState } from 'react';
import { Monitor, Moon, Sun } from 'lucide-react';
import { cn } from '@/lib/utils';
import { applyTheme, readTheme, setTheme, watchSystemTheme, type Theme } from '@/app/theme';

/**
 * A three-way theme control: light, dark, follow the system.
 *
 * A segmented control rather than a toggle, because a two-state toggle cannot
 * express "follow the system" — and that is the setting most people actually
 * want, since it is the one that turns the app dark at night on its own.
 */

const OPTIONS: { value: Theme; label: string; Icon: typeof Sun }[] = [
  { value: 'light', label: 'Light', Icon: Sun },
  { value: 'dark', label: 'Dark', Icon: Moon },
  { value: 'system', label: 'System', Icon: Monitor },
];

export function ThemeToggle() {
  const [theme, setThemeState] = useState<Theme>(() => readTheme());

  useEffect(() => {
    // Only while following the system: otherwise an explicit choice would be
    // overridden the moment the phone switched at sunset.
    if (theme !== 'system') {
      return;
    }
    return watchSystemTheme(() => {
      applyTheme('system');
    });
  }, [theme]);

  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="text-sm font-medium">Appearance</legend>
      <div
        role="radiogroup"
        aria-label="Appearance"
        className="border-border bg-secondary inline-flex w-fit gap-0.5 rounded-lg border p-0.5"
      >
        {OPTIONS.map(({ value, label, Icon }) => {
          const active = theme === value;
          return (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => {
                setTheme(value);
                setThemeState(value);
              }}
              className={cn(
                'focus-visible:ring-ring flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:outline-none',
                active
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <Icon aria-hidden="true" className="size-3.5" />
              {label}
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}
