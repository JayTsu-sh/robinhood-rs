export const steps = [
  { id: 'basics', title: '基本信息', short: '基本信息' },
  { id: 'filter', title: '文件筛选策略', short: '文件筛选' },
  { id: 'rules', title: '冷热分层策略', short: '冷热分类' },
  { id: 'trigger', title: '触发策略', short: '触发策略' },
  { id: 'execution', title: '执行参数', short: '执行参数' },
  { id: 'review', title: '确认与预览', short: '确认与预览' },
] as const;
export type WizardStep = typeof steps[number]['id'];
export const poolMigration = 'lustre.pool_migrate';
export const week = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

export const sizeUnits = { B: 'B', KiB: 'KiB', MiB: 'MiB', GiB: 'GiB', TiB: 'TiB', PiB: 'PiB' };
export const intervalUnits = { m: '分钟', h: '小时', d: '天' };
export const durationUnits = { ms: '毫秒', s: '秒', ...intervalUnits };
const clockTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const conditionFields = {
  'object.size': { label: '文件大小', kind: 'size' },
  'object.last_access': { label: '最后访问时间', kind: 'age' },
  'object.last_modified': { label: '最后修改时间', kind: 'age' },
  'object.last_changed': { label: '最后状态变更时间', kind: 'age' },
  'object.uid': { label: '所属用户（UID）', kind: 'identity' },
  'object.gid': { label: '所属组（GID）', kind: 'identity' },
  'object.project_id': { label: '项目 ID', kind: 'identity' },
  'object.path': { label: '文件系统内路径', kind: 'namespace' },
  'object.name': { label: '文件名', kind: 'namespace' },
  'lustre.heat.readsample': { label: '读取次数热度', kind: 'heat' },
  'lustre.heat.readbyte': { label: '读取字节热度', kind: 'heat' },
} as const;
export type Field = keyof typeof conditionFields;
export type ConditionContext = 'filter' | 'rules';
export const commonConditionFields: Record<ConditionContext, readonly Field[]> = {
  filter: ['object.name', 'object.path', 'object.uid', 'object.gid', 'object.size'],
  rules: ['object.last_modified', 'object.last_access', 'lustre.heat.readsample', 'lustre.heat.readbyte', 'object.size'],
};
// Keep project ID readable in existing documents. Lustre scans do not collect it.
export const selectableConditionFields = (Object.keys(conditionFields) as Field[])
  .filter((field) => field !== 'object.project_id');
const ruleFieldLabels: Partial<Record<Field, string>> = {
  'object.last_modified': '距上次修改',
  'object.last_access': '距上次访问',
  'object.last_changed': '距上次状态变更',
};
export function conditionFieldLabel(field: Field, context: ConditionContext) {
  return (context === 'rules' ? ruleFieldLabels[field] : undefined) ?? conditionFields[field].label;
}
export const comparisons = { eq: '=', ne: '≠', lt: '<', lte: '≤', gt: '>', gte: '≥' };
export const namespaceComparisons = { eq: '=', ne: '≠', glob: '通配匹配' };
export const ageComparisons = { older_than: '超过', lt: '<', lte: '≤', gt: '>', gte: '≥' };
const readableAgeComparisons = { ...ageComparisons, ...comparisons };
export const conditionInputs = {
  age: { operators: ageComparisons, op: 'older_than', unit: 'd' },
  size: { operators: comparisons, op: 'gte', unit: 'MiB' },
  identity: { operators: comparisons, op: 'eq', unit: '' },
  heat: { operators: comparisons, op: 'gte', unit: '' },
  namespace: { operators: namespaceComparisons, op: 'glob', unit: '' },
};
export const ruleMatchModes = { conditions: '按条件匹配', remaining: '匹配前面规则尚未命中的候选文件' };
export const candidateOrders = {
  fid: '按 FID', oldest_access: '最久未访问优先', newest_access: '最近访问优先',
  oldest_modification: '最久未修改优先', largest_first: '大文件优先',
};
export function conditionFieldKind(field: Field) {
  return conditionFields[field].kind;
}
const sizeFactors = Object.fromEntries(Object.keys(sizeUnits).map((unit, i) => [unit, BigInt(1024 ** i)]));
const durationFactors = { ms: BigInt(1), s: BigInt(1000), m: BigInt(60000), h: BigInt(3600000), d: BigInt(86400000) };
const maxU64 = BigInt('18446744073709551615');
const maxI64 = BigInt('9223372036854775807');

