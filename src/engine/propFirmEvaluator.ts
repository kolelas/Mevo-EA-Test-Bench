import type {
  AffiliateLinkResolverContract,
  BacktestResult,
  PropEvaluationBatchReport,
  PropEvaluationDailySnapshot,
  PropEvaluationEvent,
  PropEvaluationFailureCategory,
  PropEvaluationProfile,
  PropEvaluationRunResult,
  PropEvaluationStatus,
  PropEvaluationSummaryStats,
  PropEvaluationTimelinePoint,
  TradeRecord,
  VerifiedAffiliatePartnerRecord,
} from '../types/quant';
import { computeConfigFingerprint } from './workspaceHelpers';

export const PROP_EVALUATION_ENGINE_VERSION = 'mevo-prop-eval-sim-v1.0';

export const PROP_SIMULATION_DISCLAIMER =
  'Software simulation only: results evaluate your historical or synthetic backtest curve against fictional configurable rule profiles. This tool does not predict real-world funding outcomes, guarantee firm acceptance, rank real prop firms, or endorse external providers.';

export const DEFAULT_PROP_EVALUATION_PROFILES: PropEvaluationProfile[] = [
  {
    id: 'sim_2step_standard',
    name: 'Sim Profile A — 2-Step Standard ($100k)',
    description:
      'Fictional baseline challenge: 8% profit objective, 5% daily max(balance, equity) loss limit, 10% static initial-balance overall floor, 4 minimum trading days.',
    category: 'two_step',
    status: 'active',
    version: 1,
    versionId: 'sim_2step_standard_v1',
    createdAtUtc: '2026-01-01T00:00:00.000Z',
    updatedAtUtc: '2026-01-01T00:00:00.000Z',
    effectiveDateUtc: '2026-01-01T00:00:00.000Z',
    publishedAtUtc: '2026-01-01T00:00:00.000Z',
    isFictional: true,
    initialBalance: 100_000,
    accountCurrency: 'USD',
    startingBalance: 100_000,
    startingEquity: 100_000,
    scalingFactor: 1,
    maxCalendarDays: null,
    maxTradingDays: null,
    dailyLossLimitPct: 5,
    dailyLossBasis: 'max_balance_equity',
    dailyResetBoundaryMode: 'calendar_day',
    maxOverallLossPct: 10,
    overallLossBasis: 'initial_balance',
    overallBreachBasis: 'equity',
    profitObjectivePct: 8,
    completionConditionMode: 'all_required_rules',
    minTradingDays: 4,
    minTrades: 1,
    maxSingleDayProfitSharePct: null,
    consistencyMethod: 'positive_day_share',
    recoveryRequiredAfterWarningPct: null,
    warningThresholdPct: null,
    tradingDayDefinition: 'entry_or_exit_trade',
    rulePriority: 'loss_before_profit',
    resetTimezone: 'UTC',
    resetHourLocal: 0,
    sourceTag: 'preset',
  },
  {
    id: 'sim_1step_trailing',
    name: 'Sim Profile B — 1-Step Trailing HWM ($100k)',
    description:
      'Fictional 1-step trailing evaluation: 10% profit objective, 4% daily equity loss limit, 6% trailing high-water overall loss limit, 45% single-day consistency cap, NY 17:00 daily reset.',
    category: 'one_step',
    status: 'active',
    version: 1,
    versionId: 'sim_1step_trailing_v1',
    createdAtUtc: '2026-01-01T00:00:00.000Z',
    updatedAtUtc: '2026-01-01T00:00:00.000Z',
    effectiveDateUtc: '2026-01-01T00:00:00.000Z',
    publishedAtUtc: '2026-01-01T00:00:00.000Z',
    isFictional: true,
    initialBalance: 100_000,
    accountCurrency: 'USD',
    startingBalance: 100_000,
    startingEquity: 100_000,
    scalingFactor: 1,
    maxCalendarDays: 60,
    maxTradingDays: null,
    dailyLossLimitPct: 4,
    dailyLossBasis: 'equity',
    dailyResetBoundaryMode: 'session_cutoff',
    maxOverallLossPct: 6,
    overallLossBasis: 'trailing_high_water',
    overallBreachBasis: 'equity',
    profitObjectivePct: 10,
    completionConditionMode: 'all_required_rules',
    minTradingDays: 5,
    minTrades: 3,
    maxSingleDayProfitSharePct: 45,
    consistencyMethod: 'positive_day_share',
    recoveryRequiredAfterWarningPct: null,
    warningThresholdPct: null,
    tradingDayDefinition: 'entry_or_exit_trade',
    rulePriority: 'loss_before_profit',
    resetTimezone: 'America/New_York',
    resetHourLocal: 17,
    sourceTag: 'preset',
  },
  {
    id: 'sim_tight_30d',
    name: 'Sim Profile C — Sprint 30-Day Strict ($50k)',
    description:
      'Fictional time-limited sprint: 10% profit objective within 30 calendar days, 3% daily balance loss limit, 6% static overall floor, 35% single-day consistency rule, 4% warning recovery guard.',
    category: 'sprint',
    status: 'active',
    version: 1,
    versionId: 'sim_tight_30d_v1',
    createdAtUtc: '2026-01-01T00:00:00.000Z',
    updatedAtUtc: '2026-01-01T00:00:00.000Z',
    effectiveDateUtc: '2026-01-01T00:00:00.000Z',
    publishedAtUtc: '2026-01-01T00:00:00.000Z',
    isFictional: true,
    initialBalance: 50_000,
    accountCurrency: 'USD',
    startingBalance: 50_000,
    startingEquity: 50_000,
    scalingFactor: 1,
    maxCalendarDays: 30,
    maxTradingDays: null,
    dailyLossLimitPct: 3,
    dailyLossBasis: 'balance',
    dailyResetBoundaryMode: 'calendar_day',
    maxOverallLossPct: 6,
    overallLossBasis: 'initial_balance',
    overallBreachBasis: 'equity',
    profitObjectivePct: 10,
    completionConditionMode: 'all_required_rules',
    minTradingDays: 5,
    minTrades: 5,
    maxSingleDayProfitSharePct: 35,
    consistencyMethod: 'positive_day_share',
    recoveryRequiredAfterWarningPct: 4,
    warningThresholdPct: 4,
    tradingDayDefinition: 'entry_or_exit_trade',
    rulePriority: 'loss_before_profit',
    resetTimezone: 'UTC',
    resetHourLocal: 0,
    sourceTag: 'preset',
  },
  {
    id: 'sim_swing_relaxed',
    name: 'Sim Profile D — Swing Static Extended ($200k)',
    description:
      'Fictional swing-friendly rule set: 8% profit objective, 5% daily balance loss limit, 12% static overall floor, 3 minimum trading days, London midnight reset.',
    category: 'swing',
    status: 'active',
    version: 1,
    versionId: 'sim_swing_relaxed_v1',
    createdAtUtc: '2026-01-01T00:00:00.000Z',
    updatedAtUtc: '2026-01-01T00:00:00.000Z',
    effectiveDateUtc: '2026-01-01T00:00:00.000Z',
    publishedAtUtc: '2026-01-01T00:00:00.000Z',
    isFictional: true,
    initialBalance: 200_000,
    accountCurrency: 'USD',
    startingBalance: 200_000,
    startingEquity: 200_000,
    scalingFactor: 1,
    maxCalendarDays: null,
    maxTradingDays: null,
    dailyLossLimitPct: 5,
    dailyLossBasis: 'balance',
    dailyResetBoundaryMode: 'calendar_day',
    maxOverallLossPct: 12,
    overallLossBasis: 'initial_balance',
    overallBreachBasis: 'equity',
    profitObjectivePct: 8,
    completionConditionMode: 'all_required_rules',
    minTradingDays: 3,
    minTrades: 1,
    maxSingleDayProfitSharePct: null,
    consistencyMethod: 'positive_day_share',
    recoveryRequiredAfterWarningPct: null,
    warningThresholdPct: null,
    tradingDayDefinition: 'entry_or_exit_trade',
    rulePriority: 'loss_before_profit',
    resetTimezone: 'Europe/London',
    resetHourLocal: 0,
    sourceTag: 'preset',
  },
  {
    id: 'sim_micro_consistency',
    name: 'Sim Profile E — Consistency & Recovery Guard ($25k)',
    description:
      'Fictional consistency-focused profile: 6% profit objective, 4% daily max(balance, equity) limit, 8% trailing high-water floor, 30% single-day consistency cap, 5% drawdown recovery requirement.',
    category: 'consistency',
    status: 'active',
    version: 1,
    versionId: 'sim_micro_consistency_v1',
    createdAtUtc: '2026-01-01T00:00:00.000Z',
    updatedAtUtc: '2026-01-01T00:00:00.000Z',
    effectiveDateUtc: '2026-01-01T00:00:00.000Z',
    publishedAtUtc: '2026-01-01T00:00:00.000Z',
    isFictional: true,
    initialBalance: 25_000,
    accountCurrency: 'USD',
    startingBalance: 25_000,
    startingEquity: 25_000,
    scalingFactor: 1,
    maxCalendarDays: 45,
    maxTradingDays: null,
    dailyLossLimitPct: 4,
    dailyLossBasis: 'max_balance_equity',
    dailyResetBoundaryMode: 'calendar_day',
    maxOverallLossPct: 8,
    overallLossBasis: 'trailing_high_water',
    overallBreachBasis: 'equity',
    profitObjectivePct: 6,
    completionConditionMode: 'all_required_rules',
    minTradingDays: 5,
    minTrades: 4,
    maxSingleDayProfitSharePct: 30,
    consistencyMethod: 'positive_day_share',
    recoveryRequiredAfterWarningPct: 5,
    warningThresholdPct: 5,
    tradingDayDefinition: 'entry_or_exit_trade',
    rulePriority: 'loss_before_profit',
    resetTimezone: 'UTC',
    resetHourLocal: 0,
    sourceTag: 'preset',
  },
];

