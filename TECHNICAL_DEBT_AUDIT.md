# Auditoria de Dívida Técnica: momai-emails

Data: 2026-12-16
Repositório: `C:\Users\wesle\dev\00 - Momai Extensions\momai-emails`
Base analisada: `main` em `f965eff` (merge do PR #1), com alteração local não commitada em `manifest.json` preservada fora do escopo de correção automática.
Método: auditoria somente leitura em quatro frentes paralelas com subagentes (backend/runtime/segurança, UI/frontend, serviços/testes/infra e manifesto/docs/locales) e consolidação pelo agente principal.

## Resumo executivo

- 100 achados catalogados após consolidar 4 relatórios de auditoria (27 backend, 20 manifesto/docs/locales, 17 serviços/testes/infra, 36 UI).
- P0: 1 (`send_email`/`save_draft` aceitam anexo por caminho local arbitrário).
- P1: 21 (segurança de ferramentas, persistência/migração, contrato de identificadores, cache de mensagens, acessibilidade, sanitização, share, empacotamento de script de anexo, timeouts de teste).
- P2: 49. P3: 29.
- Baseline observado: `pnpm typecheck` passou; `pnpm test` teve 234 testes passando e 4 timeouts de 5000 ms em `tests/yahoo-header.test.tsx`, `tests/email-refresh-spin.test.tsx`, `tests/email-instant-open.test.tsx` e `tests/email-reader-spacing.test.tsx`. A causa é dívida de configuração/importação de teste (SV-01), não bug de produto.
- O repositório é uma extensão separada do monorepo `momai`, com remoto `WesleyQDev/momai-emails` e projeto T3 Code próprio criado para as threads (`momai-emails`).
- O `manifest.json` local possui uma alteração não commitada (adiciona `"permission": "allow"` em todas as ferramentas públicas e 8 entradas `uiOnly` com schema vazio). Essa alteração foi preservada e não será revertida por threads; decisões sobre `MD-02` e `MD-03` ficam registradas como pendentes.

## Decisões pendentes / itens que exigem coordenação fora da extensão

- `MD-02` e `MD-03`: política de `permission` por ferramenta e schemas das ferramentas `uiOnly` adicionadas localmente em `manifest.json`. Requer decisão do contrato do host e preservação do trabalho local não commitado.
- `MD-13`: confirmar se `/command` é rota reservada do host e se as 4 rotas `/accounts` declaradas são API pública legada.
- `MD-18`: confirmar schema de `toolPriority` no host antes de declarar prioridade.
- `BE-02`: separar canal IPC para ferramentas `uiOnly`/credenciais depende de coordenação com o host; a extensão deve aplicar defesa em profundidade quando possível.
- `BE-21`: decomposição estrutural de `email-client.ts` e `runtime.ts` é refatoração ampla; executar apenas depois das correções funcionais.
- `UI-31` e `UI-32`: remover acoplamentos com o monorepo e tipar o SDK depende da superfície pública `momai:sdk` do host.
- `UI-30`: favicons externos do Google e `BE-14`/`MD-16`: consultas de avatar por e-mail são decisão de produto/privacidade; a thread de docs apenas divulga o comportamento atual.
- `MD-11`: matriz completa de tradução de ferramentas/eventos no manifesto é trabalhosa e deve ser feita em rodada dedicada de tradução.

## Como este arquivo foi usado

As threads de correção foram agrupadas por pacote de trabalho e por modelo principal:

- Tarefas simples/mecânicas: agente principal `Muse Ember 1.1` (`opencode-go/muse-ember-1.1`) com variante `max`.
- Tarefas complexas que exigem decisão, refatoração ou raciocínio profundo: agente principal `DeepSeek V4.1 Flash 1214` (`opencode-go/deepseek-v4.1-flash`) com variante `high`.
- Subagentes padrão: `Muse Ember 1.1`; quando o modelo padrão gratuito estava indisponível, usar `opencode-go/muse-ember-1.1`.

---

## 1. Backend, runtime e segurança (BE)

### BE-01: Anexos por caminho local arbitrário em `send_email`/`save_draft`
- Severidade: P0. Categoria: security.
- Evidência: `email-client.ts:1701-1702`, `email-client.ts:1851-1852` passam `att.path || att.localPath` ao Nodemailer; `runtime.ts:607,646` repassam `args.attachments`; `manifest.json:619,679` declaram `path`.
- Impacto: qualquer chamador de ferramenta, inclusive modelo influenciado por e-mail com prompt injection, pode anexar arquivos locais arbitrários e enviá-los para um endereço atacante.
- Correção recomendada: resolver `path`/`localPath` e exigir que estejam sob o diretório de cache de anexos, salvo caminho escolhido pelo usuário via diálogo nativo; preferencialmente remover `path` do schema assistente mantendo `content`/`base64Data`.
- Complexidade: complexa. Arquivos: `email-client.ts`, `runtime.ts`, `manifest.json`.

### BE-02: Ferramentas `uiOnly`/credenciais alcançáveis por qualquer chamada `execute`; recursão de `command`
- Severidade: P1. Categoria: security.
- Evidência: `runtime.ts:841-870` executa qualquer `execute`; `runtime.ts:270-277` despacha recursivamente `args.toolName`/`args.tool`; `runtime.ts:331-339` devolve senha lembrada em texto claro; `manifest.json:1104-1111` declara `get_remembered_password` com `uiOnly: true` e `permission: allow`.
- Impacto: se o host não filtrar perfeitamente `uiOnly` e recursão, o modelo pode ler senhas, alterar avatar/preferências e executar ações sensíveis. Falta defesa em profundidade na extensão.
- Correção recomendada: canal IPC distinto para handlers sensíveis/UI-only, ou flag de origem fornecida pelo host; restringir recursão de `command` a allowlist de ferramentas não sensíveis.
- Complexidade: complexa (depende do host). Arquivos: `runtime.ts`, `account-manager.ts`, `manifest.json`.

### BE-03: Path traversal de `accountId` em avatar legado
- Severidade: P2. Categoria: security.
- Evidência: `account-manager.ts:440`, `:460-461`, `:384-386` usam `path.join(this.storageDir, "avatar_" + accountId + ".txt")`; `accountId` vem de args de ferramenta sem sanitização (`runtime.ts:820-828`).
- Impacto: no modo legado, `set_avatar` com `../../x` escreve arquivo `.txt` arbitrário; `remove_avatar` apaga `.txt` arbitrário.
- Correção recomendada: sanitizar `accountId` para um único segmento e validar existência da conta em `setAvatar`/`removeAvatar`/`readStoredAvatar`.
- Complexidade: simples. Arquivos: `account-manager.ts`.

### BE-04: `add_account` pode sobrescrever contas persistidas no boot; flag de carregado marcada em falha
- Severidade: P1. Categoria: reliability/data integrity.
- Evidência: `runtime.ts:306-316` (`add_account`) não chama `ensureAccountsLoaded()`; `account-manager.ts:547-563` define `accountsLoaded=true` em `finally` mesmo com falha de decriptação; `loadAccounts` engole erros (`:739-741,769-771`); `saveAccounts` serializa o mapa em memória (`:776-787`).
- Impacto: chamada concorrente ao boot pode gravar lista com uma conta e apagar as existentes; falha transitória de decrypt faz todos os tools verem zero contas.
- Correção recomendada: aguardar `ensureAccountsLoaded()` no início de mutadores; marcar carregado só após leitura real ou armazenamento vazio confirmado; retornar status de carga.
- Complexidade: complexa. Arquivos: `runtime.ts`, `account-manager.ts`.

### BE-05: Arquivos legados nunca são apagados; contas/senhas/avatares/prefs ressuscitam
- Severidade: P1. Categoria: data integrity/privacy.
- Evidência: `account-manager.ts:220-243` e `:253-271` importam arquivos legados mas não os removem; `removeAvatar` retorna cedo com host storage (`:452-458`) sem apagar `avatar_<id>.txt`; `removeAccount` (`:922-941`) e esquecimento de senha (`:491-497`) só escrevem host storage; `accounts.json.enc`/`remembered-passwords.json.enc` permanecem.
- Impacto: após desconectar/remover/esquecer, uma falha ou troca de storage ressuscita conta, senha, avatar ou preferências removidas.
- Correção recomendada: apagar/tombstone arquivo legado após migração bem-sucedida; `removeAvatar` apaga legado e `readStoredAvatar` respeita tombstone; remoções gravam valor vazio explícito que suprime fallback legado.
- Complexidade: complexa. Arquivos: `account-manager.ts`.

### BE-06: `messageId` vs UID: `parseInt` em ferramentas destrutivas pode atingir mensagem errada
- Severidade: P1. Categoria: data integrity.
- Evidência: `runtime.ts:744,762,778,786,794` fazem `parseInt(args.messageId || args.uid, 10)` para marcar lido/não lido, favoritar, excluir, mover; em outros pontos `messageId` é o header RFC Message-ID (`email-client.ts:1408-1415`); `reply_email`/`forward_email` (`runtime.ts:669,710`) aceitam só `messageId`.
- Impacto: `parseInt("123abc") = 123`, `parseInt("<abc@x>") = NaN`; a mesma identificação usada para ler pode mover/excluir outra mensagem.
- Correção recomendada: resolver compartilhado: UID numérico válido usa UID; header Message-ID resolve por busca de header na pasta antes de mutar; aplicar a todas as ferramentas mutantes e alinhar aliases.
- Complexidade: complexa. Arquivos: `runtime.ts`, `email-client.ts`, `manifest.json`.

### BE-07: `open_attachment` executa qualquer tipo de anexo; `part` ignorado; fallback para arquivo errado
- Severidade: P1. Categoria: security/reliability.
- Evidência: `runtime.ts:477-506` baixa e abre com app padrão; `email-client.ts:2162-2189` (`openFileWithDefaultApp`) não verifica extensão; `downloadAttachmentToFile` ignora `part` (`:2063`) e, em divergência de nome, devolve o primeiro anexo (`:2141-2145`).
- Impacto: prompt injection pode abrir `.exe/.scr/.lnk/.hta`; usuário pode abrir arquivo diferente do solicitado.
- Correção recomendada: bloquear extensões executáveis/scripts em `openFileWithDefaultApp` e no handler; honrar `part` ou removê-lo do contrato; falhar em divergência de nome.
- Complexidade: complexa. Arquivos: `email-client.ts`, `runtime.ts`.

### BE-08: Cache de mensagens: colisões, sem UIDVALIDITY, flags obsoletas, payloads inline sem limite
- Severidade: P1. Categoria: data integrity/privacy/performance.
- Evidência: `email-client.ts:47-63` `sanitizeCacheSegment` é lossy (`a+b@x` vs `a_b@x`); `:1377-1387,1420-1427` retornam `message_parsed.json` sem revalidação e sem UIDVALIDITY no caminho; flags congeladas (`:1446-1456`) e não invalidadas por setters (`:1894-1949`); `:1532,1541-1545` guardam HTML/texto por 30 dias; `:1481-1482` inlinam todas as imagens em base64 sem teto; retorno cacheado perde `previewDataUrl/base64Data` (`:1543`); nomes de anexo só usam `basename` (`:1465,2123`), duplicados sobrescrevem, nomes reservados do Windows e `message_parsed.json` não são tratados.
- Impacto: vazamento de corpo entre contas por colisão, corpo errado após recriação de pasta, flags obsoletas, IPC multi-MB, cache em texto claro sensível, arquivos sobrescritos.
- Correção recomendada: segmento com hash de conta+pasta e UIDVALIDITY no diretório; revalidar flags no hit ou armazenar separado com refresh; limitar imagens inline como PDFs; deduplicar nomes e reservar `message_parsed.json`.
- Complexidade: complexa. Arquivos: `email-client.ts`, `account-manager.ts`.

### BE-09: Criptografia legada `aes:` com chave fraca derivada da máquina nunca expira; sem migração na leitura
- Severidade: P1. Categoria: security.
- Evidência: `secure-storage-bridge.ts:64-83` deriva chave de `COMPUTERNAME/HOSTNAME/USERNAME`; `:113-121` aceita `aes:` para sempre; `account-manager.ts:717-738,521-537` decriptam mas não regravam.
- Impacto: quem obtiver `accounts.json.enc` e nome de máquina/usuário pode decriptar senhas offline; usuários somente leitura permanecem no formato fraco.
- Correção recomendada: migração na leitura (re-encriptar com keychain e sobrescrever), log único; deadline de depreciação para recusar `aes:`.
- Complexidade: complexa. Arquivos: `secure-storage-bridge.ts`, `account-manager.ts`.

### BE-10: Falhas de persistência reportadas como sucesso; divergência de estado parcial
- Severidade: P1. Categoria: reliability.
- Evidência: `saveAccounts` retorna `false` sem criptografia disponível e lança em outros erros (`account-manager.ts:779-792`); chamadores ignoram booleano (`:909`, `:939-940`, `:844`, `:353-356`); `runtime.ts:805-812` responde `ok:true`. Se `saveAccounts` lança após inserir/prime a conta (`:897-907`), tool falha mas conta fica em memória.
- Impacto: usuário acredita que conta/senha/prefs persistiram quando só existem na sessão; notificações podem reverter para padrões.
- Correção recomendada: propagar `{persisted}` ou aviso nos resultados das ferramentas; em mutadores, persistir antes de alterar mapas em memória quando possível.
- Complexidade: complexa. Arquivos: `account-manager.ts`, `runtime.ts`.

### BE-11: Locks de mailbox sem timeout em todos os caminhos mutantes; close-handler apaga cliente novo do pool
- Severidade: P1. Categoria: reliability.
- Evidência: só listagens usam `acquireMailboxLock` com timeout (`email-client.ts:464-500`); locks diretos sem timeout em `:888,1876,1904,1934,1964,2013,2040`. `releaseImapClient:394-400` chama `logout()` sem await e apaga entrada; handlers `close`/`error` (`:345-350`) fazem `imapPool.delete(key)` incondicional.
- Impacto: um lock travado paralisa o socket compartilhado e o poller; eviction obsoleta gera churn de conexões e quota.
- Correção recomendada: rotear todos os locks por `acquireMailboxLock`/wrapper com timeout; handlers só apagam se `imapPool.get(key) === client`.
- Complexidade: complexa. Arquivos: `email-client.ts`.

### BE-12: Timeouts de tool/operação abandonam trabalho em vez de cancelar
- Severidade: P1. Categoria: reliability/data integrity.
- Evidência: `runtime.ts:852-870` corre `executeTool` contra 60s sem cancelar; `withTimeout` (`email-client.ts:215-225`) é `Promise.race`; comandos IMAP, `simpleParser` (`:1436-1440`) e envio SMTP continuam; busca interna (`:1592-1644`) continua após liberar lock; `saveAttachmentWithDialog` sem timeout de exec (`:2218`).
- Impacto: envio que expirou ainda entrega e duplica em retry; exclusão/movimentação ocorre depois do erro; trabalho fantasma enfileira no socket.
- Correção recomendada: propagar `AbortSignal`/token pelas operações longas; reportar operações side-effecting expiradas como "resultado desconhecido"; adicionar timeout em spawns de diálogo/thumbnail.
- Complexidade: complexa. Arquivos: `runtime.ts`, `email-client.ts`.

### BE-13: Servidores IMAP/SMTP customizados sem validação; SMTP STARTTLS opcional
- Severidade: P2. Categoria: security.
- Evidência: `account-manager.ts:871-883` aceita host/porta verbatim; `email-client.ts:247-271` monta opções sem validação; IMAP força `doSTARTTLS` em porta plaintext (`:269`), SMTP honra `requireTLS:false` (`:296`); teste consagra opt-out (`tests/email-transport-security.test.ts:40-45`).
- Impacto: host alucinado/injetado recebe senha; sondagem de hosts internos pelo worker; credenciais SMTP em texto claro possíveis.
- Correção recomendada: validar porta 1-65535; rejeitar loopback/privado/link-local sem flag avançada explícita; default `requireTLS:true` em SMTP quando `secure:false`.
- Complexidade: complexa. Arquivos: `account-manager.ts`, `email-client.ts`, `providers-data.ts`.

### BE-14: Resolução de avatar: buffer sem limite, redirect livre, vazamento de e-mail a terceiros
- Severidade: P2. Categoria: security/privacy/performance.
- Evidência: `account-manager.ts:18-40` só verifica tamanho após `await res.arrayBuffer()`; `fetch` segue redirects sem allowlist; GitHub `avatar_url` buscado em `:99-103,127-136`; MD5 de e-mail enviado a Gravatar/Libravatar (`:62-80`); e-mail em texto claro em URLs GitHub (`:85,111`); até 8 requisições sequenciais (`:65-140`) aguardadas em `addOrUpdateAccount:904`; gatilho lazy em `getAvatar:401-429`.
- Impacto: URL maliciosa pode estourar memória; e-mail do usuário vaza para terceiros sem consentimento; criação de conta pode consumir quase todo o timeout.
- Correção recomendada: stream com teto de bytes e abort, sem seguir redirects ou validando host/IP; concorrência com deadline; gate de consentimento para lookup de terceiros (decisão de produto).
- Complexidade: complexa. Arquivos: `account-manager.ts`.

### BE-15: Backend retorna/armazena HTML bruto; sanitização é só do renderer
- Severidade: P2. Categoria: security (defense in depth).
- Evidência: `email-client.ts:1532` retorna `parsed.html` sem sanitizar e `:1545` persiste no cache JSON; UI sanitiza, mas fallback do DOMPurify usa regex frágil (ver UI-01/SV-11).
- Impacto: qualquer consumidor de `read_email` (automações, futuras superfícies) recebe HTML não confiável; payloads transitam/repousam no storage.
- Correção recomendada: sanitizar no limite do backend ou renomear para `rawHtml` com contrato explícito e não persistir HTML bruto; coordenar com frontend.
- Complexidade: complexa. Arquivos: `email-client.ts`.

### BE-16: Lacunas de validação de ferramentas: obrigatórios não exigidos, crashes de tipo, defaults silenciosos
- Severidade: P2. Categoria: reliability.
- Evidência: `reply_email` envia `"undefined"` sem `body` (`runtime.ts:680`); `toggle_starred` assume `starred=false` (`:779`); `search_emails` com query vazia vira busca IMAP ampla (`:574`, `email-client.ts:1594-1603`); `test_account` quebra em `password` não-string e não aplica presets de provider (`runtime.ts:361-370`); `addOrUpdateAccount` quebra sem email/senha (`account-manager.ts:858-859`).
- Impacto: envio com conteúdo errado, desfavoritar acidental, dump de caixa inteira, falhas opacas.
- Correção recomendada: camada pequena de validação por tool em `runtime.ts` (strings obrigatórias, booleans, query mínima, UID numérico) e merge de presets em `test_account`.
- Complexidade: complexa. Arquivos: `runtime.ts`, `account-manager.ts`.

### BE-17: Drift manifesto vs runtime (detalhes)
- Severidade: P2. Categoria: maintainability/contract.
- Evidência: `part` declarado para `open/save_attachment` (`manifest.json:425-428,467-470`) é ignorado; comentário `runtime.ts:328-330` diz ferramentas de senha não declaradas mas manifesto declara `uiOnly`; `test_account` exige só email/password mas runtime precisa de imap/smtp completos; itens de anexo declaram `path` mas não `localPath`/`contentId` aceitos (`email-client.ts:1701-1704`); precedência `content` vs `base64Data` diverge entre send/draft (`:1691-1701` vs `:1841-1852`); `add_account` exige `provider` no manifesto mas runtime detecta; eventos `badge_update`/`notification` emitidos (`runtime.ts:183-216`) mas não declarados em `eventTypes` (`manifest.json:243-307`); `email_sent` só emitido por `send_email` (`runtime.ts:609-619`), não por reply/forward; `account_status_changed` só em sucesso de add (`:309-313`).
- Impacto: schema do assistente não reflete runtime; automações perdem `email_sent` de respostas/encaminhamentos; revisores não sabem qual lado é fonte de verdade.
- Correção recomendada: passe único de alinhamento contrato/runtime e emissão de eventos no caminho comum de envio; remover comentário obsoleto.
- Complexidade: complexa. Arquivos: `runtime.ts`, `email-client.ts`, `manifest.json`.

### BE-18: Poller/priming: falha de prime zera baseline, primes concorrentes, sem backoff offline, snippet vazio
- Severidade: P2. Categoria: reliability/performance.
- Evidência: `account-manager.ts:689-692` define `lastSeenUids=0` em falha de prime; `tests/account-prime.test.ts:53-74` consagra isso; `primeInitialUids:705-709` roda sequencial no boot enquanto poller já roda (`:567-568`) e `checkAllAccountsForNewEmails:1032-1035` prime de novo, sem single-flight; falhas de rede sem cooldown (`:1026,1038-1059`); `snippet:''` em list/search (`email-client.ts:938,1630`) quebra `email_matching_filter.containsKeyword` (`runtime.ts:174`).
- Impacto: tempestade de notificações após queda, alertas duplicados, churn de rede offline, automações por palavra-chave silenciosamente quebradas.
- Correção recomendada: falha de prime deixa baseline não definido e tenta de novo; single-flight por conta; backoff de rede; popular snippet no mapeamento de list/search.
- Complexidade: complexa. Arquivos: `account-manager.ts`, `email-client.ts`.

### BE-19: Trabalho de rede/CPU sem limite em listagem, categorias, busca e anexos
- Severidade: P2. Categoria: performance.
- Evidência: `listMailboxes` faz STATUS sequencial por pasta e recount sequencial por pasta não lida (`email-client.ts:639-691`), repetido por resolução de rascunho (`:1779,1788`); categorização Gmail faz 4 buscas `X-GM-RAW` sequenciais sem timeout (`:843-852`); social genérico faz 9 buscas sequenciais (`:1010-1018`); category/search buscam todos os UIDs antes de fatiar (`:962-966,1598-1603`); `fetchFullMessage` baixa/parseia tudo e grava todos os anexos (`:1429-1513`); `downloadAttachmentToFile` rebaixa/reparseia tudo (`:2107-2139`); warm-up de thumbnails dispara PowerShell/Office sem limite (`:1494-1496`); listagem usa sequence ranges que mudam sob expunge (`:1196-1207`); `getNotificationPrefs` faz IPC por evento/pasta (`account-manager.ts:299-301`, `runtime.ts:142,385`); `pruneMessageCache` é walk síncrono (`email-client.ts:110-144`).
- Impacto: pastas lentas, quota IMAP, event-loop travado, `list_folders` lento.
- Correção recomendada: lotear/limitar buscas de categoria e UIDs, extrair anexo único via BODYSTRUCTURE-part, semáforo de thumbnails, cache em memória de prefs com invalidação, prune assíncrono em lotes.
- Complexidade: complexa. Arquivos: `email-client.ts`, `account-manager.ts`, `runtime.ts`.

### BE-20: Erros engolidos (cerca de 55 catches vazios) e três contratos de resultado inconsistentes
- Severidade: P2. Categoria: reliability/maintainability.
- Evidência: 17 `catch {}` em `account-manager.ts` e 38 em `email-client.ts`; `runtime.ts` tem 12; contratos misturam throw, `{ok:false}` e `null` (`email-client.ts:2148-2150,716-740,1401-1403`); `list_accounts` reporta falha de decrypt como "nenhuma conta" (`runtime.ts:287-303`).
- Impacto: storage corrompido reseta preferências, falhas de auth e pastas vazias ficam indistinguíveis, diagnóstico difícil.
- Correção recomendada: contrato único por camada (erros tipados internos, mapeamento no runtime), logar catches via `setDiagnosticSink`, não retornar default silencioso em falha de storage.
- Complexidade: complexa. Arquivos: backend em geral; dobrar em BE-04/05/10/11.

### BE-21: God modules e lógica triplicada
- Severidade: P2. Categoria: architecture/maintainability.
- Evidência: `email-client.ts` (2309 linhas, 51 exports em `:2258-2309`) mistura pool, IMAP, SMTP, drafts, categorias, cache, thumbnails PowerShell/WinRT/COM e diálogos; `runtime.ts:268-838` switch de ~570 linhas repetindo `resolveAccountForTool` ~25 vezes; `account-manager.ts` mistura migração, avatar, polling, priming e quota; classificação de categoria existe em 3 lugares (`email-categories.ts:52-96`, `email-client.ts:909-920,791-798`); presets de provider duplicados (`providers-data.ts` vs `src/services/providers.ts`); normalização de anexo duplicada; construtor de `AccountManager` sobrescreve listener global (`account-manager.ts:204-208`).
- Impacto: mudanças arriscam regressões cruzadas; drift garantido entre cópias; testes exigem monkey-patch de globais.
- Correção recomendada: extrair `imap-pool`, `message-cache`, `thumbnail-service`, `smtp-send/draft` e handlers de domínio; eliminar classificador inline; teste de paridade para providers; executar após correções funcionais.
- Complexidade: complexa. Arquivos: backend em geral.

### BE-22: TypeScript decorativo no runtime: shim `any`, `strict:false`, arquivos fora do typecheck
- Severidade: P2. Categoria: maintainability.
- Evidência: `runtime-shim.d.ts:1-5` declara `process/require/module/momai` como `any`; `tsconfig.runtime.json:7-8` tem `strict:false, noImplicitAny:false`; include (`:15-23`) omite `storage-ipc.ts` e `imap-connection-policy.ts`; módulos usam `require('./x.ts')` CommonJS em TS (`runtime.ts:84-105`).
- Impacto: `pnpm typecheck` dá falsa confiança; shapes de conta/IMAP/storage e payloads não são checados.
- Correção recomendada: incluir arquivos faltantes, tipar módulos pequenos e introduzir interfaces compartilhadas; não converter para ESM sem verificar contrato de carregamento do host.
- Complexidade: complexa. Arquivos: tsconfigs, shim, backend.

### BE-23: Anomalias de build/empacotamento: packager local quebrado, watch sem scripts, sourcemaps sempre ligados
- Severidade: P2. Categoria: build/maintainability.
- Evidência: `package.json:12` empacota pelo packager canônico pai, mas `scripts/package-extension.mjs:26-41` é segundo packager obsoleto que omite `storage-ipc.ts`, `imap-connection-policy.ts` e `email-categories.ts` e roda `pnpm prune --prod` (`:22`) depois reinstala (`:58`); `build.mjs:97-117` copia `.ps1` só fora de watch; `:79` sempre emite sourcemaps; `:32-35` sai com 0 silenciosamente sem entradas; aliases `momai:*` dependem de 3 caminhos relativos ao monorepo (`:60-94`).
- Impacto: zip local quebra o worker e corrompe dev install; watch usa scripts antigos; mapas de fonte podem vazar se packager mudar; builds standalone falham de forma obscura.
- Correção recomendada: remover ou redirecionar `scripts/package-extension.mjs` para o packager canônico; copiar scripts em watch; sourcemap só em dev; falhar com erro claro sem entradas; validar caminho do monorepo.
- Complexidade: simples/complexa (verificar packager real). Arquivos: `build.mjs`, `scripts/package-extension.mjs`, `package.json`.

### BE-24: Vazamentos de shutdown e subprocessos
- Severidade: P2. Categoria: reliability.
- Evidência: `runtime.ts:223-225` intervalo de heartbeat e `account-manager.ts:946-951` poll interval sem `unref`/stop; shutdown é `process.exit(0)` (`runtime.ts:871-878`) sem liberar pool; `saveAttachmentWithDialog` sem timeout (`:2218`); thumbnail mata PowerShell em 25s (`:1317`) mas pode deixar Word/Excel COM órfãos (`render-office-thumb.ps1:13-20,40-47`); scripts resolvidos a partir de `process.cwd()/scripts` (`email-client.ts:1276-1283`) com `-ExecutionPolicy Bypass`.
- Impacto: diálogos/Office zumbis, polling contra storage morto, carregamento de script dependente do CWD.
- Correção recomendada: `dispose()` limpando intervalos/pool; timeout + kill de árvore para spawns; restringir candidatos de script a caminhos relativos à extensão.
- Complexidade: complexa. Arquivos: `runtime.ts`, `account-manager.ts`, `email-client.ts`, scripts `.ps1`.

### BE-25: Efeitos colaterais de criação/heurística em move/delete/resolução de rascunho
- Severidade: P2. Categoria: data integrity.
- Evidência: `moveMessage` (`email-client.ts:2018-2036`) trata quase qualquer erro com "mailbox/folder" como pasta destino ausente e `ensureMailboxExists` cria pasta (`:1989-1994`, erros engolidos); `deleteMessage` lista pastas dentro do lock (`:1964-1966`) e escolhe Trash por substring `includes('trash')`; `resolveDraftsFolder` (`:1759-1796`) cascateia cache, listMailboxes com recounts, `list()` bruto; hint `draftFolder` ignora verificação (`:1760`).
- Impacto: pastas criadas por typo, moves para pasta não intencional, delete em pasta parecida, primeiro save lento.
- Correção recomendada: validar `toFolder` contra lista conhecida (criar só em fluxo explícito); matching Trash por `specialUse` com fallback exato; remover heurística de substring.
- Complexidade: complexa. Arquivos: `email-client.ts`.

### BE-26: Código morto e pequenas dívidas de correção
- Severidade: P3. Categoria: maintainability.
- Evidência: `UNREAD_WINDOW_MS` sem uso (`email-client.ts:539`); exports wrappers `getStartOfToday/countUnreadTodayInFolder` (`:550-552,602-604`); alias `generatePdfThumbnail` (`:1358`); param `logger` sem uso (`:276`); `storage-ipc.ts:71-72` collections/sessionFiles nunca usados pelo runtime; `getAccount(id)` cai para conta ativa/primeira em id desconhecido (`account-manager.ts:825-836`); detecção de provider por substring (`providers-data.ts:99-103`, `fakegmail.com` casa Gmail); remoção de espaços em todas as senhas (`account-manager.ts:859`, `runtime.ts:364`); strings pt-BR hardcoded (`email-client.ts:904,928,1521`); `ENOENT` de thumbnail sem guarda de plataforma (também SV-17).
- Impacto: baixo individualmente; ruído e convite a drift.
- Correção recomendada: remover exports/constantes mortas, match exato de domínio, strip de espaços só para providers de app password, localizar strings.
- Complexidade: simples. Arquivos: espalhados.

### BE-27: Lacunas de teste para comportamentos de maior risco; um teste consagra bug
- Severidade: P2. Categoria: testing.
- Evidência: nenhum teste importa `runtime.ts`/`executeTool` (grep em `tests/` sem ocorrências); sem testes para `storage-ipc.ts`, caminhos de anexo em `sendEmail`, extensões em `openFileWithDefaultApp`, limites de avatar, ressurreição de legado (BE-05), UIDVALIDITY (BE-08); `tests/account-prime.test.ts:53-74` afirma baseline 0 em falha (BE-18).
- Impacto: superfícies mais arriscadas (autorização de tool, corrida de persistência, acesso a arquivo) regressam invisivelmente.
- Correção recomendada: guardar bootstrap de `runtime.ts` atrás de main check para permitir import puro; adicionar testes do dispatcher com fakes e testes de regressão junto de cada correção.
- Complexidade: complexa (harness)/simples (unidades). Arquivos: `runtime.ts`, `tests/`.

---

## 2. Manifesto, contrato, docs e locales (MD)

### MD-01: Chaves duplicadas no manifesto sombreiam ícones e cores
- Severidade: P1. Categoria: manifest hygiene/store review.
- Evidência: primeiro bloco em `manifest.json:5-10` (`icon_bg:#2563EB`, `icon:"icon.svg"`, `sidebar_icon:"icon.svg"`, `sidebar_icon_essential`, `sidebar`) repete em `:161-165` e `:174` com valores efetivos (`#4f46e5`, SVG inline, gradiente inline). `JSON.parse` é last-wins, então `icon.svg` fica órfão e o primeiro bloco é morto.
- Impacto: validadores estritos podem rejeitar chaves duplicadas; ferramentas first-wins podem enviar ícones diferentes; confusão de revisão.
- Correção recomendada: remover o primeiro bloco (`:5-10`) mantendo o segundo; decidir se `icon.svg` é removido ou usado.
- Complexidade: simples. Arquivos: `manifest.json` (e opcionalmente `icon.svg`).

### MD-02: `permission: "allow"` local em todas as ferramentas, incluindo destrutivas e credenciais
- Severidade: P1 (pendente de decisão). Categoria: security compliance/contract.
- Evidência: alteração local no working tree (+101 linhas em `manifest.json`) adiciona `"permission": "allow"` a todas as 21 ferramentas públicas e 8 `uiOnly` em `:1073-1152`; `add_account` requer senha plaintext (`:907-924`); `remove_account`/`delete_email` são destrutivas. HEAD não tinha `permission` nesses tools.
- Impacto: se o host honrar `permission`, commitar isso converte política previamente gated/default em auto-allow para enviar/excluir e-mail, remover conta e passar credencial via LLM.
- Correção recomendada: não commitar o diff local como está; decidir por ferramenta (manter default/ask para envio/exclusão/contas; repensar `add_account`/`test_account` como `uiOnly` ou remover do assistente). Verificar semântica de `permission` no host.
- Complexidade: complexa (decisão). Arquivos: `manifest.json`, `SKILL.md`, runtime comentário.

### MD-03: Novas ferramentas `uiOnly` declaram schemas vazios, mas runtime/UI passam argumentos reais
- Severidade: P1 (pendente de decisão local). Categoria: tool contract.
- Evidência: 8 entradas em `manifest.json:1073-1152` têm `"properties": {}`. Runtime lê `args.email || args.accountId` (`runtime.ts:337`), argumentos de `forget_remembered_password` (`:347`), prefs em `set_notification_prefs` (`:806-810`), `accountId/id/email` em `get_avatar` (`:816`), `avatar` em `set_avatar` (`:821`), `accountId/id` em `remove_avatar` (`:826`). UI envia esses campos (`src/services/api.ts:32,34,102,106,108,110`).
- Impacto: se o host impor schema por chamada, chamadas da UI serão rejeitadas; se não, declarações viram documentação enganosa.
- Correção recomendada: preencher propriedades dos 6 tools que recebem argumentos, mantendo `uiOnly: true`; atualizar comentário obsoleto em `runtime.ts:328-330`.
- Complexidade: simples. Arquivos: `manifest.json`, comentário em `runtime.ts`.

### MD-04: `messageId` com semânticas diferentes por ferramenta e `required` anulando aliases
- Severidade: P1. Categoria: tool contract/runtime behavior.
- Evidência: `read_email` exige `messageId` (`manifest.json:375-377`) e declara `id`/`uid` (`:391-398`), runtime aceita qualquer (`runtime.ts:456`); mesmo em `open_attachment` (`:413-444`) e `save_attachment` (`:455-486`). `mark_as_read` descreve "ID ou UID" (`:788`) mas runtime faz `parseInt(args.messageId || args.uid, 10)` (`runtime.ts:744`), igual em mark_as_unread/toggle_starred/delete/move (`:762,778,786,794`). `reply_email` (`:669`) e `forward_email` (`:710`) só leem `args.messageId` sem aliases.
- Impacto: Message-ID header em mark_as_read vira `NaN`; chamadas usando `uid`/`id` falham validação; mesmo nome tem três contratos.
- Correção recomendada: escolher identificador canônico por família, alinhar manifesto/SKILL/runtime; resolver Message-ID no runtime ou deixar UID numérico explícito; aceitar aliases em reply/forward ou documentar.
- Complexidade: complexa. Arquivos: `manifest.json`, `runtime.ts`, `SKILL.md`.

### MD-05: Schemas de `add_account`/`test_account`: objetos aninhados nus e `provider` obrigatório que runtime trata como opcional
- Severidade: P2. Categoria: tool contract.
- Evidência: `add_account` exige `provider` (`manifest.json:907-911`) mas runtime auto-detecta (`account-manager.ts:860-861`, assinatura `:853`); `imap`/`smtp` em add/test são só `"type":"object"` sem propriedades (`manifest.json:937-944,1012-1019`) enquanto runtime espera `{host,port,secure,user}`/`{host,port,secure,requireTLS,user}` (`account-manager.ts:855-856,871-883`); descrição de `add_account` não menciona update por `id`.
- Impacto: assistente não consegue construir conta customizada pelo schema; obriga inventar provider.
- Correção recomendada: expandir schemas de imap/smtp, remover `provider` de `required`, ajustar descrição para mencionar update por `id`.
- Complexidade: simples. Arquivos: `manifest.json`.

### MD-06: Schema de itens de anexo omite aliases aceitos pelo runtime
- Severidade: P2. Categoria: tool contract.
- Evidência: `send_email` (`manifest.json:609-623`) e `save_draft` (`:671-685`) declaram `filename, contentType, content, base64Data, path, cid`, mas runtime também lê `localPath` e `contentId` (`email-client.ts:1701-1704,1851-1854`).
- Impacto: baixo hoje, mas host futuro que enforça schema pode descartar aliases usados pela UI.
- Correção recomendada: adicionar `localPath`/`contentId` aos schemas ou remover suporte aos aliases após grep nos payloads; preferir canonizar `path`/`cid`.
- Complexidade: simples. Arquivos: `manifest.json`, `email-client.ts`.

### MD-07: `SKILL.md` documenta só 11 de 21 ferramentas públicas
- Severidade: P1. Categoria: documentation/assistant behavior.
- Evidência: `SKILL.md:12-21` lista `list_accounts`, `list_emails`, `read_email`, `search_emails`, `send_email`, `reply_email`, `forward_email`, `mark_as_read`, `mark_as_unread`, `delete_email`, `move_email`; faltam `open_attachment`, `save_attachment`, `get_attachment_preview`, `save_draft`, `add_account`, `remove_account`, `set_active_account`, `test_account`, `list_folders`, `toggle_starred`.
- Impacto: assistente não oferece anexos, rascunhos, pastas, estrela e gestão de conta apesar das ferramentas existirem.
- Correção recomendada: adicionar as 10 ferramentas com orientação curta de parâmetros, alinhada ao manifesto; observar decisão MD-02 para ferramentas de conta.
- Complexidade: simples. Arquivos: `SKILL.md`.

### MD-08: `AUTOMATION.md` desatualizado contra eventos e parâmetros do manifesto
- Severidade: P2. Categoria: documentation/automation contract.
- Evidência: guia documenta 2 triggers (`AUTOMATION.md:7,18`) mas manifesto declara 4 eventTypes (`manifest.json:243-307`) e runtime emite `email_sent` (`runtime.ts:612`) e `account_status_changed` (`runtime.ts:311`); payload de `new_email` no guia inclui `to` (`AUTOMATION.md:12`) que não é campo declarado (`manifest.json:247-277`) e omite `uid`, `category`, `email` (`runtime.ts:151-163`); ações (`AUTOMATION.md:28-46`) omitem `cc/bcc/attachments/inReplyTo/references` de send, `replyAll/folder` de reply, `accountId/folder` de forward, e omitem `mark_as_unread`, `move_email`, `toggle_starred`, `save_draft`.
- Impacto: autores de automação não configuram ações/condições reais; configuram campo `to` inexistente e ficam com suporte confuso.
- Correção recomendada: regenerar tabelas a partir do manifesto final, incluindo os 4 eventos e payloads completos.
- Complexidade: simples. Arquivos: `AUTOMATION.md`.

### MD-09: Declarações de campos de eventTypes incompletas vs payloads do runtime
- Severidade: P2. Categoria: automation contract.
- Evidência: `email_sent` (`manifest.json:301-303`) e `account_status_changed` (`:304-306`) só têm label sem `fields`, mas runtime envia `{accountId,to,subject,messageId}` (`runtime.ts:613-618`) e `{accountId,status}` (`:312`); `new_email` declara 6 campos (`manifest.json:247-277`) mas runtime envia também `to`, `uid`, `category`, `email` (`runtime.ts:149-164`); `email_matching_filter.containsKeyword` (`manifest.json:291-294`) recebe só snippet (`runtime.ts:174`) e evento é emitido incondicionalmente (`:167-177`).
- Impacto: UI de automação não oferece campos de condição para 2 dos 4 eventos; condições em `to/category/uid` ficam invisíveis; expectativa de keyword no corpo não corresponde ao snippet.
- Correção recomendada: adicionar `fields` tipados para os dois eventos e campos faltantes de `new_email`; documentar que `containsKeyword` testa preview; alinhar com MD-08/MD-11.
- Complexidade: complexa (decisão de filtro vs payload). Arquivos: `manifest.json`, `runtime.ts`.

### MD-10: Exemplo em `AUTOMATION.md` referencia outra extensão pelo nome
- Severidade: P2. Categoria: extension decoupling/compliance.
- Evidência: `AUTOMATION.md:57-61` usa `momai-whatsapp.send_message` no exemplo "Alerta no WhatsApp".
- Impacto: violação de zero cross-extension leak; quebra se a outra extensão não existir/for renomeada.
- Correção recomendada: substituir por `system.notify` ou placeholder `<other-extension>.<action>` sem nome concreto.
- Complexidade: simples. Arquivos: `AUTOMATION.md`.

### MD-11: Matriz de locales do manifesto assimétrica: só en-US localiza tools/eventTypes e só cobre 6 tools
- Severidade: P2. Categoria: localization/store copy.
- Evidência: `en-US` sozinho tem `eventTypes` e `tools` (`manifest.json:46-105`); pt-BR/es/de/fr/it só têm `name/description/category/tags` (`:22-34,107-158`); bloco `en-US.tools` cobre 6 de 29 tools (`:81-104`); campos de evento en-US não têm `type/description` que top-level pt tem (`:50-67` vs `:248-256`).
- Impacto: UI de automação/tool-picker em es/de/fr/it cai para português; inglês fica com 1/3 dos tools.
- Correção recomendada: completar matriz (eventTypes + todos tools públicos em 6 locales) ou, no mínimo, estender en-US a todos tools e remover assimetria documentada; tradução em rodada dedicada.
- Complexidade: simples (mecânica, volume grande). Arquivos: `manifest.json`.

### MD-12: `manifest.storage.locations` lista só 1 de vários arquivos/chaves persistidos
- Severidade: P2. Categoria: security compliance/store review.
- Evidência: `manifest.json:1176-1181` lista só `"accounts.json.enc"`. Runtime persiste `notify-prefs.json`, `remembered-passwords.json.enc` (`account-manager.ts:195-197`), chaves de avatar em host storage (`:359-360,378,437`), arquivos legados `avatar_<accountId>.txt` (`:384,440`) e cache de anexos (`email-client.ts:37`).
- Impacto: revisão de loja/segurança pergunta onde dados moram; arquivo de senhas esquecido é o pior item a omitir.
- Correção recomendada: estender `locations` com `remembered-passwords.json.enc`, `notify-prefs.json`, padrão de avatar e cache; verificar sintaxe aceita pelo schema.
- Complexidade: simples. Arquivos: `manifest.json`.

### MD-13: Rotas declaradas não cobrem `/command` usado pela UI
- Severidade: P2. Categoria: API contract/security.
- Evidência: manifesto declara só 4 rotas `/accounts` (`manifest.json:1154-1175`); UI/share chamam `POST /extensions/momai-emails/command` (`src/services/api.ts:9-13`, `src/share.tsx:70-80`); runtime tem caso `command` (`runtime.ts:270-277`); `/command` não aparece no manifesto.
- Impacto: ou as 4 rotas são superfície pública obsoleta (incluindo `POST /accounts/add` com credencial) ou `/command` é endpoint genérico reservado; ambiguidade de exposição.
- Correção recomendada: confirmar contrato do host; remover rotas legadas se `/command` for reservado ou declarar explicitamente a rota de comando e reauditar exposição de `add_account`/`remove_account` via HTTP.
- Complexidade: complexa (decisão com host). Arquivos: `manifest.json`.

### MD-14: Strings de reply/forward/notificação do worker só existem para pt-BR e en-US
- Severidade: P2. Categoria: localization.
- Evidência: `_WORKER_LOCALE` mapeia qualquer locale não inglês para `pt-BR` (`runtime.ts:9-13`); `_WORKER_STRINGS` define só pt-BR/en-US (12 chaves cada, `:15-44`); strings aparecem em cabeçalhos de resposta (`runtime.ts:680`), forward (`:718`) e prefixo TTS (`:202-205`).
- Impacto: usuários es/de/fr/it recebem cabeçalhos em português em respostas/encaminhamentos e prefixo TTS em português.
- Correção recomendada: adicionar entradas es/de/fr/it (12 chaves cada) e branches de detecção; alteração restrita a `runtime.ts:9-48`.
- Complexidade: simples. Arquivos: `runtime.ts`.

### MD-15: READMEs dizem permissão "System" mas manifesto concede `shell`
- Severidade: P3. Categoria: documentation accuracy.
- Evidência: todos os 6 READMEs listam "System/Sistema/Système" para abrir anexos (ex.: `README.md:31-33`, `README.pt-BR.md:31-33`); manifesto concede `shell` (`manifest.json:177-182`), usado por `explorer.exe`/`powershell.exe`/`xdg-open` (`email-client.ts:1317,2182-2186,2218`).
- Impacto: usuário/revisor não mapeia prosa para prompt real de permissão.
- Correção recomendada: renomear bullet para Shell/comandos do sistema em todos os 6 READMEs.
- Complexidade: simples. Arquivos: 6 READMEs.

### MD-16: Resolução de avatar envia e-mail a Gravatar/Libravatar/GitHub sem divulgação
- Severidade: P1. Categoria: privacy/security compliance.
- Evidência: fetcher default ligado (`account-manager.ts:201-203`) faz hash MD5 para Gravatar/Libravatar (`:62-79`) e envia e-mail em texto claro em URLs GitHub (`:85,111`); roda automaticamente ao resolver avatar (`:407-440`, `:904`); READMEs só divulgam rede para mensagens (`README.md:31`).
- Impacto: e-mail do usuário é transmitido a três terceiros sem divulgação em README/loja.
- Correção recomendada: menor mudança segura é divulgar nas permissões dos 6 READMEs que lookup de foto usa Gravatar/Libravatar/GitHub; solução de longo prazo é gate/remoção do lookup GitHub (decisão de produto).
- Complexidade: simples (divulgação)/complexa (gate). Arquivos: 6 READMEs; opcionalmente `account-manager.ts`.

### MD-17: Polimento dos READMEs: sem links de idioma; categoria Forums não mencionada
- Severidade: P3. Categoria: documentation.
- Evidência: nenhum dos 6 READMEs linka para as outras versões (`README.md:1-33` etc.); `list_emails` declara filtro `forums` (`manifest.json:354-363`) mas READMEs listam só Primary/Promotions/Updates/Social (ex.: `README.md:9`); classificador mapeia forums para updates (`email-categories.ts:36,72-73`).
- Impacto: descoberta e precisão menores; sem links quebrados hoje.
- Correção recomendada: adicionar switcher de idioma em todos os 6 READMEs; opcionalmente alinhar texto sobre Forums.
- Complexidade: simples. Arquivos: 6 READMEs (+ opcional `manifest.json`).

### MD-18: Sem `toolPriority` apesar de ferramentas de envio sobrepostas
- Severidade: P3. Categoria: tool contract/assistant routing.
- Evidência: manifesto declara 21 tools públicos (`manifest.json:308-1072`) sem `toolPriority`; `send_email` (`:561`), `reply_email` (`:702`), `forward_email` (`:741`), `save_draft` (`:628`) competem por intenção de escrever e-mail; `SKILL.md:25` só cobre via prosa; `save_draft` não tem `required` (`manifest.json:632-699`) embora runtime rejeite rascunho vazio (`email-client.ts:1804-1805`).
- Impacto: roteamento errado do assistente depende só da descrição; chamada de rascunho pode ser schema-válida e falhar sempre.
- Correção recomendada: verificar schema de `toolPriority` no host e declarar ordenação; documentar restrição de `save_draft` ou marcá-lo `uiOnly` se o assistente não deve rascunhar.
- Complexidade: complexa (verificação de schema do host). Arquivos: `manifest.json`.

### MD-19: Contrato de ferramentas duplicado à mão entre manifesto JSON e switch em `any`, sem teste de contrato
- Severidade: P2. Categoria: maintainability/contract drift.
- Evidência: `executeTool(toolName: string, args: any)` com switch manual (`runtime.ts:268-269`); sem `defineTool`/`ToolDefinition`/`ToolResult` do `momai-sdk`; shim local termina em `[key:string]: any` (`src/types/momai-sdk.d.ts:33`); `tsconfig.json:34` mapeia `momai:sdk` para o shim; único teste que consome manifesto é widget (`tests/widgets.test.ts:2-13`).
- Impacto: cada campo novo exige edição em dois lugares; causa-raiz de MD-03/05/06.
- Correção recomendada: teste de contrato `tests/manifest-contract.test.ts` checando nomes de tools iguais aos cases, todo `args.*` declarado no schema, chaves duplicadas no manifesto e paridade de locales; adoção de tipos públicos do SDK como follow-up.
- Complexidade: complexa. Arquivos: novo teste; opcionalmente shim/tsconfig.

### MD-20: Inconsistências menores de tema/copy no manifesto
- Severidade: P3. Categoria: manifest hygiene/localization.
- Evidência: `theme.gradient` é `"from-blue-500 to-indigo-600"` mas `accent` é `"blue"` (`manifest.json:1182-1185`), enquanto `icon_bg` efetivo é índigo `#4f46e5` (`:161`); `ui.share.name` é pt-BR `"E-mail"` (`:192`); `name`/`description` dos widgets são pt-BR (`:197-198`) sem entradas de locale para widgets em `manifest.locales`.
- Impacto: drift cosmético de tema; usuários não-pt veem títulos em português em pickers que não leem `src/locales`.
- Correção recomendada: `accent: "indigo"`; para share/widgets, localizar via mecanismo suportado ou documentar pt-BR como canônico.
- Complexidade: simples. Arquivos: `manifest.json`.

---

## 3. Serviços, tipos, testes e infraestrutura (SV)

### SV-01: 4 testes `.tsx` que estouraram timeout importam componentes pesados dentro de `it()` no timeout padrão de 5s
- Severidade: P1. Categoria: test infrastructure/reliability.
- Evidência: `vitest.config.ts:1-12` não define `testTimeout`/`hookTimeout`/`pool`/`environment`/`setupFiles`; os 4 arquivos fazem import dinâmico dentro de cada `it()` (`tests/yahoo-header.test.tsx:9,17,49`, `tests/email-refresh-spin.test.tsx:41,47,53`, `tests/email-instant-open.test.tsx:42,51`, `tests/email-reader-spacing.test.tsx:9,47`); grafos incluem barrels de heroicons, `AttachmentBadge` e `pdfjs-dist` (`src/services/pdf-preview.ts:4`); `tests/composer-autocomplete.test.tsx:7` importa estaticamente e passa.
- Impacto: suíte fica vermelha em primeira execução/cache frio ou carga, mascara regressões reais.
- Correção recomendada: hoistar imports para topo dos 4 arquivos; só se ainda flakar em cache frio, adicionar `testTimeout: 10_000` como rede de segurança. Não aumentar timeout como correção principal.
- Complexidade: simples. Arquivos: 4 testes; opcionalmente `vitest.config.ts`.

### SV-02: "Salvar anexo como..." empacotado cai silenciosamente em Downloads porque o caminho do `.ps1` não existe no layout distribuído
- Severidade: P1. Categoria: packaging/runtime path bug.
- Evidência: `email-client.ts:2202` só procura `path.join(__dirname, 'scripts', 'save-attachment-dialog.ps1')`; thumbnails procuram 6 candidatos incluindo `dist/scripts` (`:1276-1284`); `build.mjs:105-116` copia scripts para `dist/scripts/`; packager central exclui `scripts/` raiz (`../package-extension.mjs:40`) e local também não inclui; fallback em `email-client.ts:2205,2234-2250` copia para Downloads e reporta sucesso.
- Impacto: no pacote final, no Windows o diálogo Salvar Como nunca aparece; arquivos caem em Downloads.
- Correção recomendada: extrair `findRuntimeScript(name)` com candidatos de thumbnail + `dist/scripts` e usar nos dois scripts; teste com temp dir contendo só `dist/scripts/...`.
- Complexidade: simples. Arquivos: `email-client.ts`.

### SV-03: Camada de API frontend `any` ponta a ponta e erros engolidos em cast
- Severidade: P2. Categoria: type safety/service layer.
- Evidência: `src/services/api.ts:7` `executeCommand<T = any>(..., args: Record<string, any>)`; erros retornam `{ok:false,error} as T` (`:16-20`); payloads/respostas `any` em `:25-76`; tipos existentes em `src/services/types.ts:23-49,90,101-115` não usados; widgets compensam com `as any` (`src/widgets/services/emailWidgets.ts:33,36`); `timeoutMs` repassado mas sem abort/timeout local (`api.ts:9-13`).
- Impacto: mudança de shape do worker compila silenciosamente; `{ok:false} as T` derrota discriminated result; chamada pendurada trava caller.
- Correção recomendada: tipar métodos `listAccounts/listFolders/listEmails/readEmail/searchEmails` com DTOs existentes; payloads de add/test/send/saveDraft/reply/forward; `executeCommand` retorna `Promise<T>` com constraint `{ok:boolean;error?:string}`; remover casts de widget.
- Complexidade: complexa. Arquivos: `api.ts`, `emailWidgets.ts`, callers em `page.tsx`/componentes.

### SV-04: Declarações do SDK do host apagam toda segurança no boundary da extensão
- Severidade: P2. Categoria: type safety/host boundary.
- Evidência: `src/types/momai-sdk.d.ts:33` `[key:string]: any`; `api.get/post/delete` retornam `Promise<any>` (`:5-8`); `useShare`, `useAutocomplete`, `AutocompleteInput/Textarea`, `ScopedHistoryStore` são `any` (`:59-63`); `Window.*` todos `any` (`:77-85`); `runtime-shim.d.ts:1-5` declara `momai/process/module/require` como `any`; `src/services/i18n.ts:46-54` usa fallback `require('momai:sdk')` em código ESM/browser com eslint-disable sem eslint no repo.
- Impacto: boundary mais crítico sem checagem; vazamento de `any` de SV-03; fallbacks de autocomplete existem por shim incapaz de descrever.
- Correção recomendada: remover index signature; tipar `MomAISDK` com forma declarada; `api.post<T>` genérico; tipar superfícies extras usadas; remover fallback `require` em `i18n.ts` ou restringir ao global lookup; corrigir erros incrementalmente.
- Complexidade: complexa. Arquivos: `momai-sdk.d.ts`, `runtime-shim.d.ts`, `i18n.ts`, consumidores de `sdk.*`.

### SV-05: `typecheck` não cobre testes/build/config e roda runtime com `strict:false`
- Severidade: P2. Categoria: build/type safety.
- Evidência: `tsconfig.json:37` include só `src/**/*` e `runtime-shim.d.ts`; `tests/**`, `vitest.config.ts`, `build.mjs` sem tsconfig; `tsconfig.runtime.json:7-8` `strict:false,noImplicitAny:false` para worker de credenciais/IMAP (`runtime.ts`, `account-manager.ts`, `email-client.ts`, `email-categories.ts`, `providers-data.ts`, `secure-storage-bridge.ts`); `src/services/types.ts:4` importa `ProviderId` sem `import type` sob `isolatedModules`.
- Impacto: erros de tipo em testes e implicit-any no worker passam; baseline verde superestima segurança.
- Correção recomendada: `tsconfig.test.json` + script typecheck; ratchet `noImplicitAny` com shim tipado e depois avaliar strict; `import type` em `types.ts:4`.
- Complexidade: complexa. Arquivos: tsconfigs, `package.json`, shim, testes.

### SV-06: Build e tipos dependem de caminhos de checkout irmão fora do repo, com fallback silencioso
- Severidade: P2. Categoria: build/portability.
- Evidência: `tsconfig.json:18-33` mapeia `momai:*` para `../../momai/...` e `../momai/...`; `build.mjs:61-67` chuta `momaiSrcDir` em 3 candidatos e não verifica existência; `src/components/ContextMenu.tsx:3` importa `../../../../momai/packages/momai-sdk/src/ContextMenu` diretamente em vez de `momai:sdk` (já declarado em `momai-sdk.d.ts:55`); `vitest.config.ts` sem alias/mock.
- Impacto: checkout limpo/CI/layout diferente quebra typecheck/build/test com erros crípticos; extensão não compila standalone.
- Correção recomendada: rotear `ContextMenu` por `momai:sdk` com fallback via `makeHostGlobalsPlugin` (`build.mjs:56`); falhar com erro claro se `momaiSrcDir` não existir; longo prazo usar tipos do pacote publicado `momai-sdk`.
- Complexidade: complexa. Arquivos: `ContextMenu.tsx`, `build.mjs`, `tsconfig.json`, `vitest.config.ts`.

### SV-07: `@types/dompurify` stub depreciado e React só como peer tornam instalação frágil
- Severidade: P2. Categoria: dependencies.
- Evidência: `package.json:25` lista `@types/dompurify@^3.2.0`; lockfile marca stub depreciado ("dompurify provides its own type definitions", `pnpm-lock.yaml:596-598`); `src/services/sanitize-html.ts:38` faz `DOMPurify as any` e detecção manual (`:39-46`); React só em peer (`package.json:35-38`), lockfile auto-instala `react@19.2.8` (`pnpm-lock.yaml:26-31,4`) e `vitest.config.ts:8-9` alias para `./node_modules/react`; `vitest` preso em `2.1.9` (`package.json:33`).
- Impacto: stub pode conflitar com tipos embutidos do DOMPurify v3; instalação sem auto-install de peers quebra testes/typecheck.
- Correção recomendada: remover `@types/dompurify`, regenerar lockfile, usar `sanitize` tipado diretamente e deletar dança de `any`; adicionar `react`/`react-dom` como devDependencies (produção já usa globais do host via `build.mjs:53-55`); avaliar upgrade do Vitest em passo separado.
- Complexidade: simples. Arquivos: `package.json`, `pnpm-lock.yaml`, `sanitize-html.ts`, `vitest.config.ts`.

### SV-08: Presets de provider duplicados entre UI e worker sem guarda de paridade
- Severidade: P2. Categoria: duplication/drift risk.
- Evidência: `src/services/providers.ts:28-117` e `providers-data.ts:6-95` têm presets idênticos (Gmail/Outlook/Hotmail/Yahoo/custom, hosts, portas, secure, requireTLS, help URLs, descrições pt-BR); `detectProviderFromEmail` duplicado (`providers.ts:151-158` vs `providers-data.ts:97-104`); nenhum teste referencia `providers-data`/paridade; `providers.ts:160-163` faz patch `module.exports` em módulo ESM de UI.
- Impacto: mudança de host/porta em uma cópia dessincroniza criação e teste de conexão; patch morto confunde revisão.
- Correção recomendada: primeiro teste de paridade espelhando categorias (deep-equal dos campos e detecção por tabela de domínios); opcionalmente gerar uma cópia a partir da outra ou compartilhar JSON; remover patch `module.exports`.
- Complexidade: simples. Arquivos: `providers.ts`, `providers-data.ts`, novo teste.

### SV-09: Duas filas de fundo manuais e dois helpers "close-and-run-background" duplicam o mesmo motor
- Severidade: P2. Categoria: duplication/maintainability.
- Evidência: `src/services/prewarm.ts:105-107,149-222` vs `src/services/body-prefetch.ts:40-42,89-170` repetem fila sequencial com throttle, retry limitado, geração/cancelamento e contagem de tentativas (com diferença de guarda em `prewarm.ts:195` vs `body-prefetch.ts:161-165`); `draft.ts:49-79` e `send.ts:8-43` são quase idênticos; classificação de pasta re-derivada em `prewarm.ts:19-31,42-43`, `Sidebar.tsx:91-92`, `EmailList.tsx:223`, `page.tsx:1823` em vez de `folders.ts`.
- Impacto: correções de retry/cancelamento precisam ser feitas duas vezes; heurísticas divergem por call site.
- Correção recomendada: extrair fila sequencial genérica (`src/services/queue.ts`) e reimplementar ambos com APIs públicas iguais; extrair `runDetached(onClose, work, handlers)`; reutilizar `normalizeFolderPath` e predicados `is*Folder`; testes atuais de prewarm/body-prefetch são rede de segurança.
- Complexidade: complexa. Arquivos: `prewarm.ts`, `body-prefetch.ts`, `draft.ts`, `send.ts`, `Sidebar.tsx`, `EmailList.tsx`, `page.tsx`.

### SV-10: Acesso a storage fragmentado: stores em memória duplicados, chaves inconsistentes, helper de teste apaga todo localStorage
- Severidade: P2. Categoria: duplication/correctness.
- Evidência: `src/services/settings.ts:28-32` vs `avatar-storage.ts:6-10`; `memoryStore()` idêntico (`settings.ts:34-45` vs `avatar-storage.ts:33-44`); resolvers `default*Store()` idênticos (`settings.ts:57-63` vs `avatar-storage.ts:48-56`); prefixos divergem (`cache.ts:6` `momai_emails_v1_`, `settings.ts:26`, `avatar-storage.ts:16` sem versão, `draft.ts:127` com hífens, `archive-origins.ts:16`); `cache.ts:44-73,126` usa `localStorage` global sem store injetável; `archive-origins.ts:41-46` `clearAllArchiveOriginsForTests()` chama `storage()?.clear?.()` apagando todo o origin (`tests/archive-origins.test.ts:12`).
- Impacto: migrações futuras redescobrem 5 implementações; helper de teste mascara bugs e destruiria dados se chamado em produção.
- Correção recomendada: criar `src/services/storage.ts` com `KeyValueStore`, `createMemoryStore()`, `defaultStore()`; migrar settings/avatar/cache (store opcional default atual); escopar clear de teste ao prefixo `momai_emails_v1_archive_origins_`.
- Complexidade: complexa. Arquivos: `settings.ts`, `avatar-storage.ts`, `cache.ts`, `archive-origins.ts`, `draft.ts`, testes.

### SV-11: Escritas de cache engolem erros e fallback do sanitizador falha aberto
- Severidade: P2 (fallback do sanitizador beira P1). Categoria: error handling/security-adjacent.
- Evidência: `src/services/cache.ts` tem 8 catches vazios (`:52,64,68,87,95,112,122,127`), vários redundantes (`:60-69` vs wrappers `:84-88,92-96,105-113,117-123`); `settings.ts:60,97` e `archive-origins.ts:11,38,45` idem; `sanitize-html.ts:51-58` fallback só remove `<script>`/`<iframe>` por regex, deixando `onerror`/`onclick`/`javascript:`/`<object>/<embed>/<form>` que o config primário proíbe (`:30-31`); composer injeta HTML sanitizado em `contentEditable` (`sanitize-html.ts:2-4`).
- Impacto: perda silenciosa de cache indiagnosticável; falha de init do DOMPurify rebaixa sanitização para 2 regexes.
- Correção recomendada: manter contrato never-throw mas rotear falhas por `onStorageError` injetável (default `console.warn` uma vez por classe) e remover wrappers redundantes; sanitizador fail-closed: sem purifier retornar string vazia ou texto escapado; teste forçando fallback.
- Complexidade: complexa (fallback simples, cache moderado). Arquivos: `cache.ts`, `settings.ts`, `archive-origins.ts`, `sanitize-html.ts`, `tests/sanitize-html.test.ts`.

### SV-12: Testes de serviço sincronizam com sleeps em timers reais e mocks globais sem tipo
- Severidade: P2. Categoria: test reliability.
- Evidência: sleeps fixos `wait(ms)` em `tests/body-prefetch.test.ts:22-24,45,66,93,120,141,170`, `tests/prewarm.test.ts:61,94`, `tests/prewarm-session.test.ts:18-20,48,71,93,125,149`, `tests/draft.test.ts:104`, `tests/send-background.test.ts:33,44`; monkey-patch manual de singletons em `tests/imap-connection-policy.test.ts:54-75,84-101,110-125` e `tests/account-prime.test.ts:30,38,60,63,83,89` incluindo `(manager as any).accounts.set(...)`; mocks sem tipo em `tests/widgets-sender.test.ts:30`, `tests/email-body-storage.test.ts:52,56,91`, `tests/account-storage.test.ts:9,15`, `tests/remembered-password.test.ts:10,16`; `vitest.config.ts` sem coverage/restoreMocks/setupFiles.
- Impacto: falhas falsas intermitentes; patches/globais vazam entre testes; sem sinal de cobertura.
- Correção recomendada: trocar sleeps por `vi.waitFor`/deferred helpers compartilhados; usar `vi.spyOn` + `vi.restoreAllMocks` e config `restoreMocks`; tipar fake stores; decidir coverage provider.
- Complexidade: complexa. Arquivos: testes citados, `vitest.config.ts`.

### SV-13: Caminhos críticos de runtime/UI sem cobertura; testes de componente só comparam strings SSR
- Severidade: P2. Categoria: test gaps.
- Evidência: nenhum teste importa `src/services/api.ts` behavior, `i18n.ts` (`normalizeLocale:30`, `getExtensionLocale:56`, `translate:78`), `pdf-preview.ts`, `providers.ts:123-158`; `useUnreadEmailsWidget.ts` sem teste de hook; `tests/widgets-sender.test.ts:3-10` mocka `emailApi` inteiro; todos `.tsx` usam `renderToStaticMarkup` (ex.: `tests/email-refresh-spin.test.tsx:42,59`, `tests/email-reader-spacing.test.tsx:26`) em Node sem jsdom, então efeitos/eventos/estado nunca executam; assertions olham classes (`sm:px-10`, `max-w-[720px]`, `animate-spin`).
- Impacto: regressões de erro de comando, fallback de locale, thumbnail PDF e estados de widget passam; testes de markup dão falsa confiança.
- Correção recomendada: testes unitários para `api.executeCommand`, `i18n`, `providers`, `pdf-preview`; para widget hook usar jsdom/Testing Library ou extrair lógica pura; manter markup tests sem tratá-los como cobertura de comportamento.
- Complexidade: complexa. Arquivos: novos testes; devDeps possíveis (`jsdom`, `@testing-library/react`).

### SV-14: Build emite sourcemaps e bundles sem minificar por padrão; segundo packager quebrado engana mantenedores
- Severidade: P2. Categoria: build/packaging.
- Evidência: `build.mjs:78-79` `minify: process.env.NODE_ENV === 'production'`, `sourcemap: true` incondicional; packager central não seta `NODE_ENV` (`../package-extension.mjs:125`), então bundles enviados ficam sem minificar; `dist/` local tem `page.js` 1.574.147 bytes + `page.js.map` 3.052.603 bytes; packager central remove `.map` (`../package-extension.mjs:81-82`); `package.json:12` aponta para packager central mas `scripts/package-extension.mjs` existe divergente, roda `pnpm prune --prod` (`:22`) e reinstala (`:58`), zipa lista que omite `email-categories.ts`, `imap-connection-policy.ts`, `storage-ipc.ts` (`:26-41`) e inclui maps; `src/services/pdf-preview.ts:4` importa `pdfjs-dist` inteiro em todo bundle via `AttachmentBadge.tsx:14`; `build.mjs:97-118` watch não copia scripts.
- Impacto: UI maior/lenta; packager local gera zip quebrado e corrompe dev install; sourcemaps vazam se strip falhar; watch testa scripts antigos.
- Correção recomendada: deletar/redirecionar `scripts/package-extension.mjs`; default produção (`minify:true`, `sourcemap:false`) com `--dev` explícito para watch; copiar `.ps1` em watch; avaliar lazy load de `pdfjs-dist` via `import()` se host suportar chunks.
- Complexidade: complexa. Arquivos: `build.mjs`, `scripts/package-extension.mjs`, `package.json`, `pdf-preview.ts`.

### SV-15: `manifest.json` contém chaves duplicadas; primeiro bloco morto
- Severidade: P3. Categoria: metadata/repo hygiene.
- Evidência: `manifest.json:5-10` (`icon_bg`, `icon`, `sidebar_icon`, `sidebar_icon_essential`, `sidebar`) repete em `:161-165,174` com valores diferentes; `JSON.parse` last-wins; `icon.svg` raiz não é o ícone efetivo.
- Impacto: editores/validadores reclamam; manutenção edita bloco sem efeito.
- Correção recomendada: deletar primeiro bloco (`:5-10`) preservando segundo; adicionar guarda de chave duplicada em teste.
- Complexidade: simples. Arquivos: `manifest.json`, `tests/widgets.test.ts` (ou novo teste).

### SV-16: Tipagem de locales não pega chaves faltantes; nomes de pasta/categoria bypassam JSONs
- Severidade: P3. Categoria: i18n/type safety.
- Evidência: `src/services/i18n.ts:17-26` tipa dicionários como `Record<string,string>` via casts (`ptBRDict as Dictionary` etc.); `translate` (`:78-87`) cai para pt-BR e depois retorna key crua; `FOLDER_TRANSLATIONS`/`CATEGORY_TRANSLATIONS` hardcoded em pt (`:164-210`) usados como fallback (`:212-220,230-232`); paridade manual confirmada (273 chaves x 6), mas sem teste.
- Impacto: futuras edições podem mandar key crua/pt-BR para outros idiomas; fallbacks divergem dos JSONs.
- Correção recomendada: tipar `Dictionary` a partir do shape do pt-BR (`Record<keyof typeof ptBRDict,string>`); teste de paridade de chaves e placeholders dos 6 JSONs; manter fallback pt só como último recurso ou dobrar nos JSONs.
- Complexidade: simples. Arquivos: `i18n.ts`, `src/locales/*.json`, novo teste.

### SV-17: Scripts PowerShell Windows/Office com guardas inconsistentes; sem LICENSE/CI/lint no repo
- Severidade: P3. Categoria: scripts/repo hygiene.
- Evidência: `scripts/render-office-thumb.ps1:13,40` exige Word/Excel COM; `render-pdf-thumb.ps1:23-24` exige WinRT; `save-attachment-dialog.ps1:14-15,35-36` exige WinForms com strings pt-BR (`:22-32,36`); `email-client.ts:1317` invoca `powershell.exe` para thumbnails sem guard `process.platform` (diferente do save dialog `:2205`); `package.json:7` declara MIT mas não há `LICENSE`, `.github/workflows`, lint ou editorconfig no repo da extensão.
- Impacto: baixo no alvo Windows/Electron; em outro host thumbnails falham ruidosamente; licença ambígua para distribuição standalone.
- Correção recomendada: guardar invocação de thumbnail com `process.platform === 'win32'` retornando `null`; documentar requisito Windows/Office; adicionar `LICENSE` MIT se standalone.
- Complexidade: simples. Arquivos: `email-client.ts`, `scripts/*.ps1` (docs), novo `LICENSE`.

---

## 4. UI e frontend (UI)

### UI-01: Fallback do sanitizador falha aberto com HTML não sanitizado
- Severidade: P1. Categoria: security.
- Evidência: `src/services/sanitize-html.ts:55-59` catch/fallback retorna `raw` só removendo `<script>`/`<iframe>` por regex; comentário `:2-4` diz que a mesma função sanitiza HTML injetado no composer `contentEditable`; usado em `EmailComposer.tsx:353-356` (`editorRef.current.innerHTML = initBody` na janela principal, fora do sandbox).
- Impacto: se DOMPurify falhar, rascunho/resposta com `onerror`, `javascript:` e handlers SVG chega ao renderer principal; no reader iframe mitigado por falta de `allow-scripts`, no composer não.
- Correção recomendada: fail-closed: retornar `''` ou texto escapado; teste forçando fallback.
- Complexidade: simples. Arquivos: `sanitize-html.ts`.

### UI-02: Composer envia/salva HTML colado sem sanitizar
- Severidade: P1. Categoria: security/correctness.
- Evidência: `handlePaste` só intercepta arquivos/imagens (`EmailComposer.tsx:591-643`); `text/html` rico cai no default do browser no `contentEditable` (`:1305`); corpo lido cru por `getCurrentBody()` (`:890-892`) e enviado/salvo verbatim (`:902-921,973-978`); sanitização só no dado inicial do servidor (`:353`); `isHtml` inferido só por `includes('<img')` (`:978`).
- Impacto: colar conteúdo formatado de página não confiável pode executar handlers no origin do renderer MomAI (com `window.MomAISDK`/sessão) e gerar envios malformados.
- Correção recomendada: sanitizar no paste (interceptar `text/html`, rodar `sanitizeEmailHtml`, inserir via Selection API) e em `getCurrentBody()` antes de enviar/salvar; testar contra pastes estilo Gmail, aceitando perda de classes.
- Complexidade: complexa. Arquivos: `EmailComposer.tsx`, `sanitize-html.ts`.

### UI-03: Editor do composer baseado em `execCommand` depreciado, Tab sequestrado, estado de nó DOM
- Severidade: P2. Categoria: maintainability/accessibility.
- Evidência: `document.execCommand` em `EmailComposer.tsx:432,585,680,722,756,798,1527,1538,1566,1576`; Tab/ArrowRight sequestrados para ghost acceptance (`:792-804`); imagem inline selecionada guardada como nó DOM vivo em estado React (`:315`, setado em `:772`, usado em `:783-787,815-823`); fica stale quando efeito sync reescreve `innerHTML` (`:376-382`).
- Impacto: API pode ser removida pelo Chromium; Tab quebra navegação por teclado; nó destacado pode apagar/outlinar errado após re-render.
- Correção recomendada: migrar incrementalmente `insertHTML/insertText/copy/cut/removeFormat` para Range/Selection; guardar seleção por node id + re-query; manter Tab só quando existe ghost e documentar.
- Complexidade: complexa. Arquivos: `EmailComposer.tsx`.

### UI-04: Trabalho de sugestão ghost por tecla é O(documento) mais parse de localStorage
- Severidade: P2. Categoria: performance.
- Evidência: todo `onInput` chama `setBody(editorRef.current.innerHTML)` e `updateBodySuggestion()` (`EmailComposer.tsx:1297-1301`); sugestor clona fragmento do caret, percorre recursivamente (`:250-300,175-197`) e recarrega/parseia histórico do localStorage por tecla (`:275`, store `:26-48`).
- Impacto: digitar rascunhos longos re-serializa/re-parseia por caractere; jank cresce com tamanho; frases seed pt estão aqui (`:199-211`, UI-21).
- Correção recomendada: cachear histórico em ref na abertura, debounce no cálculo, evitar `setBody` por tecla (ler DOM sob demanda como `getCurrentBody` já faz).
- Complexidade: simples. Arquivos: `EmailComposer.tsx`.

### UI-05: Ingestão de anexos busca URLs arrastadas arbitrárias sem guardas
- Severidade: P2. Categoria: security/performance.
- Evidência: `addUrlsAsAttachments` faz `fetch(cleanUrl)` sem timeout, allowlist de esquema além do regex de extração, ou limite de tamanho (`EmailComposer.tsx:513-549`); esquemas incluem `http/https/data/blob` (`:154-159`); nome vem do path da URL (`:487-494`); `addFilesAsAttachments` lê arquivos sem limite para data URLs (`:438-476`).
- Impacto: soltar link crafted pode buscar recursos internos/loopback/grandes no renderer, travar, vazar visitas (pixels) e crescer memória.
- Correção recomendada: só `http(s)` para fetch, `AbortController` com timeout, caps de content-type/bytes e de quantidade/tamanho de arquivo com erro ao usuário; aceitar perda de `blob:` de outros apps se necessário.
- Complexidade: simples. Arquivos: `EmailComposer.tsx`.

### UI-06: Entry de share bypassa SDK/i18n, perde arquivos, hardcode localhost
- Severidade: P1. Categoria: security/host coupling/i18n/functional.
- Evidência: `src/share.tsx` não importa i18n/SDK (`:1-8`) e hardcoda todo texto em pt-BR (`:28,46,50,89-92,104-105,114,119,126,131,138,143,155,175,187,192`); faz `fetch` manual para fallback `http://127.0.0.1:39741` (`:58-62,70-80`) lendo `(window as any).api.getSessionToken` (`:74`) em vez de `sdk.api.post` via `services/api.ts`; `payload.files` (path/dataUrl) exibidos mas nunca adicionados aos args de envio (`:149-158` vs `:64-68`); `onClose` declarado e desestruturado mas nunca renderizado/usado (`:17,24`); `setTimeout` de sucesso (`:85-87`) nunca limpo.
- Impacto: usuários não-pt veem português; sem globais do host, conteúdo (to/subject/body) é POSTado em HTTP claro para qualquer listener na porta, possivelmente com token vazio; arquivos compartilhados somem; card não fecha pela própria UI.
- Correção recomendada: reconstruir sobre `emailApi.sendEmail`/`executeCommand`, `useExtensionLocale` com novas keys `share.*` nos 6 locales, mapear `payload.files` para anexos conforme contrato backend, ligar `onClose`, limpar timer.
- Complexidade: complexa. Arquivos: `share.tsx`, `api.ts`, locales.

### UI-07: `page.tsx` é monólito de 1950 linhas, não entry fina
- Severidade: P1. Categoria: architecture.
- Evidência: `src/page.tsx:52-1945` um único `EmailsPage` possui contas, pastas, cache SWR, busca, categorias, prewarm/prefetch, eventos realtime, badge, todas ações de mensagem, compose/draft/send, construção MIME de reply/forward (`:1522-1554`), Escape e registro (`:1948`); estado em `:58-135,241-263,414-418`.
- Impacto: qualquer mudança arrisca toda a caixa; classes de stale-closure/race (UI-08/09) recorrem porque callbacks assíncronos não são localmente raciocináveis; intestável isoladamente.
- Correção recomendada: extrair hooks (`useAccounts`, `useFolders`, `useMessageList`, `useMessageActions`, `useRealtimeEvents`) atrás do padrão refs/seq existente, deixando página como composição + registro; proteger com testes existentes e novos de hooks.
- Complexidade: complexa. Arquivos: `page.tsx`, helpers de serviço.

### UI-08: Stale closures em loaders e handler de eventos
- Severidade: P1. Categoria: correctness.
- Evidência: `loadFolders = useCallback(..., [])` (`page.tsx:394`) lê `settings` vivo (`:313,318,336,365`) e chama `loadEmails` da primeira renderização (`:386`); handler de `useExtensionEvents` (`:869-973`) lê estado direto `isSearchMode` (`:932`), `settings.showCategoryTabs` (`:933,956`) e `t` (`:875`) sem latest-handler ref; `serverRunRef.current?.total` lido no render para `totalCount` (`:1887-1891`), não dispara update.
- Impacto: mudanças de unread-window/categorias aplicadas com valores antigos em badges e reload; eventos dependem de semântica de assinatura do host fora do controle da extensão.
- Correção recomendada: mirror de `settings` em ref, chamar `loadEmailsRef` dentro de `loadFolders`, envolver handler de eventos em ref atualizada a cada render, elevar `totalCount` a estado.
- Complexidade: complexa. Arquivos: `page.tsx`.

### UI-09: Corridas assíncronas ao abrir e-mail e concluir busca
- Severidade: P1. Categoria: correctness.
- Evidência: `handleSelectEmail` aguarda `readEmail` e incondicionalmente `setSelectedEmail(enriched)` (`page.tsx:1108-1123`) sem guarda de sequência, ao contrário de `loadEmails` (`:535,587`); `finally` da busca limpa `loadingMessages` mesmo quando resultado foi descartado por troca de conta/pasta (`:779-795`).
- Impacto: cliques rápidos A depois B podem exibir corpo de A sob seleção B (e marcar mensagem errada como lida no servidor via `:1109`); spinner some no meio do load da pasta nova.
- Correção recomendada: `openSequence` ref checado após cada await; limpar loading só se requisição concluinte ainda for atual; preservar caminho instant-open cache (`:1091-1100`).
- Complexidade: complexa. Arquivos: `page.tsx`.

### UI-10: Lógica de ações de mensagem duplicada em quatro vias; falhas de lote silenciosas
- Severidade: P2. Categoria: maintainability/correctness.
- Evidência: `handleToggleStarred/handleMarkRead/handleMarkUnread/handleDelete` repetem 5 blocos (patch em messages, patch em folder-cache, ajuste unread, patch em selected-email, `syncOriginCache`) em `page.tsx:1126-1257`; `handleMarkUnread` chama `setSelectedEmail` duas vezes (`:1205-1208`); loops em lote ignoram resultado por item (`:1288-1303,1332-1336,1424-1428`); como `executeCommand` engole erro em `{ok:false}` (`api.ts:16-20`), falha do servidor deixa UI otimista divergente sem sinal; semântica de badge-dot espalhada (`:399,1088,1174,1240,969`).
- Impacto: correções precisam ser aplicadas em 4 lugares e já divergem; falhas em lote invisíveis.
- Correção recomendada: `patchMessage(id, patch, opts)` único para estado+2 caches+selected; `runBatch(ids, op, onFailure)` que exponha falhas no aviso/erro existente.
- Complexidade: complexa. Arquivos: `page.tsx`.

### UI-11: Linkifier de texto puro usa regex global com estado e `.test()`
- Severidade: P2. Categoria: bug.
- Evidência: regex `/.../g` em módulo (`EmailReader.tsx:28`) usada com `.test(part)` no map do split (`:32-34`); regex global carrega `lastIndex` entre chamadas.
- Impacto: linkificação falha alternadamente para múltiplas URLs e entre renders.
- Correção recomendada: testar por índice ímpar do split ou regex não-global nova; adicionar teste com duas URLs primeiro.
- Complexidade: simples. Arquivos: `EmailReader.tsx`.

### UI-12: Estado de thread/expansão do reader com dependências erradas e efeitos colaterais
- Severidade: P2. Categoria: correctness.
- Evidência: efeito de reset de expansão depende só de `threadKey` derivada mas lê `email`/`threadMessages` (`EmailReader.tsx:108-115`); `toggleThreadItem` chama `onSelectThreadEmail` dentro do updater de `setState` (`:182-195`); `loadedById` (`:100,117-121`), `quickReplyText` (`:96`) e `viewHtml` (`:95`) persistem entre e-mails/contas sem reset.
- Impacto: selecionar outra mensagem da mesma thread pode renderizar colapsada; efeito colateral duplica em StrictMode; texto de resposta rápida e corpos cacheados vazam para conversa errada (ids são UIDs por pasta).
- Correção recomendada: resetar expansão também por id do e-mail selecionado; mover fetch trigger para fora do updater; resetar estado por e-mail quando `email.id` muda (ou `key={email.id}` no componente).
- Complexidade: simples. Arquivos: `EmailReader.tsx` (+ opção `key` em `page.tsx`).

### UI-13: EmailList com estado duplo de categoria, props de busca mortas, seleção grudenta
- Severidade: P2. Categoria: state management.
- Evidência: `searchQuery`/`onSearchChange` em props e desestruturados (`EmailList.tsx:69-70,114-115`) mas nunca renderizados (busca está no header); categoria existe como prop da página e estado interno (`:151-152`), resetada por efeito (`:167-170`) embora página remonte lista por pasta via `key` (`page.tsx:1845`); `selectedIds` (`:149`) não limpo em mudança de categoria/busca/filtro unread (`:347`), então toolbar de lote (`:303-340`) pode agir em ids invisíveis.
- Impacto: duas fontes de verdade da aba ativa; API morta; ações em lote atingem mensagens não visíveis.
- Correção recomendada: deletar props mortas; tornar categoria totalmente controlada; limpar seleção em mudança de categoria/busca/filtro (manter seleção entre páginas só se produto quiser e mostrar no contador).
- Complexidade: simples. Arquivos: `EmailList.tsx`, `page.tsx`.

### UI-14: Tratamento de links em conteúdo de e-mail aceita qualquer esquema exceto `javascript:` literal
- Severidade: P2. Categoria: security.
- Evidência: interceptor de click checa atributo cru `startsWith('#')`/`startsWith('javascript:')` (case-sensitive, sem trim) e depois `window.open(anchor.href, ...)` (`EmailHtmlViewer.tsx:470-479`); context-menu forward repete (`:510-515`); `<base target="_blank">` emitido (`:336`).
- Impacto: `JaVaScRiPt:`, whitespace/control prefixed, `data:`, `file:` e protocolos custom chegam a `window.open`; caminho click resolvido parcialmente salva.
- Correção recomendada: allowlist de protocolo resolvido (`http:`, `https:`, `mailto:`, `tel:`) antes de abrir/encaminhar; remover checagem de atributo cru.
- Complexidade: simples. Arquivos: `EmailHtmlViewer.tsx`.

### UI-15: HtmlViewer vaza listeners de documento e escaneia computed style de todo elemento
- Severidade: P2. Categoria: performance/leak.
- Evidência: `tagImageBackgrounds` roda `querySelectorAll('*')` + `getComputedStyle` por elemento (`EmailHtmlViewer.tsx:73-92`), chamado a cada load do iframe no canvas escuro (`:547-549`); cleanup remove só `load` do iframe e `resize` da janela (`:582-588`); listeners `click/contextmenu/mousedown` no documento do frame (`:539-541`) nunca removidos.
- Impacto: newsletters grandes em dark mode causam layout-thrashing síncrono; listeners acumulam se documento for reutilizado.
- Correção recomendada: prefiltrar com seletores baratos (`[style*="background"],[background],td,picture,...`) e computar estilo só para candidatos mantendo regra do elemento mais externo; guardar/remover doc listeners no cleanup.
- Complexidade: complexa. Arquivos: `EmailHtmlViewer.tsx`.

### UI-16: Violações de regra de overlay full-area (fallback de portal e lightbox)
- Severidade: P2. Categoria: host-rule compliance.
- Evidência: fallback de `ConfirmDialog` portaliza para `document.body` com `fixed inset-0` (`ConfirmDialog.tsx:100-104`) em vez de `absolute inset-0`; caminho normal usa `sdk.ui?.overlayRoot?.()` (`:29-35,107`); lightbox de imagem do composer é `fixed inset-0 z-60` sem portal (`EmailComposer.tsx:1477-1479`); menu delete do Connect é `fixed` com coordenadas cruas sem clamping (`ConnectAccountView.tsx:1032-1036`).
- Impacto: fallback/lightbox cobrem chrome do host (sidebar/title bar); menu pode estourar viewport.
- Correção recomendada: fallback portaliza `absolute inset-0` direto no body; lightbox via mesmo helper de overlay-root extraído de `ConfirmDialog`; clampar menu.
- Complexidade: simples. Arquivos: `ConfirmDialog.tsx`, `EmailComposer.tsx`, `ConnectAccountView.tsx`.

### UI-17: Cores chrome Gmail hardcoded bypassam tokens do tema
- Severidade: P2. Categoria: theme.
- Evidência: Sidebar usa inline `#C2E7FF/#001d35/#D3E3FD/#0b57d0` (`Sidebar.tsx:75,78-79,118,128,132,143`); header do composer usa `#F2F6FC/#041e49` (`EmailComposer.tsx:1092,1095,1104,1114`); vizinhos usam tokens (`bg-sidebar`, `text-text`).
- Impacto: chrome azul claro fica claro em temas escuros e ignora accent/tema do host, violando regra de tokens semânticos.
- Correção recomendada: mapear para tokens existentes (`bg-info`/`text-white` ou tokens sidebar-accent, `bg-sidebar text-text`); se token Gmail-blue for necessário, adicionar no host em todos os temas (fora da extensão).
- Complexidade: simples. Arquivos: `Sidebar.tsx`, `EmailComposer.tsx`.

### UI-18: Paletas de marca duplicadas, classes de mock preview, toggles error-red
- Severidade: P3. Categoria: theme/maintainability.
- Evidência: `GMAIL_PALETTE` idêntica de 26 entradas em `EmailAvatar.tsx:13-40` e `EmailsHeader.tsx:28-55`; previews mock de anexo usam `bg-white`, `text-slate-*`, `bg-[#F8F9FA]` e hexes de marca (`AttachmentBadge.tsx:262,265,277-282,326,333,347,353-357,367,374`); toggles ON usam `bg-error` vermelho (`EmailSettings.tsx:30`).
- Impacto: três cópias de verdade de cor; vermelho parece destrutivo para estado ON benigno; SVGs de marca em ProviderIcons/DocumentIcons são legítimos e excluídos.
- Correção recomendada: extrair paleta compartilhada; documentar previews paper-white como intencionais ou mover a CSS vars; trocar toggle ON para `bg-info`.
- Complexidade: simples. Arquivos: `EmailAvatar.tsx`, `EmailsHeader.tsx`, `AttachmentBadge.tsx`, `EmailSettings.tsx`.

### UI-19: FAQ de app password do Gmail hardcoded em pt/en apenas, JSX duplicado
- Severidade: P1. Categoria: i18n.
- Evidência: `locale.startsWith('pt') ? <~115 linhas pt> : <~115 linhas en>` para Gmail (`ConnectAccountView.tsx:744-973`); Outlook/Yahoo/Other FAQs usam `t()` (`:975-1027`); es/de/fr/it recebem inglês.
- Impacto: etapa mais sujeita a erro no onboarding fica em inglês para 4 de 6 locales; markup duplicado dobra bundle e custo de edição.
- Correção recomendada: data-driven arrays de heading/link/step vindos de keys de locale, um nó por passo; traduzir es/de/fr/it; preservar intercalação link/`<strong>` com pequeno renderer inline.
- Complexidade: complexa. Arquivos: `ConnectAccountView.tsx`, 6 locales.

### UI-20: Strings pt-BR estáticas de provider vazam na UI localizada
- Severidade: P2. Categoria: i18n.
- Evidência: `PROVIDERS` guarda `name/description/appPasswordDocLabel` em pt-BR (`providers.ts:28-117`, custom em `:101`); usos diretos bypassam `getLocalizedProvider`: marca no header (`EmailsHeader.tsx:92,211`), nome em settings (`page.tsx:1805-1806`), label do link de app-password (`ConnectAccountView.tsx:412,574`); descrição em `:467` é localizada, provando inconsistência.
- Impacto: usuários não-pt veem português, especialmente nome do provider custom no header.
- Correção recomendada: renderizar via `getLocalizedProvider(id, locale)` nesses três pontos; manter pt estático só onde contrato do worker exige.
- Complexidade: simples. Arquivos: 3 call sites.

### UI-21: Strings hardcoded diversas bypassam locales
- Severidade: P2. Categoria: i18n.
- Evidência: frases ghost do composer semeadas para todos locales incluindo frase debug `Não está com auto complete` (`EmailComposer.tsx:199-211,241-248`); botões literais `Cc`/`Cco` apesar de keys `composer.cc/bcc` (`:1169,1178`); badge de lista `novo/novos/new` ternário (`EmailList.tsx:439`); widget `Unknown`, `(no subject)`, `Load failed.` (`src/widgets/services/emailWidgets.ts:14,19,40`, `src/widgets/hooks/useUnreadEmailsWidget.ts:41`); `title="Email content"` do iframe (`EmailHtmlViewer.tsx:606`); heading `MomAI Emails` do Connect apesar de `connect.title` (`ConnectAccountView.tsx:342`); filename fallback `imagem_anexa.png` (`EmailComposer.tsx:487`).
- Impacto: localização parcial; widget/iframe ignoram keys existentes (`notifications.unknownSender/noSubject`).
- Correção recomendada: adicionar/reusar keys nos 6 locales, semear frases só para pt-BR ou localizar conjunto, remover frase debug.
- Complexidade: simples. Arquivos: 5 arquivos + locales.

### UI-22: Keys de locale mortas/duplicadas; sem guarda de paridade
- Severidade: P3. Categoria: i18n hygiene.
- Evidência: keys sem uso literal/dinâmico incluem `sidebar.loadingFolders`, `tabs.*` (4), `list.loadingMore/copySubject/copyFrom/open/moveTitle/restoreSelected/retry`, `page.share`, `contextMenu.share`, `reader.threadMessages`, `reader.quickReply.sending`, `composer.maximize`, `composer.menu.deleteRecipient`, `composer.errors.unexpected`, `connect.title`, `notifications.unknownSender/noSubject` (`src/locales/en-US.json:21,35-38,48,51,57,75-79,98,112,152,222-223` e equivalentes); duplicadas `list.share/page.share/contextMenu.share` (`:77-79`) e `deleteRecipient` = `autofill.delete` (`:147-148`); keys dinâmicas de pasta/categoria/provider são usadas (`i18n.ts:214-215`, `providers.ts:129-131`).
- Impacto: cerca de 22 keys x 6 locales de superfície morta; sem teste de paridade das 273 atuais.
- Correção recomendada: remover keys mortas (ou ligá-las: `connect.title`, notifications keys em UI-21), manter uma key de share/delete cada, adicionar teste de paridade+placeholder; checar host antes de remover keys.
- Complexidade: simples. Arquivos: locales + teste.

### UI-23: Serviço de i18n duplica tabelas pt-BR e assina por instância de componente
- Severidade: P2. Categoria: i18n architecture/performance.
- Evidência: `FOLDER_TRANSLATIONS`/`CATEGORY_TRANSLATIONS` pt hardcoded duplicam `pt-BR.json` (`i18n.ts:164-219`); `formatFolderName`/`getCategoryInfo` default pt (`:212,225`); `translate` retorna key em miss (`:80`); `useExtensionLocale` adiciona listeners SDK + custom-event + storage por chamada (`:89-129`), invocado por 11 componentes incluindo cada `AttachmentBadge` (`AttachmentBadge.tsx:141`, hook em `EmailList.tsx:157`).
- Impacto: duas fontes de verdade para nomes pt; dezenas de listeners redundantes (30 linhas => 30+ assinaturas); keys faltantes falham silenciosamente em produção.
- Correção recomendada: store singleton/context consumido por componentes; deletar tabelas pt (callers já passam locale); warning dev em key faltante; manter assinatura pública do hook.
- Complexidade: complexa. Arquivos: `i18n.ts` + todos consumidores.

### UI-24: Linhas e itens de menu centrais são `div` clicáveis só com mouse
- Severidade: P1. Categoria: accessibility.
- Evidência: linha de e-mail é `div onClick` sem role/tabIndex/key handler (`EmailList.tsx:498-516`); linha de conta e área de trocar avatar são divs clicáveis (`EmailsHeader.tsx:286-293,340-347`); item autofill (`ConnectAccountView.tsx:527-538`), recipient do composer (`EmailComposer.tsx:1190-1201`) e thumbnail de anexo (`:1358-1371`) idem; card de anexo é `role="button" tabIndex={0}` sem handler de teclado (`AttachmentBadge.tsx:252-259`).
- Impacto: usuários de teclado não conseguem abrir e-mail nem trocar para conta não ativa; foco só alcança controles internos.
- Correção recomendada: linha ativável por Enter/Space em elemento focável sem aninhar interativos ilegalmente (div + botão stretched-link ou padrão grid row), converter menuitems/thumbnails em `<button>`; cuidar foco/estilo em linhas.
- Complexidade: complexa. Arquivos: `EmailList`, `EmailsHeader`, `ConnectAccountView`, `EmailComposer`, `AttachmentBadge`.

### UI-25: Ações só no hover e botões de ícone só com title
- Severidade: P2. Categoria: accessibility.
- Evidência: ações de linha renderizam só em `group-hover` (`EmailList.tsx:616`, data escondida no hover `:710-712`); overlay de anexo é `opacity-0` até hover (`AttachmentBadge.tsx:381`); remover conta e remover recipient aparecem no hover (`EmailsHeader.tsx:382`, `EmailComposer.tsx:1222`); botões só de ícone confiam só em `title` (ex.: `EmailsHeader.tsx:246-260`, `EmailComposer.tsx:1100-1118,1423-1442,1463-1470`) ou nada (star da linha `EmailList.tsx:526-539`, eye de senha `ConnectAccountView.tsx:592-598`); só 2 usos de `aria-label` (`EmailComposer.tsx:1397`, `EmailSettings.tsx:27`).
- Impacto: screen readers anunciam botões sem nome; teclado/touch nunca veem ações destrutivas/resposta.
- Correção recomendada: `aria-label={t(...)}` em todo botão icon-only (manter title como tooltip), revelar ações também em `focus-within`, affordances destrutivas sempre visíveis em touch.
- Complexidade: simples. Arquivos: todos components (varredura mecânica).

### UI-26: Sem gerenciamento coerente de foco/Escape entre superfícies em camadas
- Severidade: P2. Categoria: accessibility.
- Evidência: quatro handlers `window` keydown Escape independentes (page `page.tsx:1704-1719`, composer capture `EmailComposer.tsx:932-954`, settings `EmailSettings.tsx:71-80`, confirm `ConfirmDialog.tsx:51-60`) sem pilha compartilhada; `ConfirmDialog` foca cancel e restaura foco (`:41-49`) mas sem focus trap; painel do composer e lightbox sem `role="dialog"`/foco (`EmailComposer.tsx:1015-1030,1476-1493`); editor sem `aria-label` (`:1290-1328`); dropdown header sem `aria-expanded`/Escape (`EmailsHeader.tsx:255-281`); move-menu do reader sem outside-close/Escape (`EmailReader.tsx:509-537`); Settings rows embrulham botões switch dentro de `<label>` (`EmailSettings.tsx:48-56` com `:22-39`).
- Impacto: foco escapa de modais para background; Escape imprevisível em camadas empilhadas; label com botão arrisca duplo toggle.
- Correção recomendada: helper `useOverlayLayer`/focusTrap registrando Escape por prioridade; roles/labels de dialog; trocar `Row` de settings para `div`; sondar foco do ContextMenu do host.
- Complexidade: complexa. Arquivos: 6 componentes + helper novo.

### UI-27: Peso de bundle e re-renders de árvore inteira (sem memoização)
- Severidade: P2. Categoria: performance.
- Evidência: medido `dist/page.js` 1.574.147 bytes e `dist/widget-unread.js` 103.180 bytes; `pdfjs-dist` importado estaticamente no bundle da página via `AttachmentBadge` (`AttachmentBadge.tsx:14`) -> `pdf-preview.ts:4` e presente em `dist/page.js` (71 ocorrências `pdfjs`), embora thumbnail PDF seja fallback (`AttachmentBadge.tsx:177-192`); 6 dicionários importados estaticamente (`i18n.ts:8-13`), widget contém todos locales (pt/de verificados em `dist/widget-unread.js`); sem `React.memo` em `src`; page passa handlers inline novos (`page.tsx:1857-1877`); composer fechado ainda roda hooks e listener de click em document (`EmailComposer.tsx:385-400,1012`).
- Impacto: first paint lento para caminho raro de PDF; widget carrega ~6x dados de locale; cada tecla na busca re-renderiza árvore inteira.
- Correção recomendada: dynamic `import()` de pdf-preview no primeiro thumbnail PDF; split de dicionários para carregar só locale ativo; memoizar subárvores e estabilizar callbacks com `useCallback`; sequenciar com UI-07.
- Complexidade: complexa. Arquivos: build/i18n/rows.

### UI-28: Crescimento sem limite em memória (caches, sets, corpos carregados)
- Severidade: P2. Categoria: performance/reliability.
- Evidência: `folderCacheRef`/`emailBodyCacheRef` Maps escritos por pasta/corpo e nunca evictados (`page.tsx:58-59,155-159,628-629`), contraste com `notifiedEmailsRef` limitado (`:893-896`); `loadedById` do reader cresce monotonicamente (`EmailReader.tsx:100,117-121`); Sets module-level `loadedDomains`/`failedDomains` do avatar sem limite (`EmailAvatar.tsx:101-102`); anexos do composer sem teto (`UI-05`).
- Impacto: longas sessões com muitas contas/pastas acumulam corpos (incluindo payloads de anexo) até jank/OOM; corpos stale podem reaparecer entre contas (UI-12).
- Correção recomendada: LRU com caps para body/folder caches e sets de avatar (ex.: algumas centenas de entradas), limpar cache do reader ao trocar conta; respeitar design SWR/prefetch.
- Complexidade: complexa. Arquivos: `page.tsx`, `EmailReader.tsx`, `EmailAvatar.tsx`.

### UI-29: Preview de anexos buscado mesmo em chips invisíveis; leak de timer
- Severidade: P2. Categoria: performance.
- Evidência: efeito de preview roda antes do branch de variant (`AttachmentBadge.tsx:144-193`, chip retorna em `:222-248`); chips de lista disparam chamadas `getAttachmentPreview` para PDF/Word/Excel/imagem embora nunca mostrem thumbnail (`EmailList.tsx:588-595`); sem dedup/cache entre badges/remounts; timer de reset de `savedSuccess` nunca limpo no unmount (`AttachmentBadge.tsx:214`).
- Impacto: paginar pasta com muitos anexos de documento gera request de preview por linha invisível; expand/collapse refetcha.
- Correção recomendada: pular efeito para `variant="chip"`, cache module-level de promises por mensagem+filename, limpar timer em cleanup.
- Complexidade: simples. Arquivos: `AttachmentBadge.tsx`.

### UI-30: Avatares de remetente consultam Google silenciosamente
- Severidade: P2. Categoria: privacy/performance.
- Evidência: todo domínio não-webmail (e marcas por nome como Nubank/Indeed) carrega `https://www.google.com/s2/favicons?domain=...` eagerly (`EmailAvatar.tsx:82-98,130,141-157`).
- Impacto: domínios de remetentes de todo e-mail listado/aberto vazam para o Google, com uma requisição por domínio único por sessão; falha offline.
- Correção recomendada: remover favicons externos (só iniciais, fallback existente em `:162-170`) ou gate por setting explícito com divulgação; decisão de produto/sign-off.
- Complexidade: simples. Arquivos: `EmailAvatar.tsx`.

### UI-31: Acoplamento ao host via globais, eventos custom e import SDK relativo ao repo
- Severidade: P2. Categoria: architecture/portability.
- Evidência: `ContextMenu.tsx:3` importa fonte do host `../../../../momai/packages/momai-sdk/src/ContextMenu` e também sonda `window.MomAISDK` (`:8-10`); build aliasa arquivos do host (`build.mjs:61-94`); share abre via `(window as any).MomAISDK.share.open` com fallback CustomEvent `momai:share-open` (`EmailList.tsx:799-808`) em vez de `useShare` tipado declarado em `momai-sdk.d.ts:59` (não usado); HtmlViewer dispara `momai:show-context-menu` com callback em `detail` (`EmailHtmlViewer.tsx:504-529`); i18n sonda `require('momai:sdk')`, `window.__MOMAI_LOCALE__`, `localStorage.momai_locale` (`i18n.ts:46-70`); composer resolve três variantes via casts `any` (`EmailComposer.tsx:21-49`).
- Impacto: extensão só compila/roda num layout de monorepo e geração de host; builds empacotados/movidos quebram de forma obscura; callbacks em detail são contratos invisíveis.
- Correção recomendada: depender só da superfície pública `momai:sdk` (adicionar exports `ContextMenu`/`share` no host se faltarem), remover sondas globais/imports relativos; requer mudança no SDK do host fora do repo.
- Complexidade: complexa. Arquivos: cross-repo.

### UI-32: Contratos de API `any` neutralizam tipos existentes
- Severidade: P2. Categoria: maintainability.
- Evidência: `executeCommand<T=any>` com `any[]`/`any` em todo `src/services/api.ts:7,25-76`; declaração SDK tem index signature `[key:string]: any` e globais Window como `any` (`src/types/momai-sdk.d.ts:33,79-83`); página faz casts sem checagem (`page.tsx:490,494-495,508`, `res!.messages as EmailMessage[]` em `:619`); payload de conta `any` dos dois lados (`ConnectAccountView.tsx:22,267`, `page.tsx:1021`); callbacks `Promise<any>` (`EmailReader.tsx:65-66`, `EmailList.tsx:82`, `AttachmentBadge.tsx:121-122`).
- Impacto: compilador não pega drift UI-worker/host; tipos bem formados de `src/services/types.ts` são ignorados em todo boundary.
- Correção recomendada: tipar cada método `emailApi` com DTOs existentes (contas, pastas, mensagens, payloads) e remover index signature do SDK em favor de membros explícitos; manter `any` só na costura de globais do host com guards.
- Complexidade: complexa. Arquivos: `api.ts`, `momai-sdk.d.ts`, callers.

### UI-33: Código morto, exports sem uso, estados inalcançáveis, chaves duplicadas no manifesto
- Severidade: P3. Categoria: maintainability.
- Evidência: `emailApi.testAccount/replyEmail/forwardEmail/removeAvatar` sem caller UI (`api.ts:29,75-76,109`); `getLocalizedProviders` sem uso (`providers.ts:138-146`); props de busca mortas em EmailList (UI-13); `onClose` do share sem uso (UI-06); estado `success` do Connect inalcançável porque página fecha a view em `res.ok` antes de pintar (`ConnectAccountView.tsx:315,483-491` vs `page.tsx:1736-1742`); provider `hotmail` inalcançável no grid de 4 botões (`ConnectAccountView.tsx:352-405`) apesar de branches `:416,508`; branch `URL.revokeObjectURL` sem `createObjectURL` em `src` e nunca roda ao fechar (`EmailComposer.tsx:881-885`); widget busca `date` nunca renderiza (`emailWidgets.ts:8,42` vs `unread.tsx:33-39`); `manifest.json` repete `icon_bg/icon/sidebar_icon/sidebar` (`:5` vs `:161,163,164,174`).
- Impacto: revisores e type system perseguem APIs fantasma; editores do manifesto editam cópia sombreada.
- Correção recomendada: deletar ou ligar cada item; deduplicar manifesto mantendo último valor; confirmar antes de deletar métodos `emailApi` se host/automação chama (alguns são `uiOnly`).
- Complexidade: simples. Arquivos: espalhados.

### UI-34: Widget de não lidos ignora props do contrato do host e falha silenciosamente
- Severidade: P2. Categoria: widgets.
- Evidência: props declaram `size/appearance/onUpdateConfig` (`src/widgets/types.ts:4-10`) mas componente consome só `config/isEditing` (`unread.tsx:11`); manifesto declara `supportsTransparency: true` (`manifest.json:202`) mas linhas sempre renderizam `bg-bg/50` (`unread.tsx:34`); labels/título de customização congelados no module load via `translate(getExtensionLocale(), ...)` (`unread.tsx:45-57`); `resolveUnreadLimit` aceita qualquer positivo, não só choices (`unreadCustomization.ts:5-10`); resposta backend `{ok:false}` renderiza como vazio porque só erros lançados são pegos (`emailWidgets.ts:32-36`, `unread.tsx:20-22`); dados carregam uma vez por mudança de config sem refetch (`useUnreadEmailsWidget.ts:29-50`); strings de setup no manifesto só pt (`manifest.json:197-207`).
- Impacto: aparências transparent/accent e variantes de tamanho não fazem nada; labels ficam stale após troca de locale; widget mostra "inbox vazio" com backend em erro; contagem envelhece.
- Correção recomendada: honrar ou remover explicitamente `appearance/size` (e corrigir flag do manifesto), calcular labels no registro esperado pelo host, clampar limit às choices, expor `ok:false` como erro, adicionar refetch por visibilidade/intervalo se host permitir.
- Complexidade: complexa. Arquivos: `src/widgets/*`, `manifest.json` widget block.

### UI-35: Testes UI são só substring de markup SSR; grandes superfícies sem teste
- Severidade: P2. Categoria: testing.
- Evidência: `vitest.config.ts:1-12` sem ambiente DOM e `package.json:31-34` sem testing-library/jsdom; todos `.tsx` usam `renderToStaticMarkup` com assertion de classe/substring (ex.: `tests/email-reader-spacing.test.tsx`, `tests/email-refresh-spin.test.tsx`, `tests/yahoo-header.test.tsx` checa hex); sem testes para `page.tsx` (orquestração/races), `ConnectAccountView`, `ConfirmDialog`, `Sidebar`, `EmailsHeader` interactions, `AttachmentBadge`, `share.tsx`, estados do widget, paridade de locales; teste do sanitizador só cobre caminho feliz (`tests/sanitize-html.test.ts:1-27`).
- Impacto: bugs de interação (UI-09, UI-11, UI-24, falhas de lote) não regressam; rename de classe quebra teste enquanto mudança de comportamento passa.
- Correção recomendada: introduzir jsdom + Testing Library (ou harness do host), priorizando linkifier, ConfirmDialog foco/Escape/portal, share send path, reader thread expansion, seleção da lista, paridade/placeholder de locale, fallback do sanitizador; cuidado com plugin host-globals (`build.mjs:39-58`).
- Complexidade: complexa. Arquivos: test infra + componentes.

### UI-36: Pequenas inconsistências de formulário em Connect e Composer
- Severidade: P3. Categoria: UX/correctness.
- Evidência: limpar campo de porta gera `0` via `Number(e.target.value)` (`ConnectAccountView.tsx:640,671`); senha é `trim()`ada e sem `autoComplete` (`:270,580-591`); auto-detect de provider ao mudar email só sincroniza parcialmente presets (faltam secure/TLS vs sync completo `:169-182`, comparar `:187-198`); campos de servidor e maioria dos inputs sem `htmlFor`/id (`:497-518,604-613,627-634,658-665`; composer spans `EmailComposer.tsx:1131,1147,1235,1249,1262`); checkbox de linha usa `onClick` toggle + `onChange` no-op (`EmailList.tsx:519-525`).
- Impacto: portas zeradas confusas, password managers inconsistentes com lembrar senha, labels ausentes para screen reader, semântica de checkbox frágil.
- Correção recomendada: manter porta como string até submit, adicionar `autoComplete` (`email`/`current-password`), reutilizar helper único de aplicar preset, associar labels, usar só `onChange` em checkbox de linha.
- Complexidade: simples. Arquivos: `ConnectAccountView.tsx`, `EmailComposer.tsx`, `EmailList.tsx`.

---

## 5. Proposta de threads (pacotes de trabalho)

### Onda A: tarefas simples, agente principal Muse Ember 1.1 max

| Thread | Achados | Escopo principal |
|---|---|---|
| `fix/td-manifest-hygiene` | MD-01, MD-12, MD-20 | Remover bloco duplicado inicial do manifesto, completar storage locations, alinhar accent/theme. |
| `fix/td-docs-locales` | MD-07, MD-08, MD-10, MD-14, MD-15, MD-16, MD-17 | SKILL.md, AUTOMATION.md, 6 READMEs, strings do worker para 6 locales. |
| `fix/td-test-reliability` | SV-01, SV-08, SV-15 (test), SV-16 (test) | Hoist de imports dos 4 testes, paridade de providers, guarda de chave duplicada e paridade de locales; teste de contrato básico conforme couber. |
| `fix/td-ui-security-theme` | UI-01, UI-14, UI-16, UI-17, UI-18 | Sanitizer fail-closed, allowlist de links, overlay/lightbox, tokens de tema e paleta compartilhada. |
| `fix/td-ui-list-reader` | UI-11, UI-13, UI-29 | Regex do linkifier, estado da lista, preview só quando visível, cleanup de timer. |
| `fix/td-backend-packaging` | BE-03, SV-02, SV-14/BE-23, SV-17 | Sanitizar accountId legado, resolução de scripts de runtime, remover packager local, build/watch/sourcemap, guard Windows, LICENSE. |

### Onda B: tarefas complexas, agente principal DeepSeek V4.1 Flash high

| Thread | Achados | Escopo principal |
|---|---|---|
| `fix/td-persistence-integrity` | BE-04, BE-05, BE-09, BE-10, BE-20 (parte) | Corrida de carga/gravação, remoção de arquivos legados, migração legada aes:, propagação de falhas de persistência. |
| `fix/td-page-hooks-races` | UI-07, UI-08, UI-09, UI-10, UI-28 | Extração segura de hooks da página, refs/latest handlers, sequência de abertura/busca, patch/batch helpers, caps de cache. |
| `fix/td-composer-security` | UI-02, UI-03, UI-04, UI-05 | Sanitização de paste e envio, migração gradual de execCommand, cache/debounce de sugestões, guardas de anexos por URL/arquivo. |
| `fix/td-share-widget` | UI-06, UI-34 | Reconstruir share sobre SDK/i18n/contrato de anexos; honrar contrato do widget e estados de erro. |

### Onda C: tarefas complexas adicionais, agente principal DeepSeek V4.1 Flash high

| Thread | Achados | Escopo principal |
|---|---|---|
| `fix/td-i18n-architecture` | UI-19, UI-20, UI-21, UI-22, UI-23 | FAQ do Gmail data-driven nos 6 locales, remover strings estáticas/hardcoded, limpar keys mortas, store singleton de locale. |
| `fix/td-accessibility-overlays` | UI-24, UI-25, UI-26, UI-36 | Teclado em linhas/itens, aria-labels, pilha de Escape/focus trap, correções de formulários. |
| `fix/td-tool-contract-security` | BE-01, BE-02, BE-06, BE-07, BE-13, BE-15, BE-16, BE-17, BE-27 (parte), MD-04, MD-05, MD-06, MD-09 | Anexos por caminho seguro, recursão/UI-only, resolução UID/Message-ID, bloqueio de executáveis, validação TLS/host, validação de tools, contrato/eventos. |
| `fix/td-imap-cache-performance` | BE-08, BE-11, BE-12, BE-14, BE-18, BE-19, BE-24, BE-25, BE-26 | Cache com UIDVALIDITY/colisão, locks com timeout/pool, cancelamento/timeouts, prime/poller, limites de rede/CPU, shutdown, efeitos colaterais de pastas. |
| `fix/td-type-safety` | SV-03, SV-04, SV-05, SV-06, SV-07, BE-22, UI-31, UI-32 | Tipagem de API/SDK, tsconfig de testes, boundary `momai:sdk`, dependências de tipo. |

Itens de decisão pendente (`MD-02`, `MD-03`, `MD-11`, `MD-13`, `MD-18`, `BE-02` host-side, `UI-30`/`BE-14` product gate, decomposição ampla `BE-21`) permanecem documentados para decisão ou rodada futura.
