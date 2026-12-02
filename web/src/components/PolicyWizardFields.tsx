import { DeleteOutlined } from '@ant-design/icons';
import { Link } from '@umijs/max';
import { Alert, Button, Card, Checkbox, Col, Flex, Form, Input, Radio, Row, Select, Tag, Typography } from 'antd';
import {
  ageComparisons, allConditionFields, candidateOrders, commonConditionFields, comparisons, conditionFieldLabel,
  durationUnits, intervalUnits, isIdentityField, isNamespaceField, isReadHeatField, namespaceComparisons, newRule, ruleMatchModes, sizeUnits,
  type Clause, type ConditionContext, type Field, type FieldPath, type PolicySettings, type WizardStep,
} from '@/domain/tieringPolicy';
import { distinctNames, type PolicyFilesystem } from '@/services/resourceManagement';
import { Reason } from '@/services/resourceHealth';
import { executionMode } from './ExecutionStatus';
import { formatBytes } from './ResourceStatus';

const options = (labels: Record<string, string>) =>
  Object.entries(labels).map(([value, label]) => ({ value, label }));
const selectValue = (value?: string) => ({ value: value || undefined });

function QuantityFields({ path, label, units }: { path: FieldPath; label: string; units: Record<string, string> }) {
  return (
    <Row gutter={8} align="top" wrap={false}>
      <Col flex="auto">
        <Form.Item name={[...path, 'amount']} label={label}>
          <Input inputMode="numeric" />
        </Form.Item>
      </Col>
      <Col flex="106px">
        <Form.Item name={[...path, 'unit']} label="单位">
          <Select options={options(units)} virtual={false} />
        </Form.Item>
      </Col>
    </Row>
  );
}

