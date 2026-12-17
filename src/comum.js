// ============================================================
// NÚCLEO COMPARTILHADO — Pagamentos PIX, auth de lojas, utils
// ============================================================
const crypto = require('crypto');
const axios = require('axios');

const MP_API = 'https://api.mercadopago.com/v1';

function sha256(txt) {
    return crypto.createHash('sha256').update(String(txt)).digest('hex');
}

// Gera txid único alfanumérico (máx 25 chars, padrão BR Code)
function novoTxid(prefixo) {
    const t = Date.now().toString(36).toUpperCase();
    const r = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `${prefixo}${t}${r}`.substring(0, 25);
}

// Código curto legível (pedidos / acesso a cursos)
function novoCodigo(prefixo, len = 6) {
    const alfabeto = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = '';
    for (let i = 0; i < len; i++) s += alfabeto[crypto.randomInt(0, alfabeto.length)];
    return `${prefixo}${s}`;
}

function slugify(str, len = 120) {
    return String(str || '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')
        .substring(0, len) || `item-${Date.now().toString(36)}`;
}

// ============================================================
// AUTENTICAÇÃO DE LOJAS
// token = base64("id:senha_hash")
// ============================================================
function tokenLoja(loja) {
    return Buffer.from(`${loja.id}:${loja.senha_hash}`).toString('base64');
}

function authLoja(ctx) {
    return (req, res, next) => {
        try {
            const token = (req.headers.authorization || '').replace('Bearer ', '');
            if (!token) return res.status(401).json({ error: 'Faça login como loja.' });
            const [id, hash] = Buffer.from(token, 'base64').toString('utf8').split(':');
            ctx.pool.query('SELECT * FROM lojas WHERE id = $1 AND senha_hash = $2', [id, hash])
                .then(r => {
                    if (!r.rows.length) return res.status(401).json({ error: 'Sessão inválida. Faça login novamente.' });
                    if (r.rows[0].status === 'bloqueada') return res.status(403).json({ error: 'Loja bloqueada pelo administrador.' });
                    req.loja = r.rows[0];
                    next();
                })
                .catch(() => res.status(401).json({ error: 'Sessão inválida.' }));
        } catch (e) {
            return res.status(401).json({ error: 'Sessão inválida.' });
        }
    };
}

// ============================================================
// COBRANÇA PIX — dois modos
// 1) MERCADO PAGO (validação AUTOMÁTICA real): se o recebedor
//    tem mp_token, cria cobrança PIX pela API e o sistema
//    consulta o pagamento até o banco confirmar ("approved").
// 2) CHAVE DIRETA: gera BR Code com a chave PIX do recebedor.
//    O cliente paga direto na conta dele e informa o E2E ID
//    do comprovante; o recebedor confirma com 1 clique.
// ============================================================
async function criarCobrancaPix({ receiver, valor, txid, descricao, payerEmail, gerarPixChave }) {
    valor = Number(valor);
    if (!(valor > 0)) throw new Error('Valor inválido para cobrança.');

    const mpToken = (receiver.mp_token || '').trim();

    if (mpToken) {
        try {
            const resp = await axios.post(`${MP_API}/payments`, {
                transaction_amount: Number(valor.toFixed(2)),
                description: String(descricao || 'Pagamento').substring(0, 200),
                payment_method_id: 'pix',
                external_reference: txid,
                date_of_expiration: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
                payer: { email: payerEmail || 'cliente@emporiobarbe.com' }
            }, {
                headers: {
                    Authorization: `Bearer ${mpToken}`,
                    'X-Idempotency-Key': txid,
                    'Content-Type': 'application/json'
                },
                timeout: 15000
            });
            const td = resp.data && resp.data.point_of_interaction && resp.data.point_of_interaction.transaction_data;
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
            console.error('Aviso: Mercado Pago falhou, usando chave PIX direta:', e.response ? e.response.status : e.message);
        }
    }

    // Fallback / modo chave direta
    const chave = String(receiver.pix_chave || '').trim();
    if (!chave) {
        throw new Error('Este recebedor ainda não configurou PIX (chave ou Mercado Pago).');
    }
    const dados = await gerarPixChave({
        chave,
        nome: receiver.pix_nome || receiver.nome || 'RECEBEDOR',
        cidade: receiver.pix_cidade || 'BRASIL',
        valor,
        txid
    });
    return { modo: 'chave', automatico: false, copiaECola: dados.copiaECola, qrCode: dados.qrCode, mpPaymentId: null };
}

