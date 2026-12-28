/**
 * Stream Service
 */

import { DEFAULT_DEBRID_PROVIDER, type DebridProvider } from '../models/debrid-model.js';
import type { SourceStream, StreamContext } from '../models/source-model.js';
import type { StremioStream, StremioStreamBehaviorHints } from '../models/stream-model.js';
import { LANGUAGE_FLAG_MAP, appendFilenameTag, detectReleaseLanguages } from './audio-language.js';
import { streamInfoHash } from '../utils/btih.js';

/** Limite de trackers por stream: o bastante para achar peers sem inchar a resposta */
const MAX_STREAM_TRACKERS = 15;

const LANGUAGE_DISPLAY_ALIASES: Record<string, string> = {
  portuguese: 'Portuguese',
  portugues: 'Portuguese',
  'pt-br': 'Portuguese',
  'pt br': 'Portuguese',
  ptbr: 'Portuguese',
  brazilian: 'Portuguese',
  'brazilian portuguese': 'Portuguese',
  dublado: 'Portuguese',
  dublada: 'Portuguese',
  english: 'English',
  ingles: 'English',
  eng: 'English',
  en: 'English',
  spanish: 'Spanish',
  espanhol: 'Spanish',
  espanol: 'Spanish',
  spa: 'Spanish',
  es: 'Spanish',
  castellano: 'Spanish',
  latino: 'Spanish',
  french: 'French',
  frances: 'French',
  fre: 'French',
  fra: 'French',
  fr: 'French',
  italian: 'Italian',
  italiano: 'Italian',
  ita: 'Italian',
  it: 'Italian',
  german: 'German',
  alemao: 'German',
  ger: 'German',
  deu: 'German',
  de: 'German',
  japanese: 'Japanese',
  japones: 'Japanese',
  jpn: 'Japanese',
  ja: 'Japanese',
  korean: 'Korean',
  coreano: 'Korean',
  kor: 'Korean',
  ko: 'Korean',
  chinese: 'Chinese',
  chines: 'Chinese',
  mandarin: 'Chinese',
  mandarim: 'Chinese',
  chi: 'Chinese',
  zho: 'Chinese',
  zh: 'Chinese',
  russian: 'Russian',
  russo: 'Russian',
  rus: 'Russian',
  ru: 'Russian',
  hindi: 'Hindi',
  hin: 'Hindi',
  hi: 'Hindi',
  arabic: 'Arabic',
  arabe: 'Arabic',
  turkish: 'Turkish',
  turco: 'Turkish',
  tur: 'Turkish',
  tr: 'Turkish',
  polish: 'Polish',
  polones: 'Polish',
  pol: 'Polish',
  pl: 'Polish',
  dutch: 'Dutch',
  holandes: 'Dutch',
  nld: 'Dutch',
  nl: 'Dutch',
  swedish: 'Swedish',
  sueco: 'Swedish',
  swe: 'Swedish',
  sv: 'Swedish',
  norwegian: 'Norwegian',
  noruegues: 'Norwegian',
  nor: 'Norwegian',
  no: 'Norwegian',
  danish: 'Danish',
  dinamarques: 'Danish',
  dan: 'Danish',
  da: 'Danish',
  finnish: 'Finnish',
  finlandes: 'Finnish',
  fin: 'Finnish',
  fi: 'Finnish',
  czech: 'Czech',
  tcheco: 'Czech',
  ces: 'Czech',
  cs: 'Czech',
  hungarian: 'Hungarian',
  hungaro: 'Hungarian',
  hun: 'Hungarian',
  hu: 'Hungarian',
  ukrainian: 'Ukrainian',
  ucraniano: 'Ukrainian',
  ukr: 'Ukrainian',
  uk: 'Ukrainian'
};

/** Marcas de imagem do nome do release. "DV" só em maiúsculas: em minúsculas pode ser do título. */
const FORMAT_MARKS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:^|[^A-Za-z0-9])(?:DV|DoVi|DOVI|[Dd]olby[ ._]?[Vv]ision)(?![A-Za-z0-9])/, 'Dolby Vision'],
  [/(?:^|[^a-z0-9])hdr(?:10)?(?![a-z0-9]|\+)/i, 'HDR'],
  [/(?:^|[^a-z0-9])hdr10(?:\+|plus)/i, 'HDR10+'],
];
const SOURCE_MARKS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:^|[^a-z])(?:bd)?remux(?![a-z])/i, 'BluRay sem compressão (REMUX)'],
  [/(?:^|[^a-z])(?:blu[ ._-]?ray|bdrip|brrip)(?![a-z])/i, 'BluRay'],
  [/(?:^|[^a-z])web[ ._-]?dl(?![a-z])/i, 'WEB-DL'],
  [/(?:^|[^a-z])web[ ._-]?rip(?![a-z])/i, 'WEBRip'],
  [/(?:^|[^a-z])hdtv(?![a-z])/i, 'HDTV'],
  [/(?:^|[^a-z])dvd[ ._-]?rip(?![a-z])/i, 'DVDRip'],
];
const DVDSCR_REGEX = /(?:^|[^a-z])(?:dvd[ ._-]?scr|screener)(?![a-z])/i;

