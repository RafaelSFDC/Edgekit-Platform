import type { ptBR } from './locales/pt-BR';

export type Locale = 'en' | 'pt-BR';

/**
 * Tipo dos dicionários derivado do pt-BR (fonte única da verdade): qualquer
 * chave nova aparece aqui automaticamente e o `en` é obrigado a cobri-la.
 */
export type Translations = typeof ptBR;
