# Call Tools - plugin híbrido para Valenced (0.2.22 — hardening da cadeia de gravação/bridge)

> **Estado desta entrega:** pacote de código-fonte para auditoria e testes. O `index.json` continua apontando para a versão publicada `0.2.17`; não existe artefato instalável `0.2.22` validado nesta entrega. Não altere o canal `latest` nem instale este source ZIP como se fosse um bundle compilado.

Plugin externo híbrido (JavaScript + Kotlin/Android) para o Valenced:

1. **Gravador de chamadas** — botão REC na barra de controles da call.
   Prefere o PCM remoto decodificado do WebRTC (sink `onData`, antes da
   mistura), com fallback em `AudioTrack.write`; observa o microfone local
   já aberto pelo Discord via `AudioRecord.read` (sem segundo gravador).
   Exporta ZIP com WAVs por faixa, `session.json`, player HTML e MP4
   H.264/AAC com participantes, presença e indicadores de fala para
   `Downloads/Valenced Calls`.
2. **Mover participantes** — botão **Mover** na barra da call (ou pressione
   e segure um canal de voz → **Mover participantes**) abre a janela clássica
   do plugin: marque as pessoas, escolha o destino e confirme. Um PATCH por
   pessoa, em sequência, com verificação da origem, respeito a rate limits e
   resultado individual (inclui cancelar o restante). A mesma janela tem a
   seção **Gravar esta call** (REC/STOP) como entrada garantida de gravação.
3. **Copiar warn** — nos três pontinhos do perfil e no menu de
   pressionar-e-segurar da mensagem. Copia exatamente
   `s!warn <ID_DO_AUTOR>` (nunca o ID da mensagem).
4. **Notificação de tickets** — ao criar um canal na categoria monitorada,
   mostra alerta clicável (duração configurável) que navega ao canal.
5. **Soundboard** — escolhe um som, ouve a prévia local no Android e pode
   transmiti-lo para todos na call pelo endpoint oficial do Discord; a reprodução
   automática ao entrar em call também usa essa transmissão oficial.

## Instalar pelo repositório do Valenced

1. No Valenced, abra **Configurações → Plugins → Repositórios** e adicione:

   `https://raw.githubusercontent.com/thz-afk/call-tools-plugin/main/index.json`

2. Atualize o repositório, procure **Call Tools** e instale/atualize.
3. Ative o plugin. Se o Valenced pedir recarregamento, confirme.

> A URL precisa ser a raw do `index.json` no GitHub, não a página HTML do
> repositório.

## Gravador

- Entre numa call: o **REC** fica ao lado dos controles de mic/vídeo.
- Com a confirmação ativada (padrão), o REC abre a tela de confirmação;
  senão começa direto. STOP finaliza WAV/MP4 antes de qualquer sucesso.
- A captura é **não-bloqueante** (cópia leve + fila limitada; disco e
  análise em worker). Chunks perdidos viram silêncio na timeline — o tempo
  nunca comprime — e são contados no diagnóstico.
- **Sem rota remota audível, não há MP4 "completo"**: a sessão sai como
  parcial (só local) ou erro, com o motivo em `session.json`. Bytes sem
  sinal audível não contam como gravação de call.
- O sink do WebRTC **não** é um user ID: as faixas ficam separadas por
  sink/trilha, e quem fala vem dos eventos reais de speaking do Discord
  (incluindo você), numa única base de relógio monotônica (`elapsedRealtimeNanos`).
- Avise e obtenha o consentimento de quem está na call antes de gravar.

A gravação mantém um diário PCM redundante em segmentos WAV curtos, com
checkpoints sincronizados, CRC32 e recuperação de sessões interrompidas. O estado
visual só muda para “gravando” depois do primeiro checkpoint confirmado. Os ZIPs
de exportação têm limite de tamanho aplicado durante a escrita. Consulte
`docs/CHANGELOG-0.2.20.md`, `docs/SECURITY-REVIEW-0.2.20.md` e
`docs/TEST-REPORT-0.2.20.md`. **A captura em uma call real ainda depende de
validação no dispositivo e da rota de áudio exposta pela versão do Discord.**

## Mover participantes

1. Na call, toque **Mover** na barra de controles — ou pressione e segure
   um canal de voz → **Mover participantes**.
2. Na janela, marque as pessoas conectadas (**Cancelar seleção** limpa,
   **Escolher destino** avança; dá para voltar à seleção).
3. Toque no canal de destino e confirme **Mover um por um**. Durante a
   movimentação dá para cancelar o restante. A mesma janela tem a seção
   **Gravar esta call** com REC/STOP.

Cada pessoa gera uma requisição separada, em sequência, com rechecagem da
call de origem, espera em `429` (uma nova tentativa) e parada em `403`.
Exige `MOVE_MEMBERS` e conexão no destino; nada contorna permissões.

## Soundboard: prévia local versus transmissão para a call

Na seleção do som existem duas ações diferentes:

- **Ouvir** usa o player local do Android; só você ouve a prévia.
- **Tocar para todos na call** chama `POST /channels/{channel.id}/send-soundboard-sound` no canal de voz em que você está conectado. Quando o Discord aceita a operação, o efeito é enviado aos participantes pelo evento oficial de Voice Channel Effect.

