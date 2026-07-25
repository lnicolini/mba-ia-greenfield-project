# StreamTube Fase 03 — Scripts de Teste Manual

Este diretório contém scripts shell reutilizáveis que reproduzem a verificação
manual do fluxo de upload e processamento de vídeos da Fase 03 de ponta a
ponta.

## O que está sendo testado

O caminho feliz do módulo de vídeo:

1. Cadastro do usuário + confirmação de e-mail + login.
2. Criação do rascunho do vídeo (retorna uma URL pré-assinada PUT do MinIO).
3. Upload direto do MP4 de teste para o object storage.
4. Confirmação do upload, que enfileira um job de processamento no BullMQ.
5. Processamento pelo worker (FFmpeg/ffprobe + geração de thumbnail).
6. Endpoints públicos de leitura: metadados, redirecionamento de stream,
   redirecionamento de download e redirecionamento de thumbnail.

Há também um script de diagnóstico para inspecionar o estado da fila BullMQ e
executar um worker puro, o que é útil quando se suspeita que o worker NestJS
não está consumindo jobs.

## Pré-requisitos

- Ambiente do Docker Compose em execução:

  ```bash
  docker compose up -d
  ```

- A API NestJS respondendo em `http://localhost:3000`.

  Se o container `nestjs-api` não tiver iniciado o servidor de desenvolvimento
  automaticamente, execute dentro dele:

  ```bash
  docker compose exec nestjs-api npm run start:dev
  ```

- O worker de vídeo em execução. No `compose.yaml` o serviço `video-worker`
  já inicia com `npm install && npm run worker:dev`, então `docker compose up -d`
  costuma ser suficiente.

- `curl`, `python3` e um shell POSIX disponíveis na máquina host. Os scripts
  usam `python3` apenas para pequenas tarefas de parsing JSON, evitando a
  dependência extra do `jq`.

## Scripts

| Script | Propósito |
|--------|-----------|
| `01-generate-test-video.sh` | Cria um MP4 pequeno (`/tmp/test-video.mp4`) usando `ffmpeg` dentro do container `nestjs-api`. |
| `02-run-full-video-flow.sh` | Executa o caminho feliz manual completo descrito acima. |
| `03-diagnose-bullmq.sh` | Inspeciona as chaves da fila no Redis e pode drenar jobs pendentes com um worker BullMQ puro. |
| `04-cleanup.sh` | Remove o vídeo de teste gerado e, opcionalmente, para o ambiente do Compose. |
| `05-simple-flow.sh` | Passo a passo mínimo dos endpoints de auth + rascunho de vídeo, imprimindo os próximos curls para completar o fluxo. |

## Início rápido

```bash
./01-generate-test-video.sh
./02-run-full-video-flow.sh
```

Se o vídeo ficar no status `uploaded` e nunca atingir `ready`, execute o script
de diagnóstico para verificar se há jobs parados na fila:

```bash
./03-diagnose-bullmq.sh
```

## Passo a passo simples dos endpoints

Se você só quer ver o formato das requisições e respostas dos principais
endpoints sem rodar o fluxo completo de vídeo, use:

```bash
./05-simple-flow.sh
```

Ele cadastra um usuário, confirma o e-mail, faz login, chama `/auth/me` e cria
um rascunho de vídeo. No final imprime os comandos `curl` exatos para fazer
upload do arquivo, confirmar o upload e exercitar os endpoints públicos de
leitura.

```bash
./01-generate-test-video.sh
./05-simple-flow.sh
```

Se o vídeo ficar no status `uploaded` e nunca atingir `ready`, execute:

```bash
./03-diagnose-bullmq.sh
```

## Decisões de design presentes nos scripts

- **Vídeo de teste gerado dentro do container.** O `ffmpeg` faz parte da imagem
  de desenvolvimento, então não dependemos de um FFmpeg instalado no host.
- **Upload também é executado dentro do container.** A URL pré-assinada é
  retornada pela API; o script usa o `curl` do container para fazer PUT do
  arquivo diretamente no MinIO. Isso evita o erro clássico de "o arquivo existe
  dentro do container, mas não no host".
- **Token de confirmação extraído do Mailpit.** O token raw só está presente no
  corpo do e-mail; o banco armazena o hash. O script lê a mensagem em
  `http://localhost:8025/api/v1/messages` e faz o parse do link.
- **Polling explícito.** Após o `confirm-upload`, o script faz polling no
  endpoint de metadados até o status se tornar `ready` ou `failed`, imprimindo
  cada mudança de estado.
- **Worker de diagnóstico é um BullMQ puro.** Ele ignora completamente o
  `@nestjs/bull` e se conecta diretamente ao serviço `redis`, facilitando a
  confirmação de se o problema está na fila/worker ou no consumidor NestJS.

## Notas

- Os scripts criam um usuário novo a cada execução
  (`test-<timestamp>@streamtube.local`) para poderem ser rodados repetidamente
  sem conflitos de 409.
- São intencionalmente auto-contidos e não dependem de fixtures internos ou
  estado oculto.