function ConditionFields({ path, context, title, empty, parent = [], readHeatConfigured = false }: {
  path: FieldPath; context: ConditionContext; title: string; empty: string; parent?: FieldPath;
  readHeatConfigured?: boolean;
}) {
  const form = Form.useFormInstance();
  const scoped = Form.useWatch('scoped', { form, preserve: true });
  const common = commonConditionFields[context];
  const fieldOption = (field: Field) => {
    const reason = !scoped && isNamespaceField(field) ? '需限定目录范围'
      : !readHeatConfigured && isReadHeatField(field) ? '未配置读取热度采样' : undefined;
    const label = conditionFieldLabel(field, context);
    return {
      value: field, label: reason ? `${label}（${reason}）` : label,
      disabled: !!reason, 'aria-disabled': reason ? true : undefined,
    };
  };
  const otherFields = allConditionFields.filter((field) => !common.includes(field) && !isReadHeatField(field));
  const fieldOptions = [
    { label: '常用字段', options: common.map(fieldOption) },
    { label: '更多属性', options: otherFields.map(fieldOption) },
  ];
  return (
    <Card size="small" title={title}>
      <Form.Item name={[...path, 'join']} label={`${title}组合`}>
        <Select style={{ maxWidth: 220 }} options={options({ all: 'AND · 全部满足', any: 'OR · 任一满足' })} virtual={false} />
      </Form.Item>
      <Form.List name={[...path, 'clauses']}>
        {(fields, { add, remove }) => (
          <>
            {fields.length === 0 && <Typography.Paragraph type="secondary">{empty}</Typography.Paragraph>}
            {fields.map(({ name, key }) => (
              <Form.Item key={key} noStyle shouldUpdate>
                {() => {
                  const clause = [...parent, ...path, 'clauses', name];
                  const field: Field | undefined = form.getFieldValue([...clause, 'field']);
                  const isSize = field === 'object.size';
                  const identity = isIdentityField(field);
                  const namespace = isNamespaceField(field);
                    const heat = isReadHeatField(field);
                    const ordinal = isSize || identity || heat;
                    let hint;
                    if (namespace) {
                      hint = '等于或通配匹配任一硬链接即成立。不等于要求所有硬链接均无该值。';
                    } else if (heat) {
                      hint = context === 'rules' && !readHeatConfigured
                        ? '当前文件系统未配置读取热度采样。实际迁移需要先配置采样。'
                        : '采用已配置业务客户端中的最大衰减分值。样本缺失或过期时，依赖热度的迁移暂缓。';
                    } else if (context === 'rules' && field === 'object.last_access') {
                      hint = '访问时间取决于 Lustre 客户端的 atime 更新策略和时间传播。';
                    }
                  return (
                    <Row gutter={[8, 0]} align="middle">
                      <Col xs={24} sm={8} md={7}>
                        <Form.Item name={[name, 'field']} label={context === 'rules' ? '规则依据' : '文件属性'}>
                          <Select options={fieldOptions} placeholder="选择字段" virtual={false}
                            labelRender={({ label }) => field ? conditionFieldLabel(field, context) : label}
                            onChange={(value: Field) => {
                              const size = value === 'object.size';
                              const numeric = isIdentityField(value);
                              const text = isNamespaceField(value);
                              const score = isReadHeatField(value);
                              form.setFieldValue([...clause, 'op'], text ? 'glob' : numeric ? 'eq' : size || score ? 'gte' : 'older_than');
                              form.setFieldValue([...clause, 'unit'], text || numeric || score ? '' : size ? 'MiB' : 'd');
                              form.setFieldValue([...clause, 'amount'], '');
                              form.setFieldValue([...clause, 'sizeWasNumeric'], false);
                            }} />
                        </Form.Item>
                      </Col>
                      {field && (
                        <>
                          <Col xs={12} sm={5} md={5}>
                            <Form.Item name={[name, 'op']} label="比较">
                              <Select options={options(namespace ? namespaceComparisons : ordinal ? comparisons : ageComparisons)} virtual={false} />
                            </Form.Item>
                          </Col>
                          <Col xs={12} sm={9} md={10}>
                            {namespace ? (
                              <Form.Item name={[name, 'amount']} label={conditionFieldLabel(field, context)}>
                                <Input className="console-mono" placeholder={field === 'object.path' ? '/team/tmp/*' : '*.lock'} />
                              </Form.Item>
                            ) : identity || heat ? (
                              <Form.Item name={[name, 'amount']} label={heat ? '热度阈值' : '数值'}><Input inputMode="numeric" /></Form.Item>
                            )
                              : <QuantityFields path={[name]} label="数值" units={isSize ? sizeUnits : durationUnits} />}
                          </Col>
                        </>
                      )}
                      <Col xs={24} sm={2} md={2}>
                        <Button type="text" danger icon={<DeleteOutlined />} aria-label={`删除条件 ${name + 1}`}
                          onClick={() => remove(name)} />
                      </Col>
                      {hint && (
                        <Col span={24}>
                          <Typography.Paragraph type="secondary">{hint}</Typography.Paragraph>
                        </Col>
                      )}
                    </Row>
                  );
                }}
              </Form.Item>
            ))}
            <Button onClick={() => add({ op: '', amount: '', unit: '' } satisfies Clause)}>添加条件</Button>
          </>
        )}
      </Form.List>
    </Card>
  );
}

