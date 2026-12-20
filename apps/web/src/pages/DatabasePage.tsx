import React, { useEffect, useState } from 'react';
import { Table, Sparkles, Shield, Lock } from 'lucide-react';
import { useI18n, formatMessage } from '../i18n/context';
import {
  useTablesQuery,
  useTableRowsQuery,
  useDeleteTableRowMutation,
  useUpdateTableRowMutation,
  useTablePolicyQuery,
  useUpdateTablePolicyMutation,
  useInsertTableRowMutation,
  useCreateTableMutation,
  useDropTableMutation,
} from '../hooks/api/use-database';
import { usePublicConfigQuery } from '../hooks/api/use-auth';
import { PageLayout } from '../components/layout/PageLayout';
import { PageHeader } from '@/components/ui/page-header';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { TableListSidebar } from '../components/database/TableListSidebar';
import { TableDataGrid } from '../components/database/TableDataGrid';
import { TablePolicyTab } from '../components/database/TablePolicyTab';
import { TableApiSnippets } from '../components/database/TableApiSnippets';
import { QueryBuilderTab } from '../components/database/QueryBuilderTab';
import { CreateTableDialog } from '../components/database/CreateTableDialog';
import { DropTableDialog } from '../components/database/DropTableDialog';
import { QueryError } from '../components/common/QueryError';
import type { TablePolicy } from '../types';

const SYSTEM_TABLES = new Set([
  '_ek_admins',
  '_ek_admin_sessions',
  '_ek_admin_invites',
  '_ek_api_keys',
  '_ek_table_policies',
  '_ek_storage_buckets',
  '_ek_storage_objects',
  '_ek_webhooks',
  '_ek_audit_logs',
  '_ek_settings',
  'users',
  'sessions',
  'accounts',
  'verifications',
  'organizations',
  'members',
  'invitations',
  'two_factors',
  'passkeys',
  'jwks',
  '_ek_migrations',
  '__d1_migrations',
  'drizzle_migrations',
  'sqlite_master',
  'sqlite_sequence',
]);

