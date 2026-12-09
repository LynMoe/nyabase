import { z } from 'zod';

/*
 * Knowledge base seed format. The repository ships a seed under
 * packages/inspector/kb/ (YAML); at runtime the inspector database holds the
 * live, versioned copy that admins edit. Both share these schemas.
 *
 *   kb/categories.yaml   one entry per category
 *   kb/families.yaml     one entry per software family
 *   kb/endpoints.yaml    endpoint intelligence (domains, CIDRs)
 *   kb/signatures/*.yaml signatures, grouped by family or theme
 *   kb/yara/*.yar        YARA rules referenced by signatures of kind `yara`
 */

const zSlug = z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/);

export const DispositionLevel = {
  Ignore: 'ignore',
  Record: 'record',
  Alert: 'alert',
  Notify: 'notify',
  Restrict: 'restrict',
  Stop: 'stop',
} as const;
export type DispositionLevel = typeof DispositionLevel[keyof typeof DispositionLevel];

export const zKbCategory = z.object({
  id: zSlug,
  name: z.string(),
  /** Allowed categories explain traffic away instead of raising findings. */
  allowed: z.boolean(),
  /** Grey categories are allowed by default but worth a record. */
  grey: z.boolean().default(false),
  defaultDisposition: z.enum(['ignore', 'record', 'alert', 'notify', 'restrict', 'stop']),
  /** Plain definition; also the label definition the model sees. */
  description: z.string(),
  /** What evidence it takes to call something this category. */
  evidenceNeeded: z.string(),
  /** Text a user is shown when a finding in this category concerns them. */
  userNotice: z.string(),
});
export type KbCategory = z.infer<typeof zKbCategory>;

export const zKbFamily = z.object({
  id: zSlug,
  category: zSlug,
  name: z.string(),
  aliases: z.array(z.string()).default([]),
  homepage: z.string().optional(),
  /** Domains the software talks to by default (control planes, relays, pools). */
  domains: z.array(z.string()).default([]),
  /** Go main-package or module paths that identify it. */
  goModules: z.array(z.string()).default([]),
  notes: z.string().default(''),
});
export type KbFamily = z.infer<typeof zKbFamily>;

export const SignatureKind = {
  /** CEL over { process: ProcessFacts, binary: BinaryFacts | null }. */
  Process: 'process',
  /** CEL over { binary: BinaryFacts }. */
  Binary: 'binary',
  /** CEL over { netns: NetnsFacts }. */
  Netns: 'netns',
  /** CEL over { endpoint: EndpointFacts }. */
  Endpoint: 'endpoint',
  /** A YARA rule id in kb/yara; matches come in through BinaryFacts.yara. */
  Yara: 'yara',
} as const;
export type SignatureKind = typeof SignatureKind[keyof typeof SignatureKind];

export const zKbSignature = z.object({
  id: zSlug,
  version: z.number().int().positive(),
  kind: z.enum(['process', 'binary', 'netns', 'endpoint', 'yara']),
  /** A family implies its category; set `category` alone for family-less signatures. */
  family: zSlug.nullable().default(null),
  category: zSlug.nullable().default(null),
  grade: z.enum(['definite', 'strong', 'weak']),
  description: z.string(),
  /** CEL expression (kinds process/binary/netns/endpoint) or YARA rule name (kind yara). */
  match: z.string(),
  /** One line for evidence `detail`; `{…}` placeholders are CEL expressions over the same context. */
  detail: z.string(),
  enabled: z.boolean().default(true),
  /**
   * A content claim: a match counts as triage's claim that the binary is this (allowed) family, like a confident model suggestion.
   * Only for `binary` / `yara` signatures of an allowed category that read nothing but the binary's own content (kb-check enforces it);
   * names and paths never claim. Findings and fusion ignore the flag (a content claim is not identity).
   */
  claim: z.boolean().default(false),
  /** Contexts the signature must match / must not match; checked before every KB release. */
  tests: z.object({
    positive: z.array(z.record(z.string(), z.unknown())).min(1),
    negative: z.array(z.record(z.string(), z.unknown())).default([]),
  }),
}).refine((s) => s.family !== null || s.category !== null, { message: 'a signature needs a family or a category' });
export type KbSignature = z.infer<typeof zKbSignature>;

export const zKbEndpoint = z.object({
  /** "domain" matches the name and its subdomains; "cidr" an IPv4/IPv6 range. */
  kind: z.enum(['domain', 'cidr']),
  value: z.string(),
  family: zSlug.nullable().default(null),
  category: zSlug.nullable().default(null),
  /** Where the entry came from: "manual" or an import feed id. */
  source: z.string().default('manual'),
  note: z.string().default(''),
}).refine((e) => e.family !== null || e.category !== null, { message: 'an endpoint needs a family or a category' });
export type KbEndpoint = z.infer<typeof zKbEndpoint>;

/*
 * Behaviour profiles (kb/behaviour.yaml): what a program of a kind is expected to do on the network. Triage
 * (pipeline/triage.ts) flags behaviour outside the profile of what the program claims to be; it never changes findings.
 */
const zPort = z.number().int().min(1).max(65535);
export const zBehaviourProfile = z.object({
  /** `loopback`: listening on a non-loopback address is a red flag. */
  listen: z.enum(['loopback', 'any']),
  /** Who may connect to its listening ports: `none` (anyone non-loopback is a flag), `own` (own / shared containers, the platform, internal networks), `any`. */
  inbound: z.enum(['none', 'own', 'any']),
  /** Outbound ports to external peers (UDP 53 is always fine); `any` = unrestricted. */
  outboundPorts: z.union([z.literal('any'), z.array(zPort)]),
  /** More distinct external peers than this is a flag. */
  maxPeers: z.number().int().min(1),
}).strict();
export type BehaviourProfile = z.infer<typeof zBehaviourProfile>;

export const zBehaviourConfig = z.object({
  defaults: z.object({ native: zBehaviourProfile, interpreter: zBehaviourProfile, identity: zBehaviourProfile }).strict(),
  categories: z.record(zSlug, zBehaviourProfile).default({}),
  families: z.record(zSlug, zBehaviourProfile).default({}),
}).strict();
export type BehaviourConfig = z.infer<typeof zBehaviourConfig>;

export interface KnowledgeBase {
  /** Content hash of the loaded seed or the database revision. */
  version: string;
  categories: KbCategory[];
  families: KbFamily[];
  signatures: KbSignature[];
  endpoints: KbEndpoint[];
  /** YARA sources by file name. */
  yara: Record<string, string>;
  /** Behaviour profiles; absent = the built-in defaults (kb/behaviour.ts). */
  behaviour?: BehaviourConfig;
}
