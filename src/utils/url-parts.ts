/**
 * Texto do pedido como um trecho só do caminho de uma URL: "/", "?" e "#" vão
 * escapados, ou o pedido escolheria outro endereço no servidor de destino. O ":" fica,
 * porque os ids do Stremio o usam ("tt0944947:1:2") e nem todo addon o decodifica.
 */
export function pathSegment(value: string): string {
  if (value === '.' || value === '..') throw new Error(`Trecho de caminho inválido: ${value}`);
  return encodeURIComponent(value).replace(/%3A/gi, ':');
}

/** Query string com um valor por nome: repetido, vale o primeiro. As rotas contam com texto, não com lista. */
export function parseSingleValueQuery(text: string): Record<string, string> {
  const query = Object.create(null) as Record<string, string>;
  for (const [name, value] of new URLSearchParams(text)) {
    if (!(name in query)) query[name] = value;
  }
  return query;
}
