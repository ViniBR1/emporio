/* ============================================================
   EMPÓRIO BARBE v3 — JS compartilhado
   Helpers de API, toast, formatação, checkout PIX com
   validação automática (polling) e comprovante E2E.
   ============================================================ */

async function api(url, opcoes = {}) {
    try {
        const r = await fetch(url, {
            headers: { 'Content-Type': 'application/json', ...(opcoes.headers || {}) },
            ...opcoes
        });
        const dado = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(dado.error || 'Erro na requisição');
        return dado;
    } catch (e) {
        throw e;
    }
}

let toastTimer = null;
function toast(msg, tipo = '') {
    let el = document.getElementById('toastGlobal');
    if (!el) {
        el = document.createElement('div');
        el.id = 'toastGlobal';
        el.className = 'toast ' + tipo;
        document.body.appendChild(el);
    }
    el.textContent = msg;
    el.className = 'toast visivel ' + tipo;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = 'toast ' + tipo; }, 4200);
}

const real = v => 'R$ ' + Number(v || 0).toFixed(2).replace('.', ',');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function dataBr(iso, comHora) {
    if (!iso) return '-';
    const d = new Date(iso);
    return d.toLocaleDateString('pt-BR', comHora ? { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' } : undefined);
}

function youtubeId(url) {
    if (!url) return null;
    const m = String(url).match(/(?:youtube\.com\/(?:watch\?v=|live\/|embed\/|shorts\/)|youtu\.be\/)([A-Za-z0-9_-]{6,})/);
    return m ? m[1] : null;
}

function inicializarRevelacao() {
    const obs = new IntersectionObserver(entradas => {
        entradas.forEach(e => { if (e.isIntersecting) { e.target.classList.add('visivel'); obs.unobserve(e.target); } });
    }, { threshold: .12 });
    document.querySelectorAll('.revelar').forEach(el => obs.observe(el));
}

function alternarMenu() {
    const nav = document.querySelector('.nav-principal');
    if (nav) nav.classList.toggle('aberto');
}

/* ============================================================
   CHECKOUT PIX — modal reutilizável (confirmação REAL)
   iniciarCheckoutPix({
     titulo, subtitulo, valor, pagamento: {txid, modo, copiaECola, qrCode},
     aoPagar: fn ao confirmar pagamento (status pago)
   })
   • modo "mp" (Mercado Pago): consultamos a API oficial —
     a tela confirma sozinha SOMENTE quando o banco aprovar
     o pagamento de verdade.
   • modo "chave" (PIX direto): o pagamento cai na conta do
     recebedor; o cliente cola o código E2E do comprovante e
     o recebedor valida. Nada de confirmação simulada.
   ============================================================ */
function iniciarCheckoutPix(cfg) {
    let fundo = document.getElementById('modalPix');
    if (fundo) fundo.remove();
    fundo = document.createElement('div');
    fundo.id = 'modalPix';
    fundo.className = 'modal-fundo aberto';
    document.body.appendChild(fundo);
    let timer = null;

    function desenhar(estado, extra) {
        const p = cfg.pagamento;
        const ehMp = p && (p.modo === 'mp' || p.automatico === true);
        const topo = `
            <div class="modal-topo">
                <h3>${esc(cfg.titulo || 'Pagamento PIX')}</h3>
                <button class="fechar-modal" onclick="document.getElementById('modalPix').remove();clearInterval(window.__pixTimer)">✕</button>
            </div>
            <p class="suave" style="font-size:.9rem;margin-bottom:.8rem">${esc(cfg.subtitulo || '')}</p>
            <div style="text-align:center;margin-bottom:.4rem">
                <span style="font-size:2.1rem;font-weight:800" class="ouro-txt">${real(cfg.valor)}</span>
            </div>`;

        if (estado === 'aguardando') {
            fundo.innerHTML = `<div class="modal">
                ${topo}
                <div class="pix-caixa">
                    <img class="pix-qr" src="${p.qrCode || ''}" alt="QR Code PIX" onerror="this.style.display='none'">
                    <button class="btn btn-bloco" onclick="copiarTextoPix('${p.copiaECola.replace(/'/g, "\\'")}')">
                        📋 Copiar código PIX
                    </button>
                </div>
                ${ehMp
                    ? `<p class="suave" style="text-align:center;font-size:.85rem;margin-top:.9rem">⏳ <span class="pulsando">Aguardando pagamento… o Mercado Pago confirma sozinho quando o banco aprovar.</span></p>`
                    : `<p class="suave" style="text-align:center;font-size:.85rem;margin-top:.9rem">⏳ <span class="pulsando">Pague pelo app do banco e cole abaixo o código do comprovante (E2E).</span></p>
                       <div class="campo" style="margin-top:.7rem">
                           <input id="e2eInput" placeholder="Ex: E123456789012345678901234567890" style="text-transform:uppercase">
                           <div class="dica">Comprovante PIX → "código E2E" / "identificador da transação".</div>
                       </div>
                       <button class="btn btn-bloco" onclick="enviarE2e('${p.txid}')">Enviar comprovante</button>`}
            </div>`;
            if (p.qrCode) {
                const img = fundo.querySelector('.pix-qr');
                if (!img.src || img.src === location.href) img.src = p.qrCode;
            }
        } else if (estado === 'verificando') {
            fundo.innerHTML = `<div class="modal">
                ${topo}
                <div class="pix-caixa">
                    <div style="font-size:2.6rem;margin-bottom:.5rem">🔍</div>
                    <h3>Verificando pagamento…</h3>
                    <p class="suave" style="font-size:.9rem;margin-top:.4rem">${esc(extra || 'Validando seu pagamento…')}</p>
                </div>
                <p class="suave" style="text-align:center;font-size:.85rem;margin-top:.9rem">⏳ <span class="pulsando">Verificando…</span></p>
            </div>`;
        } else if (estado === 'pago') {
            clearInterval(window.__pixTimer);
            fundo.innerHTML = `<div class="modal" style="text-align:center">
                <div style="width:84px;height:84px;border-radius:50%;background:rgba(46,204,113,.15);display:grid;place-items:center;margin:0 auto 1rem;font-size:2.4rem">✅</div>
                <h3>Pagamento confirmado!</h3>
                <p class="suave" style="margin:.6rem 0 1.4rem">${esc(cfg.msgPago || 'Seu pagamento foi validado com sucesso.')}</p>
                ${cfg.htmlSucesso || ''}
                <button class="btn btn-bloco" onclick="document.getElementById('modalPix').remove();${cfg.acaoFechar || ''}">${esc(cfg.textoFechar || 'Concluir')}</button>
            </div>`;
            if (cfg.aoPagar) cfg.aoPagar();
        }
    }

    window.copiarTextoPix = function (codigo) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(codigo)
                .then(() => toast('Código PIX copiado!', 'sucesso'))
                .catch(() => toast('Não deu para copiar — selecione e copie manualmente.', 'erro'));
        } else {
            toast('Não deu para copiar — selecione e copie manualmente.', 'erro');
        }
    };

    window.enviarE2e = async (txid) => {
        const input = document.getElementById('e2eInput');
        const v = (input.value || '').trim();
        if (!v) { toast('Cole o código E2E do comprovante.', 'erro'); return; }
        try {
            const r = await api('/api/pix/e2e', { method: 'POST', body: JSON.stringify({ txid, e2e: v }) });
            if (r.status === 'pago') { desenhar('pago'); return; }
            desenhar('verificando', r.mensagem);
        } catch (e) { toast(e.message, 'erro'); }
    };

    desenhar('aguardando');

    // polling: consulta o status até virar "pago"
    clearInterval(window.__pixTimer);
    window.__pixTimer = setInterval(async () => {
        try {
            const r = await api('/api/pix/status/' + cfg.pagamento.txid);
            if (r.status === 'pago') desenhar('pago');
            else if (r.status === 'cancelado') { clearInterval(window.__pixTimer); toast('Pagamento cancelado.', 'erro'); }
            else if (r.status === 'verificando') {
                const atual = fundo.querySelector('#e2eInput');
                if (!atual) desenhar('verificando', 'Comprovante em análise pelo recebedor…');
            }
        } catch (e) { /* silencioso */ }
    }, 4000);
}