type Join = 'all' | 'any';
type ActivationMode = 'preview' | 'enforced';
export type FieldPath = (string | number)[];
export interface Quantity { amount: string; unit: string }
// Form.List moves these indices with their rows. Newly added rows have no saved counterpart.
export interface Clause extends Quantity { field?: Field; op: string; originalIndex?: number; sizeWasNumeric?: boolean }
export interface ConditionGroup { join: Join; clauses: Clause[]; originalForm?: 'standalone' | 'exclusion-list' }
export interface Rule {
  name: string;
  decision: 'execute' | 'skip';
  matchMode?: keyof typeof ruleMatchModes;
  condition: ConditionGroup;
  originalIndex?: number;
}

export interface WizardValues {
  clusterId?: string;
  name: string;
  description: string;
  filesystem: string;
  sourcePool: string;
  targetPool: string;
  scoped: boolean;
  root: string;
  recursive?: boolean;
  excludedSubtrees: string[];
  include: ConditionGroup;
  exclude: ConditionGroup;
  rules: Rule[];
  trigger?: 'periodic' | 'manual' | 'pool_usage';
  interval: Quantity;
  firstTime?: string;
  firstTimezone?: string;
  highWatermark?: string;
  lowWatermark?: string;
  windowEnabled: boolean;
  timezone: string;
  start: string;
  end: string;
  maxOperations: string;
  maxSubmitAttempts: string;
  maxLogicalBytes: Quantity;
  maxDuration: Quantity;
  maxFileBytes: Quantity;
  minResidence: Quantity;
  candidateOrder?: keyof typeof candidateOrders;
  maxRate?: string;
  minTargetFree?: string;
  retries?: string;
  maxConcurrency?: string;
  pauseErrorRate?: string;
  pauseMinFailures?: string;
}

export interface PolicySettings {
  enabled: boolean;
  mode: ActivationMode;
}

export interface DirectoryScope { root: string; excludedSubtrees?: string[]; recursive?: boolean }
type Condition = true | ClauseExpression | { all: ClauseExpression[] } | { any: ClauseExpression[] };
interface ClauseExpression { field: Field; op: string; value: string | number }
export interface PolicyAction {
  type?: string;
  params?: { sourcePool?: string; targetPool?: string; maxFileBytes?: string | number;
    minResidence?: string; maxMibPerSecond?: number; minTargetFreePercent?: number; retries?: number; maxConcurrency?: number };
}
interface RuleEntry {
  name?: string;
  priority?: number;
  match: unknown;
  decision: string;
  action?: PolicyAction;
}

export interface PolicyDefinition {
  apiVersion: string;
  kind: string;
  metadata: { name: string; description?: string };
  spec: {
    enabled?: boolean;
    target: { filesystem: string; directoryScope?: DirectoryScope; where?: unknown };
    trigger: { type: string; interval?: string; firstAt?: { time: string; timezone: string };
      highPercent?: number; lowPercent?: number };
    rules: { defaults?: { action?: PolicyAction }; entries: RuleEntry[]; exclude?: unknown[] };
    execution: {
      candidateOrder?: keyof typeof candidateOrders;
      failurePause?: { percent: number; minFailures: number };
      activation?: { mode: ActivationMode };
      admissionWindow?: { timezone: string; weekly: { days: string[]; start: string; end: string }[] };
      budget: { run: {
        maxOperations: number;
        maxSubmitAttempts: number;
        maxObjectLogicalBytes: string | number;
        maxDuration?: string;
      } };
    };
  };
}

