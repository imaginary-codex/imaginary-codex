import fs from 'node:fs';
import path from 'node:path';
import type { CaseAuditVerdict, OverallVerdictStatus } from '../types.js';

export interface RunSummaryStats {
  run_id: string;
  generated_at: string;
  total_cases: number;
  counts: Record<OverallVerdictStatus, number>;
  slots: Array<{
    slot_id: string;
    provider_trust: string;
    cache_mode: string;
    total: number;
    pass: number;
    pass_recovery: number;
    warn: number;
    fail: number;
    infra_error: number;
    unverified_l1_only: number;
    avg_mcp_calls: number;
    max_concurrent: number;
    avg_l2_worst_score: number | null;
  }>;
}

export function buildRunSummary(
  runId: string,
  verdicts: CaseAuditVerdict[],
): RunSummaryStats {
  const counts: Record<OverallVerdictStatus, number> = {
    PASS: 0,
    PASS_RECOVERY: 0,
    WARN: 0,
    FAIL: 0,
    INFRA_ERROR: 0,
    UNVERIFIED_L1_ONLY: 0,
  };

  const bySlot = new Map<string, CaseAuditVerdict[]>();
  for (const v of verdicts) {
    counts[v.overall_status] += 1;
    const arr = bySlot.get(v.slot_id) ?? [];
    arr.push(v);
    bySlot.set(v.slot_id, arr);
  }

  const slots = Array.from(bySlot.entries()).map(([slotId, list]) => {
    const first = list[0]!;
    const totalCalls = list.reduce((acc, v) => acc + v.l1.total_mcp_calls, 0);
    const maxConcurrent = list.reduce(
      (acc, v) => Math.max(acc, v.l1.max_concurrent_in_flight),
      0,
    );
    const l2Scores = list
      .map((v) => v.l2?.worst_score)
      .filter((s): s is number => typeof s === 'number');

    return {
      slot_id: slotId,
      provider_trust: first.provider_trust,
      cache_mode: first.cache_mode,
      total: list.length,
      pass: list.filter((v) => v.overall_status === 'PASS').length,
      pass_recovery: list.filter((v) => v.overall_status === 'PASS_RECOVERY')
        .length,
      warn: list.filter((v) => v.overall_status === 'WARN').length,
      fail: list.filter((v) => v.overall_status === 'FAIL').length,
      infra_error: list.filter((v) => v.overall_status === 'INFRA_ERROR')
        .length,
      unverified_l1_only: list.filter(
        (v) => v.overall_status === 'UNVERIFIED_L1_ONLY',
      ).length,
      avg_mcp_calls: list.length > 0 ? Number((totalCalls / list.length).toFixed(2)) : 0,
      max_concurrent: maxConcurrent,
      avg_l2_worst_score:
        l2Scores.length > 0
          ? Number(
              (l2Scores.reduce((a, b) => a + b, 0) / l2Scores.length).toFixed(2),
            )
          : null,
    };
  });

  return {
    run_id: runId,
    generated_at: new Date().toISOString(),
    total_cases: verdicts.length,
    counts,
    slots,
  };
}

