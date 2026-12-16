# Guia de Automação: MomAI E-mails

A extensão MomAI E-mails permite criar automações ricas baseadas em recebimento e envio de e-mails via SMTP/IMAP.

Os eventos e ferramentas abaixo seguem o `manifest.json` atual (4 `eventTypes` e 21 ferramentas públicas). Onde o runtime emite campos ainda não declarados no manifesto, isso é indicado na descrição do evento — não trate esses campos como contrato declarado.

## Triggers

1. **`momai-emails.new_email`**
   - Disparado sempre que uma nova mensagem for recebida na caixa de entrada.
   - **Campos declarados no manifesto**:
     - `accountId`: ID da conta receptora
     - `from`: Remetente (nome e/ou endereço)
     - `subject`: Assunto do e-mail
     - `snippet`: Prévia do conteúdo em texto
     - `date`: Data/hora do e-mail
     - `messageId`: Identificador da mensagem
   - O payload emitido pelo runtime também inclui hoje, sem declaração no manifesto, o UID numérico da mensagem, o destinatário, a categoria classificada e o objeto completo do e-mail; eles podem mudar e não devem ser usados como campos de condição declarados.

2. **`momai-emails.email_matching_filter`**
   - Disparado quando um e-mail recebido atende a filtros definidos (ex.: remetente específico, palavra no assunto).
   - **Campos declarados no manifesto**:
     - `from`: Remetente
     - `subject`: Assunto
     - `containsKeyword`: palavra encontrada — no runtime, este campo recebe a prévia (snippet) da mensagem, não o corpo completo
     - `messageId`: ID da mensagem

3. **`momai-emails.email_sent`**
   - Disparado quando um e-mail é enviado com sucesso pela ferramenta `send_email` (reply/forward não emitem este evento hoje).
   - **Campos**: o manifesto declara apenas o rótulo do evento, sem `fields`. O runtime emite hoje `accountId`, `to`, `subject` e `messageId` no payload.

4. **`momai-emails.account_status_changed`**
   - Disparado quando o status de uma conta muda (hoje, após uma conta ser conectada com sucesso por `add_account`).
   - **Campos**: o manifesto declara apenas o rótulo do evento, sem `fields`. O runtime emite hoje `accountId` e `status` (`connected`) no payload.

## Actions

Parâmetros conforme o manifesto atual; obrigatórios marcados quando o manifesto os exige.

1. **`momai-emails.send_email`**
   - Envia um e-mail via SMTP.
   - Parâmetros obrigatórios: `to`, `subject`, `body`.
   - Parâmetros opcionais: `isHtml`, `accountId`, `cc`, `bcc`, `inReplyTo`, `references`, `attachments` (itens `{ filename, contentType, content | base64Data | path | cid }`).

2. **`momai-emails.save_draft`**
   - Salva um rascunho na pasta Rascunhos via IMAP APPEND, sem enviar.
   - Parâmetros (sem obrigatórios declarados no manifesto): `to`, `subject`, `body`, `isHtml`, `accountId`, `cc`, `bcc`, `inReplyTo`, `references`, `attachments` (mesmo formato de `send_email`), `draftFolder`, `replaceUid`, `replaceFolder`.

3. **`momai-emails.reply_email`**
   - Responde a um e-mail recebido, preservando referências e histórico.
   - Parâmetros obrigatórios: `messageId`, `body`.
   - Parâmetros opcionais: `isHtml`, `replyAll`, `accountId`, `folder`.

4. **`momai-emails.forward_email`**
   - Encaminha o e-mail recebido para outro destinatário.
   - Parâmetros obrigatórios: `messageId`, `to`.
   - Parâmetros opcionais: `comment`, `accountId`, `folder`.

5. **`momai-emails.mark_as_read`**
   - Marca o e-mail como lido no servidor IMAP.
   - Parâmetros: `messageId` (obrigatório; alias `uid`), `folder`, `accountId` (opcionais).

