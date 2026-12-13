import { useState, type FormEvent } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { createGroupSchema } from '@/lib/schemas';
import { createGroup } from '@/db/repositories/groups';
import { useWriteContext } from '@/hooks/useWriteContext';
import { useAsyncAction } from '@/hooks/useAsyncAction';

/** A small, opinionated set — picking from a full emoji keyboard is slower. */
const EMOJI_CHOICES = ['🏖️', '🏠', '🍕', '✈️', '🎉', '🚗', '🎬', '🛒'] as const;

export function CreateGroupDialog({ onCreated }: { onCreated?: (groupId: string) => void }) {
  const ctx = useWriteContext();
  const { pending, run } = useAsyncAction();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [emoji, setEmoji] = useState<string>(EMOJI_CHOICES[0]);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setName('');
    setEmoji(EMOJI_CHOICES[0]);
    setError(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (ctx === null) {
      return;
    }
    const parsed = createGroupSchema.safeParse({ name, emoji });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Check the details above');
      return;
    }
    setError(null);

    let createdId: string | null = null;
    const ok = await run(async () => {
      const { group } = await createGroup(ctx, parsed.data);
      createdId = group.id;
    }, 'Group created');

    if (ok) {
      setOpen(false);
      reset();
      if (createdId !== null) {
        onCreated?.(createdId);
      }
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          reset();
        }
      }}
    >
      <DialogTrigger asChild>
        <Button>
          <Plus aria-hidden="true" className="size-4" />
          New group
        </Button>
      </DialogTrigger>

      <DialogContent className="sm:max-w-md">
        <form onSubmit={(event) => void submit(event)} noValidate>
          <DialogHeader>
            <DialogTitle>New group</DialogTitle>
            <DialogDescription>
              Groups work offline. You can add people who do not use the app.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-4 py-5">
            <div className="flex flex-col gap-2">
              <Label htmlFor="group-name">Group name</Label>
              <Input
                id="group-name"
                value={name}
                autoComplete="off"
                placeholder="Goa trip"
                maxLength={60}
                onChange={(event) => {
                  setName(event.target.value);
                }}
                aria-invalid={error !== null}
                aria-describedby={error === null ? undefined : 'group-error'}
              />
            </div>

            <fieldset className="flex flex-col gap-2">
              <legend className="mb-2 text-sm font-medium">Icon</legend>
              <div className="flex flex-wrap gap-2">
                {EMOJI_CHOICES.map((choice) => {
                  const selected = choice === emoji;
                  return (
                    <button
                      key={choice}
                      type="button"
                      aria-pressed={selected}
                      aria-label={`Use ${choice} as the group icon`}
                      onClick={() => {
                        setEmoji(choice);
                      }}
                      className={cn(
                        'grid size-10 place-items-center rounded-lg border text-lg transition-colors',
                        selected ? 'border-primary bg-primary/10' : 'border-border hover:bg-accent',
                      )}
                    >
                      {choice}
                    </button>
                  );
                })}
              </div>
            </fieldset>

            {error !== null && (
              <p id="group-error" role="alert" className="text-destructive text-sm">
                {error}
              </p>
            )}
          </div>

          <DialogFooter>
            <Button type="submit" disabled={pending || ctx === null}>
              {pending ? 'Creating…' : 'Create group'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
