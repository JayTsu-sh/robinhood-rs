import { history, Link } from '@umijs/max';
import { Alert, Button, Card, Col, Flex, Form, Input, Modal, Row, Spin, Steps, Tag, Typography } from 'antd';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import RightDrawerPanel from '@/components/RightDrawerPanel';
import { PolicyConfiguration } from '@/components/PolicyConfiguration';
import PolicyPreviewResult from '@/components/PolicyPreviewResult';
import PolicyWizardFields from '@/components/PolicyWizardFields';
import {
  newWizardValues, policyDocument, readEditablePolicy, steps, validateStep,
  type FieldIssue, type PolicySettings, type WizardValues,
} from '@/domain/tieringPolicy';
import { previewPolicyDocument, type PolicyPreview } from '@/services/policyPreview';
import {
  getPolicy, policyDetailsPath, savePolicy, writeError, writerTransportAllowed,
  type SavedRevision,
} from '@/services/policies';
import { listResourceManagement } from '@/services/resourceManagement';
import { listFilesystems, type FilesystemResource } from '@/services/tiering';
import { requestError, useInventory } from '@/services/useInventory';
import './policy-wizard.css';

type PreviewState = { loading: true } | { data: PolicyPreview } | { error: string };
type SaveFailure = { message: string; conflict?: string };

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

