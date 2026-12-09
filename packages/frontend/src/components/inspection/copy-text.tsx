import { Copy } from 'lucide-react';
import { toast } from '../../hooks/use-toast.js';
import { copyOneTimeSecret } from '../../lib/one-time-secret.js';
import { shortSha } from '../../lib/inspection.js';

export async function copyWithToast(value: string, what: string) {
  const ok = await copyOneTimeSecret(value);
  toast({
    title: ok ? `${what}已复制` : '复制失败',
    description: ok ? undefined : '请手动选中内容复制',
    variant: ok ? 'default' : 'destructive',
  });
}

export function CopyShaButton({ sha256 }: { sha256: string }) {
  return (
    <button
      type="button"
      aria-label="复制 sha256"
      className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
      onClick={(event) => { event.stopPropagation(); void copyWithToast(sha256, 'sha256'); }}
    >
      <Copy className="h-3.5 w-3.5" />
    </button>
  );
}

/** A sha256 shown short (or in full), with the full value on hover and a copy button. */
export function CopyableSha({ sha256, full = false }: { sha256: string; full?: boolean }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1">
      <span className="break-all font-mono text-xs" title={sha256}>{full ? sha256 : shortSha(sha256)}</span>
      <CopyShaButton sha256={sha256} />
    </span>
  );
}
