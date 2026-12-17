const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const mercadopago = require('mercadopago');
require('dotenv').config();

const app = express();
const port = process.env.PORT || 3000;

// ========== CONFIGURAÇÕES ==========
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// ========== NEON POSTGRESQL ==========
const isLocal = (process.env.DATABASE_URL || '').includes('localhost') || (process.env.DATABASE_URL || '').includes('127.0.0.1');
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: isLocal ? false : { rejectUnauthorized: false }
});

// Fuso de referência para contagens de "hoje" / "mês" (horário de Brasília)
const TZ = 'America/Sao_Paulo';
const AGORA = `(NOW() AT TIME ZONE '${TZ}')`;

// ============================================================
// ========== GERADOR DE PIX (BR Code / EMV) DIRETO ===========
// Gera o "PIX copia e cola" localmente, sem Mercado Pago.
// O admin configura a chave PIX no painel (Configurações).
// ============================================================
function pixSanitizeTexto(str, maxLen) {
    return (str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9 ]/g, '')
        .trim()
        .substring(0, maxLen);
}

function pixSanitizeTxid(txid) {
    const limpo = (txid || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9]/g, '')
        .substring(0, 25);
    return limpo || '***';
}

function crc16(payload) {
    let crc = 0xFFFF;
    for (let i = 0; i < payload.length; i++) {
        crc ^= payload.charCodeAt(i) << 8;
        for (let j = 0; j < 8; j++) {
            crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
            crc &= 0xFFFF;
        }
    }
    return crc.toString(16).toUpperCase().padStart(4, '0');
}

function campo(id, valor) {
    return id + String(valor.length).padStart(2, '0') + valor;
}

function gerarPixPayload({ chave, nome, cidade, valor, txid }) {
    const mai = campo('00', 'br.gov.bcb.pix') + campo('01', chave);
    let payload = campo('00', '01')
        + campo('26', mai)
        + campo('52', '0000')
        + campo('53', '986')
        + (valor > 0 ? campo('54', Number(valor).toFixed(2)) : '')
        + campo('58', 'BR')
        + campo('59', pixSanitizeTexto(nome, 25).toUpperCase())
        + campo('60', pixSanitizeTexto(cidade, 15).toUpperCase())
        + campo('62', campo('05', pixSanitizeTxid(txid)));
    payload += '6304';
    return payload + crc16(payload);
}

async function gerarPixComQR(dados) {
    const copiaECola = gerarPixPayload(dados);
    const qrCode = await QRCode.toDataURL(copiaECola, { width: 320, margin: 1 });
    return { copiaECola, qrCode };
}

// ============================================================
// ========== PIX REAL VIA MERCADO PAGO =======================
// Se a barbearia configurou o token (Configurações → Mercado
// Pago), a cobrança PIX é criada NA CONTA do recebedor pela
// API oficial. O status é consultado no Mercado Pago até o
// BANCO confirmar de verdade ("approved") — nada de
// confirmação automática simulada.
// Sem token: gera o BR Code estático com a chave PIX (o
// pagamento cai na conta de quem recebe), e a confirmação
// é feita quando o recebedor validar no painel.
// ============================================================
const MP_API_URL = 'https://api.mercadopago.com/v1';

async function criarPixBarbearia({ valor, txid, descricao, payerEmail }) {
    const token = await getMpToken();
    const cfg = await getConfig();

    // 1) MODO REAL — Mercado Pago
    if (token) {
        try {
            const resp = await require('axios').post(`${MP_API_URL}/payments`, {
                transaction_amount: Number(Number(valor).toFixed(2)),
                description: String(descricao || 'Pagamento Emporio Barbe').substring(0, 200),
                payment_method_id: 'pix',
                external_reference: txid,
                date_of_expiration: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
                payer: { email: payerEmail || 'cliente@emporiobarbe.com' }
            }, {
                headers: {
                    Authorization: `Bearer ${token}`,
                    'X-Idempotency-Key': txid,
                    'Content-Type': 'application/json'
                },
                timeout: 15000
            });
            const td = resp.data && resp.data.point_of_interaction
                && resp.data.point_of_interaction.transaction_data;
            if (td && td.qr_code) {
                return {
                    modo: 'mp',
                    automatico: true,
                    copiaECola: td.qr_code,
                    qrCode: td.qr_code_base64 ? `data:image/png;base64,${td.qr_code_base64}` : null,
                    mpPaymentId: String(resp.data.id)
                };
            }
        } catch (e) {
            console.error('Aviso: Mercado Pago falhou (' +
                (e.response ? e.response.status + ' ' + JSON.stringify(e.response.data || {}).substring(0, 200) : e.message) +
                '). Usando chave PIX direta.');
        }
    }

    // 2) MODO CHAVE DIRETA (estático)
    const chave = String(cfg.pix_chave || '').trim();
    if (!chave) throw new Error('PIX não configurado pela barbearia');
    const gerado = await gerarPixComQR({
        chave,
        nome: cfg.pix_nome || 'BARBEARIA',
        cidade: cfg.pix_cidade || 'BRASILIA',
        valor,
        txid
    });
    return { modo: 'chave', automatico: false, ...gerado, mpPaymentId: null };
}

// Consulta o pagamento no Mercado Pago (confirmação REAL do banco)
async function consultarMpPaymentId(mpPaymentId) {
    const token = await getMpToken();
    if (!token) return { error: true };
    try {
        const resp = await require('axios').get(`${MP_API_URL}/payments/${mpPaymentId}`, {
            headers: { Authorization: `Bearer ${token}` },
            timeout: 10000
        });
        return resp.data || {};
    } catch (e) {
        return { error: true, message: e.message };
    }
}

// ========== HELPERS DE CONFIGURAÇÃO ==========
async function getConfig() {
    const r = await pool.query('SELECT chave, valor FROM configuracoes');
    const cfg = {};
    r.rows.forEach(row => { cfg[row.chave] = row.valor; });
    return cfg;
}

async function getMpToken() {
    const cfg = await getConfig().catch(() => ({}));
    return (cfg.mp_token && cfg.mp_token.trim()) || process.env.MERCADO_PAGO_ACCESS_TOKEN || null;
}

// Tempo médio real de atendimento (últimos 30 dias) com fallbacks
async function getTempoMedio() {
    try {
        const r = await pool.query(`
            SELECT AVG(EXTRACT(EPOCH FROM (finalizado_em - data_hora))/60) as m
            FROM agendamentos
            WHERE status = 'done' AND finalizado_em IS NOT NULL
              AND EXTRACT(EPOCH FROM (finalizado_em - data_hora))/60 BETWEEN 3 AND 240
              AND finalizado_em > NOW() - INTERVAL '30 days'
        `);
        if (r.rows[0] && r.rows[0].m) return Math.max(5, Math.round(parseFloat(r.rows[0].m)));
    } catch (e) { /* ignora */ }
    try {
        const r2 = await pool.query('SELECT AVG(duracao) as d FROM servicos_avulsos WHERE ativo = true');
        if (r2.rows[0] && r2.rows[0].d) return Math.max(5, Math.round(parseFloat(r2.rows[0].d)));
    } catch (e) { /* ignora */ }
    return 25;
}

function mascararNome(nome) {
    if (!nome) return 'Cliente';
    const partes = String(nome).trim().split(/\s+/);
    if (partes.length === 1) return partes[0];
    return `${partes[0]} ${partes[partes.length - 1].charAt(0).toUpperCase()}.`;
}

// Zera os cortes usados quando vira o mês da assinatura
async function atualizarCicloAssinatura(clienteId) {
    await pool.query(`
        UPDATE assinaturas
        SET cortes_usados_mes = 0,
            mes_referencia = TO_CHAR(${AGORA}, 'YYYY-MM')
        WHERE cliente_id = $1
          AND (mes_referencia IS NULL OR mes_referencia <> TO_CHAR(${AGORA}, 'YYYY-MM'))
    `, [clienteId]);
}

// Confirma uma cobrança de assinatura (ativa a assinatura se for a 1a vez)
async function confirmarCobranca(cobrancaId) {
    const c = await pool.query('SELECT * FROM cobrancas WHERE id = $1', [cobrancaId]);
    if (c.rows.length === 0) return { erro: 'Cobrança não encontrada' };
    if (c.rows[0].status === 'pago') return { ok: true, jaPago: true };
    if (c.rows[0].status === 'cancelada') return { erro: 'Cobrança cancelada' };

    await pool.query(`UPDATE cobrancas SET status = 'pago', pago_em = NOW() WHERE id = $1`, [cobrancaId]);

    const assId = c.rows[0].assinatura_id;
    if (assId) {
        await pool.query(`
            UPDATE assinaturas
            SET status = CASE WHEN status = 'aguardando' THEN 'ativa' ELSE status END,
                proxima_cobranca = COALESCE(proxima_cobranca, CURRENT_DATE + 30)
            WHERE id = $1
        `, [assId]);
    }
    return { ok: true };
}

