// ============================================================
// CURSOS — Plataforma de ensino com aulas gravadas (YouTube)
// e ao vivo (link/YouTube Live + chat em tempo real).
// Admin cria cursos oficiais; lojas criam os seus (se o plano
// permitir). Aluno se inscreve e paga via PIX.
// ============================================================
const comum = require('./comum');
const { novoTxid, novoCodigo, slugify, authLoja, criarCobrancaPix } = comum;

module.exports = function montarCursos(ctx) {
    const { app, pool, authAdmin, gerarPixComQR } = ctx;
    const verificar = comum.montarVerificadores(ctx);
    const auth = authLoja(ctx);

    // ---------- helpers ----------
    async function planoDaLoja(lojaId) {
        const r = await pool.query(
            `SELECT p.max_cursos, p.nome as plano_nome, a.status, a.fim_em
             FROM assinaturas_loja a JOIN planos_loja p ON p.id = a.plano_id
             WHERE a.loja_id = $1 ORDER BY a.fim_em DESC LIMIT 1`, [lojaId]
        );
        return r.rows[0] || null;
    }

    async function donoCursoAdmin(cursoId) {
        const r = await pool.query(`SELECT * FROM cursos WHERE id = $1 AND criador_tipo = 'admin'`, [cursoId]);
        return r.rows[0] || null;
    }
    async function donoCursoLoja(cursoId, lojaId) {
        const r = await pool.query(`SELECT * FROM cursos WHERE id = $1 AND loja_id = $2`, [cursoId, lojaId]);
        return r.rows[0] || null;
    }

    async function estruturaCurso(cursoId) {
        const modulos = await pool.query(
            `SELECT * FROM curso_modulos WHERE curso_id = $1 ORDER BY ordem, id`, [cursoId]);
        const aulas = await pool.query(
            `SELECT * FROM curso_aulas WHERE curso_id = $1 ORDER BY ordem, id`, [cursoId]);
        return { modulos: modulos.rows, aulas: aulas.rows };
    }

    // ============================================================
    // CATÁLOGO PÚBLICO
    // ============================================================
    app.get('/api/cursos', async (req, res) => {
        try {
            const { busca, origem } = req.query; // origem: plataforma | lojas
            let sql = `
                SELECT c.id, c.titulo, c.slug, c.descricao, c.capa_url, c.preco, c.nivel,
                       c.carga_horaria, c.professor, c.criador_tipo, c.loja_id,
                       l.nome as loja_nome, l.slug as loja_slug, l.logo_url as loja_logo,
                       (SELECT COUNT(*) FROM curso_aulas a WHERE a.curso_id = c.id) as total_aulas,
                       (SELECT COUNT(*) FROM curso_inscricoes i WHERE i.curso_id = c.id AND i.status='pago') as total_alunos
                FROM cursos c LEFT JOIN lojas l ON l.id = c.loja_id
                WHERE c.publicado = true`;
            const params = [];
            if (busca) { params.push(`%${busca}%`); sql += ` AND (c.titulo ILIKE $${params.length} OR c.descricao ILIKE $${params.length})`; }
            if (origem === 'plataforma') sql += ` AND c.criador_tipo = 'admin'`;
            if (origem === 'lojas') sql += ` AND c.criador_tipo = 'loja'`;
            sql += ` ORDER BY c.criado_em DESC LIMIT 100`;
            const r = await pool.query(sql, params);
            res.json(r.rows);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.get('/api/cursos/:slug', async (req, res) => {
        try {
            const c = await pool.query(`
                SELECT c.*, l.nome as loja_nome, l.slug as loja_slug, l.logo_url as loja_logo,
                       (SELECT COUNT(*) FROM curso_inscricoes i WHERE i.curso_id = c.id AND i.status='pago') as total_alunos
                FROM cursos c LEFT JOIN lojas l ON l.id = c.loja_id
                WHERE c.slug = $1 AND c.publicado = true`, [req.params.slug]);
            if (!c.rows.length) return res.status(404).json({ error: 'Curso não encontrado' });
            const est = await estruturaCurso(c.rows[0].id);
            // esconde URLs das aulas de quem não comprou
            const aulasPublicas = est.aulas.map(a => ({
                id: a.id, titulo: a.titulo, tipo: a.tipo, duracao_min: a.duracao_min,
                ao_vivo_em: a.ao_vivo_em, ao_vivo_status: a.ao_vivo_status, ordem: a.ordem
            }));
            res.json({ curso: c.rows[0], modulos: est.modulos, aulas: aulasPublicas });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // ---------- INSCRIÇÃO (com pagamento PIX) ----------
    app.post('/api/cursos/:id/inscricao', async (req, res) => {
        try {
            const { aluno } = req.body || {};
            if (!aluno || !aluno.nome || !aluno.email || !aluno.whatsapp) {
                return res.status(400).json({ error: 'Informe nome, e-mail e WhatsApp.' });
            }
            const c = await pool.query(`SELECT * FROM cursos WHERE id = $1 AND publicado = true`, [req.params.id]);
            if (!c.rows.length) return res.status(404).json({ error: 'Curso não encontrado.' });
            const curso = c.rows[0];

            // já é aluno?
            const ja = await pool.query(
                `SELECT codigo_acesso FROM curso_inscricoes WHERE curso_id = $1 AND LOWER(aluno_email) = $2 AND status = 'pago'`,
                [curso.id, String(aluno.email).toLowerCase()]);
            if (ja.rows.length) {
                return res.json({ jaInscrito: true, codigo_acesso: ja.rows[0].codigo_acesso });
            }

            const valor = Number(curso.preco);
            const codigoAcesso = novoCodigo('', 8);
            const txid = novoTxid('CUR');

            const ins = await pool.query(
                `INSERT INTO curso_inscricoes (curso_id, aluno_nome, aluno_email, aluno_whatsapp, codigo_acesso, valor, status, txid)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
                [curso.id, aluno.nome, String(aluno.email).toLowerCase(), aluno.whatsapp, codigoAcesso, valor,
                 valor > 0 ? 'pendente' : 'pago', valor > 0 ? txid : null]
            );

            if (valor <= 0) {
                return res.json({
                    gratuito: true,
                    codigo_acesso: codigoAcesso,
                    mensagem: 'Inscrição confirmada! Curso gratuito.'
                });
            }

            const receiver = await verificar.receiverDaInscricao({ criador_tipo: curso.criador_tipo, loja_id: curso.loja_id });
            const cobranca = await criarCobrancaPix({
                receiver, valor, txid,
                descricao: `Curso ${curso.titulo} - Inscrição`,
                payerEmail: aluno.email,
                gerarPixChave: gerarPixComQR
            });
            if (cobranca.mpPaymentId) {
                await pool.query('UPDATE curso_inscricoes SET mp_payment_id = $1 WHERE id = $2', [cobranca.mpPaymentId, ins.rows[0].id]);
            }
            res.json({
                inscricao: { id: ins.rows[0].id, valor, codigo_acesso: codigoAcesso },
                pagamento: {
                    txid, modo: cobranca.modo, automatico: cobranca.automatico,
                    copiaECola: cobranca.copiaECola, qrCode: cobranca.qrCode
                }
            });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // ============================================================
    // ÁREA DO ALUNO
    // ============================================================
    app.post('/api/aluno/login', async (req, res) => {
        try {
            const { email, codigo } = req.body || {};
            if (!email || !codigo) return res.status(400).json({ error: 'Informe e-mail e código de acesso.' });
            const val = await pool.query(
                `SELECT i.id FROM curso_inscricoes i
                 WHERE LOWER(i.aluno_email) = $1 AND i.codigo_acesso = $2 AND i.status = 'pago'`,
                [String(email).toLowerCase(), String(codigo).toUpperCase()]);
            if (!val.rows.length) return res.status(401).json({ error: 'E-mail ou código de acesso inválido (confira se o pagamento foi confirmado).' });

            const r = await pool.query(`
                SELECT i.id, i.curso_id, i.codigo_acesso, i.pago_em, i.aluno_nome,
                       c.titulo, c.slug, c.capa_url, c.professor, c.criador_tipo,
                       l.nome as loja_nome, l.logo_url as loja_logo,
                       (SELECT COUNT(*) FROM curso_aulas a WHERE a.curso_id = c.id) as total_aulas,
                       (SELECT COUNT(*) FROM aulas_vistas v WHERE v.inscricao_id = i.id) as aulas_vistas,
                       (SELECT MIN(a.ao_vivo_em) FROM curso_aulas a WHERE a.curso_id = c.id AND a.tipo='live' AND a.ao_vivo_em > NOW()) as proxima_aula_ao_vivo
                FROM curso_inscricoes i
                JOIN cursos c ON c.id = i.curso_id
                LEFT JOIN lojas l ON l.id = c.loja_id
                WHERE LOWER(i.aluno_email) = $1 AND i.status = 'pago'
                ORDER BY i.pago_em DESC`, [String(email).toLowerCase()]);
            res.json({ aluno: r.rows[0] ? r.rows[0].aluno_nome : 'Aluno', inscricoes: r.rows });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.get('/api/aluno/inscricao/:id', async (req, res) => {
        try {
            const { email, codigo } = req.query;
            const val = await pool.query(
                `SELECT i.*, c.titulo FROM curso_inscricoes i JOIN cursos c ON c.id = i.curso_id
                 WHERE i.id = $1 AND LOWER(i.aluno_email) = $2 AND i.codigo_acesso = $3 AND i.status = 'pago'`,
                [req.params.id, String(email || '').toLowerCase(), String(codigo || '').toUpperCase()]);
            if (!val.rows.length) return res.status(403).json({ error: 'Acesso negado. Verifique e-mail e código.' });
            const inscricao = val.rows[0];

            const c = await pool.query(`
                SELECT c.*, l.nome as loja_nome, l.slug as loja_slug, l.logo_url as loja_logo
                FROM cursos c LEFT JOIN lojas l ON l.id = c.loja_id WHERE c.id = $1`, [inscricao.curso_id]);
            const est = await estruturaCurso(inscricao.curso_id);
            const vistas = await pool.query('SELECT aula_id FROM aulas_vistas WHERE inscricao_id = $1', [inscricao.id]);
            const setVistas = new Set(vistas.rows.map(v => v.aula_id));
            res.json({
                curso: c.rows[0],
                modulos: est.modulos,
                aulas: est.aulas,
                vistas: [...setVistas],
                inscricao: { id: inscricao.id, codigo_acesso: inscricao.codigo_acesso, aluno_nome: inscricao.aluno_nome }
            });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.post('/api/aluno/aula-vista', async (req, res) => {
        try {
            const { inscricao_id, aula_id, email, codigo } = req.body || {};
            const val = await pool.query(
                `SELECT 1 FROM curso_inscricoes WHERE id = $1 AND LOWER(aluno_email) = $2 AND codigo_acesso = $3 AND status='pago'`,
                [inscricao_id, String(email || '').toLowerCase(), String(codigo || '').toUpperCase()]);
            if (!val.rows.length) return res.status(403).json({ error: 'Acesso negado.' });
            await pool.query(
                `INSERT INTO aulas_vistas (inscricao_id, aula_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
                [inscricao_id, aula_id]);
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // ---------- CHAT DA AULA AO VIVO ----------
    app.get('/api/cursos/aula/:id/chat', async (req, res) => {
        try {
            const after = parseInt(req.query.after) || 0;
            const r = await pool.query(
                `SELECT id, nome, mensagem, criado_em FROM aula_chat WHERE aula_id = $1 AND id > $2 ORDER BY id ASC LIMIT 100`,
                [req.params.id, after]);
            // status atual da aula (para a sala ao vivo reagir quando começa)
            const a = await pool.query('SELECT ao_vivo_status, ao_vivo_em FROM curso_aulas WHERE id = $1', [req.params.id]);
            res.json({ mensagens: r.rows, aula: a.rows[0] || null });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.post('/api/cursos/aula/:id/chat', async (req, res) => {
        try {
            const { nome, mensagem, email, codigo } = req.body || {};
            if (!nome || !mensagem) return res.status(400).json({ error: 'Nome e mensagem obrigatórios.' });
            if (String(mensagem).length > 400) return res.status(400).json({ error: 'Mensagem muito longa.' });
            const val = await pool.query(
                `SELECT 1 FROM curso_inscricoes i
                 JOIN curso_aulas a ON a.curso_id = i.curso_id
                 WHERE a.id = $1 AND LOWER(i.aluno_email) = $2 AND i.codigo_acesso = $3 AND i.status = 'pago'`,
                [req.params.id, String(email || '').toLowerCase(), String(codigo || '').toUpperCase()]);
            if (!val.rows.length) return res.status(403).json({ error: 'Somente alunos inscritos podem comentar.' });
            const r = await pool.query(
                `INSERT INTO aula_chat (aula_id, nome, mensagem) VALUES ($1,$2,$3) RETURNING id, nome, mensagem, criado_em`,
                [req.params.id, String(nome).substring(0, 60), String(mensagem).substring(0, 400)]);
            res.json(r.rows[0]);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // ============================================================
    // GESTÃO DE CURSOS — ADMIN (cursos oficiais da plataforma)
    // ============================================================
    app.get('/api/admin/cursos', authAdmin, async (req, res) => {
        const r = await pool.query(`
            SELECT c.*, l.nome as loja_nome,
                   (SELECT COUNT(*) FROM curso_inscricoes i WHERE i.curso_id = c.id AND i.status='pago') as total_alunos,
                   (SELECT COUNT(*) FROM curso_aulas a WHERE a.curso_id = c.id) as total_aulas
            FROM cursos c LEFT JOIN lojas l ON l.id = c.loja_id
            ORDER BY c.criador_tipo, c.criado_em DESC`);
        res.json(r.rows);
    });

    app.post('/api/admin/cursos', authAdmin, async (req, res) => {
        try {
            const { titulo, descricao, capa_url, preco, nivel, carga_horaria, professor, publicado } = req.body || {};
            if (!titulo) return res.status(400).json({ error: 'Título obrigatório.' });
            let slug = slugify(titulo, 150);
            const ex = await pool.query('SELECT 1 FROM cursos WHERE slug = $1', [slug]);
            if (ex.rows.length) slug = `${slug}-${Date.now().toString(36)}`;
            const r = await pool.query(
                `INSERT INTO cursos (criador_tipo, titulo, slug, descricao, capa_url, preco, nivel, carga_horaria, professor, publicado)
                 VALUES ('admin',$1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
                [titulo, slug, descricao || null, capa_url || null, Number(preco) || 0, nivel || 'Iniciante',
                 parseInt(carga_horaria) || 10, professor || 'Equipe Empório Barbe', publicado === true]);
            res.json(r.rows[0]);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.put('/api/admin/cursos/:id', authAdmin, async (req, res) => {
        try {
            const curso = await donoCursoAdmin(req.params.id);
            if (!curso) return res.status(404).json({ error: 'Curso oficial não encontrado.' });
            const { titulo, descricao, capa_url, preco, nivel, carga_horaria, professor, publicado } = req.body || {};
            await pool.query(
                `UPDATE cursos SET titulo=$1, descricao=$2, capa_url=$3, preco=$4, nivel=$5, carga_horaria=$6, professor=$7, publicado=$8 WHERE id=$9`,
                [titulo, descricao || null, capa_url || null, Number(preco) || 0, nivel || 'Iniciante',
                 parseInt(carga_horaria) || 10, professor || 'Equipe Empório Barbe', publicado === true, req.params.id]);
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.delete('/api/admin/cursos/:id', authAdmin, async (req, res) => {
        const curso = await donoCursoAdmin(req.params.id);
        if (!curso) return res.status(404).json({ error: 'Curso oficial não encontrado.' });
        await pool.query('DELETE FROM cursos WHERE id = $1', [req.params.id]);
        res.json({ ok: true });
    });

    // estrutura completa (com URLs) para o editor do admin
    app.get('/api/admin/cursos/:id/estrutura', authAdmin, async (req, res) => {
        try {
            const c = await pool.query('SELECT * FROM cursos WHERE id = $1', [req.params.id]);
            if (!c.rows.length) return res.status(404).json({ error: 'Curso não encontrado.' });
            const est = await estruturaCurso(req.params.id);
            res.json({ curso: c.rows[0], modulos: est.modulos, aulas: est.aulas });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // ---------- módulos e aulas (admin) ----------
    app.post('/api/admin/cursos/:id/modulos', authAdmin, async (req, res) => {
        try {
            const curso = await donoCursoAdmin(req.params.id);
            if (!curso) return res.status(404).json({ error: 'Curso não encontrado.' });
            const { titulo } = req.body || {};
            if (!titulo) return res.status(400).json({ error: 'Título do módulo obrigatório.' });
            const r = await pool.query(
                `INSERT INTO curso_modulos (curso_id, titulo, ordem) VALUES ($1,$2,(SELECT COALESCE(MAX(ordem),0)+1 FROM curso_modulos WHERE curso_id=$1)) RETURNING *`,
                [req.params.id, titulo]);
            res.json(r.rows[0]);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.delete('/api/admin/modulos/:id', authAdmin, async (req, res) => {
        const m = await pool.query('SELECT curso_id FROM curso_modulos WHERE id = $1', [req.params.id]);
        if (!m.rows.length) return res.status(404).json({ error: 'Módulo não encontrado.' });
        const curso = await donoCursoAdmin(m.rows[0].curso_id);
        if (!curso) return res.status(403).json({ error: 'Sem permissão.' });
        await pool.query('DELETE FROM curso_modulos WHERE id = $1', [req.params.id]);
        res.json({ ok: true });
    });

    app.post('/api/admin/aulas', authAdmin, async (req, res) => {
        try {
            const { curso_id, modulo_id, titulo, tipo, url, texto, duracao_min, ao_vivo_em, ordem } = req.body || {};
            const curso = await donoCursoAdmin(curso_id);
            if (!curso) return res.status(404).json({ error: 'Curso não encontrado.' });
            if (!titulo) return res.status(400).json({ error: 'Título da aula obrigatório.' });
            if (!['video', 'live', 'texto'].includes(tipo)) return res.status(400).json({ error: 'Tipo inválido.' });
            if (tipo !== 'texto' && !url) return res.status(400).json({ error: 'Informe o link (YouTube) da aula.' });
            const r = await pool.query(
                `INSERT INTO curso_aulas (curso_id, modulo_id, titulo, tipo, url, texto, duracao_min, ao_vivo_em, ordem)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
                [curso_id, modulo_id || null, titulo, tipo, url || null, texto || null,
                 parseInt(duracao_min) || 10, ao_vivo_em ? new Date(ao_vivo_em) : null,
                 parseInt(ordem) || 99]);
            res.json(r.rows[0]);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.put('/api/admin/aulas/:id', authAdmin, async (req, res) => {
        try {
            const a = await pool.query('SELECT * FROM curso_aulas WHERE id = $1', [req.params.id]);
            if (!a.rows.length) return res.status(404).json({ error: 'Aula não encontrada.' });
            const curso = await donoCursoAdmin(a.rows[0].curso_id);
            if (!curso) return res.status(403).json({ error: 'Sem permissão.' });
            const { titulo, tipo, url, texto, duracao_min, ao_vivo_em, ordem, ao_vivo_status } = req.body || {};
            await pool.query(
                `UPDATE curso_aulas SET titulo=$1, tipo=$2, url=$3, texto=$4, duracao_min=$5, ao_vivo_em=$6, ordem=$7, ao_vivo_status=$8 WHERE id=$9`,
                [titulo, tipo || 'video', url || null, texto || null, parseInt(duracao_min) || 10,
                 ao_vivo_em ? new Date(ao_vivo_em) : null, parseInt(ordem) || 99, ao_vivo_status || 'agendada', req.params.id]);
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.delete('/api/admin/aulas/:id', authAdmin, async (req, res) => {
        const a = await pool.query('SELECT curso_id FROM curso_aulas WHERE id = $1', [req.params.id]);
        if (!a.rows.length) return res.status(404).json({ error: 'Aula não encontrada.' });
        const curso = await donoCursoAdmin(a.rows[0].curso_id);
        if (!curso) return res.status(403).json({ error: 'Sem permissão.' });
        await pool.query('DELETE FROM curso_aulas WHERE id = $1', [req.params.id]);
        res.json({ ok: true });
    });

    // Iniciar / encerrar transmissão ao vivo (admin)
    app.post('/api/admin/aulas/:id/live', authAdmin, async (req, res) => {
        try {
            const { status } = req.body || {};
            if (!['agendada', 'ao_vivo', 'encerrada'].includes(status)) return res.status(400).json({ error: 'Status inválido.' });
            const a = await pool.query('SELECT curso_id FROM curso_aulas WHERE id = $1', [req.params.id]);
            if (!a.rows.length) return res.status(404).json({ error: 'Aula não encontrada.' });
            const curso = await donoCursoAdmin(a.rows[0].curso_id);
            if (!curso) return res.status(403).json({ error: 'Sem permissão.' });
            await pool.query('UPDATE curso_aulas SET ao_vivo_status = $1 WHERE id = $2', [status, req.params.id]);
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // inscrições (admin)
    app.get('/api/admin/inscricoes', authAdmin, async (req, res) => {
        const r = await pool.query(`
            SELECT i.*, c.titulo as curso_titulo, c.criador_tipo, l.nome as loja_nome
            FROM curso_inscricoes i
            JOIN cursos c ON c.id = i.curso_id
            LEFT JOIN lojas l ON l.id = c.loja_id
            ORDER BY i.criado_em DESC LIMIT 300`);
        res.json(r.rows);
    });

    app.post('/api/admin/inscricoes/:id/confirmar', authAdmin, async (req, res) => {
        const r = await verificar.confirmarCobranca('inscricao', req.params.id, 'admin');
        if (r.erro) return res.status(400).json(r);
        res.json({ ok: true });
    });

    app.post('/api/admin/inscricoes/:id/cancelar', authAdmin, async (req, res) => {
        await pool.query(`UPDATE curso_inscricoes SET status='cancelado' WHERE id=$1 AND status IN ('pendente','verificando')`, [req.params.id]);
        res.json({ ok: true });
    });

    // ============================================================
    // GESTÃO DE CURSOS — LOJA (cursos próprios, se o plano permitir)
    // ============================================================
    app.get('/api/lojas/me/cursos', auth, async (req, res) => {
        const r = await pool.query(`
            SELECT c.*, (SELECT COUNT(*) FROM curso_inscricoes i WHERE i.curso_id = c.id AND i.status='pago') as total_alunos,
                   (SELECT COUNT(*) FROM curso_aulas a WHERE a.curso_id = c.id) as total_aulas
            FROM cursos c WHERE c.loja_id = $1 ORDER BY c.criado_em DESC`, [req.loja.id]);
        res.json(r.rows);
    });

    app.post('/api/lojas/me/cursos', auth, async (req, res) => {
        try {
            const { titulo, descricao, capa_url, preco, nivel, carga_horaria, professor, publicado } = req.body || {};
            if (!titulo) return res.status(400).json({ error: 'Título obrigatório.' });

            const plano = await planoDaLoja(req.loja.id);
            const limite = plano ? +plano.max_cursos : 0;
            const atuais = await pool.query('SELECT COUNT(*) as n FROM cursos WHERE loja_id = $1', [req.loja.id]);
            if (+atuais.rows[0].n >= limite) {
                return res.status(400).json({ error: `Seu plano (${plano ? plano.plano_nome : 'nenhum'}) permite até ${limite} cursos. Faça upgrade para criar mais.` });
            }

            let slug = slugify(titulo, 150);
            const ex = await pool.query('SELECT 1 FROM cursos WHERE slug = $1', [slug]);
            if (ex.rows.length) slug = `${slug}-${Date.now().toString(36)}`;
            const r = await pool.query(
                `INSERT INTO cursos (criador_tipo, loja_id, titulo, slug, descricao, capa_url, preco, nivel, carga_horaria, professor, publicado)
                 VALUES ('loja',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
                [req.loja.id, titulo, slug, descricao || null, capa_url || null, Number(preco) || 0,
                 nivel || 'Iniciante', parseInt(carga_horaria) || 10, professor || req.loja.nome, publicado === true]);
            res.json(r.rows[0]);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.put('/api/lojas/me/cursos/:id', auth, async (req, res) => {
        try {
            const curso = await donoCursoLoja(req.params.id, req.loja.id);
            if (!curso) return res.status(404).json({ error: 'Curso não encontrado.' });
            const { titulo, descricao, capa_url, preco, nivel, carga_horaria, professor, publicado } = req.body || {};
            await pool.query(
                `UPDATE cursos SET titulo=$1, descricao=$2, capa_url=$3, preco=$4, nivel=$5, carga_horaria=$6, professor=$7, publicado=$8 WHERE id=$9`,
                [titulo, descricao || null, capa_url || null, Number(preco) || 0, nivel || 'Iniciante',
                 parseInt(carga_horaria) || 10, professor || req.loja.nome, publicado === true, req.params.id]);
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.delete('/api/lojas/me/cursos/:id', auth, async (req, res) => {
        const curso = await donoCursoLoja(req.params.id, req.loja.id);
        if (!curso) return res.status(404).json({ error: 'Curso não encontrado.' });
        await pool.query('DELETE FROM cursos WHERE id = $1', [req.params.id]);
        res.json({ ok: true });
    });

    app.get('/api/lojas/me/cursos/:id/estrutura', auth, async (req, res) => {
        const curso = await donoCursoLoja(req.params.id, req.loja.id);
        if (!curso) return res.status(404).json({ error: 'Curso não encontrado.' });
        const est = await estruturaCurso(curso.id);
        res.json({ curso, modulos: est.modulos, aulas: est.aulas });
    });

    app.post('/api/lojas/me/cursos/:id/modulos', auth, async (req, res) => {
        try {
            const curso = await donoCursoLoja(req.params.id, req.loja.id);
            if (!curso) return res.status(404).json({ error: 'Curso não encontrado.' });
            const { titulo } = req.body || {};
            if (!titulo) return res.status(400).json({ error: 'Título do módulo obrigatório.' });
            const r = await pool.query(
                `INSERT INTO curso_modulos (curso_id, titulo, ordem) VALUES ($1,$2,(SELECT COALESCE(MAX(ordem),0)+1 FROM curso_modulos WHERE curso_id=$1)) RETURNING *`,
                [curso.id, titulo]);
            res.json(r.rows[0]);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.delete('/api/lojas/me/modulos/:id', auth, async (req, res) => {
        const m = await pool.query('SELECT curso_id FROM curso_modulos WHERE id = $1', [req.params.id]);
        if (!m.rows.length) return res.status(404).json({ error: 'Módulo não encontrado.' });
        const curso = await donoCursoLoja(m.rows[0].curso_id, req.loja.id);
        if (!curso) return res.status(403).json({ error: 'Sem permissão.' });
        await pool.query('DELETE FROM curso_modulos WHERE id = $1', [req.params.id]);
        res.json({ ok: true });
    });

    app.post('/api/lojas/me/aulas', auth, async (req, res) => {
        try {
            const { curso_id, modulo_id, titulo, tipo, url, texto, duracao_min, ao_vivo_em, ordem } = req.body || {};
            const curso = await donoCursoLoja(curso_id, req.loja.id);
            if (!curso) return res.status(404).json({ error: 'Curso não encontrado.' });
            if (!titulo) return res.status(400).json({ error: 'Título da aula obrigatório.' });
            if (!['video', 'live', 'texto'].includes(tipo)) return res.status(400).json({ error: 'Tipo inválido.' });
            if (tipo !== 'texto' && !url) return res.status(400).json({ error: 'Informe o link (YouTube) da aula.' });
            const r = await pool.query(
                `INSERT INTO curso_aulas (curso_id, modulo_id, titulo, tipo, url, texto, duracao_min, ao_vivo_em, ordem)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
                [curso_id, modulo_id || null, titulo, tipo, url || null, texto || null,
                 parseInt(duracao_min) || 10, ao_vivo_em ? new Date(ao_vivo_em) : null, parseInt(ordem) || 99]);
            res.json(r.rows[0]);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.put('/api/lojas/me/aulas/:id', auth, async (req, res) => {
        try {
            const a = await pool.query('SELECT * FROM curso_aulas WHERE id = $1', [req.params.id]);
            if (!a.rows.length) return res.status(404).json({ error: 'Aula não encontrada.' });
            const curso = await donoCursoLoja(a.rows[0].curso_id, req.loja.id);
            if (!curso) return res.status(403).json({ error: 'Sem permissão.' });
            const { titulo, tipo, url, texto, duracao_min, ao_vivo_em, ordem, ao_vivo_status } = req.body || {};
            await pool.query(
                `UPDATE curso_aulas SET titulo=$1, tipo=$2, url=$3, texto=$4, duracao_min=$5, ao_vivo_em=$6, ordem=$7, ao_vivo_status=$8 WHERE id=$9`,
                [titulo, tipo || 'video', url || null, texto || null, parseInt(duracao_min) || 10,
                 ao_vivo_em ? new Date(ao_vivo_em) : null, parseInt(ordem) || 99, ao_vivo_status || 'agendada', req.params.id]);
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.delete('/api/lojas/me/aulas/:id', auth, async (req, res) => {
        const a = await pool.query('SELECT curso_id FROM curso_aulas WHERE id = $1', [req.params.id]);
        if (!a.rows.length) return res.status(404).json({ error: 'Aula não encontrada.' });
        const curso = await donoCursoLoja(a.rows[0].curso_id, req.loja.id);
        if (!curso) return res.status(403).json({ error: 'Sem permissão.' });
        await pool.query('DELETE FROM curso_aulas WHERE id = $1', [req.params.id]);
        res.json({ ok: true });
    });

    app.post('/api/lojas/me/aulas/:id/live', auth, async (req, res) => {
        try {
            const { status } = req.body || {};
            if (!['agendada', 'ao_vivo', 'encerrada'].includes(status)) return res.status(400).json({ error: 'Status inválido.' });
            const a = await pool.query('SELECT curso_id FROM curso_aulas WHERE id = $1', [req.params.id]);
            if (!a.rows.length) return res.status(404).json({ error: 'Aula não encontrada.' });
            const curso = await donoCursoLoja(a.rows[0].curso_id, req.loja.id);
            if (!curso) return res.status(403).json({ error: 'Sem permissão.' });
            await pool.query('UPDATE curso_aulas SET ao_vivo_status = $1 WHERE id = $2', [status, req.params.id]);
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // inscrições dos cursos da loja
    app.get('/api/lojas/me/inscricoes', auth, async (req, res) => {
        const r = await pool.query(`
            SELECT i.*, c.titulo as curso_titulo
            FROM curso_inscricoes i JOIN cursos c ON c.id = i.curso_id
            WHERE c.loja_id = $1 ORDER BY i.criado_em DESC LIMIT 200`, [req.loja.id]);
        res.json(r.rows);
    });

    app.post('/api/lojas/me/inscricoes/:id/confirmar', auth, async (req, res) => {
        try {
            const dono = await pool.query(
                `SELECT i.id FROM curso_inscricoes i JOIN cursos c ON c.id = i.curso_id
                 WHERE i.id = $1 AND c.loja_id = $2`, [req.params.id, req.loja.id]);
            if (!dono.rows.length) return res.status(404).json({ error: 'Inscrição não encontrada.' });
            const r = await verificar.confirmarCobranca('inscricao', req.params.id, 'loja');
            if (r.erro) return res.status(400).json(r);
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.post('/api/lojas/me/inscricoes/:id/cancelar', auth, async (req, res) => {
        await pool.query(
            `UPDATE curso_inscricoes i SET status='cancelado'
             FROM cursos c WHERE c.id = i.curso_id AND i.id = $1 AND c.loja_id = $2 AND i.status IN ('pendente','verificando')`,
            [req.params.id, req.loja.id]);
        res.json({ ok: true });
    });
};