// Consulta pagamento no Mercado Pago (validação automática real)
async function consultarMpPayment(mpToken, mpPaymentId) {
    try {
        const resp = await axios.get(`${MP_API}/payments/${mpPaymentId}`, {
            headers: { Authorization: `Bearer ${mpToken}` },
            timeout: 10000
        });
        return resp.data || {};
    } catch (e) {
        return { error: true, message: e.message };
    }
}

// ============================================================
// VALIDAÇÃO DE E2E ID (comprovante PIX)
// Formato real do Banco Central: inicia com E + caracteres
// alfanuméricos (tamanho varia por banco, ~20 a 44)
// ============================================================
function validarE2e(e2e) {
    const limpo = String(e2e || '').replace(/\s/g, '').toUpperCase();
    if (!/^E[0-9A-Z-]{18,43}$/.test(limpo)) return null;
    return limpo;
}

// Garante que o E2E não foi reutilizado em nenhuma cobrança do sistema
async function e2eDisponivel(pool, e2e) {
    const checks = [
        pool.query('SELECT 1 FROM pedidos WHERE e2e_id = $1', [e2e]),
        pool.query('SELECT 1 FROM curso_inscricoes WHERE e2e_id = $1', [e2e]),
        pool.query('SELECT 1 FROM mensalidades_loja WHERE e2e_id = $1', [e2e])
    ];
    const results = await Promise.all(checks.map(p => p.catch(() => ({ rows: [] }))));
    return results.every(r => !r.rows || r.rows.length === 0);
}

