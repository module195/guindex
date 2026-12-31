# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# guindex (fork module195)

Addon Stremio em TypeScript (ESM, Fastify 5, Node ≥ 24) para conteúdo brasileiro. Busca torrents no **torrent-indexer** (repo `module195/torrent-indexer`, Go) e entrega streams diretos via **TorBox** ou **Real-Debrid**. Costuma ser usado dentro do **AIOStreams**.

## Comandos

- Instalar: `npm ci` (o `package-lock.json` está no repo; use `npm install` só para mudar dependências)
- Dev: `npm run dev` · Build: `npm run build` (grava `dist/build-info.json`, a versão que `/health` e `/configure` mostram) · Start: `npm start` (porta 7000)
- Checagens do CI: `npm run typecheck && npm run lint && npm test`
- Testes focados: `npm run test:aiostreams`, `npm run test:indexer`. Um arquivo só: `npm run build && node --test tests/search-phases.test.mjs` (filtre com `--test-name-pattern`)
- Os testes são `tests/*.test.mjs` e importam de `dist/`: sem `npm run build` antes, testam código velho. As constantes de `torrent-indexer-shared.ts` são lidas do env no import, então o teste define `process.env.*` antes do `await import(...)` e sobe um torrent-indexer falso com `node:http`. `tests/golden/` congela o resultado do filtro, da ordenação e do JSON do `/stream`: só regrave depois de uma mudança aprovada, com `UPDATE_GOLDEN=1 npm test`. O `midpatch-timings.mjs` é um script manual, fora do `npm test`

## Mapa do código

- `src/server.ts`, `src/routes/routes.ts`: Fastify (rotas do protocolo Stremio feitas à mão); rotas `/manifest.json`, `/stream/:type/:id.json`, `/configure`, `/health`, rotas com token `/<debrid>/<token>/...` (inclui `catalog` e `meta` do catálogo "Minha TorBox", em `torbox-library.ts`) e `/resolve`.
- `src/config/sources.ts`: fontes; `TORRENT_INDEXER_URL` (padrão `http://127.0.0.1:8090`).
- `src/services/torrent-indexer-provider.ts`: orquestra a busca em 3 fases (Meilisearch `/search` + `/indexers/multi` em paralelo, indexers rápidos no fim), dentro de `TORRENT_INDEXER_REQUEST_BUDGET_MS` (padrão 8000). `torrent-indexer-shared.ts`: tipos, constantes e env.
- Módulos que o provider usa, em `src/services/torrent-indexer-*.ts`: `catalog` (`/sources?v=2`, capacidades, nome do indexer pelo domínio), `health` (falhas, cooldown, prioridade), `search` (chamadas `/search`, `/indexers/multi`, `/indexers/<nome>` e a fila de aquecimento), `metadata` (Cinemeta e TMDB), `streams` (torrent → `SourceStream`, dedup, biblioteca TorBox) e `http` (keep-alive). O estado (catálogo, cooldown, caches) é estático, um por processo. Os atalhos no fim da classe do provider existem só para os testes: código novo chama o módulo dono.
- Fluxo de um `/stream`: `routes.ts` → `stream-controller.ts` → `SourceService.fetchStreamsFromAllSources` (roda todos os `SOURCES` em paralelo: torrent-indexer e addons Stremio de `stremio-addon-provider.ts`; addon com `"direct": true` passa por `direct-link-stream.ts` e toca sem debrid) → checagem de cache no debrid → `stream-service.ts` monta a resposta.
- `src/services/torrent-parser.ts`: regex de releases BR (temporada, episódio, áudio, qualidade). `title-match.ts`: confere se o nome é mesmo da obra pedida (continuação com o IMDb do primeiro filme, episódio solto de anime, CAM/3D).
- `src/services/stream-order.ts`: ordem única da lista (toca na hora, português, torrent, resolução) e teto de cópias iguais dos links diretos.
- `src/services/stream-service.ts`: monta o stream do Stremio (`behaviorHints`, `infoHash`, `fileIdx`, `bingeGroup`, `filename`).
- `src/services/file-selection.ts`: regra única para escolher o arquivo dentro de um pack, usada pelo provider (`fileIdx`), pelo TorBox e pelo Real-Debrid. Não duplique essa regra: o stream mostrado e o arquivo tocado divergiriam.
- `src/services/access-key.ts`: modo privado (`ADDON_ACCESS_KEY`); as URLs levam a chave de acesso, nunca o token debrid.
- Debrid: `debrid.ts` (`DebridBackend`: cache, disponibilidade em memória, bloqueio e play, igual para os dois; é por onde o controller, o `/resolve` e o prefetch falam com o debrid), `torbox-client.ts`/`torbox-service.ts`, `realdebrid-service.ts`, `debrid-prefetch.ts`.

## Contrato com o torrent-indexer

Usa `GET /sources?v=2` (capacidades, tiers, saúde), `GET /indexers/multi`, `GET /indexers/<nome>` e `GET /search`. O lado Go é a fonte da verdade: leia o README dele ("API for aggregating clients") antes de mudar a integração. Mudança que atravessa os dois repos segue a skill `mudar-contrato` do torrent-indexer.

## Regras

- Todo pedido de stream respeita o orçamento de tempo; não adicione chamada externa fora dele.
- Não engula erro silenciosamente: logue com contexto e devolva lista vazia/placeholder conforme o padrão existente.
- Página `/configure`: escape toda entrada do usuário (houve XSS, auditoria de 28/10). Regex sobre entrada externa não pode ser montada a partir do `ctx` sem escape (ReDoS).
- Mudanças em `stream-service.ts` afetam o AIOStreams: veja a skill `contrato-aiostreams`.
- Mudanças em debrid: veja a skill `debrid-apis`.

## Ferramentas do projeto (Claude Code)

- Plugins (`.claude/settings.json`): typescript-lsp, security-guidance, pr-review-toolkit, commit-commands, claude-md-management, playwright, context7. O LSP precisa de `npm i -g typescript-language-server typescript`.
- Hooks: `eslint --fix` em cada `.ts` editado dentro de `src/` (só roda se `node_modules` existir); `proteger-arquivos.sh` bloqueia edição manual de `package-lock.json` (use `npm install`) e de `.env*` (menos `.env.example`).
- ECC (plugin da conta): o `env` do `.claude/settings.json` desliga por `ECC_DISABLED_HOOKS` os hooks que só gravam estado local ou notificam o desktop (inúteis na nuvem) e o `stop:check-console-log` (o projeto loga com `console.*` de propósito), e alivia o GateGuard para Bash rotineiro (`GATEGUARD_BASH_ROUTINE_DISABLED=1`). O `stop:format-typecheck` do ECC continua ligado (typecheck dos `.ts` editados no fim da resposta).
- Skills: `debrid-apis`, `contrato-aiostreams`. O MCP do Meilisearch/Redis fica no repo do torrent-indexer.

## Contexto extra

Relatórios de investigação (fases de busca, Real-Debrid, metadados para o AIOStreams, auditoria de segurança) ficam na pasta compartilhada do projeto Claude, não neste repo.