function Editor({ initial, settings: initialSettings, base: initialBase, filesystems, filesystemNames, reload, onClose }: {
  initial: WizardValues; settings: PolicySettings; base?: SavedRevision; filesystems: FilesystemResource[];
  filesystemNames: Record<string, string>;
  reload: (signal: AbortSignal) => Promise<void>;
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
  const [dirty, setDirty] = useState(false);
  const [invalid, setInvalid] = useState<FieldIssue[]>([]);
  const [preview, setPreview] = useState<PreviewState>();
  const [failure, setFailure] = useState<SaveFailure>();
  const [reloadError, setReloadError] = useState<string>();
  const [reloading, setReloading] = useState(false);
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

  function invalidatePreview() {
    previewRequest.current?.abort();
    setPreview(undefined);
  }

  function readValues(): WizardValues {
    return form.getFieldsValue(true) as WizardValues;
  }

  function changed(change: Partial<WizardValues>) {
    if ('filesystem' in change) {
      form.setFieldsValue({ filesystem: change.filesystem ?? '', sourcePool: '', targetPool: '' });
    } else if ('sourcePool' in change && change.sourcePool === form.getFieldValue('targetPool')) {
      form.setFieldValue('targetPool', '');
    }
    setValues(readValues());
    setDirty(true);
    form.setFields(invalid.map(({ name }) => ({ name, errors: [] })));
    setInvalid([]);
    setConfirmed((previous) => Math.min(previous, step));
    if (!failure?.conflict) setFailure(undefined);
    invalidatePreview();
  }

  function validate(config: WizardValues, stages: number[]) {
    for (const stage of stages) {
      const issues = validateStep(steps[stage].id, config, filesystems, settings);
      if (issues.length) {
        setStep(stage);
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
      setConfirmed((previous) => Math.max(previous, step + 1));
      setStep(step + 1);
    }
  }

  function replace(config: WizardValues, policy: PolicySettings, revision: SavedRevision | undefined, modified: boolean) {
    form.resetFields();
    form.setFieldsValue(config);
    setValues(config);
    setBase(revision);
    setSettings(policy);
    setStep(0);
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
    submitting.current = true;
    setSaving(true);
    setFailure(undefined);
    try {
      const saved = await savePolicy(policyDocument(config, settings), base, token);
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
          message, conflict,
        });
        const pool = response?.data?.field;
        const field = pool === 'sourcePool' || pool === 'targetPool' ? pool :
          response?.status === 409 && !conflict ? 'name' : undefined;
        if (field) {
          setStep(0);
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
  return (
    <div className="rbh-wizard">
      <div className="rbh-wizard-scroll" ref={scrollRef}>
        <Card className="rbh-card rbh-wizard-steps">
          <Steps current={step} onChange={(index) => { setStep(index); setInvalid([]); }}
            items={steps.map(({ title }, index) => ({
              title, disabled: index > confirmed || busy, status: index < confirmed && index !== step ? 'finish' : undefined,
            }))} />
        </Card>
        <div className="rbh-detail-meta">
          {initialBase && <Tag>编辑修订 {base?.revision}</Tag>}
          <Button disabled={busy} onClick={reset}>重置表单</Button>
        </div>
        {failure && (
          <Alert showIcon type="error"
            message={failure.conflict ? `修订冲突 · 当前修订 ${failure.conflict}` : '保存失败'}
            description={failure.message}
            action={failure.conflict && <Button loading={reloading} onClick={reloadCurrent}>重新加载</Button>} />
        )}
        {reloadError && <Alert showIcon type="error" message="重新加载失败" description={reloadError} />}
        <Row gutter={[16, 16]}>
          <Col span={24}>
            <Card className="rbh-card rbh-wizard-form" title={<CardHeading level={2}>{steps[step].title}</CardHeading>}
              extra={<Typography.Text type="secondary">第 {step + 1} / {steps.length} 步</Typography.Text>}>
              <Form form={form} name="tiering-policy-wizard" layout="vertical" initialValues={initialValues}
                onValuesChange={changed} disabled={busy}>
                <PolicyWizardFields step={steps[step].id} filesystems={filesystems} filesystemNames={filesystemNames}
                  settings={settings}
                  setMode={(mode) => { setSettings({ ...settings, mode }); changed({}); }}
                  allowScopeToggle={!initial.scoped && !settings.enabled} />
              </Form>
              {validationMessage && <Alert type="error" showIcon message={validationMessage.message} />}
              {step === 5 && (
                <Flex vertical gap={16}>
                  <PolicyConfiguration values={values} settings={settings} filesystemNames={filesystemNames} />
                  <Alert type="info" showIcon message={base ? `保存时保留当前${settings.enabled ? '启用' : '停用'}状态` : '新策略保存为启用状态'} />
                  {preview && 'error' in preview && <Alert type="error" showIcon message="预览失败" description={preview.error} />}
                  {preview && 'data' in preview && <PolicyPreviewResult preview={preview.data} />}
                </Flex>
              )}
            </Card>
          </Col>
          {step < 5 && (
            <Col span={24}>
              <Card className="rbh-card rbh-wizard-summary" title={<CardHeading level={3}>已确认配置</CardHeading>}>
                <PolicyConfiguration values={values} settings={settings} confirmed={confirmed} filesystemNames={filesystemNames} />
              </Card>
            </Col>
          )}
        </Row>
      </div>
      <div className="rbh-wizard-footer">
        <Flex justify="space-between" align="center" gap={8} wrap>
          <Button disabled={busy} onClick={onClose}>取消</Button>
          <Flex gap={8} wrap>
            <Button disabled={step === 0 || busy} onClick={() => { setInvalid([]); setStep(step - 1); }}>上一步</Button>
            {step < 5 ? <Button disabled={busy} type="primary" onClick={next}>下一步</Button> : (
              <>
                <Button disabled={busy} loading={!!preview && 'loading' in preview} onClick={runPreview}>计算预览</Button>
                <Button disabled={reloading} type="primary" loading={saving} onClick={() => submit()}>保存策略</Button>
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
function PolicyWizardDrawer({ id, onClose }: { id?: string; onClose: () => void }) {
  const load = useCallback(async (signal: AbortSignal) => {
    const [filesystems, management, row] = await Promise.all([
      listFilesystems(signal),
      listResourceManagement(signal).catch(() => undefined),
      id ? getPolicy(id, signal) : Promise.resolve(undefined),
    ]);
    const registrations = new Map(management?.resources.map((item) => [item.id, item]));
    const filesystemNames = Object.fromEntries(filesystems.map((fs) => {
      const registration = registrations.get(fs.id);
      const source = fs.mount?.source || registration?.source;
      const name = registration?.name || source?.match(/:\/([^/]+)/)?.[1] || fs.id;
      return [fs.id, name];
    }));
    return { filesystems, filesystemNames, row, editable: row ? readEditablePolicy(row.definition) : null };
  }, [id]);
  const { state, refresh } = useInventory(load);
  const [reloaded, setReloaded] = useState<Awaited<ReturnType<typeof load>>>();
  async function reload(signal: AbortSignal) {
    const next = await load(signal);
    if (!signal.aborted) {
      setReloaded(next);
    }
  }
  const data = reloaded ?? (state.status === 'ready' ? state.data : null);
  const row = data?.row;
  const editable = data?.editable;
  const title = id ? '编辑策略' : '新建策略';
  return (
    <RightDrawerPanel
      open
      title={title}
      width={720}
      subTitle={row ? `策略 #${row.idExact} · 修订 ${row.revisionExact}` : undefined}
      onClose={onClose}
    >
      {state.status === 'loading' && (
        <div className="console-loading" role="status"><Spin /> <span>正在读取</span></div>
      )}
      {state.status === 'error' && (
        <div className="rbh-wizard-state">
          <Alert type="error" showIcon message="读取失败" description={state.message}
            action={<Button onClick={refresh}>重试</Button>} />
        </div>
      )}
      {data && (
        row && !editable ? (
          <div className="rbh-wizard-state">
            <Alert type="info" showIcon message="此修订可只读查看和导出"
              action={<Flex align="center" wrap gap={8}>
                <Link to={policyDetailsPath(row.idExact, row.revisionExact)}>查看策略修订</Link>
              </Flex>} />
          </div>
        ) : (
          <Editor key={row?.revisionExact ?? 'new'}
            initial={editable?.values ?? newWizardValues()}
            settings={editable?.settings ?? { enabled: true, mode: 'preview' }}
            base={row && { id: row.idExact, revision: row.revisionExact }}
            filesystems={data.filesystems} filesystemNames={data.filesystemNames} reload={reload} onClose={onClose} />
        )
      )}
    </RightDrawerPanel>
  );
}

export default PolicyWizardDrawer;
