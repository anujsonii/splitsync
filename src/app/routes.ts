/**
 * Route paths, in a module of their own.
 *
 * Deliberately free of imports. The navigation components need these paths and
 * the router needs those components, so defining the paths inside `router.tsx`
 * creates an import cycle — one that happens to work or not depending on which
 * module the bundler reaches first. Keeping them here makes the dependency a
 * one-way street.
 */
export const routes = {
  groups: '/',
  group: (groupId: string) => `/groups/${groupId}`,
  activity: '/activity',
  account: '/account',
} as const;