export const COMMON_PROP_TIMEZONES = [
  'UTC',
  'America/New_York',
  'Europe/London',
  'Europe/Frankfurt',
  'Asia/Tokyo',
  'Australia/Sydney',
] as const;

/**
 * Modular provider-link contract strictly decoupled from evaluation math.
 * Returns no real firm rankings or affiliate URLs unless verified links are explicitly configured.
 */
export function createUnconfiguredAffiliateResolver(): AffiliateLinkResolverContract {
  const partners: VerifiedAffiliatePartnerRecord[] = [];
  return {
    listVerifiedPartners: () => [...partners],
    resolvePartnerUrl: () => null,
  };
}

function fnv1aHash(input: string, prefix: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${prefix}_${(hash >>> 0).toString(36).padStart(7, '0')}`;
}

export function isValidIanaTimezone(timeZone: string): boolean {
  if (!timeZone || typeof timeZone !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
}

export function validateOptionalHttpUrl(
  rawUrl: string | undefined | null,
  fieldLabel = 'Website reference URL'
): {
  valid: boolean;
  sanitized: string;
  error?: string;
} {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return { valid: true, sanitized: '' };
  if (trimmed.length > 500) {
    return {
      valid: false,
      sanitized: '',
      error: `${fieldLabel} cannot exceed 500 characters.`,
    };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return {
        valid: false,
        sanitized: '',
        error: `${fieldLabel} must use https:// or http:// protocol.`,
      };
    }
    return { valid: true, sanitized: parsed.toString().slice(0, 500) };
  } catch {
    return {
      valid: false,
      sanitized: '',
      error: `${fieldLabel} is invalid. Provide a valid https:// URL or leave blank.`,
    };
  }
}

export function sanitizeSafeExternalHttpUrl(rawUrl: string | undefined | null): string | null {
  const res = validateOptionalHttpUrl(rawUrl, 'Affiliate link URL');
  return res.valid && res.sanitized ? res.sanitized : null;
}

export function validateProfileRequestInput(input: {
  requestedName?: string;
  reason?: string;
  websiteReference?: string;
  additionalInfo?: string;
}): { valid: boolean; errors: string[]; sanitizedWebsite: string } {
  const errors: string[] = [];
  const name = (input.requestedName || '').trim();
  const reason = (input.reason || '').trim();
  if (name.length < 3 || name.length > 140) {
    errors.push('Requested evaluation profile name must be between 3 and 140 characters.');
  }
  if (reason.length < 10 || reason.length > 1000) {
    errors.push('Reason for requesting this profile must be between 10 and 1000 characters.');
  }
  const urlCheck = validateOptionalHttpUrl(input.websiteReference);
  if (!urlCheck.valid && urlCheck.error) {
    errors.push(urlCheck.error);
  }
  if ((input.additionalInfo || '').length > 2000) {
    errors.push('Additional rule details cannot exceed 2000 characters.');
  }
  return { valid: errors.length === 0, errors, sanitizedWebsite: urlCheck.sanitized };
}

export function computeProfileVersionSetKey(profiles: PropEvaluationProfile[]): string {
  return profiles
    .map((p) => `${p.id}@v${p.version ?? 1}:${p.versionId ?? `${p.id}_v1`}`)
    .sort()
    .join('|');
}

export function diffProfileChangedParameters(
  prev: PropEvaluationProfile | null | undefined,
  next: PropEvaluationProfile
): string[] {
  if (!prev) return ['initial_creation'];
  const keysToCompare: (keyof PropEvaluationProfile)[] = [
    'name',
    'description',
    'affiliateUrl',
    'category',
    'status',
    'effectiveDateUtc',
    'initialBalance',
    'accountCurrency',
    'startingBalance',
    'startingEquity',
    'scalingFactor',
    'accountMetadata',
    'maxCalendarDays',
    'maxTradingDays',
    'dailyLossLimitPct',
    'dailyLossBasis',
    'dailyResetBoundaryMode',
    'maxOverallLossPct',
    'overallLossBasis',
    'overallBreachBasis',
    'overallTrailingLockAtInitial',
    'profitObjectivePct',
    'stagedObjectives',
    'completionConditionMode',
    'minTradingDays',
    'minTrades',
    'maxSingleDayProfitSharePct',
    'consistencyMethod',
    'recoveryRequiredAfterWarningPct',
    'warningThresholdPct',
    'tradingDayDefinition',
    'rulePriority',
    'ruleToggles',
    'ruleDescriptions',
    'resetTimezone',
    'resetHourLocal',
  ];
  const changed: string[] = [];
  for (const key of keysToCompare) {
    if (JSON.stringify(prev[key] ?? null) !== JSON.stringify(next[key] ?? null)) {
      changed.push(String(key));
    }
  }
  return changed;
}

