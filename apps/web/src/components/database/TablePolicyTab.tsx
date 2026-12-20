import React, { useState, useEffect } from 'react';
import {
  Shield,
  Lock,
  Globe,
  UserCheck,
  Building2,
  Sliders,
  Save,
  HelpCircle,
  Plus,
  Trash2,
  Code2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { toast } from 'sonner';
import { useI18n, formatMessage } from '@/i18n/context';
import type { TablePolicy } from '../../types';

interface TablePolicyTabProps {
  tableName: string;
  initialPolicy?: Partial<TablePolicy>;
  isSystemTable: boolean;
  onSavePolicy: (policy: Partial<TablePolicy>) => Promise<void>;
}

type PolicyRule =
  | 'public'
  | 'authenticated'
  | 'owner'
  | 'org_member'
  | 'service_only'
  | 'disabled'
  | 'custom_sql';

interface DeclarativeConditionItem {
  field: string;
  op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'like' | 'in' | 'is_null' | 'is_not_null';
  value: string;
}

export const TablePolicyTab: React.FC<TablePolicyTabProps> = ({
  tableName,
  initialPolicy,
  isSystemTable,
  onSavePolicy,
}) => {
  const { t } = useI18n();
  const [rlsEnabled, setRlsEnabled] = useState(true);
  const [selectRule, setSelectRule] = useState<PolicyRule>('public');
  const [insertRule, setInsertRule] = useState<PolicyRule>('authenticated');
  const [updateRule, setUpdateRule] = useState<PolicyRule>('owner');
  const [deleteRule, setDeleteRule] = useState<PolicyRule>('owner');
  const [ownerColumn, setOwnerColumn] = useState('user_id');
  const [isSaving, setIsSaving] = useState(false);

  // Construtor Declarativo Zero-SQL
  const [conditions, setConditions] = useState<DeclarativeConditionItem[]>([
    { field: 'user_id', op: 'eq', value: '@auth.id' },
  ]);
  const [conditionOperator, setConditionOperator] = useState<'and' | 'or'>('and');

  useEffect(() => {
    if (!initialPolicy) return

    setRlsEnabled(initialPolicy.rlsEnabled ?? true);
    setSelectRule((initialPolicy.selectRule as PolicyRule) || 'public');
    setInsertRule((initialPolicy.insertRule as PolicyRule) || 'authenticated');
    setUpdateRule((initialPolicy.updateRule as PolicyRule) || 'owner');
    setDeleteRule((initialPolicy.deleteRule as PolicyRule) || 'owner');
    setOwnerColumn(initialPolicy.ownerColumn || 'user_id');

    // Sempre reseta as condições: o componente fica montado ao trocar de tabela
    // e condições da tabela anterior não podem vazar para a próxima.
    let nextConditions: DeclarativeConditionItem[] = [
      { field: 'user_id', op: 'eq', value: '@auth.id' },
    ];
    let nextOperator: 'and' | 'or' = 'and';

    if (initialPolicy.customRule) {
      try {
        const parsed = JSON.parse(initialPolicy.customRule);
        if (Array.isArray(parsed.conditions) && parsed.conditions.length > 0) {
          nextConditions = parsed.conditions;
        }
        if (parsed.operator === 'or' || parsed.operator === 'and') {
          nextOperator = parsed.operator;
        }
      } catch {
        // Mantém condição padrão se não for JSON
      }
    }

    setConditions(nextConditions);
    setConditionOperator(nextOperator);
  }, [initialPolicy, tableName]);

  const applyPreset = (
    preset: 'public_read_owner_write' | 'owner_only' | 'org_member' | 'admin_only' | 'fully_public'
  ) => {
    if (preset === 'public_read_owner_write') {
      setRlsEnabled(true);
      setSelectRule('public');
      setInsertRule('authenticated');
      setUpdateRule('owner');
      setDeleteRule('owner');
      toast.success(t.database.policy.presetPublicReadOwnerWrite);
    } else if (preset === 'owner_only') {
      setRlsEnabled(true);
      setSelectRule('owner');
      setInsertRule('authenticated');
      setUpdateRule('owner');
      setDeleteRule('owner');
      toast.success(t.database.policy.presetOwnerOnly);
    } else if (preset === 'org_member') {
      setRlsEnabled(true);
      setSelectRule('org_member');
      setInsertRule('org_member');
      setUpdateRule('org_member');
      setDeleteRule('org_member');
      toast.success(t.database.policy.presetOrgMember);
    } else if (preset === 'admin_only') {
      setRlsEnabled(true);
      setSelectRule('service_only');
      setInsertRule('service_only');
      setUpdateRule('service_only');
      setDeleteRule('service_only');
      toast.success(t.database.policy.presetAdminOnly);
    } else if (preset === 'fully_public') {
      setRlsEnabled(false);
      setSelectRule('public');
      setInsertRule('public');
      setUpdateRule('public');
      setDeleteRule('public');
      toast.success(t.database.policy.presetFullyPublic);
    }
  };

  const handleAddCondition = () => {
    setConditions([...conditions, { field: 'status', op: 'eq', value: 'published' }]);
  };

  const handleRemoveCondition = (index: number) => {
    if (conditions.length <= 1) {
      toast.error(t.database.policy.keepOneCondition);
      return;
    }
    setConditions(conditions.filter((_, i) => i !== index));
  };

  const handleConditionChange = (
    index: number,
    field: keyof DeclarativeConditionItem,
    val: string
  ) => {
    const updated = [...conditions];
    updated[index] = { ...updated[index], [field]: val };
    setConditions(updated);
  };

  const handleSave = async () => {
    setIsSaving(true);
    try {
      const hasCustom =
        selectRule === 'custom_sql' ||
        insertRule === 'custom_sql' ||
        updateRule === 'custom_sql' ||
        deleteRule === 'custom_sql';

      const customRulePayload = hasCustom
        ? JSON.stringify({
            type: 'declarative',
            operator: conditionOperator,
            conditions: conditions.filter((c) => c.field.trim().length > 0),
          })
        : undefined;

      await onSavePolicy({
        tableName,
        rlsEnabled,
        selectRule,
        insertRule,
        updateRule,
        deleteRule,
        ownerColumn: ownerColumn.trim() || 'user_id',
        customRule: customRulePayload || undefined,
      });
      toast.success(formatMessage(t.database.policy.policiesUpdated, { table: tableName }));
    } catch (err: any) {
      toast.error(err.message || t.database.policy.savePolicyFailed);
    } finally {
      setIsSaving(false);
    }
  };

  if (isSystemTable) {
    return (
      <div className="p-8 text-center bg-card/40 border border-border/70 rounded-xl">
        <Shield className="size-8 mx-auto text-muted-foreground/60 mb-3" />
        <h4 className="text-sm font-semibold text-foreground">{t.database.policy.systemTableTitle}</h4>
        <p className="text-xs text-muted-foreground mt-1 max-w-md mx-auto">
          {t.database.policy.systemTableDescription}
        </p>
      </div>
    );
  }

  const isCustomUsed =
    selectRule === 'custom_sql' ||
    insertRule === 'custom_sql' ||
    updateRule === 'custom_sql' ||
    deleteRule === 'custom_sql';

  return (
    <div className="space-y-6 max-w-4xl">
      {/* Presets Header Card */}
      <div className="bg-card/40 border border-border/70 rounded-xl p-4.5 space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
            <Sliders className="size-4 text-primary" />
            <span>{t.database.policy.quickPresetsTitle}</span>
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            {t.database.policy.quickPresetsDescription}
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
          <button
            type="button"
            onClick={() => applyPreset('public_read_owner_write')}
            className="flex flex-col items-start p-3 rounded-lg border border-border/70 bg-muted/30 hover:bg-muted/70 hover:border-primary/40 transition-all text-left cursor-pointer group"
          >
            <div className="flex items-center gap-1.5 font-medium text-xs text-foreground group-hover:text-primary">
              <Globe className="size-3.5 text-blue-500" />
              <span>{t.database.policy.presetCardPublicReadOwnerWrite}</span>
            </div>
            <p className="text-[11px] text-muted-foreground mt-1 leading-normal">
              {t.database.policy.presetCardPublicReadOwnerWriteDesc}
            </p>
          </button>

          <button
            type="button"
            onClick={() => applyPreset('owner_only')}
            className="flex flex-col items-start p-3 rounded-lg border border-border/70 bg-muted/30 hover:bg-muted/70 hover:border-primary/40 transition-all text-left cursor-pointer group"
          >
            <div className="flex items-center gap-1.5 font-medium text-xs text-foreground group-hover:text-primary">
              <UserCheck className="size-3.5 text-emerald-500" />
              <span>{t.database.policy.presetCardOwnerOnly}</span>
            </div>
            <p className="text-[11px] text-muted-foreground mt-1 leading-normal">
              {t.database.policy.presetCardOwnerOnlyDesc}
            </p>
          </button>

          <button
            type="button"
            onClick={() => applyPreset('org_member')}
            className="flex flex-col items-start p-3 rounded-lg border border-border/70 bg-muted/30 hover:bg-muted/70 hover:border-primary/40 transition-all text-left cursor-pointer group"
          >
            <div className="flex items-center gap-1.5 font-medium text-xs text-foreground group-hover:text-primary">
              <Building2 className="size-3.5 text-purple-500" />
              <span>{t.database.policy.presetCardOrgMember}</span>
            </div>
            <p className="text-[11px] text-muted-foreground mt-1 leading-normal">
              {t.database.policy.presetCardOrgMemberDesc}
            </p>
          </button>

          <button
            type="button"
            onClick={() => applyPreset('admin_only')}
            className="flex flex-col items-start p-3 rounded-lg border border-border/70 bg-muted/30 hover:bg-muted/70 hover:border-primary/40 transition-all text-left cursor-pointer group"
          >
            <div className="flex items-center gap-1.5 font-medium text-xs text-foreground group-hover:text-primary">
              <Shield className="size-3.5 text-amber-500" />
              <span>{t.database.policy.presetCardAdminOnly}</span>
            </div>
            <p className="text-[11px] text-muted-foreground mt-1 leading-normal">
              {t.database.policy.presetCardAdminOnlyDesc}
            </p>
          </button>

          <button
            type="button"
            onClick={() => applyPreset('fully_public')}
            className="flex flex-col items-start p-3 rounded-lg border border-border/70 bg-muted/30 hover:bg-muted/70 hover:border-primary/40 transition-all text-left cursor-pointer group"
          >
            <div className="flex items-center gap-1.5 font-medium text-xs text-foreground group-hover:text-primary">
              <Lock className="size-3.5 text-rose-500" />
              <span>{t.database.policy.presetCardFullyPublic}</span>
            </div>
            <p className="text-[11px] text-muted-foreground mt-1 leading-normal">
              {t.database.policy.presetCardFullyPublicDesc}
            </p>
          </button>
        </div>
      </div>

      {/* Detailed Rules Form */}
      <div className="bg-card/40 border border-border/70 rounded-xl p-4.5 space-y-4">
        <div className="flex items-center justify-between pb-3 border-b border-border/60">
          <div>
            <h4 className="text-sm font-semibold text-foreground">{t.database.policy.operationRulesTitle}</h4>
            <p className="text-xs text-muted-foreground">
              {t.database.policy.operationRulesDescription}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-muted-foreground">{t.database.policy.rlsState}</span>
            <button
              type="button"
              onClick={() => setRlsEnabled(!rlsEnabled)}
              aria-pressed={rlsEnabled}
              aria-label={`${t.database.policy.rlsState}: ${rlsEnabled ? t.database.policy.rlsOn : t.database.policy.rlsOff}`}
              className="cursor-pointer rounded select-none focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-primary"
            >
              <Badge variant={rlsEnabled ? 'default' : 'secondary'} className="text-xs pointer-events-none">
                {rlsEnabled ? t.database.policy.rlsOn : t.database.policy.rlsOff}
              </Badge>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* SELECT */}
          <div className="p-3 rounded-lg border border-border/70 bg-muted/20 space-y-2">
            <label htmlFor="policy-select-rule" className="text-xs font-semibold text-foreground flex items-center justify-between">
              <span>{t.database.policy.selectLabel}</span>
              <span className="font-mono text-[10px] text-muted-foreground uppercase">GET</span>
            </label>
            <select
              id="policy-select-rule"
              value={selectRule}
              onChange={(e) => setSelectRule(e.target.value as PolicyRule)}
              className="w-full h-8 text-xs rounded-md bg-muted/50 border border-border/70 px-2 text-foreground focus:ring-1 focus:ring-primary focus:outline-hidden"
            >
              <option value="public">{t.database.policy.optPublic}</option>
              <option value="authenticated">{t.database.policy.optAuthenticated}</option>
              <option value="owner">{t.database.policy.optOwner}</option>
              <option value="org_member">{t.database.policy.optOrgMember}</option>
              <option value="service_only">{t.database.policy.optServiceOnly}</option>
              <option value="custom_sql">{t.database.policy.optCustomSql}</option>
              <option value="disabled">{t.database.policy.optDisabledSelect}</option>
            </select>
          </div>

          {/* INSERT */}
          <div className="p-3 rounded-lg border border-border/70 bg-muted/20 space-y-2">
            <label htmlFor="policy-insert-rule" className="text-xs font-semibold text-foreground flex items-center justify-between">
              <span>{t.database.policy.insertLabel}</span>
              <span className="font-mono text-[10px] text-emerald-500 uppercase">POST</span>
            </label>
            <select
              id="policy-insert-rule"
              value={insertRule}
              onChange={(e) => setInsertRule(e.target.value as PolicyRule)}
              className="w-full h-8 text-xs rounded-md bg-muted/50 border border-border/70 px-2 text-foreground focus:ring-1 focus:ring-primary focus:outline-hidden"
            >
              <option value="public">{t.database.policy.optPublic}</option>
              <option value="authenticated">{t.database.policy.optAuthenticated}</option>
              <option value="org_member">{t.database.policy.optOrgMember}</option>
              <option value="service_only">{t.database.policy.optServiceOnly}</option>
              <option value="custom_sql">{t.database.policy.optCustomSql}</option>
              <option value="disabled">{t.database.policy.optDisabledInsert}</option>
            </select>
          </div>

          {/* UPDATE */}
          <div className="p-3 rounded-lg border border-border/70 bg-muted/20 space-y-2">
            <label htmlFor="policy-update-rule" className="text-xs font-semibold text-foreground flex items-center justify-between">
              <span>{t.database.policy.updateLabel}</span>
              <span className="font-mono text-[10px] text-amber-500 uppercase">PATCH</span>
            </label>
            <select
              id="policy-update-rule"
              value={updateRule}
              onChange={(e) => setUpdateRule(e.target.value as PolicyRule)}
              className="w-full h-8 text-xs rounded-md bg-muted/50 border border-border/70 px-2 text-foreground focus:ring-1 focus:ring-primary focus:outline-hidden"
            >
              <option value="public">{t.database.policy.optPublic}</option>
              <option value="authenticated">{t.database.policy.optAuthenticatedOwn}</option>
              <option value="owner">{t.database.policy.optOwner}</option>
              <option value="org_member">{t.database.policy.optOrgMember}</option>
              <option value="service_only">{t.database.policy.optServiceOnly}</option>
              <option value="custom_sql">{t.database.policy.optCustomSql}</option>
              <option value="disabled">{t.database.policy.optDisabledUpdate}</option>
            </select>
          </div>

          {/* DELETE */}
          <div className="p-3 rounded-lg border border-border/70 bg-muted/20 space-y-2">
            <label htmlFor="policy-delete-rule" className="text-xs font-semibold text-foreground flex items-center justify-between">
              <span>{t.database.policy.deleteLabel}</span>
              <span className="font-mono text-[10px] text-rose-500 uppercase">DELETE</span>
            </label>
            <select
              id="policy-delete-rule"
              value={deleteRule}
              onChange={(e) => setDeleteRule(e.target.value as PolicyRule)}
              className="w-full h-8 text-xs rounded-md bg-muted/50 border border-border/70 px-2 text-foreground focus:ring-1 focus:ring-primary focus:outline-hidden"
            >
              <option value="public">{t.database.policy.optPublic}</option>
              <option value="authenticated">{t.database.policy.optAuthenticatedOwn}</option>
              <option value="owner">{t.database.policy.optOwner}</option>
              <option value="org_member">{t.database.policy.optOrgMember}</option>
              <option value="service_only">{t.database.policy.optServiceOnly}</option>
              <option value="custom_sql">{t.database.policy.optCustomSql}</option>
              <option value="disabled">{t.database.policy.optDisabledDelete}</option>
            </select>
          </div>
        </div>

        {/* Owner Column Configuration */}
        <div className="pt-3 border-t border-border/60">
          <label htmlFor="policy-owner-column" className="text-xs font-semibold text-foreground flex items-center gap-1.5 mb-1.5">
            <span>{t.database.policy.ownerColumnLabel}</span>
            <span title={t.database.policy.ownerColumnHint}>
              <HelpCircle className="size-3 text-muted-foreground" />
            </span>
          </label>
          <div className="flex items-center gap-3">
            <input
              id="policy-owner-column"
              type="text"
              value={ownerColumn}
              onChange={(e) => setOwnerColumn(e.target.value)}
              placeholder="user_id"
              className="max-w-xs h-8 text-xs rounded-md bg-muted/50 border border-border/70 px-2.5 font-mono text-foreground focus:ring-1 focus:ring-primary focus:outline-hidden"
            />
            <span className="text-[11px] text-muted-foreground">
              {t.database.policy.recommendedDefault} <code>user_id</code>
            </span>
          </div>
        </div>

        {/* Construtor Visual Declarativo Zero-SQL */}
        {(isCustomUsed || conditions.length > 0) && (
          <div className="pt-3 border-t border-border/60 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Code2 className="size-4 text-orange-500" />
                <span className="text-xs font-semibold text-foreground">
                  {t.database.policy.conditionBuilderTitle}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-muted-foreground">{t.database.policy.logicalOperator}</span>
                <select
                  value={conditionOperator}
                  onChange={(e) => setConditionOperator(e.target.value as 'and' | 'or')}
                  className="h-7 text-xs rounded bg-muted/60 border border-border px-2 text-foreground font-mono focus:outline-hidden"
                >
                  <option value="and">{t.database.policy.andOption}</option>
                  <option value="or">{t.database.policy.orOption}</option>
                </select>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleAddCondition}
                  className="h-7 text-xs px-2 gap-1 cursor-pointer"
                >
                  <Plus className="size-3" />
                  <span>{t.database.policy.addCondition}</span>
                </Button>
              </div>
            </div>

            <div className="space-y-2">
              {conditions.map((cond, idx) => (
                <div
                  key={idx}
                  className="flex items-center gap-2 p-2 rounded-lg bg-muted/30 border border-border/60 text-xs"
                >
                  <input
                    type="text"
                    value={cond.field}
                    onChange={(e) => handleConditionChange(idx, 'field', e.target.value)}
                    placeholder={t.database.policy.conditionColumnPlaceholder}
                    className="w-36 h-7.5 rounded-md bg-muted/60 border border-border px-2 text-xs font-mono text-foreground focus:outline-hidden focus:ring-1 focus:ring-primary"
                  />

                  <select
                    value={cond.op}
                    onChange={(e) => handleConditionChange(idx, 'op', e.target.value as any)}
                    className="h-7.5 text-xs rounded-md bg-muted/60 border border-border px-2 text-foreground font-mono focus:outline-hidden focus:ring-1 focus:ring-primary"
                  >
                    <option value="eq">{t.database.conditionOps.eq}</option>
                    <option value="neq">{t.database.conditionOps.neq}</option>
                    <option value="gt">{t.database.conditionOps.gt}</option>
                    <option value="gte">{t.database.conditionOps.gte}</option>
                    <option value="lt">{t.database.conditionOps.lt}</option>
                    <option value="lte">{t.database.conditionOps.lte}</option>
                    <option value="like">{t.database.conditionOps.like}</option>
                    <option value="is_null">IS NULL</option>
                    <option value="is_not_null">IS NOT NULL</option>
                  </select>

                  <div className="flex-1 flex items-center gap-1.5">
                    <input
                      type="text"
                      value={cond.value}
                      onChange={(e) => handleConditionChange(idx, 'value', e.target.value)}
                      placeholder={t.database.policy.conditionValuePlaceholder}
                      className="flex-1 h-7.5 rounded-md bg-muted/60 border border-border px-2 text-xs font-mono text-foreground focus:outline-hidden focus:ring-1 focus:ring-primary"
                    />

                    {/* Chips de Tokens Rápidos */}
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleConditionChange(idx, 'value', '@auth.id')}
                        className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-orange-500/10 text-orange-500 hover:bg-orange-500/20 border border-orange-500/20 cursor-pointer"
                        title={t.database.policy.authIdHint}
                      >
                        @auth.id
                      </button>
                      <button
                        type="button"
                        onClick={() => handleConditionChange(idx, 'value', '@auth.org_id')}
                        className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-purple-500/10 text-purple-500 hover:bg-purple-500/20 border border-purple-500/20 cursor-pointer"
                        title={t.database.policy.authOrgIdHint}
                      >
                        @auth.org_id
                      </button>
                    </div>
                  </div>

                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={() => handleRemoveCondition(idx)}
                    className="size-7 text-muted-foreground hover:text-destructive cursor-pointer shrink-0"
                    title={t.database.policy.removeCondition}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              ))}
            </div>

            <p className="text-[11px] text-muted-foreground">
              {t.database.policy.conditionBuilderHint}
            </p>
          </div>
        )}

        {/* Save Button */}
        <div className="flex justify-end pt-3">
          <Button
            onClick={handleSave}
            disabled={isSaving}
            className="h-8.5 px-4 text-xs gap-1.5 cursor-pointer bg-primary hover:bg-primary/90 text-primary-foreground shadow-xs"
          >
            <Save className="size-3.5" />
            <span>{isSaving ? t.database.policy.saving : t.database.policy.savePolicies}</span>
          </Button>
        </div>
      </div>
    </div>
  );
};