// ============================================================
// STATUS DE COBRANÇA + AUTOCONFIRMAÇÃO
// ============================================================
function montarVerificadores(ctx) {
    const { pool, getConfig } = ctx;

    // Recebedores por tipo
    async function receiverDoPedido(row) {
        const l = await pool.query('SELECT nome, pix_chave, pix_nome, pix_cidade, mp_token FROM lojas WHERE id = $1', [row.loja_id]);
        return l.rows[0] || {};
    }
    async function receiverDaInscricao(row) {
        if (row.criador_tipo === 'loja' && row.loja_id) {
            const l = await pool.query('SELECT nome, pix_chave, pix_nome, pix_cidade, mp_token FROM lojas WHERE id = $1', [row.loja_id]);
            return l.rows[0] || {};
        }
        const cfg = await getConfig();
        return {
            nome: cfg.barbearia_nome || 'EMPORIO BARBE',
            pix_chave: cfg.pix_chave, pix_nome: cfg.pix_nome, pix_cidade: cfg.pix_cidade,
            mp_token: cfg.mp_token
        };
    }
    async function receiverAdmin() {
        const cfg = await getConfig();
        return {
            nome: cfg.barbearia_nome || 'EMPORIO BARBE',
            pix_chave: cfg.pix_chave, pix_nome: cfg.pix_nome, pix_cidade: cfg.pix_cidade,
            mp_token: cfg.mp_token
        };
    }

    // Efeitos colaterais ao confirmar pagamento
    async function efeitoPedidoPago(pedido) {
        const itens = await pool.query('SELECT produto_id, qtd FROM pedido_itens WHERE pedido_id = $1 AND produto_id IS NOT NULL', [pedido.id]);
        for (const it of itens.rows) {
            await pool.query('UPDATE produtos SET estoque = GREATEST(0, estoque - $1) WHERE id = $2', [it.qtd, it.produto_id]);
        }
    }
    async function efeitoMensalidadePago(m) {
        // cria/estende assinatura da loja (+30 dias)
        if (!m.plano_id) return;
        const atual = await pool.query(
            `SELECT * FROM assinaturas_loja WHERE loja_id = $1 AND plano_id = $2 AND status = 'ativa' AND fim_em > NOW() ORDER BY fim_em DESC LIMIT 1`,
            [m.loja_id, m.plano_id]
        );
        if (atual.rows.length) {
            await pool.query(`UPDATE assinaturas_loja SET fim_em = fim_em + INTERVAL '30 days' WHERE id = $1`, [atual.rows[0].id]);
            await pool.query(`UPDATE mensalidades_loja SET assinatura_id = $1 WHERE id = $2`, [atual.rows[0].id, m.id]);
        } else {
            const nova = await pool.query(
                `INSERT INTO assinaturas_loja (loja_id, plano_id, status, inicio_em, fim_em)
                 VALUES ($1, $2, 'ativa', NOW(), NOW() + INTERVAL '30 days') RETURNING id`,
                [m.loja_id, m.plano_id]
            );
            await pool.query(`UPDATE mensalidades_loja SET assinatura_id = $1 WHERE id = $2`, [nova.rows[0].id, m.id]);
        }
    }
    const efeitoInscricaoPago = async () => { /* acesso liberado pelo status */ };

    const COBRANCAS = {
        pedido: {
            tabela: 'pedidos', pk: 'id', txidCol: 'txid',
            receiver: receiverDoPedido, efeito: efeitoPedidoPago,
            msgPago: 'Pedido confirmado! A loja já foi avisada.'
        },
        inscricao: {
            tabela: 'curso_inscricoes', pk: 'id', txidCol: 'txid',
            receiver: receiverDaInscricao, efeito: efeitoInscricaoPago,
            msgPago: 'Inscrição confirmada! Bons estudos.'
        },
        mensalidade: {
            tabela: 'mensalidades_loja', pk: 'id', txidCol: 'txid',
            receiver: receiverAdmin, efeito: efeitoMensalidadePago,
            msgPago: 'Mensalidade confirmada! Sua loja está ativa.'
        }
    };

    // Confirma cobrança (idempotente) e aplica efeito
    async function confirmarCobranca(tipo, id, fonte) {
        const cfg = COBRANCAS[tipo];
        if (!cfg) throw new Error('Tipo de cobrança inválido');
        const r = await pool.query(`SELECT * FROM ${cfg.tabela} WHERE ${cfg.pk} = $1`, [id]);
        if (!r.rows.length) return { erro: 'Cobrança não encontrada' };
        const row = r.rows[0];
        if (row.status === 'pago') return { ok: true, jaPago: true, row };
        if (['cancelado', 'cancelada'].includes(row.status)) return { erro: 'Cobrança cancelada' };
        await pool.query(`UPDATE ${cfg.tabela} SET status = 'pago', pago_em = NOW() WHERE ${cfg.pk} = $1`, [id]);
        await cfg.efeito(row);
        console.log(`✅ Cobrança ${tipo} #${id} confirmada (${fonte})`);
        return { ok: true, row };
    }

    // Consulta status por txid; se for MP e ainda pendente, consulta o MP
    // (VALIDAÇÃO AUTOMÁTICA REAL: só confirma quando o banco
    // aprova de verdade via Mercado Pago).
    // Modo chave direta (sem MP): o pagamento cai direto na
    // conta do recebedor, mas o sistema não consegue enxergar
    // o extrato do banco — o cliente envia o comprovante E2E
    // e o recebedor confirma no painel. NUNCA confirmamos
    // sozinho sem validação real.
    async function statusPorTxid(txid, tipoForcado) {
        const tipos = tipoForcado ? [tipoForcado] : Object.keys(COBRANCAS);
        for (const tipo of tipos) {
            const cfg = COBRANCAS[tipo];
            const r = await pool.query(`SELECT * FROM ${cfg.tabela} WHERE ${cfg.txidCol} = $1`, [txid]).catch(() => ({ rows: [] }));
            if (!r.rows.length) continue;
            const row = r.rows[0];
            if (row.mp_payment_id && ['pendente', 'verificando'].includes(row.status)) {
                const receiver = await cfg.receiver(row);
                const mpToken = ((receiver && receiver.mp_token) || '').trim();
                if (mpToken) {
                    const mp = await consultarMpPayment(mpToken, row.mp_payment_id);
                    if (mp.status === 'approved') {
                        await confirmarCobranca(tipo, row[cfg.pk], 'mercado-pago-automatico');
                        const r2 = await pool.query(`SELECT * FROM ${cfg.tabela} WHERE ${cfg.txidCol} = $1`, [txid]);
                        return { tipo, status: 'pago', modo: 'mp', row: r2.rows[0], mensagem: cfg.msgPago };
                    }
                    if (['rejected', 'cancelled'].includes(mp.status)) {
                        await pool.query(`UPDATE ${cfg.tabela} SET status = 'cancelado' WHERE ${cfg.pk} = $1`, [row[cfg.pk]]);
                        return { tipo, status: 'cancelado', modo: 'mp' };
                    }
                }
            }
            return { tipo, status: row.status, modo: row.mp_payment_id ? 'mp' : 'chave', row };
        }
        return { erro: 'Cobrança não encontrada' };
    }

    return {
        COBRANCAS, confirmarCobranca, statusPorTxid,
        receiverAdmin, receiverDaInscricao, receiverDoPedido,
        validarE2e, e2eDisponivel
    };
}

module.exports = {
    sha256, novoTxid, novoCodigo, slugify, tokenLoja, authLoja,
    criarCobrancaPix, consultarMpPayment, validarE2e, e2eDisponivel,
    montarVerificadores
};