export const DatabasePage: React.FC = () => {
  const { t } = useI18n();
  const [activeMainTab, setActiveMainTab] = useState<'explorer' | 'query-builder'>('explorer');
  const [tableSubTab, setTableSubTab] = useState<'data' | 'rls' | 'api'>('data');
  const [selectedTable, setSelectedTable] = useState<string>('');
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(50);

  // Modals
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [droppingTableName, setDroppingTableName] = useState<string | null>(null);

  // Queries
  const {
    data: tables = [],
    refetch: refetchTables,
    isLoading: _loadingTables,
    isError: tablesError,
  } = useTablesQuery();
  const currentTable = selectedTable || (tables.length > 0 ? tables[0].name : '');
  const {
    data: rowsPage,
    refetch: refetchRows,
    isLoading: loadingRows,
    isError: rowsError,
  } = useTableRowsQuery(currentTable, pageSize, page * pageSize);
  const rows = rowsPage?.rows ?? [];
  const hasMore = rowsPage?.meta?.hasMore ?? false;
  const { data: publicConfig } = usePublicConfigQuery();
  const {
    data: rawPolicy,
    refetch: refetchPolicy,
    isLoading: loadingPolicy,
    isError: policyLoadFailed,
  } = useTablePolicyQuery(currentTable);

  // Se a página atual ficou fora de alcance (ex: linhas excluídas), volta para a última válida
  useEffect(() => {
    const total = rowsPage?.meta?.total;
    if (typeof total === 'number' && page > 0 && page * pageSize >= total) {
      setPage(Math.max(0, Math.ceil(total / pageSize) - 1));
    }
  }, [rowsPage, page, pageSize]);

  // Mutations
  const deleteRowMutation = useDeleteTableRowMutation();
  const updateRowMutation = useUpdateTableRowMutation();
  const insertRowMutation = useInsertTableRowMutation();
  const createTableMutation = useCreateTableMutation();
  const dropTableMutation = useDropTableMutation();
  const updatePolicyMutation = useUpdateTablePolicyMutation();

  const isCurrentSystemTable = SYSTEM_TABLES.has(currentTable.toLowerCase());

  const handleSelectTable = (name: string) => {
    setSelectedTable(name);
    setTableSubTab('data');
    setPage(0);
  };

  const handleInsertRow = async (record: Record<string, any>) => {
    await insertRowMutation.mutateAsync({ table: currentTable, record });
    refetchRows();
  };

  const handleUpdateRow = async (id: string, record: Record<string, any>) => {
    await updateRowMutation.mutateAsync({ table: currentTable, id, record });
    refetchRows();
  };

  const handleDeleteRow = async (id: string) => {
    await deleteRowMutation.mutateAsync({ table: currentTable, id });
    refetchRows();
  };

  const handleSavePolicy = async (policy: Partial<TablePolicy>) => {
    await updatePolicyMutation.mutateAsync({
      table: currentTable,
      policy,
    });
    refetchPolicy();
  };

  const handleCreateTable = async (params: {
    name: string;
    columns: Array<{ name: string; type: string; primaryKey: boolean; notNull: boolean }>;
  }) => {
    await createTableMutation.mutateAsync(params);
    refetchTables();
    setSelectedTable(params.name);
    setPage(0);
  };

  const handleDropTable = async (name: string) => {
    // Troca a seleção ANTES do drop: o onSuccess da mutação limpa o cache de
    // linhas/política e a tabela não pode continuar montada (refetch em erro).
    const wasSelected = currentTable === name;
    const nextTable = tables.find((tbl) => tbl.name !== name)?.name ?? '';
    if (wasSelected) setSelectedTable(nextTable);

    try {
      await dropTableMutation.mutateAsync(name);
    } catch (error) {
      if (wasSelected) setSelectedTable(name);
      throw error;
    }

    refetchTables();
    setPage(0);
  };

  return (
    <PageLayout>
      <PageHeader
        title={t.database.title}
        description={t.database.subtitle}
        actions={
          <div className="flex items-center gap-1.5 bg-muted/60 p-1 rounded-xl border border-border/70">
            <Button
              variant={activeMainTab === 'explorer' ? 'default' : 'ghost'}
              size="sm"
              onClick={() => setActiveMainTab('explorer')}
              className="text-xs h-7.5 cursor-pointer gap-1.5"
            >
              <Table className="size-3.5" />
              <span>{t.database.dataExplorer}</span>
            </Button>
            <Button
              variant={activeMainTab === 'query-builder' ? 'default' : 'ghost'}
              size="sm"
              onClick={() => setActiveMainTab('query-builder')}
              className="text-xs h-7.5 cursor-pointer gap-1.5"
            >
              <Sparkles className="size-3.5 text-orange-400" />
              <span>{t.database.page.queryBuilderTab}</span>
            </Button>
          </div>
        }
      />

      {activeMainTab === 'explorer' ? (
        <div className="grid grid-cols-1 md:grid-cols-4 gap-5 h-[calc(100vh-210px)] min-h-[550px]">
          {/* Barra Lateral de Tabelas */}
          <div className="md:col-span-1 h-full">
            <TableListSidebar
              tables={tables}
              selectedTable={currentTable}
              onSelectTable={handleSelectTable}
              onOpenCreate={() => setIsCreateOpen(true)}
              onOpenDrop={(name) => setDroppingTableName(name)}
              isSystemTable={(name) => SYSTEM_TABLES.has(name.toLowerCase())}
            />
          </div>

          {/* Painel de Visualização e Configuração da Tabela Selecionada */}
          <div className="md:col-span-3 h-full flex flex-col bg-card/40 border border-border/70 rounded-xl overflow-hidden shadow-xs">
            {/* Header da Tabela Selecionada */}
            <div className="p-3.5 border-b border-border/70 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 bg-card/60">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-foreground font-mono">
                  {currentTable || t.database.page.noTableSelected}
                </span>
                <Badge variant="outline" className="text-xs font-mono">
                  {rows.length} {t.database.rowsCount}
                </Badge>
                {isCurrentSystemTable ? (
                  <Badge variant="outline" className="text-[10px] text-muted-foreground gap-1">
                    <Shield className="size-2.5" />
                    {t.database.page.protectedSystem}
                  </Badge>
                ) : (
                  rawPolicy && (
                    <Badge
                      variant={rawPolicy.rlsEnabled ? 'default' : 'secondary'}
                      className="text-[10px] gap-1"
                    >
                      <Lock className="size-2.5" />
                      {rawPolicy.rlsEnabled ? t.database.page.rlsActive : t.database.page.rlsDisabled}
                    </Badge>
                  )
                )}
              </div>

              {/* Paginação de registros */}
              <div className="flex items-center gap-1.5">
                <select
                  aria-label={t.database.page.rowsPerPage}
                  value={pageSize}
                  onChange={(e) => {
                    setPageSize(Number(e.target.value));
                    setPage(0);
                  }}
                  className="h-7 rounded-md bg-muted/60 border border-border/70 px-1.5 text-xs text-foreground"
                >
                  {[25, 50, 100, 250].map((size) => (
                    <option key={size} value={size}>
                      {formatMessage(t.database.page.rowsOption, { count: size })}
                    </option>
                  ))}
                </select>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-2 text-xs cursor-pointer"
                  disabled={page === 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                >
                  {t.database.page.previous}
                </Button>
                <span className="text-xs text-muted-foreground whitespace-nowrap">
                  {formatMessage(t.database.page.pageLabel, { page: page + 1 })}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-2 text-xs cursor-pointer"
                  disabled={!hasMore}
                  onClick={() => setPage((p) => p + 1)}
                >
                  {t.database.page.next}
                </Button>
              </div>

              {/* Sub-abas da Tabela */}
              <div className="flex items-center gap-1 bg-muted/60 p-1 rounded-lg border border-border/70 self-stretch sm:self-auto justify-end">
                <Button
                  variant={tableSubTab === 'data' ? 'default' : 'ghost'}
                  size="sm"
                  onClick={() => setTableSubTab('data')}
                  className="h-7 px-2.5 text-xs cursor-pointer gap-1.5"
                >
                  <Table className="size-3.5" />
                  <span>{t.database.page.dataTab}</span>
                </Button>
                {!isCurrentSystemTable && (
                  <Button
                    variant={tableSubTab === 'rls' ? 'default' : 'ghost'}
                    size="sm"
                    onClick={() => setTableSubTab('rls')}
                    className="h-7 px-2.5 text-xs cursor-pointer gap-1.5"
                  >
                    <Shield className="size-3.5" />
                    <span>{t.database.page.policiesTab}</span>
                  </Button>
                )}
                <Button
                  variant={tableSubTab === 'api' ? 'default' : 'ghost'}
                  size="sm"
                  onClick={() => setTableSubTab('api')}
                  className="h-7 px-2.5 text-xs cursor-pointer gap-1.5"
                >
                  <span>{t.database.page.apiTab}</span>
                </Button>
              </div>
            </div>

            {/* Conteúdo da Sub-aba */}
            <div className="flex-1 p-4 overflow-y-auto">
              {tablesError ? (
                <QueryError onRetry={() => refetchTables()} />
              ) : !currentTable ? (
                <div className="flex flex-col items-center justify-center h-full text-center p-8">
                  <p className="text-sm font-medium text-muted-foreground">
                    {t.database.page.selectTableHint}
                  </p>
                </div>
              ) : tableSubTab === 'data' ? (
                rowsError ? (
                  <QueryError onRetry={() => refetchRows()} />
                ) : (
                  <TableDataGrid
                    tableName={currentTable}
                    rows={rows}
                    isLoading={loadingRows}
                    onRefresh={refetchRows}
                    isSystemTable={isCurrentSystemTable}
                    onInsertRow={handleInsertRow}
                    onUpdateRow={handleUpdateRow}
                    onDeleteRow={handleDeleteRow}
                  />
                )
              ) : tableSubTab === 'rls' ? (
                policyLoadFailed ? (
                  <div className="flex flex-col items-center justify-center gap-3 h-full text-center p-8">
                    <p className="text-sm font-medium text-destructive max-w-md">
                      {t.database.policy.loadPolicyFailed}
                    </p>
                    <Button
                      variant="outline"
                      size="sm"
                      className="text-xs cursor-pointer"
                      onClick={() => refetchPolicy()}
                    >
                      {t.errorBoundary.retry}
                    </Button>
                  </div>
                ) : loadingPolicy ? (
                  <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
                    {t.common.loading}
                  </div>
                ) : (
                  <TablePolicyTab
                    tableName={currentTable}
                    initialPolicy={rawPolicy}
                    isSystemTable={isCurrentSystemTable}
                    onSavePolicy={handleSavePolicy}
                  />
                )
              ) : (
                <TableApiSnippets
                  tableName={currentTable}
                  anonKey={publicConfig?.anonKey ?? undefined}
                />
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="h-[calc(100vh-210px)] min-h-[550px]">
          <QueryBuilderTab
            tables={tables}
            selectedTable={currentTable}
            onSelectTable={handleSelectTable}
            availableColumns={rows.length > 0 ? Object.keys(rows[0]) : ['id']}
          />
        </div>
      )}

      {/* Modals de Criação e Remoção de Tabela */}
      <CreateTableDialog
        open={isCreateOpen}
        onOpenChange={setIsCreateOpen}
        availableTables={tables.map((tbl) => tbl.name)}
        onCreateTable={handleCreateTable}
      />

      <DropTableDialog
        tableName={droppingTableName}
        onClose={() => setDroppingTableName(null)}
        onConfirmDrop={handleDropTable}
      />
    </PageLayout>
  );
};

