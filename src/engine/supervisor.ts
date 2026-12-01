import {
  BacktestResult,
  OptimisationSearchSummary,
  StrategyDefinition,
  SupervisorFinding,
  SupervisorReviewPackage,
  SupervisorSeverity,
  SupervisorVerdict,
  SupervisorVerdictCode,
} from '../types/quant';

export interface BuildReviewPackageInput {
  phase: string;
  gitCommitSha?: string;
  diffAvailable?: boolean;
  taskAndAcceptanceCriteria: string;
  changedFiles: string[];
  relevantFiles: { path: string; excerpt: string }[];
  codeDiffs: string;
  testCommandsAndOutput: string;
  knownLimitationsAndDefects: string[];
  questionsForSupervisor: string[];
  activeStrategy?: StrategyDefinition | null;
  latestBacktest?: BacktestResult | null;
  optimisationSummary?: OptimisationSearchSummary | null;
}

export const QUANT_FORMULA_SPECIFICATIONS: string[] = [
  '1. Bar-Level Annualized Sharpe Ratio: SR = (mean(r_bar) / std(r_bar)) * sqrt(periodsPerYear), where r_bar = (E_t - E_{t-1}) / E_{t-1} on bar equity snapshots (trade-level sqrt(252) scaling is disabled).',
  '2. Bar-Level Annualized Sortino & Newey-West HAC: Sortino uses downside deviation; HAC standard errors apply Bartlett-weighted autocorrelation lags alongside IID t-statistics.',
  '3. Deflated Sharpe Ratio (Bailey & Lopez de Prado 2014): DSR adjusts for skewness, kurtosis, sample length, and empirical cross-trial Sharpe variance across N optimization trials.',
  '4. Combinatorially Symmetric Cross-Validation (CSCV) PBO: Evaluates symmetric half-partitions C(S, S/2) of aligned trial return series.',
  '5. Overnight Rollover Swap: Applied across configurable rolloverHourUtc with tripleSwapDay multiplier (disabled for 24/7 crypto) and currency-converted notional/PnL.',
  '6. Gap-Fill & Short Ask Execution: Bar-open gaps fill at executable Bid (long) / Ask (short); short MTM, MAE/MFE, and stop-outs mark against Ask.',
  '7. Monte Carlo Separation: Peak-to-Trough Drawdown Breach tracks max DD >= drawdownBreachThresholdPct; Capital Depletion (actualRuinProbabilityPct) tracks minimum equity <= 10% of initial capital.',
  '8. Chronological Walk-Forward: Strict trainEndTs < testStartTs with prior-bar indicator warmup and untouched final holdout slice.',
];

export function computeCanonicalPackageHash(payload: {
  phase: string;
  gitCommitSha: string;
  changedFiles: string[];
  codeDiffs: string;
  testCommandsAndOutput: string;
  relevantFiles: { path: string; excerpt: string }[];
}): string {
  const canonical = JSON.stringify({
    phase: payload.phase,
    gitCommitSha: payload.gitCommitSha,
    changedFiles: [...payload.changedFiles].sort(),
    codeDiffs: payload.codeDiffs,
    testCommandsAndOutput: payload.testCommandsAndOutput,
    relevantFiles: payload.relevantFiles.map((f) => ({ path: f.path, excerpt: f.excerpt })),
  });
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < canonical.length; i++) {
    const c = canonical.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const partA = (h1 >>> 0).toString(16).padStart(8, '0');
  const partB = (h2 >>> 0).toString(16).padStart(8, '0');
  const partC = ((h1 ^ h2) >>> 0).toString(16).padStart(8, '0');
  const partD = (Math.imul(h1 ^ 0xdeadbeef, h2 | 1) >>> 0).toString(16).padStart(8, '0');
  return `pkg_${partA}${partB}${partC}${partD}`;
}