export function emptyGroup(): ConditionGroup {
  return { join: 'all', clauses: [] };
}

export function newRule(position: number): Rule {
  return { name: `规则 ${position}`, decision: 'execute', condition: emptyGroup() };
}

export function newWizardValues(): WizardValues {
  return {
    name: '', description: '', filesystem: '', sourcePool: '', targetPool: '',
    scoped: true, root: '/', excludedSubtrees: [], include: emptyGroup(), exclude: emptyGroup(),
    rules: [newRule(1)], trigger: 'periodic', interval: { amount: '1', unit: 'h' }, windowEnabled: false,
    firstTime: '', firstTimezone: 'Asia/Shanghai', highWatermark: '85', lowWatermark: '75',
    timezone: 'Asia/Shanghai', start: '22:00', end: '06:00',
    maxOperations: '100', maxSubmitAttempts: '100',
    maxLogicalBytes: { amount: '100', unit: 'GiB' },
    maxDuration: { amount: '30', unit: 'm' },
    maxFileBytes: { amount: '10', unit: 'GiB' },
    minResidence: { amount: '', unit: 'h' },
  };
}

export function quantityText({ amount, unit }: Quantity) {
  return `${amount}${unit}`;
}

function conditionValue({ field, amount, unit, sizeWasNumeric }: Clause): ClauseExpression['value'] {
  const kind = field && conditionFieldKind(field);
  if (kind === 'namespace') return amount;
  if (kind === 'identity' || kind === 'heat') return Number(amount);
  if (kind === 'size') {
    if (amount === '0') return 0;
    const bytes = Number(amount);
    if (sizeWasNumeric && unit === 'B' && Number.isSafeInteger(bytes)) return bytes;
  }
  return quantityText({ amount, unit });
}

function conditionExpression({ join, clauses, originalForm }: ConditionGroup): Condition {
  const expressions = clauses.map((clause): ClauseExpression => {
    if (!clause.field) throw new Error('Missing policy condition field');
    return { field: clause.field, op: clause.op, value: conditionValue(clause) };
  });
  if (!expressions.length) return true;
  if (originalForm === 'standalone' && join === 'all' && expressions.length === 1) return expressions[0];
  return join === 'all' ? { all: expressions } : { any: expressions };
}

function exclusionExpressions(group: ConditionGroup): Condition[] {
  const expression = conditionExpression(group);
  if (expression === true) return [];
  if (group.originalForm === 'exclusion-list' && 'any' in expression) return expression.any;
  return [expression];
}

