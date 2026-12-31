# O que saiu na faxina de 31/12/2026

Tudo está no git: rode o comando na raiz do repositório. Nada foi guardado fora dele.

| Saiu | Por quê | Volta com |
|---|---|---|
| `tests/audit-v2.ts`, `tests/audit-v3.ts`, `tests/real-flow-test.ts` | Não rodavam no `npm test`, testavam o `vaca_torrent` (que não existe mais) e chamavam por padrão um servidor de terceiros. `tests/midpatch-timings.mjs` e o `scripts/testar-buscas.sh` do torrent-indexer fazem esse papel. | `git checkout 9fb0f66 -- tests/audit-v2.ts tests/audit-v3.ts tests/real-flow-test.ts` |
| Parâmetro `isConfigured` de `generateConfigHTML` | Ninguém o lia. | `git show 9fb0f66:src/controllers/config-controller.ts` |
| Compose de referência e links de "instância pública" no README, `homepage` da Vercel | O compose usava a imagem do projeto original e repetia o do torrent-indexer; a Vercel saiu por decisão de 24/12/2026. | `git show 9fb0f66:README.md` |
| Seis variáveis repetidas no `.env.example` | Continuam lá, uma vez só. | `git show 9fb0f66:.env.example` |

## Parecia sobra e fica

- `render.yaml`: instalação documentada no README.
- Atalhos no fim da classe do provider: os testes usam.
- Fila de aquecimento (`TORRENT_INDEXER_GLOBAL_QUEUE_*`): opção documentada.
- Scripts `populate:*`: documentados; não deu para saber se há agendamento que os use.