function BasicFields({ filesystems, filesystemNames, targetLocked }: {
  filesystems: PolicyFilesystem[]; filesystemNames: Record<string, string>; targetLocked: boolean;
}) {
  const form = Form.useFormInstance();
  const filesystemId = Form.useWatch('filesystem', { form, preserve: true });
  const source = Form.useWatch('sourcePool', { form, preserve: true });
  const clusterId = Form.useWatch('clusterId', { form, preserve: true });
  const eligible = filesystems.filter((fs) => fs.tieringAvailable && fs.registration?.cluster);
  const clusters = new Map(eligible.flatMap(({ registration }) => registration?.cluster
    ? [[registration.cluster.id, registration.cluster] as const] : []));
  const clusterNames = distinctNames([...clusters.values()]);
  const members = eligible.filter((fs) => fs.registration?.cluster?.id === clusterId);
  const memberNames = distinctNames(members.map(({ id, registration }) => ({ id, name: registration?.name || id })));
  const filesystem = filesystems.find(({ id }) => id === filesystemId);
  const pools = filesystem?.tieringAvailable ? filesystem.pools?.filter(({ eligible }) => eligible) ?? [] : [];
  const labels = pools.map(({ name, capacity }) => {
    const sample = capacity?.sample;
    return {
      value: name,
      label: name,
      sample: sample ? `可用 ${formatBytes(sample.availableBytes)}` : '容量未取得',
    };
  });
  const poolOption = ({ data }: { data: (typeof labels)[number] }) => (
    <Flex vertical>
      <span>{data.label}</span>
      <Typography.Text type="secondary">{data.sample}</Typography.Text>
    </Flex>
  );
  return (
    <>
      <Form.Item name="name" label="策略名称" required><Input maxLength={253} /></Form.Item>
      <Form.Item name="description" label="描述"><Input.TextArea autoSize={{ minRows: 2, maxRows: 5 }} /></Form.Item>
      <Form.Item label="策略模板">
        <Radio.Group value="pool" aria-label="策略模板" style={{ width: '100%' }}>
          <Row gutter={[12, 12]}>
            <Col xs={24} sm={12}>
              <Card size="small" style={{ height: '100%', borderColor: '#2563eb' }}>
                <Radio value="pool">集群内分层</Radio>
                <div><Typography.Text type="secondary">在同一 Lustre 文件系统的两个 OST 池之间迁移。</Typography.Text></div>
              </Card>
            </Col>
            <Col xs={24} sm={12}>
              <Card size="small" style={{ height: '100%' }}>
                <Radio value="hsm" disabled>跨存储分层（HSM）<Tag style={{ marginInlineStart: 8 }}>暂未开放</Tag></Radio>
                <div><Typography.Text type="secondary">将 Lustre 数据归档至已注册的外部存储。</Typography.Text></div>
              </Card>
            </Col>
          </Row>
        </Radio.Group>
      </Form.Item>
      {(!eligible.length || (filesystemId && !filesystem?.tieringAvailable)) && (
        <Alert type="warning" showIcon message={eligible.length ? '当前选择的文件系统不可用' : '暂无可用于分层的文件系统'}
          description={<>{filesystem ? <Reason reason={filesystem.reason} /> :
            filesystems.map(({ id, reason }) => <div key={id}>{filesystemNames[id] || id}<Reason reason={reason} /></div>)}
            <Link to="/resources">查看 Lustre 资源</Link></>} />
      )}
      <Row gutter={16} style={{ marginTop: 12 }}>
        <Col xs={24} sm={12}>
          <Form.Item name="clusterId" label="Lustre 集群" required getValueProps={selectValue}>
            <Select allowClear placeholder="选择集群" disabled={targetLocked || !clusters.size} virtual={false}
              options={[...clusters.keys()].map((id) => ({ value: id, label: clusterNames[id], 'data-testid': `cluster-option-${id}` }))} />
          </Form.Item>
        </Col>
        <Col xs={24} sm={12}>
          <Form.Item name="filesystem" label="Lustre 文件系统" required getValueProps={selectValue}>
            <Select allowClear placeholder="选择文件系统" disabled={targetLocked || !clusterId}
              labelRender={({ value, label }) => memberNames[String(value)] ?? filesystemNames[String(value)] ?? label}
              options={members.map(({ id }) => ({
                value: id, label: memberNames[id], 'data-testid': `filesystem-option-${id}`,
              }))} virtual={false} />
          </Form.Item>
        </Col>
        <Col xs={24} sm={12}>
          <Form.Item name="sourcePool" label="源池" required getValueProps={selectValue}>
            <Select placeholder="选择源池" disabled={targetLocked || !pools.length} options={labels} optionRender={poolOption} virtual={false} />
          </Form.Item>
        </Col>
        <Col xs={24} sm={12}>
          <Form.Item name="targetPool" label="目标池" required getValueProps={selectValue}>
            <Select placeholder="选择目标池" disabled={targetLocked || !source || !pools.length}
              options={labels.filter(({ value }) => value !== source)} optionRender={poolOption} virtual={false} />
          </Form.Item>
        </Col>
      </Row>
    </>
  );
}

