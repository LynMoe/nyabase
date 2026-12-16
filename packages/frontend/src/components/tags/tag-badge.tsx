import { X } from 'lucide-react';
import { cn } from '../../lib/utils.js';

/**
 * Curated 12-hue pill palette tuned for both light and dark modes (tinted
 * fill + subtle matching border + >=4.5:1 text contrast).
 */
const TAG_COLOR_CLASSES = [
  'border-blue-500/25 bg-blue-500/12 text-blue-700 dark:border-blue-400/30 dark:bg-blue-500/20 dark:text-blue-300',
  'border-emerald-500/25 bg-emerald-500/12 text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-500/20 dark:text-emerald-300',
  'border-violet-500/25 bg-violet-500/12 text-violet-700 dark:border-violet-400/30 dark:bg-violet-500/20 dark:text-violet-300',
  'border-amber-500/30 bg-amber-500/15 text-amber-800 dark:border-amber-400/30 dark:bg-amber-500/20 dark:text-amber-300',
  'border-rose-500/25 bg-rose-500/12 text-rose-700 dark:border-rose-400/30 dark:bg-rose-500/20 dark:text-rose-300',
  'border-cyan-500/25 bg-cyan-500/12 text-cyan-700 dark:border-cyan-400/30 dark:bg-cyan-500/20 dark:text-cyan-300',
  'border-orange-500/25 bg-orange-500/12 text-orange-700 dark:border-orange-400/30 dark:bg-orange-500/20 dark:text-orange-300',
  'border-fuchsia-500/25 bg-fuchsia-500/12 text-fuchsia-700 dark:border-fuchsia-400/30 dark:bg-fuchsia-500/20 dark:text-fuchsia-300',
  'border-teal-500/25 bg-teal-500/12 text-teal-700 dark:border-teal-400/30 dark:bg-teal-500/20 dark:text-teal-300',
  'border-indigo-500/25 bg-indigo-500/12 text-indigo-700 dark:border-indigo-400/30 dark:bg-indigo-500/20 dark:text-indigo-300',
  'border-lime-500/30 bg-lime-500/15 text-lime-800 dark:border-lime-400/30 dark:bg-lime-500/20 dark:text-lime-300',
  'border-pink-500/25 bg-pink-500/12 text-pink-700 dark:border-pink-400/30 dark:bg-pink-500/20 dark:text-pink-300',
] as const;

/** Deterministic FNV-1a bucket index for a normalized tag name. */
export function tagColorIndex(name: string): number {
  const normalized = name.trim().normalize('NFC').toLowerCase();
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % TAG_COLOR_CLASSES.length;
}

export function tagColorClass(name: string): string {
  return TAG_COLOR_CLASSES[tagColorIndex(name)]!;
}

export function TagBadge({
  name,
  prefix,
  onRemove,
  className,
}: {
  name: string;
  prefix?: string;
  onRemove?: () => void;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium transition-colors',
        tagColorClass(name),
        className,
      )}
    >
      <span>{prefix ? `${prefix}${name}` : name}</span>
      {onRemove ? (
        <button
          type="button"
          aria-label={`移除标签 ${name}`}
          onClick={onRemove}
          className="-mr-0.5 inline-flex h-3.5 w-3.5 items-center justify-center rounded-full opacity-70 transition-opacity hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/15"
        >
          <X className="h-2.5 w-2.5" />
        </button>
      ) : null}
    </span>
  );
}