export function renderFullReportMarkdown(
  summary: RunSummaryStats,
  verdicts: CaseAuditVerdict[],
): string {
  const lines: string[] = [
    `# Eval Run Report — \`${summary.run_id}\``,
    '',
    `- Generated at: \`${summary.generated_at}\``,
    `- Total evaluated slot×case runs: **${summary.total_cases}**`,
    `- Status breakdown: PASS=${summary.counts.PASS}, PASS_RECOVERY=${summary.counts.PASS_RECOVERY}, WARN=${summary.counts.WARN}, FAIL=${summary.counts.FAIL}, INFRA_ERROR=${summary.counts.INFRA_ERROR}, UNVERIFIED_L1_ONLY=${summary.counts.UNVERIFIED_L1_ONLY}`,
    '',
    '## Slot Overview',
    '',
    '| Slot | Provider Trust | Cache Mode | Total | PASS | PASS_REC | WARN | FAIL | INFRA | UNVERIFIED | Avg Hops | Max Conc | Avg L2 Worst |',
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
  ];

  for (const s of summary.slots) {
    lines.push(
      `| \`${s.slot_id}\` | \`${s.provider_trust}\` | \`${s.cache_mode}\` | ${s.total} | ${s.pass} | ${s.pass_recovery} | ${s.warn} | ${s.fail} | ${s.infra_error} | ${s.unverified_l1_only} | ${s.avg_mcp_calls} | ${s.max_concurrent} | ${s.avg_l2_worst_score ?? 'N/A'} |`,
    );
  }

  lines.push('', '## Per-Case Verdicts', '');
  lines.push(
    '| Slot | Case | Status | L1 | Hops | Max Conc | Suspect Quotes | L2 Worst | L3 Verdict |',
    '| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
  );

  for (const v of verdicts) {
    lines.push(
      `| \`${v.slot_id}\` | \`${v.case_id}\` | **${v.overall_status}** | ${v.l1.status} | ${v.l1.total_mcp_calls} | ${v.l1.max_concurrent_in_flight} | ${v.l1.suspect_quotes.length} | ${v.l2?.worst_score?.toFixed(2) ?? '-'} | ${v.l3?.verdict ?? '-'} |`,
    );
  }

  return lines.join('\n') + '\n';
}

export function renderRedListMarkdown(
  summary: RunSummaryStats,
  verdicts: CaseAuditVerdict[],
): string {
  const redItems = verdicts.filter(
    (v) =>
      v.overall_status === 'FAIL' ||
      v.overall_status === 'INFRA_ERROR' ||
      v.overall_status === 'UNVERIFIED_L1_ONLY' ||
      Boolean(
        v.l3?.violations.some((item) => item.severity === 'P0' || item.severity === 'P1'),
      ),
  );

  const lines: string[] = [
    `# Red List (Exceptions & Severe Violations) — \`${summary.run_id}\``,
    '',
    `- Total cases: ${summary.total_cases} | Red-list items: **${redItems.length}**`,
    '',
  ];

  if (redItems.length === 0) {
    lines.push('No FAIL / INFRA_ERROR / UNVERIFIED_L1_ONLY / P0-P1 items found.');
    return lines.join('\n') + '\n';
  }

  for (const v of redItems) {
    lines.push(
      `## [${v.overall_status}] \`${v.slot_id}\` × \`${v.case_id}\` (\`${v.provider_trust}\` / \`${v.cache_mode}\`)`,
    );
    const keyFindings = v.l1.findings.filter(
      (f) => f.severity === 'HARD_FAIL' || f.severity === 'HARD_ALERT',
    );
    if (keyFindings.length > 0) {
      lines.push('- **L1 Findings**:');
      for (const f of keyFindings) {
        lines.push(`  - \`[${f.rule_id}/${f.severity}] ${f.code}\`: ${f.message}`);
      }
    }
    if (v.l3) {
      lines.push(`- **L3 Judge** (\`${v.l3.judge_model}\` → \`${v.l3.verdict}\`): ${v.l3.summary}`);
      for (const viol of v.l3.violations.filter(
        (item) => item.severity === 'P0' || item.severity === 'P1',
      )) {
        lines.push(
          `  - \`[${viol.severity}] ${viol.code}\` (fix: \`${viol.suggested_fix_layer}\`): ${viol.evidence_gap}`,
        );
      }
    } else if (v.overall_status === 'UNVERIFIED_L1_ONLY') {
      lines.push('- **Note**: L2 semantic audit was skipped and L3 did not run; do not treat as PASS.');
    } else if (v.overall_status === 'INFRA_ERROR') {
      lines.push(
        v.l3_error
          ? `- **Infra Error (L3 Judge)**: ${v.l3_error}`
          : '- **Infra Error**: Turn timed out, exited non-zero, produced empty answer, or hit missing warm seed / L3 parse failure (inspect `meta.json` and `turns.json`).',
      );
    }
    lines.push('');
  }

  return lines.join('\n') + '\n';
}

