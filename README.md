<p align="center">
  <img src="https://raw.githubusercontent.com/module195/guindex/main/public/guindex-logo.png" width="180" alt="GuIndex Logo">
</p>

<p align="center">
  <strong>GuIndex</strong><br>
  <em>Addon Stremio para conteudo brasileiro via Real-Debrid / TorBox</em>
</p>

<p align="center">
  <a href="https://github.com/module195/guindex/stargazers"><img src="https://img.shields.io/github/stars/module195/guindex?style=for-the-badge&color=10b981&labelColor=111118" alt="Stars"></a>
  <a href="https://github.com/module195/guindex/issues"><img src="https://img.shields.io/github/issues/module195/guindex?style=for-the-badge&color=6366f1&labelColor=111118" alt="Issues"></a>
  <a href="https://github.com/module195/guindex/blob/main/LICENSE"><img src="https://img.shields.io/github/license/module195/guindex?style=for-the-badge&color=10b981&labelColor=111118" alt="License"></a>
</p>

<p align="center">
  <a href="https://guindex-stremio.vercel.app">Instancia Publica</a> &bull;
  <a href="#instalacao">Instalacao</a> &bull;
  <a href="#arquitetura">Arquitetura</a> &bull;
  <a href="#infraestrutura-self-hosted">Infra Self-Hosted</a> &bull;
  <a href="https://github.com/module195/guindex/issues">Reportar Bug</a>
</p>

---

## O que e?

