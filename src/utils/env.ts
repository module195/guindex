/** Leitura de variáveis de ambiente com valor padrão para ausente ou inválido. */

// Vazio conta como ausente: Number('') é 0, e `VAR=` no .env viraria "sem limite".
// Número com sobra no fim ("1500ms") vale pela parte numérica, como no
// Number.parseInt que parte destas leituras usava antes.
const toNumber = (value: string | undefined): number => {
  if (!value?.trim()) return NaN;
  const parsed = Number(value);
  return Number.isNaN(parsed) ? Number.parseInt(value, 10) : parsed;
};

export const parsePositiveInt = (value: string | undefined, fallback: number): number => {
  const parsed = toNumber(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

export const parseNonNegativeInt = (value: string | undefined, fallback: number): number => {
  const parsed = toNumber(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
};

export const parseBoolean = (value: string | undefined, fallback: boolean): boolean => {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
};

export const readEnv = (primary: string, legacy?: string): string | undefined => {
  const primaryValue = process.env[primary];
  if (primaryValue !== undefined) {
    return primaryValue;
  }

  if (legacy) {
    return process.env[legacy];
  }

  return undefined;
};
