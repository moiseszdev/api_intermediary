import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpenApiSpec } from '../src/openapi.ts';
import { loadConfig } from '../src/config.ts';

const config = loadConfig({
  BIMER_BASE_URL: 'https://bimer.test', BIMER_USERNAME: 'u', BIMER_PASSWORD: 'p',
  ERP_SQL_CONNECTION_STRING: 'Server=test;Database=test;User Id=test;Password=test',
  API_AUTH_USERNAME: 'usuario', API_AUTH_PASSWORD_HASH: '$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA',
  API_JWT_SECRET: 'a-test-secret-with-at-least-48-bytes-0123456789abcdef', API_JWT_ISSUER: 'bimer-api',
  API_JWT_AUDIENCE: 'api-consumers'
});

test('OpenAPI publica todas as consultas autorizadas e nenhuma escrita de negócio', () => {
  const spec = createOpenApiSpec(config);
  const expected = [
    '/api/clientes', '/api/clientes/por-nome', '/api/clientes/codigo/{codigoCRM}', '/api/clientes/{identificador}',
    '/api/pedidos-venda', '/api/pedidos-venda/{identificador}', '/api/produtos', '/api/produtos/{identificador}',
    '/api/produtos/{identificador}/preco', '/api/produtos/{identificador}/estoques'
  ];
  for (const path of expected) assert.ok(path in spec.paths, `rota ausente: ${path}`);
  for (const [path, operations] of Object.entries(spec.paths)) {
    if (!path.startsWith('/api/')) continue;
    assert.deepEqual(Object.keys(operations), ['get'], `método não permitido em ${path}`);
  }
  assert.equal(spec.info.version, '1.2.0');
});
