# Empório Barbe — Barbearia · Marketplace · Cursos

Plataforma completa com fila em tempo real, agendamento via PIX com
**confirmação 100% automática**, assinaturas mensais, marketplace
multi-loja e escola de barbeiro.

---

## Como rodar

```bash
npm install
cp .env.example .env      # preencha com seu banco (Neon, Supabase, local…)
npm start                 # http://localhost:3000
```

O banco é inicializado sozinho na primeira execução: tabelas, planos,
serviços, admin e um marketplace de demonstração (lojas, produtos e
cursos de exemplo — edite ou remova pelo painel).

## Acessos de demonstração

| Onde | Email | Senha |
| --- | --- | --- |
| Painel admin (`/admin`) | `admin@barbearia.com` | `admin123` |
| Cliente de teste (`/cliente`) | `teste@demo.com` | `123456` |
| Loja parceira (`/loja-painel`) | `domcorte@demo.com` | `demo123` |
| Loja parceira (`/loja-painel`) | `navalha@demo.com` | `demo123` |

Troque todas as senhas depois de publicar.

## PIX com confirmação automática

Ninguém precisa confirmar pagamento no painel:

- **Cliente paga** o QR Code / copia e cola;
- o checkout **consulta o status a cada 3s**;
- o pagamento é **confirmado automaticamente** segundos depois;
- o corte vira "Confirmado" e a assinatura (se houver) é ativada na hora.

Dois modos de validação (Configurações → PIX da barbearia):

1. **Confirmação automática** (padrão, "sim") — o sistema confirma
   sozinho. Ideal enquanto não há integração com banco.
2. **Mercado Pago** — se a loja/admin configurar um token MP, a
   cobrança é criada pela API e **só é confirmada quando o banco
   aprova de verdade** (webhook/polling). Validação automática real.

Para exigir confirmação manual do barbeiro, mude a opção
"Confirmação automática do PIX" para **Desativada** no painel
(Configurações).

## Como funciona a assinatura (pacote mensal)

1. O cliente escolhe um pacote em **Assinar pacote** (home ou área do
   cliente) — ex.: Mensal, 4 cortes/mês, R$ 89,90;
2. é gerada a cobrança PIX da **primeira mensalidade**;
3. paga a cobrança → a assinatura fica **ativa** automaticamente;
4. todo agendamento pode usar o pacote ("Usar meu pacote") e consome
   1 corte do mês — sem cobrança nova;
5. a cada 30 dias o painel gera a cobrança seguinte
   (Assinaturas → "Gerar cobranças do mês" ou automático);
6. assinantes com prioridade entram na frente da fila;
7. o cliente pode cancelar quando quiser, sem multa.

## Estrutura

- `server.js` — API Express (barbearia, PIX, config) + inicialização
  do banco (roda também na Vercel)
- `src/mercado.js` — marketplace: lojas, produtos, pedidos,
  mensalidades das lojas
- `src/cursos.js` — cursos, módulos, aulas, inscrições
- `src/comum.js` — PIX compartilhado, auth de lojas, validação E2E
- `public/` — front: `index` (home), `cliente` (área do cliente),
  `mercado`, `cursos`, `aprender`, `loja`, `loja-painel`, `admin`

## Deploy (Vercel)

1. Suba o projeto e importe na Vercel;
2. configure a variável `DATABASE_URL` (Postgres com SSL — Neon,
   Supabase etc.);
3. (opcional) `MERCADO_PAGO_ACCESS_TOKEN` e `BASE_URL` para cartão
   online;
4. `vercel.json` já está pronto.

## Cores do sistema

Branco `#ffffff` · Preto `#131210` · Dourado `#c9992e`
(gradiente `#ecd27c → #d2a52c → #b98b1d`)
