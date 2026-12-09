# Implantação no Linux com Docker

## Pré-requisitos

- Servidor Linux com Docker Engine e o plugin Docker Compose.
- Conectividade do servidor até a API Bimer e até o SQL Server na porta TCP 1433.
- DNS, rota e firewall liberados entre os servidores.

Não copie `node_modules`, `data` nem o `.env` do Windows. Transfira o restante do projeto para uma pasta como `/opt/bimer-api`.

## 1. Preparar o servidor

```bash
cd /opt/bimer-api
cp .env.example .env
chmod 600 .env
nano .env
```

Configuração mínima:

```dotenv
PORT=3000
BIMER_BASE_URL=https://servidor-bimer
BIMER_USERNAME=usuario
BIMER_PASSWORD=senha
ERP_SQL_CONNECTION_STRING=Server=ip_servidor;Database=BASE;User Id=USUARIO;Password=SENHA;Encrypt=true;TrustServerCertificate=true
ERP_CODE_TYPE_ID=00A0000002
STOCK_COMPANY_CODES=1
STOCK_SECTOR_IDS=00A0000008
PRICE_TABLE_CODE=01
PRICE_TABLE_ID=00A000001Q
API_AUTH_USERNAME=usuario-api
API_AUTH_PASSWORD_HASH=HASH_ARGON2ID
API_JWT_SECRET=SEGREDO_ALEATORIO_COM_PELO_MENOS_48_BYTES
API_JWT_ISSUER=bimer-api
API_JWT_AUDIENCE=consumidores-bimer-api
API_ACCESS_TOKEN_TTL_SECONDS=900
API_REFRESH_TOKEN_TTL_SECONDS=2592000
API_LEGACY_API_KEY_ENABLED=false
STATE_DB_PATH=/app/data/integration.db
SYNC_INITIAL_CURSOR=
SYNC_CURSOR_SEMANTICS_CONFIRMED=false
```

Use `TrustServerCertificate=true` apenas enquanto o SQL Server utilizar certificado autoassinado. O ideal é instalar uma cadeia confiável e usar `false`.

## 2. Configurar login e tokens

Gere o hash Argon2id sem gravar a senha em texto puro no `.env`:

```bash
read -s -p 'Senha da API: ' API_PASSWORD; echo
export API_PASSWORD
node --input-type=module -e "import argon2 from 'argon2'; console.log(await argon2.hash(process.env.API_PASSWORD,{type:argon2.argon2id}))"
openssl rand -base64 48
unset API_PASSWORD
```

Salve as saídas em `API_AUTH_PASSWORD_HASH` e `API_JWT_SECRET`. Depois de iniciar:

```bash
tokens=$(curl -fsS -H 'content-type: application/json' -d '{"username":"usuario-api","password":"SENHA"}' http://127.0.0.1:3000/auth/login)
ACCESS_TOKEN=$(printf '%s' "$tokens" | jq -r .accessToken)
REFRESH_TOKEN=$(printf '%s' "$tokens" | jq -r .refreshToken)
curl -fsS -H "Authorization: Bearer $ACCESS_TOKEN" http://127.0.0.1:3000/status | jq
curl -fsS -H 'content-type: application/json' -d "{\"refreshToken\":\"$REFRESH_TOKEN\"}" http://127.0.0.1:3000/auth/refresh | jq
```

Cada refresh invalida o anterior e somente seu hash fica no SQLite. O volume persistente atende uma instância; múltiplas réplicas exigem armazenamento transacional compartilhado.

### Migração temporária de `x-api-key`

O padrão é `API_LEGACY_API_KEY_ENABLED=false`. Numa janela de migração, defina `true` e mantenha `API_KEYS_SHA256`; Bearer e `x-api-key` serão aceitos. Migre os consumidores e volte a `false`. Esse modo é legado e deve ser removido futuramente.

## 2A. Gerar e conferir a chave legada da API

Entre na pasta que contém o `.env`:

```bash
cd /opt/bimer-api/api_intermediary
```

Defina a chave legada em um gerenciador de senhas e informe-a de forma oculta para calcular o respectivo SHA-256:

```bash
read -s -p 'Chave legada da API: ' API_KEY
echo
API_KEYS_SHA256=$(printf '%s' "$API_KEY" | sha256sum | cut -d ' ' -f1)
printf 'API_KEYS_SHA256=%s\n' "$API_KEYS_SHA256"
```

- Guarde a chave original somente em um cofre de senhas. Ela será enviada no header `x-api-key`.
- Coloque somente o valor de `API_KEYS_SHA256` no `.env`.
- O hash não permite recuperar a chave original. Se ela for perdida, gere outra e substitua o hash.
- Não envie a chave original por e-mail, chat ou repositório Git.