export function buildSupervisorReviewPackage(
  input: BuildReviewPackageInput
): SupervisorReviewPackage {
  const extraContext: string[] = [];
  if (input.activeStrategy) {
    extraContext.push(
      `Active EA: ${input.activeStrategy.name} (${input.activeStrategy.engine.toUpperCase()}, ${input.activeStrategy.params.length} inputs, compiledValid=${input.activeStrategy.compiledValid})`
    );
  }
  if (input.latestBacktest) {
    const b = input.latestBacktest;
    extraContext.push(
      `Latest Run [${b.id}]: backend=${b.executionBackend}, executed=${b.executed}, provenance=${b.provenanceType} (synthetic=${b.isSyntheticData}), trades=${b.analytics.totalTrades}, net=$${b.analytics.netProfit.toFixed(2)}, dd=${b.analytics.maxDrawdownPct.toFixed(2)}%, barSharpe=${b.analytics.sharpeRatio.toFixed(2)}, dsr=${b.analytics.advancedStats?.deflatedSharpeRatio ?? 'n/a'}`
    );
  }
  if (input.optimisationSummary) {
    const o = input.optimisationSummary;
    extraContext.push(
      `Latest Sweep: algo=${o.algorithm}, executed=${o.totalExecuted}/${o.totalPlanned}, profitable=${o.profitableCount}, PBO=${o.pboEstimatePct ?? 'n/a'}%`
    );
  }

  const gitCommitSha = input.gitCommitSha || 'UNAVAILABLE';
  const diffAvailable = Boolean(input.diffAvailable);
  const codeDiffs =
    input.codeDiffs ||
    (diffAvailable
      ? 'Clean working tree relative to HEAD (no uncommitted diff).'
      : 'UNAVAILABLE: Real git diff unavailable in current runtime.');

  const reviewPackageHash = computeCanonicalPackageHash({
    phase: input.phase,
    gitCommitSha,
    changedFiles: input.changedFiles,
    codeDiffs,
    testCommandsAndOutput: input.testCommandsAndOutput,
    relevantFiles: input.relevantFiles,
  });

  return {
    packageId: `REV-${Date.now().toString(36).toUpperCase()}`,
    createdAt: new Date().toISOString(),
    phase: input.phase,
    gitCommitSha,
    diffAvailable,
    reviewPackageHash,
    taskAndAcceptanceCriteria: [
      input.taskAndAcceptanceCriteria,
      extraContext.length > 0 ? `\nRuntime Context:\n- ${extraContext.join('\n- ')}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    changedFiles: input.changedFiles,
    relevantFiles: input.relevantFiles,
    codeDiffs,
    testCommandsAndOutput: input.testCommandsAndOutput,
    quantitativeFormulas: QUANT_FORMULA_SPECIFICATIONS,
    knownLimitationsAndDefects: input.knownLimitationsAndDefects,
    questionsForSupervisor: input.questionsForSupervisor,
  };
}

export function renderReviewPackageMarkdown(pkg: SupervisorReviewPackage): string {
  const fileBlocks = pkg.relevantFiles
    .map(
      (f) => `### File: \`${f.path}\`\n\`\`\`ts\n${f.excerpt.slice(0, 8000)}\n\`\`\``
    )
    .join('\n\n');

  return `# MEVO QUANT LAB — Independent ChatGPT Supervisor Review Package

- **Package ID:** \`${pkg.packageId}\`
- **Git Commit SHA:** \`${pkg.gitCommitSha}\`
- **Diff Available:** ${pkg.diffAvailable ? 'Yes' : 'No (Hosted/Clean Snapshot)'}
- **Review Package Hash:** \`${pkg.reviewPackageHash}\`
- **Created At (UTC):** ${pkg.createdAt}
- **Phase / Scope:** ${pkg.phase}
- **Supervision Mode:** MODE A — Manual ChatGPT Review (Never auto-approved)

---

## 1. Development Task & Acceptance Criteria
${pkg.taskAndAcceptanceCriteria}

## 2. Files Changed by Primary Builder (Gemini)
${pkg.changedFiles.length > 0 ? pkg.changedFiles.map((f) => `- \`${f}\``).join('\n') : '_None reported by git status._'}

## 3. Relevant Source-Code Files
${fileBlocks || '_No file excerpts attached._'}

## 4. Before-and-After Code Differences
\`\`\`diff
${pkg.codeDiffs}
\`\`\`

## 5. Test Commands & Actual Output
\`\`\`
${pkg.testCommandsAndOutput}
\`\`\`

## 6. Quantitative Calculations & Formulas
${pkg.quantitativeFormulas.map((q) => `- ${q}`).join('\n')}

## 7. Known Limitations & Unresolved Defects
${pkg.knownLimitationsAndDefects.map((l) => `- ${l}`).join('\n')}

## 8. Questions Requiring Independent Review
${pkg.questionsForSupervisor.map((q, i) => `${i + 1}. ${q}`).join('\n')}

---

## Required Structured Verdict Format (Paste Back Into MEVO QUANT LAB)
Please respond strictly with a JSON object matching this schema so it can be imported directly:
\`\`\`json
{
  "packageId": "${pkg.packageId}",
  "commitSha": "${pkg.gitCommitSha}",
  "reviewPackageHash": "${pkg.reviewPackageHash}",
  "verdict": "APPROVE | REQUEST_CHANGES | BLOCKED | INSUFFICIENT_EVIDENCE",
  "summary": "Concise independent technical and quantitative assessment",
  "findings": [
    {
      "id": "F-001",
      "severity": "CRITICAL | HIGH | MEDIUM | LOW",
      "file": "path/to/file.ts",
      "lines": "10-42",
      "description": "Concrete defect description",
      "whyItMatters": "Quantitative, security, or execution impact",
      "reproductionSteps": "Steps to reproduce",
      "recommendedCorrection": "Specific fix",
      "requiredVerificationTest": "Exact unit/integration test needed"
    }
  ]
}
\`\`\`
`;
}

const VALID_VERDICTS = new Set<SupervisorVerdictCode>([
  'APPROVE',
  'REQUEST_CHANGES',
  'BLOCKED',
  'INSUFFICIENT_EVIDENCE',
]);

