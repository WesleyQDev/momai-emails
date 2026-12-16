# Relatório de Resolução de Dívida Técnica: momai-emails

Data: 2026-12-16
Repositório: `C:\Users\wesle\dev\00 - Momai Extensions\momai-emails`
Base inicial: `f965eff` (`main`), com alteração local não commitada em `manifest.json` preservada.
Estado final: `main` local 52 commits à frente de `origin/main`, sem push.
Validação final: `pnpm typecheck` passou nos 3 tsconfigs (`tsconfig.json`, `tsconfig.runtime.json`, `tsconfig.test.json`), `pnpm test` passou com **84 arquivos e 518 testes** (0 falhas), `node build.mjs` concluiu com sucesso.

## Resumo do que foi feito

- Auditoria somente leitura em 4 frentes paralelas com subagentes, consolidada em `TECHNICAL_DEBT_AUDIT.md`: 100 achados catalogados (1 P0, 21 P1, 49 P2, 29 P3).
- 19 threads criadas no T3 Code, cada uma em worktree isolado, com commits convencionais e validação própria:
  - 7 threads simples com agente principal Muse Ember 1.1 max (manifesto, docs/locales, testes/paridades, UI segurança/tema, UI lista/reader, backend/packaging, docs automacao/locales).
  - 12 threads complexas com agente principal DeepSeek V4.1 Flash 1214 high (persistência/migração, página/hooks/corridas, composer, share/widget, i18n, contrato/segurança backend, acessibilidade/overlays, dedup serviços/storage, IMAP/cache/performance, tipagem/SDK, performance/HtmlViewer, testes/harness).
  - Subagentes mantidos na família padrão Muse Ember 1.1 (com fallback `opencode-go/muse-ember-1.1` quando o modelo gratuito padrão estava indisponível).
- Todos os merges foram feitos na `main` local. Conflitos reais encontrados no merge (2 em `email-client.ts` e 1 em `tests/api-service.test.ts`) foram resolvidos preservando as duas frentes; 3 ajustes de integração de testes foram commitados (`29c8df8`, `fd501ff`).
- A alteração local não commitada do `manifest.json` (101 linhas: `permission: "allow"` em ferramentas e 8 entradas `uiOnly`) continua preservada e fora dos commits, como trabalho do usuário.

## Resultado por frente

### Backend, runtime e segurança (BE: 27 achados)

Corrigidos ou mitigados:
- Anexos por caminho local: `path`/`localPath` agora restritos ao cache de anexos com validação de `realpath`; `content`/`base64Data` preservados.
- `uiOnly`/credenciais: recursão de `command` restrita a allowlist e handlers sensíveis bloqueados por origem/contexto; coordenação de flag formal do host permanece como pendência documentada.
- Identificadores: resolução consistente de UID numérico estrito ou Message-ID header para leitura, anexos, mutações, reply e forward; aliases alinhados no manifesto e runtime.
- Anexos executáveis: bloqueio de extensões executáveis/scripts em `open_attachment`; fallback para primeiro anexo removido; campo `part` removido do contrato.
- Servidores customizados: validação de host/porta, bloqueio de loopback/privado/link-local com opt-in explícito `allowPrivateHost`; SMTP com `secure:false` exige STARTTLS por padrão.
- Persistência e migração: carga de contas com single-flight e status real, sem sobrescrever contas no boot; remoção de arquivos legados e tombstones; migração `aes:` para keychain na leitura; falhas de persistência propagadas sem `ok:true` falso.
- Cache de mensagens: segmentos com hash, UIDVALIDITY, revalidação de flags, hidratação de preview, limite de imagens inline, dedupe de nomes de anexo e migração segura de cache legado.
- IMAP/reliapilidade: locks mutantes com timeout, pool com checagem de identidade, cancelamento/limpeza viável em timeouts, `dispose()`, spawns com timeout e kill de árvore, scripts relativos à extensão.
- Poller/priming: falha de prime não zera baseline, single-flight por conta, backoff de rede, `snippet` preenchido.
- Performance: semáforo de thumbnails, prune assíncrono em lotes, cache em memória de prefs, timeouts/limites em categorias.
- Pastas: validação de `toFolder`, criação só com opt-in, Trash por `specialUse` e fallback exato, remoção de heurísticas por substring.
- Sanitização: HTML sanitizado no limite do backend antes de retornar/gravar no cache.
- Validação de ferramentas: camada por tool no dispatcher, merge de presets em `test_account`, erros claros.
- Eventos/contrato: `email_sent` emitido por send/reply/forward; `account_status_changed` em conexão/remoção; campos de eventTypes alinhados ao runtime.
- Testabilidade: runtime importável sem efeitos colaterais em teste, com testes de dispatcher.
- Código morto e pequenas correções: exports/constantes sem uso removidos, provider por domínio exato, strip de espaços restrito a app passwords, strings visíveis do cliente localizadas.
- Build/packaging: packager local morto neutralizado, defaults de produção no build, scripts `.ps1` copiados em watch, falha clara sem entradas/checkout do monorepo, guarda Windows e `LICENSE` MIT.

