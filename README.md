# Call Tools — plugin híbrido para Valenced

Plugin externo híbrido (JavaScript + Kotlin/Android) para o Valenced, com
três áreas:

1. **Gravador de chamadas** — botão REC na barra de controles da call,
   captura do áudio remoto decodificado, exportação WAV e player HTML com
   avatares e eventos de fala sincronizados.
2. **Mover participantes** — segure um canal de voz, selecione quem vai,
   escolha o destino e mova um por um, com verificação da call de origem e
   resultado individual.
3. **Copiar warn** — item nos três pontinhos do perfil e no menu de
   pressionar-e-segurar da mensagem. Copia exatamente `s!warn <ID_DO_AUTOR>`.

## Instalar pelo repositório do Valenced

1. No Valenced, abra **Configurações → Plugins → Repositórios** e adicione:

   `https://raw.githubusercontent.com/thz-afk/Modera-oMobileDiscord/main/index.json`

2. Atualize o repositório, procure **Call Tools** e instale.
3. Ative o plugin. Se o Valenced pedir recarregamento, confirme.

> A URL precisa ser a raw do `index.json` no GitHub, não a página HTML do
> repositório.

## Gravador de chamadas

- Entre em uma call. O botão **REC** aparece na barra de controles, ao lado
  dos controles existentes de microfone/vídeo.
- Pressione REC (ou STOP durante a gravação). Com a confirmação ativada nas
  configurações, o REC abre primeiro a tela de confirmação.
- A captura acontece no ponto de reprodução do áudio já decodificado
  (`AudioTrack.write` dentro do processo do Discord), em uma thread separada
  com fila limitada: a reprodução original nunca espera o disco.
- Ao parar, o plugin salva `call.wav` no armazenamento do plugin e mostra
  duração, formato, amostras e chunks descartados. Se a captura sair
  silenciosa ou vazia, o estado vira **erro** — nada é apresentado como
  sucesso falso.
- **Exportar player** grava `call-tools-player.html` e `events.json` na
  mesma pasta do WAV. Abra o HTML no navegador com o `call.wav` ao lado:
  avatares, nomes e o contorno verde de quem fala sincronizam com o áudio
  pelos eventos de fala registrados (timestamps relativos ao início).
- **Compartilhar WAV** abre a folha de compartilhamento do Android quando o
  host expõe um `FileProvider`; se não expuser, o erro aparece na tela e o
  caminho do arquivo fica visível para cópia manual.

Limitações honestas (detalhe em `docs/LIMITATIONS.md`):

- A captura é **mixada**: o Android entrega a voz já misturada na saída, sem
  faixas por participante. Não há faixas separadas nem exclusão de
  participante do áudio com esse ponto de captura.
- Voz e sons do app compartilham a saída. Com "incluir sons que não são
  vozes" desligado, apenas trilhas de voz/fala são capturadas; ligado, tudo
  que sai pela mesma rota vai para o WAV.
- Microfone local é opcional, desligado por padrão, e exige a permissão do
  Android. Sem permissão, o gravador entra no estado **Solicitando
  permissão** em vez de gravar mudo.
- Aviso: grave apenas com o consentimento de quem participa da conversa.

## Mover participantes

1. Pressione e segure um canal de voz e toque **Mover participantes**.
2. Marque uma ou mais pessoas (você fica fora da lista), **Cancelar
   seleção** limpa tudo, **Escolher destino** lista os canais de voz do
   servidor, e há **Voltar à seleção** a qualquer momento.
3. Toque no destino e confirme **Mover um por um**.

Cada pessoa gera uma requisição separada, em sequência: antes de cada uma,
o plugin confere se a pessoa ainda está na call de origem; um `429` aguarda
o rate limit e tenta de novo uma vez; um `403` interrompe o lote. O
resultado mostra sucesso/falha por pessoa. É exigida a permissão
`MOVE_MEMBERS` (a tela avisa quando ela falta) e conexão no destino. O
plugin não contorna permissões do Discord.

## Copiar warn

- Nos **três pontinhos do perfil** e no **menu de pressionar-e-segurar de
  uma mensagem**, a opção **Copiar warn** copia `s!warn <id>` do autor da
  mensagem (nunca o id da mensagem) e mostra um toast de confirmação.

## Configurações

Valenced → Call Tools. As preferências persistem no `jsonStorage` do
plugin (arquivo no armazenamento dele) e continuam ao fechar e reabrir o
Discord:

- Gravar áudio remoto; gravar microfone local (desligado por padrão);
  incluir sons que não são vozes; confirmar antes de gravar.
- Separar participantes: exibido como **não suportado** (captura mixada) —
  o toggle fica desabilitado com o motivo, sem fingir efeito.
- Exibir avatares; mostrar atividade de fala.
- Participantes excluídos: vale apenas com faixas separadas (não suportado
  na captura mixada).

## Diagnóstico

A seção **Diagnóstico** nas configurações mostra dados reais: versão,
estado JS, estado Kotlin (ping nativo), hook de captura, estado do
gravador, amostras/formato do capturador, hooks registrados, componentes
encontrados e erros recentes, com botões para verificar de novo e **copiar
o diagnóstico**.

## Desenvolvimento

Requisitos: Node >= 22, Bun, JDK 25, Android SDK com `platforms;android-36` e
`build-tools;36.0.0`, Kotlin 2.4.10.

```powershell
bun install                 # NÃO use npm: ele remove os .d.ts do @valenced/types
npm run typecheck
npm run test:ts             # testes puros de player e movimentação
npm run build:js            # bundle JS via @valenced/plugin-cli
./scripts/test-native.ps1   # testes JVM do gravador (WAV, fila, filtro)
./scripts/build-native.ps1  # compila o Kotlin, roda d8 -> plugin.jar
node scripts/package.mjs    # ZIP do release + index.json (sha256/size)
```

O workflow em `.github/workflows/build.yml` reproduz tudo isso no GitHub
Actions. O diretório `plugins/call-tools/native-api/` guarda a API do
Valenced apenas como classpath de compilação (compile-only); as classes
não vão para o `plugin.jar`. Relatórios: `docs/AUDIT.md`,
`docs/TEST-REPORT.md`, `docs/LIMITATIONS.md`.

## Estrutura do repositório

- `index.json` — índice do importador de repositórios do Valenced.
- `plugins/call-tools/` — manifesto híbrido (`dist.script` +
  `dist.android`), fontes JS (`js/`) e Kotlin (`src/main/kotlin/`).
- `releases/` — ZIPs instaláveis (`Call-Tools-Plugin-<versão>.zip` com
  `manifest.json`, `index.js` e `plugin.jar`).
- `scripts/` — build nativo/testes/pacote. `tests/` — testes TS e JVM.
