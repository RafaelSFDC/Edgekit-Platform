# 06. Experiência do Desenvolvedor (DX), SDK e CLI

> Especificação da experiência de uso do desenvolvedor: SDK isomórfico TypeScript, gerador de tipos estáticos e automações de linha de comando.

---

## 1. SDK Isomórfico (`@edgekit/platform-client`)

O SDK oficial é reescrito do zero para ser **isomórfico** (funciona no Browser, Node.js, Cloudflare Workers, Next.js Server Components, React Native, etc.), eliminando os bugs de design da versão legada.

### 1.1. Inicialização do Cliente
```typescript
import { createEdgekitClient } from '@edgekit/platform-client'
import type { Database } from './edgekit-types'

// Cliente com tipagem estrita gerada a partir do D1
export const edgekit = createEdgekitClient<Database>({
  url: 'https://meu-app.meu-subdominio.workers.dev',
  anonKey: 'ek_anon_123456...',
})
```

### 1.2. Consultas e Mutações no Banco de Dados (Database)
`update` e `delete` são endereçados por `id` (é o que a API de mutação expõe). Usar `eq` com outra coluna retorna um erro explícito em vez de ignorar o filtro silenciosamente. `in`/`notIn` recusam valores com vírgula, porque a serialização da query string não tem escape (use a consulta estruturada para esses casos).

```typescript
// 1. SELECT com filtros encadeados e ordenação
const { data: posts, error } = await edgekit
  .from('posts')
  .select('id, title, content, created_at')
  .eq('status', 'published')
  .gt('views', 100)
  .order('created_at', 'desc')
  .limit(20)
  .execute()

// 2. INSERT
const { data: newPost, error: insertError } = await edgekit
  .from('posts')
  .insert({
    title: 'Novo Artigo',
    content: 'Conteúdo do artigo...',
    status: 'draft',
  })

// 3. UPDATE por id (outra coluna retorna erro explícito)
const { data: updated, error: updateError } = await edgekit
  .from('posts')
  .update({ status: 'archived' })
  .eq('id', 'post_456')

// 4. DELETE por id
const { error: deleteError } = await edgekit
  .from('posts')
  .delete()
  .eq('id', 'post_456')
```

### 1.3. Autenticação Integrada (Better Auth)
```typescript
// Login com Email e Senha
const { data, error } = await edgekit.auth.signInWithPassword({
  email: 'usuario@exemplo.com',
  password: 'senha-segura-123',
})

// Login com Passkey (WebAuthn)
await edgekit.auth.signInWithPasskey()

// Suporte a Multi-tenancy / Organizações
const { data: orgs } = await edgekit.auth.organization.list()
await edgekit.auth.organization.setActive({ organizationId: 'org_123' })

// Observador de Estado de Autenticação
edgekit.auth.onAuthStateChange((user, session) => {
  console.log('Estado de auth atualizado:', user?.name)
})
```

### 1.4. Storage (Upload, Download e URLs Assinadas)
```typescript
// Upload de Arquivo em Bucket Lógico
const fileInput = document.querySelector('input[type="file"]')
const file = fileInput.files[0]

const { data: uploadResult, error: uploadErr } = await edgekit.storage
  .from('avatars')
  .upload('usuarios/user_123.png', file)

// Geração de URL Assinada para Download de Arquivo Privado
const { data: signedUrl } = await edgekit.storage
  .from('invoices')
  .createSignedUrl('2026/fatura-001.pdf', { expiresIn: 3600 }) // Válida por 1 hora
```

### 1.5. Realtime com Reconexão Automática
```typescript
const channel = edgekit.realtime.channel('chat-geral')

// Escutar mensagens de broadcast
channel.on('novo_chat', (payload) => {
  console.log('Nova mensagem recebida:', payload)
})

// Sincronização de Presença
channel.trackPresence({ status: 'online', typing: false })

channel.on('presence.sync', (users) => {
  console.log('Usuários online no momento:', users)
})

// Conectar ao canal
channel.subscribe()
```
O WebSocket autentica pela sessão do usuário (cookie HttpOnly enviado no handshake); a chave de API não vai na URL. Em runtime não-browser, use um transporte que permita headers (a conexão realtime exige identidade de sessão ou `service_role`).

