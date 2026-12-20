import React, { useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { KeyRound, Sparkles, Plus, Webhook, Eye, EyeOff } from 'lucide-react';
import { toast } from 'sonner';
import { useI18n } from '@/i18n/context';

interface CreateWebhookDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (data: {
    name: string;
    url: string;
    events: string[];
    secret?: string;
    enabled: boolean;
  }) => Promise<any>;
}

export const CreateWebhookDialog: React.FC<CreateWebhookDialogProps> = ({
  open,
  onOpenChange,
  onSubmit,
}) => {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [selectedPreset, setSelectedPreset] = useState<'all' | 'db_mutations' | 'custom'>('all');
  const [customEvents, setCustomEvents] = useState('db:users:insert, db:users:update');
  const [enabled, setEnabled] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Segredo exibido uma única vez após a criação (a API nunca o devolve depois)
  const [createdSecret, setCreatedSecret] = useState<string | null>(null);

  const generateRandomSecret = () => {
    // Segredo precisa vir de CSPRNG: Math.random é previsível e comprometeria a
    // assinatura HMAC dos webhooks. Rejection sampling evita viés do módulo.
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const limit = 256 - (256 % chars.length);
    const out: string[] = [];
    while (out.length < 24) {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      for (const byte of bytes) {
        if (byte < limit) {
          out.push(chars[byte % chars.length]);
          if (out.length === 24) break;
        }
      }
    }
    setSecret(`whsec_${out.join('')}`);
    setShowSecret(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !url.trim()) {
      toast.error(t.realtime.createWebhook.validationError);
      return;
    }

    let events: string[] = ['*'];
    if (selectedPreset === 'db_mutations') {
      events = ['INSERT', 'UPDATE', 'DELETE'];
    } else if (selectedPreset === 'custom') {
      events = customEvents
        .split(',')
        .map((e) => e.trim())
        .filter(Boolean);
    }

    try {
      setIsSubmitting(true);
      const created = await onSubmit({
        name: name.trim(),
        url: url.trim(),
        events,
        secret: secret.trim() || undefined,
        enabled,
      });
      const returnedSecret: string | undefined = created?.secret;
      setName('');
      setUrl('');
      setSecret('');
      setSelectedPreset('all');
      if (returnedSecret) {
        // Mantém o diálogo aberto para o usuário copiar o segredo (só aparece aqui)
        setCreatedSecret(returnedSecret);
      } else {
        onOpenChange(false);
      }
    } catch {
      // Erro já tratado no hook useWebhooks
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setCreatedSecret(null);
          // O diálogo permanece montado: sem reset, o segredo reabriria visível.
          setShowSecret(false);
        }
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <div className="size-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center">
              <Webhook className="size-4" />
            </div>
            <DialogTitle className="text-base font-semibold">{t.realtime.createWebhook.title}</DialogTitle>
          </div>
        </DialogHeader>

        {createdSecret ? (
          <div className="space-y-4 py-2">
            <div className="rounded-lg border border-primary/30 bg-primary/5 p-3 space-y-2">
              <p className="text-xs font-semibold text-foreground">
                {t.realtime.createWebhook.createdTitle}
              </p>
              <code className="block break-all rounded-md bg-muted/60 px-2 py-1.5 font-mono text-[11px] text-foreground">
                {createdSecret}
              </code>
              <p className="text-[11px] text-muted-foreground">{t.realtime.createWebhook.createdHint}</p>
            </div>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="text-xs gap-1.5"
                onClick={() => {
                  navigator.clipboard.writeText(createdSecret);
                  toast.success(t.realtime.createWebhook.secretCopied);
                }}
              >
                <KeyRound className="size-3.5" /> {t.realtime.createWebhook.copy}
              </Button>
              <Button
                type="button"
                size="sm"
                className="text-xs"
                onClick={() => {
                  setCreatedSecret(null);
                  onOpenChange(false);
                }}
              >
                {t.realtime.createWebhook.done}
              </Button>
            </div>
          </div>
        ) : (
        <form onSubmit={handleSubmit} className="space-y-4 py-2">
          <div>
            <label htmlFor="webhook-name-input" className="block text-xs font-semibold text-foreground mb-1.5">
              {t.realtime.createWebhook.nameLabel}
            </label>
            <input
              id="webhook-name-input"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t.realtime.createWebhook.namePlaceholder}
              required
              className="w-full px-3 py-2 bg-muted/40 border border-border/80 rounded-lg text-xs text-foreground focus:outline-hidden focus:ring-1 focus:ring-primary"
            />
          </div>

          <div>
            <label htmlFor="webhook-url-input" className="block text-xs font-semibold text-foreground mb-1.5">
              {t.realtime.createWebhook.urlLabel}
            </label>
            <input
              id="webhook-url-input"
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={t.realtime.createWebhook.urlPlaceholder}
              required
              className="w-full px-3 py-2 bg-muted/40 border border-border/80 rounded-lg text-xs font-mono text-foreground focus:outline-hidden focus:ring-1 focus:ring-primary"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label htmlFor="webhook-secret-input" className="text-xs font-semibold text-foreground">
                {t.realtime.createWebhook.secretLabel}
              </label>
              <button
                type="button"
                onClick={generateRandomSecret}
                className="text-[11px] text-primary hover:underline flex items-center gap-1"
              >
                <Sparkles className="size-3" /> {t.realtime.createWebhook.generateSecret}
              </button>
            </div>
            <div className="relative">
              <input
                id="webhook-secret-input"
                type={showSecret ? 'text' : 'password'}
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                placeholder={t.realtime.createWebhook.secretPlaceholder}
                autoComplete="off"
                spellCheck={false}
                className="w-full px-3 py-2 pl-8 pr-9 bg-muted/40 border border-border/80 rounded-lg text-xs font-mono text-foreground focus:outline-hidden focus:ring-1 focus:ring-primary"
              />
              <KeyRound className="size-3.5 text-muted-foreground absolute left-2.5 top-2.5" />
              <button
                type="button"
                onClick={() => setShowSecret((v) => !v)}
                aria-label={t.common.togglePasswordVisibility}
                aria-pressed={showSecret}
                className="absolute right-2 top-2 text-muted-foreground hover:text-foreground cursor-pointer rounded focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-primary"
              >
                {showSecret ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
              </button>
            </div>
            <p className="text-[11px] text-muted-foreground mt-1">
              {t.realtime.createWebhook.secretHintBefore} <code className="font-mono text-foreground">X-Edgekit-Signature</code> {t.realtime.createWebhook.secretHintAfter}
            </p>
          </div>

          <div>
            <span className="block text-xs font-semibold text-foreground mb-1.5">
              {t.realtime.createWebhook.eventsLabel}
            </span>
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => setSelectedPreset('all')}
                className={`px-3 py-2 rounded-lg text-xs font-medium border text-center transition-all ${
                  selectedPreset === 'all'
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border/80 bg-muted/20 text-muted-foreground hover:bg-muted/40'
                }`}
              >
                {t.realtime.createWebhook.eventsAll}
              </button>
              <button
                type="button"
                onClick={() => setSelectedPreset('db_mutations')}
                className={`px-3 py-2 rounded-lg text-xs font-medium border text-center transition-all ${
                  selectedPreset === 'db_mutations'
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border/80 bg-muted/20 text-muted-foreground hover:bg-muted/40'
                }`}
              >
                {t.realtime.createWebhook.eventsDbMutations}
              </button>
              <button
                type="button"
                onClick={() => setSelectedPreset('custom')}
                className={`px-3 py-2 rounded-lg text-xs font-medium border text-center transition-all ${
                  selectedPreset === 'custom'
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border/80 bg-muted/20 text-muted-foreground hover:bg-muted/40'
                }`}
              >
                {t.realtime.createWebhook.eventsCustom}
              </button>
            </div>

            {selectedPreset === 'custom' && (
              <div className="mt-2.5">
                <input
                  type="text"
                  value={customEvents}
                  onChange={(e) => setCustomEvents(e.target.value)}
                  placeholder={t.realtime.createWebhook.customEventsPlaceholder}
                  className="w-full px-3 py-2 bg-muted/40 border border-border/80 rounded-lg text-xs font-mono text-foreground focus:outline-hidden focus:ring-1 focus:ring-primary"
                />
                <p className="text-[11px] text-muted-foreground mt-1">
                  {t.realtime.createWebhook.customEventsHint}
                </p>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 pt-1">
            <input
              type="checkbox"
              id="webhook-enabled"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="rounded border-border text-primary focus:ring-primary"
            />
            <label htmlFor="webhook-enabled" className="text-xs text-foreground cursor-pointer">
              {t.realtime.createWebhook.enableLabel}
            </label>
          </div>

          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenChange(false)}
              className="text-xs"
            >
              {t.realtime.createWebhook.cancel}
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={isSubmitting}
              className="text-xs gap-1.5 cursor-pointer"
            >
              <Plus className="size-3.5" />
              {isSubmitting ? t.realtime.createWebhook.creating : t.realtime.createWebhook.submit}
            </Button>
          </DialogFooter>
        </form>
        )}
      </DialogContent>
    </Dialog>
  );
};