Edite o `.env`:

```bash
nano .env
```

Exemplo:

```dotenv
API_KEYS_SHA256=HASH_GERADO_NO_COMANDO_ANTERIOR
```

Confira o hash salvo sem imprimir seu valor:

```bash
grep -q "^API_KEYS_SHA256=${API_KEYS_SHA256}$" .env && echo 'Hash legado configurado'
```

Depois de alterar o `.env`, recrie o container; `docker compose restart` não recarrega variáveis:

```bash
docker compose --project-name api_intermediary up -d --force-recreate --wait bimer-api
```

Teste usando a chave original, nunca o hash:

```bash
curl -fsS -H "x-api-key: $API_KEY" http://127.0.0.1:3000/status | jq
```

Quando terminar e depois de guardar a chave com segurança:

```bash
unset API_KEY API_KEYS_SHA256
```

## 3. Validar a rede

```bash
getent hosts servidor-bimer
timeout 5 bash -c '</dev/tcp/ip_servidor/1433' && echo 'SQL acessível'
```

Se o Bimer ou SQL Server estiverem em outra rede, corrija rota, VPN e firewall antes de iniciar.

## 4. Construir e iniciar

```bash
docker compose --project-name api_intermediary build --pull
docker compose --project-name api_intermediary up -d --wait bimer-api
docker compose --project-name api_intermediary ps
docker compose --project-name api_intermediary logs -f --tail=100
```

O estado SQLite fica no volume Docker `bimer-state` e sobrevive à recriação do container.

## 5. Testar

```bash
curl -fsS http://127.0.0.1:3000/health/live
```

```bash
API_KEY='CHAVE_ORIGINAL'

curl -fsS \
  -H "x-api-key: $API_KEY" \
  http://127.0.0.1:3000/api/produtos/00A00080BZ | jq
```

```bash
curl -fsS \
  -H "x-api-key: $API_KEY" \
  'http://127.0.0.1:3000/api/produtos/00A00080BZ/estoques?identificadorSetor=00A0000008' | jq
```

O estoque deve conter apenas `codigoEmpresa` 1 e o setor solicitado.

## 6. Operação

```bash
docker compose --project-name api_intermediary logs -f --tail=200
docker compose --project-name api_intermediary restart
docker compose --project-name api_intermediary down
docker compose --project-name api_intermediary up -d --build --wait bimer-api
```

Para backup do SQLite, pare brevemente o serviço e copie o volume, ou use uma ferramenta de backup compatível com SQLite/WAL. Não apague o volume `bimer-state`.

O comando abaixo remove containers e também o volume persistente; não o utilize em operação normal:

```bash
docker compose --project-name api_intermediary down -v
```

### Conflito com o container legado `bimer-api`

Se o deploy informar que o nome `/bimer-api` já está em uso, confira a qual projeto Compose o container pertence:

```bash
docker container inspect \
  --format '{{ index .Config.Labels "com.docker.compose.project" }}' \
  bimer-api
```

Se o resultado for diferente de `api_intermediary`, remova somente o container legado e recrie o serviço. Essa operação preserva os volumes:

```bash
docker container rm --force bimer-api
docker compose --project-name api_intermediary up -d --build --force-recreate --wait bimer-api
```

Não use `docker compose down -v` para resolver esse conflito, pois a opção `-v` remove o volume persistente.

## 7. Exposição segura

Mantenha a porta 3000 restrita à rede interna ou ao proxy reverso. Para acesso externo, publique HTTPS em Nginx, Caddy, Traefik ou balanceador e encaminhe para `127.0.0.1:3000`. Não exponha o SQL Server à internet.

Exemplo Nginx:

```nginx
server {
    listen 443 ssl;
    server_name api.exemplo.com;

    ssl_certificate /etc/letsencrypt/live/api.exemplo.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.exemplo.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Correlation-Id $request_id;
    }
}
```

Se o acesso for somente interno, limite a porta no firewall ao IP ou à sub-rede consumidora.

### Publicação por Cloudflare Tunnel

Para publicar a API sem abrir uma porta de entrada no firewall, o `compose.yaml` executa o `cloudflared` como um segundo serviço na mesma rede Docker da aplicação. O Tunnel inicia conexões de saída para a Cloudflare; ele não substitui o JWT da API.

No painel da Cloudflare, crie um Tunnel gerenciado remotamente, copie somente o token e grave-o no `.env` não versionado do servidor:

```dotenv
TUNNEL_TOKEN=cole_aqui_o_token_fornecido_pela_cloudflare
```