O **GuIndex** e um addon para o [Stremio](https://www.stremio.com/) focado em conteudo brasileiro. Ele conecta um indexador de torrents BR a servicos de debrid (Real-Debrid / TorBox), entregando streams em qualidade sem depender de seeders nem P2P.

Diferente de outras solucoes que exigem Prowlarr, Jackett ou configuracoes complexas, o GuIndex funciona direto: instala no Stremio e assiste.

### Funcionalidades

- **Filmes e Series** — suporte completo, incluindo season packs com selecao inteligente de episodio
- **Otimizado para BR** — regex especifico para padroes de releases brasileiros (`1ª Temporada`, `DUAL 5.1`, etc.)
- **Real-Debrid + TorBox** — suporte a ambos os provedores com verificacao de cache
- **Busca em 3 fases** — cache Meilisearch + /indexers/multi em paralelo, e os indexers mais rapidos como ultimo recurso, dentro de um orcamento de tempo por pedido
- **Resolucao de titulos PT-BR** — converte IMDb ID em titulo localizado via TMDB para melhorar hits em indexers que nao suportam IMDB
- **Filtro de lixo** — remove amostras, propagandas, arquivos pequenos e resultados de titulos errados automaticamente
- **Addons externos** — agrega streams de outros addons Stremio que nao suportam debrid
- **AIOStreams** — compativel com [AIOStreams](https://github.com/Viren070/AIOStreams)
- **Docker** — pronto para self-host

---

## Arquitetura

### Fluxo completo de uma requisicao

```
Stremio/AIOStreams
       │
       ▼
   GuIndex (Docker/VPS)
       │
       ├──── Fase 1: /search (Meilisearch cache) — uma chamada por query, em paralelo
       │         └── junto sai o ping no /indexers/multi (Fase 2)
       │
       ├──── Fase 2: /indexers/multi (scraping live, IMDb + titulo PT + original)
       │         │
       │         ├── cache suficiente (≥2 resultados, mesmo de 1 indexer)?
       │         │     SIM, com 4K → espera o multi so por TORRENT_INDEXER_MULTI_GRACE_MS
       │         │     SIM, sem 4K → espera ate TORRENT_INDEXER_MULTI_GRACE_NO_4K_MS (o dump
       │         │                   do betor traz muito 1080p; o 4K costuma vir do multi)
       │         │     NAO → espera o multi ate o prazo do pedido e junta
       │         ├── um site so atrasado: a partir de TORRENT_INDEXER_MULTI_SETTLE_MS o multi
       │         │     responde sem ele, e uma segunda chamada o busca em segundo plano
       │         ├── multi que chega depois da resposta com streams novos descarta a
       │         │     resposta guardada no cache do /stream; o proximo pedido busca de novo
       │         ├── indexers e capacidades vem de /sources?v=2
       │         │     (IMDb so para supports_imdb, texto so para supports_text,
       │         │      healthy:false fica de fora)
       │         └── o que o multi raspa vai para o Meilisearch do torrent-indexer
       │
       ├──── Fase 3: /indexers/{nome} nos indexers mais rapidos (historico local)
       │         └── so se as fases 1 e 2 vieram vazias e ainda ha tempo;
       │             usa as queries de texto que o multi nao cobriu
       │
       ├──── Filtro de relevancia
       │         ├── Title matching (normalizado, sem acentos)
       │         ├── IMDB matching (quando disponivel)
       │         ├── Season/Episode filtering
       │         ├── Year validation (filmes)
       │         └── Deduplicacao por info_hash (um hash, um stream, com ou sem fileIdx)
       │
       ├──── Debrid cache check (comeca com o cache da Fase 1 e quando cada fonte responde;
       │         o /stream espera ate o fim do orcamento)
       │         ├── TorBox: /api/torrents/checkcached (sem lista de arquivos; um hash
       │         │     ja em consulta pelo mesmo token reaproveita a mesma; cada resposta
       │         │     vale assim que chega; sem resposta a tempo, segue em segundo
       │         │     plano e o stream sai como ⏳). Pack em cache sem o tamanho do
       │         │     episodio: segunda consulta com a lista de arquivos (list_files)
       │         └── Real-Debrid: torrents já baixados na conta (/torrents)
       │
       └──── Retorna streams formatados para Stremio
```

### Pipeline de busca em detalhe

1. **Parse do ID** — Extrai `imdbId`, `season`, `episode` do ID Stremio (ex: `tt1190634:4:1`)
2. **Resolucao de metadados** — Consulta Cinemeta para titulo EN + TMDB para titulo PT-BR. A busca espera por eles so `TORRENT_INDEXER_META_BUDGET_MS` (1,5 s); se os titulos chegarem depois, ainda dentro do prazo, o filtro de relevancia e refeito sobre o que as fases ja trouxeram (sem isso, todo torrent sem IMDb era descartado)
3. **Geracao de queries** — Monta ate 12 variantes de busca:
   - Titulo puro (mais universal, vem primeiro)
   - `{titulo} S{xx}E{yy}` (notacao padrao)
   - `{titulo} temporada {n}`
   - `{titulo_pt} S{xx}E{yy}` (titulo localizado)
   - IMDB ID (so para indexers que suportam)
4. **Busca em 3 fases**, dentro de `TORRENT_INDEXER_REQUEST_BUDGET_MS` (8 s desde a chegada do pedido, menos `TORRENT_INDEXER_DEBRID_MARGIN_MS` para o debrid):
   - **Fase 1 (cache)**: `/search` no Meilisearch, uma chamada por query em paralelo (o `/search` le so o primeiro `q`). Ao mesmo tempo dispara o `/indexers/multi`
   - **Fase 2 (multi)**: `/indexers/multi` com IMDb + titulo PT + titulo original. Com cache suficiente, espera so uma janela curta; com cache fraco, espera ate o prazo. Os resultados das duas fases sao juntados
   - **Fase 3 (indexers mais rapidos)**: se nada veio, `/indexers/{nome}` nos indexers mais rapidos pelo historico, com as queries de texto que o multi nao cobriu (ou tambem as do multi, se ele nao respondeu). Com o cache vazio, a espera pelo multi para `TORRENT_INDEXER_PHASE3_MIN_MS` antes do prazo e a Fase 3 roda junto com o multi ainda aberto; o que ele trouxer ate o prazo entra na resposta. O `deadline_ms` enviado ao multi ja desconta esse corte (orcamento - `PHASE3_MIN_MS` - 100 ms - `TORRENT_INDEXER_MULTI_RTT_MARGIN_MS`, padrao 300), para o multi frio responder antes de a Fase 2 desistir dele
   - **Site lento (`settle_ms`)**: o multi leva `settle_ms` (`TORRENT_INDEXER_MULTI_SETTLE_MS`, 3 s). A partir dai, com pelo menos um torrent e um site so faltando, o torrent-indexer responde sem ele (`state: background`, `reason: settle`). O GuIndex entao chama o multi de novo, em segundo plano e fora do orcamento do pedido, so com o site e as queries cortados (`TORRENT_INDEXER_MULTI_FOLLOWUP_DEADLINE_MS`, 15 s). Enquanto essa chamada roda, o titulo fica com `multi=pending` e a resposta sai com `no-store`; se ela traz stream novo, o proximo pedido busca de novo e o mostra. Se nenhum torrent do multi serviu ao pedido, a resposta espera o site cortado dentro do orcamento, junto com a Fase 3, ate algum dos dois trazer stream. O site cortado conta como lento no historico local, nunca como falha
5. **Filtro de relevancia** — `isRelevantTorrent()` descarta resultados com titulo errado, temporada/episodio divergente, ou ano incompativel. A conferencia do nome (`title-match.ts`) vale mesmo quando o IMDb bate, porque os sites repetem o IMDb do primeiro filme nas continuacoes: continuacao, filme derivado, legendas avulsas e extras ficam de fora. Em anime, o numero solto (`One Piece - 62`) e lido como o episodio da serie inteira ou da temporada
6. **Ordem da lista** — `stream-order.ts`, a mesma para todas as fontes: o que nao e CAM, 3D nem duvidoso (esses vao para o fim, mesmo tocando na hora); o que toca na hora (selo `TB+`/`RD+`, ou link direto no TorBox); audio em portugues antes de idioma desconhecido, e este antes de so estrangeiro; 1080p ou mais antes do resto; torrent antes de link direto; resolucao; e tamanho. O release cujo nome nao garante o episodio pedido (saga sem numeros, refilmagem com o IMDb do original) fica no fim, com o aviso "❔ Confira o nome"
7. **Debrid check** — Verifica cache no TorBox/RD para indicar `TB+`/`RD+` (toca na hora) ou `TB⏳`. A consulta comeca com o que o cache (Fase 1) ja trouxe, enquanto o multi roda, e com os streams de cada fonte assim que ela responde; o `/stream` espera por ela ate o fim do orcamento (menos 0,2 s para montar a resposta; `TORRENT_INDEXER_DEBRID_MAX_WAIT_MS` limita essa espera). Cada hash vale assim que o TorBox responde: um hash lento nao tira o selo dos outros. Os que nao responderem a tempo (ou cuja consulta falhou) saem como nao cacheados; a consulta termina em segundo plano (`TORBOX_CHECKCACHED_TIMEOUT_MS`) e fica no cache de disponibilidade. Essa resposta nao fica guardada como definitiva: quando a consulta termina, a resposta guardada e remontada com as respostas, e um pedido antes disso a recebe remontada com o que ja chegou. Com o Real-Debrid, a lista da conta ja em memoria vale na hora. Se o multi terminar com streams novos enquanto o `/stream` ainda espera o debrid, e a busca nao os tiver, essa resposta nao fica no cache e o proximo pedido busca de novo; o que o cache ja tinha e os tetos por fonte cortaram nao conta como novo. Enquanto o multi do titulo nao termina, a resposta sai com `Cache-Control: no-store`, porque o cache do cliente nao recebe o descarte
   - **Tamanho e nome do arquivo (TorBox)** — Stream em cache que o indexer mandou sem tamanho, ou com um que difere mais de 5% do real, usa o total que o `checkcached` devolve. Pack em cache sem o tamanho do episodio (sem `files[]`, ou com `files[]` sem tamanhos) ganha uma segunda consulta, com `list_files=true` e so com esses hashes: o stream passa a mostrar o tamanho e o nome do arquivo do episodio, e o total vai para `behaviorHints.folderSize`. A lista fica em memoria e serve aos outros episodios do pack; a que falha ou vem vazia so e pedida de novo depois de 10 min. A resposta espera por ela no maximo `TORBOX_FILE_LIST_MAX_WAIT_MS` depois do selo, dentro da espera pelo debrid. Sem a lista a tempo, a resposta sai com o tamanho total, como parcial (`debrid=partial`), e e remontada quando ela chega. O `fileIdx` nunca sai da lista do TorBox (a ordem dela nao e garantida), so de `files[]` do indexer, e a duracao nao e declarada nesses streams. No Real-Debrid e em P2P o pack fica com o tamanho total
8. **Biblioteca TorBox** — Com token TorBox, a lista da conta (`/v1/api/torrents/mylist`, cache de 2 min por token) sai junto com a busca. Torrent ja baixado na conta que passa no mesmo filtro de relevancia vira stream `TB+` com a linha "🗃️ Ja esta na sua TorBox", mesmo que nenhum indexer o tenha achado; o que a busca ja trouxe e esta na conta ganha o selo sem gastar checkcached, e o tamanho que faltar (do torrent ou do arquivo do episodio) sai do item da conta. O play reaproveita o torrent da conta (sem `createtorrent`). Depois da busca, a espera pela lista e de no maximo `GUINDEX_TORBOX_LIBRARY_WAIT_MS`; sem resposta, ela fica para o proximo pedido. A lista e lida com `bypass_cache=true` (sem a copia guardada do TorBox) e, quando ganha um torrent pronto, a resposta do `/stream` guardada para o mesmo token deixa de valer: o torrent novo aparece no pedido seguinte a releitura (feita em segundo plano, sem segurar a resposta do cache), sem esperar o `STREAM_CACHE_TTL_MS`. Torrent ainda baixando nao entra
9. **Resposta** — Retorna `SourceStream[]` formatados com titulo, qualidade, idioma e badges
   - **Lista incompleta**: quando uma fonte de torrents falha e sobram menos de 3 torrents, a resposta sai com `no-store`, e a abertura seguinte espera ate `STREAM_REOPEN_WAIT_MS` pela busca nova. Uma busca com falha nunca troca uma lista guardada que tem mais torrents
   - **Lista vazia**: em vez de nada, uma linha diz se a busca nao terminou ("Ainda procurando nos sites"), se o episodio ainda nao estreou (com a data) ou se o debrid recusou o token. O AIOStreams nao recebe essas linhas
   - **Proximo episodio**: 1,5 s depois de responder um episodio, com o servidor parado, o GuIndex busca o seguinte em segundo plano (na virada de temporada tambem) e o deixa no cache. `STREAM_PREFETCH_NEXT=false` desliga
   - **`bingeGroup`** e o debrid, a qualidade e o idioma, sem o hash: a maratona continua quando a temporada vira ou quando o pack da lugar a episodios soltos

Para depurar um pedido, o `/stream` devolve dois headers. `X-GuIndex-Request` traz o id que aparece como `[Req: ID]` em todas as linhas de log daquele pedido. `X-GuIndex-Search` diz de onde veio a resposta (`fresh`, `cache`, `stale` ou `negative`) e, depois de `;`, o que faltou: `degraded=` lista o que falhou ou ficou de fora na busca (`search` e o Meilisearch, `multi`, `cinemeta`, `tmdb`, `cooldown`, `deadline`...), `debrid=partial` e a checagem do debrid incompleta e `multi=pending` e o multi (ou a busca do site cortado pelo `settle_ms`) ainda rodando.

No boot, o GuIndex avisa no log (`⚠️ Prazos:`) quando uma combinacao de prazos se anula: orcamento acima de 8500 ms (passa dos 9 s do AIOStreams no pior caso), `META_BUDGET`, `PHASE3_MIN` ou `MULTI_GRACE_NO_4K` cobrindo a janela da busca inteira, `MULTI_GRACE_MS` maior que `MULTI_GRACE_NO_4K_MS`, `MULTI_SETTLE_MS` maior ou igual ao prazo do multi, `DEBRID_MARGIN` abaixo de 300 ms, ou `SOURCE_TIMEOUT_MS`/`STREMIO_ADDON_TIMEOUT_MS` acima do orcamento. O comportamento nao muda.

### Mapa de indexers

| Indexer | Notas |
|---------|-------|
| `torrent-dos-filmes` | Excelente para dual-áudio |
| `rede_torrent` | Bom equilíbrio geral |
| `starck-filmes` | |
| `bludv_ru` | Forte em qualidade 4K / x265 |
| `betor` | |
| `baixarapido` | |
| `torrentfilmeshds` | |

> A lista vale para o torrent-indexer do fork ([module195/torrent-indexer](https://github.com/module195/torrent-indexer)); `comando_torrents`, `bludv2` e `vaca_torrent` estão desativados lá. O GuIndex lê a lista real e a saúde de cada indexer em `/sources?v=2`.

> Os indexers que nao suportam IMDB recebem queries com titulo textual (EN e PT-BR) em vez de `ttXXXXXXX`. A resolucao PT-BR via TMDB e essencial para maximizar hits nesses indexers.

> Fontes extras de addon podem ser adicionadas via `STREMIO_ADDON_SOURCES` em JSON, sem alterar o código. Se `STREMIO_ISSUER` e `STREMIO_SIGNATURE` forem definidos, o manifesto expõe essa assinatura; caso contrario, o addon continua funcionando sem esse bloco.

---

## Como funciona hoje (resumo atualizado)

- O servidor expõe endpoints Stremio compatíveis: `/manifest.json` e `/stream/:type/:id.json`.
- O fluxo consulta o cache (`/search`) e o `/indexers/multi` do torrent-indexer ao mesmo tempo, e só chama `/indexers/{name}` quando os dois vieram vazios.
- Metadados são resolvidos via Cinemeta e enriquecidos com títulos localizados do TMDB (quando disponível) para melhorar recall em indexers BR.
- A inferência de idioma combina campos estruturados (`stream.context`), `description`, `fileName` e `title` para detectar corretamente `Dual Audio` e marcar `Portuguese + English` quando apropriado.
- Restrições e timeouts são configuráveis via variaveis de ambiente (ver seção Configuracao). O comportamento padrão tenta retornar resultados rápidos mas continua warming em background para popular o cache.

## Testes de tempo (midpatch)

Inclui um utilitário `tests/midpatch-timings.mjs` que:

- Verifica se o servidor local está ativo (`/health`) e inicia `dist/server.js` se necessario.
- Faz requisições ao endpoint `/stream/:type/:id.json` para uma lista de filmes e series (configuravel) com `?fresh=1`, que faz a busca sem usar a resposta guardada.
- Mede tempo total da requisição, tempo até headers, numero de streams retornados e tamanho do payload.
- Salva um JSON agregando resultados em `test-artifacts/midpatch-timings-<timestamp>.json`.

Como rodar (local):

```bash
# construa o projeto
npm run build

# execute o script de timing (inicia o servidor se necessario, e o para no fim)
node tests/midpatch-timings.mjs
```

Ao terminar, confira `test-artifacts/` para o arquivo de resultados. Use a variavel de ambiente `MIDPATCH_IDS` para passar uma lista CSV de IDs (ex: `MIDPATCH_IDS="tt0111161:movie,tt0903747:series" node tests/midpatch-timings.mjs`).
O script usa `MIDPATCH_MAX_MS` para falhar quando o retorno frio demora mais que o budget esperado (padrao: `15000`).

## Torrent Indexer

> **Creditos**: Este projeto depende do [torrent-indexer](https://github.com/felipemarinho97/torrent-indexer), um projeto open source criado por [@felipemarinho97](https://github.com/felipemarinho97). Ele indexa os principais sites brasileiros de torrents.

<p align="center">
  <a href="https://github.com/felipemarinho97/torrent-indexer"><img src="https://img.shields.io/github/stars/felipemarinho97/torrent-indexer?style=for-the-badge&color=f59e0b&labelColor=111118&label=torrent-indexer%20stars" alt="torrent-indexer stars"></a>
</p>

O GuIndex usa uma **instancia self-hosted** do torrent-indexer rodando em VPS propria com Docker, junto com Meilisearch (cache de busca), Redis (cache de sessoes), e FlareSolverr (bypass Cloudflare).

---

## Scripts de Automação (Novo!)

O GuIndex v2.2.0 introduziu scripts para popular e manter o banco de dados do Meilisearch "quente" automaticamente:

- `npm run populate:latest` — Varre os lançamentos recentes da página principal de todos os trackers. (Recomendado rodar a cada 8h).
- `npm run populate:tmdb` — Varre as tendências atuais de séries e filmes no TMDB e pré-busca tudo. (Recomendado rodar a cada 24h).
- `npm run populate:tmdb:all` — Faz uma varredura extrema de até 500 páginas do TMDB. Ideal para o primeiro deploy.

---

---

## Infraestrutura Self-Hosted

### Componentes

```
VPS (DigitalOcean 4vCPU / 8GB)
├── torrent-indexer     (porta 8090 → 7006)  — scraper principal
├── Meilisearch         (interno)            — cache de busca fulltext
├── Redis               (interno)            — cache de sessoes/resultados
└── FlareSolverr        (interno)            — bypass Cloudflare via Chrome headless
```

### Docker Compose de referencia

```yaml
services:
  torrent-indexer:
    # Este compose usa a imagem do projeto original. Os indexers da tabela acima são os do fork:
    # para ter os mesmos, construa a imagem de module195/torrent-indexer
    image: ghcr.io/felipemarinho97/torrent-indexer:latest
    container_name: torrent-indexer
    restart: unless-stopped
    ports:
      - '8090:7006'
    environment:
      - REQUEST_TIMEOUT_MILLISECONDS=8000
      - FLARESOLVERR_ADDRESS=http://indexer-flaresolverr:8191
      - FLARESOLVERR_TIMEOUT_SECONDS=30
      - FLARESOLVERR_POOL_SIZE=4
      - MEILISEARCH_ADDRESS=http://indexer-meilisearch:7700
      - MEILISEARCH_KEY=SUA_CHAVE_MEILI
      - REDIS_HOST=indexer-redis
      - LOG_LEVEL=1
      - LOG_FORMAT=json
      - LONG_LIVED_CACHE_EXPIRATION=14d
      - SHORT_LIVED_CACHE_EXPIRATION=2h
      - FALLBACK_TITLE_ENABLED=true
    deploy:
      resources:
        limits:
          memory: 256M
    networks:
      - indexer-net

  indexer-flaresolverr:
    image: ghcr.io/flaresolverr/flaresolverr:latest
    container_name: indexer-flaresolverr
    restart: unless-stopped
    environment:
      - LOG_LEVEL=warn
      - CAPTCHA_SOLVER=none
      - TZ=America/Sao_Paulo
    deploy:
      resources:
        limits:
          memory: 1G
    networks:
      - indexer-net

  indexer-meilisearch:
    # versao fixa: o Meilisearch nao abre dados gravados por outra versao
    image: getmeili/meilisearch:v1.60
    container_name: indexer-meilisearch
    restart: unless-stopped
    environment:
      - MEILI_MASTER_KEY=SUA_CHAVE_MEILI
      - MEILI_ENV=production
    volumes:
      - meili_data:/meili_data
    deploy:
      resources:
        limits:
          memory: 512M
    networks:
      - indexer-net

  indexer-redis:
    image: redis:7-alpine
    container_name: indexer-redis
    restart: unless-stopped
    command: redis-server --maxmemory 256mb --maxmemory-policy allkeys-lru
    volumes:
      - redis_data:/data
    deploy:
      resources:
        limits:
          memory: 384M
    networks:
      - indexer-net

volumes:
  meili_data:
  redis_data:

networks:
  indexer-net:
    name: indexer-net
```

### Otimizacoes aplicadas

| Parametro | Valor | Motivo |
|-----------|-------|--------|
| `REQUEST_TIMEOUT_MILLISECONDS` | `8000` | Backend aborta scraping apos 8s e retorna o que ja tem |
| `FLARESOLVERR_POOL_SIZE` | `4` | 4 sessoes Chrome em vez de 12 (economiza ~1.5GB RAM) |
| `FLARESOLVERR_TIMEOUT_SECONDS` | `30` | Nao trava em sites lentos |
| Redis `maxmemory` | `256mb` | LRU eviction impede crescimento indefinido |
| Memory limits | Por container | Impede que um servico derrube os outros |

Consulte o [README do torrent-indexer](https://github.com/felipemarinho97/torrent-indexer) para mais detalhes sobre os sites suportados.

---

## Instalacao

### Opcao 1: Instancia publica

Acesse **[guindex-stremio.vercel.app](https://guindex-stremio.vercel.app)**, configure seu token e instale no Stremio.

### Opcao 2: Docker (recomendado para self-host)

```bash
git clone https://github.com/module195/guindex.git
cd guindex
cp .env.example .env
# Edite .env: defina BASE_URL com seu dominio
docker compose up -d
```

### Opcao 3: Node.js manual

```bash
git clone https://github.com/module195/guindex.git
cd guindex
npm install
cp .env.example .env
# Edite .env: defina BASE_URL
npm run build
npm start
```

### Opcao 4: Cloud

| Plataforma | Arquivo | Deploy |
|-----------|---------|--------|
| **Render** | `render.yaml` | Fork + new Web Service |
| **Docker** | `Dockerfile` | Qualquer host com Docker |

> Em producao, defina `BASE_URL` com o dominio publico da sua instancia.

---

## Configuracao

### Variaveis de Ambiente

#### Servidor

| Variavel | Padrao | Descricao |
|----------|--------|-----------|
| `PORT` | `7000` | Porta do servidor |
| `BASE_URL` | — | **(obrigatoria em prod)** URL publica da instancia. Com `NODE_ENV=production` (padrao da imagem Docker) o servidor nao sobe sem ela; no Render a URL da plataforma serve |

#### Torrent Indexer — conexao

| Variavel | Padrao | Descricao |
|----------|--------|-----------|
| `TORRENT_INDEXER_URL` | `http://127.0.0.1:8090` | URL do torrent-indexer local (sobrescreva em deploy) |
| `TORRENT_INDEXER_ENABLE_FALLBACK` | `true` | Ativa scraping live nos `/indexers/{nome}` alem do cache `/search` |

#### Fontes de addon (opcional)

| Variavel | Padrao | Descricao |
|----------|--------|-----------|
| `STREMIO_ADDON_SOURCES` | Mico-Leão Dublado | Lista JSON de addons extras no formato `[{"name":"Name","url":"https://example.com"}]`, com ou sem `/manifest.json` no fim da URL (opcional). Definida, substitui o padrao. `"direct":true` marca um addon de link direto (veja [Addons Externos](#addons-externos)) |
| `STREMIO_ADDON_TIMEOUT_MS` | orçamento − margem do debrid (6500) | Prazo do pedido a cada addon externo; passou disso, o addon é cortado e os outros streams seguem |
| `SOURCE_TIMEOUT_MS` | `TORRENT_INDEXER_REQUEST_BUDGET_MS` (8000) | Prazo de cada fonte no agregador; `0` desliga |
| `SOURCE_GRACE_MS` | `1000` | Quando o GuIndex responde com streams, quanto o agregador ainda espera os addons externos antes de responder; com 3 streams ou menos, espera 2,5 vezes isso; `0` espera todos |
| `TORRENT_INDEXER_DEBRID_MAX_WAIT_MS` | — (até o fim do orçamento) | Teto da espera do `/stream` pela consulta de cache do debrid; com o debrid lento, responde mais cedo, sem o selo. `0` não espera (usa só o que o cache de disponibilidade já sabe) |
| `RD_BLOCKED_TTL_MS` | `86400000` (24 h) | Por quanto tempo um arquivo recusado pelo Real-Debrid (infringing_file) fica escondido; `0` desliga |
| `STREAM_CACHE_TTL_MS` | `120000` (2 min) | Por quanto tempo a resposta do `/stream` sai do cache sem nova busca; `0` desliga o cache |
| `STREAM_NEGATIVE_TTL_MS` | `45000` (45 s) | Por quanto tempo uma busca completa que não achou nada fica guardada (no máximo `STREAM_CACHE_TTL_MS`); `0` desliga |
| `RD_ACCOUNT_TORRENTS_DISABLE_MS` | `600000` (10 min) | Depois de o Real-Debrid recusar o token na lista da conta, quanto tempo ficar sem pedir a lista com ele |
| `STREAM_CACHE_STALE_MS` | `1800000` (30 min) | Até quando a resposta antiga ainda é entregue na hora enquanto uma busca nova roda em segundo plano |
| `STREAM_REOPEN_WAIT_MS` | `3000` | Ao reabrir um título cuja lista saiu incompleta, quanto esperar pela busca nova antes de repetir a lista guardada |
| `STREAM_PREFETCH_NEXT` | `true` | Busca o próximo episódio em segundo plano depois de responder um. `false` desliga |
| `PLAYBACK_LINK_TTL_MS` | `1200000` (20 min) | Por quanto tempo o link de CDN já resolvido no play é reaproveitado (mesmo item, token e IP); `0` desliga. O vídeo de espera nunca fica guardado |

#### Torrent Indexer — busca

| Variavel | Padrao | Descricao |
|----------|--------|-----------|
| `TORRENT_INDEXER_FALLBACK_TIMEOUT_MS` | `12000` | Timeout por request individual ao indexer (ms) |
| `TORRENT_INDEXER_FALLBACK_CONCURRENCY` | `5` | Quantos indexers consultar em paralelo |
| `TORRENT_INDEXER_FALLBACK_MAX_INDEXERS` | `0` | Maximo de indexers (0 = todos ativos) |
| `TORRENT_INDEXER_CACHE_PRIMARY_QUERIES` | `2` | Quantas das primeiras queries do Meilisearch (IMDb e título) a Fase 1 sempre espera |
| `TORRENT_INDEXER_CACHE_EXTRA_GRACE_MS` | `300` | Janela para as outras queries do Meilisearch depois das principais; as que não chegam ficam de fora e a busca conta como incompleta |
| `TORRENT_INDEXER_LATE_TEXT_MIN_MS` | `800` | Títulos (Cinemeta/TMDB) que chegam depois do `META_BUDGET` disparam as buscas por texto se sobrar pelo menos isto do prazo; senão a busca conta como incompleta e o vazio não vai para o cache negativo |
| `TORRENT_INDEXER_MULTI_SETTLE_MS` | `3000` | A partir daqui, com pelo menos um torrent e um site só faltando, o `/indexers/multi` responde sem ele (`settle_ms`). Só vai quando é menor que o `deadline_ms` da chamada. Abaixo de ~2,5 s cortaria sites que respondem bem sem cache. `0` não manda: a busca volta a esperar até o prazo |
| `TORRENT_INDEXER_MULTI_FOLLOWUP_DEADLINE_MS` | `15000` | Prazo da segunda chamada ao multi, em segundo plano, que busca só o site cortado pelo `settle_ms` |
| `TORRENT_INDEXER_CACHE_MAX_QUERIES` | `8` | Quantas queries vão ao Meilisearch na Fase 1 |
| `TORRENT_INDEXER_CACHE_TIMEOUT_MS` | `3000` | Prazo de cada chamada ao `/search` |
| `TORRENT_INDEXER_PHASE3_MAX_QUERIES` | `3` | Quantas queries de texto a Fase 3 usa |
| `TORRENT_INDEXER_COLLECT_PER_SOURCE` | `40` | Teto de torrents aproveitados de cada fonte |
| `TORRENT_INDEXER_MAX_BODY_BYTES` | `8388608` (8 MB) | Teto do tamanho de uma resposta do torrent-indexer |

#### Torrent Indexer — quando o cache basta

| Variavel | Padrao | Descricao |
|----------|--------|-----------|
| `TORRENT_INDEXER_HYBRID_MIN_RESULTS` | `2` | Minimo de resultados do `/search` para o cache contar como suficiente (espera o multi so pela janela `MULTI_GRACE`) |
| `TORRENT_INDEXER_HYBRID_MIN_INDEXERS` | `1` | Minimo de fontes distintas no `/search` para o cache contar como suficiente. Com `2`, titulo que so um site tem espera o multi ate o prazo: a primeira lista sai mais completa e mais lenta |

#### Torrent Indexer — saude de fontes

| Variavel | Padrao | Descricao |
|----------|--------|-----------|
| `TORRENT_INDEXER_DISABLED_INDEXERS` | — | Lista CSV de indexers desativados |
| `TORRENT_INDEXER_FAILURE_THRESHOLD` | `2` | Falhas consecutivas antes de cooldown |
| `TORRENT_INDEXER_FAILURE_COOLDOWN_MS` | `300000` | Tempo de cooldown apos falhas (5min, igual ao do torrent-indexer). Uma resposta do multi conta no maximo uma falha por indexer |

### 🌍 Fila Global de Raspagem (Global Queue)

| Variavel | Padrao | Descricao |
|---|---|---|
| `TORRENT_INDEXER_GLOBAL_QUEUE_CONCURRENCY` | `1` | Quantidade de raspagens em segundo plano simultaneas |
| `TORRENT_INDEXER_GLOBAL_QUEUE_DELAY_MS` | `1500` | Tempo de descanso entre raspagens (ms) |
| `TORRENT_INDEXER_GLOBAL_QUEUE_MAX` | `200` | Quantas raspagens podem esperar na fila |
| `TORRENT_INDEXER_WARM_EXTRA_QUERIES` | `0` | Quantas queries a mais aquecer em segundo plano; `0` desliga |

#### Torrent Indexer — cache

| Variavel | Padrao | Descricao |
|----------|--------|-----------|
| `TORRENT_INDEXER_SEARCH_CACHE_TTL_MS` | `120000` | TTL do cache de busca em memoria (2min) |
| `TORRENT_INDEXER_INDEXERS_CACHE_TTL_MS` | `120000` | TTL do cache do `/sources?v=2` (indexers, capacidades e saude; 2min). Vencido, o antigo continua valendo enquanto um pedido so atualiza em segundo plano |
| `TORRENT_INDEXER_SOURCES_TIMEOUT_MS` | `1500` | Timeout do `/sources?v=2`. Com erro, fica 10 s sem tentar de novo; sem catalogo nenhum, o multi sai sem a lista de indexers (o servidor usa os ativos) |
| `TORRENT_INDEXER_LOCALIZED_TITLE_CACHE_TTL_MS` | `604800000` | TTL do cache TMDB (7 dias) |
| `TORRENT_INDEXER_LOCALIZED_TITLE_FAILURE_TTL_MS` | `300000` | TTL quando o TMDB falha (timeout, rede, HTTP fora de 2xx): 5 min |

#### TMDB (resolucao de titulos PT-BR)

| Variavel | Padrao | Descricao |
|----------|--------|-----------|
| `TMDB_API_KEY` | — | Chave da API TMDB (v3) |
| `TMDB_PAGES` | `5` | Quantidade de páginas para rodar no `npm run populate:tmdb` |
| `TORRENT_INDEXER_TMDB_TIMEOUT_MS` | `5000` | Timeout de consulta ao TMDB |

> A chave TMDB e **altamente recomendada**. Sem ela, os indexers que nao suportam IMDB terao cobertura muito menor para titulos que diferem entre EN e PT-BR (ex: "Wednesday" → "Wandinha", "Inside Out 2" → "Divertida Mente 2").

#### Debrid

| Variavel | Padrao | Descricao |
|----------|--------|-----------|
| `WAIT_VIDEO_URL` | `BASE_URL/placeholder/downloading.mp4` | Video de espera enquanto o debrid processa o torrent. O padrao vem no repositorio (`public/downloading.mp4`) |
| `TORBOX_WAIT_VIDEO_URL` | `WAIT_VIDEO_URL` | O mesmo, so para o TorBox |
| `TORBOX_STREAM_LIMIT` | `15` | Limite de streams TorBox (o melhor de cada qualidade sempre entra) |
| `TORBOX_CHECKCACHED_TIMEOUT_MS` | `15000` | Timeout da consulta de cache no TorBox. O `/stream` espera por ela so ate o fim do orcamento; o resto roda em segundo plano e enche o cache de disponibilidade. Consulta sem resposta em 3 s abre outra ao lado, so com os hashes ainda sem resposta, e vale a primeira resposta, para todos que esperam por ela |
| `TORBOX_FILE_LIST_MAX_WAIT_MS` | `1500` | Espera maxima do `/stream` pela lista de arquivos dos packs em cache no TorBox, contada depois do selo e sempre dentro do orcamento (e de `TORRENT_INDEXER_DEBRID_MAX_WAIT_MS`, se definido). Passou disso, o pack sai com o tamanho total e a resposta e remontada quando a lista chega. `0` nao espera |
| `GUINDEX_TORBOX_LIBRARY` | `true` | Itens da conta TorBox casados com o titulo entram no `/stream` (biblioteca) |
| `GUINDEX_TORBOX_LIBRARY_WAIT_MS` | `750` | Espera maxima pela lista da conta TorBox depois que a busca termina (sempre dentro do orcamento). O `/stream` servido do cache nao espera: com a lista vencida, ela e relida em segundo plano e vale para o pedido seguinte |
| `GUINDEX_TORBOX_LIBRARY_CATALOG` | `true` | Catalogo "Minha TorBox" no manifest `/torbox/TOKEN/` (catalog, meta e stream dos itens da conta) |
| `GUINDEX_TORBOX_LIBRARY_INDEXER` | `Library TB` | `behaviorHints.indexer` dos streams que vem so da conta TorBox (catalogo e busca); no AIOStreams, `{stream.indexer}` mostra esse nome, como o addon Library |
| `ALLOW_ENV_DEBRID_TOKEN` | `false` | Com `true`, pedidos sem token na URL usam `TORBOX_TOKEN`/`REALDEBRID_TOKEN` do env. So para instancia privada: os links `/resolve` levam esse token, entao qualquer um que acesse `/stream` passa a usar a conta do dono |
| `TORBOX_TOKEN` / `REALDEBRID_TOKEN` | — | Token do dono. Lido com `ALLOW_ENV_DEBRID_TOKEN=true` ou no modo privado (`ADDON_ACCESS_KEY`) |
| `ADDON_ACCESS_KEY` | — | Liga o modo privado (veja abaixo). Use 32+ caracteres aleatorios: `openssl rand -hex 24` |

### Modo privado (instancia so sua)

Com `ADDON_ACCESS_KEY` definido, a instancia so atende pedidos que levam a chave:

- URL de instalacao: `https://SEU-HOST/torbox/<ADDON_ACCESS_KEY>/manifest.json` (ou `/realdebrid/...`).
- O token real fica so no env (`TORBOX_TOKEN` / `REALDEBRID_TOKEN`) e e trocado na hora de chamar a API do debrid. Os links de stream e `/resolve` levam a chave, nunca o token.
- Sem a chave, tudo responde 404: `/`, `/configure`, `/manifest.json`, `/stream`, `/resolve` e qualquer token de outra pessoa. So `/health`, os videos `/placeholder/downloading.mp4` e `/placeholder/token-invalido.mp4` e os arquivos da pagina ficam abertos.
- Pagina de configuracao: `https://SEU-HOST/configure?key=<ADDON_ACCESS_KEY>`, ja com a chave no campo do token.
- Diagnostico: `https://SEU-HOST/health?key=<ADDON_ACCESS_KEY>` mostra a saude e o cooldown de cada indexer, a idade do catalogo e o tamanho dos caches. Sem a chave, `/health` so responde `ok`.
- Vazou um link? Troque `ADDON_ACCESS_KEY` e reinstale; o token do debrid continua secreto. `ALLOW_ENV_DEBRID_TOKEN` nao e necessario nesse modo.

### Perfil recomendado para VPS

```bash
# Conexao (aponte para sua instancia self-hosted)
TORRENT_INDEXER_URL=http://127.0.0.1:8090

# Exemplo para sua VPS/DigitalOcean
# TORRENT_INDEXER_URL=http://guindex.duckdns.org:8090

# Busca e fallback
TORRENT_INDEXER_ENABLE_FALLBACK=true
TORRENT_INDEXER_FALLBACK_MAX_INDEXERS=0
TORRENT_INDEXER_FALLBACK_CONCURRENCY=5
TORRENT_INDEXER_FALLBACK_TIMEOUT_MS=12000

# Busca hibrida (Meilisearch fast-path)
TORRENT_INDEXER_HYBRID_MIN_RESULTS=2
TORRENT_INDEXER_HYBRID_MIN_INDEXERS=1

# Estabilidade e Resiliência
TORRENT_INDEXER_DISABLED_INDEXERS=
TORRENT_INDEXER_FAILURE_THRESHOLD=2
TORRENT_INDEXER_FAILURE_COOLDOWN_MS=300000

# Fila Global de Fundo
TORRENT_INDEXER_GLOBAL_QUEUE_CONCURRENCY=1
TORRENT_INDEXER_GLOBAL_QUEUE_DELAY_MS=1500

# Cache
TORRENT_INDEXER_SEARCH_CACHE_TTL_MS=120000
TORRENT_INDEXER_INDEXERS_CACHE_TTL_MS=120000
TORRENT_INDEXER_LOCALIZED_TITLE_CACHE_TTL_MS=604800000

# TMDB (essencial para indexers que nao suportam IMDB)
TMDB_API_KEY=SUA_CHAVE_TMDB
```

### Uso com Stremio

Acesse a pagina de configuracao da sua instancia e siga as instrucoes. A URL do manifest segue o formato:

```
https://seu-dominio.com/torbox/SEU_TOKEN/manifest.json
```

A pagina confere o token antes de instalar, aceita a URL do addon colada no lugar dele e mostra um QR code que a abre no celular ja preenchida (o codigo e gerado no navegador, nada sai para outro site). O botao de configurar do Stremio abre a mesma pagina com os dados da instalacao.

O que aparece em cada opcao: `TB+`/`RD+` toca na hora; `TB⏳` ainda precisa baixar no debrid; `CAM` e `3D` avisam o que evitar. Se o debrid recusar o token, a lista comeca com um aviso que leva a pagina de configuracao, e o play mostra um video explicando.

### Catalogo "Minha TorBox"

Com o manifest no formato `/torbox/SEU_TOKEN/manifest.json`, o GuIndex adiciona o catalogo **Minha TorBox** (tipo `other`), como o catalogo do addon Library do AIOStreams: os torrents ja baixados na conta, com busca (sem acento e sem diferenciar maiusculas), ordenacao por data de entrada ou titulo (no filtro de genero) e a acao "🔄 Atualizar biblioteca", que descarta o cache de 2 min da lista. Abrir um item mostra um video por arquivo de video (temporada/episodio lidos do nome); o play pede o link direto do torrent que ja esta na conta (`/torbox/TOKEN/resolve?linkType=library&torrentId=..&fileId=..`), sem `createtorrent`. Rotas: `/torbox/TOKEN/catalog/other/guindex.torbox.library[/extra].json`, `/torbox/TOKEN/meta/other/gdxlib:<id>.json` e `/torbox/TOKEN/stream/other/gdxlib:<id>:<arquivo>.json`. Quem ja instalou o addon precisa reinstalar para o Stremio ler o manifest novo. `GUINDEX_TORBOX_LIBRARY_CATALOG=false` tira o catalogo.

### Uso com AIOStreams

O GuIndex e compativel com o [AIOStreams](https://github.com/Viren070/AIOStreams). Adicione como addon customizado usando a URL do manifest.

O arquivo `aiostreams-config-exemplo.json` contem uma configuracao de referencia para usuarios brasileiros com TorBox, incluindo addons BR populares, formatacao customizada com emojis, filtros de qualidade e ordenacao otimizada.

Ajustes que fazem diferenca no AIOStreams:

- **GuIndex no topo da lista de addons.** Quando dois addons trazem o mesmo torrent, o deduplicador fica com o do addon que vem antes. Com o GuIndex embaixo, expressoes como `addon(streams, 'GuIndex')` e o preload deixam de achar os streams dele.
- **Timeout de 9000 ms.** O GuIndex responde dentro de `TORRENT_INDEXER_REQUEST_BUDGET_MS` (8 s), contando a consulta de cache do debrid; sobra 1 s para a rede e o tunel ate o AIOStreams, que filtra e ordena antes dos ~10 s do Stremio. Com um timeout menor no AIOStreams, baixe o orcamento junto.
- **Indexer com `keyword`, nao `indexer()`.** O GuIndex envia em `behaviorHints.indexer` o nome de exibicao do site (`BluDV`, `Rede Torrent`, `Starck Filmes`, `Torrent Filmes HDs`, `Torrent dos Filmes`, `Baixa Rápido`, `BeTor`; quando o resultado nao diz o indexer, sai o nome do dominio: `Bludv`, `Redestorrents`, `Torrentfilmeshd`, `Baixarapido`; nos links diretos, addon e servidor, como `FenixFlix Atlas`), e nao o nome da rota no torrent-indexer (`bludv_ru`, `rede_torrent`...). `indexer()` compara o texto exato; `keyword(streams, 'indexer', 'bludv', 'rede torrent', 'redestorrents', ...)` ignora maiusculas; ponha as duas grafias de cada site. O BeTor reune posts de outros sites, entao o nome na tela pode ser o do site de origem, mesmo com `BeTor` no indexer.
- **Fora do Service Wrap.** O GuIndex ja consulta o cache do TorBox/Real-Debrid. Com "Reconfigure Service" ligado para todos os addons, o AIOStreams consulta de novo os mesmos hashes; deixe o GuIndex fora da lista de addons do Service Wrap.

---

## Addons Externos

O GuIndex agrega streams de **outros addons Stremio** que nao possuem suporte nativo a debrid. As fontes extras sao configuradas via `STREMIO_ADDON_SOURCES` em JSON. Se a variavel nao estiver definida, o addon usa o default `Mico-Leão Dublado`.

```bash
STREMIO_ADDON_SOURCES='[{"name":"Addon BR 1","url":"https://addon1.com"},{"name":"Addon BR 2","url":"https://addon2.com"}]'
```

Magnets de qualquer addon passam pelo seu debrid automaticamente. A variavel substitui o padrao: para manter o Mico-Leão Dublado, inclua-o na lista.

### Addons de link direto

Alguns addons (FenixFlix, por exemplo) entregam links HTTP do proprio servidor, sem torrent. Marque-os com `"direct":true`:

```bash
STREMIO_ADDON_SOURCES='[{"name":"Mico-Leão Dublado","url":"https://27a5b2bfe3c0-stremio-brazilian-addon.baby-beamup.club"},{"name":"FenixFlix","url":"https://fenixflix.fenixhub.online/SUA_CONFIGURACAO/manifest.json","direct":true}]'
```

- **Toca do servidor do addon, sem debrid.** A descricao diz "por link direto (nao usa o seu debrid)", e o nome nao leva selo. O link vai intacto para o player. Sem `direct`, com TorBox, o GuIndex manda o link para o web download do TorBox, que so aceita alguns sites. Um torrent que o mesmo addon mandar continua indo para o debrid.
- **Nome de arquivo montado para o AIOStreams**, que tira os metadados dele: `Interestelar.2014.2160p.PT-BR`, `Breaking.Bad.S01E01.720p.PT-BR`. So entra o que se sabe (titulo, ano, episodio, resolucao, idioma); codec, HDR e fonte (WEB-DL, BluRay) ficam desconhecidos. O servidor aparece no indexer (`FenixFlix Atlas`).
- **Depois dos torrents que ja tocam na hora, fora do `TORBOX_STREAM_LIMIT`.** O link direto toca na hora, entao vem antes do torrent que ainda precisa baixar. No maximo 2 copias iguais (mesma qualidade, tamanho e idioma) de servidores diferentes entram na lista. O AIOStreams reordena e trata link direto como se estivesse em cache: para deixa-lo abaixo do TorBox, ponha `streamType` (decrescente) como primeiro criterio de ordenacao e os tipos preferidos em `debrid`, `usenet`, `http`. Isso vale para os links diretos de todos os addons.
- **Pode faltar na primeira busca.** Depois que a busca principal responde, os addons tem `SOURCE_GRACE_MS` (1 s) para chegar, ou 2,5 s quando ela trouxe 3 streams ou menos. O que chega atrasado fica guardado por 10 min e entra no pedido seguinte.
- **O link pode ter ate 30 min**, a idade maxima da resposta guardada (`STREAM_CACHE_STALE_MS`). Se o addon expirar os links antes disso, baixe esse valor.

---

## Stack Tecnica

| Tecnologia | Uso |
|-----------|-----|
| **TypeScript** | Linguagem principal |
| **Fastify** | Servidor HTTP |
| **Node.js 24+** | Runtime |
| **Undici** | Cliente HTTP para APIs debrid |
| **Docker** | Containerizacao |

### Estrutura do Projeto

```
src/
├── server.ts                       # Ponto de entrada
├── config/
│   └── sources.ts                  # Fontes de streams (indexer + addons)
├── controllers/
│   ├── config-controller.ts        # Manifest + pagina de configuracao
│   └── stream-controller.ts        # Streams + resolucao debrid
├── models/                         # Tipos TypeScript
├── routes/
│   └── routes.ts                   # Rotas HTTP
└── services/
    ├── torrent-indexer-provider.ts # Provider principal: orquestra a busca em 3 fases
    ├── torrent-indexer-catalog.ts  # Catalogo do /sources?v=2 (capacidades, nomes, dominios)
    ├── torrent-indexer-health.ts   # Falhas, cooldown e prioridade dos indexers
    ├── torrent-indexer-search.ts   # Chamadas /search, /indexers/multi e /indexers/<nome>
    ├── torrent-indexer-metadata.ts # Titulos do Cinemeta e do TMDB
    ├── torrent-indexer-streams.ts  # Torrent -> stream (filtro, dedup, biblioteca TorBox)
    ├── title-match.ts              # Conferencia do nome (continuacao, episodio solto, CAM, 3D)
    ├── stream-order.ts             # Ordem da lista e teto de copias iguais
    ├── torrent-indexer-http.ts     # Conexao keep-alive com o torrent-indexer
    ├── torrent-indexer-shared.ts   # Tipos, constantes e env
    ├── realdebrid-service.ts       # Real-Debrid API + file selection
    ├── torbox-service.ts           # TorBox API + file selection
    ├── torbox-client.ts            # Cliente TorBox
    ├── stremio-addon-provider.ts   # Provider para addons externos
    ├── stream-service.ts           # Processamento de streams
    ├── source-service.ts           # Orquestrador de fontes
    ├── config-service.ts           # Config
    └── base-source-provider.ts     # Interface base
```

---

## Contribuindo

Contribuicoes sao muito bem-vindas!

1. Fork o repositorio
2. Crie uma branch: `git checkout -b minha-melhoria`
3. Commit: `git commit -m 'Melhoria X'`
4. Push: `git push origin minha-melhoria`
5. Abra um Pull Request

### Ideias

- Suporte a AllDebrid, Premiumize
- Catalogos nativos
- Interface de admin
- Testes automatizados
- Mais padroes de nomes de releases BR

---

## Apoie o Projeto

- **Dar uma estrela** neste repositorio e no [torrent-indexer](https://github.com/felipemarinho97/torrent-indexer)
- **Reportar bugs** nas [issues](https://github.com/module195/guindex/issues)
- **Contribuir com codigo** via Pull Requests
- **Compartilhar** com outros usuarios brasileiros do Stremio

<p align="center">
  <a href="https://github.com/module195/guindex/stargazers"><img src="https://img.shields.io/github/stars/module195/guindex?style=for-the-badge&color=10b981&labelColor=111118&label=GuIndex" alt="Star GuIndex"></a>
  <a href="https://github.com/felipemarinho97/torrent-indexer/stargazers"><img src="https://img.shields.io/github/stars/felipemarinho97/torrent-indexer?style=for-the-badge&color=f59e0b&labelColor=111118&label=torrent-indexer" alt="Star torrent-indexer"></a>
</p>

---

## Agradecimentos

- [@felipemarinho97](https://github.com/felipemarinho97) pelo [torrent-indexer](https://github.com/felipemarinho97/torrent-indexer) — a base de tudo
- [AIOStreams](https://github.com/Viren070/AIOStreams) pela engine de agregacao
- Comunidade Stremio brasileira

---

## Licenca

MIT — use como quiser.

<p align="center">
  <sub>Feito por <a href="https://github.com/GuickerZ">@GuickerZ</a></sub>
</p>
