
/**
 * Routes
 */

import Fastify from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ConfigController } from '../controllers/config-controller.js';
import { StreamController, type SearchOrigin } from '../controllers/stream-controller.js';
import { ConfigService } from '../services/config-service.js';
import { DEFAULT_DEBRID_PROVIDER, DebridAuthError, DebridBlockedError } from '../models/debrid-model.js';
import { debridBackend, tokensFor } from '../services/debrid.js';
import { StreamService } from '../services/stream-service.js';
import { publicClientIp } from '../services/client-ip.js';
import { addonAccessKey, isAccessKey, isPrivateMode, requestCarriesAccessKey } from '../services/access-key.js';
import { TorboxService } from '../services/torbox-service.js';
import { TorrentIndexerProvider } from '../services/torrent-indexer-provider.js';
import { PUBLIC_DIR } from '../utils/public-dir.js';
import { BUILD_INFO } from '../utils/build-info.js';
import { parseSingleValueQuery } from '../utils/url-parts.js';
import { currentRequestId, newRequestId, runWithRequestId } from '../utils/request-trace.js';
import {
  LIBRARY_CATALOG_ENABLED,
  LIBRARY_CATALOG_ID,
  LIBRARY_ID_PREFIX,
  LIBRARY_TYPE,
  fetchLibraryCatalog,
  fetchLibraryMeta,
  fetchLibraryStreams,
  parseLibraryExtras
} from '../services/torbox-library.js';

/** Teto do token debrid aceito no /resolve (os reais têm dezenas de caracteres). */
const MAX_DEBRID_TOKEN_LENGTH = 512;