Pendências explícitas:
- `BE-02`: flag formal de origem no IPC depende de coordenação com o host; defesa em profundidade atual é allowlist + sinais de contexto.
- `BE-14`/`MD-16`: limite/redirects de avatar corrigidos, mas lookup de avatar por e-mail em Gravatar/Libravatar/GitHub segue habilitado por padrão com opt-out `MOMAI_EMAILS_DISABLE_AVATAR_LOOKUP=1`; consentimento/divulgação é decisão de produto.
- `BE-21`: `email-client.ts`/`runtime.ts` seguem grandes; houve extração de hooks na página, filas/storage e endurecimento, mas a decomposição estrutural completa do backend fica como refatoração ampla futura.
- Caches legados inválidos ficam órfãos intocados; mensagens de erro pt-BR remanescentes no worker foram preservadas para não quebrar contrato/testes.

### Manifesto, contrato, docs e locales (MD: 20 achados)

Corrigidos:
- Chaves duplicadas iniciais do manifesto removidas; `manifest.storage.locations` completo; tema/accent alinhado ao suporte real do host (`violet`).
- Schemas de ferramentas alinhados: anexos (`localPath`/`contentId`), `imap`/`smtp` expandidos, `provider` opcional, `allowPrivateHost`, aliases de identificador, `part` removido, `save_draft` documentado.
- Eventos `email_sent`/`account_status_changed`/`new_email` com campos completos.
- `SKILL.md` documenta as 21 ferramentas públicas e parâmetros atuais; `AUTOMATION.md` reescrito contra o contrato real; referência a outra extensão removida.
- 6 READMEs atualizados: permissão Shell, divulgação de lookup de avatar, links de idioma e menção a Forums.
- Strings do worker localizadas para es/de/fr/it; matriz `locales.<lang>.tools/eventTypes` completa nos 6 idiomas e com teste de paridade.
- Teste de contrato de manifesto + guarda de chaves duplicadas + paridade de locales.

Pendências de decisão:
- `MD-02`/`MD-03`: a alteração local não commitada do `manifest.json` (`permission: "allow"` globais e schemas vazios de `uiOnly`) precisa de decisão de política do host antes de ser commitada/ajustada; foi preservada.
- `MD-13`: confirmar com o host se `/command` é rota reservada e se as 4 rotas `/accounts` são API pública legada.
- `MD-18`: confirmar schema de `toolPriority` no host.
- Observação de host: `locales.<lang>.tools/eventTypes` está completo/testado no formato já existente, mas o consumidor atual do host ainda não aplica essas chaves (usa top-level/labels); sem mudança de host elas ficam inertes.

### Serviços, testes e infraestrutura (SV: 17 achados)

Corrigidos:
- SV-01: imports hoistados nos 4 testes que estouravam timeout; suíte deixou de ter os 4 timeouts (0 falhas em 518 testes).
- SV-02: resolução unificada de scripts de runtime incluindo `dist/scripts`.
- SV-03/04/05/06/07/BE-22: API e SDK tipados com DTOs reais, shim sem index signature `any`, `ContextMenu` via `momai:sdk`, `tsconfig.test.json` incluído no typecheck, `@types/dompurify` removido, React em devDependencies, runtime com arquivos antes omitidos e ratchet de tipos.
- SV-08: paridade UI/worker de providers testada; patch `module.exports` da UI removido.
- SV-09: fila sequencial genérica e helper de background compartilhados; prewarm/body-prefetch/draft/send e predicados de pasta reutilizados.
- SV-10: `storage.ts` com `KeyValueStore`/memória/default; settings, avatar, cache, archive-origins e ledger de draft migrados; clear de teste escopado ao prefixo.
- SV-11: sanitizador fail-closed e tratamento de erros de cache/storage com diagnóstico.
- SV-12/13/UI-35: sleeps fixos substituídos por helpers determinísticos, mocks restaurados, fake stores tipados, cobertura de API/i18n/providers/pdf-preview/hook do widget e testes de interação com jsdom + Testing Library (ConfirmDialog, share, reader, lista, widget).
- SV-14: build de produção com minificação/sem sourcemap e watch copiando scripts.
- SV-15/16/17: guardas de manifesto/locales, dicionários tipados por paridade, guarda Windows, LICENSE.

