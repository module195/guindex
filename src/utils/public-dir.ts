/**
 * Pasta public/ do projeto, achada a partir deste arquivo (dist/utils ou src/utils) e
 * não da pasta em que o processo foi aberto: com `node /app/dist/server.js` rodado de
 * outro lugar, o logo, o script do /configure e os vídeos de aviso respondiam 404.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PUBLIC_DIR = fileURLToPath(new URL('../../public', import.meta.url));

export function publicFile(name: string): string {
  return path.join(PUBLIC_DIR, name);
}
