# Repositório Valenced — Call Tools

Este repositório contém **somente o plugin externo Call Tools** e o índice que o importador de repositórios do Valenced lê. Não inclui o projeto inteiro do Valenced.

## Recursos

- Pressione e segure um canal de voz para abrir a seleção dos participantes conectados.
- Marque uma ou mais pessoas, escolha outro canal de voz e confirme **Mover um por um**.
- O plugin envia uma requisição por participante, verifica se a pessoa ainda está na call de origem e interrompe o lote se o Discord responder com falta de permissão.
- Nos menus de perfil e de mensagem, **Copiar warn** copia `s!warn ID` para a área de transferência.
- A configuração permite ocultar/mostrar avatares, guarda preferências persistentes e mostra o **Diagnóstico de integração** com botão de copiar o relatório.

## Instalar pelo repositório do Valenced

1. Crie um repositório público no GitHub.
2. Envie para a raiz do repositório os arquivos `index.json`, `plugin-src/` e `releases/`.
3. Abra `index.json` e substitua `SEU_USUARIO/SEU_REPOSITORIO` pelo usuário e nome reais do seu repositório. Não altere `sha256` nem `size` enquanto o ZIP do plugin não for modificado.
4. Faça commit e push.
5. No Valenced, abra **Configurações → Plugins → Repositórios**, adicione a URL raw do arquivo `index.json`:

   `https://raw.githubusercontent.com/SEU_USUARIO/SEU_REPOSITORIO/main/index.json`

6. Atualize o repositório, procure **Call Tools** e instale.

> A URL precisa apontar diretamente para o `index.json` raw do GitHub, não para a página HTML do repositório.

## Compatibilidade e limitações

Este é um **plugin externo JS** usando o formato `manifest.json` + `dist.script` do Valenced. O movimento depende dos stores/componentes que a versão do Discord expõe e das permissões `MOVE_MEMBERS` e `CONNECT` exigidas pelo Discord no canal de destino. O plugin não contorna permissões.

**A gravação de áudio da call não está incluída neste pacote.** A implementação de captura de `AudioTrack` criada anteriormente é um plugin nativo interno do Valenced. O código atual do projeto não fornece uma forma de importar essa captura como o plugin JS externo deste repositório sem compilar e distribuir um módulo Android nativo compatível. O plugin não exibe um botão REC que não funcionaria.

## Arquivo do plugin

- Artefato instalável: `releases/Call-Tools-Plugin-0.1.1.zip`
- Manifesto e código-fonte: `plugin-src/`
- Índice do repositório: `index.json`

O SHA-256 e o tamanho no `index.json` correspondem ao ZIP incluído em `releases/`.
