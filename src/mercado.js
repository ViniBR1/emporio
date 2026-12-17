// ============================================================
// MARKETPLACE — Lojas, produtos, pedidos, planos e mensalidades
// Fluxo: loja se cadastra -> escolhe plano -> paga mensalidade
// via PIX (para o ADMIN) -> publica produtos -> cliente compra
// e paga via PIX DIRETO para a loja.
// ============================================================
const comum = require('./comum');
const { novoTxid, novoCodigo, slugify, sha256, tokenLoja, authLoja, criarCobrancaPix } = comum;

module.exports = function montarMercado(ctx) {
    const { app, pool, authAdmin, gerarPixComQR } = ctx;
    const verificar = comum.montarVerificadores(ctx);
    const auth = authLoja(ctx);

    // ---------- helpers ----------
    async function assinaturaAtiva(lojaId) {
        const r = await pool.query(
            `SELECT a.*, p.nome as plano_nome, p.max_produtos, p.max_cursos
             FROM assinaturas_loja a JOIN planos_loja p ON p.id = a.plano_id
             WHERE a.loja_id = $1 AND a.status = 'ativa' AND a.fim_em > NOW()
             ORDER BY a.fim_em DESC LIMIT 1`, [lojaId]
        );
        return r.rows[0] || null;
    }

    async function planoDaLoja(lojaId) {
        const r = await pool.query(
            `SELECT p.max_produtos, p.max_cursos, p.nome as plano_nome, a.status, a.fim_em
             FROM assinaturas_loja a JOIN planos_loja p ON p.id = a.plano_id
             WHERE a.loja_id = $1 ORDER BY a.fim_em DESC LIMIT 1`, [lojaId]
        );
        return r.rows[0] || null;
    }

    function txidUnico(prefixo) {
        return novoTxid(prefixo);
    }

    // ============================================================
    // ROTAS PÚBLICAS
    // ============================================================
    app.get('/api/mercado/home', async (req, res) => {
        try {
            const [lojas, produtos, cursos, planos] = await Promise.all([
                pool.query(`SELECT COUNT(DISTINCT l.id) as n FROM lojas l
                            JOIN assinaturas_loja a ON a.loja_id = l.id AND a.status='ativa' AND a.fim_em > NOW()
                            WHERE l.status='ativa'`),
                pool.query(`SELECT COUNT(*) as n FROM produtos p
                            JOIN lojas l ON l.id = p.loja_id AND l.status='ativa'
                            JOIN assinaturas_loja a ON a.loja_id = l.id AND a.status='ativa' AND a.fim_em > NOW()
                            WHERE p.ativo = true AND p.estoque > 0`),
                pool.query(`SELECT COUNT(*) as n FROM cursos WHERE publicado = true`),
                pool.query(`SELECT COUNT(*) as n FROM planos_loja WHERE ativo = true`)
            ]);
            res.json({
                lojas: +lojas.rows[0].n,
                produtos: +produtos.rows[0].n,
                cursos: +cursos.rows[0].n,
                planos: +planos.rows[0].n
            });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.get('/api/mercado/lojas', async (req, res) => {
        try {
            const r = await pool.query(`
                SELECT l.id, l.nome, l.slug, l.descricao, l.logo_url, l.capa_url, l.categoria,
                       COALESCE((SELECT COUNT(*) FROM produtos p WHERE p.loja_id = l.id AND p.ativo=true AND p.estoque > 0), 0) as total_produtos,
                       COALESCE((SELECT COUNT(*) FROM cursos c WHERE c.loja_id = l.id AND c.publicado=true), 0) as total_cursos
                FROM lojas l
                WHERE l.status = 'ativa'
                  AND EXISTS (SELECT 1 FROM assinaturas_loja a WHERE a.loja_id = l.id AND a.status='ativa' AND a.fim_em > NOW())
                ORDER BY total_produtos DESC, l.nome`);
            res.json(r.rows);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.get('/api/mercado/lojas/:slug', async (req, res) => {
        try {
            const l = await pool.query(`SELECT id, nome, slug, descricao, logo_url, capa_url, whatsapp, instagram, endereco, categoria FROM lojas WHERE slug = $1 AND status='ativa'`, [req.params.slug]);
            if (!l.rows.length) return res.status(404).json({ error: 'Loja não encontrada' });
            const loja = l.rows[0];
            const [produtos, cursos] = await Promise.all([
                pool.query(`SELECT * FROM produtos WHERE loja_id = $1 AND ativo = true AND estoque > 0 ORDER BY criado_em DESC`, [loja.id]),
                pool.query(`SELECT * FROM cursos WHERE loja_id = $1 AND publicado = true ORDER BY criado_em DESC`, [loja.id])
            ]);
            res.json({ loja, produtos: produtos.rows, cursos: cursos.rows });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.get('/api/mercado/produtos', async (req, res) => {
        try {
            const { busca, categoria, loja } = req.query;
            let sql = `
                SELECT p.id, p.loja_id, p.nome, p.descricao, p.categoria, p.preco, p.preco_promocao, p.estoque, p.imagem_url,
                       l.nome as loja_nome, l.slug as loja_slug, l.logo_url as loja_logo
                FROM produtos p
                JOIN lojas l ON l.id = p.loja_id AND l.status = 'ativa'
                WHERE p.ativo = true AND p.estoque > 0
                  AND EXISTS (SELECT 1 FROM assinaturas_loja a WHERE a.loja_id = l.id AND a.status='ativa' AND a.fim_em > NOW())`;
            const params = [];
            if (busca) { params.push(`%${busca}%`); sql += ` AND (p.nome ILIKE $${params.length} OR p.descricao ILIKE $${params.length})`; }
            if (categoria && categoria !== 'todas') { params.push(categoria); sql += ` AND p.categoria = $${params.length}`; }
            if (loja) { params.push(loja); sql += ` AND l.slug = $${params.length}`; }
            sql += ` ORDER BY p.criado_em DESC LIMIT 200`;
            const r = await pool.query(sql, params);
            res.json(r.rows);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.get('/api/mercado/categorias', async (req, res) => {
        try {
            const r = await pool.query(`
                SELECT DISTINCT p.categoria FROM produtos p
                JOIN lojas l ON l.id = p.loja_id AND l.status='ativa'
                WHERE p.ativo = true AND p.estoque > 0
                  AND EXISTS (SELECT 1 FROM assinaturas_loja a WHERE a.loja_id = l.id AND a.status='ativa' AND a.fim_em > NOW())
                ORDER BY p.categoria`);
            res.json(r.rows.map(x => x.categoria).filter(Boolean));
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // ---------- PEDIDO (cliente compra da loja) ----------
    app.post('/api/mercado/pedido', async (req, res) => {
        const { loja_id, cliente, itens } = req.body || {};
        if (!loja_id || !itens || !itens.length) return res.status(400).json({ error: 'Informe a loja e os produtos.' });
        if (!cliente || !cliente.nome || !cliente.whatsapp) return res.status(400).json({ error: 'Informe nome e WhatsApp.' });

        try {
            const loja = await pool.query('SELECT * FROM lojas WHERE id = $1 AND status = \'ativa\'', [loja_id]);
            if (!loja.rows.length) return res.status(404).json({ error: 'Loja não disponível.' });

            // valida itens, preços e estoque
            let total = 0;
            const itensValidos = [];
            for (const it of itens) {
                const p = await pool.query('SELECT * FROM produtos WHERE id = $1 AND loja_id = $2 AND ativo = true', [it.produto_id, loja_id]);
                if (!p.rows.length) continue;
                const prod = p.rows[0];
                const qtd = Math.max(1, Math.min(parseInt(it.qtd) || 1, 20));
                if (prod.estoque < qtd) return res.status(400).json({ error: `Estoque insuficiente de "${prod.nome}" (restam ${prod.estoque}).` });
                const preco = prod.preco_promocao && Number(prod.preco_promocao) > 0 ? Number(prod.preco_promocao) : Number(prod.preco);
                total += preco * qtd;
                itensValidos.push({ produto_id: prod.id, nome: prod.nome, preco, qtd });
            }
            if (!itensValidos.length) return res.status(400).json({ error: 'Nenhum produto válido no pedido.' });
            total = Math.round(total * 100) / 100;
            if (!(total > 0)) return res.status(400).json({ error: 'Total inválido.' });

            const codigo = novoCodigo('PED-');
            const txid = txidUnico('PED');

            const pedido = await pool.query(
                `INSERT INTO pedidos (codigo, loja_id, cliente_nome, cliente_email, cliente_whatsapp, total, status, txid)
                 VALUES ($1,$2,$3,$4,$5,$6,'pendente',$7) RETURNING *`,
                [codigo, loja_id, cliente.nome, cliente.email || null, cliente.whatsapp, total, txid]
            );
            for (const it of itensValidos) {
                await pool.query('INSERT INTO pedido_itens (pedido_id, produto_id, nome, preco, qtd) VALUES ($1,$2,$3,$4,$5)',
                    [pedido.rows[0].id, it.produto_id, it.nome, it.preco, it.qtd]);
            }

            // cobrança PIX — recebedor é a LOJA
            const cobranca = await criarCobrancaPix({
                receiver: loja.rows[0],
                valor: total,
                txid,
                descricao: `Pedido ${codigo} - Marketplace Empório`,
                payerEmail: cliente.email,
                gerarPixChave: gerarPixComQR
            });
            if (cobranca.mpPaymentId) {
                await pool.query('UPDATE pedidos SET mp_payment_id = $1 WHERE id = $2', [cobranca.mpPaymentId, pedido.rows[0].id]);
            }

            res.json({
                pedido: { id: pedido.rows[0].id, codigo, total, loja_nome: loja.rows[0].nome },
                pagamento: {
                    txid, modo: cobranca.modo, automatico: cobranca.automatico,
                    copiaECola: cobranca.copiaECola, qrCode: cobranca.qrCode
                }
            });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.get('/api/mercado/pedido/:codigo', async (req, res) => {
        try {
            const r = await pool.query(`
                SELECT p.*, l.nome as loja_nome, l.whatsapp as loja_whatsapp
                FROM pedidos p JOIN lojas l ON l.id = p.loja_id
                WHERE p.codigo = $1`, [req.params.codigo.toUpperCase()]);
            if (!r.rows.length) return res.status(404).json({ error: 'Pedido não encontrado' });
            const itens = await pool.query('SELECT nome, preco, qtd FROM pedido_itens WHERE pedido_id = $1', [r.rows[0].id]);
            res.json({ ...r.rows[0], itens: itens.rows });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.get('/api/mercado/pedidos', async (req, res) => {
        try {
            const email = String(req.query.email || '').trim().toLowerCase();
            if (!email) return res.status(400).json({ error: 'Informe o e-mail' });
            const r = await pool.query(`
                SELECT p.codigo, p.total, p.status, p.criado_em, p.pago_em, l.nome as loja_nome
                FROM pedidos p JOIN lojas l ON l.id = p.loja_id
                WHERE LOWER(p.cliente_email) = $1 OR LOWER(p.cliente_nome) = $2
                ORDER BY p.criado_em DESC LIMIT 50`, [email, email]);
            res.json(r.rows);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // ---------- STATUS DE PAGAMENTO (polling público) ----------
    app.get('/api/pix/status/:txid', async (req, res) => {
        try {
            const s = await verificar.statusPorTxid(req.params.txid);
            if (s.erro) return res.status(404).json(s);
            res.json({
                tipo: s.tipo, status: s.status, modo: s.modo,
                mensagem: s.mensagem || null,
                codigo: s.row ? (s.row.codigo || s.row.codigo_acesso || null) : null
            });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Cliente informa o E2E ID do comprovante (modo chave direta)
    app.post('/api/pix/e2e', async (req, res) => {
        try {
            const { txid, e2e } = req.body || {};
            const e2eLimpo = verificar.validarE2e(e2e);
            if (!e2eLimpo) return res.status(400).json({ error: 'E2E ID inválido. Copie o código do comprovante PIX (começa com E, tem cerca de 32 caracteres).' });
            const livre = await verificar.e2eDisponivel(pool, e2eLimpo);
            if (!livre) return res.status(400).json({ error: 'Este comprovante já foi usado em outro pagamento.' });

            const s = await verificar.statusPorTxid(txid);
            if (s.erro) return res.status(404).json(s);
            if (s.status === 'pago') return res.json({ status: 'pago', mensagem: 'Pagamento já confirmado.' });
            if (s.status === 'cancelado') return res.status(400).json({ error: 'Cobrança cancelada.' });

            const cfg = verificar.COBRANCAS[s.tipo];
            await pool.query(`UPDATE ${cfg.tabela} SET e2e_id = $1, status = 'verificando' WHERE id = $2`, [e2eLimpo, s.row.id]);
            res.json({
                status: 'verificando',
                mensagem: s.modo === 'mp'
                    ? 'Comprovante recebido! Validando com o Mercado Pago...'
                    : 'Comprovante recebido! A loja vai confirmar o recebimento em instantes.'
            });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // ============================================================
    // AUTENTICAÇÃO DE LOJAS
    // ============================================================
    app.post('/api/lojas/registrar', async (req, res) => {
        try {
            const { nome, email, senha, whatsapp, pix_chave, pix_nome, pix_cidade, descricao, categoria } = req.body || {};
            if (!nome || !email || !senha || !whatsapp) return res.status(400).json({ error: 'Nome, e-mail, senha e WhatsApp são obrigatórios.' });
            if (String(senha).length < 6) return res.status(400).json({ error: 'A senha deve ter pelo menos 6 caracteres.' });

            const existe = await pool.query('SELECT id FROM lojas WHERE email = $1', [String(email).toLowerCase()]);
            if (existe.rows.length) return res.status(400).json({ error: 'Já existe uma loja com este e-mail.' });

            let slug = slugify(nome);
            const slugExiste = await pool.query('SELECT id FROM lojas WHERE slug = $1', [slug]);
            if (slugExiste.rows.length) slug = `${slug}-${Date.now().toString(36)}`;

            const r = await pool.query(
                `INSERT INTO lojas (nome, slug, descricao, categoria, email, senha_hash, whatsapp, pix_chave, pix_nome, pix_cidade, status)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'ativa') RETURNING *`,
                [nome, slug, descricao || null, categoria || 'Barbearia', String(email).toLowerCase(), sha256(senha), whatsapp, pix_chave || null, pix_nome || nome, pix_cidade || 'SAO PAULO']
            );
            const loja = r.rows[0];
            res.json({ loja: { id: loja.id, nome: loja.nome, slug: loja.slug }, token: tokenLoja(loja) });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.post('/api/lojas/login', async (req, res) => {
        try {
            const { email, senha } = req.body || {};
            const r = await pool.query('SELECT * FROM lojas WHERE email = $1', [String(email || '').toLowerCase()]);
            if (!r.rows.length || r.rows[0].senha_hash !== sha256(senha || '')) {
                return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
            }
            if (r.rows[0].status === 'bloqueada') return res.status(403).json({ error: 'Loja bloqueada pelo administrador.' });
            res.json({ loja: { id: r.rows[0].id, nome: r.rows[0].nome, slug: r.rows[0].slug }, token: tokenLoja(r.rows[0]) });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // ============================================================
    // PAINEL DA LOJA (auth)
    // ============================================================
    app.get('/api/lojas/me', auth, async (req, res) => {
        try {
            const plano = await planoDaLoja(req.loja.id);
            const [nProd, nCursos, stats] = await Promise.all([
                pool.query('SELECT COUNT(*) as n FROM produtos WHERE loja_id = $1', [req.loja.id]),
                pool.query('SELECT COUNT(*) as n FROM cursos WHERE loja_id = $1', [req.loja.id]),
                pool.query(`SELECT
                    COALESCE(SUM(CASE WHEN status='pago' THEN total END),0) as receita,
                    COUNT(*) FILTER (WHERE status IN ('pendente','verificando')) as pendentes,
                    COUNT(*) FILTER (WHERE status = 'pago') as pagos
                    FROM pedidos WHERE loja_id = $1`, [req.loja.id])
            ]);
            const loja = { ...req.loja };
            delete loja.senha_hash;
            res.json({
                loja,
                plano,
                uso: { produtos: +nProd.rows[0].n, cursos: +nCursos.rows[0].n },
                stats: stats.rows[0],
                assinatura_ativa: !!(plano && plano.status === 'ativa' && plano.fim_em && new Date(plano.fim_em) > new Date())
            });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.put('/api/lojas/me', auth, async (req, res) => {
        try {
            const { nome, descricao, logo_url, capa_url, whatsapp, instagram, endereco, categoria, pix_chave, pix_nome, pix_cidade, mp_token, senha } = req.body || {};
            const campos = [];
            const vals = [];
            const add = (col, v) => { if (v !== undefined) { vals.push(v); campos.push(`${col} = $${vals.length}`); } };
            add('nome', nome); add('descricao', descricao); add('logo_url', logo_url);
            add('capa_url', capa_url); add('whatsapp', whatsapp); add('instagram', instagram);
            add('endereco', endereco); add('categoria', categoria);
            add('pix_chave', pix_chave); add('pix_nome', pix_nome); add('pix_cidade', pix_cidade);
            add('mp_token', mp_token);
            if (senha) {
                if (String(senha).length < 6) return res.status(400).json({ error: 'A senha deve ter pelo menos 6 caracteres.' });
                add('senha_hash', sha256(senha));
            }
            if (!campos.length) return res.status(400).json({ error: 'Nada para atualizar.' });
            vals.push(req.loja.id);
            await pool.query(`UPDATE lojas SET ${campos.join(', ')} WHERE id = $${vals.length}`, vals);
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // ---------- PRODUTOS ----------
    app.get('/api/lojas/me/produtos', auth, async (req, res) => {
        const r = await pool.query('SELECT * FROM produtos WHERE loja_id = $1 ORDER BY ativo DESC, criado_em DESC', [req.loja.id]);
        res.json(r.rows);
    });

    app.post('/api/lojas/me/produtos', auth, async (req, res) => {
        try {
            const { nome, descricao, categoria, preco, preco_promocao, estoque, imagem_url } = req.body || {};
            if (!nome || !(Number(preco) > 0)) return res.status(400).json({ error: 'Nome e preço são obrigatórios.' });

            const plano = await planoDaLoja(req.loja.id);
            const limite = plano ? +plano.max_produtos : 0;
            const atuais = await pool.query('SELECT COUNT(*) as n FROM produtos WHERE loja_id = $1', [req.loja.id]);
            if (+atuais.rows[0].n >= limite) {
                return res.status(400).json({ error: `Seu plano (${plano ? plano.plano_nome : 'nenhum'}) permite até ${limite} produtos. Faça upgrade do plano para cadastrar mais.` });
            }

            const r = await pool.query(
                `INSERT INTO produtos (loja_id, nome, descricao, categoria, preco, preco_promocao, estoque, imagem_url, ativo)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true) RETURNING *`,
                [req.loja.id, nome, descricao || null, categoria || 'Geral', preco,
                 (preco_promocao && Number(preco_promocao) > 0) ? preco_promocao : null,
                 Math.max(0, parseInt(estoque) || 10), imagem_url || null]
            );
            res.json(r.rows[0]);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.put('/api/lojas/me/produtos/:id', auth, async (req, res) => {
        try {
            const { nome, descricao, categoria, preco, preco_promocao, estoque, imagem_url, ativo } = req.body || {};
            const dono = await pool.query('SELECT id FROM produtos WHERE id = $1 AND loja_id = $2', [req.params.id, req.loja.id]);
            if (!dono.rows.length) return res.status(404).json({ error: 'Produto não encontrado.' });
            await pool.query(
                `UPDATE produtos SET nome=$1, descricao=$2, categoria=$3, preco=$4, preco_promocao=$5, estoque=$6, imagem_url=$7, ativo=$8 WHERE id=$9`,
                [nome, descricao || null, categoria || 'Geral', preco,
                 (preco_promocao && Number(preco_promocao) > 0) ? preco_promocao : null,
                 Math.max(0, parseInt(estoque) || 0), imagem_url || null, ativo !== false, req.params.id]
            );
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.delete('/api/lojas/me/produtos/:id', auth, async (req, res) => {
        await pool.query('DELETE FROM produtos WHERE id = $1 AND loja_id = $2', [req.params.id, req.loja.id]);
        res.json({ ok: true });
    });

    // ---------- PEDIDOS DA LOJA ----------
    app.get('/api/lojas/me/pedidos', auth, async (req, res) => {
        const r = await pool.query(`
            SELECT p.*, COALESCE(
                (SELECT json_agg(json_build_object('nome', i.nome, 'preco', i.preco, 'qtd', i.qtd))
                 FROM pedido_itens i WHERE i.pedido_id = p.id), '[]') as itens
            FROM pedidos p WHERE p.loja_id = $1 ORDER BY p.criado_em DESC LIMIT 200`, [req.loja.id]);
        res.json(r.rows);
    });

    // Loja confirma recebimento (modo chave direta: 1 clique após checar o E2E no banco)
    app.post('/api/lojas/me/pedidos/:id/confirmar', auth, async (req, res) => {
        const dono = await pool.query('SELECT id, status, e2e_id FROM pedidos WHERE id = $1 AND loja_id = $2', [req.params.id, req.loja.id]);
        if (!dono.rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
        if (dono.rows[0].status === 'verificando' && !dono.rows[0].e2e_id) {
            return res.status(400).json({ error: 'O cliente ainda não enviou o comprovante (E2E).' });
        }
        const r = await verificar.confirmarCobranca('pedido', req.params.id, 'loja');
        if (r.erro) return res.status(400).json(r);
        res.json({ ok: true, jaPago: !!r.jaPago });
    });

    app.post('/api/lojas/me/pedidos/:id/enviar', auth, async (req, res) => {
        await pool.query(`UPDATE pedidos SET status='enviado', enviado_em=NOW() WHERE id=$1 AND loja_id=$2 AND status='pago'`, [req.params.id, req.loja.id]);
        res.json({ ok: true });
    });

    app.post('/api/lojas/me/pedidos/:id/entregue', auth, async (req, res) => {
        await pool.query(`UPDATE pedidos SET status='entregue' WHERE id=$1 AND loja_id=$2 AND status IN ('pago','enviado')`, [req.params.id, req.loja.id]);
        res.json({ ok: true });
    });

    app.post('/api/lojas/me/pedidos/:id/cancelar', auth, async (req, res) => {
        await pool.query(`UPDATE pedidos SET status='cancelado' WHERE id=$1 AND loja_id=$2 AND status IN ('pendente','verificando')`, [req.params.id, req.loja.id]);
        res.json({ ok: true });
    });

    // ---------- PLANO / MENSALIDADE (loja paga o ADMIN) ----------
    app.get('/api/lojas/planos', async (req, res) => {
        const r = await pool.query('SELECT * FROM planos_loja WHERE ativo = true ORDER BY preco_mensal');
        res.json(r.rows);
    });

    app.post('/api/lojas/me/assinar', auth, async (req, res) => {
        try {
            const { plano_id } = req.body || {};
            const plano = await pool.query('SELECT * FROM planos_loja WHERE id = $1 AND ativo = true', [plano_id]);
            if (!plano.rows.length) return res.status(404).json({ error: 'Plano não encontrado.' });

            const valor = Number(plano.rows[0].preco_mensal);
            const txid = txidUnico('MEN');
            const m = await pool.query(
                `INSERT INTO mensalidades_loja (loja_id, plano_id, valor, txid, status, vencimento)
                 VALUES ($1,$2,$3,$4,'pendente', (CURRENT_DATE + INTERVAL '3 days')::date) RETURNING *`,
                [req.loja.id, plano_id, valor, txid]
            );

            const receiver = await verificar.receiverAdmin();
            const cobranca = await criarCobrancaPix({
                receiver,
                valor, txid,
                descricao: `Mensalidade ${plano.rows[0].nome} - ${req.loja.nome}`,
                payerEmail: req.loja.email,
                gerarPixChave: gerarPixComQR
            });
            if (cobranca.mpPaymentId) {
                await pool.query('UPDATE mensalidades_loja SET mp_payment_id = $1 WHERE id = $2', [cobranca.mpPaymentId, m.rows[0].id]);
            }
            res.json({
                mensalidade: { id: m.rows[0].id, valor, plano: plano.rows[0].nome },
                pagamento: { txid, modo: cobranca.modo, automatico: cobranca.automatico, copiaECola: cobranca.copiaECola, qrCode: cobranca.qrCode }
            });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.get('/api/lojas/me/mensalidades', auth, async (req, res) => {
        const r = await pool.query(`
            SELECT m.*, p.nome as plano_nome FROM mensalidades_loja m
            LEFT JOIN planos_loja p ON p.id = m.plano_id
            WHERE m.loja_id = $1 ORDER BY m.criado_em DESC`, [req.loja.id]);
        res.json(r.rows);
    });

    // ============================================================
    // ADMINISTRAÇÃO DO MARKETPLACE
    // ============================================================
    app.get('/api/admin/lojas', authAdmin, async (req, res) => {
        const r = await pool.query(`
            SELECT l.id, l.nome, l.slug, l.email, l.whatsapp, l.status, l.categoria, l.criado_em, l.pix_chave,
                   p.nome as plano_nome, a.status as plano_status, a.fim_em as plano_fim,
                   (SELECT COUNT(*) FROM produtos pr WHERE pr.loja_id = l.id) as total_produtos,
                   (SELECT COUNT(*) FROM cursos c WHERE c.loja_id = l.id) as total_cursos
            FROM lojas l
            LEFT JOIN assinaturas_loja a ON a.loja_id = l.id AND a.status = 'ativa'
            LEFT JOIN planos_loja p ON p.id = a.plano_id
            ORDER BY l.criado_em DESC`);
        res.json(r.rows);
    });

    app.post('/api/admin/lojas/:id/status', authAdmin, async (req, res) => {
        const { status } = req.body || {};
        if (!['ativa', 'bloqueada'].includes(status)) return res.status(400).json({ error: 'Status inválido.' });
        await pool.query('UPDATE lojas SET status = $1 WHERE id = $2', [status, req.params.id]);
        res.json({ ok: true });
    });

    app.get('/api/admin/pedidos', authAdmin, async (req, res) => {
        const r = await pool.query(`
            SELECT p.*, l.nome as loja_nome,
                   COALESCE((SELECT json_agg(json_build_object('nome', i.nome, 'preco', i.preco, 'qtd', i.qtd))
                    FROM pedido_itens i WHERE i.pedido_id = p.id), '[]') as itens
            FROM pedidos p JOIN lojas l ON l.id = p.loja_id
            ORDER BY p.criado_em DESC LIMIT 300`);
        res.json(r.rows);
    });

    app.post('/api/admin/pedidos/:id/confirmar', authAdmin, async (req, res) => {
        const r = await verificar.confirmarCobranca('pedido', req.params.id, 'admin');
        if (r.erro) return res.status(400).json(r);
        res.json({ ok: true });
    });

    app.post('/api/admin/pedidos/:id/cancelar', authAdmin, async (req, res) => {
        await pool.query(`UPDATE pedidos SET status='cancelado' WHERE id=$1 AND status IN ('pendente','verificando')`, [req.params.id]);
        res.json({ ok: true });
    });

    // ---------- planos de loja ----------
    app.get('/api/admin/planos-loja', authAdmin, async (req, res) => {
        const r = await pool.query('SELECT * FROM planos_loja ORDER BY preco_mensal');
        res.json(r.rows);
    });

    app.post('/api/admin/planos-loja', authAdmin, async (req, res) => {
        try {
            const { nome, descricao, preco_mensal, max_produtos, max_cursos, destaque, ativo } = req.body || {};
            if (!nome || !(Number(preco_mensal) > 0)) return res.status(400).json({ error: 'Nome e preço são obrigatórios.' });
            const r = await pool.query(
                `INSERT INTO planos_loja (nome, descricao, preco_mensal, max_produtos, max_cursos, destaque, ativo)
                 VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
                [nome, descricao || null, preco_mensal, parseInt(max_produtos) || 20, parseInt(max_cursos) || 3, !!destaque, ativo !== false]);
            res.json(r.rows[0]);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.put('/api/admin/planos-loja/:id', authAdmin, async (req, res) => {
        try {
            const { nome, descricao, preco_mensal, max_produtos, max_cursos, destaque, ativo } = req.body || {};
            await pool.query(
                `UPDATE planos_loja SET nome=$1, descricao=$2, preco_mensal=$3, max_produtos=$4, max_cursos=$5, destaque=$6, ativo=$7 WHERE id=$8`,
                [nome, descricao || null, preco_mensal, parseInt(max_produtos) || 20, parseInt(max_cursos) || 3, !!destaque, ativo !== false, req.params.id]);
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.delete('/api/admin/planos-loja/:id', authAdmin, async (req, res) => {
        try {
            await pool.query('DELETE FROM planos_loja WHERE id = $1', [req.params.id]);
            res.json({ ok: true });
        } catch (e) {
            // plano em uso: apenas desativa
            await pool.query('UPDATE planos_loja SET ativo = false WHERE id = $1', [req.params.id]);
            res.json({ ok: true, aviso: 'Plano em uso por lojas — foi desativado em vez de excluído.' });
        }
    });

    // ---------- mensalidades ----------
    app.get('/api/admin/mensalidades', authAdmin, async (req, res) => {
        const r = await pool.query(`
            SELECT m.*, l.nome as loja_nome, p.nome as plano_nome
            FROM mensalidades_loja m
            JOIN lojas l ON l.id = m.loja_id
            LEFT JOIN planos_loja p ON p.id = m.plano_id
            ORDER BY m.criado_em DESC LIMIT 300`);
        res.json(r.rows);
    });

    app.post('/api/admin/mensalidades/gerar', authAdmin, async (req, res) => {
        try {
            const { loja_id } = req.body || {};
            const loja = await pool.query('SELECT * FROM lojas WHERE id = $1', [loja_id]);
            if (!loja.rows.length) return res.status(404).json({ error: 'Loja não encontrada.' });
            const assin = await pool.query(
                `SELECT a.*, p.nome as plano_nome, p.preco_mensal FROM assinaturas_loja a
                 JOIN planos_loja p ON p.id = a.plano_id
                 WHERE a.loja_id = $1 ORDER BY a.fim_em DESC LIMIT 1`, [loja_id]);
            if (!assin.rows.length) return res.status(400).json({ error: 'A loja não tem plano. Ela precisa assinar um plano no painel dela.' });
            const a = assin.rows[0];
            const txid = txidUnico('MEN');
            const m = await pool.query(
                `INSERT INTO mensalidades_loja (loja_id, plano_id, valor, txid, status, vencimento, assinatura_id)
                 VALUES ($1,$2,$3,$4,'pendente',(CURRENT_DATE + INTERVAL '3 days')::date,$5) RETURNING *`,
                [loja_id, a.plano_id, a.preco_mensal, txid, a.id]);
            const receiver = await verificar.receiverAdmin();
            const cobranca = await criarCobrancaPix({
                receiver, valor: Number(a.preco_mensal), txid,
                descricao: `Mensalidade ${a.plano_nome} - ${loja.rows[0].nome}`,
                payerEmail: loja.rows[0].email, gerarPixChave: gerarPixComQR
            });
            if (cobranca.mpPaymentId) {
                await pool.query('UPDATE mensalidades_loja SET mp_payment_id = $1 WHERE id = $2', [cobranca.mpPaymentId, m.rows[0].id]);
            }
            res.json({ ok: true, mensalidade: m.rows[0], pagamento: { txid, copiaECola: cobranca.copiaECola, qrCode: cobranca.qrCode, modo: cobranca.modo } });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.post('/api/admin/mensalidades/:id/confirmar', authAdmin, async (req, res) => {
        const r = await verificar.confirmarCobranca('mensalidade', req.params.id, 'admin');
        if (r.erro) return res.status(400).json(r);
        res.json({ ok: true });
    });

    app.post('/api/admin/mensalidades/:id/cancelar', authAdmin, async (req, res) => {
        await pool.query(`UPDATE mensalidades_loja SET status='cancelada' WHERE id=$1 AND status IN ('pendente','verificando')`, [req.params.id]);
        res.json({ ok: true });
    });

    // ---------- produtos (moderação) ----------
    app.get('/api/admin/produtos', authAdmin, async (req, res) => {
        const r = await pool.query(`
            SELECT p.*, l.nome as loja_nome, l.slug as loja_slug FROM produtos p
            JOIN lojas l ON l.id = p.loja_id ORDER BY p.criado_em DESC LIMIT 300`);
        res.json(r.rows);
    });

    app.post('/api/admin/produtos/:id/toggle', authAdmin, async (req, res) => {
        await pool.query('UPDATE produtos SET ativo = NOT ativo WHERE id = $1', [req.params.id]);
        res.json({ ok: true });
    });

    // ---------- dashboard marketplace ----------
    app.get('/api/admin/dashboard/marketplace', authAdmin, async (req, res) => {
        try {
            const q = async (sql) => (await pool.query(sql)).rows[0];
            const [lojas, pedidos, receitaMen, cursos, insc] = await Promise.all([
                q(`SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE status='ativa') as ativas FROM lojas`),
                q(`SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE status='pago') as pagos, COALESCE(SUM(total) FILTER (WHERE status='pago'),0) as volume FROM pedidos`),
                q(`SELECT COALESCE(SUM(valor) FILTER (WHERE status='pago'),0) as total, COUNT(*) FILTER (WHERE status IN ('pendente','verificando')) as pendentes FROM mensalidades_loja`),
                q(`SELECT COUNT(*) as total FROM cursos`),
                q(`SELECT COUNT(*) as total, COALESCE(SUM(valor) FILTER (WHERE status='pago'),0) as receita FROM curso_inscricoes`)
            ]);
            res.json({
                lojas: { total: +lojas.total, ativas: +lojas.ativas },
                pedidos: { total: +pedidos.total, pagos: +pedidos.pagos, volume: +pedidos.volume },
                mensalidades: { total: +receitaMen.total, pendentes: +receitaMen.pendentes },
                cursos: { total: +cursos.total },
                inscricoes: { total: +insc.total, receita: +insc.receita }
            });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    return { assinaturaAtiva, planoDaLoja };
};
