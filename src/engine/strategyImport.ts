import {
  BacktestConfig,
  BacktestResult,
  EngineType,
  StrategyDefinition,
  StrategyParamValue,
} from '../types/quant';
import {
  getModellingLabel,
  getMt5ModelCode,
  parseMql5Source,
  resolveModellingMode,
} from './mt5Bridge';
import { parsePineScript } from './pineRuntime';

export function detectEngineFromFile(fileName: string, code: string): EngineType {
  if (/\.(mq5|mqh)$/i.test(fileName)) return 'mt5';
  if (/\.pine$/i.test(fileName)) return 'pine';
  // Inspect code content when extension is .txt or unknown
  if (
    /void\s+OnTick\s*\(/.test(code) ||
    /#property\s+(version|description|copyright)/i.test(code) ||
    /^(?:input|sinput|extern)\s+(?:int|uint|long|double|float|bool|string)\s+/m.test(code)
  ) {
    return 'mt5';
  }
  return 'pine';
}

/**
 * Extracts strictly the default inputs declared in a strategy.
 * Ensures no prior/irrelevant keys leak into the test bench config.
 */
export function buildDefaultParamsRecord(
  strategy: StrategyDefinition
): Record<string, StrategyParamValue> {
  const out: Record<string, StrategyParamValue> = {};
  for (const p of strategy.params) {
    out[p.key] = p.defaultValue;
  }
  return out;
}

export function resetStrategyParamsToDefaults(
  strategy: StrategyDefinition
): StrategyDefinition {
  return {
    ...strategy,
    params: strategy.params.map((p) => ({
      ...p,
      value: p.defaultValue,
    })),
  };
}

export function parseImportedStrategyFile(
  fileName: string,
  code: string
): StrategyDefinition {
  const engine = detectEngineFromFile(fileName, code);
  const id = `${engine}-import-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 6)}`;

  if (engine === 'mt5') {
    const parsed = parseMql5Source(code, fileName);
    const cleanParams = parsed.params.map((p) => ({
      ...p,
      value: p.defaultValue,
    }));
    return {
      id,
      name: parsed.name,
      engine: 'mt5',
      version: parsed.version,
      description: `Imported MQL5 EA (${fileName})`,
      code,
      params: cleanParams,
      compiledValid: parsed.valid,
      diagnostics: parsed.diagnostics,
      usesDll: parsed.usesDll,
    };
  }

  const parsed = parsePineScript(code);
  const cleanName =
    parsed.name && parsed.name !== 'Custom Pine Strategy'
      ? parsed.name
      : fileName.replace(/\.(pine|txt)$/i, '');
  const cleanParams = parsed.params.map((p) => ({
    ...p,
    value: p.defaultValue,
  }));

  return {
    id,
    name: cleanName,
    engine: 'pine',
    version: parsed.version,
    description: `Imported Pine Script (${fileName})`,
    code,
    params: cleanParams,
    compiledValid: parsed.valid,
    diagnostics: parsed.diagnostics,
    usesDll: false,
  };
}

/**
 * Builds an authentic MetaTrader 5 / Strategy Tester `.set` preset file
 * containing ONLY the EA's declared parameters with tested values and
 * full backtest environment metadata in semicolon-prefixed comments.
 */
export function generateMt5SetFile(
  strategy: StrategyDefinition,
  config: BacktestConfig,
  result?: BacktestResult | null,
  overrideParams?: Record<string, StrategyParamValue>
): string {
  const activeParams = overrideParams ?? config.params;
  const matchingResult =
    result && result.config.strategyId === strategy.id ? result : null;
  const modelling = resolveModellingMode(config);
  const modellingLabel = getModellingLabel(modelling);
  const modelCode = getMt5ModelCode(modelling);

  const lines: string[] = [
    `; MEVO QUANT LAB — Strategy Tester Settings File (.set)`,
    `; Generated: ${new Date().toISOString()}`,
    `; Strategy: ${strategy.name} (${strategy.engine === 'mt5' ? 'MQL5 EA' : `Pine ${strategy.version}`})`,
    `; Symbol: ${config.symbol} | Timeframe: ${config.timeframe} | Period: ${config.dateFrom.replace(/-/g, '.')}-${config.dateTo.replace(/-/g, '.')}`,
    `; Modelling: ${modellingLabel} (Model=${modelCode})`,
    `; InitialDeposit: ${config.initialCapital} | LotSize: ${config.lotSize} | SpreadPips: ${config.spreadPips} | CommissionPerLot: ${config.commissionPerLot} | SlippagePips: ${config.slippagePips}`,
  ];

  if (matchingResult) {
    const a = matchingResult.analytics;
    lines.push(
      `; BacktestResult: NetProfit=${a.netProfit >= 0 ? '+' : '-'}$${Math.abs(a.netProfit).toFixed(2)} (${a.netProfitPct.toFixed(2)}%) | ProfitFactor=${a.profitFactor.toFixed(2)} | MaxDrawdown=${a.maxDrawdownPct.toFixed(2)}% | WinRate=${a.winRate.toFixed(1)}% | Trades=${a.totalTrades} | Sharpe=${a.sharpeRatio.toFixed(2)}`
    );
  }

  lines.push(';');

  if (strategy.params.length === 0) {
    lines.push('; No declared input parameters in this script.');
    return lines.join('\n');
  }

  for (const p of strategy.params) {
    const rawVal =
      activeParams[p.key] !== undefined ? activeParams[p.key] : p.defaultValue;

    if (p.type === 'bool') {
      const bVal = Boolean(rawVal);
      const bDef = Boolean(p.defaultValue);
      lines.push(`${p.key}=${bVal}||${bDef}||0||true||N`);
    } else if (p.type === 'string') {
      lines.push(`${p.key}=${String(rawVal)}`);
    } else {
      const nVal = Number(rawVal);
      const nDef = Number(p.defaultValue);
      const step = p.step ?? (p.type === 'float' ? 0.1 : 1);
      const maxVal = p.max ?? Math.max(nDef * 2, nVal);
      lines.push(`${p.key}=${nVal}||${nDef}||${step}||${maxVal}||N`);
    }
  }

  return lines.join('\n');
}