// ========== INICIALIZAR BANCO ==========
async function initDatabase() {
    console.log('🔄 Inicializando banco de dados...');

    await pool.query(`
        CREATE TABLE IF NOT EXISTS barbearias (
            id SERIAL PRIMARY KEY,
            nome VARCHAR(100) NOT NULL,
            slug VARCHAR(100) UNIQUE NOT NULL,
            criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS clientes (
            id SERIAL PRIMARY KEY,
            nome VARCHAR(100) NOT NULL,
            email VARCHAR(100) UNIQUE NOT NULL,
            senha VARCHAR(255) NOT NULL,
            telefone VARCHAR(20),
            cpf VARCHAR(14),
            assinatura VARCHAR(50) DEFAULT 'nenhum',
            cortes_gratis INTEGER DEFAULT 0,
            pontos INTEGER DEFAULT 0,
            total_cortes INTEGER DEFAULT 0,
            is_admin BOOLEAN DEFAULT FALSE,
            criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            ultimo_login TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS planos (
            id SERIAL PRIMARY KEY,
            barbearia_id INTEGER REFERENCES barbearias(id) ON DELETE CASCADE,
            nome VARCHAR(50) NOT NULL,
            descricao TEXT,
            preco DECIMAL(10,2) NOT NULL,
            cortes_por_mes INTEGER NOT NULL,
            prioridade BOOLEAN DEFAULT FALSE,
            ativo BOOLEAN DEFAULT TRUE,
            UNIQUE(barbearia_id, nome)
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS servicos_avulsos (
            id SERIAL PRIMARY KEY,
            barbearia_id INTEGER REFERENCES barbearias(id) ON DELETE CASCADE,
            nome VARCHAR(50) NOT NULL,
            descricao TEXT,
            preco DECIMAL(10,2) NOT NULL,
            duracao INTEGER DEFAULT 30,
            ativo BOOLEAN DEFAULT TRUE,
            UNIQUE(barbearia_id, nome)
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS agendamentos (
            id SERIAL PRIMARY KEY,
            barbearia_id INTEGER REFERENCES barbearias(id) ON DELETE CASCADE,
            cliente_id INTEGER REFERENCES clientes(id) ON DELETE SET NULL,
            cliente_nome VARCHAR(100) NOT NULL,
            cliente_cpf VARCHAR(14),
            cliente_telefone VARCHAR(20),
            servico VARCHAR(50) NOT NULL,
            plano_id INTEGER REFERENCES planos(id) ON DELETE SET NULL,
            data_hora TIMESTAMP NOT NULL,
            observacao TEXT,
            status VARCHAR(20) DEFAULT 'aguardando',
            prioridade BOOLEAN DEFAULT FALSE,
            pagamento_id VARCHAR(100),
            valor_pago DECIMAL(10,2),
            forma_pagamento VARCHAR(20) DEFAULT 'pix',
            criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            finalizado_em TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS pagamentos (
            id SERIAL PRIMARY KEY,
            cliente_id INTEGER REFERENCES clientes(id) ON DELETE CASCADE,
            agendamento_id INTEGER REFERENCES agendamentos(id) ON DELETE SET NULL,
            mp_preference_id VARCHAR(100) UNIQUE,
            mp_payment_id VARCHAR(100),
            valor DECIMAL(10,2) NOT NULL,
            status VARCHAR(50) DEFAULT 'pendente',
            metodo VARCHAR(50),
            criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS assinaturas (
            id SERIAL PRIMARY KEY,
            barbearia_id INTEGER REFERENCES barbearias(id) ON DELETE CASCADE,
            cliente_id INTEGER REFERENCES clientes(id) ON DELETE CASCADE,
            plano_id INTEGER REFERENCES planos(id) ON DELETE SET NULL,
            status VARCHAR(20) DEFAULT 'aguardando',
            cortes_usados_mes INTEGER DEFAULT 0,
            mes_referencia VARCHAR(7),
            proxima_cobranca DATE,
            criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS cobrancas (
            id SERIAL PRIMARY KEY,
            assinatura_id INTEGER REFERENCES assinaturas(id) ON DELETE CASCADE,
            cliente_id INTEGER REFERENCES clientes(id) ON DELETE SET NULL,
            plano_id INTEGER REFERENCES planos(id) ON DELETE SET NULL,
            valor DECIMAL(10,2) NOT NULL,
            vencimento DATE,
            txid VARCHAR(40) UNIQUE,
            status VARCHAR(20) DEFAULT 'pendente',
            pago_em TIMESTAMP,
            criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS pagamentos_pix (
            id SERIAL PRIMARY KEY,
            cliente_id INTEGER REFERENCES clientes(id) ON DELETE SET NULL,
            agendamento_id INTEGER REFERENCES agendamentos(id) ON DELETE CASCADE,
            txid VARCHAR(40) UNIQUE,
            valor DECIMAL(10,2) NOT NULL,
            status VARCHAR(20) DEFAULT 'pendente',
            criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            confirmado_em TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS configuracoes (
            chave VARCHAR(50) PRIMARY KEY,
            valor TEXT
        )
    `);

    // Colunas novas em bancos já existentes
    await pool.query(`ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS forma_pagamento VARCHAR(20) DEFAULT 'pix'`);
    // PIX via Mercado Pago: guarda o id do pagamento real na API
    await pool.query(`ALTER TABLE pagamentos_pix ADD COLUMN IF NOT EXISTS mp_payment_id VARCHAR(40)`);
    await pool.query(`ALTER TABLE cobrancas ADD COLUMN IF NOT EXISTS mp_payment_id VARCHAR(40)`);

    // Índice único para ON CONFLICT em servicos_avulsos (bancos v1 não tinham)
    try {
        await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_servicos_bb_nome ON servicos_avulsos (barbearia_id, nome)`);
    } catch (e) { console.log('Aviso: índice de servicos não criado:', e.message); }

    // ========================================================
    // V3 — MARKETPLACE + CURSOS
    // ========================================================
    await pool.query(`
        CREATE TABLE IF NOT EXISTS lojas (
            id SERIAL PRIMARY KEY,
            nome VARCHAR(120) NOT NULL,
            slug VARCHAR(140) UNIQUE NOT NULL,
            descricao TEXT,
            logo_url TEXT,
            capa_url TEXT,
            whatsapp VARCHAR(20),
            instagram VARCHAR(100),
            endereco VARCHAR(200),
            categoria VARCHAR(50) DEFAULT 'Barbearia',
            email VARCHAR(120) UNIQUE NOT NULL,
            senha_hash VARCHAR(128) NOT NULL,
            pix_chave VARCHAR(150),
            pix_nome VARCHAR(60),
            pix_cidade VARCHAR(40),
            mp_token TEXT,
            status VARCHAR(20) DEFAULT 'ativa',
            criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS planos_loja (
            id SERIAL PRIMARY KEY,
            nome VARCHAR(60) NOT NULL,
            descricao TEXT,
            preco_mensal DECIMAL(10,2) NOT NULL,
            max_produtos INTEGER DEFAULT 20,
            max_cursos INTEGER DEFAULT 3,
            destaque BOOLEAN DEFAULT FALSE,
            ativo BOOLEAN DEFAULT TRUE
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS assinaturas_loja (
            id SERIAL PRIMARY KEY,
            loja_id INTEGER NOT NULL REFERENCES lojas(id) ON DELETE CASCADE,
            plano_id INTEGER NOT NULL REFERENCES planos_loja(id),
            status VARCHAR(20) DEFAULT 'aguardando',
            inicio_em TIMESTAMP,
            fim_em TIMESTAMP,
            criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS mensalidades_loja (
            id SERIAL PRIMARY KEY,
            loja_id INTEGER NOT NULL REFERENCES lojas(id) ON DELETE CASCADE,
            plano_id INTEGER REFERENCES planos_loja(id),
            assinatura_id INTEGER REFERENCES assinaturas_loja(id) ON DELETE SET NULL,
            valor DECIMAL(10,2) NOT NULL,
            txid VARCHAR(40) UNIQUE,
            mp_payment_id VARCHAR(60),
            e2e_id VARCHAR(50),
            status VARCHAR(20) DEFAULT 'pendente',
            vencimento DATE,
            pago_em TIMESTAMP,
            criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS produtos (
            id SERIAL PRIMARY KEY,
            loja_id INTEGER NOT NULL REFERENCES lojas(id) ON DELETE CASCADE,
            nome VARCHAR(150) NOT NULL,
            descricao TEXT,
            categoria VARCHAR(60) DEFAULT 'Geral',
            preco DECIMAL(10,2) NOT NULL,
            preco_promocao DECIMAL(10,2),
            estoque INTEGER DEFAULT 10,
            imagem_url TEXT,
            ativo BOOLEAN DEFAULT TRUE,
            criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS pedidos (
            id SERIAL PRIMARY KEY,
            codigo VARCHAR(20) UNIQUE NOT NULL,
            loja_id INTEGER NOT NULL REFERENCES lojas(id) ON DELETE CASCADE,
            cliente_nome VARCHAR(100) NOT NULL,
            cliente_email VARCHAR(120),
            cliente_whatsapp VARCHAR(20),
            total DECIMAL(10,2) NOT NULL,
            status VARCHAR(20) DEFAULT 'pendente',
            txid VARCHAR(40) UNIQUE,
            mp_payment_id VARCHAR(60),
            e2e_id VARCHAR(50),
            pago_em TIMESTAMP,
            enviado_em TIMESTAMP,
            criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS pedido_itens (
            id SERIAL PRIMARY KEY,
            pedido_id INTEGER NOT NULL REFERENCES pedidos(id) ON DELETE CASCADE,
            produto_id INTEGER REFERENCES produtos(id) ON DELETE SET NULL,
            nome VARCHAR(150) NOT NULL,
            preco DECIMAL(10,2) NOT NULL,
            qtd INTEGER NOT NULL DEFAULT 1
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS cursos (
            id SERIAL PRIMARY KEY,
            criador_tipo VARCHAR(10) NOT NULL DEFAULT 'admin',
            loja_id INTEGER REFERENCES lojas(id) ON DELETE CASCADE,
            titulo VARCHAR(160) NOT NULL,
            slug VARCHAR(180) UNIQUE NOT NULL,
            descricao TEXT,
            capa_url TEXT,
            preco DECIMAL(10,2) NOT NULL DEFAULT 0,
            nivel VARCHAR(20) DEFAULT 'Iniciante',
            carga_horaria INTEGER DEFAULT 10,
            professor VARCHAR(120),
            publicado BOOLEAN DEFAULT FALSE,
            criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS curso_modulos (
            id SERIAL PRIMARY KEY,
            curso_id INTEGER NOT NULL REFERENCES cursos(id) ON DELETE CASCADE,
            titulo VARCHAR(160) NOT NULL,
            ordem INTEGER DEFAULT 1
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS curso_aulas (
            id SERIAL PRIMARY KEY,
            curso_id INTEGER NOT NULL REFERENCES cursos(id) ON DELETE CASCADE,
            modulo_id INTEGER REFERENCES curso_modulos(id) ON DELETE CASCADE,
            titulo VARCHAR(200) NOT NULL,
            tipo VARCHAR(10) DEFAULT 'video',
            url TEXT,
            texto TEXT,
            duracao_min INTEGER DEFAULT 10,
            ao_vivo_em TIMESTAMP,
            ao_vivo_status VARCHAR(10) DEFAULT 'agendada',
            ordem INTEGER DEFAULT 1,
            criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS curso_inscricoes (
            id SERIAL PRIMARY KEY,
            curso_id INTEGER NOT NULL REFERENCES cursos(id) ON DELETE CASCADE,
            aluno_nome VARCHAR(100) NOT NULL,
            aluno_email VARCHAR(120) NOT NULL,
            aluno_whatsapp VARCHAR(20),
            codigo_acesso VARCHAR(12) UNIQUE NOT NULL,
            valor DECIMAL(10,2) NOT NULL,
            status VARCHAR(20) DEFAULT 'pendente',
            txid VARCHAR(40) UNIQUE,
            mp_payment_id VARCHAR(60),
            e2e_id VARCHAR(50),
            pago_em TIMESTAMP,
            criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS aulas_vistas (
            inscricao_id INTEGER NOT NULL REFERENCES curso_inscricoes(id) ON DELETE CASCADE,
            aula_id INTEGER NOT NULL REFERENCES curso_aulas(id) ON DELETE CASCADE,
            vista_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (inscricao_id, aula_id)
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS aula_chat (
            id SERIAL PRIMARY KEY,
            aula_id INTEGER NOT NULL REFERENCES curso_aulas(id) ON DELETE CASCADE,
            nome VARCHAR(60) NOT NULL,
            mensagem VARCHAR(400) NOT NULL,
            criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    // Planos de loja padrão
    const planosLojaCheck = await pool.query(`SELECT COUNT(*) as n FROM planos_loja`);
    if (+planosLojaCheck.rows[0].n === 0) {
        const planosLoja = [
            { nome: 'Básico', descricao: 'Para quem está começando no marketplace', preco: 49.90, max_produtos: 30, max_cursos: 2, destaque: false },
            { nome: 'Profissional', descricao: 'Mais produtos, cursos e destaque na vitrine', preco: 99.90, max_produtos: 100, max_cursos: 8, destaque: true },
            { nome: 'Premium', descricao: 'Sem limites: cresça a vontade', preco: 199.90, max_produtos: 9999, max_cursos: 9999, destaque: true }
        ];
        for (const p of planosLoja) {
            await pool.query(
                `INSERT INTO planos_loja (nome, descricao, preco_mensal, max_produtos, max_cursos, destaque)
                 VALUES ($1,$2,$3,$4,$5,$6)`, [p.nome, p.descricao, p.preco, p.max_produtos, p.max_cursos, p.destaque]
            );
        }
        console.log('✅ Planos de loja padrão criados!');
    }

    // Barbearia padrão
    const barbeariaCheck = await pool.query(`SELECT * FROM barbearias`);
    if (barbeariaCheck.rows.length === 0) {
        await pool.query(`INSERT INTO barbearias (nome, slug) VALUES ('Empório Barbe', 'emporio-barbe')`);
        console.log('✅ Barbearia padrão criada!');
    }

    // Serviços padrão
    const servicosCheck = await pool.query(`SELECT * FROM servicos_avulsos WHERE barbearia_id = 1`);
    if (servicosCheck.rows.length === 0) {
        const servicos = [
            { nome: 'Corte de Cabelo', descricao: 'Corte completo com tesoura e máquina', preco: 45.00, duracao: 30 },
            { nome: 'Barba', descricao: 'Barba completa com navalha', preco: 35.00, duracao: 25 },
            { nome: 'Corte + Barba', descricao: 'Pacote completo de beleza', preco: 70.00, duracao: 50 },
            { nome: 'Sobrancelha', descricao: 'Design de sobrancelhas', preco: 20.00, duracao: 15 },
            { nome: 'Hidratação', descricao: 'Hidratação capilar profunda', preco: 30.00, duracao: 20 }
        ];
        for (const servico of servicos) {
            await pool.query(
                `INSERT INTO servicos_avulsos (barbearia_id, nome, descricao, preco, duracao)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (barbearia_id, nome)
                 DO UPDATE SET descricao = EXCLUDED.descricao, preco = EXCLUDED.preco, duracao = EXCLUDED.duracao`,
                [1, servico.nome, servico.descricao, servico.preco, servico.duracao]
            );
        }
        console.log('✅ Serviços padrão criados!');
    }

    // Planos padrão
    const planosCheck = await pool.query(`SELECT * FROM planos WHERE barbearia_id = 1`);
    if (planosCheck.rows.length === 0) {
        const planos = [
            { nome: 'Avulso', descricao: 'Corte único sem compromisso', preco: 45.00, cortes_por_mes: 1, prioridade: false },
            { nome: 'Mensal', descricao: '1 corte por semana com prioridade', preco: 89.90, cortes_por_mes: 4, prioridade: true },
            { nome: 'Familiar', descricao: 'Até 4 pessoas, cortes ilimitados', preco: 159.90, cortes_por_mes: 12, prioridade: true },
            { nome: 'Premium', descricao: 'Cortes ilimitados + prioridade máxima', preco: 199.90, cortes_por_mes: 0, prioridade: true }
        ];
        for (const plano of planos) {
            await pool.query(
                `INSERT INTO planos (barbearia_id, nome, descricao, preco, cortes_por_mes, prioridade)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 ON CONFLICT (barbearia_id, nome)
                 DO UPDATE SET descricao = EXCLUDED.descricao, preco = EXCLUDED.preco,
                               cortes_por_mes = EXCLUDED.cortes_por_mes, prioridade = EXCLUDED.prioridade`,
                [1, plano.nome, plano.descricao, plano.preco, plano.cortes_por_mes, plano.prioridade]
            );
        }
        console.log('✅ Planos padrão criados!');
    }

    // Admin padrão
    const adminCheck = await pool.query(`SELECT * FROM clientes WHERE email = 'admin@barbearia.com'`);
    if (adminCheck.rows.length === 0) {
        const senhaHash = Buffer.from('admin123').toString('base64');
        await pool.query(
            `INSERT INTO clientes (nome, email, senha, telefone, cpf, is_admin)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            ['Administrador', 'admin@barbearia.com', senhaHash, '11999999999', '00000000000', true]
        );
        console.log('✅ Admin padrão criado!');
    }

    // Configurações padrão
    const configPadrao = {
        barbearia_nome: 'Empório Barbe',
        pix_chave: '',
        pix_nome: 'EMPORIO BARBE',
        pix_cidade: 'SAO PAULO',
        mp_token: '',
        pix_automatico: 'sim'
    };
    for (const [chave, valor] of Object.entries(configPadrao)) {
        await pool.query(
            `INSERT INTO configuracoes (chave, valor) VALUES ($1, $2) ON CONFLICT (chave) DO NOTHING`,
            [chave, valor]
        );
    }

    // ========================================================
    // SEED — Marketplace de demonstração (só se vazio)
    // Lojas/produtos/cursos de exemplo para a vitrine não
    // nascer vazia. Remova ou edite pelo painel.
    // ========================================================
    const sha256 = t => crypto.createHash('sha256').update(String(t)).digest('hex');
    const lojasCheck = await pool.query(`SELECT COUNT(*) as n FROM lojas`);
    if (+lojasCheck.rows[0].n === 0) {
        const lojasDemo = [
            {
                nome: 'Dom Corte Barber Shop', email: 'domcorte@demo.com',
                descricao: 'Barbearia e loja de produtos premium no coração da cidade.',
                categoria: 'Barbearia', whatsapp: '11999990001',
                pix_chave: 'domcorte@demo.com'
            },
            {
                nome: 'Navalha de Ouro', email: 'navalha@demo.com',
                descricao: 'Equipamentos profissionais para barbeiros que levam o ofício a sério.',
                categoria: 'Equipamentos', whatsapp: '11999990002',
                pix_chave: 'navalha@demo.com'
            }
        ];
        for (const l of lojasDemo) {
            const slug = String(l.nome).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
                .replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
            const nova = await pool.query(
                `INSERT INTO lojas (nome, slug, descricao, categoria, email, senha_hash, whatsapp, pix_chave, pix_nome, pix_cidade, status)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'SAO PAULO','ativa') RETURNING id`,
                [l.nome, slug, l.descricao, l.categoria, l.email, sha256('demo123'), l.whatsapp, l.pix_chave, l.nome.toUpperCase().substring(0, 25)]
            );
            await pool.query(
                `INSERT INTO assinaturas_loja (loja_id, plano_id, status, inicio_em, fim_em)
                 VALUES ($1, 1, 'ativa', NOW(), NOW() + INTERVAL '30 days')`,
                [nova.rows[0].id]
            );
        }

        const idDom = (await pool.query(`SELECT id FROM lojas WHERE email = 'domcorte@demo.com'`)).rows[0].id;
        const idNav = (await pool.query(`SELECT id FROM lojas WHERE email = 'navalha@demo.com'`)).rows[0].id;

        const produtosDemo = [
            [idDom, 'Pomada Modeladora Efeito Matte 120g', 'Fixação forte com acabamento natural, fácil de remover.', 'Pomadas', 34.90, null, 24],
            [idDom, 'Óleo para Barba Premium 30ml', 'Amacia, hidrata e deixa a barba com brilho saudável.', 'Óleos', 29.90, null, 30],
            [idDom, 'Kit Barbear Completo', 'Pomada + óleo + balm em embalagem presente.', 'Kits', 99.90, 74.90, 12],
            [idDom, 'Balm Pós-Barba 100g', 'Acalma a pele e evita irritação após a navalha.', 'Óleos', 27.90, null, 18],
            [idDom, 'Shampoo para Barba 250ml', 'Limpeza profunda sem ressecar os fios.', 'Higiene', 24.90, null, 20],
            [idNav, 'Máquina de Corte Profissional Fader', 'Motor potente, lâmina de aço inox, ideal para degradês.', 'Máquinas', 289.90, 249.90, 8],
            [idNav, 'Tesoura Profissional 6" Aço Japonês', 'Corte milimétrico e conforto para longas jornadas.', 'Acessórios', 89.90, null, 15],
            [idNav, 'Capeira de Corte Impermeável', 'Leve, resistente e fácil de higienizar.', 'Acessórios', 24.90, null, 40],
            [idNav, 'Bancada de Navalha com 100 folhas', 'Aço inox afiado, encaixe universal.', 'Acessórios', 39.90, 32.90, 22],
            [idNav, 'Pente de Alumínio Anti-Static', 'Precisão profissional, não eletriza os fios.', 'Acessórios', 19.90, null, 35]
        ];
        for (const [loja, nome, desc, cat, preco, promo, estoque] of produtosDemo) {
            await pool.query(
                `INSERT INTO produtos (loja_id, nome, descricao, categoria, preco, preco_promocao, estoque, ativo)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,true)`,
                [loja, nome, desc, cat, preco, promo, estoque]
            );
        }

        // Cursos de demonstração
        const curso1 = await pool.query(
            `INSERT INTO cursos (criador_tipo, titulo, slug, descricao, preco, nivel, carga_horaria, professor, publicado)
             VALUES ('admin', 'Barbeiro Profissional: do zero ao domínio', 'barbeiro-profissional-do-zero-ao-dominio',
                     'Aprenda cortes, degradês, barba e atendimento em um curso completo, direto ao ponto.',
                     197.00, 'Iniciante', 12, 'Equipe Empório Barbe', true) RETURNING id`
        );
        const mod1 = await pool.query(
            `INSERT INTO curso_modulos (curso_id, titulo, ordem) VALUES ($1, 'Fundamentos da barbearia', 1) RETURNING id`,
            [curso1.rows[0].id]
        );
        const mod2 = await pool.query(
            `INSERT INTO curso_modulos (curso_id, titulo, ordem) VALUES ($1, 'Cortes e degradês', 2) RETURNING id`,
            [curso1.rows[0].id]
        );
        const aulasDemo = [
            [curso1.rows[0].id, mod1.rows[0].id, 'Introdução: o ofício do barbeiro moderno', 1, 'texto',
             'Nesta aula você vai entender o mercado da barbearia, como se posicionar como profissional e o que precisa para começar com segurança.'],
            [curso1.rows[0].id, mod1.rows[0].id, 'Ferramentas essenciais e manutenção', 2, 'texto',
             'Máquina, tesoura, navalha, pentes e capas: o que comprar primeiro, como higienizar e como fazer a manutenção correta.'],
            [curso1.rows[0].id, mod2.rows[0].id, 'Degradê do zero: máquina na mão', 1, 'texto',
             'Passo a passo do degradê com proteção de pente, controle de ângulo e finalização sem falhas.']
        ];
        for (const [cid, mid, titulo, ordem, tipo, texto] of aulasDemo) {
            await pool.query(
                `INSERT INTO curso_aulas (curso_id, modulo_id, titulo, ordem, tipo, texto, duracao_min)
                 VALUES ($1,$2,$3,$4,$5,$6,12)`,
                [cid, mid, titulo, ordem, tipo, texto]
            );
        }

        const curso2 = await pool.query(
            `INSERT INTO cursos (criador_tipo, loja_id, titulo, slug, descricao, preco, nivel, carga_horaria, professor, publicado)
             VALUES ('loja', $1, 'Barba perfeita: navalha e acabamento', 'barba-perfeita-navalha-e-acabamento',
                     'Técnicas da Dom Corte para desenhar e finalizar barbas com navalha.',
                     89.00, 'Intermediário', 6, 'Dom Corte', true) RETURNING id`,
            [idDom]
        );
        await pool.query(
            `INSERT INTO curso_aulas (curso_id, titulo, ordem, tipo, texto, duracao_min)
             VALUES ($1, 'Mapeando o desenho da barba', 1, 'texto',
                     'Como analisar o rosto do cliente e definir o desenho antes de tirar a navalha.', 14)`,
            [curso2.rows[0].id]
        );

        console.log('✅ Marketplace de demonstração criado (lojas, produtos e cursos)!');
    }

    console.log('✅ Banco de dados pronto!');
    return 1;
}

// Garante que o banco foi inicializado (funciona no serverless da Vercel)
let dbReady = null;
function ensureDb() {
    if (!dbReady) dbReady = initDatabase();
    return dbReady;
}

app.use('/api', (req, res, next) => {
    ensureDb().then(() => next()).catch(e => {
        console.error('❌ Erro ao inicializar banco:', e.message);
        res.status(500).json({ error: 'Erro ao conectar no banco de dados: ' + e.message });
    });
});

// ========== AUTENTICAÇÃO ADMIN ==========
async function verificarTokenAdmin(req) {
    try {
        const token = (req.headers.authorization || '').replace('Bearer ', '');
        if (!token) return false;
        const decoded = Buffer.from(token, 'base64').toString('utf8');
        const email = decoded.split(':')[0];
        const r = await pool.query('SELECT id FROM clientes WHERE email = $1 AND is_admin = true', [email]);
        return r.rows.length > 0;
    } catch (e) {
        return false;
    }
}

function authAdmin(req, res, next) {
    verificarTokenAdmin(req).then(ok => {
        if (ok) next();
        else res.status(401).json({ error: 'Não autorizado. Faça login como administrador.' });
    }).catch(() => res.status(401).json({ error: 'Não autorizado' }));
}

// ============================================================
// ========== PIX: STATUS — CONFIRMAÇÃO 100% REAL =============
// O checkout do cliente consulta /api/pix/status/:txid.
// • Com Mercado Pago: consultamos a API oficial — só
//   confirmamos quando o BANCO aprovar de verdade.
// • Sem Mercado Pago (chave direta): o PIX é real e cai na
//   conta da barbearia, mas o sistema não tem como "enxergar"
//   o extrato do banco — o cliente avisa que pagou e o
//   barbeiro confirma no painel. NUNCA confirmamos sozinho.
// ============================================================
async function pixAutomaticoOn() {
    try {
        const cfg = await getConfig();
        return !!(cfg.mp_token && cfg.mp_token.trim()) || !!(process.env.MERCADO_PAGO_ACCESS_TOKEN || '').trim();
    } catch (e) { return false; }
}

// Confirma PIX de corte (AG*) e mensalidade de assinatura (CB*).
// Retorna null se o txid não for da barbearia.
async function statusPixBarbearia(txid) {
    const ag = await pool.query('SELECT * FROM pagamentos_pix WHERE txid = $1', [txid]);
    if (ag.rows.length > 0) {
        const p = ag.rows[0];
        if (p.status === 'pago') return { tipo: 'corte', status: 'pago', modo: p.mp_payment_id ? 'mp' : 'chave' };
        if (p.status === 'cancelado') return { tipo: 'corte', status: 'cancelado', modo: p.mp_payment_id ? 'mp' : 'chave' };

        // MODO REAL: pergunta pro Mercado Pago se o banco já aprovou
        if (p.mp_payment_id) {
            const mp = await consultarMpPaymentId(p.mp_payment_id);
            if (mp.status === 'approved') {
                await pool.query(
                    `UPDATE pagamentos_pix SET status = 'pago', confirmado_em = NOW()
                     WHERE id = $1 AND status IN ('pendente','aguardando')`, [p.id]
                );
                if (p.agendamento_id) {
                    await pool.query(
                        `UPDATE agendamentos SET status = 'confirmado' WHERE id = $1 AND status = 'aguardando'`,
                        [p.agendamento_id]
                    );
                }
                console.log(`✅ PIX ${txid} confirmado PELO MERCADO PAGO (pagamento real detectado)`);
                return { tipo: 'corte', status: 'pago', modo: 'mp', automatico: true };
            }
            if (mp.status === 'rejected' || mp.status === 'cancelled') {
                await pool.query(`UPDATE pagamentos_pix SET status = 'cancelado' WHERE id = $1`, [p.id]);
                return { tipo: 'corte', status: 'cancelado', modo: 'mp' };
            }
            return { tipo: 'corte', status: 'pendente', modo: 'mp' };
        }

        // Chave direta: aguarda confirmação da barbearia — SEM fake
        return { tipo: 'corte', status: p.status === 'aguardando' ? 'verificando' : 'pendente', modo: 'chave' };
    }

    const cb = await pool.query('SELECT * FROM cobrancas WHERE txid = $1', [txid]);
    if (cb.rows.length > 0) {
        const c = cb.rows[0];
        if (c.status === 'pago') return { tipo: 'assinatura', status: 'pago', modo: c.mp_payment_id ? 'mp' : 'chave' };
        if (c.status === 'cancelada') return { tipo: 'assinatura', status: 'cancelado', modo: c.mp_payment_id ? 'mp' : 'chave' };

        if (c.mp_payment_id) {
            const mp = await consultarMpPaymentId(c.mp_payment_id);
            if (mp.status === 'approved') {
                await confirmarCobranca(c.id);
                console.log(`✅ Cobrança ${txid} confirmada PELO MERCADO PAGO (pagamento real detectado)`);
                return { tipo: 'assinatura', status: 'pago', modo: 'mp', automatico: true };
            }
            if (mp.status === 'rejected' || mp.status === 'cancelled') {
                await pool.query(`UPDATE cobrancas SET status = 'cancelada' WHERE id = $1`, [c.id]);
                return { tipo: 'assinatura', status: 'cancelado', modo: 'mp' };
            }
            return { tipo: 'assinatura', status: 'pendente', modo: 'mp' };
        }

        return { tipo: 'assinatura', status: ['pendente', 'atrasado'].includes(c.status) ? 'pendente' : 'verificando', modo: 'chave' };
    }

    return null;
}

// Precisa vir ANTES do require('./src/mercado') para ter
// prioridade sobre a rota de status dos pedidos.
app.get('/api/pix/status/:txid', async (req, res, next) => {
    const txid = String(req.params.txid || '');
    try {
        const r = await statusPixBarbearia(txid);
        if (r) return res.json(r);
        next(); // txid do marketplace/cursos → segue para o módulo
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ============================================================
// ========== MÓDULOS V3: MARKETPLACE + CURSOS ================
// ============================================================
const ctxApp = { app, pool, getConfig, getMpToken, authAdmin, gerarPixComQR, TZ, AGORA, criarPixBarbearia };
require('./src/mercado')(ctxApp);
require('./src/cursos')(ctxApp);

// ============================================================
// ========== ROTAS DE AUTENTICAÇÃO DE CLIENTES ===============
// ============================================================
app.post('/api/clientes/registrar', async (req, res) => {
    const { nome, email, senha, telefone, cpf } = req.body;

    if (!nome || !email || !senha) {
        return res.status(400).json({ error: 'Nome, email e senha são obrigatórios' });
    }

    try {
        const existe = await pool.query('SELECT id FROM clientes WHERE email = $1', [email]);
        if (existe.rows.length > 0) {
            return res.status(400).json({ error: 'Email já cadastrado' });
        }

        const senhaHash = Buffer.from(senha).toString('base64');
        const result = await pool.query(
            `INSERT INTO clientes (nome, email, senha, telefone, cpf)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id, nome, email, telefone, cpf, assinatura, cortes_gratis, pontos, total_cortes, is_admin, criado_em`,
            [nome, email, senhaHash, telefone || null, cpf || null]
        );

        res.json({ success: true, cliente: result.rows[0], message: 'Cliente registrado com sucesso!' });
    } catch (error) {
        console.error('❌ Erro ao registrar cliente:', error);
        res.status(500).json({ error: 'Erro ao registrar cliente: ' + error.message });
    }
});

app.post('/api/clientes/login', async (req, res) => {
    const { email, senha } = req.body;

    if (!email || !senha) {
        return res.status(400).json({ error: 'Email e senha são obrigatórios' });
    }

    try {
        const senhaHash = Buffer.from(senha).toString('base64');
        const result = await pool.query(
            `SELECT id, nome, email, telefone, cpf, assinatura, cortes_gratis, pontos, total_cortes, is_admin, criado_em
             FROM clientes WHERE email = $1 AND senha = $2`,
            [email, senhaHash]
        );

        if (result.rows.length === 0) {
            return res.status(401).json({ error: 'Email ou senha incorretos' });
        }

        await pool.query('UPDATE clientes SET ultimo_login = CURRENT_TIMESTAMP WHERE id = $1', [result.rows[0].id]);

        res.json({ success: true, cliente: result.rows[0], message: 'Login realizado com sucesso!' });
    } catch (error) {
        console.error('Erro no login:', error);
        res.status(500).json({ error: 'Erro ao fazer login' });
    }
});

app.get('/api/clientes/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query(
            `SELECT id, nome, email, telefone, cpf, assinatura, cortes_gratis, pontos, total_cortes, is_admin, criado_em, ultimo_login
             FROM clientes WHERE id = $1`,
            [id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Cliente não encontrado' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: 'Erro ao buscar cliente' });
    }
});

app.put('/api/clientes/:id', async (req, res) => {
    const { id } = req.params;
    const { nome, telefone, cpf, cortes_gratis } = req.body;

    try {
        const result = await pool.query(
            `UPDATE clientes
             SET nome = COALESCE($1, nome),
                 telefone = COALESCE($2, telefone),
                 cpf = COALESCE($3, cpf),
                 cortes_gratis = COALESCE($4, cortes_gratis)
             WHERE id = $5
             RETURNING id, nome, email, telefone, cpf, assinatura, cortes_gratis, pontos, total_cortes, is_admin`,
            [nome, telefone, cpf, cortes_gratis, id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Cliente não encontrado' });
        }

        res.json({ success: true, cliente: result.rows[0], message: 'Cliente atualizado com sucesso!' });
    } catch (error) {
        console.error('Erro ao atualizar cliente:', error);
        res.status(500).json({ error: 'Erro ao atualizar cliente' });
    }
});

// Lista de clientes (admin) com dados da assinatura e busca
app.get('/api/clientes', authAdmin, async (req, res) => {
    const { busca } = req.query;
    try {
        let sql = `
            SELECT c.id, c.nome, c.email, c.telefone, c.cpf, c.cortes_gratis, c.pontos, c.total_cortes, c.criado_em,
                   s.status as assinatura_status, p.nome as plano_nome, p.preco as plano_preco
            FROM clientes c
            LEFT JOIN LATERAL (
                SELECT * FROM assinaturas WHERE cliente_id = c.id ORDER BY id DESC LIMIT 1
            ) s ON true
            LEFT JOIN planos p ON p.id = s.plano_id
            WHERE c.is_admin = false
        `;
        const params = [];
        if (busca) {
            params.push(`%${busca}%`);
            sql += ` AND (c.nome ILIKE $1 OR c.email ILIKE $1 OR c.cpf LIKE $1 OR c.telefone LIKE $1)`;
        }
        sql += ` ORDER BY c.nome ASC`;
        const result = await pool.query(sql, params);
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/clientes/cpf/:cpf', authAdmin, async (req, res) => {
    const { cpf } = req.params;
    try {
        const result = await pool.query(
            'SELECT id, nome, email, telefone, cpf, assinatura, cortes_gratis, pontos, total_cortes FROM clientes WHERE cpf = $1',
            [cpf]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Cliente não encontrado' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================================
// ========== ROTAS DE ADMIN (LOGIN) ===========================
// ============================================================
app.post('/api/admin/login', async (req, res) => {
    const { email, senha } = req.body;

    if (!email || !senha) {
        return res.status(400).json({ error: 'Email e senha são obrigatórios' });
    }

    try {
        const senhaHash = Buffer.from(senha).toString('base64');
        let result = await pool.query(
            `SELECT id, nome, email, is_admin FROM clientes
             WHERE email = $1 AND senha = $2 AND is_admin = true`,
            [email, senhaHash]
        );

        if (result.rows.length === 0) {
            // Garante que exista um admin no banco e tenta de novo
            const adminCheck = await pool.query(`SELECT id FROM clientes WHERE is_admin = true`);
            if (adminCheck.rows.length === 0) {
                await pool.query(
                    `INSERT INTO clientes (nome, email, senha, telefone, cpf, is_admin)
                     VALUES ($1, $2, $3, $4, $5, $6)`,
                    ['Administrador', 'admin@barbearia.com', Buffer.from('admin123').toString('base64'), '11999999999', '00000000000', true]
                );
                result = await pool.query(
                    `SELECT id, nome, email, is_admin FROM clientes
                     WHERE email = $1 AND senha = $2 AND is_admin = true`,
                    [email, senhaHash]
                );
            }
        }

        if (result.rows.length > 0) {
            const usuario = result.rows[0];
            const token = Buffer.from(`${email}:${Date.now()}`).toString('base64');
            res.json({
                success: true,
                token: token,
                admin: { id: usuario.id, nome: usuario.nome, email: usuario.email },
                message: 'Login realizado com sucesso!'
            });
        } else {
            res.status(401).json({ error: 'Email ou senha incorretos' });
        }
    } catch (error) {
        console.error('❌ Erro no login admin:', error);
        res.status(500).json({ error: 'Erro ao fazer login: ' + error.message });
    }
});

app.get('/api/admin/verificar', async (req, res) => {
    const ok = await verificarTokenAdmin(req);
    if (!ok) return res.status(401).json({ error: 'Token inválido' });
    try {
        const token = (req.headers.authorization || '').replace('Bearer ', '');
        const email = Buffer.from(token, 'base64').toString('utf8').split(':')[0];
        const result = await pool.query(`SELECT id, nome, email FROM clientes WHERE email = $1 AND is_admin = true`, [email]);
        if (result.rows.length === 0) return res.status(401).json({ error: 'Token inválido' });
        res.json({ success: true, admin: result.rows[0] });
    } catch (e) {
        res.status(401).json({ error: 'Token inválido' });
    }
});

// ============================================================
// ========== CONFIGURAÇÕES (PIX, CARTÃO, NOME) ===============
// ============================================================
app.get('/api/config/public', async (req, res) => {
    try {
        const cfg = await getConfig();
        const mpToken = await getMpToken();
        res.json({
            barbearia: cfg.barbearia_nome || 'Empório Barbe',
            pixAtivo: !!(cfg.pix_chave && cfg.pix_chave.trim()),
            cartaoOnline: !!mpToken
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/config', authAdmin, async (req, res) => {
    try {
        const cfg = await getConfig();
        const mpMascarado = cfg.mp_token ? `••••${String(cfg.mp_token).slice(-6)}` : '';
        res.json({
            barbearia_nome: cfg.barbearia_nome || '',
            pix_chave: cfg.pix_chave || '',
            pix_nome: cfg.pix_nome || '',
            pix_cidade: cfg.pix_cidade || '',
            mp_token: mpMascarado,
            mp_configurado: !!(cfg.mp_token && cfg.mp_token.trim())
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/config', authAdmin, async (req, res) => {
    const { barbearia_nome, pix_chave, pix_nome, pix_cidade, mp_token, pix_automatico } = req.body;
    try {
        const campos = { barbearia_nome, pix_chave, pix_nome, pix_cidade, pix_automatico };
        for (const [chave, valor] of Object.entries(campos)) {
            if (valor !== undefined) {
                await pool.query(
                    `INSERT INTO configuracoes (chave, valor) VALUES ($1, $2)
                     ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor`,
                    [chave, valor]
                );
            }
        }
        // Token do Mercado Pago: só atualiza se mandou algo (vazio = mantém)
        if (mp_token && mp_token.trim() && !mp_token.includes('•')) {
            await pool.query(
                `INSERT INTO configuracoes (chave, valor) VALUES ('mp_token', $1)
                 ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor`,
                [mp_token.trim()]
            );
        }
        res.json({ success: true, message: 'Configurações salvas!' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Prévia do PIX para o admin testar a chave configurada
app.post('/api/config/pix-preview', authAdmin, async (req, res) => {
    try {
        const cfg = await getConfig();
        if (!cfg.pix_chave) return res.status(400).json({ error: 'Configure a chave PIX primeiro' });
        const valor = parseFloat(req.body.valor) || 0.01;
        const pix = await gerarPixComQR({
            chave: cfg.pix_chave,
            nome: cfg.pix_nome || 'BARBEARIA',
            cidade: cfg.pix_cidade || 'BRASILIA',
            valor: valor,
            txid: 'TESTEPREVIEW'
        });
        res.json({ success: true, ...pix, valor });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================================
// ========== ROTAS DE SERVIÇOS ================================
// ============================================================
app.get('/api/servicos/:barbeariaId', async (req, res) => {
    const { barbeariaId } = req.params;
    const todos = req.query.todos === '1';
    try {
        const result = await pool.query(
            todos
                ? 'SELECT * FROM servicos_avulsos WHERE barbearia_id = $1 ORDER BY id'
                : 'SELECT * FROM servicos_avulsos WHERE barbearia_id = $1 AND ativo = true ORDER BY id',
            [barbeariaId]
        );
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/servicos', authAdmin, async (req, res) => {
    const { barbeariaId, nome, descricao, preco, duracao } = req.body;
    if (!barbeariaId || !nome || !preco) {
        return res.status(400).json({ error: 'Campos obrigatórios faltando' });
    }
    try {
        const existe = await pool.query(
            'SELECT id FROM servicos_avulsos WHERE barbearia_id = $1 AND nome = $2',
            [barbeariaId, nome]
        );
        let result;
        if (existe.rows.length > 0) {
            result = await pool.query(
                `UPDATE servicos_avulsos
                 SET descricao = $1, preco = $2, duracao = $3, ativo = true
                 WHERE barbearia_id = $4 AND nome = $5 RETURNING *`,
                [descricao || '', preco, duracao || 30, barbeariaId, nome]
            );
        } else {
            result = await pool.query(
                `INSERT INTO servicos_avulsos (barbearia_id, nome, descricao, preco, duracao)
                 VALUES ($1, $2, $3, $4, $5) RETURNING *`,
                [barbeariaId, nome, descricao || '', preco, duracao || 30]
            );
        }
        res.json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Corrige bug: edição de serviço agora atualiza pelo ID
app.put('/api/servicos/:id', authAdmin, async (req, res) => {
    const { id } = req.params;
    const { nome, descricao, preco, duracao, ativo } = req.body;
    try {
        const result = await pool.query(
            `UPDATE servicos_avulsos
             SET nome = COALESCE($1, nome),
                 descricao = COALESCE($2, descricao),
                 preco = COALESCE($3, preco),
                 duracao = COALESCE($4, duracao),
                 ativo = COALESCE($5, ativo)
             WHERE id = $6 RETURNING *`,
            [nome, descricao, preco, duracao, ativo, id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Serviço não encontrado' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.delete('/api/servicos/:id', authAdmin, async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('DELETE FROM servicos_avulsos WHERE id = $1 RETURNING *', [id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Serviço não encontrado' });
        }
        res.json({ success: true, message: 'Serviço removido com sucesso' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================================
// ========== ROTAS DE PLANOS ==================================
// ============================================================
app.get('/api/planos/:barbeariaId', async (req, res) => {
    const { barbeariaId } = req.params;
    const todos = req.query.todos === '1';
    try {
        const result = await pool.query(
            todos
                ? 'SELECT * FROM planos WHERE barbearia_id = $1 ORDER BY preco'
                : 'SELECT * FROM planos WHERE barbearia_id = $1 AND ativo = true ORDER BY preco',
            [barbeariaId]
        );
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/planos', authAdmin, async (req, res) => {
    const { barbeariaId, nome, descricao, preco, cortes_por_mes, prioridade } = req.body;
    if (!barbeariaId || !nome || !preco) {
        return res.status(400).json({ error: 'Campos obrigatórios faltando' });
    }
    try {
        const existe = await pool.query(
            'SELECT id FROM planos WHERE barbearia_id = $1 AND nome = $2',
            [barbeariaId, nome]
        );
        let result;
        if (existe.rows.length > 0) {
            result = await pool.query(
                `UPDATE planos
                 SET descricao = $1, preco = $2, cortes_por_mes = $3, prioridade = $4, ativo = true
                 WHERE barbearia_id = $5 AND nome = $6 RETURNING *`,
                [descricao || '', preco, cortes_por_mes || 1, prioridade || false, barbeariaId, nome]
            );
        } else {
            result = await pool.query(
                `INSERT INTO planos (barbearia_id, nome, descricao, preco, cortes_por_mes, prioridade)
                 VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
                [barbeariaId, nome, descricao || '', preco, cortes_por_mes || 1, prioridade || false]
            );
        }
        res.json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Corrige bug: edição de plano agora atualiza pelo ID
app.put('/api/planos/:id', authAdmin, async (req, res) => {
    const { id } = req.params;
    const { nome, descricao, preco, cortes_por_mes, prioridade, ativo } = req.body;
    try {
        const result = await pool.query(
            `UPDATE planos
             SET nome = COALESCE($1, nome),
                 descricao = COALESCE($2, descricao),
                 preco = COALESCE($3, preco),
                 cortes_por_mes = COALESCE($4, cortes_por_mes),
                 prioridade = COALESCE($5, prioridade),
                 ativo = COALESCE($6, ativo)
             WHERE id = $7 RETURNING *`,
            [nome, descricao, preco, cortes_por_mes, prioridade, ativo, id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Plano não encontrado' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.delete('/api/planos/:id', authAdmin, async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('DELETE FROM planos WHERE id = $1 RETURNING *', [id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Plano não encontrado' });
        }
        res.json({ success: true, message: 'Plano removido com sucesso' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================================
// ========== ROTAS DE BARBEARIAS (legado) =====================
// ============================================================
app.get('/api/barbearias', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM barbearias ORDER BY id');
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================================
// ========== FILA DE ESPERA (CONTADORES CORRIGIDOS) ===========
// ============================================================

// Fila detalhada: total, tempo médio REAL, próximos clientes com posição
app.get('/api/fila/:barbeariaId/detalhes', async (req, res) => {
    const { barbeariaId } = req.params;
    try {
        const isAdminReq = await verificarTokenAdmin(req);
        const tempoMedio = await getTempoMedio();
        const r = await pool.query(
            `SELECT a.id, a.cliente_id, a.cliente_nome, a.servico, a.prioridade, a.status, a.criado_em
             FROM agendamentos a
             WHERE a.barbearia_id = $1
               AND a.status IN ('aguardando', 'confirmado')
               AND a.finalizado_em IS NULL
               AND a.data_hora >= ((${AGORA})::date)
             ORDER BY a.prioridade DESC, a.data_hora ASC, a.criado_em ASC`,
            [barbeariaId]
        );
        const agora = Date.now();
        const clientes = r.rows.map((c, i) => ({
            posicao: i + 1,
            id: c.id,
            cliente_id: isAdminReq ? c.cliente_id : undefined,
            nome: isAdminReq ? c.cliente_nome : mascararNome(c.cliente_nome),
            servico: c.servico,
            prioridade: c.prioridade,
            status: c.status,
            esperaMin: Math.max(0, Math.floor((agora - new Date(c.criado_em).getTime()) / 60000)),
            tempoEstimadoMin: Math.round(i * tempoMedio + tempoMedio * 0.5)
        }));
        res.json({
            totalFila: r.rows.length,
            tempoMedio: tempoMedio,
            proximo: clientes.length > 0 ? clientes[0].nome : null,
            clientes
        });
    } catch (error) {
        console.error('❌ Erro ao carregar detalhes da fila:', error);
        res.status(500).json({ error: error.message });
    }
});

// Posição real de um cliente na fila (corrige o contador bugado)
app.get('/api/fila/:barbeariaId/posicao/:clienteId', async (req, res) => {
    const { barbeariaId, clienteId } = req.params;
    try {
        const tempoMedio = await getTempoMedio();
        const r = await pool.query(
            `SELECT a.cliente_id
             FROM agendamentos a
             WHERE a.barbearia_id = $1
               AND a.status IN ('aguardando', 'confirmado')
               AND a.finalizado_em IS NULL
               AND a.data_hora >= ((${AGORA})::date)
             ORDER BY a.prioridade DESC, a.data_hora ASC, a.criado_em ASC`,
            [barbeariaId]
        );
        const idx = r.rows.findIndex(row => row.cliente_id === parseInt(clienteId));
        let posicao = 0, tempoEstimadoSeg = 0;
        if (idx >= 0) {
            posicao = idx + 1;
            // pessoas na frente + metade de um atendimento em curso
            tempoEstimadoSeg = Math.round(((idx * tempoMedio) + tempoMedio * 0.5) * 60);
        }
        res.json({
            posicao,
            tempoEstimadoSeg,
            naFila: posicao > 0,
            totalFila: r.rows.length,
            tempoMedio
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Contagem simples da fila
app.get('/api/fila/:barbeariaId', async (req, res) => {
    const { barbeariaId } = req.params;
    try {
        const result = await pool.query(
            `SELECT COUNT(*) as total
             FROM agendamentos
             WHERE barbearia_id = $1
               AND status IN ('aguardando', 'confirmado')
               AND finalizado_em IS NULL
               AND data_hora >= ((${AGORA})::date)`,
            [barbeariaId]
        );
        res.json({ fila: parseInt(result.rows[0].total) || 0 });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Endpoint que faltava (a home chamava e dava 404): próximos da fila
app.get('/api/agendamentos/proximos/:barbeariaId', async (req, res) => {
    const { barbeariaId } = req.params;
    try {
        const isAdminReq = await verificarTokenAdmin(req);
        const tempoMedio = await getTempoMedio();
        const r = await pool.query(
            `SELECT a.id, a.cliente_id, a.cliente_nome, a.servico, a.prioridade, a.status, a.criado_em
             FROM agendamentos a
             WHERE a.barbearia_id = $1
               AND a.status IN ('aguardando', 'confirmado')
               AND a.finalizado_em IS NULL
               AND a.data_hora >= ((${AGORA})::date)
             ORDER BY a.prioridade DESC, a.data_hora ASC, a.criado_em ASC
             LIMIT 5`,
            [barbeariaId]
        );
        res.json(r.rows.map((c, i) => ({
            posicao: i + 1,
            cliente_id: isAdminReq ? c.cliente_id : undefined,
            cliente: isAdminReq ? c.cliente_nome : mascararNome(c.cliente_nome),
            cliente_nome: isAdminReq ? c.cliente_nome : mascararNome(c.cliente_nome),
            servico: c.servico,
            prioridade: c.prioridade,
            tempoMedio
        })));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================================
// ========== ROTAS DE AGENDAMENTOS ============================
// ============================================================
app.get('/api/agendamentos/cliente/:clienteId', async (req, res) => {
    const { clienteId } = req.params;
    try {
        const result = await pool.query(
            `SELECT a.*, px.status as pix_status, px.txid as pix_txid
             FROM agendamentos a
             LEFT JOIN LATERAL (
                SELECT status, txid FROM pagamentos_pix
                WHERE agendamento_id = a.id ORDER BY id DESC LIMIT 1
             ) px ON true
             WHERE a.cliente_id = $1
             ORDER BY a.data_hora DESC`,
            [clienteId]
        );
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Lista completa (admin) com filtros
app.get('/api/agendamentos/:barbeariaId', authAdmin, async (req, res) => {
    const { barbeariaId } = req.params;
    const { status, data } = req.query;
    try {
        let sql = `
            SELECT a.*, c.nome as cliente_nome_completo,
                   px.status as pix_status, px.txid as pix_txid, px.id as pix_id
            FROM agendamentos a
            LEFT JOIN clientes c ON a.cliente_id = c.id
            LEFT JOIN LATERAL (
                SELECT id, status, txid FROM pagamentos_pix
                WHERE agendamento_id = a.id ORDER BY id DESC LIMIT 1
            ) px ON true
            WHERE a.barbearia_id = $1
        `;
        const params = [barbeariaId];
        if (status && status !== 'todos') {
            params.push(status);
            sql += ` AND a.status = $${params.length}`;
        }
        if (data) {
            params.push(data);
            sql += ` AND a.data_hora::date = $${params.length}::date`;
        }
        sql += ` ORDER BY a.data_hora DESC LIMIT 500`;
        const result = await pool.query(sql, params);
        res.json(result.rows);
    } catch (error) {
        console.error('❌ Erro ao listar agendamentos:', error);
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/agendamentos', async (req, res) => {
    const {
        clienteId, clienteNome, clienteCpf, clienteTelefone,
        servico, planoId, data_hora, observacao, prioridade,
        forma_pagamento, valor
    } = req.body;

    if (!clienteNome || !servico || !data_hora) {
        return res.status(400).json({ error: 'Nome, serviço e data/hora são obrigatórios' });
    }

    const barbeariaIdInt = parseInt(req.body.barbeariaId) || 1;
    const forma = ['pix', 'cartao_loja', 'cartao_online', 'plano'].includes(forma_pagamento) ? forma_pagamento : 'pix';

    try {
        // Valida meios de pagamento antes de criar qualquer coisa
        const cfg = await getConfig();
        if (forma === 'pix' && !(cfg.pix_chave && cfg.pix_chave.trim())) {
            return res.status(400).json({ error: 'PIX não configurado pela barbearia. Escolha cartão na loja ou fale com o barbeiro.' });
        }
        let mpToken = null;
        if (forma === 'cartao_online') {
            mpToken = await getMpToken();
            if (!mpToken) {
                return res.status(400).json({ error: 'Pagamento com cartão online indisponível. Escolha outra forma.' });
            }
        }

        // Resolve o cliente
        let clienteIdInt = null;
        if (clienteId && clienteId !== 'null' && clienteId !== 'undefined' && clienteId !== '') {
            clienteIdInt = parseInt(clienteId);
            if (isNaN(clienteIdInt) || clienteIdInt <= 0) clienteIdInt = null;
        }
        if (!clienteIdInt && clienteCpf) {
            const clienteExistente = await pool.query('SELECT id FROM clientes WHERE cpf = $1', [clienteCpf]);
            if (clienteExistente.rows.length > 0) clienteIdInt = clienteExistente.rows[0].id;
        }
        if (!clienteIdInt && clienteTelefone) {
            const porTelefone = await pool.query('SELECT id FROM clientes WHERE telefone = $1', [clienteTelefone]);
            if (porTelefone.rows.length > 0) {
                clienteIdInt = porTelefone.rows[0].id;
            } else {
                try {
                    const novoCliente = await pool.query(
                        `INSERT INTO clientes (nome, telefone, cpf, email, senha)
                         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
                        [clienteNome, clienteTelefone, clienteCpf || null,
                         `walkin${String(clienteTelefone).replace(/\D/g, '')}@local.com`,
                         Buffer.from('123456').toString('base64')]
                    );
                    clienteIdInt = novoCliente.rows[0].id;
                } catch (e) {
                    const novoCliente = await pool.query(
                        `INSERT INTO clientes (nome, telefone, cpf, email, senha)
                         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
                        [clienteNome, clienteTelefone, clienteCpf || null,
                         `walkin${Date.now()}@local.com`,
                         Buffer.from('123456').toString('base64')]
                    );
                    clienteIdInt = novoCliente.rows[0].id;
                }
            }
        }

        // Valor do agendamento
        let valorFinal = parseFloat(valor) || 0;
        if (!valorFinal) {
            const servicoDb = await pool.query(
                'SELECT preco FROM servicos_avulsos WHERE nome = $1 AND barbearia_id = $2',
                [servico, barbeariaIdInt]
            );
            if (servicoDb.rows.length > 0) {
                valorFinal = parseFloat(servicoDb.rows[0].preco);
            } else if (planoId) {
                const planoDb = await pool.query('SELECT preco FROM planos WHERE id = $1', [parseInt(planoId)]);
                valorFinal = planoDb.rows[0] ? parseFloat(planoDb.rows[0].preco) : 45.00;
            } else {
                valorFinal = 45.00;
            }
        }

        // Assinatura ativa cobre o corte? (só quando o cliente pediu para usar o plano)
        let cobertoPorPlano = false;
        let planoPrioridade = false;
        if (forma === 'plano' && clienteIdInt) {
            await atualizarCicloAssinatura(clienteIdInt);
            const ass = await pool.query(
                `SELECT s.id, s.cortes_usados_mes, p.cortes_por_mes, p.prioridade
                 FROM assinaturas s JOIN planos p ON p.id = s.plano_id
                 WHERE s.cliente_id = $1 AND s.status = 'ativa'
                 ORDER BY s.id DESC LIMIT 1`,
                [clienteIdInt]
            );
            if (ass.rows[0]) {
                const a = ass.rows[0];
                if (a.cortes_por_mes === 0 || a.cortes_usados_mes < a.cortes_por_mes) {
                    cobertoPorPlano = true;
                    planoPrioridade = !!a.prioridade;
                } else {
                    return res.status(400).json({
                        error: 'Seu plano não tem mais cortes disponíveis neste mês. Escolha PIX ou cartão.'
                    });
                }
            }
        }

        const statusFinal = cobertoPorPlano ? 'confirmado' : 'aguardando';
        // Se pediu "plano" mas não foi coberto (sem assinatura ativa), cai para PIX ou cartão na loja
        const formaFinal = cobertoPorPlano
            ? 'plano'
            : (forma === 'plano' ? ((cfg.pix_chave && cfg.pix_chave.trim()) ? 'pix' : 'cartao_loja') : forma);
        const valorPago = cobertoPorPlano ? 0 : valorFinal;

        const result = await pool.query(
            `INSERT INTO agendamentos
             (barbearia_id, cliente_id, cliente_nome, cliente_cpf, cliente_telefone,
              servico, plano_id, data_hora, observacao, prioridade, valor_pago, forma_pagamento, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
             RETURNING *`,
            [
                barbeariaIdInt, clienteIdInt, clienteNome, clienteCpf || null, clienteTelefone || null,
                servico,
                planoId ? parseInt(planoId) : null,
                data_hora, observacao || null,
                cobertoPorPlano ? planoPrioridade : (prioridade || false),
                valorPago, formaFinal, statusFinal
            ]
        );

        const agendamento = result.rows[0];

        // Consome 1 corte do plano no mês
        if (cobertoPorPlano && clienteIdInt) {
            await pool.query(
                'UPDATE assinaturas SET cortes_usados_mes = cortes_usados_mes + 1 WHERE cliente_id = $1 AND status = \'ativa\'',
                [clienteIdInt]
            );
        }

        // Gera o PIX na hora — real via Mercado Pago quando configurado
        let pix = null;
        if (!cobertoPorPlano && formaFinal === 'pix') {
            const txid = `AG${agendamento.id}`;
            const existente = await pool.query('SELECT id, status FROM pagamentos_pix WHERE txid = $1', [txid]);
            if (!existente.rows[0]) {
                await pool.query(
                    `INSERT INTO pagamentos_pix (cliente_id, agendamento_id, txid, valor, status)
                     VALUES ($1, $2, $3, $4, 'pendente')`,
                    [clienteIdInt, agendamento.id, txid, valorFinal]
                );
            }
            let payerEmail = null;
            if (clienteIdInt) {
                const cli = await pool.query('SELECT email FROM clientes WHERE id = $1', [clienteIdInt]);
                payerEmail = cli.rows[0] ? cli.rows[0].email : null;
            }
            const gerado = await criarPixBarbearia({
                valor: valorFinal,
                txid,
                descricao: `Corte: ${servico}`,
                payerEmail
            });
            if (gerado.mpPaymentId) {
                await pool.query('UPDATE pagamentos_pix SET mp_payment_id = $1 WHERE txid = $2', [gerado.mpPaymentId, txid]);
            }
            pix = { txid, valor: valorFinal, ...gerado };
        }

        res.json({
            ...agendamento,
            cobertoPorPlano,
            pix,
            message: cobertoPorPlano
                ? 'Agendamento confirmado! O corte está incluído no seu plano.'
                : 'Agendamento criado com sucesso!'
        });
    } catch (error) {
        console.error('❌ Erro ao criar agendamento:', error);
        res.status(500).json({ error: 'Erro ao criar agendamento: ' + error.message });
    }
});

app.put('/api/agendamentos/:id', async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;

    try {
        const atual = await pool.query('SELECT status, cliente_id FROM agendamentos WHERE id = $1', [id]);
        if (atual.rows.length === 0) {
            return res.status(404).json({ error: 'Agendamento não encontrado' });
        }

        // Ao finalizar: pontos + corte grátis (apenas uma vez) + confirma PIX pendente
        if (status === 'done' && atual.rows[0].status !== 'done') {
            const clienteId = atual.rows[0].cliente_id;
            if (clienteId) {
                await pool.query(
                    'UPDATE clientes SET pontos = pontos + 1, total_cortes = total_cortes + 1 WHERE id = $1',
                    [clienteId]
                );
                const cliente = await pool.query('SELECT pontos FROM clientes WHERE id = $1', [clienteId]);
                if (cliente.rows[0] && cliente.rows[0].pontos % 4 === 0) {
                    await pool.query('UPDATE clientes SET cortes_gratis = cortes_gratis + 1 WHERE id = $1', [clienteId]);
                }
            }
            await pool.query(
                `UPDATE pagamentos_pix SET status = 'pago', confirmado_em = NOW()
                 WHERE agendamento_id = $1 AND status IN ('pendente', 'aguardando')`,
                [id]
            );
        }

        const result = await pool.query(
            `UPDATE agendamentos
             SET status = $1,
                 finalizado_em = CASE WHEN $2 = 'done' THEN NOW() ELSE finalizado_em END
             WHERE id = $3 RETURNING *`,
            [status, status, id]
        );

        res.json(result.rows[0]);
    } catch (error) {
        console.error('❌ Erro ao atualizar agendamento:', error);
        res.status(500).json({ error: error.message });
    }
});

app.delete('/api/agendamentos/:id', authAdmin, async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('DELETE FROM agendamentos WHERE id = $1 RETURNING *', [id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Agendamento não encontrado' });
        }
        res.json({ success: true, message: 'Agendamento removido com sucesso!' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================================
// ========== PONTOS E CORTES GRÁTIS ===========================
// ============================================================
app.post('/api/clientes/adicionar-corte', async (req, res) => {
    const { cpf } = req.body;
    if (!cpf) return res.status(400).json({ error: 'CPF é obrigatório' });

    try {
        const cliente = await pool.query(
            'SELECT id, nome, pontos, cortes_gratis FROM clientes WHERE cpf = $1', [cpf]
        );
        if (cliente.rows.length === 0) {
            return res.status(404).json({ error: 'Cliente não encontrado' });
        }

        const clienteData = cliente.rows[0];
        const novosPontos = (clienteData.pontos || 0) + 1;
        let novosCortesGratis = clienteData.cortes_gratis || 0;
        if (novosPontos % 4 === 0) novosCortesGratis += 1;

        await pool.query(
            'UPDATE clientes SET pontos = $1, cortes_gratis = $2, total_cortes = total_cortes + 1 WHERE id = $3',
            [novosPontos, novosCortesGratis, clienteData.id]
        );

        const clienteAtualizado = await pool.query(
            'SELECT id, nome, cpf, pontos, cortes_gratis, total_cortes FROM clientes WHERE id = $1',
            [clienteData.id]
        );

        res.json({ success: true, cliente: clienteAtualizado.rows[0], message: 'Corte adicionado com sucesso!' });
    } catch (error) {
        res.status(500).json({ error: 'Erro ao adicionar corte: ' + error.message });
    }
});

app.post('/api/clientes/usar-corte-gratis', async (req, res) => {
    const { cpf } = req.body;
    if (!cpf) return res.status(400).json({ error: 'CPF é obrigatório' });

    try {
        const cliente = await pool.query(
            'SELECT id, nome, cortes_gratis FROM clientes WHERE cpf = $1', [cpf]
        );
        if (cliente.rows.length === 0) {
            return res.status(404).json({ error: 'Cliente não encontrado' });
        }
        if ((cliente.rows[0].cortes_gratis || 0) <= 0) {
            return res.status(400).json({ error: 'Cliente não tem cortes grátis disponíveis' });
        }

        const novosCortesGratis = (cliente.rows[0].cortes_gratis || 0) - 1;
        await pool.query('UPDATE clientes SET cortes_gratis = $1 WHERE id = $2', [novosCortesGratis, cliente.rows[0].id]);

        res.json({
            success: true,
            message: 'Corte grátis utilizado com sucesso!',
            cortes_gratis_restantes: novosCortesGratis
        });
    } catch (error) {
        res.status(500).json({ error: 'Erro ao usar corte grátis: ' + error.message });
    }
});

// ============================================================
// ========== PIX DIRETO (PAGAMENTOS DE SERVIÇOS) ==============
// ============================================================

// Reenvia o PIX de um agendamento pendente (botão "Pagar PIX" nos Meus Cortes)
app.post('/api/pagamento/pix', async (req, res) => {
    const { agendamentoId } = req.body;
    if (!agendamentoId) return res.status(400).json({ error: 'agendamentoId é obrigatório' });

    try {
        const ag = await pool.query('SELECT * FROM agendamentos WHERE id = $1', [parseInt(agendamentoId)]);
        if (ag.rows.length === 0) return res.status(404).json({ error: 'Agendamento não encontrado' });
        const a = ag.rows[0];
        if (a.status === 'canceled' || a.status === 'done') {
            return res.status(400).json({ error: 'Este agendamento não pode ser pago' });
        }
        if (a.forma_pagamento === 'plano') {
            return res.status(400).json({ error: 'Este agendamento está incluído no plano' });
        }
        const pixJaPago = await pool.query(
            `SELECT status FROM pagamentos_pix WHERE txid = $1 AND status = 'pago'`,
            [`AG${a.id}`]
        );
        if (pixJaPago.rows.length > 0) {
            return res.status(400).json({ error: 'Este agendamento já está pago' });
        }

        const cfg = await getConfig();
        if (!cfg.pix_chave) return res.status(400).json({ error: 'PIX não configurado pela barbearia' });

        const servicoDb = await pool.query(
            'SELECT preco FROM servicos_avulsos WHERE nome = $1 AND barbearia_id = $2',
            [a.servico, a.barbearia_id]
        );
        const valor = servicoDb.rows[0] ? parseFloat(servicoDb.rows[0].preco) : 45.00;
        const txid = `AG${a.id}`;

        const existente = await pool.query('SELECT id, status FROM pagamentos_pix WHERE txid = $1', [txid]);
        if (!existente.rows[0]) {
            await pool.query(
                `INSERT INTO pagamentos_pix (cliente_id, agendamento_id, txid, valor, status)
                 VALUES ($1, $2, $3, $4, 'pendente')`,
                [a.cliente_id, a.id, txid, valor]
            );
        }

        let payerEmail = null;
        if (a.cliente_id) {
            const cli = await pool.query('SELECT email FROM clientes WHERE id = $1', [a.cliente_id]);
            payerEmail = cli.rows[0] ? cli.rows[0].email : null;
        }
        const gerado = await criarPixBarbearia({
            valor,
            txid,
            descricao: `Corte: ${a.servico}`,
            payerEmail
        });
        if (gerado.mpPaymentId) {
            await pool.query('UPDATE pagamentos_pix SET mp_payment_id = $1 WHERE txid = $2', [gerado.mpPaymentId, txid]);
        }
        res.json({ success: true, txid, valor, ...gerado });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Cliente avisa que fez o PIX. Com Mercado Pago, revalidamos
// na hora na API (confirmação real); sem Mercado Pago, marca
// como "aguardando" para a barbearia conferir no extrato.
app.post('/api/pagamento/pix/aviso', async (req, res) => {
    const { txid } = req.body;
    if (!txid) return res.status(400).json({ error: 'txid é obrigatório' });
    try {
        const r = await statusPixBarbearia(txid);
        if (!r) {
            return res.status(404).json({ success: false, error: 'Pagamento não encontrado' });
        }
        if (r.status === 'pago') {
            return res.json({ success: true, status: 'pago', message: 'Pagamento confirmado pelo Mercado Pago!' });
        }
        if (r.modo === 'mp') {
            return res.json({ success: true, status: 'pendente', modo: 'mp', message: 'Ainda não identificamos o pagamento. Assim que o banco confirmar, a tela atualiza sozinha.' });
        }
        await pool.query(
            `UPDATE pagamentos_pix SET status = 'aguardando' WHERE txid = $1 AND status = 'pendente'`,
            [txid]
        );
        res.json({ success: true, status: 'verificando', modo: 'chave', message: 'Aviso registrado! A barbearia vai conferir o pagamento.' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================================
// ========== ASSINATURAS (PIX RECORRENTE) =====================
// O cliente assina um plano; todo mês o painel gera uma
// cobrança PIX (o admin clica em "Gerar cobranças do mês" ou
// elas são geradas ao abrir o painel). O cliente paga e o
// admin confirma, ativando/renovando a assinatura.
// ============================================================
app.post('/api/assinar', async (req, res) => {
    const { clienteId, planoId, forma } = req.body;

    if (!clienteId || !planoId) {
        return res.status(400).json({ error: 'Cliente e plano são obrigatórios' });
    }

    try {
        const cliente = await pool.query('SELECT * FROM clientes WHERE id = $1', [parseInt(clienteId)]);
        if (cliente.rows.length === 0) return res.status(404).json({ error: 'Cliente não encontrado' });

        const plano = await pool.query('SELECT * FROM planos WHERE id = $1 AND ativo = true', [parseInt(planoId)]);
        if (plano.rows.length === 0) return res.status(404).json({ error: 'Plano não encontrado' });
        const planoData = plano.rows[0];

        const ja = await pool.query(
            `SELECT id FROM assinaturas WHERE cliente_id = $1 AND status IN ('ativa', 'aguardando')`,
            [parseInt(clienteId)]
        );
        if (ja.rows.length > 0) {
            return res.status(400).json({ error: 'Você já possui uma assinatura ativa. Cancele a atual antes de assinar outra.' });
        }

        const ass = await pool.query(
            `INSERT INTO assinaturas (barbearia_id, cliente_id, plano_id, status, mes_referencia)
             VALUES (1, $1, $2, 'aguardando', TO_CHAR(${AGORA}, 'YYYY-MM')) RETURNING *`,
            [parseInt(clienteId), parseInt(planoId)]
        );
        const assinatura = ass.rows[0];

        let pix = null;
        let cobranca = null;

        if (forma === 'pix') {
            const cfg = await getConfig();
            if (!cfg.pix_chave && !cfg.mp_token && !process.env.MERCADO_PAGO_ACCESS_TOKEN) {
                return res.status(400).json({ error: 'PIX não configurado pela barbearia. Ative na loja.' });
            }
            const cob = await pool.query(
                `INSERT INTO cobrancas (assinatura_id, cliente_id, plano_id, valor, vencimento, status)
                 VALUES ($1, $2, $3, $4, CURRENT_DATE, 'pendente') RETURNING *`,
                [assinatura.id, parseInt(clienteId), parseInt(planoId), planoData.preco]
            );
            cobranca = cob.rows[0];
            await pool.query('UPDATE cobrancas SET txid = $1 WHERE id = $2', [`CB${cobranca.id}`, cobranca.id]);

            const gerado = await criarPixBarbearia({
                valor: parseFloat(planoData.preco),
                txid: `CB${cobranca.id}`,
                descricao: `Assinatura: ${planoData.nome}`,
                payerEmail: cliente.rows[0].email
            });
            if (gerado.mpPaymentId) {
                await pool.query('UPDATE cobrancas SET mp_payment_id = $1 WHERE txid = $2', [gerado.mpPaymentId, `CB${cobranca.id}`]);
            }
            pix = { txid: `CB${cobranca.id}`, valor: parseFloat(planoData.preco), ...gerado };
        }

        res.json({
            success: true,
            assinatura,
            cobranca,
            pix,
            message: forma === 'pix'
                ? 'Assinatura criada! Pague o PIX para ativar.'
                : 'Assinatura registrada! Ative-a pagando na barbearia.'
        });
    } catch (error) {
        console.error('❌ Erro ao assinar plano:', error);
        res.status(500).json({ error: 'Erro ao assinar plano: ' + error.message });
    }
});

app.get('/api/assinatura/minha/:clienteId', async (req, res) => {
    const { clienteId } = req.params;
    try {
        await atualizarCicloAssinatura(parseInt(clienteId));
        const ass = await pool.query(
            `SELECT s.*, p.nome as plano_nome, p.preco as plano_preco, p.cortes_por_mes, p.prioridade
             FROM assinaturas s LEFT JOIN planos p ON p.id = s.plano_id
             WHERE s.cliente_id = $1 ORDER BY s.id DESC LIMIT 1`,
            [parseInt(clienteId)]
        );
        if (ass.rows.length === 0) return res.json({ assinatura: null, cobrancas: [] });

        const cobrancas = await pool.query(
            'SELECT * FROM cobrancas WHERE assinatura_id = $1 ORDER BY vencimento DESC, id DESC LIMIT 12',
            [ass.rows[0].id]
        );
        res.json({ assinatura: ass.rows[0], cobrancas: cobrancas.rows });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/assinatura/cancelar', async (req, res) => {
    const { clienteId } = req.body;
    if (!clienteId) return res.status(400).json({ error: 'clienteId é obrigatório' });
    try {
        const r = await pool.query(
            `UPDATE assinaturas SET status = 'cancelada'
             WHERE cliente_id = $1 AND status IN ('ativa', 'aguardando') RETURNING id`,
            [parseInt(clienteId)]
        );
        if (r.rows.length > 0) {
            await pool.query(
                `UPDATE cobrancas SET status = 'cancelada'
                 WHERE assinatura_id = ANY($1::int[]) AND status IN ('pendente', 'atrasado')`,
                [r.rows.map(row => row.id)]
            );
        }
        res.json({ success: true, message: 'Assinatura cancelada.' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// PIX de uma cobrança mensal da assinatura
app.post('/api/cobranca/:id/pix', async (req, res) => {
    const { id } = req.params;
    const { clienteId } = req.body;
    try {
        const cob = await pool.query('SELECT * FROM cobrancas WHERE id = $1', [parseInt(id)]);
        if (cob.rows.length === 0) return res.status(404).json({ error: 'Cobrança não encontrada' });
        const c = cob.rows[0];
        if (clienteId && c.cliente_id !== parseInt(clienteId)) {
            return res.status(403).json({ error: 'Cobrança de outro cliente' });
        }
        if (c.status !== 'pendente' && c.status !== 'atrasado') {
            return res.status(400).json({ error: 'Esta cobrança já foi ' + (c.status === 'pago' ? 'paga' : 'cancelada') });
        }

        const cfg = await getConfig();
        if (!cfg.pix_chave && !cfg.mp_token && !process.env.MERCADO_PAGO_ACCESS_TOKEN) {
            return res.status(400).json({ error: 'PIX não configurado pela barbearia' });
        }

        let payerEmail = null;
        if (c.cliente_id) {
            const cli = await pool.query('SELECT email FROM clientes WHERE id = $1', [c.cliente_id]);
            payerEmail = cli.rows[0] ? cli.rows[0].email : null;
        }
        const gerado = await criarPixBarbearia({
            valor: parseFloat(c.valor),
            txid: c.txid || `CB${c.id}`,
            descricao: 'Mensalidade da assinatura',
            payerEmail
        });
        if (gerado.mpPaymentId) {
            await pool.query('UPDATE cobrancas SET mp_payment_id = $1 WHERE id = $2', [gerado.mpPaymentId, c.id]);
        }
        res.json({ success: true, txid: c.txid || `CB${c.id}`, valor: parseFloat(c.valor), ...gerado });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================================
// ========== APIs DO PAINEL ADMIN =============================
// ============================================================
app.get('/api/admin/dashboard', authAdmin, async (req, res) => {
    try {
        const [geral, fila, clientes, fatServicos, fatCobrancas, servicos, pixPend, assinaturas, proximos, top] = await Promise.all([
            pool.query(`SELECT COUNT(*) as total,
                               COUNT(*) FILTER (WHERE data_hora::date = (${AGORA})::date) as hoje
                        FROM agendamentos WHERE barbearia_id = 1`),
            pool.query(`SELECT COUNT(*) as total FROM agendamentos
                        WHERE barbearia_id = 1 AND status IN ('aguardando','confirmado') AND finalizado_em IS NULL
                          AND data_hora >= ((${AGORA})::date)`),
            pool.query('SELECT COUNT(*) as total FROM clientes WHERE is_admin = false'),
            pool.query(`SELECT COALESCE(SUM(valor_pago), 0) as total FROM agendamentos
                        WHERE status = 'done' AND finalizado_em >= date_trunc('month', ${AGORA})`),
            pool.query(`SELECT COALESCE(SUM(valor), 0) as total FROM cobrancas
                        WHERE status = 'pago' AND pago_em >= date_trunc('month', ${AGORA})`),
            pool.query('SELECT COUNT(*) as total FROM servicos_avulsos WHERE ativo = true'),
            pool.query(`SELECT COUNT(*) as total FROM pagamentos_pix WHERE status IN ('pendente','aguardando')`),
            pool.query(`SELECT COUNT(*) as total FROM assinaturas WHERE status = 'ativa'`),
            pool.query(`SELECT a.*, c.nome as cliente_nome_completo FROM agendamentos a
                        LEFT JOIN clientes c ON c.id = a.cliente_id
                        WHERE a.barbearia_id = 1 AND a.status IN ('aguardando','confirmado') AND a.finalizado_em IS NULL
                          AND a.data_hora >= ((${AGORA})::date)
                        ORDER BY a.prioridade DESC, a.data_hora ASC LIMIT 6`),
            pool.query(`SELECT servico, COUNT(*) as qtd FROM agendamentos
                        WHERE barbearia_id = 1 GROUP BY servico ORDER BY qtd DESC LIMIT 5`)
        ]);

        const ultimosPix = await pool.query(
            `SELECT px.*, c.nome as cliente_nome, a.servico as agendamento_servico
             FROM pagamentos_pix px
             LEFT JOIN clientes c ON c.id = px.cliente_id
             LEFT JOIN agendamentos a ON a.id = px.agendamento_id
             ORDER BY px.id DESC LIMIT 5`
        );

        res.json({
            totalAgendamentos: parseInt(geral.rows[0].total),
            agendamentosHoje: parseInt(geral.rows[0].hoje),
            filaTotal: parseInt(fila.rows[0].total),
            totalClientes: parseInt(clientes.rows[0].total),
            faturamentoMes: parseFloat(fatServicos.rows[0].total) + parseFloat(fatCobrancas.rows[0].total),
            servicosAtivos: parseInt(servicos.rows[0].total),
            pixPendentes: parseInt(pixPend.rows[0].total),
            assinaturasAtivas: parseInt(assinaturas.rows[0].total),
            proximos: proximos.rows,
            topServicos: top.rows,
            ultimosPagamentos: ultimosPix.rows
        });
    } catch (error) {
        console.error('❌ Erro no dashboard:', error);
        res.status(500).json({ error: error.message });
    }
});

// Pagamentos PIX de serviços (confirmar / cancelar)
app.get('/api/admin/pagamentos', authAdmin, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT px.*, c.nome as cliente_nome, a.servico as agendamento_servico, a.data_hora as agendamento_data
             FROM pagamentos_pix px
             LEFT JOIN clientes c ON c.id = px.cliente_id
             LEFT JOIN agendamentos a ON a.id = px.agendamento_id
             ORDER BY CASE px.status WHEN 'pendente' THEN 0 WHEN 'aguardando' THEN 1 ELSE 2 END, px.id DESC
             LIMIT 200`
        );
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/admin/pagamentos/:id/confirmar', authAdmin, async (req, res) => {
    const { id } = req.params;
    try {
        const r = await pool.query(
            `UPDATE pagamentos_pix SET status = 'pago', confirmado_em = NOW()
             WHERE id = $1 AND status IN ('pendente','aguardando') RETURNING *`,
            [id]
        );
        if (r.rows.length === 0) return res.status(400).json({ error: 'Pagamento não encontrado ou já processado' });

        const agId = r.rows[0].agendamento_id;
        if (agId) {
            await pool.query(
                `UPDATE agendamentos SET status = 'confirmado' WHERE id = $1 AND status = 'aguardando'`,
                [agId]
            );
        }
        res.json({ success: true, message: 'Pagamento PIX confirmado!' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/admin/pagamentos/:id/cancelar', authAdmin, async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query(`UPDATE pagamentos_pix SET status = 'cancelado' WHERE id = $1`, [id]);
        res.json({ success: true, message: 'Pagamento PIX cancelado.' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Assinaturas (admin)
app.get('/api/admin/assinaturas', authAdmin, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT s.*, c.nome as cliente_nome, c.email as cliente_email, c.telefone as cliente_telefone,
                    p.nome as plano_nome, p.preco as plano_preco, p.cortes_por_mes
             FROM assinaturas s
             JOIN clientes c ON c.id = s.cliente_id
             LEFT JOIN planos p ON p.id = s.plano_id
             ORDER BY CASE s.status WHEN 'ativa' THEN 0 WHEN 'aguardando' THEN 1 ELSE 2 END, s.id DESC`
        );
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/admin/assinaturas/:id/ativar', authAdmin, async (req, res) => {
    const { id } = req.params;
    try {
        const r = await pool.query(
            `UPDATE assinaturas SET status = 'ativa', proxima_cobranca = CURRENT_DATE + 30
             WHERE id = $1 AND status = 'aguardando' RETURNING *`,
            [id]
        );
        if (r.rows.length === 0) return res.status(400).json({ error: 'Assinatura não encontrada ou já ativa' });
        res.json({ success: true, message: 'Assinatura ativada! Próxima cobrança em 30 dias.' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/admin/assinaturas/:id/cancelar', authAdmin, async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query(`UPDATE assinaturas SET status = 'cancelada' WHERE id = $1`, [id]);
        await pool.query(`UPDATE cobrancas SET status = 'cancelada' WHERE assinatura_id = $1 AND status IN ('pendente','atrasado')`, [id]);
        res.json({ success: true, message: 'Assinatura cancelada.' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Cobranças mensais (admin)
app.get('/api/admin/cobrancas', authAdmin, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT cb.*, c.nome as cliente_nome, p.nome as plano_nome
             FROM cobrancas cb
             LEFT JOIN clientes c ON c.id = cb.cliente_id
             LEFT JOIN planos p ON p.id = cb.plano_id
             ORDER BY CASE cb.status WHEN 'atrasado' THEN 0 WHEN 'pendente' THEN 1 ELSE 2 END, cb.vencimento ASC
             LIMIT 200`
        );
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Gera as cobranças PIX do mês para todas as assinaturas ativas
app.post('/api/admin/cobrancas/gerar', authAdmin, async (req, res) => {
    try {
        // marca atrasadas
        await pool.query(`UPDATE cobrancas SET status = 'atrasado' WHERE status = 'pendente' AND vencimento < CURRENT_DATE`);

        const assinaturas = await pool.query(
            `SELECT id, cliente_id, plano_id FROM assinaturas
             WHERE status = 'ativa' AND proxima_cobranca IS NOT NULL AND proxima_cobranca <= CURRENT_DATE`
        );

        let geradas = 0;
        for (const a of assinaturas.rows) {
            const pend = await pool.query(
                `SELECT id FROM cobrancas WHERE assinatura_id = $1 AND status IN ('pendente','atrasado') LIMIT 1`,
                [a.id]
            );
            if (pend.rows.length > 0) continue;

            const plano = await pool.query('SELECT preco, nome FROM planos WHERE id = $1', [a.plano_id]);
            const valor = plano.rows[0] ? parseFloat(plano.rows[0].preco) : 0;
            if (!valor) continue;

            const cob = await pool.query(
                `INSERT INTO cobrancas (assinatura_id, cliente_id, plano_id, valor, vencimento, status)
                 VALUES ($1, $2, $3, $4, (SELECT proxima_cobranca FROM assinaturas WHERE id = $1), 'pendente')
                 RETURNING id`,
                [a.id, a.cliente_id, a.plano_id, valor]
            );
            await pool.query('UPDATE cobrancas SET txid = $1 WHERE id = $2', [`CB${cob.rows[0].id}`, cob.rows[0].id]);
            await pool.query(
                `UPDATE assinaturas SET proxima_cobranca = GREATEST(proxima_cobranca, CURRENT_DATE) + INTERVAL '1 month' WHERE id = $1`,
                [a.id]
            );
            geradas++;
        }

        res.json({ success: true, geradas, message: `${geradas} cobrança(s) gerada(s) com sucesso.` });
    } catch (error) {
        console.error('❌ Erro ao gerar cobranças:', error);
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/admin/cobrancas/:id/confirmar', authAdmin, async (req, res) => {
    const r = await confirmarCobranca(parseInt(req.params.id));
    if (r.erro) return res.status(400).json({ error: r.erro });
    res.json({ success: true, message: 'Cobrança confirmada e assinatura renovada!' });
});

app.post('/api/admin/cobrancas/:id/cancelar', authAdmin, async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query(`UPDATE cobrancas SET status = 'cancelada' WHERE id = $1 AND status <> 'pago'`, [id]);
        res.json({ success: true, message: 'Cobrança cancelada.' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================================
// ========== CARTÃO ONLINE VIA MERCADO PAGO (OPCIONAL) ========
// Só funciona se o admin configurou o token no painel.
// ============================================================
app.post('/api/pagamento/checkout', async (req, res) => {
    const { clienteId, clienteNome, clienteEmail, servico, valor, descricao, agendamentoId } = req.body;

    const token = await getMpToken();
    if (!token) {
        return res.status(400).json({ success: false, error: 'Cartão online não configurado pela barbearia' });
    }

    if (!clienteId) return res.status(400).json({ success: false, error: 'ID do cliente é obrigatório' });
    const clienteIdInt = parseInt(clienteId);
    if (isNaN(clienteIdInt) || clienteIdInt <= 0) {
        return res.status(400).json({ success: false, error: 'ID do cliente inválido' });
    }
    if (!clienteEmail) return res.status(400).json({ success: false, error: 'Email do cliente é obrigatório' });
    if (!valor || isNaN(parseFloat(valor)) || parseFloat(valor) <= 0) {
        return res.status(400).json({ success: false, error: 'Valor inválido' });
    }
    if (!descricao) return res.status(400).json({ success: false, error: 'Descrição é obrigatória' });

    try {
        const cliente = await pool.query('SELECT * FROM clientes WHERE id = $1', [clienteIdInt]);
        if (cliente.rows.length === 0) return res.status(404).json({ success: false, error: 'Cliente não encontrado' });

        const clienteData = cliente.rows[0];
        const valorNumerico = parseFloat(valor);

        let agendamentoIdInt = null;
        if (agendamentoId && agendamentoId !== 'null' && agendamentoId !== 'undefined' && agendamentoId !== '') {
            agendamentoIdInt = parseInt(agendamentoId);
            if (isNaN(agendamentoIdInt) || agendamentoIdInt <= 0) agendamentoIdInt = null;
        }

        const baseUrl = process.env.BASE_URL || `https://${req.hostname}`;

        mercadopago.configure({ access_token: token });

        const preference = {
            items: [{
                id: agendamentoIdInt ? agendamentoIdInt.toString() : Date.now().toString(),
                title: descricao,
                description: servico || descricao,
                unit_price: valorNumerico,
                quantity: 1,
                currency_id: 'BRL'
            }],
            payer: {
                name: (clienteData.nome || clienteNome || 'Cliente').substring(0, 50),
                email: (clienteEmail || clienteData.email || 'cliente@email.com').substring(0, 50)
            },
            back_urls: {
                success: `${baseUrl}/sucesso.html`,
                failure: `${baseUrl}/falha.html`,
                pending: `${baseUrl}/pendente.html`
            },
            auto_return: 'approved',
            payment_methods: { installments: 1 },
            notification_url: `${baseUrl}/api/pagamento/webhook`,
            external_reference: agendamentoIdInt ? agendamentoIdInt.toString() : Date.now().toString(),
            statement_descriptor: 'EMPORIO BARBE'
        };

        const response = await mercadopago.preferences.create(preference);

        await pool.query(
            `INSERT INTO pagamentos (cliente_id, agendamento_id, mp_preference_id, valor, status, metodo)
             VALUES ($1, $2, $3, $4, 'pendente', 'cartao_online')`,
            [clienteIdInt, agendamentoIdInt, response.body.id, valorNumerico]
        );

        if (agendamentoIdInt) {
            await pool.query('UPDATE agendamentos SET pagamento_id = $1 WHERE id = $2', [response.body.id, agendamentoIdInt]);
        }

        res.json({
            success: true,
            preference_id: response.body.id,
            init_point: response.body.init_point,
            message: 'Pagamento gerado com sucesso!'
        });
    } catch (error) {
        console.error('❌ ERRO no pagamento:', error);
        res.status(500).json({ success: false, error: 'Erro ao gerar pagamento: ' + error.message });
    }
});

app.post('/api/pagamento/webhook', async (req, res) => {
    try {
        const { id, topic, type, data } = req.body || {};
        const paymentId = id || (data && data.id);
        const topico = topic || type;

        if (topico && String(topico).includes('payment') && paymentId) {
            const token = await getMpToken();
            if (token) {
                mercadopago.configure({ access_token: token });
                const payment = await mercadopago.payment.findById(paymentId);
                if (payment.body && payment.body.status === 'approved') {
                    const preferenceId = payment.body.preference_id;
                    const externalReference = payment.body.external_reference;

                    // PIX da barbearia (external_reference = txid AG*/CB*)
                    if (payment.body.payment_method_id === 'pix' && externalReference) {
                        await pool.query(
                            `UPDATE pagamentos_pix SET status = 'pago', mp_payment_id = $1, confirmado_em = NOW()
                             WHERE txid = $2 AND status IN ('pendente','aguardando')`,
                            [String(paymentId), externalReference]
                        );
                        const pg = await pool.query(
                            `SELECT agendamento_id FROM pagamentos_pix WHERE txid = $1`, [externalReference]
                        );
                        if (pg.rows[0] && pg.rows[0].agendamento_id) {
                            await pool.query(
                                `UPDATE agendamentos SET status = 'confirmado' WHERE id = $1 AND status = 'aguardando'`,
                                [pg.rows[0].agendamento_id]
                            );
                        }
                        const cb = await pool.query('SELECT id FROM cobrancas WHERE txid = $1', [externalReference]);
                        if (cb.rows[0]) await confirmarCobranca(cb.rows[0].id);
                        console.log(`✅ Webhook: PIX ${externalReference} aprovado pelo Mercado Pago`);
                        return res.sendStatus(200);
                    }

                    await pool.query(
                        `UPDATE pagamentos SET status = 'aprovado', mp_payment_id = $1 WHERE mp_preference_id = $2`,
                        [paymentId, preferenceId]
                    );
                    if (externalReference) {
                        await pool.query(
                            `UPDATE agendamentos SET status = 'confirmado' WHERE id = $1`,
                            [parseInt(externalReference)]
                        );
                    }
                }
            }
        }
        res.sendStatus(200);
    } catch (error) {
        console.error('❌ Erro no webhook:', error);
        res.sendStatus(200);
    }
});

// ============================================================
// ========== ROTAS DE PÁGINAS ================================
// ============================================================
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/cliente', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'cliente.html'));
});

app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/mercado', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'mercado.html'));
});

app.get('/cursos', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'cursos.html'));
});

app.get('/curso', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'curso.html'));
});

app.get('/aprender', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'aprender.html'));
});

app.get('/loja', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'loja.html'));
});

app.get('/loja-painel', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'loja-painel.html'));
});

app.get('/sucesso.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'sucesso.html'));
});

app.get('/falha.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'falha.html'));
});

app.get('/pendente.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'pendente.html'));
});

app.get('/offline', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'offline.html'));
});

// ========== INICIAR SERVIDOR ==========
if (require.main === module) {
    app.listen(port, async () => {
        console.log(`🚀 Servidor rodando na porta ${port}`);
        console.log(`📱 Acesse: http://localhost:${port}`);
        console.log(`👤 Área do cliente: http://localhost:${port}/cliente`);
        console.log(`🔧 Painel Admin: http://localhost:${port}/admin`);
        try {
            await initDatabase();
            console.log('✅ Sistema pronto!');
        } catch (error) {
            console.error('❌ Erro ao inicializar banco:', error);
        }
    });
}

// Exporta para a Vercel (serverless)
module.exports = app;
// Utilidades expostas para testes
module.exports.pixUtils = { gerarPixPayload, crc16, campo };

process.on('unhandledRejection', (err) => {
    console.error('❌ Erro não tratado:', err);
});

process.on('uncaughtException', (err) => {
    console.error('❌ Exceção não capturada:', err);
});

