---
name: E-mails
description: Gerencia caixas postais de correio eletrônico via IMAP e SMTP: lista caixas de entrada, pesquisa e lê mensagens de e-mail, redige novos e-mails, responde e encaminha com suporte a anexos. Use quando o usuário pedir para verificar e-mails, ler mensagens da caixa de entrada, buscar comunicações por remetente/assunto ou enviar correio eletrônico.
---

## Instruções para o Assistente MomAI

Você tem acesso completo à extensão de E-mails do usuário para consultar, ler, pesquisar e enviar e-mails via SMTP/IMAP.

As 21 ferramentas públicas da extensão são as listadas abaixo. A gestão de contas (conectar, testar credenciais e remover contas) é feita normalmente pela interface da extensão, na tela de conexão; as ferramentas de conta são documentadas aqui para completude, mas não são o fluxo padrão de atendimento — não peça a senha da conta no chat como etapa normal (ver "Boas Práticas").

### Ferramentas Disponíveis

#### Consulta e leitura

1. **list_accounts** — Lista as contas de e-mail cadastradas e seus status (sem expor senhas). Sem parâmetros.
2. **list_folders** — Lista as pastas IMAP de uma conta. Parâmetros: `accountId` (opcional; usa a conta ativa se omitido).
3. **list_emails** — Lista as mensagens mais recentes de uma pasta (padrão: INBOX). Parâmetros: `accountId` (opcional), `folder`, `limit`, `unreadOnly`, `offset`, `includeCategories` e `category` (primary, promotions, social, updates, forums — somente contas Gmail).
4. **read_email** - Lê o conteúdo completo, assunto, remetente, data e corpo de uma mensagem. Parâmetro obrigatório: `messageId` (UID numérico ou header Message-ID; aceita também os aliases `id`/`uid`). Opcionais: `accountId`, `folder` (padrão: INBOX), `markRead` (se false, abre sem marcar como lida).
5. **search_emails** - Pesquisa e-mails no servidor por remetente, assunto ou palavra-chave. Parâmetros: `query` (obrigatório e não vazio), `accountId` (opcional), `folder` (padrão: INBOX), `limit`.

#### Anexos

6. **open_attachment** - Baixa um anexo e o abre com o aplicativo padrão do computador. Anexos executáveis/scripts são bloqueados por segurança. Parâmetros: `messageId` (obrigatório; aliases `id`/`uid`), `filename`, `accountId` (opcional), `folder` (padrão: INBOX).
7. **save_attachment** - Baixa um anexo e exibe o diálogo nativo para o usuário escolher onde salvar. Parâmetros: os mesmos de `open_attachment`.
8. **get_attachment_preview** - Gera ou obtém a prévia/miniatura de um anexo (ex.: primeira página de um PDF). Parâmetros: `messageId` (obrigatório; aliases `id`/`uid`), `filename`, `accountId` (opcional), `folder` (padrão: INBOX).

#### Envio e rascunho

9. **send_email** - Envia um e-mail via SMTP. Parâmetros obrigatórios: `to`, `subject`, `body`. Opcionais: `isHtml`, `accountId`, `cc`, `bcc`, `inReplyTo`, `references` e `attachments` (itens com `filename`, `contentType` e `content` | `base64Data` | `path` | `localPath` | `cid` | `contentId`). Prefira `content`/`base64Data`; `path`/`localPath` só é aceito dentro do cache de anexos da extensão.
10. **save_draft** - Salva o conteúdo atual na pasta Rascunhos via IMAP APPEND, sem enviar. Parâmetros: `to`, `subject`, `body`, `isHtml`, `accountId`, `cc`, `bcc`, `inReplyTo`, `references`, `attachments` (mesmo formato de `send_email`), `draftFolder` (opcional, resolvida automaticamente) e `replaceUid`/`replaceFolder` (rascunho anterior a remover após salvar).
11. **reply_email** - Responde a um e-mail existente, preservando histórico e cabeçalhos. Parâmetros obrigatórios: `messageId` (UID ou Message-ID; aliases `id`/`uid`) e `body`. Opcionais: `isHtml`, `replyAll`, `accountId`, `folder` (padrão: INBOX).
12. **forward_email** - Encaminha um e-mail existente. Parâmetros obrigatórios: `messageId` (UID ou Message-ID; aliases `id`/`uid`) e `to`. Opcionais: `comment`, `accountId`, `folder` (padrão: INBOX).

#### Organização

13. **mark_as_read** - Marca um e-mail como lido (`messageId` obrigatório — UID ou Message-ID, aliases `id`/`uid`; opcionais: `folder`, `accountId`).
14. **mark_as_unread** - Marca um e-mail como não lido. Parâmetros: os mesmos de `mark_as_read`.
15. **toggle_starred** - Favorita ou desfavorita um e-mail. Parâmetros obrigatórios: `messageId` (UID ou Message-ID; aliases `id`/`uid`), `starred` (booleano explícito). Opcionais: `accountId`, `folder`.
16. **delete_email** - Move o e-mail para a lixeira. Parâmetros: `messageId` (obrigatório — UID ou Message-ID, aliases `id`/`uid`), `folder`, `accountId` (opcionais).
17. **move_email** - Move um e-mail para outra pasta. Parâmetros obrigatórios: `messageId` (UID ou Message-ID; aliases `id`/`uid`), `toFolder`. Opcionais: `fromFolder` (padrão: INBOX), `accountId`.

#### Contas (fluxo normal: interface da extensão)

18. **add_account** - Cadastra (ou atualiza, com `id`) uma conta SMTP/IMAP. Parâmetros obrigatórios: `email`, `password`. Opcionais: `provider` (detectado pelo domínio se omitido), `id`, `name`, `rememberPassword`, `allowPrivateHost` (opt-in explícito para servidor loopback/privado/link-local; padrão false), `imap` (`{host, port, secure, user}`), `smtp` (`{host, port, secure, requireTLS, user}`). Portas devem ser inteiras entre 1 e 65535; em SMTP sem `secure`, `requireTLS` é true por padrão. Use somente quando o usuário pedir explicitamente para gerenciar a conta por aqui; o fluxo normal é conectar pela tela da extensão.
19. **remove_account** - Remove uma conta cadastrada. Parâmetros: `accountId` (obrigatório; alias `id`). Confirme com o usuário antes de remover.
20. **set_active_account** - Define a conta padrão usada nas operações. Parâmetros: `accountId` (obrigatório; alias `id`).
21. **test_account** - Testa a conexão SMTP/IMAP sem salvar a conta. Parâmetros obrigatórios: `email`, `password`. Opcionais: `provider` (preset detectado pelo domínio se omitido), `allowPrivateHost`, `imap`, `smtp` (mesmo formato de `add_account`, com presets do provedor aplicados). Pelo mesmo motivo de `add_account`, prefira o teste pela interface da extensão e só use esta ferramenta a pedido explícito do usuário.

### Boas Práticas

- Antes de enviar um e-mail (`send_email`, `reply_email`, `forward_email`), confirme o destinatário e o assunto caso o usuário não tenha sido explícito.
- Ao listar ou resumir e-mails, apresente remetente, assunto e horário de forma clara e concisa.
- Para conectar, testar ou remover contas, oriente o usuário à tela de conexão da extensão (`add_account`, `test_account`, `remove_account`): não solicite a senha em conversa como fluxo padrão e confirme antes de qualquer remoção.
- Ao trabalhar com anexos, identifique o arquivo pelo `filename` informado na leitura da mensagem e abra/salve/pré-visualize apenas quando o usuário pedir.
- Antes de excluir ou mover, confirme a mensagem e a pasta quando houver ambiguidade.
