/**
 * Config Controller
 * Gera o manifest Stremio e a pagina de configuracao do addon.
 */

import { LIBRARY_CATALOG_ENABLED, LIBRARY_ID_PREFIX, LIBRARY_TYPE, libraryCatalogManifestEntry } from '../services/torbox-library.js';
import type { AddonManifest } from '../models/config-model.js';
import { ConfigService } from '../services/config-service.js';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { publicFile } from '../utils/public-dir.js';
import { BUILD_INFO } from '../utils/build-info.js';

/**
 * URL de um script de public/ com a versão (hash do conteúdo). O estático tem
 * cache de 1 dia, então a URL precisa mudar quando o arquivo muda.
 */
function versionedScriptUrl(name: string): string {
  const file = publicFile(name);
  try {
    const hash = createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 12);
    return `/${name}?v=${hash}`;
  } catch (error) {
    console.warn(`[GuIndex] ⚠️ Não li ${file} para versionar o script; cache do navegador pode servir versão antiga:`, error);
    return `/${name}`;
  }
}
const CONFIG_PAGE_SCRIPT_URL = versionedScriptUrl('config-page.js');
const QRCODE_SCRIPT_URL = versionedScriptUrl('qrcode.js');

/** Rodapé: o commit que está no ar e quando a imagem foi montada. */
const BUILD_LINE = BUILD_INFO.revision === 'unknown'
  ? 'Versão unknown'
  : `Versão ${BUILD_INFO.revision}` + (BUILD_INFO.time === 'unknown' ? '' : `, de ${BUILD_INFO.time.slice(0, 16).replace('T', ' ')} UTC`);

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
};

/** Escapes user-provided text before it is interpolated into HTML (see audit 28/10). */
export function escapeHtml(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}


export class ConfigController {
  private config = ConfigService.loadConfig();

  /** O manifest só depende de isConfigured e de variáveis de ambiente lidas no boot */
  private static manifestCache = new Map<string, AddonManifest>();

  /**
   * `withLibrary`: o pedido tem token TorBox, e o manifest leva o catálogo
   * "Minha TorBox" (catalog/meta/stream com prefixo gdxlib:).
   */
  createAddonManifest(isConfigured: boolean = false, withLibrary: boolean = false): AddonManifest {
    const library = withLibrary && isConfigured && LIBRARY_CATALOG_ENABLED;
    const key = `${isConfigured}|${library}`;
    const cached = ConfigController.manifestCache.get(key);
    if (cached) {
      return cached;
    }
    const manifest = this.buildAddonManifest(isConfigured);
    if (library) {
      manifest.catalogs = [libraryCatalogManifestEntry()];
      manifest.types = [...manifest.types, LIBRARY_TYPE];
      manifest.idPrefixes = [...manifest.idPrefixes, LIBRARY_ID_PREFIX];
      manifest.resources = [
        { name: 'stream', types: ['movie', 'series', LIBRARY_TYPE], idPrefixes: ['tt', LIBRARY_ID_PREFIX] },
        { name: 'catalog', types: [LIBRARY_TYPE] },
        { name: 'meta', types: [LIBRARY_TYPE], idPrefixes: [LIBRARY_ID_PREFIX] }
      ];
    }
    ConfigController.manifestCache.set(key, manifest);
    return manifest;
  }

  private buildAddonManifest(isConfigured: boolean): AddonManifest {
    return {
      id: 'org.guindex.addon',
      version: '2.2.0',
      name: 'GuIndex',
      description:
        'Addon brasileiro para Stremio. Busca torrents nacionais via torrent-indexer e resolve via Real-Debrid ou TorBox.',
      catalogs: [],
      resources: ['stream'],
      types: ['movie', 'series'],
      idPrefixes: ['tt'],
      logo: 'https://raw.githubusercontent.com/module195/guindex/main/public/logo.png',
      behaviorHints: {
        adult: false,
        p2p: false,
        configurable: true,
        configurationRequired: !isConfigured
      },
      config: [
        {
          key: 'debridProvider',
          type: 'select',
          title: 'Provedor Debrid',
          description: 'Escolha qual provedor premium será usado para reproduzir.',
          options: ['torbox', 'realdebrid'],
          default: 'torbox'
        },
        {
          key: 'realdebridToken',
          type: 'text',
          title: 'Token API Real-Debrid',
          description: 'Seu token da API Real-Debrid para acessar links premium'
        },
        {
          key: 'torboxToken',
          type: 'text',
          title: 'Token API TorBox',
          description: 'Seu token da API TorBox para acessar links premium'
        }
      ],
      ...(process.env.STREMIO_ISSUER && process.env.STREMIO_SIGNATURE
        ? {
            stremioAddonsConfig: {
              issuer: process.env.STREMIO_ISSUER.trim(),
              signature: process.env.STREMIO_SIGNATURE.trim()
            }
          }
        : {})
    };
  }

