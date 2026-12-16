# Guia de Automação: MomAI E-mails

A extensão MomAI E-mails permite criar automações ricas baseadas em recebimento e envio de e-mails via SMTP/IMAP.

Os eventos e ferramentas abaixo seguem o `manifest.json` atual (4 `eventTypes`, todos com `fields` declarados, e 21 ferramentas públicas) e os payloads emitidos pelo runtime para esses eventos.

Nas ferramentas que atuam sobre uma mensagem, o identificador é obrigatório no runtime e pode vir como `messageId` (UID numérico ou header Message-ID), `id` ou `uid`. Por isso o manifesto declara os três aliases e, em geral, não marca `messageId` como `required` — ele exige apenas os demais campos verdadeiramente obrigatórios (ex.: `body` em `reply_email`). Quando um campo está em `required` no manifesto, ele é indicado como obrigatório abaixo.

## Triggers

1. **`momai-emails.new_email`**
   - Disparado sempre que uma nova mensagem for recebida na caixa de entrada.
   - **Campos declarados no manifesto** (payload emitido pelo runtime):
     - `from` (string): Remetente (nome e/ou endereço)
     - `subject` (string): Assunto do e-mail
     - `snippet` (string): Prévia do conteúdo em texto
     - `accountId` (string): ID da conta receptora
     - `date` (string): Data/hora do e-mail
     - `messageId` (string): Identificador da mensagem
     - `to` (string): Destinatário(s) da mensagem recebida
     - `uid` (number): UID IMAP da mensagem
     - `category` (string): Categoria classificada (primary, promotions, social, updates)
     - `email` (object): Objeto/metadados completos da mensagem (inclui `accountId` e `category`)

2. **`momai-emails.email_matching_filter`**
   - Emitido pelo runtime para cada novo e-mail recebido; as condições da automação avaliam os campos abaixo (ex.: remetente específico, palavra no assunto ou na prévia).
   - **Campos declarados no manifesto**:
     - `from` (string): Remetente
     - `subject` (string): Assunto
     - `containsKeyword` (string): palavra encontrada — no runtime, este campo recebe a prévia (snippet) da mensagem, não o corpo completo
     - `messageId` (string): ID da mensagem

3. **`momai-emails.email_sent`**
   - Disparado quando um e-mail é enviado com sucesso pelas ferramentas `send_email`, `reply_email` ou `forward_email` (emissão comum às três).
   - **Campos declarados no manifesto** (payload emitido pelo runtime):
     - `accountId` (string): ID da conta remetente
     - `to` (string): Destinatário
     - `subject` (string): Assunto
     - `messageId` (string): ID da mensagem enviada

4. **`momai-emails.account_status_changed`**
   - Disparado quando o status de uma conta muda: após `add_account` bem-sucedido (`status: "connected"`) e após `remove_account` bem-sucedido (`status: "disconnected"`).
   - **Campos declarados no manifesto** (payload emitido pelo runtime):
     - `accountId` (string): ID da conta
     - `status` (string): `connected` ou `disconnected`

Os eventos internos de badge/notificação exibidos pela interface não estão em `eventTypes` e, portanto, não aparecem como triggers de automação.

## Actions

Parâmetros conforme o manifesto atual; obrigatórios são os campos listados em `required` no manifesto, além do identificador da mensagem (`messageId`/`id`/`uid`) nas ferramentas que atuam sobre mensagens.

1. **`momai-emails.send_email`**
   - Envia um e-mail via SMTP e emite `email_sent` em caso de sucesso.
   - Parâmetros obrigatórios: `to`, `subject`, `body`.
   - Parâmetros opcionais: `isHtml`, `accountId`, `cc`, `bcc`, `inReplyTo`, `references`, `attachments` (itens `{ filename, contentType, content | base64Data | path | localPath, cid | contentId }`). Prefira `content`/`base64Data`; `path`/`localPath` só é aceito dentro do cache de anexos da extensão.

2. **`momai-emails.save_draft`**
   - Salva um rascunho na pasta Rascunhos via IMAP APPEND, sem enviar.
   - Parâmetros (sem obrigatórios declarados no manifesto; o runtime rejeita rascunho vazio): `to`, `subject`, `body`, `isHtml`, `accountId`, `cc`, `bcc`, `inReplyTo`, `references`, `attachments` (mesmo formato de `send_email`), `draftFolder`, `replaceUid`, `replaceFolder`.

3. **`momai-emails.reply_email`**
   - Responde a um e-mail recebido, preservando referências e histórico, e emite `email_sent` em caso de sucesso.
   - Parâmetro obrigatório no manifesto: `body`. Identificador obrigatório: `messageId`/`id`/`uid`.
   - Parâmetros opcionais: `isHtml`, `replyAll`, `accountId`, `folder` (padrão: INBOX).

4. **`momai-emails.forward_email`**
   - Encaminha o e-mail recebido para outro destinatário e emite `email_sent` em caso de sucesso.
   - Parâmetro obrigatório no manifesto: `to`. Identificador obrigatório: `messageId`/`id`/`uid`.
   - Parâmetros opcionais: `comment`, `accountId`, `folder` (padrão: INBOX).

5. **`momai-emails.mark_as_read`**
   - Marca o e-mail como lido no servidor IMAP.
   - Parâmetros: identificador obrigatório (`messageId`/`id`/`uid`); `folder`, `accountId` (opcionais).

6. **`momai-emails.mark_as_unread`**
   - Marca o e-mail como não lido no servidor IMAP.
   - Parâmetros: identificador obrigatório (`messageId`/`id`/`uid`); `folder`, `accountId` (opcionais).