export function validatePropEvaluationProfile(
  profile: PropEvaluationProfile | null | undefined
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!profile || typeof profile !== 'object') {
    return { valid: false, errors: ['Evaluation profile configuration is missing.'] };
  }
  if (!profile.id || typeof profile.id !== 'string' || !/^[a-zA-Z0-9_-]{2,80}$/.test(profile.id.trim())) {
    errors.push('Profile ID must contain 2–80 alphanumeric, underscore, or hyphen characters.');
  }
  if (!profile.name || typeof profile.name !== 'string' || profile.name.trim().length < 2) {
    errors.push('Profile name must be at least 2 characters.');
  }
  const affiliateUrlCheck = validateOptionalHttpUrl(profile.affiliateUrl, 'Affiliate link URL');
  if (!affiliateUrlCheck.valid && affiliateUrlCheck.error) {
    errors.push(affiliateUrlCheck.error);
  }
  if (!Number.isFinite(profile.initialBalance) || profile.initialBalance <= 0) {
    errors.push('Initial balance must be greater than $0.');
  }
  if (
    profile.startingBalance !== undefined &&
    (!Number.isFinite(profile.startingBalance) || profile.startingBalance <= 0)
  ) {
    errors.push('Starting balance must be greater than $0.');
  }
  if (
    profile.startingEquity !== undefined &&
    (!Number.isFinite(profile.startingEquity) || profile.startingEquity <= 0)
  ) {
    errors.push('Starting equity must be greater than $0.');
  }
  if (
    profile.scalingFactor !== undefined &&
    (!Number.isFinite(profile.scalingFactor) || profile.scalingFactor <= 0 || profile.scalingFactor > 100)
  ) {
    errors.push('Account scaling factor must be > 0 and <= 100.');
  }
  if (
    profile.accountCurrency !== undefined &&
    !/^[A-Z]{3,5}$/.test(profile.accountCurrency.trim())
  ) {
    errors.push('Account currency must be a 3–5 letter uppercase code (e.g., USD, EUR).');
  }
  if (!Number.isFinite(profile.dailyLossLimitPct) || profile.dailyLossLimitPct <= 0 || profile.dailyLossLimitPct >= 100) {
    errors.push('Daily drawdown limit must be between 0% and 100%.');
  }
  if (!Number.isFinite(profile.maxOverallLossPct) || profile.maxOverallLossPct <= 0 || profile.maxOverallLossPct >= 100) {
    errors.push('Overall drawdown limit must be between 0% and 100%.');
  }
  if (
    Number.isFinite(profile.dailyLossLimitPct) &&
    Number.isFinite(profile.maxOverallLossPct) &&
    profile.dailyLossLimitPct > profile.maxOverallLossPct
  ) {
    errors.push('Daily drawdown limit cannot exceed overall drawdown limit.');
  }
  if (!Number.isFinite(profile.profitObjectivePct) || profile.profitObjectivePct <= 0 || profile.profitObjectivePct > 1000) {
    errors.push('Profit objective percentage must be greater than 0% and at most 1000%.');
  }
  if (profile.stagedObjectives) {
    if (
      !Number.isFinite(profile.stagedObjectives.phase1Pct) ||
      profile.stagedObjectives.phase1Pct <= 0
    ) {
      errors.push('Staged Phase 1 objective percentage must be greater than 0%.');
    }
    if (
      profile.stagedObjectives.phase2Pct !== null &&
      profile.stagedObjectives.phase2Pct !== undefined &&
      (!Number.isFinite(profile.stagedObjectives.phase2Pct) ||
        profile.stagedObjectives.phase2Pct <= 0)
    ) {
      errors.push('Staged Phase 2 objective percentage must be null or greater than 0%.');
    }
  }
  if (!Number.isInteger(profile.minTradingDays) || profile.minTradingDays < 0) {
    errors.push('Minimum trading days must be a non-negative integer.');
  }
  if (!Number.isInteger(profile.minTrades) || profile.minTrades < 0) {
    errors.push('Minimum trade count must be a non-negative integer.');
  }
  if (
    profile.maxCalendarDays !== null &&
    (!Number.isFinite(profile.maxCalendarDays) || profile.maxCalendarDays <= 0)
  ) {
    errors.push('Maximum calendar days must be null or greater than 0.');
  }
  if (
    profile.maxTradingDays !== null &&
    (!Number.isInteger(profile.maxTradingDays) || profile.maxTradingDays <= 0)
  ) {
    errors.push('Maximum trading days must be null or a positive integer.');
  }
  if (
    profile.maxTradingDays !== null &&
    Number.isInteger(profile.minTradingDays) &&
    profile.maxTradingDays < profile.minTradingDays
  ) {
    errors.push('Maximum trading days cannot be less than minimum trading days.');
  }
  if (
    profile.maxSingleDayProfitSharePct !== null &&
    (!Number.isFinite(profile.maxSingleDayProfitSharePct) ||
      profile.maxSingleDayProfitSharePct <= 0 ||
      profile.maxSingleDayProfitSharePct > 100)
  ) {
    errors.push('Consistency cap (max single-day profit share %) must be between 0% and 100%.');
  }
  if (
    profile.recoveryRequiredAfterWarningPct !== null &&
    (!Number.isFinite(profile.recoveryRequiredAfterWarningPct) ||
      profile.recoveryRequiredAfterWarningPct <= 0 ||
      profile.recoveryRequiredAfterWarningPct >= profile.maxOverallLossPct)
  ) {
    errors.push(
      'Recovery warning threshold % must be greater than 0% and lower than the overall drawdown limit.'
    );
  }
  if (
    profile.warningThresholdPct !== null &&
    profile.warningThresholdPct !== undefined &&
    (!Number.isFinite(profile.warningThresholdPct) ||
      profile.warningThresholdPct <= 0 ||
      profile.warningThresholdPct >= profile.maxOverallLossPct)
  ) {
    errors.push('Warning threshold % must be greater than 0% and lower than the overall drawdown limit.');
  }
  if (!['balance', 'equity', 'max_balance_equity'].includes(profile.dailyLossBasis)) {
    errors.push('Daily loss calculation basis must be balance, equity, or max_balance_equity.');
  }
  if (!['initial_balance', 'trailing_high_water'].includes(profile.overallLossBasis)) {
    errors.push('Overall loss calculation basis must be initial_balance or trailing_high_water.');
  }
  if (
    profile.overallBreachBasis !== undefined &&
    !['equity', 'balance', 'min_balance_equity'].includes(profile.overallBreachBasis)
  ) {
    errors.push('Overall breach comparison basis must be equity, balance, or min_balance_equity.');
  }
  if (!Number.isInteger(profile.resetHourLocal) || profile.resetHourLocal < 0 || profile.resetHourLocal > 23) {
    errors.push('Daily reset hour must be an integer from 0 to 23.');
  }
  if (!isValidIanaTimezone(profile.resetTimezone)) {
    errors.push(`Invalid IANA reset timezone: "${String(profile.resetTimezone)}".`);
  }
  return { valid: errors.length === 0, errors };
}

export interface BacktestCompletenessCheckOptions {
  rejectIncompleteDataset?: boolean;
}

export function validateBacktestForPropEvaluation(
  result: BacktestResult | null | undefined,
  options?: BacktestCompletenessCheckOptions
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!result || typeof result !== 'object') {
    return { valid: false, errors: ['No completed backtest result is available for evaluation.'] };
  }
  if (!result.executed) {
    errors.push(
      result.nonExecutionReason || 'Backtest did not execute; cannot evaluate evaluation rules.'
    );
  }
  if (!result.config || !Number.isFinite(result.config.initialCapital) || result.config.initialCapital <= 0) {
    errors.push('Backtest initial capital is missing or invalid.');
  }
  if (!Array.isArray(result.equityCurve) || result.equityCurve.length < 2) {
    errors.push('Backtest equity curve requires at least 2 chronological points.');
  } else {
    let prevTime = -Infinity;
    for (let i = 0; i < result.equityCurve.length; i++) {
      const pt = result.equityCurve[i];
      if (
        !pt ||
        !Number.isFinite(pt.time) ||
        !Number.isFinite(pt.balance) ||
        !Number.isFinite(pt.equity)
      ) {
        errors.push(`Equity curve contains non-finite values at index ${i}.`);
        break;
      }
      if (pt.time < prevTime) {
        errors.push(
          `Equity curve timestamps are not monotonically chronological at index ${i}.`
        );
        break;
      }
      prevTime = pt.time;
    }
  }
  if (Array.isArray(result.trades)) {
    for (let i = 0; i < result.trades.length; i++) {
      const tr = result.trades[i];
      if (!tr || !Number.isFinite(tr.exitTime) || !Number.isFinite(tr.netPnl)) {
        errors.push(`Trade log contains corrupted timestamp or PnL at index ${i}.`);
        break;
      }
    }
  }
  if (result.dataQuality?.isIncomplete && !result.isSyntheticData) {
    if (
      options?.rejectIncompleteDataset !== false &&
      (result.dataQuality.totalTicksProcessed <= 0 ||
        result.dataQuality.validTicksPct <= 0 ||
        (result.dataQuality.gapsDetected ?? 0) > 0)
    ) {
      errors.push(
        'Underlying historical dataset is flagged incomplete or missing intervals; evaluation marked incomplete rather than passing.'
      );
    }
  }
  return { valid: errors.length === 0, errors };
}

const tzFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getTzFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = tzFormatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    });
    tzFormatterCache.set(timeZone, fmt);
  }
  return fmt;
}

/**
 * DST-safe local trading-day bucket key (YYYY-MM-DD) respecting timezone and daily reset hour.
 */
export function getTradingDayKey(
  timestampUtc: number,
  timeZone = 'UTC',
  resetHourLocal = 0
): string {
  const safeTs = Number.isFinite(timestampUtc) ? timestampUtc : 0;
  const fmt = getTzFormatter(timeZone);
  const parts = fmt.formatToParts(new Date(safeTs));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;

  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) % 24;
  }

  const utcMidnight = Date.UTC(year, month - 1, day);
  if (hour < resetHourLocal) {
    return new Date(utcMidnight - 86_400_000).toISOString().slice(0, 10);
  }
  return new Date(utcMidnight).toISOString().slice(0, 10);
}

