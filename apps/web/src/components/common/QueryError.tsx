import React from 'react';
import { AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/i18n/context';

interface QueryErrorProps {
  message?: string;
  onRetry?: () => void;
  className?: string;
}

/**
 * Estado de erro padrão para queries: sem isso uma falha de rede renderiza
 * como lista vazia ou métrica zerada, escondendo o problema do usuário.
 */
export const QueryError: React.FC<QueryErrorProps> = ({ message, onRetry, className }) => {
  const { t } = useI18n();
  return (
    <div
      role="alert"
      className={`flex flex-col items-center justify-center gap-2 rounded-xl border border-destructive/30 bg-destructive/5 p-6 text-center ${className ?? ''}`}
    >
      <AlertTriangle className="size-5 text-destructive" />
      <p className="text-xs font-medium text-destructive max-w-md">{message ?? t.common.loadFailed}</p>
      {onRetry && (
        <Button variant="outline" size="sm" className="text-xs cursor-pointer" onClick={onRetry}>
          {t.errorBoundary.retry}
        </Button>
      )}
    </div>
  );
};
