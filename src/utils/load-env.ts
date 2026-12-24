/**
 * Lê o .env da pasta atual, se houver. Importe antes de qualquer módulo que
 * leia process.env no import. Variável já definida no ambiente não é trocada.
 */
try {
  process.loadEnvFile();
} catch (error) {
  // Sem .env é o normal no Docker; qualquer outra falha precisa aparecer.
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
    console.warn(`[GuIndex] ⚠️ .env não pôde ser lido: ${error instanceof Error ? error.message : String(error)}`);
  }
}