function buildIncompleteRunResult(
  profile: PropEvaluationProfile,
  errors: string[],
  category: PropEvaluationFailureCategory,
  result?: BacktestResult | null
): PropEvaluationRunResult {
  const safeBalance =
    profile && Number.isFinite(profile.initialBalance) && profile.initialBalance > 0
      ? profile.initialBalance
      : 0;
  const startTs = result?.equityCurve?.[0]?.time ?? null;
  const endTs = result?.equityCurve?.[result.equityCurve.length - 1]?.time ?? null;
  const durationMs = startTs !== null && endTs !== null && endTs >= startTs ? endTs - startTs : 0;
  const dayKey = startTs !== null && isValidIanaTimezone(profile?.resetTimezone || 'UTC')
    ? getTradingDayKey(startTs, profile.resetTimezone || 'UTC', profile.resetHourLocal ?? 0)
    : 'N/A';

  const reason = errors.join(' ');
  const simHash = fnv1aHash(
    JSON.stringify({
      profileId: profile?.id ?? 'invalid',
      category,
      errors,
      resultId: result?.id ?? 'none',
    }),
    'peval'
  );

  return {
    profileId: profile?.id || 'invalid_profile',
    profileName: profile?.name || 'Invalid Profile',
    profileVersion: profile?.version ?? 1,
    profileVersionId: profile?.versionId ?? `${profile?.id || 'invalid'}_v1`,
    profileSnapshot: profile ? { ...profile } : { ...DEFAULT_PROP_EVALUATION_PROFILES[0], id: 'invalid', name: 'Invalid Profile' },
    status: 'incomplete',
    failureReason: reason,
    failureCategory: category,
    breachTimestampUtc: null,
    breachTimestampIso: null,
    passedTimestampUtc: null,
    passedTimestampIso: null,
    startTimestampUtc: startTs,
    endTimestampUtc: endTs,
    compliantDurationMs: durationMs,
    compliantCalendarDays: Number((durationMs / 86_400_000).toFixed(2)),
    activeTradingDays: 0,
    tradesEvaluated: 0,
    finalBalance: safeBalance,
    finalEquity: safeBalance,
    netReturnPct: 0,
    profitObjectiveTargetAmount: safeBalance * ((profile?.profitObjectivePct ?? 0) / 100),
    profitObjectiveProgressPct: 0,
    profitObjectiveReached: false,
    maxDailyDrawdownPct: 0,
    maxOverallDrawdownPct: 0,
    consistencyMaxDaySharePct: null,
    consistencyCompliant: false,
    minTradingDaysMet: false,
    minTradesMet: false,
    recoveryRuleTriggered: false,
    recoveryRuleMet: false,
    ruleCompliancePct: 0,
    simulationHash: simHash,
    timeline: [],
    dailySnapshots: [],
    events: [
      {
        id: 'ev_incomplete',
        timestampUtc: startTs ?? 0,
        timestampIso: startTs !== null ? new Date(startTs).toISOString() : '',
        tradingDayKey: dayKey,
        type: 'evaluation_incomplete',
        severity: 'warn',
        message: reason,
        balance: safeBalance,
        equity: safeBalance,
        dailyDrawdownPct: 0,
        overallDrawdownPct: 0,
      },
    ],
    validationErrors: errors,
  };
}

function computeRuleComplianceScore(params: {
  status: PropEvaluationStatus;
  profitObjectiveProgressPct: number;
  dailyBreached: boolean;
  overallBreached: boolean;
  durationExceeded: boolean;
  consistencyCompliant: boolean;
  minTradingDaysMet: boolean;
  minTradesMet: boolean;
  recoveryRuleMet: boolean;
}): number {
  if (params.status === 'incomplete') return 0;
  let score = 0;
  if (!params.dailyBreached) score += 25;
  if (!params.overallBreached) score += 25;
  if (!params.durationExceeded) score += 10;
  if (params.consistencyCompliant) score += 10;
  if (params.minTradingDaysMet) score += 10;
  if (params.minTradesMet && params.recoveryRuleMet) score += 5;
  const clampedTargetPct = Math.max(0, Math.min(100, params.profitObjectiveProgressPct));
  score += (clampedTargetPct / 100) * 15;
  return Number(Math.max(0, Math.min(100, score)).toFixed(1));
}

