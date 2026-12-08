import { createHash } from 'node:crypto';
import { domainMatches, matchingEndpoints } from '../kb/endpoint-match.js';
import { renderTemplate, signatureMatches } from '../kb/cel.js';
import { categoryOf, type LoadedKb } from '../kb/load.js';
import type { KbSignature } from '../kb/format.js';
import { EvidenceSource, type Evidence } from '../model/evidence.js';
import type { BinaryFacts } from '../model/facts.js';
import { SubjectKind, netnsKey, processKey, type SubjectRef } from '../model/subjects.js';
import type { Extraction } from './extract.js';

/*
 * Signatures turn facts into evidence. Evidence about a binary or an endpoint
 * keeps that subject; fuse.ts spreads it to the processes it concerns.
 * The source follows the kind of fact the signature reads: process facts =
 * `signature`, static facts about a binary (also YARA) = `static`, network
 * observations (interfaces, remote endpoints) = `traffic`; knowledge base
 * endpoint intelligence = `kb`.
 */

const SOURCE_BY_KIND: Record<KbSignature['kind'], EvidenceSource> = {
  process: EvidenceSource.Signature,
  binary: EvidenceSource.Static,
  yara: EvidenceSource.Static,
  netns: EvidenceSource.Traffic,
  endpoint: EvidenceSource.Traffic,
};

export const ENDPOINT_INTEL_PRODUCER = 'kb-endpoint';

/** Subject key of an endpoint fact: `<protocol>:<address>:<port>` (IPv6 addresses in brackets). */
export function endpointKey(protocol: string, address: string, port: number): string {
  return `${protocol}:${address.includes(':') ? `[${address}]` : address}:${port}`;
}

export function evidenceId(subject: SubjectRef, producer: string, version: string, category: string, family: string | null, detail: string): string {
  return createHash('sha256')
    .update([subject.kind, subject.key, producer, version, category, family ?? '', detail].join('\0'))
    .digest('hex')
    .slice(0, 32);
}

interface Emit {
  subject: SubjectRef;
  signature: KbSignature;
  context: Record<string, unknown>;
}

export function evaluateSignatures(loaded: LoadedKb, extraction: Extraction, observedAt: string): Evidence[] {
  const out: Evidence[] = [];
  const emit = ({ subject, signature, context }: Emit): void => {
    const category = categoryOf(loaded, signature);
    if (category === null) return;
    const detail = renderTemplate(signature.detail, context);
    const version = String(signature.version);
    out.push({
      id: evidenceId(subject, signature.id, version, category, signature.family, detail),
      subject,
      category,
      family: signature.family,
      grade: signature.grade,
      source: SOURCE_BY_KIND[signature.kind],
      producer: signature.id,
      producerVersion: version,
      detail,
      observedAt,
    });
  };
  const sigs = (kind: KbSignature['kind']): KbSignature[] => loaded.byKind.get(kind) ?? [];

  for (const process of extraction.processes) {
    const binary = process.exeSha256 === null ? null : (extraction.binaries.get(process.exeSha256) ?? null);
    const subject = { kind: SubjectKind.Process, key: processKey(process.workload, process.pid, process.startTicks) };
    const context = { process, binary };
    for (const signature of sigs('process')) if (signatureMatches(signature, context)) emit({ subject, signature, context });
  }
  const binaries: BinaryFacts[] = [...extraction.binaries.values()];
  for (const binary of binaries) {
    const subject = { kind: SubjectKind.Binary, key: binary.sha256 };
    const context = { binary };
    for (const signature of [...sigs('binary'), ...sigs('yara')]) if (signatureMatches(signature, context)) emit({ subject, signature, context });
  }
  for (const netns of extraction.netns) {
    const subject = { kind: SubjectKind.Netns, key: netnsKey(netns.workload, netns.inode) };
    const context = { netns };
    for (const signature of sigs('netns')) if (signatureMatches(signature, context)) emit({ subject, signature, context });
  }
  for (const endpoint of extraction.endpoints) {
    const subject = { kind: SubjectKind.Endpoint, key: endpointKey(endpoint.protocol, endpoint.address, endpoint.port) };
    const context = { endpoint };
    for (const signature of sigs('endpoint')) if (signatureMatches(signature, context)) emit({ subject, signature, context });
    for (const intel of matchingEndpoints(loaded.kb.endpoints, endpoint.address, endpoint.names)) {
      const category = categoryOf(loaded, intel);
      if (category === null) continue;
      const meta = loaded.categories.get(category);
      const target = (intel.kind === 'domain' ? endpoint.names.find((n) => domainMatches(intel.value, n)) : undefined) ?? endpoint.address;
      const detail = `${endpoint.protocol} ${target}:${endpoint.port} is listed (${intel.kind} ${intel.value})${intel.note ? `: ${intel.note}` : ''}`;
      out.push({
        id: evidenceId(subject, `${ENDPOINT_INTEL_PRODUCER}:${intel.value}`, '1', category, intel.family, detail),
        subject,
        category,
        family: intel.family,
        // Traffic to a service of an allowed category explains traffic away; anything else is only a hint.
        grade: meta?.allowed && !meta.grey ? 'strong' : 'weak',
        source: EvidenceSource.KnowledgeBase,
        producer: `${ENDPOINT_INTEL_PRODUCER}:${intel.value}`,
        producerVersion: '1',
        detail,
        observedAt,
      });
    }
  }
  return out;
}
