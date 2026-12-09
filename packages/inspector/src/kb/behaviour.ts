import type { BehaviourConfig, BehaviourProfile, KnowledgeBase } from './format.js';

/*
 * Behaviour profile lookup. The shipped values live in kb/behaviour.yaml; these are the fallbacks for a
 * knowledge base without that file (the test fixture, an older database copy).
 */

export const BUILTIN_BEHAVIOUR: BehaviourConfig = {
  defaults: {
    native: { listen: 'loopback', inbound: 'own', outboundPorts: [80, 443], maxPeers: 32 },
    interpreter: { listen: 'any', inbound: 'own', outboundPorts: [80, 443], maxPeers: 64 },
    identity: { listen: 'any', inbound: 'own', outboundPorts: 'any', maxPeers: 64 },
  },
  categories: {},
  families: {},
};

export type ProfileKind = 'native' | 'interpreter' | 'identity';

export interface ResolvedProfile {
  /** `family:<id>`, `category:<id>`, `default:<kind>`. */
  id: string;
  profile: BehaviourProfile;
}

/** Profile for a claim (family first, then category), else the default of the group kind. */
export function resolveProfile(kb: Pick<KnowledgeBase, 'behaviour'>, claim: { family: string | null; category: string | null }, fallback: ProfileKind): ResolvedProfile {
  const config = kb.behaviour ?? BUILTIN_BEHAVIOUR;
  const family = claim.family === null ? undefined : config.families[claim.family];
  if (claim.family !== null && family) return { id: `family:${claim.family}`, profile: family };
  const category = claim.category === null ? undefined : config.categories[claim.category];
  if (claim.category !== null && category) return { id: `category:${claim.category}`, profile: category };
  return { id: `default:${fallback}`, profile: config.defaults[fallback] };
}

/** Behaviour entries naming a category or family the knowledge base does not have. */
export function behaviourProblems(kb: KnowledgeBase): string[] {
  const config = kb.behaviour;
  if (!config) return [];
  const categories = new Set(kb.categories.map((c) => c.id));
  const families = new Set(kb.families.map((f) => f.id));
  return [
    ...Object.keys(config.categories).filter((id) => !categories.has(id)).map((id) => `behaviour.yaml: unknown category ${id}`),
    ...Object.keys(config.families).filter((id) => !families.has(id)).map((id) => `behaviour.yaml: unknown family ${id}`),
  ];
}
