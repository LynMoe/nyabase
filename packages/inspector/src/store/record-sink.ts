/**
 * Where rows go before a prune deletes them (the compressed records archive). `archive` resolves only when the rows are durably
 * in the archive and throws otherwise; a prune deletes exactly the rows it archived and skips the deletion when this throws.
 */
export interface RecordSink {
  archive(type: string, rows: readonly object[], prunedAt: Date): Promise<void>;
}
