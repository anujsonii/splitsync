import { useState, type FormEvent } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { db } from '@/db/db';
import { profileSchema } from '@/lib/schemas';
import { updateProfile } from '@/db/repositories/profile';
import { useWriteContext } from '@/hooks/useWriteContext';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { SignInPanel } from '@/features/auth/SignInPanel';
import { ThemeToggle } from '@/app/ThemeToggle';
import { Separator } from '@/components/ui/separator';

/**
 * Your profile, and signing in.
 *
 * The profile form edits the local user row that every group membership
 * already points at, so adding a UPI ID here immediately makes you payable in
 * every group you are in — whether or not you have an account.
 *
 * Signing in is below it, and deliberately so. The app works completely
 * without an account; an account is what lets a second device see the same
 * groups. Putting sign-in first would imply the opposite.
 */
export function AccountPage() {
  const ctx = useWriteContext();
  const user = useLiveQuery(
    async () => (ctx === null ? undefined : ((await db.users.get(ctx.userId)) ?? null)),
    [ctx],
  );

  if (ctx === null || user === undefined) {
    return (
      <section className="flex flex-col gap-5" aria-busy="true">
        <h1 className="text-2xl font-semibold tracking-tight">Account</h1>
        <Skeleton className="h-48 w-full rounded-xl" />
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-5">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Account</h1>
        <p className="text-muted-foreground text-sm">
          Stored on this device. Sign in below to sync it across your devices.
        </p>
      </div>
      <ProfileForm
        key={user?.id ?? 'none'}
        initialName={user?.name ?? ''}
        initialEmail={user?.email ?? ''}
        initialUpiId={user?.upi_id ?? ''}
      />

      <Separator />

      <ThemeToggle />

      <Separator />

      <SignInPanel />
    </section>
  );
}

function ProfileForm({
  initialName,
  initialEmail,
  initialUpiId,
}: {
  readonly initialName: string;
  readonly initialEmail: string;
  readonly initialUpiId: string;
}) {
  const ctx = useWriteContext();
  const { pending, run } = useAsyncAction();
  const [name, setName] = useState(initialName);
  const [email, setEmail] = useState(initialEmail);
  const [upiId, setUpiId] = useState(initialUpiId);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (ctx === null) {
      return;
    }
    const parsed = profileSchema.safeParse({ name, email, upi_id: upiId });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Check the details above');
      return;
    }
    setError(null);
    await run(() => updateProfile(ctx, parsed.data), 'Profile saved');
  };

  return (
    <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-4" noValidate>
      <div className="flex flex-col gap-2">
        <Label htmlFor="profile-name">Your name</Label>
        <Input
          id="profile-name"
          value={name}
          maxLength={40}
          autoComplete="name"
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
      </div>

      <div className="flex flex-col gap-2">
        <Label htmlFor="profile-email">Email</Label>
        <Input
          id="profile-email"
          type="email"
          value={email}
          autoComplete="email"
          placeholder="you@example.com"
          onChange={(event) => {
            setEmail(event.target.value);
          }}
        />
      </div>

      <div className="flex flex-col gap-2">
        <Label htmlFor="profile-upi">UPI ID</Label>
        <Input
          id="profile-upi"
          value={upiId}
          autoComplete="off"
          placeholder="you@okaxis"
          aria-describedby="profile-upi-hint"
          onChange={(event) => {
            setUpiId(event.target.value);
          }}
        />
        <p id="profile-upi-hint" className="text-muted-foreground text-xs">
          Lets others pay you back with one tap. SplitSync never sees the payment itself.
        </p>
      </div>

      {error !== null && (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}

      <Button type="submit" disabled={pending || ctx === null} className="self-start">
        {pending ? 'Saving…' : 'Save'}
      </Button>
    </form>
  );
}
