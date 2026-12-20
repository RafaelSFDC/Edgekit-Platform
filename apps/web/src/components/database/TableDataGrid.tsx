import React, { useState, useMemo } from 'react';
import {
  Plus,
  RefreshCw,
  Search,
  Pencil,
  Trash2,
  Table as TableIcon,
  AlertCircle,
  Copy,
  Check,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
} from '@/components/ui/table';
import {
  Empty,
  EmptyHeader,
  EmptyTitle,
  EmptyDescription,
  EmptyMedia,
} from '@/components/ui/empty';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { toast } from 'sonner';
import { useI18n, formatMessage } from '@/i18n/context';

interface TableDataGridProps {
  tableName: string;
  rows: Record<string, any>[];
  isLoading: boolean;
  onRefresh: () => void;
  isSystemTable: boolean;
  onInsertRow: (record: Record<string, any>) => Promise<void>;
  onUpdateRow: (id: string, record: Record<string, any>) => Promise<void>;
  onDeleteRow: (id: string) => Promise<void>;
}

export const TableDataGrid: React.FC<TableDataGridProps> = ({
  tableName,
  rows,
  isLoading,
  onRefresh,
  isSystemTable,
  onInsertRow,
  onUpdateRow,
  onDeleteRow,
}) => {
  const { t } = useI18n();
  const [searchTerm, setSearchTerm] = useState('');
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [newRowJson, setNewRowJson] = useState(t.database.grid.newRowTemplate);

  const [isEditOpen, setIsEditOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editRowJson, setEditRowJson] = useState('{}');

  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [copiedCell, setCopiedCell] = useState<string | null>(null);

  const columns = useMemo(() => {
    if (rows.length === 0) return [];
    return Object.keys(rows[0]);
  }, [rows]);

  const filteredRows = useMemo(() => {
    if (!searchTerm.trim()) return rows;
    const term = searchTerm.toLowerCase();
    return rows.filter((r) =>
      Object.values(r).some((v) => String(v).toLowerCase().includes(term)),
    );
  }, [rows, searchTerm]);

  const handleCopyCell = (val: any, cellKey: string) => {
    const text = typeof val === 'object' ? JSON.stringify(val) : String(val ?? '');
    navigator.clipboard.writeText(text);
    setCopiedCell(cellKey);
    setTimeout(() => setCopiedCell(null), 1500);
  };

  const handleOpenEdit = (row: Record<string, any>) => {
    const id = row.id;
    if (id === undefined || id === null) {
      toast.error(t.database.grid.missingIdColumn);
      return;
    }
    setEditingId(String(id));
    const clone = { ...row };
    delete clone.id;
    setEditRowJson(JSON.stringify(clone, null, 2));
    setIsEditOpen(true);
  };

  const submitInsert = async () => {
    try {
      const parsed = JSON.parse(newRowJson);
      await onInsertRow(parsed);
      setIsAddOpen(false);
      setNewRowJson(t.database.grid.newRowTemplate);
      toast.success(t.database.grid.rowInserted);
    } catch (err: any) {
      toast.error(err.message || t.database.grid.invalidJson);
    }
  };

  const submitUpdate = async () => {
    if (!editingId) return;
    try {
      const parsed = JSON.parse(editRowJson);
      await onUpdateRow(editingId, parsed);
      setIsEditOpen(false);
      setEditingId(null);
      toast.success(t.database.grid.rowUpdated);
    } catch (err: any) {
      toast.error(err.message || t.database.grid.updateRowFailed);
    }
  };

  const submitDelete = async () => {
    if (!deletingId) return;
    try {
      await onDeleteRow(deletingId);
      setDeletingId(null);
      toast.success(t.database.grid.rowDeleted);
    } catch (err: any) {
      toast.error(err.message || t.database.grid.deleteRowFailed);
    }
  };

  return (
    <div className="flex flex-col h-full space-y-3">
      {/* Action Toolbar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5">
        <div className="relative flex-1 max-w-sm">
          <Search className="absolute left-2.5 top-2.5 size-3.5 text-muted-foreground pointer-events-none" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder={t.database.grid.searchRecords}
            aria-label={t.database.grid.searchRecords}
            className="w-full h-8 pl-8 pr-2.5 rounded-lg bg-muted/40 border border-border/70 text-xs text-foreground placeholder:text-muted-foreground focus:outline-hidden focus:ring-1 focus:ring-primary"
          />
        </div>

        <div className="flex items-center gap-1.5 self-end sm:self-auto">
          <Button
            variant="outline"
            size="sm"
            onClick={onRefresh}
            className="h-8 text-xs px-2.5 gap-1.5 cursor-pointer text-muted-foreground hover:text-foreground"
            title={t.database.grid.refreshRecords}
          >
            <RefreshCw className={`size-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>{t.database.grid.refresh}</span>
          </Button>

          {!isSystemTable && (
            <Button
              size="sm"
              onClick={() => setIsAddOpen(true)}
              className="h-8 text-xs px-3 gap-1.5 cursor-pointer bg-primary hover:bg-primary/90 text-primary-foreground shadow-xs"
            >
              <Plus className="size-3.5" />
              <span>{t.database.grid.insertRow}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Data Table */}
      <div className="flex-1 min-h-[300px] border border-border/70 rounded-xl overflow-hidden bg-card/40 flex flex-col">
        {isLoading ? (
          <div className="flex-1 flex items-center justify-center text-xs text-muted-foreground gap-2">
            <RefreshCw className="size-4 animate-spin text-primary" />
            <span>{formatMessage(t.database.grid.loadingTableData, { table: tableName })}</span>
          </div>
        ) : filteredRows.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <TableIcon className="size-4" />
                </EmptyMedia>
                <EmptyTitle>
                  {rows.length === 0
                    ? t.database.grid.emptyTableTitle
                    : t.database.grid.noSearchResults}
                </EmptyTitle>
                <EmptyDescription>
                  {rows.length === 0
                    ? formatMessage(t.database.grid.emptyTableDescription, { table: tableName })
                    : t.database.grid.tryChangingSearch}
                </EmptyDescription>
              </EmptyHeader>
              {rows.length === 0 && !isSystemTable && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setIsAddOpen(true)}
                  className="mt-2 text-xs h-8 gap-1.5 cursor-pointer"
                >
                  <Plus className="size-3.5" />
                  <span>{t.database.grid.addFirstRecord}</span>
                </Button>
              )}
            </Empty>
          </div>
        ) : (
          <div className="flex-1 overflow-auto">
            <Table className="text-xs border-collapse">
              <TableHeader className="bg-muted/60 sticky top-0 z-10 border-b border-border/70 backdrop-blur-xs">
                <TableRow>
                  {columns.map((col) => (
                    <TableHead
                      key={col}
                      className="px-3 py-2 text-[11px] font-semibold text-muted-foreground tracking-wider uppercase whitespace-nowrap h-auto"
                    >
                      {col}
                    </TableHead>
                  ))}
                  <TableHead className="px-3 py-2 text-[11px] font-semibold text-muted-foreground tracking-wider uppercase text-right w-24 h-auto">
                    {t.database.grid.actions}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="divide-y divide-border/50">
                {filteredRows.map((row, rIdx) => {
                  const rowId = row.id !== undefined ? String(row.id) : null;
                  return (
                    <TableRow
                      key={rowId ?? rIdx}
                      className="hover:bg-muted/40 transition-colors group"
                    >
                      {columns.map((col) => {
                        const val = row[col];
                        const cellKey = `${rIdx}_${col}`;
                        const displayVal =
                          val === null ? (
                            <span className="text-muted-foreground italic font-mono text-[10px]">
                              NULL
                            </span>
                          ) : typeof val === 'boolean' ? (
                            <Badge
                              variant="secondary"
                              className={`text-[10px] font-mono ${
                                val ? 'text-emerald-500 bg-emerald-500/10' : 'text-rose-500 bg-rose-500/10'
                              }`}
                            >
                              {val ? 'TRUE' : 'FALSE'}
                            </Badge>
                          ) : typeof val === 'object' ? (
                            <span className="font-mono text-[11px] text-muted-foreground truncate max-w-[200px] block">
                              {JSON.stringify(val)}
                            </span>
                          ) : (
                            <span className="truncate max-w-[260px] block text-foreground">
                              {String(val)}
                            </span>
                          );

                        return (
                          <TableCell
                            key={col}
                            tabIndex={0}
                            onClick={() => handleCopyCell(val, cellKey)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                handleCopyCell(val, cellKey);
                              }
                            }}
                            title={t.database.grid.copyHint}
                            aria-label={formatMessage(t.database.grid.copyColumnValue, { column: col })}
                            className="px-3 py-2 cursor-pointer font-mono text-[11px] relative group/cell focus:outline-none focus-visible:ring-1 focus-visible:ring-primary"
                          >
                            <div className="flex items-center justify-between gap-1">
                              {displayVal}
                              <span className="opacity-0 group-hover/cell:opacity-100 group-focus-within/cell:opacity-100 transition-opacity ml-1">
                                {copiedCell === cellKey ? (
                                  <Check className="size-3 text-emerald-500" />
                                ) : (
                                  <Copy className="size-3 text-muted-foreground/60 hover:text-foreground" />
                                )}
                              </span>
                            </div>
                          </TableCell>
                        );
                      })}
                      <TableCell className="px-3 py-2 text-right whitespace-nowrap">
                        <div className="flex items-center justify-end gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity">
                          {rowId && !isSystemTable && (
                            <>
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => handleOpenEdit(row)}
                                className="size-6 text-muted-foreground hover:text-foreground cursor-pointer"
                                title={t.database.grid.editRecord}
                              >
                                <Pencil className="size-3" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => setDeletingId(rowId)}
                                className="size-6 text-muted-foreground hover:text-destructive cursor-pointer"
                                title={t.database.grid.deleteRecord}
                              >
                                <Trash2 className="size-3" />
                              </Button>
                            </>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}

        {/* Footer with Row Count */}
        <div className="px-3 py-2 border-t border-border/70 bg-card/60 flex items-center justify-between text-xs text-muted-foreground">
          <span>
            {t.database.grid.showing} <strong>{filteredRows.length}</strong> {t.database.grid.of}{' '}
            <strong>{rows.length}</strong> {t.database.grid.records}
          </span>
          {searchTerm && (
            <button
              onClick={() => setSearchTerm('')}
              className="text-[11px] text-primary hover:underline cursor-pointer"
            >
              {t.database.grid.clearFilter}
            </button>
          )}
        </div>
      </div>

      {/* Inserir Registro Dialog */}
      <Dialog open={isAddOpen} onOpenChange={setIsAddOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {formatMessage(t.database.grid.insertRowDialogTitle, { table: tableName })}
            </DialogTitle>
            <DialogDescription>{t.database.grid.insertRowDialogDescription}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-2">
            <textarea
              value={newRowJson}
              onChange={(e) => setNewRowJson(e.target.value)}
              rows={8}
              className="w-full rounded-lg bg-muted/50 border border-border/70 p-3 font-mono text-xs text-foreground focus:outline-hidden focus:ring-1 focus:ring-primary leading-relaxed"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsAddOpen(false)}>
              {t.database.grid.cancel}
            </Button>
            <Button onClick={submitInsert}>{t.database.grid.insertRecord}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Editar Registro Dialog */}
      <Dialog open={isEditOpen} onOpenChange={setIsEditOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {formatMessage(t.database.grid.editRowDialogTitle, { id: editingId ?? '' })}
            </DialogTitle>
            <DialogDescription>{t.database.grid.editRowDialogDescription}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-2">
            <textarea
              value={editRowJson}
              onChange={(e) => setEditRowJson(e.target.value)}
              rows={8}
              className="w-full rounded-lg bg-muted/50 border border-border/70 p-3 font-mono text-xs text-foreground focus:outline-hidden focus:ring-1 focus:ring-primary leading-relaxed"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsEditOpen(false)}>
              {t.database.grid.cancel}
            </Button>
            <Button onClick={submitUpdate}>{t.database.grid.saveChanges}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Confirmar Exclusão Dialog */}
      <Dialog open={Boolean(deletingId)} onOpenChange={(open) => !open && setDeletingId(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <div className="flex items-center gap-2 text-destructive">
              <AlertCircle className="size-5" />
              <DialogTitle>{t.database.grid.deleteRowDialogTitle}</DialogTitle>
            </div>
            <DialogDescription>
              {t.database.grid.deleteRowDialogDescPrefix} <strong>#{deletingId}</strong>{' '}
              {formatMessage(t.database.grid.deleteRowDialogDescSuffix, { table: tableName })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setDeletingId(null)}>
              {t.database.grid.cancel}
            </Button>
            <Button variant="destructive" onClick={submitDelete}>
              {t.database.grid.confirmDelete}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