export function evaluateBacktestAgainstProfile(
  result: BacktestResult | null | undefined,
  profile: PropEvaluationProfile | null | undefined,
  options?: BacktestCompletenessCheckOptions
): PropEvaluationRunResult {
  const profileCheck = validatePropEvaluationProfile(profile);
  if (!profileCheck.valid || !profile) {
    return buildIncompleteRunResult(
      profile || ({ ...DEFAULT_PROP_EVALUATION_PROFILES[0], id: 'missing', name: 'Missing Profile' }),
      profileCheck.errors,
      'invalid_profile',
      result
    );
  }

  const dataCheck = validateBacktestForPropEvaluation(result, options);
  if (!dataCheck.valid || !result) {
    return buildIncompleteRunResult(profile, dataCheck.errors, 'incomplete_data', result);
  }

  const eqCurve = result.equityCurve;
  const sourceCapital = result.config.initialCapital;
  const accountScaling = profile.scalingFactor ?? 1;
  const startingBalance = profile.startingBalance ?? profile.initialBalance;
  const startingEquity = profile.startingEquity ?? startingBalance;
  const scaleFactor = (startingBalance / sourceCapital) * accountScaling;
  const targetBalance = startingBalance * (1 + profile.profitObjectivePct / 100);
  const profitTargetAmount = targetBalance - startingBalance;

  const toggles = profile.ruleToggles ?? {};
  const dailyLossEnabled = toggles.dailyLossEnabled !== false;
  const overallLossEnabled = toggles.overallLossEnabled !== false;
  const profitObjectiveEnabled = toggles.profitObjectiveEnabled !== false;
  const minTradingDaysEnabled = toggles.minTradingDaysEnabled !== false;
  const minTradesEnabled = toggles.minTradesEnabled !== false;
  const consistencyEnabled = toggles.consistencyEnabled !== false;
  const recoveryEnabled = toggles.recoveryEnabled !== false;
  const durationLimitEnabled = toggles.durationLimitEnabled !== false;

  const sortedTrades: TradeRecord[] = [...(result.trades || [])].sort(
    (a, b) => a.exitTime - b.exitTime || a.entryTime - b.entryTime
  );

  const startTs = eqCurve[0].time;
  let currentDayKey = getTradingDayKey(startTs, profile.resetTimezone, profile.resetHourLocal);
  let dayStartBalance = startingBalance;
  let dayStartEquity = startingEquity;
  let dayTradesCount = 0;
  let dayRealizedPnl = 0;
  let dayMaxDailyDdPct = 0;
  let dayMaxOverallDdPct = 0;
  let dayBreached = false;
  let dayNumber = 1;

  let prevBalance = startingBalance;
  let prevEquity = startingEquity;
  let highWaterMark = Math.max(startingBalance, startingEquity);

  let maxDailyDdPct = 0;
  let maxOverallDdPct = 0;
  let profitObjectiveReachedAtFirstTs: number | null = null;
  let recoveryTriggered = false;

  const activeTradingDayKeys = new Set<string>();
  const dailyRealizedPnlByDay = new Map<string, number>();

  const timeline: PropEvaluationTimelinePoint[] = [];
  const dailySnapshots: PropEvaluationDailySnapshot[] = [];
  const events: PropEvaluationEvent[] = [
    {
      id: 'ev_start',
      timestampUtc: startTs,
      timestampIso: new Date(startTs).toISOString(),
      tradingDayKey: currentDayKey,
      type: 'evaluation_started',
      severity: 'info',
      message: `Evaluation started under ${profile.name} ($${profile.initialBalance.toLocaleString()} balance, ${profile.resetTimezone} ${String(profile.resetHourLocal).padStart(2, '0')}:00 reset).`,
      balance: profile.initialBalance,
      equity: profile.initialBalance,
      dailyDrawdownPct: 0,
      overallDrawdownPct: 0,
    },
  ];

  let tradeCursor = 0;
  let status: PropEvaluationStatus | null = null;
  let failureReason: string | null = null;
  let failureCategory: PropEvaluationFailureCategory = 'none';
  let breachTimestampUtc: number | null = null;
  let passedTimestampUtc: number | null = null;
  let lastCompliantTs = startTs;
  let finalScaledBalance = profile.initialBalance;
  let finalScaledEquity = profile.initialBalance;
  let dailyBreachedFlag = false;
  let overallBreachedFlag = false;
  let durationExceededFlag = false;

  const computeConsistencyState = (): {
    maxDaySharePct: number | null;
    compliant: boolean;
  } => {
    let totalPos = 0;
    let totalNet = 0;
    let maxPos = 0;
    for (const pnl of dailyRealizedPnlByDay.values()) {
      totalNet += pnl;
      if (pnl > 0) {
        totalPos += pnl;
        if (pnl > maxPos) maxPos = pnl;
      }
    }
    const denom = profile.consistencyMethod === 'net_profit_share' ? totalNet : totalPos;
    const maxDaySharePct =
      denom > 0 ? Number(((maxPos / denom) * 100).toFixed(2)) : null;
    if (!consistencyEnabled || profile.maxSingleDayProfitSharePct === null) {
      return { maxDaySharePct, compliant: true };
    }
    if (denom <= 0 || maxDaySharePct === null) {
      return { maxDaySharePct: null, compliant: false };
    }
    return {
      maxDaySharePct,
      compliant: maxDaySharePct <= profile.maxSingleDayProfitSharePct + 1e-6,
    };
  };

  for (let i = 0; i < eqCurve.length; i++) {
    const pt = eqCurve[i];
    const ts = pt.time;
    const ptDayKey = getTradingDayKey(ts, profile.resetTimezone, profile.resetHourLocal);

    // Roll into new trading day when reset boundary is crossed
    if (ptDayKey !== currentDayKey) {
      dailySnapshots.push({
        tradingDayKey: currentDayKey,
        dayNumber,
        startBalance: Number(dayStartBalance.toFixed(2)),
        startEquity: Number(dayStartEquity.toFixed(2)),
        dailyFloor: Number(
          ((profile.dailyLossBasis === 'balance'
            ? dayStartBalance
            : profile.dailyLossBasis === 'equity'
              ? dayStartEquity
              : Math.max(dayStartBalance, dayStartEquity)) *
            (1 - profile.dailyLossLimitPct / 100)).toFixed(2)
        ),
        endBalance: Number(prevBalance.toFixed(2)),
        endEquity: Number(prevEquity.toFixed(2)),
        dayPnl: Number(dayRealizedPnl.toFixed(2)),
        tradesCount: dayTradesCount,
        maxDailyDrawdownPct: Number(dayMaxDailyDdPct.toFixed(3)),
        maxOverallDrawdownPct: Number(dayMaxOverallDdPct.toFixed(3)),
        breached: dayBreached,
      });

      currentDayKey = ptDayKey;
      dayNumber += 1;
      dayStartBalance = prevBalance;
      dayStartEquity = prevEquity;
      dayTradesCount = 0;
      dayRealizedPnl = 0;
      dayMaxDailyDdPct = 0;
      dayMaxOverallDdPct = 0;
      dayBreached = false;

      events.push({
        id: `ev_reset_${dayNumber}`,
        timestampUtc: ts,
        timestampIso: new Date(ts).toISOString(),
        tradingDayKey: currentDayKey,
        type: 'daily_reset',
        severity: 'info',
        message: `Daily reset (${currentDayKey}): start balance $${dayStartBalance.toFixed(2)}, start equity $${dayStartEquity.toFixed(2)}.`,
        balance: dayStartBalance,
        equity: dayStartEquity,
        dailyDrawdownPct: 0,
        overallDrawdownPct: 0,
      });
    }

    // Consume trades that closed on or before this timestamp
    while (tradeCursor < sortedTrades.length && sortedTrades[tradeCursor].exitTime <= ts) {
      const tr = sortedTrades[tradeCursor];
      const entryKey = getTradingDayKey(
        Number.isFinite(tr.entryTime) ? tr.entryTime : tr.exitTime,
        profile.resetTimezone,
        profile.resetHourLocal
      );
      const exitKey = getTradingDayKey(
        tr.exitTime,
        profile.resetTimezone,
        profile.resetHourLocal
      );
      if (profile.tradingDayDefinition === 'closed_trade_day') {
        activeTradingDayKeys.add(exitKey);
      } else {
        activeTradingDayKeys.add(entryKey);
        activeTradingDayKeys.add(exitKey);
      }

      const scaledPnl = tr.netPnl * scaleFactor;
      dailyRealizedPnlByDay.set(exitKey, (dailyRealizedPnlByDay.get(exitKey) ?? 0) + scaledPnl);
      if (exitKey === currentDayKey) {
        dayRealizedPnl += scaledPnl;
        dayTradesCount += 1;
      }
      tradeCursor += 1;
    }

    const scaledBalance = startingBalance + (pt.balance - sourceCapital) * scaleFactor;
    const scaledEquity = startingEquity + (pt.equity - sourceCapital) * scaleFactor;

    // 1. Check Calendar Duration Limit
    if (durationLimitEnabled && profile.maxCalendarDays !== null) {
      const elapsedCalDays = (ts - startTs) / 86_400_000;
      if (elapsedCalDays > profile.maxCalendarDays + 1e-9) {
        status = 'failed';
        durationExceededFlag = true;
        failureCategory = 'duration_limit';
        failureReason = `Exceeded maximum calendar duration limit (${profile.maxCalendarDays} days) at ${new Date(ts).toISOString()} before completing evaluation objectives.`;
        breachTimestampUtc = ts;
        finalScaledBalance = scaledBalance;
        finalScaledEquity = scaledEquity;
        events.push({
          id: `ev_dur_${i}`,
          timestampUtc: ts,
          timestampIso: new Date(ts).toISOString(),
          tradingDayKey: currentDayKey,
          type: 'duration_limit_exceeded',
          severity: 'fail',
          message: failureReason,
          balance: scaledBalance,
          equity: scaledEquity,
          dailyDrawdownPct: 0,
          overallDrawdownPct: maxOverallDdPct,
        });
        break;
      }
    }

    // 2. Check Max Trading Days Limit
    if (durationLimitEnabled && profile.maxTradingDays !== null && activeTradingDayKeys.size > profile.maxTradingDays) {
      status = 'failed';
      durationExceededFlag = true;
      failureCategory = 'duration_limit';
      failureReason = `Exceeded maximum active trading days limit (${profile.maxTradingDays} days) at ${new Date(ts).toISOString()}.`;
      breachTimestampUtc = ts;
      finalScaledBalance = scaledBalance;
      finalScaledEquity = scaledEquity;
      events.push({
        id: `ev_maxdays_${i}`,
        timestampUtc: ts,
        timestampIso: new Date(ts).toISOString(),
        tradingDayKey: currentDayKey,
        type: 'duration_limit_exceeded',
        severity: 'fail',
        message: failureReason,
        balance: scaledBalance,
        equity: scaledEquity,
        dailyDrawdownPct: 0,
        overallDrawdownPct: maxOverallDdPct,
      });
      break;
    }

    // 3. Daily Drawdown Calculation (Balance vs Equity vs Max(Balance, Equity))
    const dailyRef =
      profile.dailyLossBasis === 'balance'
        ? dayStartBalance
        : profile.dailyLossBasis === 'equity'
          ? dayStartEquity
          : Math.max(dayStartBalance, dayStartEquity);
    const dailyFloor = dailyRef * (1 - profile.dailyLossLimitPct / 100);
    const dailyDdPct =
      dailyRef > 0 ? Math.max(0, ((dailyRef - scaledEquity) / dailyRef) * 100) : 0;
    if (dailyDdPct > maxDailyDdPct) maxDailyDdPct = dailyDdPct;
    if (dailyDdPct > dayMaxDailyDdPct) dayMaxDailyDdPct = dailyDdPct;

    // 4. Overall Drawdown Calculation (Static Initial Balance vs Trailing High-Water Mark)
    if (scaledEquity > highWaterMark) {
      highWaterMark = scaledEquity;
    }
    const overallRef =
      profile.overallLossBasis === 'trailing_high_water'
        ? highWaterMark
        : startingBalance;
    const rawOverallFloor = overallRef * (1 - profile.maxOverallLossPct / 100);
    const overallFloor =
      profile.overallLossBasis === 'trailing_high_water' && profile.overallTrailingLockAtInitial
        ? Math.min(rawOverallFloor, startingBalance)
        : rawOverallFloor;
    const breachMetric =
      profile.overallBreachBasis === 'balance'
        ? scaledBalance
        : profile.overallBreachBasis === 'min_balance_equity'
          ? Math.min(scaledBalance, scaledEquity)
          : scaledEquity;
    const overallDdPct =
      overallRef > 0 ? Math.max(0, ((overallRef - breachMetric) / overallRef) * 100) : 0;
    const underwaterPct =
      highWaterMark > 0 ? Math.max(0, ((highWaterMark - scaledEquity) / highWaterMark) * 100) : 0;
    if (overallDdPct > maxOverallDdPct) maxOverallDdPct = overallDdPct;
    if (overallDdPct > dayMaxOverallDdPct) dayMaxOverallDdPct = overallDdPct;

    const profitProgressPct =
      profitTargetAmount > 0
        ? ((scaledBalance - startingBalance) / profitTargetAmount) * 100
        : 0;

    timeline.push({
      time: ts,
      tradingDayKey: currentDayKey,
      scaledBalance: Number(scaledBalance.toFixed(2)),
      scaledEquity: Number(scaledEquity.toFixed(2)),
      profitObjectiveTarget: Number(targetBalance.toFixed(2)),
      dailyFloorBalance: Number(dailyFloor.toFixed(2)),
      overallFloorBalance: Number(overallFloor.toFixed(2)),
      dailyDrawdownPct: Number(dailyDdPct.toFixed(3)),
      overallDrawdownPct: Number(overallDdPct.toFixed(3)),
      underwaterPct: Number(underwaterPct.toFixed(3)),
      highWaterMark: Number(highWaterMark.toFixed(2)),
      profitProgressPct: Number(profitProgressPct.toFixed(2)),
    });

    // Optional recovery warning trigger
    const effectiveWarningPct =
      profile.warningThresholdPct ?? profile.recoveryRequiredAfterWarningPct;
    if (
      recoveryEnabled &&
      profile.recoveryRequiredAfterWarningPct !== null &&
      effectiveWarningPct !== null &&
      !recoveryTriggered &&
      overallDdPct >= effectiveWarningPct - 1e-6
    ) {
      recoveryTriggered = true;
      events.push({
        id: `ev_warn_rec_${i}`,
        timestampUtc: ts,
        timestampIso: new Date(ts).toISOString(),
        tradingDayKey: currentDayKey,
        type: 'warning_recovery_triggered',
        severity: 'warn',
        message: `Drawdown reached ${overallDdPct.toFixed(2)}% (warning threshold ${effectiveWarningPct}%): account balance must recover to >= $${startingBalance.toLocaleString()} before passing.`,
        balance: scaledBalance,
        equity: scaledEquity,
        dailyDrawdownPct: dailyDdPct,
        overallDrawdownPct: overallDdPct,
      });
    }

    // 5. Evaluate Daily Breach BEFORE Pass
    if (dailyLossEnabled && dailyDdPct >= profile.dailyLossLimitPct - 1e-6) {
      status = 'failed';
      dayBreached = true;
      dailyBreachedFlag = true;
      failureCategory = 'daily_drawdown';
      failureReason = `Daily drawdown limit (${profile.dailyLossLimitPct}% on ${profile.dailyLossBasis}) breached on ${currentDayKey}: reached ${dailyDdPct.toFixed(2)}% (equity $${scaledEquity.toFixed(2)} vs floor $${dailyFloor.toFixed(2)}).`;
      breachTimestampUtc = ts;
      finalScaledBalance = scaledBalance;
      finalScaledEquity = scaledEquity;
      events.push({
        id: `ev_daily_breach_${i}`,
        timestampUtc: ts,
        timestampIso: new Date(ts).toISOString(),
        tradingDayKey: currentDayKey,
        type: 'daily_drawdown_breach',
        severity: 'fail',
        message: failureReason,
        balance: scaledBalance,
        equity: scaledEquity,
        dailyDrawdownPct: dailyDdPct,
        overallDrawdownPct: overallDdPct,
      });
      break;
    }

    // 6. Evaluate Overall Breach BEFORE Pass
    if (overallLossEnabled && breachMetric <= overallFloor + 1e-6) {
      status = 'failed';
      dayBreached = true;
      overallBreachedFlag = true;
      failureCategory = 'overall_drawdown';
      failureReason = `Overall drawdown limit (${profile.maxOverallLossPct}% on ${profile.overallLossBasis === 'trailing_high_water' ? 'trailing HWM' : 'initial balance'}) breached on ${currentDayKey}: reached ${overallDdPct.toFixed(2)}% (${profile.overallBreachBasis || 'equity'} $${breachMetric.toFixed(2)} vs floor $${overallFloor.toFixed(2)}).`;
      breachTimestampUtc = ts;
      finalScaledBalance = scaledBalance;
      finalScaledEquity = scaledEquity;
      events.push({
        id: `ev_overall_breach_${i}`,
        timestampUtc: ts,
        timestampIso: new Date(ts).toISOString(),
        tradingDayKey: currentDayKey,
        type: 'overall_drawdown_breach',
        severity: 'fail',
        message: failureReason,
        balance: scaledBalance,
        equity: scaledEquity,
        dailyDrawdownPct: dailyDdPct,
        overallDrawdownPct: overallDdPct,
      });
      break;
    }

    lastCompliantTs = ts;
    finalScaledBalance = scaledBalance;
    finalScaledEquity = scaledEquity;
    prevBalance = scaledBalance;
    prevEquity = scaledEquity;

    // 7. Check Profit Objective Milestone & Full Pass Eligibility
    const targetHitNow = !profitObjectiveEnabled || scaledBalance >= targetBalance - 1e-6;
    if (profitObjectiveEnabled && targetHitNow && profitObjectiveReachedAtFirstTs === null) {
      profitObjectiveReachedAtFirstTs = ts;
      events.push({
        id: `ev_target_${i}`,
        timestampUtc: ts,
        timestampIso: new Date(ts).toISOString(),
        tradingDayKey: currentDayKey,
        type: 'profit_objective_reached',
        severity: 'info',
        message: `Profit objective (+${profile.profitObjectivePct}%, $${targetBalance.toLocaleString()}) reached at realized balance $${scaledBalance.toFixed(2)}.`,
        balance: scaledBalance,
        equity: scaledEquity,
        dailyDrawdownPct: dailyDdPct,
        overallDrawdownPct: overallDdPct,
      });
    }

    if (targetHitNow) {
      const consistency = computeConsistencyState();
      const minDaysMet = !minTradingDaysEnabled || activeTradingDayKeys.size >= profile.minTradingDays;
      const minTradesMet = !minTradesEnabled || tradeCursor >= profile.minTrades;
      const recoveryOk = !recoveryEnabled || !recoveryTriggered || scaledBalance >= startingBalance - 1e-6;
      const allRulesRequired = profile.completionConditionMode !== 'profit_and_min_days_only';
      const canPassNow = allRulesRequired
        ? minDaysMet && minTradesMet && consistency.compliant && recoveryOk
        : minDaysMet;

      if (canPassNow) {
        status = 'passed';
        passedTimestampUtc = ts;
        events.push({
          id: `ev_pass_${i}`,
          timestampUtc: ts,
          timestampIso: new Date(ts).toISOString(),
          tradingDayKey: currentDayKey,
          type: 'evaluation_passed',
          severity: 'pass',
          message: `Simulated evaluation passed on ${currentDayKey} after ${activeTradingDayKeys.size} active trading day(s) and ${tradeCursor} closed trade(s).`,
          balance: scaledBalance,
          equity: scaledEquity,
          dailyDrawdownPct: dailyDdPct,
          overallDrawdownPct: overallDdPct,
        });
        break;
      }
    }
  }

  // Finalize last day's daily snapshot
  dailySnapshots.push({
    tradingDayKey: currentDayKey,
    dayNumber,
    startBalance: Number(dayStartBalance.toFixed(2)),
    startEquity: Number(dayStartEquity.toFixed(2)),
    dailyFloor: Number(
      ((profile.dailyLossBasis === 'balance'
        ? dayStartBalance
        : profile.dailyLossBasis === 'equity'
          ? dayStartEquity
          : Math.max(dayStartBalance, dayStartEquity)) *
        (1 - profile.dailyLossLimitPct / 100)).toFixed(2)
    ),
    endBalance: Number(finalScaledBalance.toFixed(2)),
    endEquity: Number(finalScaledEquity.toFixed(2)),
    dayPnl: Number(dayRealizedPnl.toFixed(2)),
    tradesCount: dayTradesCount,
    maxDailyDrawdownPct: Number(dayMaxDailyDdPct.toFixed(3)),
    maxOverallDrawdownPct: Number(dayMaxOverallDdPct.toFixed(3)),
    breached: dayBreached,
  });

  const consistency = computeConsistencyState();
  const minTradingDaysMet = activeTradingDayKeys.size >= profile.minTradingDays;
  const minTradesMet = tradeCursor >= profile.minTrades;
  const recoveryRuleMet = !recoveryTriggered || finalScaledBalance >= profile.initialBalance - 1e-6;
  const profitObjectiveReached =
    profitObjectiveReachedAtFirstTs !== null && finalScaledBalance >= targetBalance - 1e-6;

  if (status === null) {
    status = 'compliant_ended';
    if (profitObjectiveReachedAtFirstTs !== null && finalScaledBalance >= targetBalance - 1e-6) {
      if (!consistency.compliant) {
        failureCategory = 'consistency_unmet';
        failureReason = `Profit target reached, but single-day profit share (${consistency.maxDaySharePct?.toFixed(1) ?? 'N/A'}%) exceeded the ${profile.maxSingleDayProfitSharePct}% consistency cap before dataset ended.`;
      } else if (!minTradingDaysMet) {
        failureCategory = 'min_days_unmet';
        failureReason = `Profit target reached, but active trading days (${activeTradingDayKeys.size}) stayed below required minimum (${profile.minTradingDays}) before dataset ended.`;
      } else if (!minTradesMet) {
        failureCategory = 'min_days_unmet';
        failureReason = `Profit target reached, but closed trades (${tradeCursor}) stayed below required minimum (${profile.minTrades}) before dataset ended.`;
      }
    } else {
      failureCategory = 'none';
      failureReason = `Dataset ended without breaching risk limits; profit objective (+${profile.profitObjectivePct}%) was not completed.`;
    }

    events.push({
      id: 'ev_compliant_end',
      timestampUtc: lastCompliantTs,
      timestampIso: new Date(lastCompliantTs).toISOString(),
      tradingDayKey: currentDayKey,
      type: 'evaluation_compliant_ended',
      severity: 'info',
      message: failureReason || 'Evaluation remained compliant until dataset ended.',
      balance: finalScaledBalance,
      equity: finalScaledEquity,
      dailyDrawdownPct: maxDailyDdPct,
      overallDrawdownPct: maxOverallDdPct,
    });
  }

  const endTs = breachTimestampUtc ?? passedTimestampUtc ?? lastCompliantTs;
  const compliantEndTs = breachTimestampUtc ?? endTs;
  const compliantDurationMs = Math.max(0, compliantEndTs - startTs);
  const compliantCalendarDays = Number((compliantDurationMs / 86_400_000).toFixed(2));
  const netReturnPct =
    profile.initialBalance > 0
      ? Number((((finalScaledBalance - profile.initialBalance) / profile.initialBalance) * 100).toFixed(2))
      : 0;
  const profitObjectiveProgressPct =
    profitTargetAmount > 0
      ? Number(
          Math.max(
            -200,
            Math.min(500, ((finalScaledBalance - profile.initialBalance) / profitTargetAmount) * 100)
          ).toFixed(2)
        )
      : 0;

  const ruleCompliancePct = computeRuleComplianceScore({
    status,
    profitObjectiveProgressPct,
    dailyBreached: dailyBreachedFlag,
    overallBreached: overallBreachedFlag,
    durationExceeded: durationExceededFlag,
    consistencyCompliant: consistency.compliant,
    minTradingDaysMet,
    minTradesMet,
    recoveryRuleMet,
  });

  const simHash = fnv1aHash(
    JSON.stringify({
      profile,
      startTs,
      endTs,
      status,
      failureCategory,
      finalScaledBalance: Number(finalScaledBalance.toFixed(4)),
      maxDailyDdPct: Number(maxDailyDdPct.toFixed(4)),
      maxOverallDdPct: Number(maxOverallDdPct.toFixed(4)),
      tradesEvaluated: tradeCursor,
    }),
    'peval'
  );

  return {
    profileId: profile.id,
    profileName: profile.name,
    profileVersion: profile.version ?? 1,
    profileVersionId: profile.versionId ?? `${profile.id}_v${profile.version ?? 1}`,
    profileSnapshot: { ...profile },
    status,
    failureReason,
    failureCategory,
    breachTimestampUtc,
    breachTimestampIso: breachTimestampUtc !== null ? new Date(breachTimestampUtc).toISOString() : null,
    passedTimestampUtc,
    passedTimestampIso: passedTimestampUtc !== null ? new Date(passedTimestampUtc).toISOString() : null,
    startTimestampUtc: startTs,
    endTimestampUtc: endTs,
    compliantDurationMs,
    compliantCalendarDays,
    activeTradingDays: activeTradingDayKeys.size,
    tradesEvaluated: tradeCursor,
    finalBalance: Number(finalScaledBalance.toFixed(2)),
    finalEquity: Number(finalScaledEquity.toFixed(2)),
    netReturnPct,
    profitObjectiveTargetAmount: Number(profitTargetAmount.toFixed(2)),
    profitObjectiveProgressPct,
    profitObjectiveReached,
    maxDailyDrawdownPct: Number(maxDailyDdPct.toFixed(2)),
    maxOverallDrawdownPct: Number(maxOverallDdPct.toFixed(2)),
    consistencyMaxDaySharePct: consistency.maxDaySharePct,
    consistencyCompliant: consistency.compliant,
    minTradingDaysMet,
    minTradesMet,
    recoveryRuleTriggered: recoveryTriggered,
    recoveryRuleMet,
    ruleCompliancePct,
    simulationHash: simHash,
    timeline,
    dailySnapshots,
    events,
    validationErrors: [],
  };
}