function ScopeFields({ allowToggle }: { allowToggle: boolean }) {
  const form = Form.useFormInstance();
  const scoped = Form.useWatch('scoped', { form, preserve: true });
  return (
    <Flex vertical gap={12}>
      <Typography.Text type="secondary">从源池的普通文件中筛选参与规则评估的文件。</Typography.Text>
      {allowToggle && (
        <Form.Item name="scoped" valuePropName="checked">
          <Checkbox>限定目录范围</Checkbox>
        </Form.Item>
      )}
      {scoped && (
        <Card size="small" title="目录范围">
          <Typography.Paragraph type="secondary">只处理普通文件，同一 FID 的所有硬链接都须满足范围。</Typography.Paragraph>
          <Form.Item name="root" label="起始目录" required><Input className="console-mono" placeholder="/team" /></Form.Item>
          <Form.Item name="recursive" valuePropName="checked" getValueProps={(value) => ({ checked: value !== false })}>
            <Checkbox>包含子目录</Checkbox>
          </Form.Item>
          <Form.List name="excludedSubtrees">
            {(fields, { add, remove }) => (
              <>
                {fields.map(({ key, name }) => (
                  <Flex key={key} gap={8} align="center">
                    <Form.Item name={name} label={`排除子目录 ${name + 1}`} style={{ flex: 1 }}>
                      <Input className="console-mono" placeholder="/team/archive" />
                    </Form.Item>
                    <Button type="text" danger icon={<DeleteOutlined />} aria-label={`删除排除目录 ${name + 1}`}
                      onClick={() => remove(name)} />
                  </Flex>
                ))}
                <Button onClick={() => add('')}>添加排除目录</Button>
              </>
            )}
          </Form.List>
        </Card>
      )}
      <ConditionFields path={['include']} context="filter" title="纳入条件" empty="空组包含范围内的所有普通文件。" />
      <ConditionFields path={['exclude']} context="filter" title="排除条件" empty="空组无额外排除条件。排除条件优先。" />
    </Flex>
  );
}

function RuleFields({ filesystems }: { filesystems: PolicyFilesystem[] }) {
  const form = Form.useFormInstance();
  const filesystem = Form.useWatch('filesystem', { form, preserve: true });
  const readHeatConfigured = filesystems.some(({ id, readHeatConfigured }) => id === filesystem && readHeatConfigured);
  return (
    <>
      <Typography.Paragraph type="secondary">对通过文件筛选的候选，从上往下取首条匹配。命中「保留」或无匹配时跳过。</Typography.Paragraph>
      <Form.List name="rules">
        {(fields, { add, move, remove }, { errors }) => (
          <Flex vertical gap={12}>
            {fields.map(({ name, key }) => (
              <Card key={key} size="small" title={`规则 ${name + 1}`}
                extra={<Flex gap={4} wrap>
                  <Button size="small" aria-label={`上移规则 ${name + 1}`} disabled={name === 0} onClick={() => move(name, name - 1)}>上移</Button>
                  <Button size="small" aria-label={`下移规则 ${name + 1}`} disabled={name + 1 === fields.length} onClick={() => move(name, name + 1)}>下移</Button>
                  <Button size="small" type="text" danger disabled={fields.length === 1}
                    aria-label={`删除规则 ${name + 1}`} onClick={() => remove(name)}>删除</Button>
                </Flex>}>
                <Row gutter={16}>
                  <Col xs={24} md={14}>
                    <Form.Item name={[name, 'name']} label={`规则名称 ${name + 1}`} required><Input /></Form.Item>
                  </Col>
                  <Col xs={24} md={10}>
                    <Form.Item name={[name, 'decision']} label={`动作 ${name + 1}`}>
                      <Select options={options({ execute: '池迁移', skip: '保留' })} virtual={false} />
                    </Form.Item>
                  </Col>
                </Row>
                <Form.Item name={[name, 'matchMode']} label={`匹配方式 ${name + 1}`} required>
                  <Select options={options(ruleMatchModes)} placeholder="选择匹配方式" virtual={false} />
                </Form.Item>
                <Form.Item noStyle shouldUpdate>
                  {() => {
                    const matchMode = form.getFieldValue(['rules', name, 'matchMode']);
                    if (matchMode === 'conditions') {
                      return <ConditionFields path={[name, 'condition']} parent={['rules']} context="rules"
                        title="规则条件" empty="添加至少一条条件。" readHeatConfigured={readHeatConfigured} />;
                    }
                    return matchMode === 'remaining' && name === 0 && (
                      <Typography.Paragraph type="secondary">
                        这是第一条规则，将匹配所有通过文件筛选的候选文件。
                      </Typography.Paragraph>
                    );
                  }}
                </Form.Item>
              </Card>
            ))}
            <Form.ErrorList errors={errors} />
            <div><Button onClick={() => add(newRule(fields.length + 1))}>添加规则</Button></div>
          </Flex>
        )}
      </Form.List>
    </>
  );
}

