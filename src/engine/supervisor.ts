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
  '1. Bar-Level Annualized Sharpe Ratio: SR = (mean(r_bar) / std(r_bar)) * sqrt(periodsPerYear), where r_bar = (E_t - E_{t-1}) / E_{t-1} on equally spaced bar equity snapshots (trade-level sqrt(252) scaling is strictly disabled).',
  '2. Bar-Level Annualized Sortino Ratio: Sortino = (mean(r_bar) / sqrt(sum_{r_bar < 0}(r_bar^2) / (N - 1))) * sqrt(periodsPerYear).',
  '3. Deflated Sharpe Ratio (Bailey & Lopez de Prado 2014): DSR = Phi( ((SR_hat - SR_0) * sqrt(T - 1)) / sqrt(1 - skew*SR_hat + ((kurt - 1)/4)*SR_hat^2) ), adjusting for skewness, kurtosis, sample bars T, and N optimization trials.',
  '4. Overnight Rollover Swap: Applied across UTC day boundaries with 3x multiplier on Wednesday UTC for spot FX/Commodities.',
  '5. Gap-Fill Execution: If bar.open breaches SL or TP discontinuously, exit executes at bar.open rather than idealized trigger level.',
  '6. Margin Stop-Out: Forced stop_out liquidation when (equity / usedMargin) * 100 <= instrumentSpec.stopOutLevelPct.',
  '7. Monte Carlo Separation: Drawdown Breach Probability tracks DD >= ruinThresholdPct; Actual Account Ruin tracks minimum equity <= 10% of initial capital.',
  '8. Chronological Walk-Forward: Strict trainMaxTs < testMinTs across rolling/anchored folds plus untouched final holdout slice.',
];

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

  return {
    packageId: `REV-${Date.now().toString(36).toUpperCase()}`,
    createdAt: new Date().toISOString(),
    phase: input.phase,
    taskAndAcceptanceCriteria: [
      input.taskAndAcceptanceCriteria,
      extraContext.length > 0 ? `\nRuntime Context:\n- ${extraContext.join('\n- ')}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    changedFiles: input.changedFiles,
    relevantFiles: input.relevantFiles,
    codeDiffs: input.codeDiffs || 'No inline git diff supplied; inspect full source excerpts above.',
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
- **Created At (UTC):** ${pkg.createdAt}
- **Phase / Scope:** ${pkg.phase}
- **Supervision Mode:** MODE A — Manual ChatGPT Review (Never auto-approved)

---

## 1. Development Task & Acceptance Criteria
${pkg.taskAndAcceptanceCriteria}

## 2. Files Changed by Primary Builder (Gemini)
${pkg.changedFiles.map((f) => `- \`${f}\``).join('\n')}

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
 * CRITICAL or HIGH unresolved findings automatically block APPROVE -> BLOCKED.
 */
export function parseSupervisorVerdictInput(
  rawText: string,
  meta: {
    fallbackPackageId?: string;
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
      resolved: Boolean(obj.resolved),
    };
  });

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
    summary: String(parsed.summary || 'Supervisor review recorded.'),
    findings,
    reviewedAt: new Date().toISOString(),
    tokenUsage: meta.tokenUsage,
    estimatedCostUsd: meta.estimatedCostUsd,
  };
}
