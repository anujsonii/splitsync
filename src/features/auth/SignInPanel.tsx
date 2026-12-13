import { useState, type FormEvent } from 'react';
import { LogOut, Mail } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';

/**
 * Load the client on demand.
 *
 * This panel is the only place a signed-out user can reach Supabase, so the
 * library is fetched when they actually try to sign in rather than on every
 * page load. See `@/lib/supabase`.
 */
async function client() {
  const { getSupabase } = await import('@/lib/supabase');
  return getSupabase();
}
import { emailSchema } from '@/lib/schemas';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { useSession } from '@/features/auth/useSession';

/**
 * Sign-in: magic link or Google.
 *
 * Signing in is *optional* and always has been — the app is fully usable
 * without it, and this panel says so. Its only purpose is to turn on sync
 * across devices, so it is framed as "back up and share", not as a gate.
 */
export function SignInPanel() {
  const { session, loading, available } = useSession();
  const { pending, run } = useAsyncAction();
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!available) {
    return (
      <div className="border-border rounded-xl border border-dashed p-4">
        <h2 className="text-sm font-medium">Sync is not set up</h2>
        <p className="text-muted-foreground mt-1 text-xs">
          No Supabase project is configured, so everything stays on this device. See
          <code className="bg-secondary mx-1 rounded px-1 py-0.5">docs/supabase-setup.md</code>
          to switch it on. The app works either way.
        </p>
      </div>
    );
  }

  if (loading) {
    return <p className="text-muted-foreground text-sm">Checking your session…</p>;
  }

  if (session !== null) {
    return (
      <div className="border-border flex items-center justify-between gap-3 rounded-xl border p-4">
        <div className="min-w-0">
          <p className="text-sm font-medium">Signed in</p>
          <p className="text-muted-foreground truncate text-xs">{session.user.email}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={pending}
          onClick={() => {
            void run(async () => {
              const supabase = await client();
              // Local-only sign-out: the device keeps its data, it just stops
              // syncing. Wiping the database here would destroy anything
              // created offline and never pushed.
              await supabase?.auth.signOut({ scope: 'local' });
            }, 'Signed out');
          }}
        >
          <LogOut aria-hidden="true" className="size-4" />
          Sign out
        </Button>
      </div>
    );
  }

  const sendMagicLink = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = emailSchema.safeParse(email);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Enter a valid email address');
      return;
    }
    setError(null);

    const ok = await run(async () => {
      const supabase = await client();
      if (supabase === null) {
        throw new Error('Sync is not configured');
      }
      const { error: authError } = await supabase.auth.signInWithOtp({
        email: parsed.data,
        options: { emailRedirectTo: window.location.origin },
      });
      if (authError !== null) {
        throw new Error(authError.message);
      }
    });
    if (ok) {
      setSent(true);
    }
  };

  return (
    <div className="border-border flex flex-col gap-4 rounded-xl border p-4">
      <div>
        <h2 className="text-sm font-medium">Sync across your devices</h2>
        <p className="text-muted-foreground mt-1 text-xs">
          Optional. Everything already works offline — signing in backs it up and shares groups with
          the people in them.
        </p>
      </div>

      {sent ? (
        <p role="status" className="bg-secondary rounded-lg p-3 text-sm">
          Check <span className="font-medium">{email}</span> for a sign-in link. You can keep using
          the app meanwhile.
        </p>
      ) : (
        <form
          onSubmit={(event) => void sendMagicLink(event)}
          className="flex flex-col gap-3"
          noValidate
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor="signin-email">Email</Label>
            <Input
              id="signin-email"
              type="email"
              value={email}
              autoComplete="email"
              placeholder="you@example.com"
              onChange={(event) => {
                setEmail(event.target.value);
              }}
            />
          </div>
          {error !== null && (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          )}
          <Button type="submit" disabled={pending}>
            <Mail aria-hidden="true" className="size-4" />
            {pending ? 'Sending…' : 'Email me a link'}
          </Button>
        </form>
      )}

      <div className="flex items-center gap-3">
        <Separator className="flex-1" />
        <span className="text-muted-foreground text-xs">or</span>
        <Separator className="flex-1" />
      </div>

      <Button
        type="button"
        variant="outline"
        disabled={pending}
        onClick={() => {
          void run(async () => {
            const supabase = await client();
            if (supabase === null) {
              throw new Error('Sync is not configured');
            }
            const { error: authError } = await supabase.auth.signInWithOAuth({
              provider: 'google',
              options: { redirectTo: window.location.origin },
            });
            if (authError !== null) {
              throw new Error(authError.message);
            }
          });
        }}
      >
        Continue with Google
      </Button>
    </div>
  );
}