/** Nomes em português para a linha de áudio do stream. */
const LANGUAGE_PT_NAMES: Record<string, string> = {
  Portuguese: 'português',
  English: 'inglês',
  Spanish: 'espanhol',
  French: 'francês',
  Italian: 'italiano',
  German: 'alemão',
  Japanese: 'japonês',
  Korean: 'coreano',
  Chinese: 'chinês',
  Cantonese: 'cantonês',
  Russian: 'russo',
  Hindi: 'hindi',
  Arabic: 'árabe',
  Turkish: 'turco',
  Polish: 'polonês',
  Dutch: 'holandês',
  Swedish: 'sueco',
  Norwegian: 'norueguês',
  Danish: 'dinamarquês',
  Finnish: 'finlandês',
  Czech: 'tcheco',
  Hungarian: 'húngaro',
  Ukrainian: 'ucraniano',
  Thai: 'tailandês',
};

interface StreamMetadataOptions {
  fallbackMagnet?: string;
  forceNotWebReady?: boolean;
  /** O debrid já tem o torrent (cacheado); padrão: `cached` do stream */
  debridReady?: boolean;
  debridProvider?: DebridProvider;
  /** true quando a URL resolve via debrid (há token); padrão: qualquer URL que não seja magnet */
  viaDebrid?: boolean;
}

