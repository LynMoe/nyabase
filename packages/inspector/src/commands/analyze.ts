import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zInspectionSnapshot } from '@nyabase/common';
import { loadFactsDir } from '../analyzers/binary-facts.js';
import { NyabaseAttribution, loadInventory } from '../attribution/nyabase.js';
import { requiredOption, stringOption, type Command } from '../cli-args.js';
import { defaultKbDir } from '../kb/default-dir.js';
import { loadKb } from '../kb/load.js';
import { loadVerdictFile } from '../kb/verdicts.js';
import { runPipeline } from '../pipeline/run.js';
import { renderMarkdown } from '../pipeline/report.js';

export const analyzeCommand: Command = {
  summary: 'run the rule pipeline over a sensor snapshot and write a findings report',
  usage: 'analyze --snapshot FILE [--facts-dir DIR] [--kb DIR] [--inventory FILE] [--verdicts FILE] --out DIR',
  options: { snapshot: 'string', 'facts-dir': 'string', kb: 'string', inventory: 'string', verdicts: 'string', out: 'string' },
  run(args, io) {
    const snapshotFile = requiredOption(args, 'snapshot');
    const outDir = requiredOption(args, 'out');
    const loaded = loadKb(stringOption(args, 'kb') ?? defaultKbDir());
    const snapshot = zInspectionSnapshot.parse(JSON.parse(readFileSync(snapshotFile, 'utf8')));
    const factsDir = stringOption(args, 'facts-dir');
    const facts = factsDir ? loadFactsDir(factsDir) : null;
    for (const problem of facts?.problems ?? []) io.err(`facts: ${problem}`);
    const inventoryFile = stringOption(args, 'inventory');
    const provider = new NyabaseAttribution(inventoryFile ? loadInventory(inventoryFile) : new Map());

    const verdictsFile = stringOption(args, 'verdicts');
    const verdicts = verdictsFile ? loadVerdictFile(verdictsFile, loaded.kb) : undefined;

    const result = runPipeline({ snapshot, loaded, provider, binaryFacts: facts?.facts, verdicts });
    mkdirSync(outDir, { recursive: true });
    const write = (name: string, content: unknown): void => {
      writeFileSync(join(outDir, name), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
    };
    write('report.json', result.report);
    write('report.md', renderMarkdown(result.report));
    write('findings.json', result.fused.findings);
    write('evidence.json', result.evidence);
    const c = result.report.counts;
    io.out(`${c.workloads} workloads, ${c.processes} processes: findings definite ${c.findings.definite} / strong ${c.findings.strong} / weak ${c.findings.weak}; ${c.undecided} undecided binaries / ${c.undecidedProcesses} processes (${c.undecidedWorthALook} worth a look); ${c.missingFacts} executables without facts -> ${outDir}`);
    return 0;
  },
};