function TriggerFields() {
  const form = Form.useFormInstance();
  const trigger = Form.useWatch('trigger', { form, preserve: true });
  const firstTime = Form.useWatch('firstTime', { form, preserve: true });
  const windowEnabled = Form.useWatch('windowEnabled', { form, preserve: true });
  return (
    <>
      <Form.Item name="trigger" label="启动方式">
        <Select options={options({ periodic: '定期执行', pool_usage: '按源池使用率触发', manual: '仅手动触发' })} virtual={false} />
      </Form.Item>
      {trigger !== 'manual' && (
        <>
          <QuantityFields path={['interval']} label={trigger === 'pool_usage' ? '检测间隔' : '周期'} units={intervalUnits} />
          {trigger === 'pool_usage' ? <Row gutter={16}>
            <Col xs={24} sm={12}>
            <Form.Item name="highWatermark" label="启动时的源池使用率（%）" extra="达到此比例时启动一轮。"><Input inputMode="numeric" /></Form.Item>
            </Col>
            <Col xs={24} sm={12}>
            <Form.Item name="lowWatermark" label="停止时的源池使用率（%）" extra="降到此比例时停止安排新迁移。"><Input inputMode="numeric" /></Form.Item>
            </Col>
          </Row> : <Row gutter={16}>
            <Col xs={24} sm={12}>
              <Form.Item name="firstTime" label="首次运行时间">
                <Input type="time" />
              </Form.Item>
            </Col>
            {firstTime && <Col xs={24} sm={12}>
              <Form.Item name="firstTimezone" label="首次启动时区" required><Input /></Form.Item>
            </Col>}
          </Row>}
        </>
      )}
      <Form.Item name="windowEnabled" valuePropName="checked">
        <Checkbox>限制每天允许迁移的时间</Checkbox>
      </Form.Item>
      {windowEnabled && (
        <>
          <Typography.Paragraph type="secondary">系统在开始迁移和交换文件布局前检查时段。开始时间晚于结束时间时，时段跨午夜。</Typography.Paragraph>
          <Row gutter={16}>
            <Col xs={24} md={12}>
              <Form.Item name="timezone" label="IANA 时区" required><Input placeholder="Asia/Shanghai" /></Form.Item>
            </Col>
            <Col xs={12} md={6}>
              <Form.Item name="start" label="开始时刻" required><Input type="time" /></Form.Item>
            </Col>
            <Col xs={12} md={6}>
              <Form.Item name="end" label="结束时刻" required><Input type="time" /></Form.Item>
            </Col>
          </Row>
        </>
      )}
    </>
  );
}

