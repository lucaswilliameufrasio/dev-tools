# Ler QR e código de barras

**O que o usuário faz:** aponta a câmera para um código, ou escolhe/arrasta/cola uma imagem, e copia o conteúdo.

**Como chegar:** `/qr`, rádio `Read`; botão `Use camera` ou `input[type=file]`.

**Como dirigir:** `e2e/scan.spec.ts`. A câmera é um arquivo Y4M gerado no teste e aberto pelo Chromium com `--use-file-for-fake-video-capture`; Firefox e WebKit cobrem só a leitura de imagem e a permissão negada.

**Estado final que prova:** `#qr-decoded` com o texto exato, o formato no rótulo, nenhum `<video>` na página e a trilha da câmera em `ended`.

**Gotchas:**

- `vite preview` ignora `static/_headers`. O `Permissions-Policy: camera=(self)` só é exercitado com `wrangler pages dev` (`E2E_BASE_URL`); com `camera=()` o navegador nega a câmera sem perguntar.
- O `zxing-wasm` baixa o `.wasm` de um CDN por padrão. `scan.worker.ts` aponta para a cópia do site; não remova o `locateFile`.
- Códigos lineares só são aceitos pela câmera após duas leituras iguais seguidas, porque ITF e Codabar não têm dígito verificador obrigatório.
- Câmera física, foco e luz ruim não têm teste automatizado.