export function computePropEvaluationSummary(
  results: PropEvaluationRunResult[]
): PropEvaluationSummaryStats {
  const total = results.length;
  if (total === 0) {
    return {
      totalProfilesTested: 0,
      simulatedPasses: 0,
      simulatedFailures: 0,
      compliantEndedCount: 0,
      incompleteEvaluations: 0,
      simulatedPassRatePct: 0,
      averageDurationDays: 0,
      longestCompliantDurationDays: 0,
      averageMaxDrawdownPct: 0,
      mostCommonFailureReason: 'None',
    };
  }

  let passes = 0;
  let failures = 0;
  let compliantEnded = 0;
  let incomplete = 0;
  let durSum = 0;
  let longestDur = 0;
  let ddSum = 0;
  const validResults = results.filter((r) => r.status !== 'incomplete');
  const failureCounts = new Map<string, number>();

  const labelForCategory = (cat: PropEvaluationFailureCategory): string => {
    switch (cat) {
      case 'daily_drawdown':
        return 'Daily Drawdown Breach';
      case 'overall_drawdown':
        return 'Overall Drawdown Breach';
      case 'duration_limit':
        return 'Duration Limit Exceeded';
      case 'consistency_unmet':
        return 'Consistency Rule Unmet';
      case 'min_days_unmet':
        return 'Min Trading Days / Trades Unmet';
      case 'incomplete_data':
        return 'Incomplete Dataset';
      case 'invalid_profile':
        return 'Invalid Profile Configuration';
      default:
        return 'Other';
    }
  };

  for (const r of results) {
    if (r.status === 'passed') passes += 1;
    else if (r.status === 'failed') {
      failures += 1;
      const lbl = labelForCategory(r.failureCategory);
      failureCounts.set(lbl, (failureCounts.get(lbl) ?? 0) + 1);
    } else if (r.status === 'compliant_ended') compliantEnded += 1;
    else {
      incomplete += 1;
    }

    if (r.status !== 'incomplete') {
      durSum += r.compliantCalendarDays;
      if (r.compliantCalendarDays > longestDur) longestDur = r.compliantCalendarDays;
      ddSum += r.maxOverallDrawdownPct;
    }
  }

  const deciderCount = passes + failures + compliantEnded;
  const simulatedPassRatePct =
    deciderCount > 0 ? Number(((passes / deciderCount) * 100).toFixed(1)) : 0;

  let topFailure = 'None';
  let topFailureCount = 0;
  for (const [label, count] of failureCounts.entries()) {
    if (count > topFailureCount) {
      topFailureCount = count;
      topFailure = `${label} (${count})`;
    }
  }

  return {
    totalProfilesTested: total,
    simulatedPasses: passes,
    simulatedFailures: failures,
    compliantEndedCount: compliantEnded,
    incompleteEvaluations: incomplete,
    simulatedPassRatePct,
    averageDurationDays:
      validResults.length > 0 ? Number((durSum / validResults.length).toFixed(2)) : 0,
    longestCompliantDurationDays: Number(longestDur.toFixed(2)),
    averageMaxDrawdownPct:
      validResults.length > 0 ? Number((ddSum / validResults.length).toFixed(2)) : 0,
    mostCommonFailureReason: topFailure,
  };
}

