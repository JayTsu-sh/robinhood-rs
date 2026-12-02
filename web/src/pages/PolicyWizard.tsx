import { history, Link } from '@umijs/max';
import { Alert, Button, Card, Col, Flex, Form, Input, Modal, Row, Spin, Steps, Tag, Typography } from 'antd';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import RightDrawerPanel from '@/components/RightDrawerPanel';
import { PolicyConfiguration } from '@/components/PolicyConfiguration';
import PolicyPreviewResult from '@/components/PolicyPreviewResult';
import { MigrationRiskAlert } from '@/components/PolicyMigrationAlerts';
import PolicyWizardFields from '@/components/PolicyWizardFields';
import { migrationRisks } from '@/domain/migrationAlerts';
import {
  newWizardValues, policyDocument, quantityText, readEditablePolicy, readHeatActivationIssue, steps, validateStep,
  type FieldIssue, type PolicySettings, type WizardValues,
} from '@/domain/tieringPolicy';
import { previewPolicyDocument, type PolicyPreview } from '@/services/policyPreview';
import {
  getPolicy, policyDetailsPath, savePolicy, writeError, writerTransportAllowed,
  type SavedRevision,
} from '@/services/policies';
import { withLiveMountStatus, type PolicyFilesystem, type ResourceRegistration } from '@/services/resourceManagement';
import { useResourceEvents } from '@/services/useResourceEvents';
import { listFilesystems, type TieringPolicy } from '@/services/tiering';
import { requestError, useInventory } from '@/services/useInventory';
import './policy-wizard.css';

type PreviewState = { loading: true } | { data: PolicyPreview } | { error: string };
type SaveFailure = { message: string; conflict?: string; refreshMembership?: boolean };

/** 语义化卡片标题：保留 h2/h3 层级，字号与字重继承 Card 标题，视觉不变。 */
function CardHeading({ level, children }: { level: 2 | 3; children: ReactNode }) {
  const Heading: 'h2' | 'h3' = level === 2 ? 'h2' : 'h3';
  return <Heading className="rbh-card-heading">{children}</Heading>;
}

/** 从当前 hash 里取查询参数，剔除表单自己的 ?draft= 与详情抽屉的 ?tab=。 */
function listQueryFromHash() {
  const hash = window.location.hash;
  const next = new URLSearchParams(hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : '');
  next.delete('draft');
  next.delete('tab');
  return next.size ? `?${next}` : '';
}