7. **`momai-emails.toggle_starred`**
   - Favorita ou desfavorita um e-mail.
   - Parâmetro obrigatório no manifesto: `starred` (booleano explícito). Identificador obrigatório: `messageId`/`id`/`uid`.
   - Parâmetros opcionais: `accountId`, `folder`.

8. **`momai-emails.delete_email`**
   - Move o e-mail para a lixeira no servidor IMAP.
   - Parâmetros: identificador obrigatório (`messageId`/`id`/`uid`); `folder`, `accountId` (opcionais).

9. **`momai-emails.move_email`**
   - Move o e-mail entre pastas no servidor IMAP.
   - Parâmetro obrigatório no manifesto: `toFolder`. Identificador obrigatório: `messageId`/`id`/`uid`.
   - Parâmetros opcionais: `fromFolder` (padrão: INBOX), `accountId`.

### Outras ferramentas públicas disponíveis como ações

Ferramentas de leitura, anexos e contas também podem ser chamadas como ações de automação com os parâmetros do manifesto:

- **`momai-emails.list_accounts`** — sem parâmetros.
- **`momai-emails.list_folders`** — `accountId` (opcional).
- **`momai-emails.list_emails`** — `accountId`, `folder`, `limit`, `unreadOnly`, `offset`, `includeCategories`, `category` (`primary`, `promotions`, `social`, `updates`, `forums`); todos opcionais.
- **`momai-emails.read_email`** — identificador obrigatório (`messageId`/`id`/`uid`); `accountId`, `folder`, `markRead` (opcionais).
- **`momai-emails.search_emails`** — `query` (obrigatório e não vazio), `accountId`, `folder`, `limit` (opcionais).
- **`momai-emails.open_attachment`** — identificador obrigatório (`messageId`/`id`/`uid`); `filename`, `accountId`, `folder` (opcionais). O anexo é identificado pelo `filename`; anexos executáveis/scripts são bloqueados por segurança.
- **`momai-emails.save_attachment`** — mesmos parâmetros de `open_attachment`.
- **`momai-emails.get_attachment_preview`** — identificador obrigatório (`messageId`/`id`/`uid`); `filename`, `accountId`, `folder` (opcionais).
- **`momai-emails.add_account`** — `email`, `password` (obrigatórios no manifesto); `provider` (opcional, detectado pelo domínio), `id` (atualiza a conta existente), `name`, `rememberPassword`, `allowPrivateHost` (opt-in explícito para servidor loopback/privado/link-local; padrão `false`; portas IMAP/SMTP inteiras entre 1 e 65535), `imap` (`{host, port, secure, user}`), `smtp` (`{host, port, secure, requireTLS, user}`) (opcionais). O fluxo normal de conexão é pela interface da extensão; evite automações que precisem transmitir a senha.
- **`momai-emails.remove_account`** — `accountId` (obrigatório; alias `id`). Emite `account_status_changed` com `status: "disconnected"` em caso de sucesso.
- **`momai-emails.set_active_account`** — `accountId` (obrigatório; alias `id`).
- **`momai-emails.test_account`** — `email`, `password` (obrigatórios); `provider` (opcional, preset detectado pelo domínio), `allowPrivateHost`, `imap`, `smtp` (opcionais; mesmo formato de `add_account`, com presets do provedor aplicados quando incompletos). Como em `add_account`, o fluxo normal é testar pela interface da extensão.

## Exemplos de Automação

1. **Notificação de E-mail Urgente**:
   - Trigger: `momai-emails.new_email`
   - Condição: `trigger.payload.subject` contém `"URGENTE"` ou `"IMPORTANTE"`
   - Ação: `system.notify`
     - `title`: `"E-mail Urgente de {{trigger.payload.from}}"`
     - `body`: `"{{trigger.payload.subject}}: {{trigger.payload.snippet}}"`

2. **Notificação ao receber e-mail da diretoria**:
   - Trigger: `momai-emails.email_matching_filter` (filtro de remetente `diretoria@empresa.com`)
   - Ação: `system.notify`
     - `title`: `"Novo e-mail da diretoria"`
     - `body`: `"{{trigger.payload.subject}}"`

3. **Confirmação de envio**:
   - Trigger: `momai-emails.email_sent`
   - Condição: `trigger.payload.subject` contém `"Proposta"`
   - Ação: `system.notify`
     - `title`: `"E-mail enviado para {{trigger.payload.to}}"`
     - `body`: `"{{trigger.payload.subject}}"`

## Modelo Se-em-lista (Hub de Automações)

- **Vários gatilhos (OU)**: `trigger_ids: ["momai-emails.new_email", "<outra_ext>.<evento>"]` — qualquer um dispara. `trigger_configs` leva params por gatilho.
- **Condições (E)** em `global_conditions`, cada uma com `kind`:
  - `"trigger_field"` (padrão): `trigger.payload.<campo>` (ex: `from`, `subject`, `containsKeyword`); campos de condição são os `fields` declarados de cada evento acima.
  - `"time_window"`: `time.time` (HH:MM, `between`/`equals`), `time.weekday` (`in`, 0=dom–6=sáb), `time.hour`, `time.date` — ex: notificar urgentes só em horário comercial;
  - `"extension_state"`: `extension.<id>.enabled` true/false.
- **Frequência (`policy`)**: `cooldownSeconds` (ex: 20), `maxPerDay`, `weekdays`, `startTime`/`endTime` (HH:MM, suporta 22:00–06:00), `expiresAt`. Omita para executar sempre.
