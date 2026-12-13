import { Car, Home, ShoppingBag, UtensilsCrossed, Wallet, type LucideIcon } from 'lucide-react';
import type { ExpenseCategory } from '@/db/types';

/** Category metadata, kept out of the components so it stays one list. */
export const CATEGORY_META: Readonly<
  Record<ExpenseCategory, { readonly label: string; readonly icon: LucideIcon }>
> = {
  food: { label: 'Food', icon: UtensilsCrossed },
  travel: { label: 'Travel', icon: Car },
  rent: { label: 'Rent', icon: Home },
  shopping: { label: 'Shopping', icon: ShoppingBag },
  other: { label: 'Other', icon: Wallet },
};
