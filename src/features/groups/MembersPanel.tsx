import { useState, type FormEvent } from 'react';
import { Trash2, UserPlus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import type { GroupMemberRow } from '@/db/types';
import { addMember, removeMember } from '@/db/repositories/members';
import { useWriteContext } from '@/hooks/useWriteContext';
import { useAsyncAction } from '@/hooks/useAsyncAction';

/**
 * Members of a group.
 *
 * Adding by name is the default and by email is the exception, which is the
 * right way round for India: most people in a group will never install the
 * app, and making them sign up first would stop the group being usable at all.
 */
export function MembersPanel({
  groupId,
  members,
  names,
}: {
  readonly groupId: string;
  readonly members: readonly GroupMemberRow[];
  readonly names: ReadonlyMap<string, string>;
}) {
  const ctx = useWriteContext();
  const { pending, run } = useAsyncAction();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<GroupMemberRow | null>(null);

  const isEmail = name.includes('@');

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (ctx === null) {
      return;
    }
    const trimmed = name.trim();
    if (trimmed === '') {
      setError('Enter a name or an email address');
      return;
    }
    setError(null);

    const ok = await run(
      () =>
        addMember(
          ctx,
          groupId,
          isEmail ? { kind: 'invite', email: trimmed } : { kind: 'guest', name: trimmed },
        ),
      isEmail ? 'Invite added' : `${trimmed} added`,
    );
    if (ok) {
      setName('');
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-2" noValidate>
        <Label htmlFor="member-name">Add someone</Label>
        <div className="flex gap-2">
          <Input
            id="member-name"
            value={name}
            autoComplete="off"
            placeholder="Name, or an email to invite"
            onChange={(event) => {
              setName(event.target.value);
            }}
            aria-describedby="member-hint"
          />
          <Button type="submit" variant="secondary" disabled={pending || ctx === null}>
            <UserPlus aria-hidden="true" className="size-4" />
            Add
          </Button>
        </div>
        <p id="member-hint" className="text-muted-foreground text-xs">
          {isEmail
            ? 'They will be invited when you are back online.'
            : 'People without the app can still be split with.'}
        </p>
        {error !== null && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
      </form>

      <ul className="divide-border border-border flex flex-col divide-y rounded-xl border">
        {members.map((member) => (
          <li key={member.id} className="flex items-center gap-3 p-3">
            <span
              aria-hidden="true"
              className="bg-secondary grid size-8 shrink-0 place-items-center rounded-full text-xs font-medium"
            >
              {(names.get(member.id) ?? '?').slice(0, 1).toUpperCase()}
            </span>
            <span className="min-w-0 flex-1 truncate text-sm">{names.get(member.id)}</span>
            {member.user_id === null && member.email === null && (
              <Badge variant="secondary">Guest</Badge>
            )}
            {member.email !== null && <Badge variant="outline">Invited</Badge>}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Remove ${names.get(member.id) ?? 'member'}`}
              onClick={() => {
                setPendingRemoval(member);
              }}
            >
              <Trash2 aria-hidden="true" className="size-4" />
            </Button>
          </li>
        ))}
      </ul>

      <AlertDialog
        open={pendingRemoval !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingRemoval(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove {pendingRemoval === null ? 'member' : names.get(pendingRemoval.id)}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              They can only be removed if they are not part of any expense yet.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const target = pendingRemoval;
                setPendingRemoval(null);
                if (ctx !== null && target !== null) {
                  void run(() => removeMember(ctx, target), 'Member removed');
                }
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