export class StreamService {
  static createStreamMetadata(
    sourceStream: SourceStream,
    url: string,
    options?: StreamMetadataOptions
  ): StremioStream {
    const displayFileName = StreamService.pickDisplayFileName(sourceStream);
    const fallbackTitle = displayFileName || sourceStream.title || 'Unknown file';
    const displayTitle = displayFileName || sourceStream.title || fallbackTitle;
    const normalizedLanguages = StreamService.detectLanguages(sourceStream);
    const debridProvider = options?.debridProvider ?? DEFAULT_DEBRID_PROVIDER;
    const isReady = options?.debridReady ?? sourceStream.cached ?? false;
    const providerLabel = debridProvider === 'torbox' ? 'TB' : 'RD';
    const readyLabel =
      debridProvider === 'torbox'
        ? isReady
          ? `${providerLabel}+`
          : `${providerLabel}⏳`
        : isReady
          ? `${providerLabel}+`
          : providerLabel;
    let formattedTitle = displayTitle;
    if (formattedTitle.includes('/')) {
      const parts = formattedTitle.split('/');
      const fileName = parts.pop();
      const folderPath = parts.join('/');
      formattedTitle = `📂 ${folderPath}\n📄 ${fileName}`;
    }

    const langFlags = StreamService.buildLanguageTag(normalizedLanguages);
    const flagString = langFlags ? ` ${langFlags}` : '';
    const providerName = 'GuIndex';
    // Sem token a URL é o magnet (P2P): o rótulo [RD]/[TB] faria o parser do AIOStreams
    // tratar o stream como debrid.
    const viaDebrid = options?.viaDebrid ?? !url.startsWith('magnet:');
    const labelPrefix = viaDebrid ? `[${readyLabel}]` : '';
    
    let displayName: string;
    // CAM e 3D no nome: com só "1080p", eles pareciam um WEB-DL comum
    const camWarning = sourceStream.quality === 'CAM' ? ' ⚠️' : ' ⚠️ CAM';
    const warning = (sourceStream.cam ? camWarning : '') + (sourceStream.is3d ? ' 3D' : '');
    if (debridProvider === 'torbox' || sourceStream.direct) {
      displayName = `${labelPrefix}${flagString} ${StreamService.buildTorboxName(sourceStream, displayTitle)}${warning}`.trim();
    } else {
      const detail = [sourceStream.quality, sourceStream.source?.trim()].filter(Boolean).join(' · ');
      displayName = `${labelPrefix ? `${labelPrefix} ` : ''}${providerName}${flagString}\n${detail || 'Resolução não informada'}${warning}`;
    }

    const richInfo: string[] = [StreamService.describeAudio(sourceStream, normalizedLanguages)];
    const format = StreamService.describeFormat(sourceStream);
    if (format) richInfo.push(format);
    const episodes = StreamService.describeEpisodes(sourceStream);
    if (episodes) richInfo.push(episodes);
    const wait = StreamService.describeWait(sourceStream, viaDebrid, debridProvider, isReady);
    if (wait) richInfo.push(wait);
    if (sourceStream.cam) richInfo.push('⚠️ Gravado no cinema: imagem e som ruins');
    if (!sourceStream.cam && DVDSCR_REGEX.test(StreamService.releaseText(sourceStream))) {
      richInfo.push('⚠️ Cópia de divulgação (DVDSCR): imagem inferior');
    }
    if (sourceStream.is3d) richInfo.push('👓 Vídeo 3D: numa TV comum aparecem duas imagens');
    if (sourceStream.uncertainEpisode) richInfo.push('❔ Confira o nome: pode não ter este episódio');
    if (sourceStream.inLibrary) {
      richInfo.push('🗃️ Já está na sua TorBox');
    }
    if (sourceStream.contextString) {
      richInfo.push(`📌 ${sourceStream.contextString}`);
    }
    const mediaInfo: string[] = [];
    if (sourceStream.videoQuality) mediaInfo.push(`📺 Vídeo: ${StreamService.ratingOutOfTen(sourceStream.videoQuality)}`);
    if (sourceStream.audioQuality) mediaInfo.push(`🎧 Áudio: ${StreamService.ratingOutOfTen(sourceStream.audioQuality)}`);
    if (mediaInfo.length > 0) richInfo.push(mediaInfo.join(' | '));
    
    if (sourceStream.genres && sourceStream.genres.length > 0) {
      richInfo.push(`🎭 ${sourceStream.genres.join(', ')}`);
    }
    if (sourceStream.subtitles && sourceStream.subtitles.length > 0) {
      richInfo.push(`🔤 Legendas: ${sourceStream.subtitles.join(', ')}`);
    }
    
    const extraInfo: string[] = [];
    if (sourceStream.duration) extraInfo.push(`⏱️ ${sourceStream.duration}`);
    if (sourceStream.classification) extraInfo.push(`🔞 ${sourceStream.classification}`);
    if (extraInfo.length > 0) richInfo.push(extraInfo.join(' | '));

    const metadata: StremioStream = {
      name: displayName,
      title: formattedTitle,
      url
    };

    metadata.title = `${formattedTitle}\n\n${richInfo.join('\n')}`;

    const infoHash = streamInfoHash(sourceStream);
    // Também no link de resolve do debrid: o AIOStreams deduplica por hash:fileIdx e o
    // Reconfigure Service só atua em streams debrid com infoHash.
    if (infoHash) {
      metadata.infoHash = infoHash;
      // Sem sources o Stremio acha peers só pelo DHT, e o AIOStreams (Service Wrap)
      // adiciona o magnet no debrid sem trackers
      metadata.sources = StreamService.buildSources(sourceStream, infoHash);
    }
    // Pack sem o tamanho do episódio: o total vai como tamanho da pasta. Como tamanho do
    // vídeo, um episódio aparecia com 20 GB, e os filtros do AIOStreams o tiravam.
    const videoSize = sourceStream.packSize ? undefined : sourceStream.size;
    const folderSize = sourceStream.folderSize ?? (sourceStream.packSize ? sourceStream.size : undefined);
    if (videoSize != undefined) {
      metadata.size = videoSize;
    }
    if (sourceStream.seeders != undefined) {
      metadata.seeders = sourceStream.seeders;
    }
    if (sourceStream.fileIdx != undefined && sourceStream.fileIdx >= 0) {
      metadata.fileIdx = sourceStream.fileIdx;
    }
    if (sourceStream.quality) {
      metadata.quality = sourceStream.quality;
    }
    if (normalizedLanguages.length > 0) {
      metadata.languages = normalizedLanguages;
    }

    const behaviorHints: StremioStreamBehaviorHints = {};
    const shouldForceNotWebReady = options?.forceNotWebReady ?? true;
    if (videoSize != undefined) {
      behaviorHints.videoSize = videoSize;
    }

    if (sourceStream.direct) {
      // Sem debrid: vale o que o addon disse do próprio link
      if (sourceStream.notWebReady) behaviorHints.notWebReady = true;
    } else if (debridProvider === 'torbox') {
      behaviorHints.torboxReady = isReady;
      if (!isReady) {
        behaviorHints.notWebReady = true;
      }
    } else {
      if (shouldForceNotWebReady) {
        behaviorHints.notWebReady = true;
      }
      behaviorHints.realDebridReady = isReady;
    }

    // bingeGroup must be set for ALL providers so Stremio "next episode" works
    const bingeGroup = StreamService.buildBingeGroup(sourceStream, debridProvider);
    if (bingeGroup) {
      behaviorHints.bingeGroup = bingeGroup;
    }

    if (options?.fallbackMagnet && debridProvider !== 'torbox') {
      behaviorHints.fallbackMagnet = options.fallbackMagnet;
    }

    const sourceLabelMeta = StreamService.pickIndexer(sourceStream);
    if (sourceLabelMeta) metadata.indexer = sourceLabelMeta;

    // O AIOStreams só lê estes campos de behaviorHints; no topo eles ficam invisíveis para seeders()/indexer()/age().
    if (sourceStream.seeders != undefined) {
      behaviorHints.seeders = sourceStream.seeders;
    }
    // Nome legível para {stream.indexer} no formatter; o slug segue no topo (metadata.indexer).
    const indexerLabel = sourceStream.indexerLabel?.trim() || sourceLabelMeta;
    if (indexerLabel) {
      behaviorHints.indexer = indexerLabel;
    }
    if (sourceStream.durationSeconds !== undefined && sourceStream.durationSeconds > 0) {
      behaviorHints.duration = sourceStream.durationSeconds;
    }
    if (sourceStream.publishDate) {
      behaviorHints.publishDate = sourceStream.publishDate;
    }
    if (sourceStream.folderName) {
      behaviorHints.folderName = sourceStream.folderName;
      metadata.folderName = sourceStream.folderName;
    }
    if (folderSize != undefined) {
      behaviorHints.folderSize = folderSize;
    }
    // Sem token a URL é o magnet (P2P): não há serviço de debrid para anunciar.
    if (viaDebrid) {
      behaviorHints.service = debridProvider;
      behaviorHints.cached = isReady;
    }

    // Nome cru: o parser do AIOStreams lê resolução/codec/idioma daqui, e o Stremio usa para legendas.
    const hintFileName = StreamService.pickHintFileName(sourceStream);
    if (hintFileName) {
      behaviorHints.filename = hintFileName;
      metadata.filename = hintFileName;
    }
    if (sourceLabelMeta) {
      metadata.releaseGroup = StreamService.sanitizeGroup(sourceLabelMeta);
    }

    metadata.behaviorHints = behaviorHints;
    return metadata;
  }