export function policyDocument(values: WizardValues, settings: PolicySettings) {
  const { name, description, filesystem, sourcePool, targetPool, root, excludedSubtrees } = values;
  return {
    apiVersion: 'hsm.storage.io/v1alpha3',
    kind: 'Policy',
    metadata: { name, ...(description && { description }) },
    spec: {
      enabled: settings.enabled,
      target: {
        filesystem,
        objectType: 'file',
        where: conditionExpression(values.include),
        ...(values.scoped && { directoryScope: {
          root, excludedSubtrees, ...(values.recursive !== undefined && { recursive: values.recursive }),
        } }),
      },
      trigger: values.trigger === 'manual' ? { type: 'manual' } : values.trigger === 'pool_usage' ? {
        type: 'pool_usage', interval: quantityText(values.interval),
        highPercent: Number(values.highWatermark), lowPercent: Number(values.lowWatermark),
      } : {
        type: 'periodic', interval: quantityText(values.interval),
        ...(values.firstTime && { firstAt: { time: values.firstTime, timezone: values.firstTimezone?.trim() } }),
      },
      objective: { type: 'exhaust' },
      rules: {
        defaults: { action: { type: poolMigration, params: {
          sourcePool, targetPool, maxFileBytes: quantityText(values.maxFileBytes),
          ...(values.minResidence.amount && { minResidence: quantityText(values.minResidence) }),
          ...(values.maxRate && { maxMibPerSecond: Number(values.maxRate) }),
          ...(values.minTargetFree && { minTargetFreePercent: Number(values.minTargetFree) }),
          ...(values.retries && { retries: Number(values.retries) }),
          ...(values.maxConcurrency && { maxConcurrency: Number(values.maxConcurrency) }),
        } } },
        exclude: exclusionExpressions(values.exclude),
        entries: values.rules.map(({ name: label, decision, matchMode, condition }, index) => ({
          name: label.trim(), priority: values.rules.length - index,
          match: matchMode === 'remaining' ? true : conditionExpression(condition), decision,
        })),
      },
      execution: {
        ...(values.candidateOrder && { candidateOrder: values.candidateOrder }),
        ...(values.pauseErrorRate && { failurePause: {
          percent: Number(values.pauseErrorRate), minFailures: Number(values.pauseMinFailures),
        } }),
        activation: { mode: settings.mode },
        ...(values.windowEnabled && {
          admissionWindow: { timezone: values.timezone.trim(), weekly: [{ days: week, start: values.start, end: values.end }] },
        }),
        budget: {
          run: {
            maxOperations: Number(values.maxOperations), maxSubmitAttempts: Number(values.maxSubmitAttempts),
            maxObjectLogicalBytes: quantityText(values.maxLogicalBytes),
            maxDuration: quantityText(values.maxDuration),
          },
        },
      },
    },
  };
}

function readQuantity(value: string | number, units: Record<string, string>): Quantity {
  const parsed = typeof value === 'string' && /^(\d+)([a-zA-Z]+)$/.exec(value);
  if (parsed && Object.hasOwn(units, parsed[2])) return { amount: parsed[1], unit: parsed[2] };
  if (value === 0 && Object.hasOwn(units, 'B')) return { amount: '0', unit: 'B' };
  throw new Error('Unsupported quantity');
}

function readGroup(expression: unknown): ConditionGroup {
  if (expression === true) return emptyGroup();
  if (!expression || typeof expression !== 'object') throw new Error('Unsupported policy condition group');
  const wasStandalone = Object.hasOwn(expression, 'field');
  const group: Partial<Record<Join, ClauseExpression[]>> = wasStandalone
    ? { all: [expression as ClauseExpression] }
    : expression;
  const join = group.all ? 'all' : 'any';
  const clauses = group[join]?.map(({ field, op, value }, originalIndex) => {
    if (!Object.hasOwn(conditionFields, field)) throw new Error('Unsupported policy condition');
    const kind = conditionFieldKind(field);
    const operators = kind === 'age' ? readableAgeComparisons : conditionInputs[kind].operators;
    if (!Object.hasOwn(operators, op)) throw new Error('Unsupported comparison');
    if (kind === 'namespace') {
      if (typeof value !== 'string') throw new Error('Unsupported path filter');
      return { originalIndex, field, op, amount: value, unit: '' };
    }
    if (kind === 'identity' || kind === 'heat') {
      const limit = kind === 'identity' ? 0xffffffff : Number.MAX_SAFE_INTEGER;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > limit) {
        throw new Error('Unsupported numeric condition');
      }
      return { originalIndex, field, op, amount: String(value), unit: '' };
    }
    if (kind === 'size' && typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
      return { originalIndex, field, op, amount: String(value), unit: 'B', sizeWasNumeric: true };
    }
    return { originalIndex, field, op, ...readQuantity(value, kind === 'size' ? sizeUnits : durationUnits) };
  });
  if (!clauses?.length) throw new Error('Unsupported policy condition group');
  return { join, clauses, originalForm: wasStandalone ? 'standalone' : undefined };
}

function equalJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const a = Object.entries(left);
  const b = right as Record<string, unknown>;
  return a.length === Object.keys(b).length && a.every(([key, value]) => Object.hasOwn(b, key) && equalJson(value, b[key]));
}

export function readEditablePolicy(document: PolicyDefinition) {
  try {
    const { metadata, spec } = document;
    const values = newWizardValues();
    const params = spec.rules.defaults?.action?.params;
    const scope = spec.target.directoryScope;
    const budget = spec.execution.budget.run;
    const window = spec.execution.admissionWindow;
    const exclusions = spec.rules.exclude ?? [];
    if (!params?.sourcePool || !params.targetPool || !params.maxFileBytes || !budget.maxDuration) return null;
    const { type: trigger, firstAt, interval, highPercent, lowPercent } = spec.trigger;
    if (trigger !== 'manual' && ((trigger !== 'periodic' && trigger !== 'pool_usage') || !interval)) return null;
    if (!Number.isSafeInteger(budget.maxOperations) || !Number.isSafeInteger(budget.maxSubmitAttempts)) return null;
    const settings: PolicySettings = { enabled: spec.enabled !== false, mode: spec.execution.activation?.mode ?? 'preview' };
    const decoded: WizardValues = {
      ...values,
      name: metadata.name, description: metadata.description ?? '', filesystem: spec.target.filesystem,
      sourcePool: params.sourcePool, targetPool: params.targetPool, scoped: !!scope,
      root: scope?.root ?? '/', excludedSubtrees: scope?.excludedSubtrees ?? [], recursive: scope?.recursive,
      include: readGroup(spec.target.where),
      exclude: exclusions.length > 1 ? { ...readGroup({ any: exclusions }), originalForm: 'exclusion-list' }
        : readGroup(exclusions[0] ?? true),
      rules: spec.rules.entries.map(({ name, decision, match }, originalIndex) => {
        if (!name || (decision !== 'skip' && decision !== 'execute')) throw new Error('Unsupported rule');
        return { originalIndex, name, decision, matchMode: match === true ? 'remaining' : 'conditions', condition: readGroup(match) };
      }),
      trigger,
      interval: interval ? readQuantity(interval, intervalUnits) : values.interval,
      firstTime: firstAt?.time ?? values.firstTime,
      firstTimezone: firstAt?.timezone ?? values.firstTimezone,
      highWatermark: highPercent !== undefined ? String(highPercent) : values.highWatermark,
      lowWatermark: lowPercent !== undefined ? String(lowPercent) : values.lowWatermark,
      windowEnabled: !!window, timezone: window?.timezone ?? values.timezone,
      start: window?.weekly[0]?.start ?? values.start, end: window?.weekly[0]?.end ?? values.end,
      maxOperations: String(budget.maxOperations), maxSubmitAttempts: String(budget.maxSubmitAttempts),
      maxLogicalBytes: readQuantity(budget.maxObjectLogicalBytes, sizeUnits),
      maxDuration: readQuantity(budget.maxDuration, durationUnits),
      maxFileBytes: readQuantity(params.maxFileBytes, sizeUnits),
      minResidence: params.minResidence === undefined ? values.minResidence : readQuantity(params.minResidence, durationUnits),
      maxRate: params.maxMibPerSecond === undefined ? undefined : String(params.maxMibPerSecond),
      minTargetFree: params.minTargetFreePercent === undefined ? undefined : String(params.minTargetFreePercent),
      retries: params.retries === undefined ? undefined : String(params.retries),
      maxConcurrency: params.maxConcurrency === undefined ? undefined : String(params.maxConcurrency),
      candidateOrder: spec.execution.candidateOrder,
      pauseErrorRate: spec.execution.failurePause && String(spec.execution.failurePause.percent),
      pauseMinFailures: spec.execution.failurePause && String(spec.execution.failurePause.minFailures),
    };
    // The API treats omitted excludedSubtrees as an empty list.
    const normalizedInput = scope && !Object.hasOwn(scope, 'excludedSubtrees')
      ? { ...document, spec: { ...spec, target: {
        ...spec.target, directoryScope: { ...scope, excludedSubtrees: [] },
      } } }
      : document;
    // Only configurations that can be submitted without losing fields are editable.
    return equalJson(normalizedInput, policyDocument(decoded, settings)) ? { values: decoded, settings } : null;
  } catch {
    return null;
  }
}

