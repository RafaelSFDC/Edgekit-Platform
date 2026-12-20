import React, { createContext, useContext, useState, useEffect, useMemo, useCallback } from 'react';
import type { Locale, Translations } from './types';
import { en } from './locales/en';
import { ptBR } from './locales/pt-BR';

interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: Translations;
}

const STORAGE_KEY = 'edgekit_platform_locale';

const translationsMap: Record<Locale, Translations> = {
  en,
  'pt-BR': ptBR,
};

const I18nContext = createContext<I18nContextValue | null>(null);

function getInitialLocale(): Locale {
  if (typeof window !== 'undefined') {
    try {
      const saved = localStorage.getItem(STORAGE_KEY) as Locale | null;
      if (saved && (saved === 'en' || saved === 'pt-BR')) {
        return saved;
      }
    } catch {
      // storage bloqueado (iframe, modo restrito): usa o idioma do navegador
    }

    if (navigator.language && navigator.language.toLowerCase().startsWith('pt')) {
      return 'pt-BR';
    }
  }
  return 'pt-BR';
}

export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [locale, setLocaleState] = useState<Locale>(getInitialLocale);

  const setLocale = useCallback((newLocale: Locale) => {
    setLocaleState(newLocale);
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem(STORAGE_KEY, newLocale);
      } catch {
        // storage indisponível: mantém a preferência só nesta sessão
      }
      document.documentElement.lang = newLocale;
    }
  }, []);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const t = useMemo(() => translationsMap[locale] || ptBR, [locale]);

  return (
    <I18nContext.Provider value={{ locale, setLocale, t }}>
      {children}
    </I18nContext.Provider>
  );
};

export function useI18n() {
  const context = useContext(I18nContext);
  if (!context) {
    throw new Error('useI18n must be used within an I18nProvider');
  }
  return context;
}

/**
 * Variante segura para árvores que podem ficar FORA do I18nProvider (ex.: o
 * fallback do ErrorBoundary global): sem provider, devolve o pt-BR.
 */
export function useOptionalI18n(): I18nContextValue {
  return useContext(I18nContext) ?? { locale: 'pt-BR', setLocale: () => {}, t: ptBR };
}

/**
 * Interpola parâmetros em uma mensagem traduzida: `formatMessage(t.x, { name })`
 * substitui `{name}`. Placeholders sem valor permanecem intactos.
 */
export function formatMessage(
  template: string,
  params: Record<string, string | number> = {},
): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    params[key] !== undefined ? String(params[key]) : match,
  );
}
