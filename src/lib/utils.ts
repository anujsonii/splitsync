import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/**
 * Merge Tailwind class names, with later classes winning conflicts.
 * The convention shadcn/ui components are written against.
 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
