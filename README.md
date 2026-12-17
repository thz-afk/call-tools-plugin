# Call Tools - plugin híbrido para Valenced (0.2.5)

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

Detalhes de engenharia e limites: `docs/AUDIT-0.2.2.md` e
`docs/LIMITATIONS.md`. **A gravação em aparelho real ainda não foi
validada** — ver a matriz pendente em `docs/TEST-REPORT.md`.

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
atividade de fala, confirmação antes de gravar e o monitoramento de
tickets. "Separar participantes" aparece **não suportado** com o motivo.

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
node scripts/package.mjs     # ZIP 0.2.5 + index.json (sha256/size)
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