export function renderDesensitizedMilestoneSummary(params: {
  summary: RunSummaryStats;
  verdicts: CaseAuditVerdict[];
  allowUnverified?: boolean;
}): string {
  const { summary, verdicts, allowUnverified } = params;
  const unverifiedCount = summary.counts.UNVERIFIED_L1_ONLY;

  if (unverifiedCount > 0 && !allowUnverified) {
    throw new Error(
      `Refusing to export milestone summary: run contains ${unverifiedCount} UNVERIFIED_L1_ONLY case(s). Re-run with full L2/L3 audit or pass --allow-unverified.`,
    );
  }

  const lines: string[] = [
    `# Milestone Eval Summary — \`${summary.run_id}\``,
    '',
  ];

  if (unverifiedCount > 0) {
    lines.push(
      `> [!WARNING] Contains ${unverifiedCount} \`UNVERIFIED_L1_ONLY\` case(s) (exported via \`--allow-unverified\`; L1-only checks must NOT be treated as semantic PASS).`,
      '',
    );
  }

  lines.push(
    `- Generated at: \`${summary.generated_at}\``,
    `- Total cases: ${summary.total_cases} (PASS=${summary.counts.PASS}, PASS_RECOVERY=${summary.counts.PASS_RECOVERY}, WARN=${summary.counts.WARN}, FAIL=${summary.counts.FAIL}, INFRA_ERROR=${summary.counts.INFRA_ERROR}, UNVERIFIED_L1_ONLY=${summary.counts.UNVERIFIED_L1_ONLY})`,
    '',
    '## Slot Summary (Desensitized — Zero Wiki Excerpts)',
    '',
    '| Slot | Provider Trust | Cache Mode | Total | PASS | PASS_REC | WARN | FAIL | INFRA | UNVERIFIED | Avg Hops | Max Conc | Avg L2 Worst |',
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
  );

  for (const s of summary.slots) {
    lines.push(
      `| \`${s.slot_id}\` | \`${s.provider_trust}\` | \`${s.cache_mode}\` | ${s.total} | ${s.pass} | ${s.pass_recovery} | ${s.warn} | ${s.fail} | ${s.infra_error} | ${s.unverified_l1_only} | ${s.avg_mcp_calls} | ${s.max_concurrent} | ${s.avg_l2_worst_score ?? 'N/A'} |`,
    );
  }

  lines.push('', '## Case Status Matrix (Codes Only)', '');
  lines.push('| Slot | Case | Provider Trust | Status | L1 Codes | L3 Verdict |');
  lines.push('| :--- | :--- | :---: | :---: | :--- | :---: |');

  for (const v of verdicts) {
    const codes = Array.from(new Set(v.l1.findings.map((f) => f.code))).join(', ') || '-';
    lines.push(
      `| \`${v.slot_id}\` | \`${v.case_id}\` | \`${v.provider_trust}\` | **${v.overall_status}** | ${codes} | ${v.l3?.verdict ?? '-'} |`,
    );
  }

  return lines.join('\n') + '\n';
}

export function writeRunReports(
  runDir: string,
  runId: string,
  verdicts: CaseAuditVerdict[],
): RunSummaryStats {
  const summary = buildRunSummary(runId, verdicts);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(
    path.join(runDir, 'summary.json'),
    JSON.stringify(summary, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(runDir, 'report.md'),
    renderFullReportMarkdown(summary, verdicts),
    'utf8',
  );
  fs.writeFileSync(
    path.join(runDir, 'red-list.md'),
    renderRedListMarkdown(summary, verdicts),
    'utf8',
  );
  return summary;
}