export type PropComparisonSortKey =
  | 'status'
  | 'duration'
  | 'maxDrawdown'
  | 'ruleCompliance'
  | 'profitProgress'
  | 'failureFrequency';

export function sortAndFilterPropEvaluationResults(
  results: PropEvaluationRunResult[],
  options: {
    statusFilter?: PropEvaluationStatus | 'all';
    searchQuery?: string;
    sortBy?: PropComparisonSortKey;
    sortDirection?: 'asc' | 'desc';
  }
): PropEvaluationRunResult[] {
  const query = (options.searchQuery || '').trim().toLowerCase();
  const statusFilter = options.statusFilter || 'all';
  const sortBy = options.sortBy || 'ruleCompliance';
  const dir = options.sortDirection || 'desc';
  const mult = dir === 'asc' ? 1 : -1;

  const categoryFreq = new Map<PropEvaluationFailureCategory, number>();
  for (const r of results) {
    if (r.failureCategory !== 'none') {
      categoryFreq.set(r.failureCategory, (categoryFreq.get(r.failureCategory) ?? 0) + 1);
    }
  }

  const statusRank: Record<PropEvaluationStatus, number> = {
    passed: 4,
    compliant_ended: 3,
    failed: 2,
    incomplete: 1,
  };

  return results
    .filter((r) => {
      if (statusFilter !== 'all' && r.status !== statusFilter) return false;
      if (!query) return true;
      return (
        r.profileName.toLowerCase().includes(query) ||
        (r.failureReason || '').toLowerCase().includes(query) ||
        r.status.toLowerCase().includes(query) ||
        r.profileSnapshot.resetTimezone.toLowerCase().includes(query)
      );
    })
    .slice()
    .sort((a, b) => {
      let cmp = 0;
      switch (sortBy) {
        case 'status':
          cmp = statusRank[a.status] - statusRank[b.status];
          break;
        case 'duration':
          cmp = a.compliantDurationMs - b.compliantDurationMs;
          break;
        case 'maxDrawdown':
          cmp = a.maxOverallDrawdownPct - b.maxOverallDrawdownPct;
          break;
        case 'ruleCompliance':
          cmp = a.ruleCompliancePct - b.ruleCompliancePct;
          break;
        case 'profitProgress':
          cmp = a.profitObjectiveProgressPct - b.profitObjectiveProgressPct;
          break;
        case 'failureFrequency': {
          const fa = a.failureCategory === 'none' ? 0 : (categoryFreq.get(a.failureCategory) ?? 0);
          const fb = b.failureCategory === 'none' ? 0 : (categoryFreq.get(b.failureCategory) ?? 0);
          cmp = fa - fb;
          break;
        }
      }
      if (cmp !== 0) return cmp * mult;
      return a.profileName.localeCompare(b.profileName);
    });
}