  /**
   * Primeira linha da lista quando o debrid recusa o token. Sem ela, a pessoa via a
   * lista normal e só descobria no play, sem saber o motivo.
   */
  static refusedTokenNotice(base: string, provider: DebridProvider, token: string): StremioStream {
    const service = provider === 'torbox' ? 'TorBox' : 'Real-Debrid';
    return {
      name: '⚠️ GuIndex',
      title: `O ${service} recusou o seu token\nEle está errado ou venceu. Toque aqui para trocar e instale o addon de novo.`,
      externalUrl: `${base}/${provider}/${encodeURIComponent(token)}/configure`
    };
  }

  /**
   * Linha que explica a lista vazia. Toca e reabre a própria página no Stremio
   * (link stremio:///detail), que é o que a pessoa faria.
   */
  static emptyListNotice(type: string, id: string, reason: { unairedAt?: Date }): StremioStream {
    const title = reason.unairedAt
      ? `Este episódio ainda não estreou\nA estreia está marcada para ${reason.unairedAt.toLocaleDateString('pt-BR', { timeZone: 'UTC' })}.`
      : 'Ainda procurando nos sites\nA busca não terminou a tempo. Feche e abra de novo em alguns segundos.';
    return {
      name: reason.unairedAt ? '🗓️ GuIndex' : '⏳ GuIndex',
      title,
      externalUrl: `stremio:///detail/${encodeURIComponent(type)}/${encodeURIComponent(id.split(':')[0] ?? id)}/${encodeURIComponent(id)}`
    };
  }

  /**
   * O áudio em palavras: a bandeira sozinha não diz se é dublado, legendado ou se a
   * fonte não informou. Sem bandeira aqui, para o AIOStreams não contar o idioma em dobro.
   */
  private static describeAudio(stream: SourceStream, languages: string[]): string {
    const names = languages.map((language) => LANGUAGE_PT_NAMES[language] ?? language);
    if (languages.includes('Portuguese')) {
      if (stream.originalPortuguese) return '🔊 Áudio original em português';
      const others = names.filter((name) => name !== LANGUAGE_PT_NAMES.Portuguese);
      if (others.length > 0) return `🔊 Dublado em português + ${others.join(', ')}`;
      const release = StreamService.releaseText(stream);
      if (/(?:^|[^a-z])(?:dual|multi)(?![a-z])/i.test(release)) return '🔊 Dublado em português + áudio original';
      return /dublad[oa]/i.test(release) ? '🔊 Dublado em português' : '🔊 Áudio em português';
    }
    const subtitles = stream.subtitled ? ', legendado' : ', sem áudio em português';
    if (names.length > 0) return `🔊 Áudio: ${names.join(', ')}${subtitles}`;
    return stream.subtitled ? '🔊 Áudio original, legendado' : '🔊 Idioma não informado pela fonte';
  }

  /** Nomes do release, sem o da página, para ler as marcas dele. */
  private static releaseText(stream: SourceStream): string {
    return [stream.folderName, stream.rawFileName, stream.fileName].filter(Boolean).join(' ');
  }

