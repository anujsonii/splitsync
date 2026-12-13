import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { routes } from '@/app/routes';

export function NotFoundPage() {
  return (
    <div className="flex flex-col items-center gap-4 py-20 text-center">
      <h1 className="text-xl font-semibold">Page not found</h1>
      <p className="text-muted-foreground max-w-sm text-sm">
        That link does not point anywhere in SplitSync.
      </p>
      <Button asChild>
        <Link to={routes.groups}>Back to groups</Link>
      </Button>
    </div>
  );
}