const VALID_SEVERITIES = new Set<SupervisorSeverity>(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']);

export function hasBlockingFindings(findings: SupervisorFinding[]): boolean {
  return findings.some(
    (f) => !f.resolved && (f.severity === 'CRITICAL' || f.severity === 'HIGH')
  );
}

/**
 * Parses and enforces release-gate rules on a Supervisor Verdict returned from
 * either ChatGPT Free (Mode A) or OpenAI API (Mode B).
 * - Forces all imported findings to resolved=false (builder cannot pre-resolve via JSON import)
 * - Blocks APPROVE when unresolved CRITICAL/HIGH findings exist
 * - Detects stale commit/reviewPackageHash mismatch and downgrades APPROVE -> REQUEST_CHANGES
 */
export function parseSupervisorVerdictInput(
  rawText: string,
  meta: {
    fallbackPackageId?: string;
    expectedCommitSha?: string;
    expectedReviewPackageHash?: string;
    mode: 'manual_chatgpt_free' | 'openai_api';
    model: string;
    tokenUsage?: SupervisorVerdict['tokenUsage'];
    estimatedCostUsd?: number;
  }
): SupervisorVerdict {
  const trimmed = rawText.trim();
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidateJson = fencedMatch ? fencedMatch[1].trim() : trimmed;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(candidateJson) as Record<string, unknown>;
  } catch {
    throw new Error(
      'Unable to parse Supervisor Verdict as JSON. Paste the JSON verdict block returned by ChatGPT.'
    );
  }

  const rawVerdict = String(parsed.verdict || '').toUpperCase().trim() as SupervisorVerdictCode;
  let verdict: SupervisorVerdictCode = VALID_VERDICTS.has(rawVerdict)
    ? rawVerdict
    : 'INSUFFICIENT_EVIDENCE';

  const rawFindings = Array.isArray(parsed.findings) ? parsed.findings : [];
  const findings: SupervisorFinding[] = rawFindings.map((item, idx) => {
    const obj = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const rawSev = String(obj.severity || 'MEDIUM').toUpperCase().trim() as SupervisorSeverity;
    const importedResolvedClaimed = Boolean(obj.resolved);
    return {
      id: String(obj.id || `F-${String(idx + 1).padStart(3, '0')}`),
      severity: VALID_SEVERITIES.has(rawSev) ? rawSev : 'MEDIUM',
      file: String(obj.file || 'unspecified'),
      lines: String(obj.lines || 'n/a'),
      description: String(obj.description || 'No description supplied.'),
      whyItMatters: String(obj.whyItMatters || 'Requires technical clarification.'),
      reproductionSteps: String(obj.reproductionSteps || 'Inspect referenced file and run test suite.'),
      recommendedCorrection: String(obj.recommendedCorrection || 'Address defect and add verification test.'),
      requiredVerificationTest: String(obj.requiredVerificationTest || 'Automated regression test required.'),
      // Enforce builder/reviewer separation: imported JSON findings always start unresolved
      resolved: false,
      importedResolvedClaimed: importedResolvedClaimed || undefined,
    };
  });

  const commitSha =
    typeof parsed.commitSha === 'string' && parsed.commitSha.trim()
      ? parsed.commitSha.trim()
      : undefined;
  const reviewPackageHash =
    typeof parsed.reviewPackageHash === 'string' && parsed.reviewPackageHash.trim()
      ? parsed.reviewPackageHash.trim()
      : undefined;

  let bindingStatus: SupervisorVerdict['bindingStatus'] = 'UNBOUND';
  let hashMatched: boolean | undefined;

  const hasExpectedCommit =
    Boolean(meta.expectedCommitSha) && meta.expectedCommitSha !== 'UNAVAILABLE';
  const hasExpectedHash = Boolean(meta.expectedReviewPackageHash);

  if (reviewPackageHash && hasExpectedHash) {
    hashMatched = reviewPackageHash === meta.expectedReviewPackageHash;
    bindingStatus = hashMatched ? 'MATCHED' : 'MISMATCH';
  } else if (commitSha && hasExpectedCommit) {
    hashMatched = commitSha === meta.expectedCommitSha;
    bindingStatus = hashMatched ? 'MATCHED' : 'MISMATCH';
  }

  let summary = String(parsed.summary || 'Supervisor review recorded.');

  // Stale commit / mismatched review package hash invalidates an APPROVE verdict
  if (bindingStatus === 'MISMATCH') {
    if (verdict === 'APPROVE') {
      verdict = 'REQUEST_CHANGES';
    }
    summary = `[BINDING MISMATCH — Re-review required for current commit/hash] ${summary}`;
  }

  // Independent release gate: CRITICAL or HIGH unresolved findings cannot be APPROVE
  if (verdict === 'APPROVE' && hasBlockingFindings(findings)) {
    verdict = 'BLOCKED';
  }

  return {
    packageId: String(parsed.packageId || meta.fallbackPackageId || 'REV-MANUAL'),
    mode: meta.mode,
    isAutomaticallySupervised: meta.mode === 'openai_api',
    model: meta.model,
    verdict,
    summary,
    findings,
    reviewedAt: new Date().toISOString(),
    commitSha,
    reviewPackageHash,
    hashMatched,
    bindingStatus,
    tokenUsage: meta.tokenUsage,
    estimatedCostUsd: meta.estimatedCostUsd,
  };
}