export function policyPoolPair(definition: PolicyDefinition) {
  const { defaults, entries } = definition.spec.rules;
  const base = defaults?.action;
  const rule = entries.find(({ decision, action }) => decision !== 'skip' && (action?.type ?? base?.type) === poolMigration);
  const dormant = definition.spec.enabled === false && definition.spec.target.directoryScope &&
    base?.type === poolMigration && entries.every(({ decision }) => decision === 'skip');
  if (!rule && !dormant) return null;
  const { sourcePool, targetPool, minResidence } = {
    ...(base?.type === poolMigration ? base.params : undefined),
    ...rule?.action?.params,
  };
  return sourcePool && targetPool ? { sourcePool, targetPool, minResidence } : null;
}

type FilesystemForValidation = {
  id: string;
  tieringAvailable: boolean;
  pools: { name: string; eligible: boolean }[] | null;
};

export interface FieldIssue { name: FieldPath; message: string }

function policyUsesReadHeat(values: WizardValues) {
  const groups = [
    values.include, values.exclude,
    ...values.rules.filter(({ matchMode }) => matchMode === 'conditions').map(({ condition }) => condition),
  ];
  return groups.some(({ clauses }) => clauses.some(({ field }) => field && conditionFieldKind(field) === 'heat'));
}

export function readHeatActivationIssue(
  values: WizardValues, settings: PolicySettings, filesystem?: { readHeatConfigured?: boolean },
) {
  if (settings.enabled && settings.mode === 'enforced' && !filesystem?.readHeatConfigured && policyUsesReadHeat(values)) {
    return '当前文件系统未配置读取热度采样，无法启用实际迁移';
  }
}

function integer(value: string, zero = false) {
  if (typeof value !== 'string' || value.length > 20 || !/^(0|[1-9]\d*)$/.test(value)) return undefined;
  const result = BigInt(value);
  return result > 0 || zero ? result : undefined;
}

function quantity(value: Quantity | undefined, units: Record<string, bigint>, zero = false) {
  if (!value) return undefined;
  const amount = integer(value.amount, zero);
  const factor = units[value.unit];
  return amount === undefined || typeof factor !== 'bigint' ? undefined : amount * factor;
}

function pathComponents(path: string | undefined) {
  if (!path?.startsWith('/') || path.includes('\0')) return undefined;
  const bytes = new TextEncoder();
  if (bytes.encode(path).length > 4095) return undefined;
  const parts = path.split('/').filter(Boolean);
  return parts.some((part) => part === '.' || part === '..' || bytes.encode(part).length > 255)
    ? undefined : parts;
}

function validTimezone(zone: string) {
  try {
    if (!zone.trim()) return false;
    new Intl.DateTimeFormat('en', { timeZone: zone.trim() });
    return true;
  } catch { return false; }
}

