# OCC Diário

App pessoal de Duty Manager OCC: escala, RDO e checklists. Funciona sem rede e sincroniza entre dispositivos.

- **App:** GitHub Pages (`index.html`, `sw.js`, `manifest.webmanifest`, ícones, `vendor/`)
- **Sincronização:** Cloudflare Worker `occ-api` (`worker/worker.js`) com a base D1 `occ` ligada como `DB`
- **Privacidade:** cada pessoa entra com um código pessoal. O servidor guarda só o hash do código, por isso quem não tem o código não vê nada.

## Base de dados (já criada)

```sql
CREATE TABLE docs (uid TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
  updated INTEGER NOT NULL, srv INTEGER NOT NULL, PRIMARY KEY (uid, id));
CREATE INDEX docs_srv ON docs(uid, srv);
```

## Publicar o Worker

1. Cloudflare → Workers & Pages → Create → Worker → nome `occ-api` → Deploy
2. Edit code → colar `worker/worker.js` → Deploy
3. Settings → Bindings → Add → D1 database → nome da variável `DB` → base `occ`

### Deploy automático

Cada push para `main` que mexa em `worker/` publica o servidor pelo GitHub Actions (`.github/workflows/deploy-worker.yml`, configuração em `worker/wrangler.toml`).
Precisa, uma vez, dos segredos do repositório `CLOUDFLARE_API_TOKEN` (modelo «Edit Cloudflare Workers») e `CLOUDFLARE_ACCOUNT_ID`. Sem eles o deploy é saltado.

### Segurança do servidor

- CORS só para `https://ricardojsilva11-art.github.io` (outras origens: variável `ORIGENS`).
- Por endereço IP e por dia: no máximo 10 códigos novos (`NOVOS_POR_DIA`) e 20 códigos desconhecidos diferentes; depois disso o IP fica bloqueado até ao dia seguinte (UTC). Quem tenta adivinhar códigos fica travado depressa; quem sincroniza várias vezes com o seu próprio código não conta.
- Cada código guarda no máximo 5000 documentos (`MAX_DOCS`) de até 250 KB; pedidos acima de 30 MB são recusados.
- Usa um código pessoal com 12 ou mais caracteres, misturando letras e números.

## Publicar a app

Settings → Pages → Branch `main` / pasta `/ (root)` → Save.