### UI e frontend (UI: 36 achados)

Corrigidos:
- Segurança: sanitização fail-closed, sanitização de paste e corpo antes de enviar/salvar, allowlist de links/protocolos, limites de fetch/anexos, share reescrito sobre SDK/i18n/contrato de anexos.
- Página/hooks: extração incremental para `src/hooks/*`, refs/latest handlers, guardas de sequência em abertura/busca, patch e lote de ações centralizados com aviso de falha, caps LRU de cache.
- Composer: migração incremental de `execCommand` para Range/Selection, cache/debounce de sugestões, limites de anexos, botão/overlay e tema.
- Acessibilidade: linhas/itens operáveis por teclado, aria-labels, foco visível, pilha de overlays/Escape e focus trap em diálogos/lightbox, formulários com labels/autoComplete/portas string.
- i18n: store singleton com `useSyncExternalStore`, FAQ Gmail data-driven nos 6 idiomas, strings PT hardcoded removidas, keys mortas limpas, providers localizados.
- Tema: tokens semânticos, paleta Gmail compartilhada, contraste de toggles/previews.
- Performance: listeners do HtmlViewer limpos, prefilter de fundos, PDF carregado sob demanda, linhas/anexos/avatares memoizados, composer fechado sem efeitos, widget com refetch/erro/limites, dead code removido.
- Build medido antes/depois: `dist/page.js` de **863 KB para ~286 KB** (minificado); `pdf-preview` isolado em chunk de ~422 KB carregado sob demanda; chunks compartilhados adicionais.

Pendências explícitas:
- `UI-30`: favicons externos do Google para remetentes continuam por decisão de produto/privacidade.
- `UI-07`: extração de hooks foi parcial e segura; `page.tsx` ainda concentra carregamento/compose/envio.
- `UI-31`: `momai:events` continua resolvido por alias do build ao monorepo; superfície `ContextMenu`/share foi tipada via SDK, mas o contrato final depende do host.
- `UI-27`: os 6 dicionários de locale continuam no bundle compartilhado porque o contrato atual do host é síncrono; split assíncrono exigiria mudança de host.
- `UI-33`: itens de produto/contrato incertos foram mantidos de propósito para não quebrar fluxos do host.

## Impacto geral

- **Risco de segurança:** reduzido de forma estrutural. Fechados o P0 de anexos por caminho local e os vetores P1 de validação de TLS/host, recursão de comandos sensíveis, anexos executáveis, link schemes e XSS no paste/sanitização fallback.
- **Integridade de dados:** persistência agora falha de forma explícita, migrações legadas não ressuscitam dados, cache de mensagens deixa de colidir/servir corpo errado e operações destrutivas usam resolução segura de mensagem.
- **Confiabilidade:** locks/timeouts/pool, prime/poller, shutdown, filas de background e storage foram endurecidos; a suíte saiu de 238 testes com 4 falhas/timeout para 518 testes verdes em 84 arquivos.
- **Manutenção e contrato:** manifesto, runtime, skills, automation, READMEs e locales voltaram a contar a mesma história; testes de contrato/paridade impedem a maior parte da regressão de drift.
- **Performance e peso:** bundle principal da página caiu cerca de 67% e o parse de PDF sob demanda removeu ~422 KB do carregamento inicial do caminho comum.
- **Experiência:** acessibilidade por teclado, i18n real em 6 idiomas, widget com erro/refresh e share funcional com anexos.
- **Saldo:** 100 achados auditados; a grande maioria corrigida ou mitigada. Restam itens de decisão de produto/host (`MD-02`, `MD-03`, `MD-13`, `MD-18`, `BE-14`/`UI-30`, flag de origem `BE-02`) e refatorações estruturais amplas (`BE-21`, extração restante de `page.tsx`), fora de correções automáticas seguras.

## Arquivos de relatório

- `TECHNICAL_DEBT_AUDIT.md`: auditoria completa e descatável (untracked).
- `TECHNICAL_DEBT_RESOLUTION_REPORT.md`: este relatório de execução e impacto (untracked).
