import assert from 'node:assert';
import { router } from '../src/router';
import { ptBR } from '../src/i18n/locales/pt-BR';
import { en } from '../src/i18n/locales/en';

async function verifyWebDashboard() {
  console.log('🚀 Iniciando validação estrutural do Frontend Edgekit Platform...');

  // 1. Validar rotas públicas (/login e /setup)
  const routes = router.routesByPath as Record<string, any>;
  assert.ok(routes['/login'], 'A rota /login deve existir no router');
  assert.strictEqual(
    routes['/login'].parentRoute?.id,
    '__root__',
    'A rota /login deve ser filha direta da raiz'
  );
  console.log('✅ Rota /login validada com sucesso fora do layout protegido');

  assert.ok(routes['/setup'], 'A rota /setup deve existir no router');
  assert.strictEqual(
    routes['/setup'].parentRoute?.id,
    '__root__',
    'A rota /setup deve ser filha direta da raiz'
  );
  console.log('✅ Rota /setup validada com sucesso fora do layout protegido');

  // 2. Validar rotas protegidas da Dashboard
  const dashboardRoutes = ['/', '/database', '/auth', '/storage', '/realtime', '/settings'];
  for (const path of dashboardRoutes) {
    const route = routes[path];
    assert.ok(route, `A rota ${path} deve estar registrada`);
    assert.strictEqual(
      route.parentRoute?.id,
      '/_dashboard',
      `A rota ${path} deve ser filha de /_dashboard`
    );
  }
  console.log('✅ Todas as rotas protegidas (/, /database, /auth, /storage, /realtime, /settings) pertencem a _dashboard');

  // 3. Validar exportação dos métodos essenciais do serviço de API
  const apiServices = await import('../src/services/api');
  assert.strictEqual(typeof apiServices.checkSetupStatus, 'function', 'checkSetupStatus deve ser uma função');
  assert.strictEqual(typeof apiServices.performSetup, 'function', 'performSetup deve ser uma função');
  assert.strictEqual(typeof apiServices.loginAdminCredentials, 'function', 'loginAdminCredentials deve ser uma função');
  assert.strictEqual(typeof apiServices.loginAuth, 'function', 'loginAuth deve ser uma função');
  assert.strictEqual(typeof apiServices.logoutAuth, 'function', 'logoutAuth deve ser uma função');
  assert.strictEqual(typeof apiServices.fetchAuthMe, 'function', 'fetchAuthMe deve ser uma função');
  assert.strictEqual(typeof apiServices.fetchTables, 'function', 'fetchTables deve ser uma função');
  assert.strictEqual(typeof apiServices.runStructuredQuery, 'function', 'runStructuredQuery deve ser uma função');
  assert.strictEqual(typeof apiServices.fetchFunctionsList, 'function', 'fetchFunctionsList deve ser uma função');
  assert.strictEqual(typeof apiServices.invokeFunctionTest, 'function', 'invokeFunctionTest deve ser uma função');
  assert.strictEqual(typeof apiServices.fetchGeneratedTypes, 'function', 'fetchGeneratedTypes deve ser uma função');
  assert.strictEqual(typeof apiServices.runSql, 'function', 'runSql deve ser uma função');
  console.log('✅ Métodos de comunicação da API do Dashboard Web validados!');

  // 4. Validar chaves de tradução
  assert.ok(ptBR.overview.title, 'ptBR deve ter overview.title');
  assert.ok(ptBR.database.title, 'ptBR deve ter database.title');
  assert.ok(ptBR.storage.title, 'ptBR deve ter storage.title');
  assert.ok(ptBR.realtime.title, 'ptBR deve ter realtime.title');
  assert.ok(ptBR.settings.title, 'ptBR deve ter settings.title');

  assert.ok(en.overview.title, 'en deve ter overview.title');
  assert.ok(en.database.title, 'en deve ter database.title');
  assert.ok(en.storage.title, 'en deve ter storage.title');
  assert.ok(en.realtime.title, 'en deve ter realtime.title');
  assert.ok(en.settings.title, 'en deve ter settings.title');

  // Paridade exata de chaves entre os idiomas (o typecheck pega em compile-time;
  // isto protege contra dicionários importados parcialmente em runtime)
  const flattenKeys = (value: unknown, prefix = ''): string[] => {
    if (typeof value !== 'object' || value === null) return [prefix];
    return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
      flattenKeys(child, prefix ? `${prefix}.${key}` : key),
    );
  };
  const ptKeys = flattenKeys(ptBR).sort();
  const enKeys = flattenKeys(en).sort();
  const onlyPt = ptKeys.filter((k) => !enKeys.includes(k));
  const onlyEn = enKeys.filter((k) => !ptKeys.includes(k));
  assert.deepStrictEqual(onlyPt, [], `Chaves sem tradução em en: ${onlyPt.join(', ')}`);
  assert.deepStrictEqual(onlyEn, [], `Chaves sem tradução em pt-BR: ${onlyEn.join(', ')}`);

  const getByPath = (dict: unknown, key: string) =>
    key.split('.').reduce<any>((acc, part) => acc?.[part], dict);

  // Nenhuma tradução pode ser vazia em nenhum idioma
  for (const [name, dict] of [['pt-BR', ptBR], ['en', en]] as const) {
    const emptyKeys = flattenKeys(dict).filter((key) => {
      const value = getByPath(dict, key);
      return typeof value !== 'string' || value.trim() === '';
    });
    assert.deepStrictEqual(emptyKeys, [], `Chaves ${name} vazias ou não-texto: ${emptyKeys.join(', ')}`);
  }

  // Placeholders ({name}) devem ser idênticos entre os idiomas
  const placeholders = (value: string) => (value.match(/\{(\w+)\}/g) || []).sort().join(',');
  const placeholderMismatch = ptKeys.filter(
    (key) => placeholders(getByPath(ptBR, key)) !== placeholders(getByPath(en, key)),
  );
  assert.deepStrictEqual(
    placeholderMismatch,
    [],
    `Placeholders divergentes entre pt-BR e en: ${placeholderMismatch.join(', ')}`,
  );

  console.log(`✅ Dicionários i18n (pt-BR e en) validados: ${ptKeys.length} chaves com paridade exata!`);

  console.log('\n🎉 Todos os testes de validação do Frontend Web passaram com sucesso!\n');
}

verifyWebDashboard().catch((err) => {
  console.error('❌ Falha na validação:', err);
  process.exit(1);
});