6. **`momai-emails.mark_as_unread`**
   - Marca o e-mail como não lido no servidor IMAP.
   - Parâmetros: `messageId` (obrigatório; alias `uid`), `folder`, `accountId` (opcionais).

7. **`momai-emails.toggle_starred`**
   - Favorita ou desfavorita um e-mail.
   - Parâmetros obrigatórios: `messageId` (alias `uid`), `starred` (booleano).
   - Parâmetros opcionais: `accountId`, `folder`.

8. **`momai-emails.delete_email`**
   - Move o e-mail para a lixeira no servidor IMAP.
   - Parâmetros: `messageId` (obrigatório; alias `uid`), `folder`, `accountId` (opcionais).

9. **`momai-emails.move_email`**
   - Move o e-mail entre pastas no servidor IMAP.
   - Parâmetros obrigatórios: `messageId` (alias `uid`), `toFolder`.
   - Parâmetros opcionais: `fromFolder`, `accountId`.

### Outras ferramentas públicas disponíveis como ações

Ferramentas de leitura, anexos e contas também podem ser chamadas como ações de automação com os parâmetros do manifesto:

- **`momai-emails.list_accounts`** — sem parâmetros.
- **`momai-emails.list_folders`** — `accountId` (opcional).
- **`momai-emails.list_emails`** — `accountId`, `folder`, `limit`, `unreadOnly`, `offset`, `includeCategories`, `category` (`primary`, `promotions`, `social`, `updates`, `forums`); todos opcionais.
- **`momai-emails.read_email`** — `messageId` (obrigatório; aliases `id`/`uid`), `accountId`, `folder`, `markRead` (opcionais).
- **`momai-emails.search_emails`** — `query` (obrigatório), `accountId`, `folder`, `limit` (opcionais).
- **`momai-emails.open_attachment`** — `messageId` (obrigatório; aliases `id`/`uid`), `filename`, `part`, `accountId`, `folder` (opcionais).
- **`momai-emails.save_attachment`** — mesmos parâmetros de `open_attachment`.
- **`momai-emails.get_attachment_preview`** — `messageId` (obrigatório; aliases `id`/`uid`), `filename`, `accountId`, `folder` (opcionais).
- **`momai-emails.add_account`** — `provider`, `email`, `password` (obrigatórios no manifesto), `id`, `name`, `rememberPassword`, `imap`, `smtp` (opcionais). O fluxo normal de conexão é pela interface da extensão; evite automações que precisem transmitir a senha.
- **`momai-emails.remove_account`** — `accountId` (obrigatório; alias `id`).
- **`momai-emails.set_active_account`** — `accountId` (obrigatório; alias `id`).
- **`momai-emails.test_account`** — `email`, `password` (obrigatórios), `imap`, `smtp` (opcionais). Como em `add_account`, o fluxo normal é testar pela interface da extensão.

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

## Modelo Se-em-lista (Hub de Automações)

- **Vários gatilhos (OU)**: `trigger_ids: ["momai-emails.new_email", "<outra_ext>.<evento>"]` — qualquer um dispara. `trigger_configs` leva params por gatilho.
- **Condições (E)** em `global_conditions`, cada uma com `kind`:
  - `"trigger_field"` (padrão): `trigger.payload.<campo>` (ex: `from`, `subject`, `containsKeyword`);
  - `"time_window"`: `time.time` (HH:MM, `between`/`equals`), `time.weekday` (`in`, 0=dom–6=sáb), `time.hour`, `time.date` — ex: notificar urgentes só em horário comercial;
  - `"extension_state"`: `extension.<id>.enabled` true/false.
- **Frequência (`policy`)**: `cooldownSeconds` (ex: 20), `maxPerDay`, `weekdays`, `startTime`/`endTime` (HH:MM, suporta 22:00–06:00), `expiresAt`. Omita para executar sempre.
