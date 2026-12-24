/** Espera a promise por até ms; depois disso devolve fallback (a promise segue rodando). */
export async function awaitWithin<T, F>(promise: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  if (ms <= 0) return fallback;
  let handle: ReturnType<typeof setTimeout> | undefined;
  const timer = new Promise<F>((resolve) => {
    handle = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([promise, timer]);
  } finally {
    if (handle) clearTimeout(handle);
  }
}