  generateConfigHTML(
    config?: { realdebridToken?: string; torboxToken?: string; debridProvider?: string; tokenRefused?: boolean },
    requestBaseUrl?: string
  ): string {
    const provider = config?.debridProvider ?? 'torbox';
    // Sem BASE_URL no env, o padrão é localhost, que o navegador do usuário não
    // alcança: vale a origem pública do pedido.
    const baseUrl = this.config.baseUrlIsFallback && requestBaseUrl ? requestBaseUrl : this.config.baseUrl;

    return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>GuIndex - Addon Stremio BR</title>
  <meta name="description" content="Configure o GuIndex para Stremio com TorBox ou Real-Debrid e instale com 1 clique.">
  <meta property="og:title" content="GuIndex - Configuração do addon Stremio">
  <meta property="og:description" content="Painel oficial do GuIndex para configurar token, gerar manifest e instalar no Stremio.">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${escapeHtml(baseUrl)}/configure">
  <meta property="og:image" content="${escapeHtml(baseUrl)}/logo.png">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="GuIndex - Configuração do addon">
  <meta name="twitter:description" content="Configure e instale o GuIndex no Stremio.">
  <meta name="twitter:image" content="${escapeHtml(baseUrl)}/logo.png">
  <meta name="theme-color" content="#10b981">
  <meta name="referrer" content="no-referrer">
  <link rel="icon" type="image/jpeg" href="/logo-144.jpg">
  <style>
    :root {
      --bg: #08080d;
      --surface: #111118;
      --surface-2: #191920;
      --border: #25252f;
      --accent: #10b981;
      --accent-hover: #059669;
      --accent-glow: rgba(16, 185, 129, 0.12);
      --accent-2: #6366f1;
      --text: #e4e4e7;
      --text-dim: #b4b4bd;
      --text-xdim: #a1a1aa;
      --danger: #ef4444;
    }
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: Inter, system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 20px;
      background-image:
        radial-gradient(ellipse at 30% 20%, rgba(16, 185, 129, 0.06) 0%, transparent 50%),
        radial-gradient(ellipse at 70% 80%, rgba(99, 102, 241, 0.04) 0%, transparent 50%);
    }
    .card {
      width: 100%; max-width: 460px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 32px;
      box-shadow: 0 8px 32px rgba(0,0,0,0.5);
    }
    .header { text-align: center; margin-bottom: 24px; }
    .logo-wrap {
      width: 72px;
      height: 72px;
      margin: 0 auto 10px;
      border-radius: 18px;
      padding: 10px;
      background:
        linear-gradient(140deg, rgba(16, 185, 129, 0.18), rgba(99, 102, 241, 0.12)),
        var(--surface-2);
      border: 1px solid rgba(16, 185, 129, 0.25);
      box-shadow: 0 8px 24px rgba(16, 185, 129, 0.12);
    }
    .logo-mark {
      width: 100%;
      height: 100%;
      display: block;
      object-fit: contain;
    }
    .logo { font-size: 32px; font-weight: 800; letter-spacing: -1px; }
    .logo span { color: var(--accent); }
    .badge {
      display: inline-block;
      background: var(--accent-glow);
      color: var(--accent);
      font-size: 11px;
      font-weight: 600;
      padding: 3px 10px;
      border-radius: 20px;
      margin-top: 6px;
      border: 1px solid rgba(16,185,129,0.15);
    }
    .subtitle { font-size: 13px; color: var(--text-dim); margin-top: 8px; line-height: 1.5; }
    .info-box {
      background: rgba(16,185,129,0.06);
      border: 1px solid rgba(16,185,129,0.15);
      border-radius: 10px;
      padding: 12px 14px;
      margin-bottom: 20px;
      font-size: 13px;
      line-height: 1.6;
      color: var(--text-dim);
    }
    .info-box a { color: var(--accent); text-decoration: none; font-weight: 600; }
    .info-box a:hover { text-decoration: underline; }
    .form-group { margin-bottom: 16px; }
    .status-row {
      display: grid;
      gap: 8px;
      grid-template-columns: 1fr 1fr;
      margin-bottom: 12px;
    }
    .status-chip {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 11px;
      color: var(--text-dim);
      line-height: 1.4;
    }
    .status-chip strong {
      color: var(--text);
      font-weight: 700;
      display: block;
      margin-bottom: 1px;
      font-size: 10px;
      letter-spacing: 0.4px;
      text-transform: uppercase;
    }
    .status-chip.ok {
      border-color: rgba(16, 185, 129, 0.35);
      background: rgba(16, 185, 129, 0.09);
      color: #a7f3d0;
    }
    label { display: block; font-size: 12px; font-weight: 600; margin-bottom: 5px; color: var(--text); letter-spacing: 0.3px; }
    .helper { font-size: 13px; line-height: 1.5; color: var(--text-xdim); margin-top: 3px; }
    select, input[type="text"] {
      width: 100%; padding: 10px 12px;
      background: var(--bg); border: 1px solid var(--border);
      border-radius: 8px; color: var(--text);
      font-size: 13px; font-family: inherit;
      transition: border-color 0.2s, box-shadow 0.2s;
      outline: none;
    }
    select:focus, input[type="text"]:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-glow); }
    input[aria-invalid="true"] { border-color: var(--danger); }
    .field-error { display: none; font-size: 12px; color: #fca5a5; margin: -6px 0 14px; line-height: 1.5; }
    input::placeholder { color: var(--text-xdim); }
    .btn {
      width: 100%; padding: 11px;
      background: var(--accent); color: #000;
      border: none; border-radius: 8px;
      font-size: 14px; font-weight: 700;
      font-family: inherit; cursor: pointer;
      transition: background 0.2s, transform 0.1s;
      margin-top: 4px; letter-spacing: 0.3px;
    }
    :is(button, a, select, input):focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .btn:hover { background: var(--accent-hover); }
    .btn:active { transform: scale(0.98); }
    .btn[disabled] {
      opacity: 0.5;
      cursor: not-allowed;
      pointer-events: none;
    }
    .links { margin-top: 16px; text-align: center; font-size: 13px; color: var(--text-xdim); line-height: 2; }
    .links a { color: var(--accent); text-decoration: none; font-weight: 500; }
    .links a:hover { text-decoration: underline; }
    .divider { height: 1px; background: var(--border); margin: 18px 0; }
    .aio-box {
      background: var(--bg); border: 1px solid var(--border);
      border-radius: 10px; padding: 12px 14px; font-size: 13px;
    }
    .aio-box strong { display: block; margin-bottom: 4px; font-size: 12px; color: var(--text); }
    .aio-box button {
      width: 100%; text-align: left; font-family: ui-monospace, Consolas, monospace;
      display: block; background: var(--surface-2);
      padding: 8px 10px; border-radius: 6px;
      font-size: 12px; word-break: break-all;
      color: var(--accent); margin-top: 5px;
      cursor: pointer; transition: background 0.2s;
      border: 1px solid var(--border);
    }
    .aio-box button:hover { background: var(--border); }
    .footer {
      margin-top: 20px; text-align: center;
      font-size: 12px; color: var(--text-xdim); line-height: 1.8;
    }
    .footer a { color: #a5b4fc; text-decoration: none; }
    .footer a:hover { text-decoration: underline; }
    .star-btn {
      display: inline-flex; align-items: center; gap: 4px;
      background: var(--surface-2); color: var(--text-dim);
      border: 1px solid var(--border);
      padding: 4px 10px; border-radius: 6px;
      font-size: 11px; font-weight: 500; text-decoration: none;
      transition: border-color 0.2s, color 0.2s;
      margin: 2px;
    }
    .star-btn:hover { border-color: var(--accent); color: var(--accent); text-decoration: none; }
    .toast {
      position: fixed; bottom: 24px; left: 50%;
      transform: translateX(-50%) translateY(80px);
      background: var(--accent); color: #000;
      padding: 10px 20px; border-radius: 8px;
      font-size: 13px; font-weight: 600;
      opacity: 0; transition: transform 0.3s, opacity 0.3s;
      z-index: 1100;
    }
    .toast.show { transform: translateX(-50%) translateY(0); opacity: 1; }
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.72);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 20px;
      z-index: 1000;
    }
    .modal-backdrop.show { display: flex; }
    .modal {
      width: 100%;
      max-width: 540px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      box-shadow: 0 12px 44px rgba(0, 0, 0, 0.6);
      overflow: hidden;
    }
    .modal-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 16px;
      border-bottom: 1px solid var(--border);
    }
    .modal-title {
      font-size: 14px;
      font-weight: 700;
      letter-spacing: 0.2px;
    }
    .modal-close {
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text);
      border-radius: 6px;
      width: 30px;
      height: 30px;
      cursor: pointer;
      font-size: 16px;
      line-height: 1;
    }
    .modal-body {
      padding: 16px;
      display: grid;
      gap: 14px;
    }
    .modal-grid {
      display: grid;
      gap: 14px;
      grid-template-columns: 1.15fr 0.85fr;
    }
    .modal-panel {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
    }
    .modal-panel h3 {
      font-size: 12px;
      margin-bottom: 8px;
      color: var(--text);
      letter-spacing: 0.2px;
    }
    .modal-panel p {
      font-size: 13px;
      color: var(--text-dim);
      line-height: 1.5;
      margin-bottom: 10px;
    }
    .modal-url {
      font-size: 12px;
      color: var(--accent);
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 8px;
      word-break: break-all;
      margin-top: 8px;
    }
    .modal-actions {
      display: grid;
      gap: 8px;
    }
    .modal-btn {
      width: 100%;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text);
      border-radius: 8px;
      padding: 10px;
      font-size: 12px;
      font-weight: 600;
      text-decoration: none;
      text-align: center;
      cursor: pointer;
      font-family: inherit;
    }
    .modal-btn:hover { border-color: var(--accent); color: var(--accent); }
    .modal-btn.primary {
      background: var(--accent);
      color: #000;
      border-color: transparent;
    }
    .modal-btn.primary:hover { background: var(--accent-hover); color: #000; }
    .qr-shell {
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 10px;
      background:
        linear-gradient(135deg, rgba(16, 185, 129, 0.08), rgba(99, 102, 241, 0.06)),
        var(--surface-2);
      box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.03);
    }
    .qr {
      width: 100%;
      max-width: 170px;
      aspect-ratio: 1 / 1;
      margin: 0 auto;
      border-radius: 10px;
      border: 1px solid #d4d4d8;
      background: #fff;
      display: block;
      object-fit: contain;
      padding: 8px;
    }
    /* No celular não dá para escanear a própria tela */
    @media (hover: none) and (pointer: coarse) {
      .qr-panel { display: none; }
      .modal-grid { grid-template-columns: 1fr; }
    }
    @media (max-width: 640px) {
      .card { padding: 22px; }
      .modal-grid { grid-template-columns: 1fr; }
      .status-row { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body data-base-url="${escapeHtml(baseUrl)}"${config?.tokenRefused ? ' data-token-refused="true"' : ''}>
  <div class="card">
    <div class="header">
      <div class="logo-wrap">
        <img class="logo-mark" src="/logo-144.jpg" width="144" height="144" alt="GuIndex logo">
      </div>
      <div class="logo">Gu<span>Index</span></div>
      <div class="badge">v2.2.0 &bull; Open Source</div>
      <div class="subtitle">
        Addon Stremio para torrents brasileiros<br>
        via Real-Debrid ou TorBox
      </div>
    </div>

    <form id="configForm">
      <div class="status-row">
        <div class="status-chip" id="providerChip"><strong>PROVEDOR</strong>TorBox</div>
        <div class="status-chip" id="tokenChip"><strong>TOKEN</strong>Pendente</div>
      </div>

      <div class="form-group">
        <label for="provider">PROVEDOR DEBRID</label>
        <select id="provider">
          <option value="torbox" ${provider === 'torbox' ? 'selected' : ''}>TorBox</option>
          <option value="realdebrid" ${provider === 'realdebrid' ? 'selected' : ''}>Real-Debrid</option>
        </select>
        <div class="helper">Serviço pago que baixa o torrent por você e entrega o vídeo. É preciso ter conta em um deles. Na dúvida, escolha o TorBox: ele mostra o que já toca na hora.</div>
      </div>

      <div class="form-group" id="rdGroup" style="display:${provider === 'torbox' ? 'none' : 'block'}">
        <label for="rdToken">TOKEN REAL-DEBRID</label>
        <input type="text" id="rdToken" placeholder="Cole seu token aqui" value="${escapeHtml(config?.realdebridToken)}">
        <div class="helper"><a href="https://real-debrid.com/apitoken" target="_blank" style="color:var(--accent)">Abrir a página do token &rarr;</a> Entre na sua conta e copie o código de letras e números que aparece no quadro.</div>
      </div>

      <div class="form-group" id="tbGroup" style="display:${provider === 'torbox' ? 'block' : 'none'}">
        <label for="tbToken">TOKEN TORBOX</label>
        <input type="text" id="tbToken" placeholder="Cole seu token aqui" value="${escapeHtml(config?.torboxToken)}">
        <div class="helper"><a href="https://torbox.app/settings" target="_blank" style="color:var(--accent)">Abrir a página do token &rarr;</a> Entre na sua conta e, em <b>API Key</b>, copie o código. O token é a chave da sua conta.</div>
      </div>

      <div id="tokenError" class="field-error" role="alert"></div>

      <button type="submit" id="installBtn" class="btn">Instalar addon</button>

      <div class="info-box" style="margin-top:14px; margin-bottom:0; background:rgba(99,102,241,0.08); border-color:rgba(99,102,241,0.2)">
        <strong style="color:var(--text); font-size:12px; display:block; margin-bottom:4px">Como configurar</strong>
        1) Escolha o provedor (TorBox ou Real-Debrid).<br>
        2) Cole o token correspondente.<br>
        3) Clique em "Instalar addon" e escolha como abrir.<br>
        O token vai só dentro da URL do addon: esta página não o guarda nem o manda a outro site. Quem tiver a URL usa a sua conta, então não a mostre a ninguém.
      </div>

      <div class="info-box" style="margin-top:14px; margin-bottom:0">
        <strong style="color:var(--text); font-size:12px; display:block; margin-bottom:4px">O que os selos querem dizer</strong>
        <b>TB+</b> ou <b>RD+</b>: já está no debrid e toca na hora.<br>
        <b>TB⏳</b>: precisa baixar antes; toque, espere alguns minutos e toque de novo.<br>
        <b>RD</b>: o Real-Debrid não informa; pode tocar na hora ou precisar baixar.<br>
        <b>Sem selo</b>, com nome como <b>FenixFlix</b>: link direto do servidor de outro addon. Toca na hora e não passa pelo seu debrid.<br>
        Vem primeiro o que toca na hora, com as dubladas na frente. Os selos <b>CAM</b> e <b>3D</b> avisam o que evitar e ficam no fim.
      </div>
    </form>

    <div class="divider"></div>

    <div class="aio-box">
      <strong>&#128225; URL para AIOStreams</strong>
      <div class="helper">Toque para copiar. Com o token preenchido acima, a URL já sai pronta; aqui ele aparece escondido.</div>
      <button type="button" id="aioUrl" aria-label="Copiar a URL para AIOStreams">${escapeHtml(baseUrl)}/torbox/TOKEN/manifest.json</button>
    </div>

    <div class="divider"></div>

    <div style="text-align:center">
      <a class="star-btn" href="https://github.com/module195/guindex" target="_blank">&#11088; Dar estrela no GuIndex</a>
    </div>

    <div class="footer">
      Feito por <a href="https://github.com/GuickerZ" target="_blank">@GuickerZ</a>
      &bull; <a href="https://github.com/module195/guindex" target="_blank">Código fonte</a>
      &bull; <a href="https://github.com/module195/guindex/issues" target="_blank">Reportar bug</a>
      <br>${BUILD_LINE}
    </div>
  </div>

  <div class="modal-backdrop" id="installModal" aria-hidden="true">
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="modalTitle">
      <div class="modal-head">
        <div id="modalTitle" class="modal-title">Instalar o addon</div>
        <button type="button" class="modal-close" id="closeModal" aria-label="Fechar">&times;</button>
      </div>
      <div class="modal-body">
        <div class="modal-grid">
          <div class="modal-panel">
            <h3>Neste aparelho</h3>
            <p>Toque em abrir no Stremio e confirme. Se o app não abrir, copie a URL e, no Stremio, vá em <b>Addons</b>, toque em <b>Adicionar addon</b> (ou cole no campo de busca) e cole a URL.</p>
            <div class="modal-actions">
              <button type="button" class="modal-btn primary" id="openInStremioBtn">Abrir no Stremio</button>
              <button type="button" class="modal-btn" id="copyFromModalBtn">Copiar URL de instalação</button>
              <a id="installWebLink" class="modal-btn" href="#" target="_blank" rel="noopener noreferrer">Instalar no Stremio Web</a>
            </div>
            <div id="modalUrl" class="modal-url"></div>
            <p style="margin:8px 0 0">Esta URL leva o seu token: não a mostre nem a publique.</p>
          </div>

          <div class="modal-panel qr-panel">
            <h3>No celular</h3>
            <p>Aponte a câmera do celular: esta página abre lá, já preenchida. O código leva o seu token, não o mostre a ninguém.</p>
            <div class="qr-shell">
              <img id="installQr" class="qr" alt="QR code de instalação">
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>

  <div class="toast" id="toast"></div>

  <script src="${QRCODE_SCRIPT_URL}"></script>
  <script src="${CONFIG_PAGE_SCRIPT_URL}"></script>
</body>
</html>`;
  }
}