A transmissão depende de `SPEAK` e `USE_SOUNDBOARD`; sons externos também exigem `USE_EXTERNAL_SOUNDS`. O estado de voz não pode estar com mute, self-deaf ou suppress. Call Tools não altera nem contorna essas permissões. A reprodução automática ao entrar na call usa o mesmo endpoint e, portanto, fica sujeita às mesmas regras. **Atenção à política:** a regra atual do Discord proíbe automatizar contas pessoais fora dos fluxos OAuth2/Bot e pode resultar em encerramento da conta; auto-play usando a sessão do usuário pode ser enquadrado nessa proibição. A opção começa desligada; a alternativa de menor risco é tocar manualmente ou usar uma integração de bot autorizada. Consulte as recomendações de segurança antes de ativar.

## Segurança

Esta revisão trata dados de Discord e do armazenamento como entrada não confiável: IDs e nomes são validados por formato/limite; configurações aceitam apenas chaves conhecidas; tickets revalidam servidor/categoria/tipo/permissão no clique; e o player exportado usa JSON escapado para o contexto de `<script>`, CSP com nonce e `textContent` para texto externo. O gravador usa nomes gerados, caminhos confinados, rejeição de symlinks/aliases, arquivos criados exclusivamente, limites de tamanho e remoção de ZIP temporário parcial.

**Limite de segurança do host:** o bridge JS→nativo do Valenced ainda usa um payload global sem identidade autenticada do plugin chamador. O patch de host incluído rejeita colisões de nomes e remove métodos no ciclo de vida, mas não impede que outro plugin executado no mesmo runtime tente chamar um método nativo conhecido. Trate plugins de terceiros como código privilegiado até o Valenced fornecer isolamento real de runtime/capacidades. Veja `docs/SECURITY-REVIEW-0.2.20.md` e `Valenced-Bridge-Hardening.patch`.

## Copiar warn

Três pontinhos do perfil ou menu de pressionar-e-segurar da mensagem →
**Copiar warn** copia `s!warn <id do autor>` com toast de confirmação.

## Tickets

Em Configurações → Call Tools: ative, informe o ID do servidor, carregue
as categorias, escolha a categoria, ajuste a duração (4–15 s). Canais
criados depois da ativação nessa categoria geram alerta clicável com
dedupe; canais antigos e de outras categorias são ignorados. Atalho:
**pressione e segure uma categoria** na lista de canais →
**Usar categoria para tickets** → confirme; o servidor/categoria são
salvos na hora.

## Configurações e diagnóstico

Preferências no `jsonStorage` oficial (persistem entre aberturas):
captura remota, observação do microfone local, sons não-vocais, avatares,
atividade de fala, confirmação antes de gravar, reprodução automática do
Soundboard e monitoramento de tickets. "Separar participantes" aparece **não suportado** com o motivo.

O diagnóstico mostra versão JS/Kotlin, estado do capturador (hooks de
sink/addSink/write/read), bytes por rota, trilhas inventariadas, pico/RMS,
chunks descartados, hooks/componentes encontrados e erros — com copiar
diagnóstico. Números fictícios: nenhum.

## Desenvolvimento

Requisitos: Node >= 22, Bun, JDK 25, Android SDK `platforms;android-36` +
`build-tools;36.0.0`, Kotlin 2.4.10.

```powershell
bun install                  # NÃO use npm: ele remove os .d.ts do @valenced/types
npm run typecheck
npm run test:ts              # timeline/presença/tickets/movimentação (puros)
npm run lint
npm run build:js             # bundle via @valenced/plugin-cli
./scripts/test-native.ps1    # testes JVM de timeline/gaps
./scripts/build-native.ps1   # kotlinc + d8 -> plugin.jar (DEX)
bash scripts/test-recovery-journal.sh # JVM: segmentação, CRC, header rasgado e SIGKILL/recuperação
node scripts/package.mjs     # gera os artefatos locais de publicação (não rode sem validar o build)
```

O workflow `.github/workflows/build.yml` reproduz isso no GitHub Actions.
A API do Valenced em `plugins/call-tools/native-api/` é classpath
compile-only (não vai para o DEX). Relatórios: `docs/AUDIT-0.2.2.md`,
`docs/TEST-REPORT.md`, `docs/LIMITATIONS.md`.

## Estrutura

- `index.json` — índice do importador de repositórios.
- `plugins/call-tools/` — manifesto híbrido (`dist.script` +
  `dist.android` → `dev.valenced.calltools.VoiceRecorderPlugin`), fontes
  JS (`js/`) e Kotlin (`src/main/kotlin/`).
- `releases/` — ZIPs instaláveis. `scripts/`, `tests/` — build e testes.

## Licença

O código deste projeto está licenciado sob a [MIT License](LICENSE).
A API/integração vendorizada em `plugins/call-tools/native-api/` possui licença
separada em [`LICENSE.valenced`](plugins/call-tools/native-api/LICENSE.valenced)
(GPL-3.0). Bibliotecas `.jar` na pasta `lib/` continuam sujeitas às licenças
de seus respectivos autores.


## 0.2.21 — Discord Soundboard catalog integration

The Soundboard picker reads the populated Discord `SoundboardStore` first and visibly labels partial catalog states; details and limitations are in `docs/CHANGELOG-0.2.21.md` and `docs/SECURITY-RECOMMENDATIONS-0.2.21.md`.


## 0.2.22 — security-chain hardening (source only)

- Recorder controller instances become permanently closed after native plugin abort, preventing a start/stop lifecycle race from reopening capture after teardown.
- See `docs/SECURITY-CHAIN-0.2.22.md` for the end-to-end threat model, residual blockers, validation status, and release gates.
- The complementary Valenced host patch is distributed separately; Call Tools alone cannot authenticate the identity of a JavaScript caller in the shared host runtime.
