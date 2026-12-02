/** URL do /PROVIDER/TOKEN/resolve desta instância, com os parâmetros que vierem definidos. */
export function buildResolveUrl(
  base: string,
  provider: string,
  token: string,
  params: Record<string, string | undefined>
): string {
  const url = new URL(`${provider}/${encodeURIComponent(token)}/resolve`, base.endsWith('/') ? base : `${base}/`);
  for (const [key, value] of Object.entries(params)) {
    if (value) url.searchParams.set(key, value);
  }
  return url.toString();
}