  /** HDR, Dolby Vision e a origem da imagem: no nome comprido do release ninguém acha. */
  private static describeFormat(stream: SourceStream): string | undefined {
    const text = StreamService.releaseText(stream);
    const parts = FORMAT_MARKS.filter(([mark]) => mark.test(text)).map(([, label]) => label);
    const source = SOURCE_MARKS.find(([mark]) => mark.test(text))?.[1];
    if (source && !stream.cam) parts.push(source);
    return parts.length > 0 ? `🎞️ ${parts.join(' · ')}` : undefined;
  }

  /** Torrent de vários episódios: quais ele traz, ou qual deles abre ao tocar. */
  private static describeEpisodes(stream: SourceStream): string | undefined {
    const covered = stream.coveredEpisodes;
    if (covered && covered.length > 1) {
      const first = covered[0]!;
      const last = covered[covered.length - 1]!;
      return covered.length === 2 && last === first + 1
        ? `📦 Traz os episódios ${first} e ${last}`
        : `📦 Traz os episódios ${first} a ${last}`;
    }
    const { season, episode } = stream.context ?? {};
    if (!stream.opensEpisode || season === undefined || episode === undefined) return undefined;
    return `📦 Pacote com vários episódios: ao tocar, abre o episódio ${episode} da temporada ${season}`;
  }

  /** O que acontece ao tocar, em palavras: os selos TB+, TB⏳ e RD não dizem. */
  private static describeWait(
    stream: SourceStream,
    viaDebrid: boolean,
    provider: DebridProvider,
    isReady: boolean,
  ): string | undefined {
    if (stream.direct) return '▶️ Toca na hora, por link direto (não usa o seu debrid)';
    if (viaDebrid && isReady) return '▶️ Toca na hora';
    if (!viaDebrid) return '🌐 Sem debrid: baixa por P2P neste aparelho';
    return provider === 'torbox'
      ? '⏳ Ainda não está no TorBox: toque para baixar e volte em alguns minutos'
      : 'ℹ️ Pode precisar baixar no Real-Debrid antes de tocar';
  }

  /** A nota do site vem solta ("10"), e parecia um dado técnico do vídeo. */
  private static ratingOutOfTen(value: string): string {
    return /^\d{1,2}(?:[.,]\d)?$/.test(value) ? `nota ${value} de 10` : value;
  }

  private static buildLanguageTag(languages?: string[]): string | undefined {
    if (!languages || languages.length === 0) {
      return undefined;
    }

    const flags = languages
      .map((lang) => LANGUAGE_FLAG_MAP[lang.toLowerCase()])
      .filter((flag): flag is string => Boolean(flag));

    if (flags.length === 0) {
      return undefined;
    }

    const unique = Array.from(new Set(flags));
    return unique.join(' ');
  }

  private static appendLanguageTag(value: string, tag: string): string {
    if (!value) {
      return value;
    }
    const marker = `[${tag}]`;
    if (value.includes(marker)) {
      return value;
    }
    return `${value} ${marker}`.trim();
  }

  private static normalizeLanguageKey(value: string): string {
    return value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim();
  }

  private static normalizeLanguages(languages?: string[]): string[] {
    if (!Array.isArray(languages)) {
      return [];
    }

    const tagMap = new Map<string, string>();
    for (const language of languages) {
      if (typeof language !== 'string') {
        continue;
      }
      const trimmed = language.trim();
      if (!trimmed) {
        continue;
      }
      const key = StreamService.normalizeLanguageKey(trimmed);
      const canonical = LANGUAGE_DISPLAY_ALIASES[key] ?? trimmed;
      const canonicalKey = StreamService.normalizeLanguageKey(canonical);
      if (canonicalKey) {
        tagMap.set(canonicalKey, canonical);
      }
    }

    const ordered = Array.from(tagMap.values()).sort((a, b) => {
      const pa = StreamService.languagePriority(a);
      const pb = StreamService.languagePriority(b);
      if (pa !== pb) return pb - pa; // higher priority first
      return a.localeCompare(b);
    });

    return ordered;
  }

  private static languagePriority(value: string): number {
    const key = StreamService.normalizeLanguageKey(value);
    if (['portuguese', 'brazilian', 'pt-br', 'ptbr', 'pt'].includes(key)) return 100;
    if (['english', 'eng', 'en'].includes(key)) return 90;
    return 0;
  }

  private static detectLanguages(stream: SourceStream): string[] {
    // Idiomas que a fonte já resolveu (audio[] do torrent-indexer) valem sozinhos.
    const fromSource = StreamService.normalizeLanguages(stream.languages);
    if (fromSource.length > 0) {
      return fromSource;
    }

    // Fallback: só o nome do release. Sinopse, URL e contexto da busca geravam falsos positivos.
    const releaseName = `${stream.fileName ?? ''} ${StreamService.pickFirstLine(stream.title) ?? ''}`;
    return StreamService.normalizeLanguages(detectReleaseLanguages(releaseName));
  }

