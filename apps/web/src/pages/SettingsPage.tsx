import React, { useState, useEffect } from 'react';
import {
  Key,
  ShieldAlert,
  Copy,
  Check,
  ExternalLink,
  BookOpen,
  Globe,
  Shield,
  Plus,
  Trash2,
  Lock,
  ScrollText,
  RefreshCw,
} from 'lucide-react';
import { useI18n } from '../i18n/context';
import { usePlatformKeysQuery, usePublicConfigQuery } from '../hooks/api/use-auth';
import { useSecuritySettingsQuery, useUpdateSecuritySettingsMutation, useAuditLogsQuery } from '../hooks/api/use-security';
import { PageLayout } from '../components/layout/PageLayout';
import { PageHeader } from '@/components/ui/page-header';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { QueryError } from '../components/common/QueryError';
import { toast } from 'sonner';

export const SettingsPage: React.FC = () => {
  const { t } = useI18n();
  const { data: keys = [], isLoading } = usePlatformKeysQuery();
  const { data: publicConfig, isLoading: isLoadingPublicConfig } = usePublicConfigQuery();
  const { data: securitySettings, isError: isSecurityError } = useSecuritySettingsQuery();
  const updateSecurityMutation = useUpdateSecuritySettingsMutation();
  const {
    data: auditLogs,
    isLoading: isAuditLoading,
    isFetching: isAuditFetching,
    isError: isAuditError,
    refetch: refetchAuditLogs,
  } = useAuditLogsQuery(25);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // A anon key é pública e vem da configuração pública; nunca inventamos um valor.
  const displayAnonKey = publicConfig?.anonKey ?? null;

  // Security Form State
  const [allowedOrigins, setAllowedOrigins] = useState<string[]>([]);
  const [newOrigin, setNewOrigin] = useState('');
  const [allowedIps, setAllowedIps] = useState<string[]>([]);
  const [newIp, setNewIp] = useState('');
  const [blockExternalLocalhost, setBlockExternalLocalhost] = useState(true);

  useEffect(() => {
    if (securitySettings) {
      setAllowedOrigins(securitySettings.allowedOrigins || []);
      setAllowedIps(securitySettings.allowedIps || []);
      setBlockExternalLocalhost(securitySettings.blockExternalLocalhost ?? true);
    }
  }, [securitySettings]);

  const copyToClipboard = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(id);
    toast.success(t.settings.copied);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  const handleAddOrigin = () => {
    const clean = newOrigin.trim();
    if (!clean) return;
    if (allowedOrigins.includes(clean)) {
      toast.error(t.settings.alreadyExistsOrigin);
      return;
    }
    setAllowedOrigins([...allowedOrigins, clean]);
    setNewOrigin('');
  };

  const handleRemoveOrigin = (origin: string) => {
    setAllowedOrigins(allowedOrigins.filter((o) => o !== origin));
  };

  const handleAddIp = () => {
    const clean = newIp.trim();
    if (!clean) return;
    if (allowedIps.includes(clean)) {
      toast.error(t.settings.alreadyExistsIp);
      return;
    }
    setAllowedIps([...allowedIps, clean]);
    setNewIp('');
  };

  const handleRemoveIp = (ip: string) => {
    setAllowedIps(allowedIps.filter((i) => i !== ip));
  };

  const handleSaveSecurity = async () => {
    try {
      await updateSecurityMutation.mutateAsync({
        allowedOrigins,
        allowedIps,
        blockExternalLocalhost,
      });
      toast.success(t.settings.saved);
    } catch (err: any) {
      toast.error(err.message || t.settings.saveFailed);
    }
  };

  return (
    <PageLayout>
      <PageHeader
        title={t.settings.title}
        description={t.settings.subtitle}
      />

      <div className="space-y-6">
        {/* Card: Chave Pública Anon */}
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Key className="size-4 text-emerald-500" />
                <CardTitle className="text-base">{t.settings.anonKey}</CardTitle>
              </div>
              <Badge variant="outline" className="text-xs">{t.settings.frontendSafeBadge}</Badge>
            </div>
            <CardDescription className="text-xs">
              {t.settings.anonDescription}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex items-center gap-2 bg-muted/60 p-2.5 rounded-xl border border-border">
              <code className="text-xs font-mono text-foreground flex-1 truncate">
                {isLoadingPublicConfig ? '...' : displayAnonKey ?? t.settings.notConfigured}
              </code>
              <Button
                variant="outline"
                size="sm"
                onClick={() => displayAnonKey && copyToClipboard(displayAnonKey, 'anon')}
                disabled={!displayAnonKey}
                className="gap-1.5 text-xs h-7 shrink-0"
              >
                {copiedKey === 'anon' ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
                <span>{copiedKey === 'anon' ? t.settings.copied : t.settings.copy}</span>
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* Card: Chave de Administração (Service Role Key) */}
        <Card className="border-amber-500/30">
          <CardHeader>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldAlert className="size-4 text-amber-500" />
                <CardTitle className="text-base">{t.settings.serviceRoleKey}</CardTitle>
              </div>
              <Badge variant="destructive" className="text-[10px]">{t.settings.restrictedBadge}</Badge>
            </div>
            <CardDescription className="text-xs">
              {t.settings.serviceRoleDescription}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex items-center gap-2 bg-muted/60 p-2.5 rounded-xl border border-border">
              <code className="text-xs font-mono text-foreground flex-1 truncate">
                {isLoading ? '...' : t.settings.serviceRoleHidden}
              </code>
            </div>

            {/* Metadados das chaves ativas (a API retorna apenas prefixo e tipo) */}
            <div className="mt-3 space-y-1.5">
              {keys.map((key) => (
                <div
                  key={key.id}
                  className="flex items-center justify-between gap-2 text-[11px] font-mono text-muted-foreground border border-border/60 rounded-lg px-2.5 py-1.5"
                >
                  <span className="truncate">{key.name}</span>
                  <span className="flex items-center gap-2 shrink-0">
                    <Badge variant="outline" className="text-[10px]">{key.type}</Badge>
                    <span>{key.keyPrefix}…</span>
                  </span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>

        {/* Card: Segurança de Acesso, CORS & Whitelist de IPs */}
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Shield className="size-4 text-primary" />
                <CardTitle className="text-base">{t.settings.securityTitle}</CardTitle>
              </div>
              <Badge variant="outline" className="text-xs">{t.settings.networkBadge}</Badge>
            </div>
            <CardDescription className="text-xs">
              {t.settings.securityDescription}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            {isSecurityError && (
              <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {t.settings.loadError}
              </div>
            )}
            {/* Origens CORS */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label htmlFor="cors-origin-input" className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                  <Globe className="size-3.5 text-sky-500" />
                  {t.settings.corsLabel}
                </label>
                <span className="text-[11px] text-muted-foreground">
                  {t.settings.corsHint}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <input
                  id="cors-origin-input"
                  type="text"
                  placeholder={t.settings.corsPlaceholder}
                  value={newOrigin}
                  onChange={(e) => setNewOrigin(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleAddOrigin()}
                  className="bg-background border border-border rounded-md px-3 py-1.5 text-xs font-mono text-foreground flex-1"
                />
                <Button
                  size="sm"
                  variant="outline"
                  onClick={handleAddOrigin}
                  className="h-8 text-xs gap-1 cursor-pointer"
                >
                  <Plus className="size-3" />
                  <span>{t.settings.addOrigin}</span>
                </Button>
              </div>

              <div className="flex flex-wrap gap-1.5 pt-1">
                {allowedOrigins.length === 0 ? (
                  <span className="text-[11px] text-muted-foreground italic">
                    {t.settings.noOrigins}
                  </span>
                ) : (
                  allowedOrigins.map((org) => (
                    <Badge
                      key={org}
                      variant="secondary"
                      className="text-xs font-mono py-1 px-2 gap-1.5 flex items-center"
                    >
                      <span>{org}</span>
                      <button
                        onClick={() => handleRemoveOrigin(org)}
                        className="text-muted-foreground hover:text-destructive cursor-pointer ml-1"
                      >
                        <Trash2 className="size-3" />
                      </button>
                    </Badge>
                  ))
                )}
              </div>
            </div>

            {/* Whitelist de IPs */}
            <div className="space-y-2 pt-2 border-t border-border/60">
              <div className="flex items-center justify-between">
                <label htmlFor="ip-whitelist-input" className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                  <Lock className="size-3.5 text-emerald-500" />
                  {t.settings.ipLabel}
                </label>
                <span className="text-[11px] text-muted-foreground">
                  {t.settings.ipHint}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <input
                  id="ip-whitelist-input"
                  type="text"
                  placeholder={t.settings.ipPlaceholder}
                  value={newIp}
                  onChange={(e) => setNewIp(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleAddIp()}
                  className="bg-background border border-border rounded-md px-3 py-1.5 text-xs font-mono text-foreground flex-1"
                />
                <Button
                  size="sm"
                  variant="outline"
                  onClick={handleAddIp}
                  className="h-8 text-xs gap-1 cursor-pointer"
                >
                  <Plus className="size-3" />
                  <span>{t.settings.addIp}</span>
                </Button>
              </div>

              <div className="flex flex-wrap gap-1.5 pt-1">
                {allowedIps.length === 0 ? (
                  <span className="text-[11px] text-muted-foreground italic">
                    {t.settings.noIps}
                  </span>
                ) : (
                  allowedIps.map((ip) => (
                    <Badge
                      key={ip}
                      variant="secondary"
                      className="text-xs font-mono py-1 px-2 gap-1.5 flex items-center"
                    >
                      <span>{ip}</span>
                      <button
                        onClick={() => handleRemoveIp(ip)}
                        className="text-muted-foreground hover:text-destructive cursor-pointer ml-1"
                      >
                        <Trash2 className="size-3" />
                      </button>
                    </Badge>
                  ))
                )}
              </div>
            </div>

            {/* Proteção contra localhost externo */}
            <div className="pt-2 border-t border-border/60 flex items-center justify-between">
              <div>
                <span className="text-xs font-medium text-foreground block">
                  {t.settings.blockLocalhostLabel}
                </span>
                <span className="text-[11px] text-muted-foreground block">
                  {t.settings.blockLocalhostHint}
                </span>
              </div>
              <Switch
                id="block-external-localhost"
                checked={blockExternalLocalhost}
                onCheckedChange={(checked) => setBlockExternalLocalhost(checked)}
                aria-label={t.settings.blockLocalhostAria}
              />
            </div>

            <div className="flex justify-end pt-2">
              <Button
                onClick={handleSaveSecurity}
                disabled={updateSecurityMutation.isPending || !securitySettings}
                className="gap-1.5 text-xs cursor-pointer"
              >
                <Check className="size-3.5" />
                <span>{updateSecurityMutation.isPending ? t.settings.saving : t.settings.saveSecurity}</span>
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* Card: Trilha de auditoria */}
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ScrollText className="size-4 text-primary" />
                <CardTitle className="text-base">{t.settings.auditTitle}</CardTitle>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => refetchAuditLogs()}
                disabled={isAuditFetching}
                className="text-xs gap-1.5 cursor-pointer"
              >
                <RefreshCw className={`size-3.5 ${isAuditFetching ? 'animate-spin' : ''}`} />
                <span>{t.settings.auditRefresh}</span>
              </Button>
            </div>
            <CardDescription className="text-xs">{t.settings.auditDescription}</CardDescription>
          </CardHeader>
          <CardContent>
            {isAuditError ? (
              <QueryError onRetry={() => refetchAuditLogs()} />
            ) : isAuditLoading ? (
              <div className="py-6 text-center text-xs text-muted-foreground">
                {t.settings.auditLoading}
              </div>
            ) : !auditLogs || auditLogs.logs.length === 0 ? (
              <div className="py-6 text-center text-xs text-muted-foreground">
                {t.settings.auditEmpty}
              </div>
            ) : (
              <div className="divide-y divide-border/60 max-h-[360px] overflow-y-auto">
                {auditLogs.logs.map((log) => (
                  <div key={log.id} className="flex items-start justify-between gap-3 py-2 text-xs">
                    <div className="min-w-0">
                      <span className="font-mono text-[11px] text-foreground">{log.action}</span>
                      <span className="text-muted-foreground">
                        {' '}
                        · {log.entity}
                        {log.entityId ? `:${log.entityId}` : ''}
                      </span>
                      <div className="text-[10px] text-muted-foreground truncate">
                        {log.actorType}
                        {log.actorId ? ` (${log.actorId.slice(0, 8)})` : ''}
                        {log.ipAddress ? ` · ${log.ipAddress}` : ''}
                      </div>
                    </div>
                    <time className="text-[10px] text-muted-foreground shrink-0">
                      {new Date(log.createdAt).toLocaleString()}
                    </time>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Card: Documentação OpenAPI Scalar */}
        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <BookOpen className="size-4 text-primary" />
              <CardTitle className="text-base">{t.settings.docsTitle}</CardTitle>
            </div>
            <CardDescription className="text-xs">
              {t.settings.docsDescription}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <a href="/docs" target="_blank" rel="noreferrer">
              <Button className="gap-2 text-xs">
                <span>{t.settings.docsLink}</span>
                <ExternalLink className="size-3.5" />
              </Button>
            </a>
          </CardContent>
        </Card>
      </div>
    </PageLayout>
  );
};