function ExecutionFields({ settings, setMode }: {
  settings: PolicySettings; setMode: (mode: PolicySettings['mode']) => void;
}) {
  return (
    <>
      <Row gutter={16}>
        <Col xs={24} sm={12}><Form.Item name="maxOperations" label="每轮最多安排迁移的文件数"><Input inputMode="numeric" /></Form.Item></Col>
        <Col xs={24} sm={12}><Form.Item name="maxSubmitAttempts" label="每轮最多迁移尝试次数" extra="包括首次尝试和重试。"><Input inputMode="numeric" /></Form.Item></Col>
        <Col xs={24} sm={12}><QuantityFields path={['maxLogicalBytes']} label="每轮安排迁移的文件总大小上限" units={sizeUnits} /></Col>
        <Col xs={24} sm={12}>
          <QuantityFields path={['maxDuration']} label="评估完成后最多执行多久" units={durationUnits} />
          <Typography.Text type="secondary">暂停时间不计入。超时后，正在处理的文件仍可能需要确认结果。</Typography.Text>
        </Col>
        <Col xs={24} sm={12}><QuantityFields path={['maxFileBytes']} label="每个文件的大小上限" units={sizeUnits} /></Col>
        <Col xs={24} sm={12}>
          <QuantityFields path={['minResidence']} label="源池最短驻留时间" units={durationUnits} />
          <Typography.Text type="secondary">从首次确认文件位于源池时起算。热度驱动的实际迁移必填。</Typography.Text>
        </Col>
        <Col xs={24} sm={12}><Form.Item name="maxRate" label="带宽上限（MiB/s）"><Input inputMode="numeric" placeholder="不限" /></Form.Item></Col>
        <Col xs={24} sm={12}><Form.Item name="maxConcurrency" label="同一文件系统最多同时迁移的文件数"><Input inputMode="numeric" placeholder="1" /></Form.Item></Col>
        <Col xs={24} sm={12}><Form.Item name="minTargetFree" label="目标池至少保留的空闲空间（%）"><Input inputMode="numeric" placeholder="不限" /></Form.Item></Col>
        <Col xs={24} sm={12}><Form.Item name="candidateOrder" label="优先处理哪些文件">
          <Select allowClear placeholder="按 FID" options={options(candidateOrders)} virtual={false} />
        </Form.Item></Col>
        <Col xs={24} sm={12}><Form.Item name="retries" label="每个文件最多重试次数"><Input inputMode="numeric" placeholder="0" /></Form.Item></Col>
        <Col xs={24} sm={12}><Form.Item name="pauseErrorRate" label="触发暂停的失败比例（%）"><Input inputMode="numeric" placeholder="留空时禁用" /></Form.Item></Col>
        <Col xs={24} sm={12}><Form.Item name="pauseMinFailures" label="触发暂停的最少失败文件数"><Input inputMode="numeric" /></Form.Item></Col>
      </Row>
      <Card size="small" title="执行模式">
        <Form.Item label="执行模式" htmlFor="execution-mode" extra="只评估模式只计算符合规则的文件。实际迁移模式会处理通过迁移前检查的文件。">
          <Select id="execution-mode" value={settings.mode} onChange={setMode}
            options={options({ preview: executionMode('preview', true), enforced: executionMode('enforced', true) })} virtual={false} />
        </Form.Item>
      </Card>
    </>
  );
}

export default function PolicyWizardFields({
  step, filesystems, filesystemNames, targetLocked, settings, allowScopeToggle, setMode,
}: {
  step: WizardStep; filesystems: PolicyFilesystem[]; filesystemNames: Record<string, string>; targetLocked: boolean;
  settings: PolicySettings; allowScopeToggle: boolean;
  setMode: (mode: PolicySettings['mode']) => void;
}) {
  switch (step) {
    case 'basics': return <BasicFields filesystems={filesystems} filesystemNames={filesystemNames} targetLocked={targetLocked} />;
    case 'filter': return <ScopeFields allowToggle={allowScopeToggle} />;
    case 'rules': return <RuleFields filesystems={filesystems} />;
    case 'trigger': return <TriggerFields />;
    case 'execution': return <ExecutionFields settings={settings} setMode={setMode} />;
    default: return null;
  }
}