---

## 2. Automações de Linha de Comando (CLI & Scripts)

### 2.1. Assistente de Provisionamento (`pnpm setup:cf`)
Script interativo que configura a infraestrutura Cloudflare da instância:
1. Valida a autenticação do desenvolvedor com a Cloudflare (`wrangler whoami`).
2. Cria o banco D1 da aplicação (`wrangler d1 create <app-name>-db`).
3. Cria o bucket R2 de armazenamento (`wrangler r2 bucket create <app-name>-storage`).
4. Gera segredos criptográficos fortes (`BETTER_AUTH_SECRET`, `SETUP_TOKEN`, chaves `anon` e `service_role`).
5. Atualiza automaticamente o arquivo `apps/api/wrangler.jsonc` com os IDs reais criados.

### 2.2. Gerador de Tipos TypeScript (`pnpm db:types`)
Script que inspeciona o schema do D1 (ou `dev.db` local) e gera o arquivo `edgekit-types.d.ts`:
```bash
pnpm db:types
# Output:
# ✔ Schema inspecionado com sucesso.
# ✔ 8 tabelas encontradas.
# ✔ Arquivo edgekit-types.d.ts gerado com sucesso.
```

### 2.3. Fluxo de Deploy em 1 Comando
- Produção: `pnpm deploy` (compila o SPA do Dashboard em Static Assets e publica o Worker na Cloudflare).
- Staging / Testes: `pnpm deploy --env staging`.

---

## 3. Servidor MCP (Model Context Protocol)

O Worker expõe um servidor MCP sobre **Streamable HTTP** (stateless) em `POST /api/v1/mcp`, para que agentes de IA (Claude, IDEs, orquestradores) consultem e operem a plataforma com ferramentas tipadas.

### 3.1. Autenticação e Permissões
* Exige **sessão administrativa do painel** (cookie) ou **`service_role_key`** no header `apikey` - o mesmo guard das rotas `/admin`.
* Ferramentas de leitura: qualquer papel administrativo (`viewer`+).
* Ferramentas de mutação: `service_role` ou papel `developer`+.
* Toda mutação via MCP gera evento de auditoria (`mcp.insert`, `mcp.update`, `mcp.delete`) em `_ek_audit_logs`.
* Desabilitável com `ENABLE_MCP=false` (variável de ambiente do Worker).

### 3.2. Ferramentas
| Ferramenta | Tipo | Descrição |
| :--- | :--- | :--- |
| `list_tables` | leitura | Tabelas do D1, marcando tabelas de plataforma e bloqueadas |
| `describe_table` | leitura | Colunas, `CREATE TABLE` original e política de acesso |
| `query_rows` | leitura | Consulta com colunas, filtros, ordenação e paginação (máx. 200) |
| `insert_row` | escrita | Insere uma linha e retorna o registro |
| `update_row` | escrita | Atualiza por `id` (o `id` não pode ser alterado) |
| `delete_row` | escrita | Exclui por `id` |
| `platform_stats` | leitura | Contagens de usuários, buckets, arquivos e tabelas |
| `list_storage_files` | leitura | Metadados dos arquivos registrados em `_ek_storage_objects` (paginado, sem conteúdo) |

### 3.3. Limites de Segurança
* **Leitura:** permitida em tabelas de negócio e nas tabelas do Better Auth sem material de credencial (ex.: `users`, `organizations`, `members`). Bloqueadas: todas as tabelas internas `_ek_*` (segredos de webhook, chaves, sessões, políticas, configurações, auditoria), `accounts`, `sessions`, `verifications`, `two_factors`, `passkeys`, `jwks` e `sqlite_master`/`sqlite_sequence`.
* **Escrita:** apenas em tabelas de negócio - nunca `_ek_*` nem tabelas gerenciadas pelo auth (`users`, `organizations`, `members`, `invitations`), que devem passar pelo painel.
* Nomes de tabela e coluna são validados contra a introspecção real antes de qualquer query (preservando o casing do schema); valores são sempre parametrizados.
* Booleanos e objetos JSON do agente são normalizados para o que o SQLite aceita (0/1 e JSON textual).
* Rate limit de 120 requisições/min.