  private static buildLanguageCodes(languages: string[]): string[] {
    const hasPt = languages.some((l) => ['portuguese', 'brazilian', 'pt-br', 'ptbr', 'pt','dublado'].includes(StreamService.normalizeLanguageKey(l)));
    const hasEn = languages.some((l) => ['english', 'eng', 'en'].includes(StreamService.normalizeLanguageKey(l)));
    const hasEs = languages.some((l) => ['spanish', 'espanol', 'español', 'es'].includes(StreamService.normalizeLanguageKey(l)));
    const hasFr = languages.some((l) => ['french', 'frances', 'fr'].includes(StreamService.normalizeLanguageKey(l)));
    const hasIt = languages.some((l) => ['italian', 'italiano', 'it'].includes(StreamService.normalizeLanguageKey(l)));
    const hasDe = languages.some((l) => ['german', 'alemao', 'de'].includes(StreamService.normalizeLanguageKey(l)));
    const hasJa = languages.some((l) => ['japanese', 'japones', 'jp'].includes(StreamService.normalizeLanguageKey(l)));
    const hasKo = languages.some((l) => ['korean', 'coreano', 'kr', 'ko'].includes(StreamService.normalizeLanguageKey(l)));
    const hasZh = languages.some((l) => ['chinese', 'chines', 'zh', 'mandarin'].includes(StreamService.normalizeLanguageKey(l)));
    const hasRu = languages.some((l) => ['russian', 'russo', 'ru'].includes(StreamService.normalizeLanguageKey(l)));
    const hasHi = languages.some((l) => ['hindi', 'hi'].includes(StreamService.normalizeLanguageKey(l)));

    const codes: string[] = [];
    if (hasPt) codes.push('PT');
    if (hasEn) codes.push('EN');
    if (hasEs) codes.push('ES');
    if (hasFr) codes.push('FR');
    if (hasIt) codes.push('IT');
    if (hasDe) codes.push('DE');
    if (hasJa) codes.push('JA');
    if (hasKo) codes.push('KO');
    if (hasZh) codes.push('ZH');
    if (hasRu) codes.push('RU');
    if (hasHi) codes.push('HI');
    return codes;
  }