function Editor({ initial, settings: initialSettings, base: initialBase, filesystems, policies, filesystemNames, membershipError, reload, reloadResources, onClose }: {
  initial: WizardValues; settings: PolicySettings; base?: SavedRevision; filesystems: PolicyFilesystem[];
  filesystemNames?: Record<string, string>;
  policies: readonly TieringPolicy[];
  membershipError?: string;
  reload: (signal: AbortSignal) => Promise<void>;
  reloadResources: () => Promise<unknown>;
  onClose: () => void;
}) {
  const [form] = Form.useForm();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [initialValues] = useState(initial);
  const [values, setValues] = useState(initialValues);
  const [base, setBase] = useState(initialBase);
  const [settings, setSettings] = useState(initialSettings);
  const [confirmed, setConfirmed] = useState(0);
  const [step, setStep] = useState(0);
  // 跨步骤“预览”前的编辑步与来源标记，用于第 6 步显示“返回步骤”回到原步（新建/编辑通用）。
  const [previewFrom, setPreviewFrom] = useState(0);
  const [viaPreview, setViaPreview] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [invalid, setInvalid] = useState<FieldIssue[]>([]);
  const [preview, setPreview] = useState<PreviewState>();
  const [failure, setFailure] = useState<SaveFailure>();
  const [reloadError, setReloadError] = useState<string>();
  const [reloading, setReloading] = useState(false);
  const [recoveryRequired, setRecoveryRequired] = useState(false);
  const [saving, setSaving] = useState(false);
  const [writerPrompt, setWriterPrompt] = useState(false);
  const [writerToken, setWriterToken] = useState('');
  const previewRequest = useRef<AbortController | null>(null);
  const reloadRequest = useRef<AbortController | null>(null);
  const submitting = useRef(false);
  const allowNavigation = useRef(false);

  useEffect(() => () => {
    previewRequest.current?.abort();
    reloadRequest.current?.abort();
  }, []);
  useEffect(() => {
    if (!dirty && !saving) return;
    const unblock = history.block((transition) => {
      if (!allowNavigation.current) {
        if (submitting.current || !window.confirm('表单尚未保存为策略。确定离开向导？')) return;
      }
      unblock();
      transition.retry();
    });
    return unblock;
  }, [dirty, saving]);

  // 切换步骤回到滚动区顶部；校验失败时紧随其后的 scrollToField 再把首个错误字段滚进来。
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [step]);

  useEffect(() => {
    if (!invalid.length) return;
    form.setFields(invalid.map(({ name, message }) => ({ name, errors: [message] })));
    form.scrollToField(invalid[0].name, { block: 'nearest', focus: true });
  }, [form, invalid, step]);

  const clearPolicyTarget = useCallback((message: string) => {
    form.setFieldsValue({ clusterId: undefined, filesystem: '', sourcePool: '', targetPool: '' });
    setValues(form.getFieldsValue(true) as WizardValues);
    previewRequest.current?.abort();
    setPreview(undefined);
    setStep(0);
    setViaPreview(false);
    setPreviewFrom(0);
    setConfirmed(0);
    setInvalid([{ name: ['clusterId'], message }]);
  }, [form]);

  const selectedFilesystem = filesystems.find((fs) => fs.id === values.filesystem);
  const activationIssue = readHeatActivationIssue(values, settings, selectedFilesystem);
  const poolNames = selectedFilesystem?.tieringAvailable
    ? selectedFilesystem.pools?.filter((pool) => pool.eligible).map((pool) => pool.name) ?? [] : [];
  const poolsKey = JSON.stringify(poolNames);
  useEffect(() => {
    if (membershipError || !values.filesystem) return;
    const available: string[] = JSON.parse(poolsKey);
    const source = available.includes(values.sourcePool) ? values.sourcePool : '';
    const target = available.includes(values.targetPool) ? values.targetPool : '';
    if (source === values.sourcePool && target === values.targetPool) return;
    form.setFieldsValue({ sourcePool: source, targetPool: target });
    setValues((previous) => ({ ...previous, sourcePool: source, targetPool: target }));
    previewRequest.current?.abort();
    setPreview(undefined);
    setStep(0);
    setViaPreview(false);
    setPreviewFrom(0);
    setConfirmed(0);
  }, [form, poolsKey, values.filesystem, values.sourcePool, values.targetPool, membershipError]);

  const currentCluster = selectedFilesystem?.registration?.cluster?.id;
  useEffect(() => {
    if (membershipError || !values.filesystem || values.clusterId === currentCluster) return;
    if (base && values.filesystem === initialValues.filesystem) {
      form.setFieldValue('clusterId', currentCluster);
      setValues((previous) => ({ ...previous, clusterId: currentCluster }));
      previewRequest.current?.abort();
      setPreview(undefined);
    } else {
      clearPolicyTarget('文件系统的集群归属已变更，请重新选择');
    }
  }, [clearPolicyTarget, values.filesystem, values.clusterId, currentCluster, membershipError, base, initialValues.filesystem, form]);

  function invalidatePreview() {
    previewRequest.current?.abort();
    setPreview(undefined);
  }

  function readValues(): WizardValues {
    return form.getFieldsValue(true) as WizardValues;
  }

  function changed(change: Partial<WizardValues>) {
    if ('clusterId' in change) {
      form.setFieldsValue({ filesystem: '', sourcePool: '', targetPool: '' });
    } else if ('filesystem' in change) {
      form.setFieldsValue({ filesystem: change.filesystem ?? '', sourcePool: '', targetPool: '' });
    } else if ('sourcePool' in change && change.sourcePool === form.getFieldValue('targetPool')) {
      form.setFieldValue('targetPool', '');
    }
    setValues(readValues());
    setDirty(true);
    form.setFields(invalid.map(({ name }) => ({ name, errors: [] })));
    setInvalid([]);
    setConfirmed((previous) => Math.min(previous, step));
    if (!failure?.conflict && !recoveryRequired) setFailure(undefined);
    invalidatePreview();
  }

  function validate(config: WizardValues, stages: number[]) {
    if (membershipError || recoveryRequired) {
      setFailure({ message: '集群信息暂不可用，请重试后继续。' });
      return false;
    }
    for (const stage of stages) {
      const selectable = filesystems.filter((fs) => config.clusterId
        ? fs.registration?.cluster?.id === config.clusterId
        : Boolean(base && fs.id === initial.filesystem && !fs.registration?.cluster));
      const issues = validateStep(steps[stage].id, config, selectable, settings, initialValues);
      if (stage === 0 && !config.clusterId && !(base && config.filesystem === initial.filesystem)) {
        issues.unshift({ name: ['clusterId'], message: '请选择 Lustre 集群' });
      }
      if (issues.length) {
        setStep(stage);
        setViaPreview(false);
        setPreviewFrom(0);
        setConfirmed((previous) => Math.min(previous, stage));
        setInvalid(issues);
        invalidatePreview();
        return false;
      }
    }
    setInvalid([]);
    return true;
  }

  function next() {
    const config = readValues();
    if (validate(config, [step])) {
      setValues(config);
      // Only confirming the next contiguous step can advance create-mode progress.
      setConfirmed((previous) => step <= previous ? Math.max(previous, step + 1) : previous);
      setStep(step + 1);
      setViaPreview(false); setPreviewFrom(0);
    }
  }

  function replace(config: WizardValues, policy: PolicySettings, revision: SavedRevision | undefined, modified: boolean) {
    form.resetFields();
    form.setFieldsValue(config);
    setValues(config);
    setBase(revision);
    setSettings(policy);
    setStep(0);
    setViaPreview(false);
    setPreviewFrom(0);
    setConfirmed(0);
    setDirty(modified);
    setInvalid([]);
    setFailure(undefined);
    setReloadError(undefined);
    invalidatePreview();
  }

  function reset() {
    if (!window.confirm('重置当前表单？')) return;
    replace(initial, initialSettings, initialBase, false);
  }

  async function retryResources() {
    setReloading(true);
    setReloadError(undefined);
    try {
      await reloadResources();
      setRecoveryRequired(false);
      setFailure(undefined);
    } catch (error) {
      setReloadError(requestError(error));
    } finally {
      setReloading(false);
    }
  }

  async function reloadCurrent() {
    if (reloadRequest.current || !window.confirm('重新读取当前修订并替换表单？')) return;
    const request = new AbortController();
    reloadRequest.current = request;
    setReloading(true);
    setReloadError(undefined);
    try {
      await reload(request.signal);
    } catch (error) {
      if (!request.signal.aborted) setReloadError(requestError(error));
    } finally {
      reloadRequest.current = null;
      if (!request.signal.aborted) setReloading(false);
    }
  }

  async function runPreview() {
    const config = readValues();
    if (!validate(config, [0, 1, 2, 3, 4])) return;
    invalidatePreview();
    const controller = new AbortController();
    previewRequest.current = controller;
    setPreview({ loading: true });
    try {
      const data = await previewPolicyDocument(policyDocument(config, settings), controller.signal);
      if (!controller.signal.aborted) setPreview({ data });
    } catch (error) {
      if (!controller.signal.aborted) setPreview({ error: requestError(error) });
    }
  }

  async function submit(token?: string) {
    if (submitting.current) return;
    const config = readValues();
    if (!validate(config, [0, 1, 2, 3, 4])) return;
    if (readHeatActivationIssue(config, settings, filesystems.find(({ id }) => id === config.filesystem))) return;
    submitting.current = true;
    setSaving(true);
    setFailure(undefined);
    try {
      const saved = await savePolicy(policyDocument(config, settings), base, token, config.clusterId);
      allowNavigation.current = true;
      // 保存后进入详情抽屉；保留列表来源参数（如 ?filesystem=），剔除 ?draft= / ?tab=。
      history.replace(`${policyDetailsPath(saved.idExact)}${listQueryFromHash()}`);
    } catch (error) {
      const response = writeError(error);
      if (response?.status === 401) {
        if (writerTransportAllowed()) {
          setWriterPrompt(true);
          if (token) setFailure({ message: '策略写入凭据未获后端接受' });
        } else {
          setFailure({ message: '请通过本机回环地址或 HTTPS 连接后提交策略写入请求。' });
        }
      } else {
        setWriterPrompt(false);
        const conflict = response?.status === 409 ? response.data?.currentRevisionExact : undefined;
        const message = requestError(error);
        setFailure({
          message, conflict, refreshMembership: response?.data?.field === 'clusterId',
        });
        const target = response?.data?.field;
        const field = target === 'sourcePool' || target === 'targetPool' || target === 'clusterId' ? target :
          response?.status === 409 && !conflict ? 'name' : undefined;
        if (field === 'clusterId') {
          clearPolicyTarget(message);
          setRecoveryRequired(true);
          await retryResources();
        } else if (field) {
          setStep(0);
          setViaPreview(false);
          setPreviewFrom(0);
          setConfirmed(0);
          setInvalid([{ name: [field], message }]);
          invalidatePreview();
        }
      }
    } finally {
      submitting.current = false;
      setSaving(false);
      setWriterToken('');
    }
  }

  const validationMessage = invalid.find(({ name }) => name.length === 1 && name[0] === 'rules');
  const busy = saving || reloading;
  // 编辑态（带 base 修订）允许点击步骤条跨步骤跳转；新建态仅能用上一步/下一步线性推进。
  const isEdit = Boolean(initialBase);
  return (
    <div className="rbh-wizard">
      <div className="rbh-wizard-scroll" ref={scrollRef}>
        <Card className="rbh-card rbh-wizard-steps">
          <Steps current={step} labelPlacement="vertical"
            onChange={(index) => { if (!isEdit) return; setStep(index); setInvalid([]); setViaPreview(false); setPreviewFrom(0); }}
            items={steps.map(({ short }, index) => ({
              title: short, disabled: busy || (!isEdit && index > confirmed), status: index < confirmed && index !== step ? 'finish' : undefined,
            }))} />
        </Card>
        <div className="rbh-detail-meta">
          {initialBase && <Tag>编辑修订 {base?.revision}</Tag>}
          <Button disabled={busy || recoveryRequired} onClick={reset}>重置表单</Button>
        </div>
        {failure && (
          <Alert showIcon type="error"
            message={failure.conflict ? `修订冲突 · 当前修订 ${failure.conflict}` : '保存失败'}
            description={failure.message}
            action={failure.conflict
              ? <Button loading={reloading} onClick={reloadCurrent}>重新加载</Button>
              : failure.refreshMembership && <Button loading={reloading} onClick={retryResources}>重试</Button>} />
        )}
        {reloadError && <Alert showIcon type="error" message="重新加载失败" description={reloadError} />}
        <Row gutter={[16, 16]}>
          <Col span={24}>
            <Card className="rbh-card rbh-wizard-form" title={<CardHeading level={2}>{steps[step].title}</CardHeading>}
              extra={<Typography.Text type="secondary">第 {step + 1} / {steps.length} 步</Typography.Text>}>
              <Form form={form} name="tiering-policy-wizard" layout="vertical" initialValues={initialValues}
                onValuesChange={changed} disabled={busy}>
                <PolicyWizardFields step={steps[step].id} filesystems={filesystems} filesystemNames={filesystemNames ?? {}}
                  targetLocked={busy || recoveryRequired || Boolean(membershipError)} settings={settings}
                  setMode={(mode) => { setSettings({ ...settings, mode }); changed({}); }}
                  allowScopeToggle={!initial.scoped && !settings.enabled} />
              </Form>
              {validationMessage && <Alert type="error" showIcon message={validationMessage.message} />}
              {step >= 4 && activationIssue && <Alert type="warning" showIcon message={activationIssue} />}
              {step === 5 && (
                <Flex vertical gap={16}>
                  <MigrationRiskAlert risks={migrationRisks({
                    id: base ? String(base.id) : undefined, ...settings, filesystem: values.filesystem,
                    sourcePool: values.sourcePool, targetPool: values.targetPool, trigger: values.trigger,
                    minResidence: values.minResidence.amount ? quantityText(values.minResidence) : undefined,
                    directoryScope: values.scoped ? { root: values.root, recursive: values.recursive,
                      excludedSubtrees: values.excludedSubtrees } : undefined,
                  }, policies)} />
                  <PolicyConfiguration values={values} settings={settings} filesystemNames={filesystemNames} />
                  <Alert type="info" showIcon message={base ? `保存时保留当前${settings.enabled ? '启用' : '停用'}状态` : '新策略保存为启用状态'} />
                  {preview && 'error' in preview && <Alert type="error" showIcon message="预览失败" description={preview.error} />}
                  {preview && 'data' in preview && <PolicyPreviewResult preview={preview.data} />}
                </Flex>
              )}
            </Card>
          </Col>
        </Row>
      </div>
      <div className="rbh-wizard-footer">
        <Flex align="center" gap={8} wrap>
          <Flex style={{ flex: 1 }}>
            <Button disabled={busy} onClick={onClose}>取消</Button>
          </Flex>
          <Flex gap={8} wrap>
            {step === 5 && viaPreview
              ? <Button disabled={busy} onClick={() => { setInvalid([]); setViaPreview(false); setPreviewFrom(0); setStep(previewFrom); }}>返回步骤</Button>
              : <Button disabled={step === 0 || busy} onClick={() => { setInvalid([]); setViaPreview(false); setPreviewFrom(0); setStep(step - 1); }}>上一步</Button>}
            {step < 5 && <Button disabled={busy || recoveryRequired} type="primary" onClick={next}>下一步</Button>}
          </Flex>
          <Flex style={{ flex: 1 }} justify="end" gap={8} wrap>
            {step < 5
              ? <Button disabled={busy} onClick={() => { setInvalid([]); setPreviewFrom(step); setViaPreview(true); setStep(5); }}>预览</Button>
              : (
                <>
                  <Button disabled={busy} loading={!!preview && 'loading' in preview} onClick={runPreview}>预览匹配结果</Button>
                  <Button disabled={reloading || Boolean(activationIssue) || (!isEdit && confirmed < steps.length - 1)}
                    type="primary" loading={saving} onClick={() => submit()}>保存策略</Button>
                </>
              )}
          </Flex>
        </Flex>
      </div>
      <Modal title="策略写入凭据" open={writerPrompt} confirmLoading={saving} okText="提交保存"
        onCancel={() => { if (!saving) { setWriterPrompt(false); setWriterToken(''); } }}
        okButtonProps={{ disabled: !writerToken.trim() }}
        onOk={() => submit(writerToken.trim())} destroyOnHidden>
        <Typography.Paragraph>输入部署配置中已有的 writer token。凭据用于本次提交。</Typography.Paragraph>
        <Input.Password aria-label="策略写入令牌" autoComplete="off" value={writerToken}
          onChange={({ target }) => setWriterToken(target.value)} />
        {failure && <Typography.Paragraph type="danger" role="alert">{failure.message}</Typography.Paragraph>}
      </Modal>
    </div>
  );
}