export interface PropEvaluationBatchMetadata {
  ownerId?: string;
  sourceBacktestResultId?: string | null;
  sourceRunId?: string | null;
  sourcePassNumber?: number | null;
  evaluatedAtUtc?: string;
  signal?: AbortSignal;
  onProgress?: (completed: number, total: number) => void;
  completenessOptions?: BacktestCompletenessCheckOptions;
}

export function buildPropEvaluationBatchReport(
  result: BacktestResult | null | undefined,
  profiles: PropEvaluationProfile[],
  metadata?: Omit<PropEvaluationBatchMetadata, 'signal' | 'onProgress'>
): PropEvaluationBatchReport {
  const results = profiles.map((p) =>
    evaluateBacktestAgainstProfile(result, p, metadata?.completenessOptions)
  );
  return assembleBatchReport(result, results, false, profiles, metadata);
}

export async function evaluateBacktestAgainstProfilesAsync(
  result: BacktestResult | null | undefined,
  profiles: PropEvaluationProfile[],
  metadata?: PropEvaluationBatchMetadata
): Promise<PropEvaluationBatchReport> {
  const results: PropEvaluationRunResult[] = [];
  let interrupted = false;

  for (let i = 0; i < profiles.length; i++) {
    if (metadata?.signal?.aborted) {
      interrupted = true;
      break;
    }
    results.push(
      evaluateBacktestAgainstProfile(result, profiles[i], metadata?.completenessOptions)
    );
    metadata?.onProgress?.(i + 1, profiles.length);
    if (i < profiles.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  return assembleBatchReport(result, results, interrupted, profiles, metadata);
}

export function matchesEvaluationResultIdentity(
  report: PropEvaluationBatchReport | null | undefined,
  result: BacktestResult | null | undefined,
  strategyId: string,
  ownerId?: string
): boolean {
  if (!report || !result) return false;
  if (report.strategyId !== strategyId) return false;
  if (ownerId && report.ownerId && report.ownerId !== ownerId) return false;

  const resultFp = computeConfigFingerprint(result.config, result.config.strategyId);
  const datasetFp = result.dataQuality?.summary?.fingerprint || 'no_dataset_fp';

  if (report.sourceBacktestResultId && result.id) {
    if (report.sourceBacktestResultId !== result.id) return false;
  }
  if (report.sourceConfigFingerprint !== resultFp) return false;
  if (report.datasetFingerprint !== datasetFp) return false;
  return true;
}

function assembleBatchReport(
  result: BacktestResult | null | undefined,
  results: PropEvaluationRunResult[],
  interrupted: boolean,
  profiles: PropEvaluationProfile[],
  metadata?: Omit<PropEvaluationBatchMetadata, 'signal' | 'onProgress'>
): PropEvaluationBatchReport {
  const summary = computePropEvaluationSummary(results);
  const cfg = result?.config;
  const sourceFp = cfg ? computeConfigFingerprint(cfg, cfg.strategyId) : 'no_config';
  const datasetFp = result?.dataQuality?.summary?.fingerprint || 'no_dataset_fp';
  const sourceBtId = metadata?.sourceBacktestResultId ?? result?.id ?? null;
  const profileVersionSetKey = computeProfileVersionSetKey(profiles);

  const batchHash = fnv1aHash(
    JSON.stringify({
      engine: PROP_EVALUATION_ENGINE_VERSION,
      sourceBtId,
      sourceFp,
      datasetFp,
      profileVersionSetKey,
      interrupted,
      hashes: results.map((r) => r.simulationHash),
    }),
    'pbatch'
  );

  return {
    id: `PEVAL-${batchHash.toUpperCase()}`,
    ownerId: metadata?.ownerId,
    engineVersion: PROP_EVALUATION_ENGINE_VERSION,
    evaluatedAtUtc: metadata?.evaluatedAtUtc || new Date().toISOString(),
    strategyId: cfg?.strategyId || 'unknown',
    strategyName: cfg?.strategyName || 'Active Strategy',
    symbol: cfg?.symbol || 'N/A',
    timeframe: cfg?.timeframe || 'H1',
    dateFrom: cfg?.dateFrom || '',
    dateTo: cfg?.dateTo || '',
    sourceBacktestResultId: sourceBtId,
    sourceRunId: metadata?.sourceRunId ?? null,
    sourcePassNumber: metadata?.sourcePassNumber ?? null,
    sourceConfigFingerprint: sourceFp,
    profileVersionSetKey,
    datasetProvider: result?.dataQuality?.provider || cfg?.provider || 'Unknown Provider',
    datasetProvenanceType: result?.provenanceType || 'synthetic',
    isSyntheticData: Boolean(result?.isSyntheticData ?? true),
    datasetFingerprint: datasetFp,
    simulationDisclaimer: PROP_SIMULATION_DISCLAIMER,
    interrupted,
    batchHash,
    summary,
    results,
  };
}