/** Cache HTTP dos arquivos de public/ (1 dia). */
const STATIC_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function setupRoutes() {
  const config = ConfigService.loadConfig();
  // Atrás do proxy do Easypanel: req.ip vem do X-Forwarded-For, o IP do usuário
  // que o TorBox usa para escolher o CDN
  const fastify = Fastify({
    logger: false,
    trustProxy: true,
    routerOptions: { querystringParser: parseSingleValueQuery }
  });

  fastify.register(import('@fastify/cors'), {
    origin: true,
    credentials: true
  });

  // Estáticos com cache de 1 dia: imagens mudam raramente e o config-page.js vai
  // com ?v=<hash do conteúdo> (config-controller), então deploy novo troca a URL.
  // O /configure segue no-store e sempre aponta para a versão atual.
  fastify.register(import('@fastify/static'), {
    root: PUBLIC_DIR,
    maxAge: STATIC_MAX_AGE_MS
  });

  // Modo privado (ADDON_ACCESS_KEY): sem a chave no caminho ou em ?key=, a
  // instância responde 404 a tudo, inclusive /configure e /manifest.json.
  // 404 em vez de 401 para não confirmar que existe um addon aqui.
  if (isPrivateMode()) {
    console.info('[GuIndex] 🔒 Modo privado ativo: pedidos sem ADDON_ACCESS_KEY recebem 404');
    fastify.addHook('onRequest', async (req, reply) => {
      if (req.method === 'OPTIONS' || requestCarriesAccessKey(req.url)) return;
      reply.status(404).header('cache-control', 'no-store').send({ error: 'Not Found' });
      return reply;
    });
  }

  // Id do pedido para o log (utils/request-trace.ts)
  fastify.addHook('onRequest', (_req, _reply, done) => runWithRequestId(newRequestId(), done));

  const configController = new ConfigController();
  const streamController = new StreamController();

  // O manifest não leva token e só muda com um deploy. Cache longo e stale-if-error
  // evitam que uma falha momentânea tire o addon do agregador (o AIOStreams guarda
  // falha de manifest por 60 s).
  const MANIFEST_CACHE_CONTROL = 'public, max-age=3600, stale-while-revalidate=86400, stale-if-error=604800';
  const sendManifest = (reply: FastifyReply, isConfigured: boolean, withLibrary = false) => {
    reply
      .header('cache-control', MANIFEST_CACHE_CONTROL)
      .send(configController.createAddonManifest(isConfigured, withLibrary));
  };

  /**
   * Debrid do pedido. Os caminhos com token são /TOKEN/... (legado) e
   * /PROVIDER/TOKEN/...; sem eles, vale o que vier na query ou nos cabeçalhos.
   */
  const debridSelectionFor = (req: FastifyRequest, params: { provider?: string; token?: string } = {}) => {
    const query = req.query as any;
    return StreamService.resolveDebridSelection({
      query: params.provider ? { ...query, debridProvider: params.provider, token: params.token } : query,
      headers: req.headers,
      routeParams: params.token ? { token: params.token } : undefined
    });
  };

  const manifestRoute = async (req: FastifyRequest, reply: FastifyReply) => {
    const selection = debridSelectionFor(req, req.params as { provider?: string; token?: string });
    // Só no formato /torbox/TOKEN/: o Stremio pede catalog/meta relativos a esse caminho
    const withLibrary = !!(req.params as { provider?: string }).provider &&
      selection.provider === 'torbox' && !!selection.torboxToken;
    // A URL de exemplo da página, com a palavra TOKEN: o Stremio abre a configuração em vez de instalar
    const placeholder = (req.params as { token?: string }).token === 'TOKEN';
    sendManifest(reply, !!selection.token && !placeholder, withLibrary);
  };
  fastify.all('/manifest.json', manifestRoute);
  fastify.all('/:token/manifest.json', manifestRoute);
  fastify.all('/:provider/:token/manifest.json', manifestRoute);

  // ---------- Catálogo "Minha TorBox" (biblioteca da conta) ----------
  const libraryToken = (provider: string, token: string): string | undefined => {
    const selection = StreamService.resolveDebridSelection({
      query: { debridProvider: provider, token },
      headers: {},
      routeParams: { token }
    });
    return selection.provider === 'torbox' && LIBRARY_CATALOG_ENABLED ? selection.torboxToken : undefined;
  };
  // Curto: quem acabou de tocar volta ao catálogo para achar o filme
  const LIBRARY_CACHE_CONTROL = 'private, max-age=10';

  const handleLibraryCatalog = async (req: FastifyRequest, reply: FastifyReply) => {
    const { provider = '', token = '', type, id, extra } = req.params as Record<string, string | undefined>;
    // Cru: o Fastify já decodificou `extra`, e a busca "Tom & Jerry" acabaria no "&"
    const rawExtra = extra === undefined ? undefined : /\/([^/?]*)\.json(?:\?|$)/.exec(req.url)?.[1];
    const tbToken = libraryToken(provider, token);
    if (!tbToken || type !== LIBRARY_TYPE || id !== LIBRARY_CATALOG_ID) {
      reply.send({ metas: [] });
      return;
    }
    try {
      const metas = await fetchLibraryCatalog(tbToken, parseLibraryExtras(rawExtra ?? extra));
      reply.header('cache-control', LIBRARY_CACHE_CONTROL).send({ metas });
    } catch (error) {
      console.error(`[GuIndex] ❌ Catálogo Minha TorBox: ${error instanceof Error ? error.message : 'Unknown error'}`);
      reply.send({ metas: [] });
    }
  };
  fastify.get('/:provider/:token/catalog/:type/:id.json', handleLibraryCatalog);
  fastify.get('/:provider/:token/catalog/:type/:id/:extra.json', handleLibraryCatalog);

  fastify.get('/:provider/:token/meta/:type/:id.json', async (req, reply) => {
    const { provider = '', token = '', id = '' } = req.params as Record<string, string | undefined>;
    const tbToken = libraryToken(provider, token);
    if (!tbToken || !id.startsWith(LIBRARY_ID_PREFIX)) {
      reply.status(404).send({ meta: null });
      return;
    }
    try {
      const meta = await fetchLibraryMeta(tbToken, id);
      if (!meta) {
        reply.status(404).send({ meta: null });
        return;
      }
      reply.header('cache-control', 'private, no-store').send({ meta });
    } catch (error) {
      console.error(`[GuIndex] ❌ Meta Minha TorBox (${id}): ${error instanceof Error ? error.message : 'Unknown error'}`);
      reply.status(404).send({ meta: null });
    }
  });

  // No modo privado a página entra com ?key=<CHAVE> e já preenche a chave no
  // campo do token: a URL de instalação sai com a chave, não com o token debrid.
  const privateConfigPrefill = () => {
    const key = addonAccessKey();
    if (!key) return undefined;
    const provider = process.env.TORBOX_TOKEN?.trim() || !process.env.REALDEBRID_TOKEN?.trim() ? 'torbox' : 'realdebrid';
    return provider === 'torbox'
      ? { debridProvider: provider, torboxToken: key }
      : { debridProvider: provider, realdebridToken: key };
  };

  fastify.get('/configure', async (req, reply) => {
    const query = req.query as any;
    const prefill = privateConfigPrefill();
    const selection = StreamService.resolveDebridSelection({
      query: prefill ?? query,
      headers: prefill ? {} : req.headers
    });
    reply.header('cache-control', 'no-store');
    
    reply
      .type('text/html')
      .send(
        configController.generateConfigHTML(
          {
            debridProvider: selection.provider,
            realdebridToken: selection.realdebridToken,
            torboxToken: selection.torboxToken
          },
          ConfigService.requestOrigin(req.headers, req.protocol)
        )
      );
  });

  // O Stremio abre <caminho do addon>/configure no botão "Configurar" do addon
  // instalado: a página vem com o provedor e o token dele, para trocar o token.
  const sendInstalledConfig = (req: FastifyRequest, reply: FastifyReply) => {
    const selection = debridSelectionFor(req, req.params as { provider?: string; token?: string });
    const provider = selection.provider ?? DEFAULT_DEBRID_PROVIDER;
    return reply
      .header('cache-control', 'no-store')
      .type('text/html')
      .send(
        configController.generateConfigHTML(
          {
            debridProvider: selection.provider,
            // Só no campo do provedor dele: o outro saía preenchido com o token errado
            ...(selection.token ? tokensFor(provider, selection.token) : {}),
            tokenRefused: selection.token !== undefined && debridBackend(provider).isTokenRefused(selection.token)
          },
          ConfigService.requestOrigin(req.headers, req.protocol)
        )
      );
  };
  fastify.get('/:token/configure', sendInstalledConfig);
  fastify.get('/:provider/:token/configure', sendInstalledConfig);

  fastify.get('/', async (req, reply) => {
    const prefill = privateConfigPrefill();
    reply
      .header('cache-control', 'no-store')
      .type('text/html')
      .send(configController.generateConfigHTML(prefill, ConfigService.requestOrigin(req.headers, req.protocol)));
  });

  const sendStreams = async (
    req: FastifyRequest,
    reply: FastifyReply,
    selection: ReturnType<typeof debridSelectionFor>,
    type: string,
    id: string,
    routeToken?: { token: string }
  ) => {
    const fresh = (req.query as any)?.fresh;
    try {
      const extra = {
        debridProvider: selection.provider,
        token: selection.token,
        torboxToken: selection.torboxToken,
        realdebridToken: selection.realdebridToken,
        requestBaseUrl: ConfigService.requestOrigin(req.headers, req.protocol),
        forceFresh: fresh === '1' || fresh === 'true' || fresh === true ? true : undefined
      };
      let origin: SearchOrigin = 'fresh';
      const result = await streamController.handleStreamRequest({ type, id, extra }, (value) => { origin = value; });
      // Token curto demais é ignorado, e a lista sairia em P2P sem dizer o motivo
      const tooShort = routeToken && !selection.token && !StreamController.envDebridTokens();
      const base = config.baseUrlIsFallback ? extra.requestBaseUrl ?? config.baseUrl : config.baseUrl;
      const body = tooShort
        ? {
            streams: [
              StreamService.refusedTokenNotice(base, selection.provider ?? 'torbox', routeToken.token),
              ...result.streams
            ]
          }
        : // O AIOStreams mostraria o aviso como se fosse um stream
          result.streams.length === 0 && !/aiostreams/i.test(req.headers['user-agent'] ?? '')
          ? { streams: streamController.emptyNotices(result, { type, id, extra }) }
          : result;
      reply
        .header('cache-control', StreamController.cacheControlFor(result, { type, id }))
        .header('x-guindex-search', StreamController.searchSummary(result, origin, { type, id }))
        .header('x-guindex-request', currentRequestId() ?? '')
        .send(body);
    } catch (error) {
      // o caminho pode trazer o token do debrid ou a chave do addon: loga só o pedido
      console.error(`[GuIndex] ❌ Erro no endpoint de stream (${type}/${id}): ${error instanceof Error ? error.message : 'Unknown error'}`);
      reply.send({ streams: [] });
    }
  };

  fastify.all('/stream/:type/:id.json', async (req, reply) => {
    const { type, id } = req.params as any;
    await sendStreams(req, reply, debridSelectionFor(req), type, id);
  });

  fastify.all('/:token/stream/:type/:id.json', async (req, reply) => {
    const { token, type, id } = req.params as any;
    await sendStreams(req, reply, debridSelectionFor(req, { token }), type, id);
  });

  // Novo formato: /provider/token/stream/:type/:id.json
  fastify.all('/:provider/:token/stream/:type/:id.json', async (req, reply) => {
    const { provider, token, type, id } = req.params as any;

    if (typeof id === 'string' && id.startsWith(LIBRARY_ID_PREFIX)) {
      const tbToken = libraryToken(provider, token);
      if (!tbToken) {
        reply.send({ streams: [] });
        return;
      }
      try {
        const base = config.baseUrlIsFallback
          ? ConfigService.requestOrigin(req.headers, req.protocol) ?? config.baseUrl
          : config.baseUrl;
        const streams = await fetchLibraryStreams(tbToken, id, base);
        reply.header('cache-control', 'private, no-store').send({ streams });
      } catch (error) {
        console.error(`[GuIndex] ❌ Stream Minha TorBox (${id}): ${error instanceof Error ? error.message : 'Unknown error'}`);
        reply.send({ streams: [] });
      }
      return;
    }

    await sendStreams(req, reply, debridSelectionFor(req, { provider, token }), type, id, { token });
  });

  const respondProbeSuccess = (reply: FastifyReply) => {
    reply
      .status(204)
      .header('cache-control', 'no-store, max-age=0')
      .header('x-guindex-probe', 'ok')
      .send();
  };

  const handleResolveRequest = async (
    reply: FastifyReply,
    token: string,
    magnet?: string,
    originalUrl?: string,
    provider?: string,
    linkType?: string,
    ctx?: string,
    userIp?: string,
    requestBaseUrl?: string
  ) => {
    // Sem BASE_URL no env, o placeholder sai como http://localhost/...; o player
    // não alcança esse endereço, então troca pela origem pública do pedido.
    const redirectTo = (url: string) => {
      const localBase = `${config.baseUrl}/`;
      reply.redirect(
        config.baseUrlIsFallback && requestBaseUrl && url.startsWith(localBase)
          ? `${requestBaseUrl}/${url.slice(localBase.length)}`
          : url
      );
    };
    try {
      const context = StreamService.decodeStreamContext(ctx);
      const debridProvider = StreamService.extractDebridProvider(
        { debridProvider: provider },
        {}
      );
      const backend = debridBackend(debridProvider);
      const webDlUrl = backend.playsHttpLinks && linkType === 'webdl' ? originalUrl : undefined;
      if (!webDlUrl && !magnet) {
        reply.status(400).send({
          error: linkType === 'webdl' && !originalUrl ? 'URL is required for TorBox WebDL' : 'Magnet link is required'
        });
        return;
      }

      const directUrl = await streamController.processLinkForPlayback({
        ...(webDlUrl ? { url: webDlUrl } : { magnet }),
        token,
        provider: backend.provider,
        context,
        userIp
      });
      redirectTo(directUrl);
    } catch (error) {
      if (error instanceof DebridBlockedError) {
        // 451: o debrid recusou o arquivo por denúncia; outro play não vai funcionar
        reply.status(451).send({ error: 'infringing_file', message: error.userMessage });
        return;
      }
      if (error instanceof DebridAuthError) {
        console.warn(`[GuIndex] 🔑 Play com token recusado: ${error.message}`);
        redirectTo(config.refusedTokenVideoUrl);
        return;
      }
      console.error(`[GuIndex] ❌ Erro no processamento do magnet: ${error instanceof Error ? error.message : 'Unknown error'}`);
      reply.status(500).send({ error: 'Failed to process magnet link' });
    }
  };

  /** Play de um arquivo do catálogo "Minha TorBox": link direto do torrent da conta. */
  const handleLibraryResolve = async (
    reply: FastifyReply,
    token: string,
    provider: string | undefined,
    query: Record<string, unknown>,
    userIp?: string
  ) => {
    const tbToken = provider ? libraryToken(provider, token) : undefined;
    const torrentId = Number.parseInt(String(query.torrentId ?? ''), 10);
    const fileIdRaw = query.fileId === undefined ? undefined : Number.parseInt(String(query.fileId), 10);
    if (!tbToken || !Number.isSafeInteger(torrentId) || torrentId < 0 || (fileIdRaw !== undefined && !Number.isSafeInteger(fileIdRaw))) {
      reply.status(400).send({ error: 'torrentId inválido ou provedor sem biblioteca' });
      return;
    }
    try {
      reply.redirect(await TorboxService.accountFileLink(tbToken, torrentId, fileIdRaw, userIp));
    } catch (error) {
      console.error(`[GuIndex] ❌ Play Minha TorBox (torrent ${torrentId}): ${error instanceof Error ? error.message : 'Unknown error'}`);
      reply.status(502).send({ error: 'Falha ao pedir o link à TorBox' });
    }
  };

  type ResolveRouteValues = {
    token?: string | undefined;
    magnet?: string | undefined;
    provider?: string | undefined;
    ctx?: string | undefined;
    url?: string | undefined;
    linkType?: string | undefined;
  };

  const registerResolveRoute = (
    url: string,
    extractor: (req: FastifyRequest) => ResolveRouteValues
  ) => {
    fastify.route({
      method: ['GET', 'HEAD'],
      url,
      handler: async (req, reply) => {
        const started = Date.now();
        if (req.method === 'HEAD') {
          respondProbeSuccess(reply);
          return;
        }

        const { token, magnet, provider, ctx } = extractor(req);
        const linkType = (req.query as any)?.linkType as string | undefined;
        const originalUrl = (req.query as any)?.url as string | undefined;
        const userIp = publicClientIp(req.ip);
        const requestBaseUrl = ConfigService.requestOrigin(req.headers, req.protocol);

        if (!token) {
          reply.status(400).send({ error: 'Debrid token is required' });
          return;
        }
        // Tokens de RD/TorBox têm algumas dezenas de caracteres. Sem teto, cada
        // token inventado (até ~16 KiB na query) ficava guardado no estado por
        // token do RealDebridService.
        if (typeof token !== 'string' || token.length > MAX_DEBRID_TOKEN_LENGTH) {
          reply.status(400).send({ error: 'Invalid debrid token' });
          return;
        }

        if (linkType === 'library') {
          await handleLibraryResolve(reply, token, provider, req.query as Record<string, unknown>, userIp);
          console.info(`[GuIndex] 🔗 Resolve (${provider}/library) finalizado em ${Date.now() - started}ms`);
          return;
        }

        // Stream https com magnet: o TorBox toca a URL (WebDL); o RD, que não
        // toca HTTP, cai no magnet. handleResolveRequest escolhe.
        await handleResolveRequest(
          reply,
          token,
          magnet,
          linkType === 'webdl' ? originalUrl : undefined,
          provider,
          linkType,
          ctx,
          userIp,
          requestBaseUrl
        );
        console.info(`[GuIndex] 🔗 Resolve (${provider}/${linkType}) finalizado em ${Date.now() - started}ms`);
      }
    });
  };

  registerResolveRoute('/resolve', (req) => {
    const query = req.query as any;
    const provider = query.debridProvider ?? query.provider;
    const token = query.token || 
                  (provider === 'torbox' ? (query.torboxToken || query.tbToken) : (query.realdebridToken || query.rdToken));

    return {
      token: token,
      magnet: query.magnet,
      provider: provider,
      ctx: query.ctx,
      url: query.url,
      linkType: query.linkType
    };
  });

  registerResolveRoute('/resolve/:token/:magnet', (req) => {
    const params = req.params as { token?: string; magnet?: string };
    const query = req.query as { ctx?: string; debridProvider?: string; provider?: string; url?: string; linkType?: string };
    return {
      token: params.token,
      magnet: params.magnet,
      provider: query.debridProvider ?? query.provider,
      ctx: query.ctx,
      url: query.url,
      linkType: query.linkType
    };
  });

  // Novo formato consistente: /provider/token/resolve
  registerResolveRoute('/:provider/:token/resolve', (req) => {
    const { provider, token } = req.params as { provider: string; token: string };
    const query = req.query as any;
    return {
      token,
      provider,
      magnet: query.magnet,
      ctx: query.ctx,
      url: query.url,
      linkType: query.linkType
    };
  });

  for (const video of ['downloading.mp4', 'token-invalido.mp4']) {
    fastify.get(`/placeholder/${video}`, (_req, reply) => reply.sendFile(video));
  }

  // Health check para Docker/Render/Kubernetes
  fastify.get('/health', async (req, reply) => {
    const base = { status: 'ok', timestamp: Date.now() };
    // O estado interno só sai com a ADDON_ACCESS_KEY em ?key=. A versão também
    // aparece fora do modo privado, onde o /configure já a mostra a todos.
    if (!isAccessKey((req.query as { key?: unknown }).key)) {
      reply.send(isPrivateMode() ? base : { ...base, build: BUILD_INFO });
      return;
    }
    reply.header('cache-control', 'no-store').send({
      ...base,
      build: BUILD_INFO,
      uptime_s: Math.round(process.uptime()),
      rss_mb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      ...StreamController.diagnostics(),
      torrent_indexer: TorrentIndexerProvider.diagnostics()
    });
  });

  return fastify;
}
