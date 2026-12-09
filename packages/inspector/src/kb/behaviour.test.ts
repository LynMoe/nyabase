import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILTIN_BEHAVIOUR, resolveProfile } from './behaviour.js';
import { checkKb } from './check.js';
import { defaultKbDir } from './default-dir.js';
import { KbLoadError, loadKb, readKbDir } from './load.js';

const CATEGORY = `- id: devtools
  name: 开发工具
  allowed: true
  defaultDisposition: ignore
  description: d
  evidenceNeeded: e
  userNotice: u
`;
const FAMILY = `- id: tool
  category: devtools
  name: Tool
`;
const PROFILE = '{ listen: loopback, inbound: own, outboundPorts: [80, 443], maxPeers: 32 }';
const doc = (extra: string) => `defaults:\n  native: ${PROFILE}\n  interpreter: ${PROFILE}\n  identity: ${PROFILE}\n${extra}`;

function seed(behaviour: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-behaviour-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'categories.yaml'), CATEGORY);
  writeFileSync(join(dir, 'families.yaml'), FAMILY);
  if (behaviour !== null) writeFileSync(join(dir, 'behaviour.yaml'), behaviour);
  return dir;
}

describe('behaviour profiles', () => {
  it('the shipped file parses and names only known categories and families', () => {
    const { kb, problems } = readKbDir(defaultKbDir());
    expect(problems).toEqual([]);
    expect(checkKb(kb).problems).toEqual([]);
    expect(Object.keys(kb.behaviour?.categories ?? {})).toEqual(expect.arrayContaining(['devtools', 'tracking', 'sources', 'sync_relay', 'ide_tunnel']));
    expect(kb.behaviour?.families['cli-proxy-api']).toMatchObject({ listen: 'any', inbound: 'own' });
  });

  it('a knowledge base without the file falls back to the built-in defaults', () => {
    const loaded = loadKb(seed(null));
    expect(loaded.kb.behaviour).toBeUndefined();
    expect(resolveProfile(loaded.kb, { family: 'tool', category: 'devtools' }, 'native')).toEqual({ id: 'default:native', profile: BUILTIN_BEHAVIOUR.defaults.native });
  });

  it('resolves family, then category, then the default', () => {
    const loaded = loadKb(seed(doc(`categories:\n  devtools: { listen: any, inbound: any, outboundPorts: any, maxPeers: 5 }\nfamilies:\n  tool: { listen: any, inbound: none, outboundPorts: [22], maxPeers: 7 }\n`)));
    expect(resolveProfile(loaded.kb, { family: 'tool', category: 'devtools' }, 'native')).toMatchObject({ id: 'family:tool', profile: { maxPeers: 7 } });
    expect(resolveProfile(loaded.kb, { family: null, category: 'devtools' }, 'native')).toMatchObject({ id: 'category:devtools', profile: { maxPeers: 5 } });
    expect(resolveProfile(loaded.kb, { family: null, category: 'other' }, 'identity').id).toBe('default:identity');
  });

  it('rejects unknown ids, ports outside 1-65535, maxPeers below 1 and unknown keys', () => {
    const problems = (extra: string): string => {
      try {
        loadKb(seed(doc(extra)));
        return '';
      } catch (error) {
        return error instanceof KbLoadError ? error.problems.join('\n') : String(error);
      }
    };
    expect(problems('categories:\n  nope: ' + PROFILE + '\n')).toMatch(/unknown category nope/);
    expect(problems('families:\n  nope: ' + PROFILE + '\n')).toMatch(/unknown family nope/);
    expect(problems('families:\n  tool: { listen: loopback, inbound: own, outboundPorts: [0], maxPeers: 1 }\n')).toMatch(/outboundPorts/);
    expect(problems('families:\n  tool: { listen: loopback, inbound: own, outboundPorts: [65536], maxPeers: 1 }\n')).toMatch(/outboundPorts/);
    expect(problems('families:\n  tool: { listen: loopback, inbound: own, outboundPorts: [80], maxPeers: 0 }\n')).toMatch(/maxPeers/);
    expect(problems('families:\n  tool: { listen: nowhere, inbound: own, outboundPorts: [80], maxPeers: 1 }\n')).toMatch(/listen/);
    expect(problems('families:\n  tool: { listen: any, inbound: own, outboundPorts: [80], maxPeers: 1, extra: 1 }\n')).toMatch(/extra|Unrecognized/i);
    expect(problems('')).toBe('');
  });
});
