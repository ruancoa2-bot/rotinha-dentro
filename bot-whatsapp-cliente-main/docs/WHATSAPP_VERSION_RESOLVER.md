# Resolvedor da versão do WhatsApp Web

O Baileys `7.0.0-rc13` captura erros de rede e de parsing em `fetchLatestWaWebVersion()` e devolve `isLatest: false` com o erro dentro do resultado. Assim, um `false` pode representar HTTP, DNS, TLS, timeout ou ausência de `client_revision`; não significa, por si só, que houve timeout. A função aceita `AbortSignal` e encaminha suas opções ao `fetch`, permitindo cancelamento efetivo. O resolvedor deste projeto retém a causa e registra categoria e duração.

## Configuração

| Variável | Padrão | Uso |
| --- | ---: | --- |
| `WA_VERSION_FETCH_TIMEOUT_MS` | `20000` | Timeout cancelável por tentativa |
| `WA_VERSION_FETCH_MAX_ATTEMPTS` | `3` | Tentativas da fonte oficial, com backoff e jitter |
| `WA_VERSION_CACHE_TTL_MS` | `3600000` | Idade máxima para reutilização direta do último resultado oficial |
| `WA_VERSION_MAX_FALLBACK_AGE_MS` | `86400000` | Idade máxima para fallback em falha da fonte |
| `WA_VERSION_OPERATION_TIMEOUT_MS` | `65000` | Limite total de uma resolução |
| `WA_VERSION_CACHE_PATH` | `$DATA_DIR/wa_web_version_cache.json` | Caminho opcional do cache compartilhado |
| `WA_WEB_VERSION` | vazio | Revisão manual previamente verificada, no formato `major.minor.revision` |

O cache distingue revisão consultada da revisão aceita pelo WhatsApp em `connection: open`. Respostas `405` registram a revisão rejeitada e removem-na dos candidatos de fallback. A sessão do usuário não é modificada. O arquivo de cache e seu lock são compartilhados pelos processos de clientes no mesmo `DATA_DIR`; um lock de arquivo e single-flight local evitam downloads paralelos redundantes. Em ambientes separados, cada instância mantém seu próprio cache no respectivo disco persistente.

Não configure `WA_WEB_VERSION` com um número copiado de um log antigo ou de um exemplo. Use somente uma revisão verificada operacionalmente. Se ela receber `405`, o resolvedor a bloqueia até que a configuração manual seja removida ou substituída.

## Reconexão automática

`BOT_MAX_RECONNECT_ATTEMPTS=0` mantém a recuperação automática enquanto a sessão continuar válida. Quedas transitórias, erro de consulta da versão e HTTP 405 preservam o QR e as credenciais; o bot usa backoff com jitter e tenta novamente. Logout, sessão inválida ou credenciais revogadas continuam exigindo uma nova leitura do QR Code.

## Diagnóstico remoto sem autenticar WhatsApp

No Shell do Render ou dentro do container em execução, execute:

```sh
node dist/bot/waVersionDiagnostic.js --source
```

O comando força uma consulta à fonte oficial, não acessa sessão/QR/credenciais e mostra a revisão, duração, tentativas e origem. Se a fonte falhar, a saída identifica `timeout`, `dns`, `tls`, `http`, `parse`, `connectivity` ou `rejected`; quando permitido pela idade e pelo histórico de rejeição, pode selecionar o cache aceito/conhecido. Para exercitar configuração e cache como a aplicação os usa, execute sem `--source`.

Localmente, após o build: `npm run diagnose:wa-version`. Também é possível executar antes em desenvolvimento: `npm run build:main && npm run diagnose:wa-version`.

Logs do bot começam com `[WA-VERSION]`. Eles informam duração, causa, tentativas, revisão, origem, idade do cache e se houve aceitação anterior; não incluem credenciais.

## Render e implantação

Os valores padrão aparecem em `render.yaml`. Após sincronizar/deploy, confira o Shell e execute o diagnóstico acima. Não apague `wa_web_version_cache.json` nem os diretórios de sessão como procedimento de recuperação. Uma falha da fonte com cache elegível permite iniciar com a última revisão conhecida; uma revisão marcada `405` não é reutilizada.

Para rollback, volte a imagem/release anterior. As variáveis novas são aditivas; remova apenas overrides manuais de `WA_WEB_VERSION` se eles tiverem sido configurados para o hotfix. O cache de versão pode permanecer: é independente das credenciais e não requer migração ou rollback de sessão.