No hostname público do Tunnel, configure o serviço de origem como:

```text
http://bimer-api:3000
```

Dentro do Compose, `localhost` ou `127.0.0.1` apontaria para o próprio container do `cloudflared`, e não para a API.

Recomendações:

- mantenha `API_LEGACY_API_KEY_ENABLED=false`;
- mantenha login, refresh e Bearer como autenticação da API;
- não exponha diretamente a porta 3000 à internet;
- a porta Docker da API já está vinculada somente ao loopback (`127.0.0.1:3000:3000`);
- configure o hostname do Tunnel para `http://bimer-api:3000`;
- proteja `/docs` com Cloudflare Access se a documentação não precisar ser pública;
- para integrações máquina a máquina atrás do Access, planeje service tokens sem substituir o Bearer JWT próprio da API;
- não armazene o token do Tunnel no repositório ou no `.env` versionado;
- valide `/health/live`, `/auth/login`, `/status` com Bearer e `/auth/refresh` pelo hostname público.

Documentação oficial: [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/) e [aplicações self-hosted do Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/).

## 8. Atualização e conferência da versão

Transfira os arquivos novos e execute:

```bash
cd /opt/bimer-api
docker compose --project-name api_intermediary pull cloudflared
docker compose --project-name api_intermediary build --pull bimer-api
docker compose --project-name api_intermediary up -d --force-recreate --wait bimer-api cloudflared
docker compose --project-name api_intermediary ps
docker compose --project-name api_intermediary logs --tail=100
curl -fsS http://127.0.0.1:3000/version | jq
```

Confira também a versão gravada na imagem:

```bash
docker inspect bimer-api --format '{{ index .Config.Labels "org.opencontainers.image.version" }}'
docker inspect bimer-api --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}'
```

Se `/version` estiver correto, mas o Swagger parecer antigo, abra `/docs` em janela anônima ou faça uma recarga forçada. Para verificar sem navegador:

```bash
curl -fsS http://127.0.0.1:3000/docs/swagger-ui-init.js |
  grep -E 'api/clientes|pedidos-venda|preco'
```

Não habilite `SYNC_CURSOR_SEMANTICS_CONFIRMED=true` até a paginação incremental ser validada. As consultas individuais e o estoque funcionam com a sincronização desativada.

## 9. Deploy automático pelo GitHub Actions

Use no servidor um usuário de deploy que seja dono da pasta do projeto e tenha permissão para executar Docker. Não use `root` no workflow.

No servidor, gere uma chave dedicada para ele conseguir atualizar um repositório privado, se necessário:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/github_repository -C bimer-api-deploy
cat ~/.ssh/github_repository.pub
```

Cadastre a chave pública como **Deploy key**, somente leitura, em **GitHub > Settings > Deploy keys**. Depois configure o clone para usar SSH:

```bash
cd /opt/bimer-api
git remote set-url origin git@github.com:moiseszdev/api_intermediary.git
git config core.sshCommand 'ssh -i ~/.ssh/github_repository -o IdentitiesOnly=yes'
git pull --ff-only origin main
```

Para o caminho inverso, GitHub Actions acessando o servidor, gere outra chave em uma máquina administrativa:

```bash
ssh-keygen -t ed25519 -f bimer_api_actions -C github-actions-bimer-api
```

Adicione o conteúdo de `bimer_api_actions.pub` ao `~/.ssh/authorized_keys` do usuário de deploy no servidor. Guarde a chave privada como secret do GitHub e não a copie para o projeto.

Crie o environment **production** em **GitHub > Settings > Environments** e cadastre estes secrets:

- `DEPLOY_HOST`: IP ou nome DNS do servidor.
- `DEPLOY_PORT`: porta SSH, normalmente `22`.
- `DEPLOY_USER`: usuário Linux de deploy.
- `DEPLOY_PATH`: pasta do clone, por exemplo `/opt/bimer-api`.
- `DEPLOY_SSH_KEY`: conteúdo completo da chave privada `bimer_api_actions`.
- `DEPLOY_KNOWN_HOSTS`: saída validada de `ssh-keyscan -H servidor`.

Antes do primeiro deploy automático, valide no servidor:

```bash
cd /opt/bimer-api
test -f .env
git pull --ff-only origin main
docker compose --project-name api_intermediary config --quiet
docker compose --project-name api_intermediary build --pull
docker compose --project-name api_intermediary up -d --wait bimer-api
curl -fsS http://127.0.0.1:3000/health/live
```

Depois disso, cada push na branch `main` faz testes, valida o build Docker e, se tudo passar, atualiza produção. O arquivo `.env` e o volume `bimer-state` não são substituídos pelo deploy.