export function validateStep(
  step: WizardStep, v: WizardValues, filesystems: FilesystemForValidation[], settings: PolicySettings,
  initial?: WizardValues,
) {
  const issues: FieldIssue[] = [];
  const report = (name: FieldPath, message: string) => issues.push({ name, message });
  const checkQuantity = (field: FieldPath, input: Quantity | undefined, factors: Record<string, bigint>, limit: bigint, zero = false) => {
    const size = quantity(input, factors, zero);
    if (size === undefined || size > limit) report([...field, 'amount'], '请输入支持范围内的整数和单位');
  };
  const sameClause = (left: Clause, right: Clause) =>
    left.field === right.field && left.op === right.op && left.amount === right.amount && left.unit === right.unit;
  const checkGroup = (field: FieldPath, group: ConditionGroup, original?: ConditionGroup) => {
    group.clauses.forEach((clause, i) => {
      const path = [...field, 'clauses', i];
      const kind = clause.field && conditionFieldKind(clause.field);
      if (!kind) {
        report([...path, 'field'], '请选择条件字段');
      } else if (kind === 'namespace') {
        if (!v.scoped) report([...path, 'field'], '路径和文件名条件需要限定目录范围');
        if (!clause.amount || clause.amount.includes('\0') || new TextEncoder().encode(clause.amount).length > 4095) {
          report([...path, 'amount'], '请输入有效路径或通配模式');
        } else if (clause.field === 'object.path' && clause.op !== 'glob' && !clause.amount.startsWith('/')) {
          report([...path, 'amount'], '文件系统内路径须以 / 开头');
        }
      } else if (kind === 'identity') {
        const value = integer(clause.amount, true);
        if (value === undefined || value > 0xffffffffn) report([...path, 'amount'], '请输入 0–4294967295 的整数');
      } else if (kind === 'heat') {
        const score = integer(clause.amount, true);
        if (score === undefined || score > BigInt(Number.MAX_SAFE_INTEGER)) {
          report([...path, 'amount'], '请输入可精确表示的非负整数热度分值');
        }
      } else if (kind === 'size') {
        checkQuantity(path, clause, sizeFactors, maxI64, true);
      } else {
        const saved = clause.originalIndex === undefined ? undefined : original?.clauses[clause.originalIndex];
        const unchangedEquality = (clause.op === 'eq' || clause.op === 'ne') && saved && sameClause(saved, clause);
        if (!Object.hasOwn(ageComparisons, clause.op) && !unchangedEquality) {
          report([...path, 'op'], '时间条件不支持等于或不等于');
        }
        checkQuantity(path, clause, durationFactors, BigInt(90_000_000) * durationFactors.d);
      }
    });
  };
  switch (step) {
    case 'basics': {
      if (!v.name) report(['name'], '请输入策略名称');
      else if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(v.name)) {
        report(['name'], '名称须为 1–253 个小写字母、数字、点或连字符，首尾须为字母或数字');
      }
      const fs = filesystems.find(({ id, tieringAvailable }) => tieringAvailable && id === v.filesystem);
      if (!fs) report(['filesystem'], '请选择可用的 Lustre 文件系统');
      const pools = fs?.pools?.filter(({ eligible }) => eligible) ?? [];
      if (!pools.some(({ name }) => name === v.sourcePool)) report(['sourcePool'], '请选择有效源池');
      if (v.sourcePool === v.targetPool || !pools.some(({ name }) => name === v.targetPool)) {
        report(['targetPool'], '请选择与源池不同的有效目标池');
      }
      break;
    }
    case 'filter': {
      if (v.scoped) {
        const root = pathComponents(v.root);
        if (!root) report(['root'], '请输入有效的文件系统根下绝对路径');
        v.excludedSubtrees.forEach((path, index) => {
          const parts = pathComponents(path);
          if (!root || !parts || parts.length <= root.length || root.some((part, i) => parts[i] !== part)) {
            report(['excludedSubtrees', index], '排除目录须为起始目录的子目录');
          }
        });
      }
      checkGroup(['include'], v.include, initial?.include);
      checkGroup(['exclude'], v.exclude, initial?.exclude);
      break;
    }
    case 'rules': {
      const names = new Set<string>();
      v.rules.forEach(({ name, matchMode, condition, originalIndex }, i) => {
        const label = name?.trim();
        if (!label || names.has(label)) report(['rules', i, 'name'], '规则名称须非空且唯一');
        names.add(label);
        if (!matchMode) {
          report(['rules', i, 'matchMode'], '请选择规则匹配方式');
        } else if (matchMode === 'conditions') {
          if (!condition.clauses.length) report(['rules', i, 'matchMode'], '请添加至少一条规则条件');
          const original = originalIndex === undefined ? undefined : initial?.rules[originalIndex];
          checkGroup(['rules', i, 'condition'], condition, original?.condition);
        }
      });
      if (!v.rules.length || ((settings.enabled || !v.scoped) && !v.rules.some(({ decision }) => decision === 'execute'))) {
        report(['rules'], '当前配置至少需要一条池迁移规则');
      }
      break;
    }
    case 'trigger':
      if (v.trigger !== 'manual') {
        checkQuantity(['interval'], v.interval,
          { m: durationFactors.m, h: durationFactors.h, d: durationFactors.d },
          BigInt(Date.UTC(10000, 0, 1) - Date.now() - 1));
        if (v.trigger === 'pool_usage') {
          const high = integer(v.highWatermark ?? '');
          const low = integer(v.lowWatermark ?? '', true);
          if (high === undefined || high > 100n) report(['highWatermark'], '请输入 1–100 的整数');
          if (low === undefined || high === undefined || low >= high) report(['lowWatermark'], '低水位须小于高水位');
        } else if (v.firstTime) {
          if (!clockTime.test(v.firstTime)) report(['firstTime'], '请输入有效的首次启动时刻');
          if (!validTimezone(v.firstTimezone ?? '')) report(['firstTimezone'], '请输入有效的 IANA 时区');
        }
      }
      if (v.windowEnabled) {
        if (!validTimezone(v.timezone)) report(['timezone'], '请输入有效的 IANA 时区');
        if (!clockTime.test(v.start)) report(['start'], '请输入开始时刻');
        if (!clockTime.test(v.end) || v.end === v.start) report(['end'], '结束时刻须有效且不同于开始时刻');
      }
      break;
    case 'execution':
      for (const key of ['maxOperations', 'maxSubmitAttempts'] as const) {
        const value = integer(v[key]);
        if (value === undefined || value > BigInt(Number.MAX_SAFE_INTEGER)) report([key], '请输入支持范围内的正整数');
      }
      checkQuantity(['maxLogicalBytes'], v.maxLogicalBytes, sizeFactors, maxU64);
      checkQuantity(['maxDuration'], v.maxDuration, durationFactors, maxU64);
      checkQuantity(['maxFileBytes'], v.maxFileBytes, sizeFactors, maxI64);
      if (v.minResidence.amount) {
        checkQuantity(['minResidence'], v.minResidence, durationFactors, maxI64 / 1000n);
      } else if (settings.mode === 'enforced' && policyUsesReadHeat(v)) {
        report(['minResidence', 'amount'], '热度驱动的实际迁移需要设置源池最短驻留时间');
      }
      if (v.maxRate && (integer(v.maxRate) ?? 0n) === 0n) report(['maxRate'], '请输入正整数');
      if (v.maxRate && (integer(v.maxRate) ?? 0n) > 0xffffffffn) report(['maxRate'], '带宽超出支持范围');
      if (v.minTargetFree && (integer(v.minTargetFree, true) ?? 101n) > 100n) {
        report(['minTargetFree'], '请输入 0–100 的整数');
      }
      if (v.retries && (integer(v.retries, true) ?? 256n) > 255n) report(['retries'], '请输入 0–255 的整数');
      if (v.maxConcurrency && (integer(v.maxConcurrency) ?? 65n) > 64n) report(['maxConcurrency'], '请输入 1–64 的整数');
      if (v.pauseErrorRate || v.pauseMinFailures) {
        if ((integer(v.pauseErrorRate ?? '') ?? 101n) > 100n) report(['pauseErrorRate'], '请输入 1–100 的整数');
        if ((integer(v.pauseMinFailures ?? '') ?? (maxU64 + 1n)) > BigInt(Number.MAX_SAFE_INTEGER)) {
          report(['pauseMinFailures'], '请输入支持范围内的正整数');
        }
      }
      break;
  }
  return issues;
}