  /**
   * `sources` do objeto Stream do Stremio: os trackers do release (os do magnet e os
   * que o indexer listou), sem repetição, e o nó DHT do próprio hash.
   */
  static buildSources(stream: SourceStream, infoHash: string): string[] {
    const trackers: string[] = [];
    const seen = new Set<string>();
    const add = (raw: string | undefined) => {
      const tracker = raw?.trim();
      if (!tracker || !/^(udp|https?):\/\//i.test(tracker)) return;
      const key = tracker.toLowerCase();
      if (seen.has(key) || trackers.length >= MAX_STREAM_TRACKERS) return;
      seen.add(key);
      trackers.push(tracker);
    };
    const magnet = stream.magnet || (stream.url?.startsWith('magnet:') ? stream.url : undefined);
    if (magnet) {
      const query = magnet.slice(magnet.indexOf('?') + 1);
      for (const value of new URLSearchParams(query).getAll('tr')) add(value);
    }
    for (const tracker of stream.trackers ?? []) add(tracker);
    return [...trackers.map((tracker) => `tracker:${tracker}`), `dht:${infoHash}`];
  }

  private static sanitizeGroup(group?: string): string | undefined {
    if (!group) return undefined;
    const trimmed = group.trim().replace(/^www\./i, '');
    if (!trimmed) return undefined;
    const base = trimmed.split('.')[0] || trimmed;
    const cleaned = base.replace(/[^A-Za-z0-9_-]/g, '');
    return cleaned || undefined;
  }

  private static pickIndexer(stream: SourceStream): string | undefined {
    if (stream.indexer && stream.indexer.trim()) {
      return stream.indexer.trim();
    }

    if (stream.source && stream.source.trim()) {
      return stream.source.trim();
    }

    // O link de resolve aponta para o próprio GuIndex, então o host dele nunca é o indexer.
    const host = StreamService.extractHost(stream.detailUrl) || StreamService.extractHost(stream.url);
    if (host) return host;

    return undefined;
  }

  private static extractHost(raw?: string): string | undefined {
    if (!raw) return undefined;
    try {
      const u = new URL(raw);
      return u.hostname.replace(/^www\./i, '');
    } catch {
      return undefined;
    }
  }

  /**
   * O tipo do release: debrid, qualidade e idioma. No próximo episódio, o Stremio toca o
   * primeiro da lista com o mesmo grupo, e a ordem põe na frente o melhor que toca na
   * hora. Com o hash no grupo, a maratona parava na virada de temporada e na passagem de
   * um pacote para episódios soltos, que são outros torrents.
   */
  private static buildBingeGroup(stream: SourceStream, provider: DebridProvider): string | undefined {
    if (stream.direct) {
      // Sem hash: um grupo por addon, servidor e qualidade
      return `guindex|direct|${stream.source ?? ''}|${stream.quality ?? ''}`;
    }
    if (!stream.infoHash?.trim()) return undefined;
    const audio = stream.languages?.includes('Portuguese') ? 'pt' : 'original';
    const kind = stream.cam ? 'cam' : stream.is3d ? '3d' : stream.uncertainEpisode ? 'incerto' : 'normal';
    return ['guindex', provider, stream.quality ?? '', audio, kind].join('|');
  }

  private static buildTorboxName(stream: SourceStream, fallbackTitle: string): string {
    const source = stream.source?.trim();
    const quality = stream.quality?.trim();
    if (source && quality) {
      return `${source} ${quality}`;
    }
    if (source) {
      return source;
    }
    if (quality) {
      return quality;
    }
    return fallbackTitle;
  }

  private static pickDisplayFileName(stream: SourceStream): string | undefined {
    const direct = stream.fileName?.trim();
    if (direct) {
      return direct;
    }
    return StreamService.pickFirstLine(stream.title);
  }

  /** Nome cru para behaviorHints.filename: com extensão, sem tamanho/indexador anexados; só a marca de idioma para o AIOStreams. */
  private static pickHintFileName(stream: SourceStream): string | undefined {
    const raw = stream.rawFileName?.trim();
    const display = StreamService.pickDisplayFileName(stream);
    const name = raw || (display ? display.replace(/^.*[\\/]/, '') || undefined : undefined);
    // A marca de idioma (PT-BR, Subs) é para o parser do AIOStreams, que só lê idioma daqui.
    return name ? appendFilenameTag(name, stream.filenameLanguageTag) : undefined;
  }

  private static pickFirstLine(value?: string): string | undefined {
    if (!value) {
      return undefined;
    }
    const lines = value
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    return lines[0];
  }

  private static buildTorboxDescription(stream: SourceStream): string | undefined {
    const lines: string[] = [];
    const fileName = StreamService.pickDisplayFileName(stream);
    if (fileName) {
      lines.push(`File: ${fileName}`);
    }

    const titleLine = StreamService.pickFirstLine(stream.title);
    if (titleLine && titleLine != fileName) {
      lines.push(`Title: ${titleLine}`);
    }

    if (stream.quality) {
      lines.push(`Quality: ${stream.quality}`);
    }
    if (stream.releaseGroup) {
      lines.push(`Group: ${stream.releaseGroup}`);
    }
    if (stream.size != undefined) {
      lines.push(`Size: ${StreamService.formatBytes(stream.size)}`);
    }
    if (stream.seeders != undefined) {
      lines.push(`Seeders: ${Math.max(0, Math.floor(stream.seeders))}`);
    }
    if (Array.isArray(stream.languages) && stream.languages.length > 0) {
      lines.push(`Languages: ${stream.languages.join(', ')}`);
    }
    if (stream.source) {
      lines.push(`Source: ${stream.source}`);
    }

    const link = StreamService.sanitizeExternalUrl(stream.detailUrl ?? stream.url);
    if (link) {
      lines.push(`Link: ${link}`);
    }

    return lines.length > 0 ? lines.join('\n') : undefined;
  }

  private static formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) {
      return '0 B';
    }

    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let size = bytes;
    let unitIndex = 0;
    while (size >= 1024 && unitIndex < units.length - 1) {
      size /= 1024;
      unitIndex += 1;
    }
    return `${size.toFixed(size >= 10 || unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
  }

  private static sanitizeExternalUrl(url?: string): string | undefined {
    if (!url) {
      return undefined;
    }

    const trimmed = url.trim();
    if (!trimmed) {
      return undefined;
    }

    if (!/^https?:\/\//i.test(trimmed)) {
      return undefined;
    }

    try {
      const parsed = new URL(trimmed);
      const path = parsed.pathname.toLowerCase();
      if (path.includes('/resolve') || path.includes('/playback')) {
        return undefined;
      }
      if (parsed.searchParams.has('magnet') || parsed.searchParams.has('linkType')) {
        return undefined;
      }

      for (const key of [...parsed.searchParams.keys()]) {
        if (/token|apikey|api_key|rdtoken|tbtoken|torbox|realdebrid|debrid/i.test(key)) {
          parsed.searchParams.delete(key);
        }
      }

      parsed.username = '';
      parsed.password = '';
      parsed.protocol = 'https:';
      return parsed.toString();
    } catch {
      return undefined;
    }
  }

  static encodeStreamContext(context?: StreamContext): string | undefined {
    if (!context) {
      return undefined;
    }

    try {
      const json = JSON.stringify(context);
      if (!json) {
        return undefined;
      }

      const buffer = Buffer.from(json, 'utf-8');
      const base64 = buffer.toString('base64');
      return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    } catch {
      return undefined;
    }
  }

  /**
   * The ctx query param is user-controlled. Keep only well-typed fields so that
   * season/episode values can never reach a RegExp as arbitrary text (ReDoS).
   */
  static sanitizeStreamContext(raw: unknown): StreamContext | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return undefined;
    }
    const input = raw as Record<string, unknown>;
    const toInt = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100000 ? value : undefined;
    const toText = (value: unknown): string | undefined =>
      typeof value === 'string' ? value.slice(0, 300) : undefined;

    const context: StreamContext = {};
    const type = toText(input.type);
    if (type !== undefined) context.type = type;
    const season = toInt(input.season);
    if (season !== undefined) context.season = season;
    const episode = toInt(input.episode);
    if (episode !== undefined) context.episode = episode;
    const year = toInt(input.year);
    if (year !== undefined) context.year = year;
    const title = toText(input.title);
    if (title !== undefined) context.title = title;
    const episodeTitle = toText(input.episodeTitle);
    if (episodeTitle !== undefined) context.episodeTitle = episodeTitle;
    if (Array.isArray(input.episodeList)) {
      const list = input.episodeList
        .slice(0, 500)
        .map(toInt)
        .filter((value): value is number => value !== undefined);
      if (list.length > 0) context.episodeList = list;
    }
    return context;
  }

  static decodeStreamContext(encoded?: string): StreamContext | undefined {
    if (!encoded) {
      return undefined;
    }

    try {
      let normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
      while (normalized.length % 4 !== 0) {
        normalized += '=';
      }

      const buffer = Buffer.from(normalized, 'base64');
      const json = buffer.toString('utf-8');
      if (!json) {
        return undefined;
      }

      return StreamService.sanitizeStreamContext(JSON.parse(json));
    } catch {
      return undefined;
    }
  }

  static extractRealDebridToken(
    query: any,
    headers: any,
    extra?: { realdebridToken?: string; token?: string },
    params?: { token?: string }
  ): string | undefined {
    const token =
      query.realdebridToken ||
      query.rdToken ||
      query.token ||
      headers['x-rd-token'] ||
      extra?.realdebridToken ||
      extra?.token ||
      params?.token;

    // Validate token length using the typical Real-Debrid size to avoid accidental short inputs
    if (token && token.length > 20) {
      return token;
    }
    return undefined;
  }

  static extractTorboxToken(
    query: any,
    headers: any,
    extra?: { torboxToken?: string; token?: string },
    params?: { token?: string }
  ): string | undefined {
    const token =
      query.torboxToken ||
      query.tbToken ||
      query.token ||
      headers['x-tb-token'] ||
      headers['x-torbox-token'] ||
      extra?.torboxToken ||
      extra?.token ||
      params?.token;

    if (token && token.length > 10) {
      return token;
    }
    return undefined;
  }

  static extractDebridProvider(query: any, headers: any, extra?: { debridProvider?: string }): DebridProvider | undefined {
    const provider =
      query.debridProvider ||
      query.provider ||
      query.debrid ||
      headers['x-debrid-provider'] ||
      extra?.debridProvider;

    if (!provider || typeof provider !== 'string') {
      return undefined;
    }

    const normalized = provider.toLowerCase();
    if (normalized === 'torbox') {
      return 'torbox';
    }
    if (normalized === 'realdebrid' || normalized === 'real-debrid' || normalized === 'rd') {
      return 'realdebrid';
    }
    return undefined;
  }

  static resolveDebridSelection(params: {
    query: any;
    headers: any;
    extra?: { debridProvider?: string; realdebridToken?: string; torboxToken?: string; token?: string };
    routeParams?: { token?: string };
    env?: { realdebridToken?: string; torboxToken?: string };
  }): { provider?: DebridProvider; token?: string; realdebridToken?: string; torboxToken?: string } {
    const { query, headers, extra, routeParams, env } = params;
    const provider = this.extractDebridProvider(query, headers, extra);
    const realdebridToken =
      this.extractRealDebridToken(query, headers, extra, routeParams) || env?.realdebridToken;
    const torboxToken =
      this.extractTorboxToken(query, headers, extra, routeParams) || env?.torboxToken;

    if (provider === 'torbox') {
      return { provider, token: torboxToken, realdebridToken, torboxToken };
    }

    if (provider === 'realdebrid') {
      return { provider, token: realdebridToken, realdebridToken, torboxToken };
    }

    if (realdebridToken) {
      return { provider: 'realdebrid', token: realdebridToken, realdebridToken, torboxToken };
    }

    if (torboxToken) {
      return { provider: 'torbox', token: torboxToken, realdebridToken, torboxToken };
    }

    return { provider: provider, realdebridToken, torboxToken };
  }
}