/**
 * 新建/编辑策略的表单抽屉：挂在 `/policies/*` 路由内（Policies 页面之上），
 * 打开与关闭都不卸载列表，因此工具栏筛选、关键字与分页原样保留。
 *
 * 关闭（取消/关闭按钮/点抽屉外）统一走 onClose → `/policies` + 保留列表查询参数；
 * 保存成功后 history.replace 到 `/policies/:id`，由详情抽屉接管。
 */
function PolicyWizardDrawer({ id, onClose, registrations, policies, filesystemNames, membershipError, refreshMembership, reloadMembership }: {
  id?: string; onClose: () => void; registrations?: ResourceRegistration[]; filesystemNames?: Record<string, string>;
  membershipError?: string; refreshMembership: () => void; reloadMembership: () => Promise<unknown>;
  policies: readonly TieringPolicy[];
}) {
  const load = useCallback(async (signal: AbortSignal) => {
    const row = id ? await getPolicy(id, signal) : undefined;
    return { row, editable: row ? readEditablePolicy(row.definition) : null };
  }, [id]);
  const { state, refresh } = useInventory(load);
  const { state: inventory, refresh: refreshInventory, refreshAsync: reloadInventory } = useInventory(
    listFilesystems, listFilesystems, { keepPrevious: true, queueRefresh: true },
  );
  useResourceEvents(refreshInventory, refreshMembership);
  const reloadResources = useCallback(async () => {
    const results = await Promise.allSettled([reloadMembership(), reloadInventory()]);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }, [reloadMembership, reloadInventory]);
  const [reloaded, setReloaded] = useState<Awaited<ReturnType<typeof load>>>();
  async function reload(signal: AbortSignal) {
    const [next] = await Promise.all([load(signal), reloadResources()]);
    if (!signal.aborted) {
      setReloaded(next);
    }
  }
  const data = reloaded ?? (state.status === 'ready' ? state.data : null);
  const row = data?.row;
  const editable = data?.editable;
  const title = id ? '编辑策略' : '新建策略';
  const byId = new Map(registrations?.map((r) => [r.id, r]));
  const initial = editable?.values ?? newWizardValues();
  return (
    <RightDrawerPanel
      open
      title={title}
      width={960}
      subTitle={row ? `策略 #${row.idExact} · 修订 ${row.revisionExact}` : undefined}
      onClose={onClose}
    >
      {(state.status === 'loading' || inventory.status === 'loading' || (!registrations && !membershipError)) && (
        <div className="console-loading" role="status"><Spin /> <span>正在读取</span></div>
      )}
      {state.status === 'error' && (
        <div className="rbh-wizard-state">
          <Alert type="error" showIcon message="读取失败" description={state.message}
            action={<Button onClick={refresh}>重试</Button>} />
        </div>
      )}
      {membershipError && <Alert type="warning" showIcon message="集群信息暂不可用" description={membershipError}
        action={<Button onClick={refreshMembership}>重试</Button>} />}
      {inventory.status === 'error' && <Alert type="error" showIcon message="文件系统信息读取失败"
        description={inventory.message} action={<Button onClick={refreshInventory}>重试</Button>} />}
      {inventory.status === 'ready' && inventory.refreshError && <Alert type="warning" showIcon message="文件系统信息可能已过期"
        description={inventory.refreshError} action={<Button onClick={refreshInventory}>重试</Button>} />}
      {data && inventory.status === 'ready' && (
        row && !editable ? (
          <div className="rbh-wizard-state">
            <Alert type="info" showIcon message="此修订仅支持只读查看"
              action={<Flex align="center" wrap gap={8}>
                <Link to={policyDetailsPath(row.idExact, row.revisionExact)}>查看策略修订</Link>
              </Flex>} />
          </div>
        ) : registrations && (
          <Editor key={row?.revisionExact ?? 'new'}
            policies={policies}
            initial={{ ...initial, clusterId: byId.get(initial.filesystem)?.cluster?.id }}
            settings={editable?.settings ?? { enabled: true, mode: 'preview' }}
            base={row && { id: row.idExact, revision: row.revisionExact }}
            filesystems={inventory.data.map((fs) => {
              const registration = byId.get(fs.id);
              return { ...withLiveMountStatus(fs, registration), registration };
            })}
            filesystemNames={filesystemNames} membershipError={membershipError || inventory.refreshError} reload={reload} reloadResources={reloadResources} onClose={onClose} />
        )
      )}
    </RightDrawerPanel>
  );
}

export default PolicyWizardDrawer;
