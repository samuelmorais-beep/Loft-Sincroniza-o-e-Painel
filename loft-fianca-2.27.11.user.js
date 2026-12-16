// ==UserScript==
// @name         Loft Sincronização
// @namespace    loft-sync-pulse
// @version      2.27.11
// @description  Sincronização Salesforce → CRM CredPago/Loft por contrato ou CPF, com aviso de registro duplicado.
// @author       Samuel Alves de Morais / Loft
// @match        https://*.lightning.force.com/*
// @match        https://*.salesforce.com/*
// @match        https://*.force.com/*
// @match        https://*.credpago.com/*
// @match        https://*.credpago.com.br/*
// @match        https://*.loft.com.br/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=loft.com.br
// @grant        GM_registerMenuCommand
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addValueChangeListener
// @grant        GM_listValues
// @grant        GM_deleteValue
// @grant        GM_xmlhttpRequest
// @connect      painelsincronizador.lovable.app
// @downloadURL  none
// @run-at       document-idle
// ==/UserScript==

// ===================== PARTE 1: SINCRONIZADOR =====================
(function() {
    'use strict';

    // v2.25.1: limpeza do armazenamento, no máximo uma vez por dia e só ao abrir a página (sem temporizador).
    // Cada entrega deixava uma chave "sf_claim_<id>" para sempre, e a automação retirada deixou chaves sem uso.
    function limparArmazenamento(agora) {
        if (typeof GM_listValues !== 'function' || typeof GM_deleteValue !== 'function') return 0;
        if (agora - GM_getValue('loft_sync_limpeza', 0) < 86400000) return 0;
        GM_setValue('loft_sync_limpeza', agora);
        let apagadas = 0;
        for (const k of GM_listValues()) {
            const sobra = ['loft_sync_auto_job', 'loft_sync_worker', 'loft_sync_destinos', 'loft_sync_automatizar'].includes(k);
            const disputaAntiga = k.startsWith('sf_claim_') && agora - ((GM_getValue(k, null) || {}).t || 0) > 86400000;
            if (sobra || disputaAntiga) { GM_deleteValue(k); apagadas++; }
        }
        return apagadas;
    }
    try { limparArmazenamento(Date.now()); } catch (e) {}
    // fim da limpeza

    // ---- Duplicidade: registros já publicados (local + lidos do histórico do CRM) ----
    const K_PUBLICADOS = 'loft_sync_publicados';
    const normTxtDup = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\|\s*por usuario:.*$/i, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const hojeStr = () => { const d = new Date(); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); };
    function guardarPublicado(texto, contrato, quando, usuario) {
        const n = normTxtDup(texto); if (n.length < 15) return;
        const d = new Date(quando);
        const dia = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
        const lista = GM_getValue(K_PUBLICADOS, []).filter((r) => r.dia === hojeStr() || Date.now() - r.quando < 2 * 86400000);
        if (lista.some((r) => r.n === n && Math.abs(r.quando - quando) < 60000)) return;
        lista.push({ n, contrato: String(contrato || ''), quando, dia, usuario: usuario || '' });
        GM_setValue(K_PUBLICADOS, lista.slice(-400));
    }
    // Cadastro pode ser abreviado ("Samuel Alves") e o CRM mostrar o nome completo ("Samuel Alves De Morais").
    function mesmoAnalista(crm, cadastro) {
        const a = normTxtDup(crm).split(' ').filter((w) => w.length > 2), b = normTxtDup(cadastro).split(' ').filter((w) => w.length > 2);
        if (!a.length || !b.length) return !b.length;
        const [menor, maior] = a.length <= b.length ? [a, b] : [b, a];
        return menor[0] === maior[0] && menor.every((w) => maior.includes(w));
    }
    // O CRM pode cortar textos longos ou mudar quebras de linha: compara o texto normalizado pelo início.
    function mesmoTexto(crm, enviado) {
        const a = normTxtDup(crm), b = normTxtDup(enviado);
        if (!a || !b) return false;
        if (a === b) return true;
        const n = Math.min(a.length, b.length);
        return n >= 40 && a.slice(0, n) === b.slice(0, n);
    }
    // Limita somente a cópia da CredPago; identificação e validação usam o resumo completo.
    function limitarResumoCrm(texto) {
        const corte = String(texto || '').slice(0, 1650);
        // Não deixa metade de um caractere Unicode no final do campo.
        return /[\uD800-\uDBFF]$/.test(corte) ? corte.slice(0, -1) : corte;
    }
    function buscarDuplicado(texto) {
        const n = normTxtDup(limitarResumoCrm(texto)); if (n.length < 15) return null;
        const meu = normTxtDup(GM_getValue('loft_analyst_name', ''));
        const achados = GM_getValue(K_PUBLICADOS, []).filter((r) => r.dia === hojeStr() && r.n === n && (!r.usuario || !meu || mesmoAnalista(r.usuario, meu)));
        if (!achados.length) return null;
        const r = achados.slice().sort((a, b) => b.quando - a.quando)[0];
        const comNome = achados.find((x) => x.usuario) || r;
        const comContrato = achados.find((x) => /^\d{4,}$/.test(x.contrato || '')) || r;
        const d = new Date(r.quando), p = (x) => String(x).padStart(2, '0');
        return { data: `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`, hora: `${p(d.getHours())}:${p(d.getMinutes())}`, usuario: comNome.usuario || '', contrato: /^\d{4,}$/.test(comContrato.contrato || '') ? comContrato.contrato : '', vezes: achados.length };
    }
    // Lê o histórico visível no CRM: "17/11/2026-12:18 - texto | Por usuario: Nome"
    function lerHistoricoCrm(contrato) {
        const corpo = document.body ? document.body.innerText : '';
        const re = /(\d{2})\/(\d{2})\/(\d{4})\s*-\s*(\d{2}):(\d{2})\s*-\s*([\s\S]*?)\|\s*Por usu[aá]rio:\s*([^\n]+)/gi;
        let m;
        while ((m = re.exec(corpo))) {
            const quando = new Date(+m[3], +m[2] - 1, +m[1], +m[4], +m[5]).getTime();
            guardarPublicado(m[6], contrato, quando, m[7].trim());
        }
    }

    const IS_SALESFORCE = location.hostname.includes('force.com') || location.hostname.includes('salesforce.com');
    // CRM roda na janela principal e NUNCA dentro do Salesforce ou de iframes do chat
    const IS_CRM = !IS_SALESFORCE && (window.top === window.self) && (
        location.hostname.includes('credpago.com') ||
        location.hostname.includes('credpago.com.br') ||
        location.hostname.includes('loft.com.br')
    );

    // Logo Loft oficial em Base64
    const LOFT_LOGO_B64 = 'data:image/png;base64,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';

    // Endpoint do Painel Loft Sync Monitor (CORS habilitado)
    const PAINEL_TELEMETRIA_URL = 'https://painelsincronizador.lovable.app/api/public/sync';
    // Identificador da chave deste script: 'lft_' (Chat e Voz). O script do Backoffice é gerado deste arquivo com 'lfb_'.
    const CHAVE_PREFIXO = 'lft_';
    // v2.27.2: só o script do Backoffice reporta contas vinculadas e tempo em pendente (decisão do dono); aqui fica desligado.
    const REPORTA_CONTAS = false;

    // v29: nome lido só do perfil do usuário logado; exige letras e 2+ palavras (nunca nº de caso).
    function obterNomeAnalista() {
        try {
            const cands = [];
            document.querySelectorAll('.profileTrigger img, button.branding-userProfile-button img, .userProfileCardTrigger img, [class*="userProfile"] img, .oneUserProfileCardTrigger img').forEach((el) => cands.push(el.alt, el.title));
            document.querySelectorAll('.profileTrigger, button.branding-userProfile-button, .userProfileCardTrigger, .oneUserProfileCardTrigger, .profile-card-name, .profile-link-label').forEach((el) => cands.push(el.title, el.getAttribute('aria-label'), el.textContent));
            for (let c of cands) {
                if (!c) continue;
                c = c.replace(/^(ver perfil|view profile|perfil de|usu[aá]rio|user)\s*[:\-]?\s*/i, '').replace(/\s+/g, ' ').trim();
                if (/^[A-Za-zÀ-ÿ' .-]{5,80}$/.test(c) && c.split(' ').length >= 2 && !/perfil|profile|notifica|ajuda|config/i.test(c)) { GM_setValue('loft_analyst_name', c); return c; }
            }
        } catch (e) {}
        return GM_getValue('loft_sync_nome', '') || GM_getValue('loft_analyst_name', '');
    }

    // v28: envio via GM_xmlhttpRequest (ignora o bloqueio de CSP/CORS do Salesforce),
    // com fila persistente e reenvio automático em caso de falha.
    const FILA_KEY = 'loft_telemetria_fila';
    const FILA_MAX_MS = 3 * 86400000;
    const FILA_MAX_ITENS = 600;
    function postarTelemetria(itens) {
        return new Promise((resolve) => {
            const body = JSON.stringify(itens);
            if (typeof GM_xmlhttpRequest === 'function') {
                GM_xmlhttpRequest({
                    method: 'POST', url: PAINEL_TELEMETRIA_URL, data: body,
                    headers: { 'Content-Type': 'application/json', 'X-Loft-Key': GM_getValue('loft_key', '') }, timeout: 15000,
                    onload: (r) => resolve(r.status >= 200 && r.status < 300),
                    onerror: () => resolve(false), ontimeout: () => resolve(false)
                });
            } else resolve(false);
        });
    }
    let enviandoFila = false;
    // v2.20.0: cada item da fila tem a própria marca de envio (_fid). O "aguardando" e o resultado final do mesmo
    // atendimento dividem o event_id; apagar pelo event_id descartava o resultado final que entrou na fila
    // enquanto o "aguardando" ainda estava sendo enviado.
    let seqFila = 0;
    const novoFid = () => `${Date.now().toString(36)}-${++seqFila}-${Math.random().toString(36).slice(2, 10)}`;
    async function processarFilaTelemetria() {
        if (enviandoFila) return;
        const bruta = GM_getValue(FILA_KEY, []);
        // v2.24.0: a fila também guarda o que foi captado sem chave. Fica limitada (3 dias, 600 itens) para não crescer sem fim.
        const fila = bruta.filter((item) => Date.now() - (Number(item.ocorrido_em) || Date.now()) < FILA_MAX_MS).slice(-FILA_MAX_ITENS)
            .map((item) => ({ ...item, event_id: item.event_id || crypto.randomUUID(), _fid: item._fid || novoFid() }));
        if (!fila.length) { if (bruta.length) GM_setValue(FILA_KEY, fila); return; }
        if (!GM_getValue('loft_key', '')) { if (fila.length !== bruta.length) GM_setValue(FILA_KEY, fila); return; } // sem chave pessoal: guarda e envia depois
        GM_setValue(FILA_KEY, fila);
        enviandoFila = true;
        const lote = fila.slice(0, 50);
        let ok = false;
        try {
            ok = await postarTelemetria(lote.map(({ _fid, ...item }) => item));
            if (ok) {
                const atual = GM_getValue(FILA_KEY, []);
                const enviados = new Set(lote.map((item) => item._fid));
                GM_setValue(FILA_KEY, atual.filter((item) => !enviados.has(item._fid)));
                console.log('[Loft Sync] Telemetria enviada ao painel:', lote.length);
            } else {
                console.warn('[Loft Sync] Falha ao enviar telemetria; nova tentativa em 5s.');
                setTimeout(processarFilaTelemetria, 5000);
            }
        } catch (e) {
            ok = false;
            console.warn('[Loft Sync] Entrega interrompida; fila preservada para nova tentativa.');
            setTimeout(processarFilaTelemetria, 5000);
        } finally {
            enviandoFila = false;
        }
        if (ok && GM_getValue(FILA_KEY, []).length) processarFilaTelemetria();
    }
    setInterval(processarFilaTelemetria, 30000);
    // v2.14.3: sinal de script ativo a cada 5 min (o painel mostra quem parou de enviar).
    function sinalAtivo() {
        if (!GM_getValue('loft_key', '') || typeof GM_xmlhttpRequest !== 'function') return;
        GM_xmlhttpRequest({
            method: 'GET', url: PAINEL_TELEMETRIA_URL, headers: { 'X-Loft-Key': GM_getValue('loft_key', '') }, timeout: 15000,
            // v2.24.0: o nome vem da chave. Sem ele, a aba da CredPago não reconhecia no histórico os registros do próprio analista
            // (confirmação tardia, registro manual e resumo só na CredPago). Fica em chave própria: a confirmação da gravação não muda.
            onload: (r) => { try { guardarDonoDaChave(JSON.parse(r.responseText)); } catch (e) {} }
        });
    }
    function guardarDonoDaChave(d) {
        if (!d || d.ok !== true) return;
        const nome = typeof d.analista === 'string' ? d.analista.trim().slice(0, 120) : '';
        if (nome && nome !== GM_getValue('loft_sync_nome_chave', '')) GM_setValue('loft_sync_nome_chave', nome);
    }
    setInterval(sinalAtivo, 300000);
    setTimeout(sinalAtivo, 3000);
    setTimeout(processarFilaTelemetria, 0);

    // v2.10.2: sem tela de cadastro; o painel recebe eventos apenas se já houver chave pessoal salva.
    const cadastrado = () => !!GM_getValue('loft_key', '');
    // v2.16.4: a chave pessoal é gerada no painel (login Loft) e colada aqui pelo menu do Tampermonkey.
    if (typeof GM_registerMenuCommand === 'function') GM_registerMenuCommand('Modo só monitoramento (não sincronizar): ligar/desligar', () => {
        const novo = soMonitora() ? 'sync' : 'monitor';
        GM_setValue('loft_sync_modo', novo);
        window.alert(novo === 'monitor'
            ? 'Modo só monitoramento LIGADO. O script não grava mais no CRM: você registra à mão e o painel acompanha os casos registrados e os não registrados.'
            : 'Modo só monitoramento DESLIGADO. A sincronização automática com o CRM voltou a funcionar.');
    });
    if (typeof GM_registerMenuCommand === 'function') GM_registerMenuCommand('Colar minha chave do painel', () => {
        const k = (window.prompt('Cole a chave gerada no painel (começa com ' + CHAVE_PREFIXO + '):') || '').trim();
        if (!k) return;
        if (!new RegExp('^' + CHAVE_PREFIXO + '[0-9a-f]{64}$').test(k)) { window.alert('Chave inválida para este script: ela deve começar com ' + CHAVE_PREFIXO + '. Gere e copie de novo no painel, escolhendo a sua área.'); return; }
        GM_setValue('loft_key', k);
        const guardados = GM_getValue(FILA_KEY, []).length;
        sinalAtivo(); processarFilaTelemetria();
        window.alert('Chave salva. Seus registros passam a aparecer no painel.' + (guardados ? ' ' + guardados + ' registro(s) guardado(s) sem chave estão sendo enviados agora.' : ''));
    });
    // v2.3: motivo = cpf_divergente | contrato_divergente | sem_contrato_cpf | extensao_desativada | status_nao_resolvido | duplicado
    function registrarNaoSincronizado(contrato, origem, motivo, contexto = {}) {
        enviarTelemetriaAoPainel(contrato || '', origem, 'nao_sincronizado', motivo, contexto);
    }
    // v2.11.0: botão clicado em cada pop-up, guardado por ID de entrega para acompanhar o resultado final.
    const AVISOS_KEY = 'loft_sync_avisos';
    // v2.23.0: motivos que o analista escolhe ao publicar um resumo que não será registrado na CredPago.
    const JUSTIFICATIVAS_SEM_CRM = [
        { valor: 'proprietario', label: 'É proprietário que informou os próprios dados' },
        { valor: 'nao_localizado', label: 'O número digitado do CPF/contrato não foi localizado no CRM' }
    ];
    // v2.27.4: motivo escrito pelo analista no aviso de dados divergentes. Curto e sem números longos (CPF/contrato não vão ao painel).
    function limparMotivoEscrito(v) {
        return String(v || '').replace(/\d[\d.\-\/ ]{2,}\d/g, '•••').replace(/\s+/g, ' ').trim().slice(0, 200);
    }
    function lembrarAviso(id, aviso, decisao) {
        const m = GM_getValue(AVISOS_KEY, {});
        m[id] = { aviso, decisao, t: Date.now() };
        for (const k of Object.keys(m)) if (Date.now() - (m[k].t || 0) > 86400000) delete m[k];
        GM_setValue(AVISOS_KEY, m);
    }
    // v2.15.0: metadados curtos (nº do caso, status no clique, tipo de ausência, versão) — nunca o texto do chat.
    const RELEASE_SYNC = '2.27.11';
    // v2.19.0: modo só monitoramento — o script não grava no CRM, apenas acompanha e informa o painel.
    const soMonitora = () => GM_getValue('loft_sync_modo', 'sync') === 'monitor';
    function caseIdDe(url) { const m = /\/Case\/(500[A-Za-z0-9]{12})/.exec(String(url || '')); return m ? m[1] : ''; }
    function numeroCasoDe(texto) { const m = /(?:N[uú]mero\s+do\s+caso|Caso)\s*:?\s*(\d{6,12})/i.exec(String(texto || '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`]/g, '')); return m ? m[1] : ''; }
    function tipoAusencia(texto) {
        const t = String(texto || '').replace(/[*`]/g, '').trim(); // v2.27.9: ignora marcação ("**Contrato:**")
        if (!t) return 'texto_vazio';
        if (/\b(contrato|cpf)(\s*\/\s*cpf)?\s*:\s*(n[aã]o\s+informad|n\/?a\b|-|—|$)/im.test(t)) return 'nao_informado';
        if (/\b(contrato|cpf)(\s*\/\s*cpf)?\s*:\s*\S/i.test(t)) return 'formato_nao_reconhecido';
        return 'campo_ausente';
    }
    // v2.22.0: resumo registrado só na CredPago. A aba da CredPago anota a consulta; a aba do Salesforce responde
    // se há resumo com aquele contrato. Só o indicador vai ao painel (meta.sf), nunca o texto.
    const K_SF_CONSULTAS = 'loft_sync_sf_consultas';
    // v2.24.0: a consulta vale por 8 h (antes 30 min), para ser respondida quando o analista reabrir o caso.
    const SF_CONSULTA_MS = 8 * 3600000;
    const SF_CONSULTA_ATIVA_MS = 30 * 60000;
    // v2.27.8: registro feito só na CredPago sem o número do caso no texto. A relação com o atendimento é o caso
    // aberto na tela do Salesforce citar o contrato ou o CPF da ficha (chat, campos do caso). Separadores são ignorados.
    const soDigitosJuntos = (t) => String(t || '').replace(/(\d)[.\-\/](?=\d)/g, '$1');
    const numerosValidos = (lista) => [...new Set((lista || []).map((n) => String(n || '').replace(/\D/g, '')).filter((n) => n.length >= 5))];
    // v2.27.9: o resumo colado na CredPago pode vir com marcação ("**Contrato:** 123", "[02587730](endereço do caso)").
    // A marcação é ignorada ao ler os rótulos, e o endereço do caso do Salesforce dentro do texto liga o registro ao atendimento.
    const semMarcacao = (t) => String(t || '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`]/g, '');
    function atendimentoNoRegistro(texto) {
        const id = /\/Case\/(500[A-Za-z0-9]{12})/.exec(String(texto || ''));
        const n = /(?:N[uú]mero\s+do\s+caso|Caso)\s*:?\s*(\d{6,12})/i.exec(semMarcacao(texto));
        return { caso: n ? n[1] : '', caseId: id ? id[1] : '' };
    }
    function citaNoSalesforce(visivel, numeros) {
        const v = soDigitosJuntos(visivel);
        return numerosValidos(numeros).some((n) => new RegExp('(^|\\D)' + n + '(\\D|$)').test(v));
    }
    function resumoNoSalesforce(texto, numeros, caso, casoAberto, visivel, cpfs) {
        const t = String(texto || '').replace(/[*`]/g, '');
        const alvos = (numeros || []).map((n) => String(n || '').replace(/\D/g, '')).filter((n) => n.length >= 4);
        const re = /\bContrato(?:\s*\/\s*CPF)?\s*:?\s*([\d.\-\/]{4,20})/gi;
        let m;
        while ((m = re.exec(t))) {
            if (!alvos.includes(m[1].replace(/\D/g, ''))) continue;
            const perto = t.slice(Math.max(0, m.index - 2000), m.index + 2000);
            if (/Resolu[cç][aã]o\s*:|Solicita[cç][aã]o\s*:/i.test(perto)) return 'com_resumo';
        }
        // v2.27.8: resumo do Salesforce que cita só o CPF da ficha também conta como resumo.
        const tj = soDigitosJuntos(t);
        for (const n of numerosValidos([...(numeros || []), ...(cpfs || [])])) {
            const rn = new RegExp('(^|\\D)' + n + '(?=\\D|$)', 'g');
            let x;
            while ((x = rn.exec(tj))) if (/Resolu[cç][aã]o\s*:|Solicita[cç][aã]o\s*:/i.test(tj.slice(Math.max(0, x.index - 2000), x.index + 2000))) return 'com_resumo';
        }
        if (!casoAberto) return null;
        const num = String(caso || '').replace(/^0+/, '');
        if (num.length >= 5 && new RegExp('(^|\\D)0*' + num + '(\\D|$)').test(t)) return 'sem_resumo';
        return visivel !== undefined && citaNoSalesforce(visivel, [...(numeros || []), ...(cpfs || [])]) ? 'sem_resumo' : null;
    }
    // BO-INICIO
    // v2.27.0 (Versão Backoffice): ao resolver um caso, informa se a conta estava vinculada. Mesma leitura do CredPago
    // Consulta: campo "Nome da conta" do Caso (vale o valor ou o registro ligado) e, se o Caso não mostrar o campo, o cartão
    // "Detalhes do contato" ("Nome da Conta:" e "Tipo de cliente"). Sem evidência ou com evidências que discordam, o caso
    // é "sem conta" (v2.27.1, decisão do dono: não existe "não identificado"). Só vão ao painel os códigos, nunca nomes.
    const BO_CONTA = ['accountid', 'nome da conta', 'conta', 'account name'];
    const boNorm = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\*/g, '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/:$/, '');
    function vinculoDaConta(itens, cartoes) {
        let tipo = '', fonte = '';
        const estados = new Set();
        for (const it of itens || []) {
            const r = boNorm(it.rotulo);
            if (r === 'tipo de cliente' && !tipo) tipo = boNorm(it.valor);
            if (BO_CONTA.includes(r)) estados.add(it.link || boNorm(it.valor) ? 'vinculada' : 'sem_conta');
        }
        if (estados.size) fonte = 'caso';
        for (const c of cartoes || []) {
            const t = String(c.texto || '');
            if (!/Nome da Conta\s*:/i.test(t)) continue;
            if (!tipo) tipo = boNorm((/Tipo de cliente\s*:?[ \t]*\n?[ \t]*([^\n]+)/i.exec(t) || [])[1]);
            if (fonte === 'caso') continue;
            const conta = ((/Nome da Conta\s*:[ \t]*([\s\S]*?)(?=\b(?:Email|E-mail|Telefone|Nome)\s*:|Tipo de cliente\b|$)/i.exec(t) || [])[1] || '').trim();
            estados.add(c.link || conta ? 'vinculada' : 'sem_conta');
            fonte = 'contato';
        }
        const unico = estados.size === 1;
        return { vinculo: unico ? [...estados][0] : 'sem_conta', fonte: unico ? fonte : undefined, cliente: tipo ? (tipo === 'imobiliaria' ? 'imobiliaria' : 'outro') : undefined };
    }
    // Motivo da pendência lido do campo do caso ("Pendência"): aguardando o cliente, retorno interno, outro; "auto" quando
    // a tela diz que o caso foi pendenciado automaticamente. Sem campo e sem esse texto, o motivo fica em branco.
    function motivoPendencia(itens, automatico) {
        for (const it of itens || []) {
            if (!/^(motivo d[ae] |tipo de |status d[ae] )?pendencia$/.test(boNorm(it.rotulo))) continue;
            const v = boNorm(it.valor);
            if (!v) continue;
            return /cliente/.test(v) ? 'cliente' : /intern/.test(v) ? 'interno' : 'outro';
        }
        return automatico ? 'auto' : '';
    }
    // v2.27.11: nome da etapa na barra de etapas do caso. O Salesforce junta ao nome um texto de apoio ("Etapa concluída",
    // "Etapa atual"), que fazia o Resolvido não ser reconhecido. Recebe os textos candidatos da etapa (título, dica, texto todo).
    function etapaTipo(nomes) {
        const t = (nomes || []).map((x) => String(x || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
        if (t.some((x) => /n[aã]o\s+resolvid|unresolved|not\s+resolved/i.test(x))) return '';
        if (t.some((x) => /resolvid|resolved/i.test(x))) return 'resolvido';
        if (t.some((x) => /pendente|pending/i.test(x))) return 'pendente';
        return '';
    }
    // BO-FIM
    // v2.26.0: caso tabulado como "Contato improdutivo" (teste, spam, engano, ausência de interação, triagem, proprietário...)
    // não é reportado como "Resolvido sem resumo". Só vale evidência da tabulação do próprio caso: campo do caso,
    // item selecionado na árvore de tabulação ou linha logo abaixo de um rótulo de tabulação. Sem evidência, reporta.
    const TAB_IMPRODUTIVA = ['contato improdutivo', 'problemas tecnicos ou teste', 'teste', 'spam', 'engano ou trote', 'informacoes insuficientes', 'ausencia de interacao', 'cliente nao informou dados para localizar o contrato', 'cliente alega solicitacao ou problema ja resolvido', 'triagem', 'proprietario'];
    function tabulacaoImprodutiva(itens, selecionados, linhas) {
        const n = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\*/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
        const rotulo = (x) => /tabula|motivo|categoria|classifica/.test(n(x));
        for (const it of itens || []) {
            const l = (it || []).map(n).filter(Boolean);
            if (l.length < 2) continue;
            const valores = l.slice(1);
            if (valores.some((v) => v.includes('contato improdutivo'))) return true;
            if (rotulo(l[0]) && valores.some((v) => TAB_IMPRODUTIVA.includes(v))) return true;
        }
        for (const cadeia of selecionados || []) if ((cadeia || []).map(n).includes('contato improdutivo')) return true;
        const ls = (linhas || []).map(n);
        for (let i = 1; i < ls.length; i++) if (ls[i].includes('contato improdutivo') && (rotulo(ls[i - 1]) || (i > 1 && rotulo(ls[i - 2])))) return true;
        return false;
    }
    const CASOS_VISTOS = 'loft_sync_casos_vistos';
    // v2.24.0: prazo de correção. O que o painel trata como crítico de monitoria ganha 5 minutos; o analista é avisado
    // no próprio Salesforce ao abrir o prazo e de novo quando ele vence (ou quando a correção é reconhecida).
    // Mesma regra do painel (categoriaCritica); só avisos pontuais, sem contador rodando na tela.
    const K_PRAZOS = 'loft_sync_prazos';
    const PRAZO_CORRECAO_MS = 5 * 60000;
    const MOTIVOS_CRITICOS = ['sem_crm_aberto', 'contrato_divergente', 'cpf_divergente', 'crm_gravacao_nao_confirmada', 'crm_campo_ausente', 'crm_botao_ausente'];
    function criticoComPrazo(status, motivo, contrato, decisao, justificativa, chat, sf) {
        if (status === 'sem_registro') return chat === 'cpf_contrato';
        if (status === 'manual') return sf === 'sem_resumo';
        if (status !== 'nao_sincronizado' || !contrato || contrato === '—' || decisao === 'cancelou') return false;
        if (justificativa && ['sem_crm_aberto', 'contrato_divergente', 'cpf_divergente'].includes(motivo)) return false;
        if (['contrato_divergente', 'cpf_divergente'].includes(motivo)) return decisao === 'seguiu';
        return MOTIVOS_CRITICOS.includes(motivo);
    }
    let aoAbrirPrazo = null;
    function abrirPrazo(id, rotulo, ref) {
        if (!id) return;
        const m = GM_getValue(K_PRAZOS, {});
        if (m[id]) return;
        for (const k of Object.keys(m)) if (Date.now() - (m[k].t || 0) > 3600000) delete m[k];
        m[id] = { t: Date.now(), rotulo: String(rotulo || '').slice(0, 60), contrato: String(ref?.contrato || ''), caso: String(ref?.caso || ''), casoId: String(ref?.casoId || '') };
        GM_setValue(K_PRAZOS, m);
        if (aoAbrirPrazo) aoAbrirPrazo();
    }
    // Corrigido = o mesmo que o painel aceita: a própria entrega confirmada, o registro manual dela, um novo registro
    // confirmado do mesmo caso ou contrato, o resumo publicado depois no caso, ou o Salesforce passando a ter o resumo.
    function prazoCorrigido(id, p) {
        const sucessos = GM_getValue('loft_sync_sucessos', []);
        if (sucessos.includes(id) || GM_getValue('loft_sync_manuais', []).includes(id)) return true;
        if (GM_getValue(K_SF_CONSULTAS, []).some((c) => c && c.id === id && c.sf === 'com_resumo')) return true;
        const visto = p.casoId ? GM_getValue(CASOS_VISTOS, {})[p.casoId] : 0;
        if (/^sem-reg-/.test(id)) return !!visto && visto > p.t;
        return GM_getValue('loft_sync_entregas', []).some((x) => x && x.dados && sucessos.includes(x.dados.id) && x.dados.timestamp > p.t
            && ((p.contrato && String(x.dados.contractNumber || x.dados.cpf || '') === p.contrato) || (p.caso && numeroCasoDe(x.dados.text) === p.caso)));
    }
    function marcarCasoVisto(id) {
        if (!id) return;
        const m = GM_getValue(CASOS_VISTOS, {});
        m[id] = Date.now();
        for (const k of Object.keys(m)) if (Date.now() - m[k] > 86400000) delete m[k];
        GM_setValue(CASOS_VISTOS, m);
    }
    function enviarTelemetriaAoPainel(contrato, origem, status, motivo, contexto = {}) {
        try {
            const caseId = contexto.semCaso ? '' : (contexto.case_id || caseIdDe(contexto.url) || (IS_SALESFORCE ? caseIdDe(location.href) : ''));
            if (status !== 'sem_registro') marcarCasoVisto(caseId);
            const avisoSalvo = contexto.id ? GM_getValue(AVISOS_KEY, {})[contexto.id] : null;
            const aviso = contexto.aviso || avisoSalvo?.aviso;
            const decisao = contexto.decisao || avisoSalvo?.decisao;
            const payload = {
                contrato: String(contrato || ''),
                area: GM_getValue('loft_area', ''),
                motivo: motivo || undefined,
                url: status !== 'sucesso' ? String(contexto.url || location.href).slice(0, 2000) : undefined,
                analista: GM_getValue('loft_sync_nome', '') || obterNomeAnalista(),
                origem: origem === 'salvar' ? 'Detalhes do Caso' : 'Compartilhar',
                status: status || 'sucesso',
                // Reporting cohort stays compatible with the dashboard; release is 2.15.0.
                // v2.14.3: hora real do evento, para fila atrasada não distorcer horários no painel.
                ocorrido_em: Number(contexto.t) || Date.now(),
                versao: 'sync-2.14',
                event_id: contexto.id || crypto.randomUUID(),
                aviso: aviso || undefined,
                decisao: decisao || undefined,
                meta: { release: RELEASE_SYNC, modo: soMonitora() ? 'monitor' : undefined, caso: contexto.caso || numeroCasoDe(contexto.text) || undefined, case_id: caseId || undefined, status_sf: contexto.status_sf || undefined, ausencia: contexto.ausencia || undefined, tem_cpf: /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/.test(String(contexto.text || '')) || undefined, chat: contexto.chat || undefined, chat_diag: contexto.chat_diag || undefined, sf: contexto.sf || undefined, justificativa: contexto.justificativa || undefined, motivo_txt: contexto.motivo_txt || undefined, declarado: contexto.declarado || undefined }
            };
            const fila = GM_getValue(FILA_KEY, []);
            fila.push({ ...payload, _fid: novoFid() });
            GM_setValue(FILA_KEY, fila.slice(-FILA_MAX_ITENS));
            if (cadastrado() && criticoComPrazo(payload.status, payload.motivo, payload.contrato, decisao, payload.meta.justificativa, payload.meta.chat, payload.meta.sf))
                abrirPrazo(payload.event_id, payload.contrato ? '#' + payload.contrato : (payload.meta.caso ? 'Caso ' + payload.meta.caso : 'Atendimento'), { contrato: payload.contrato, caso: payload.meta.caso || '', casoId: caseId });
            processarFilaTelemetria();
        } catch (e) { console.warn('[Loft Sync] Erro na telemetria', e); }
    }

    // Uma tentativa só vira sucesso após uma nova entrada ser lida no histórico do CRM.
    // v2.8.1: uma confirmação tardia do CRM ainda vira sucesso (mesmo ID substitui a falha no painel).
    function concluirPublicacao(dados, motivo) {
        const concluidos = GM_getValue('loft_sync_concluidos', []);
        const sucessos = GM_getValue('loft_sync_sucessos', []);
        if (sucessos.includes(dados.id) || (motivo && concluidos.includes(dados.id))) return;
        // v2.15.0: falha do lado do CRM só é declarada depois de rechecar o histórico em 1, 3 e 10 min.
        if (motivo && /^crm_/.test(motivo) && !dados._final) {
            const r = GM_getValue(RECHECK_KEY, {});
            if (!r[dados.id]) { r[dados.id] = { dados, motivo, desde: Date.now(), feitos: [] }; GM_setValue(RECHECK_KEY, r); }
            const pend = GM_getValue('loft_sync_pendentes', {});
            if (pend[dados.id]) { delete pend[dados.id]; GM_setValue('loft_sync_pendentes', pend); }
            return;
        }
        { const r = GM_getValue(RECHECK_KEY, {}); if (r[dados.id]) { delete r[dados.id]; GM_setValue(RECHECK_KEY, r); } }
        delete dados._final;
        enviarTelemetriaAoPainel(dados.contractNumber || dados.cpf, dados.origem, motivo ? 'nao_sincronizado' : 'sucesso', motivo, dados);
        GM_setValue('loft_sync_concluidos', [...concluidos.filter((id) => id !== dados.id), dados.id].slice(-1000));
        if (!motivo) GM_setValue('loft_sync_sucessos', [...sucessos, dados.id].slice(-1000));
        const pendentes = GM_getValue('loft_sync_pendentes', {});
        delete pendentes[dados.id];
        GM_setValue('loft_sync_pendentes', pendentes);
        GM_setValue('sf_crm_feedback', { status: motivo ? 'error' : 'success', motivo, contrato: dados.contractNumber || dados.cpf, timestamp: Date.now() });
    }
    const RECHECK_KEY = 'loft_sync_rechecagem';
    const RECHECK_MARCAS = [60000, 180000, 600000];
    setInterval(() => {
        const r = GM_getValue(RECHECK_KEY, {});
        for (const x of Object.values(r)) {
            const idade = Date.now() - x.desde;
            if (idade >= RECHECK_MARCAS[2] + 15000 || idade > 86400000) concluirPublicacao({ ...x.dados, _final: true }, x.motivo);
        }
    }, 5000);
    function publicarParaCrm(dados) {
        dados.caso = dados.caso || numeroCasoDe(dados.text);
        dados.text = limitarResumoCrm(dados.text);
        dados.url = location.href;
        const pendentes = GM_getValue('loft_sync_pendentes', {});
        pendentes[dados.id] = dados;
        GM_setValue('loft_sync_pendentes', pendentes);
        // v2.13.0: every delivery is kept for 2 days so a CRM entry it wrote is never reported as manual.
        const entregas = GM_getValue('loft_sync_entregas', []).filter((x) => Date.now() - x.dados.timestamp < 2 * 86400000);
        entregas.push({ dados: { ...dados } });
        GM_setValue('loft_sync_entregas', entregas.slice(-300));
        GM_setValue('sf_last_publish', dados);
    }
    if (IS_SALESFORCE) setInterval(() => {
        for (const dados of Object.values(GM_getValue('loft_sync_pendentes', {}))) {
            if (Date.now() - dados.timestamp > 660000) concluirPublicacao(dados, 'crm_sem_confirmacao');
        }
    }, 5000);

    // Exactly one native activation: never combine click() with synthetic mouse events.
    function clicarUmaVez(elemento) {
        if (!elemento) return;
        const alvo = elemento.shadowRoot?.querySelector('button') || elemento;
        if (typeof alvo.click === 'function') alvo.click();
    }

    // v2.22.1: o navegador atrasa temporizadores de abas em segundo plano (até 1 min por passo), o que fazia
    // o resumo só ser gravado quando o analista abria a aba da CredPago. Com a aba oculta, a espera também
    // corre por mensagens internas, que não sofrem esse atraso. O tempo de espera em si não muda.
    function aguardar(ms) {
        return new Promise((ok) => {
            let feito = false;
            const fim = () => { if (!feito) { feito = true; ok(); } };
            setTimeout(fim, ms);
            if (!document.hidden || typeof MessageChannel !== 'function') return;
            const alvo = Date.now() + ms;
            const canal = new MessageChannel();
            canal.port1.onmessage = () => {
                if (feito || Date.now() >= alvo) { canal.port1.close(); fim(); }
                else canal.port2.postMessage(0);
            };
            canal.port2.postMessage(0);
        });
    }

    // Check immediately and on DOM changes instead of imposing a fixed polling delay.
    function esperarCondicao(condicao, limiteMs, raiz = document.body) {
        return new Promise((resolve) => {
            let encerrado = false;
            let agendado = false;
            let limite = null;
            const observer = new MutationObserver(() => {
                if (!agendado && !encerrado) { agendado = true; aguardar(0).then(() => { agendado = false; if (!encerrado) verificar(); }); }
            });
            const terminar = (resultado) => {
                if (encerrado) return;
                encerrado = true;
                observer.disconnect();
                if (limite !== null) clearTimeout(limite);
                resolve(resultado);
            };
            const verificar = () => {
                try { if (condicao()) terminar(true); } catch (e) { terminar(false); }
            };
            if (raiz) observer.observe(raiz, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled', 'aria-disabled'] });
            limite = setTimeout(() => terminar(false), limiteMs);
            verificar();
        });
    }

    // Matching CRM history entries with their CRM minute ("25/11/2026-21:08 - texto | Por usuario: Nome").
    function entradasCorrespondentes(texto) {
        const corpo = document.body ? document.body.innerText : '';
        const re = /(\d{2})\/(\d{2})\/(\d{4})\s*-\s*(\d{2}):(\d{2})\s*-\s*([\s\S]*?)\|\s*Por usu[aá]rio:\s*([^\n]+)/gi;
        let m; const registros = [];
        while ((m = re.exec(corpo))) if (mesmoTexto(m[6], texto) && mesmoAnalista(m[7], GM_getValue('loft_sync_nome', ''))) registros.push({ quando: new Date(+m[3], +m[2] - 1, +m[1], +m[4], +m[5]).getTime(), linha: m[0] });
        return registros;
    }
    function marcasHistorico(texto) { return entradasCorrespondentes(texto).map(e => e.quando); }
    // A write is confirmed by an entry that was not on screen before the click and is from the click minute onward
    // (1 min tolerance for clock skew). Counting entries fails when the CRM list drops older identical entries.
    function novaEntradaConfirmada(texto, antes, desde) {
        const restantes = [...(antes || [])];
        for (const e of entradasCorrespondentes(texto)) {
            const i = restantes.indexOf(e.quando);
            if (i >= 0) { restantes.splice(i, 1); continue; }
            if (e.quando >= Math.floor(desde / 60000) * 60000 - 120000) return true;
        }
        return false;
    }

    function injectStyles() {
        if (document.getElementById('loft-sync-styles')) return;
        const style = document.createElement('style');
        style.id = 'loft-sync-styles';
        style.textContent = `
            @keyframes loftPulseOrange {
                0% { box-shadow: 0 0 0 0 rgba(255, 90, 34, 0.7); }
                70% { box-shadow: 0 0 0 12px rgba(255, 90, 34, 0); }
                100% { box-shadow: 0 0 0 0 rgba(255, 90, 34, 0); }
            }
            @keyframes loftShake {
                0%, 100% { transform: translateY(-50%) translateX(0); }
                20%, 60% { transform: translateY(-50%) translateX(-6px); }
                40%, 80% { transform: translateY(-50%) translateX(6px); }
            }
            @keyframes loftModalFadeIn {
                0% { opacity: 0; transform: scale(0.92); }
                100% { opacity: 1; transform: scale(1); }
            }

            .loft-floating-container {
                position: fixed !important;
                bottom: 320px !important;
                right: 24px !important;
                z-index: 2147483647 !important;
                visibility: visible !important;
                opacity: 1 !important;
                display: flex !important;
                align-items: center !important;
                flex-direction: row-reverse !important;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif !important;
                pointer-events: auto !important;
            }

            .loft-badge-btn {
                width: var(--loft-size, 58px) !important;
                height: var(--loft-size, 58px) !important;
                border-radius: 50% !important;
                visibility: visible !important;
                opacity: 1 !important;
                z-index: 2147483647 !important;
                background: #000 !important;
                border: 2px solid #FF5A22 !important;
                overflow: hidden !important;
                display: flex !important;
                align-items: center !important;
                justify-content: center !important;
                cursor: pointer !important;
                user-select: none !important;
                transition: transform 0.2s ease, filter 0.2s ease, border-color 0.2s ease !important;
                animation: loftPulseNegroLaranja 2.2s infinite ease-in-out !important;
                flex-shrink: 0 !important;
                box-shadow: 0 4px 14px rgba(0,0,0,0.4) !important;
            }
            .loft-badge-btn:hover {
                transform: scale(1.08) !important;
            }
            .loft-badge-btn.paused {
                border-color: #64748B !important;
                animation: none !important;
                filter: grayscale(1) !important;
                opacity: 0.65 !important;
            }

            @keyframes loftPulseNegroLaranja {
                0%   { box-shadow: 0 0 0 0 rgba(255,90,34,.75), 0 0 0 0 rgba(0,0,0,.9), 0 4px 14px rgba(0,0,0,.5); transform: scale(1); }
                45%  { box-shadow: 0 0 0 7px rgba(0,0,0,.85), 0 0 0 13px rgba(255,90,34,.45), 0 0 26px 6px rgba(255,90,34,.55); transform: scale(1.06); }
                100% { box-shadow: 0 0 0 14px rgba(0,0,0,0), 0 0 0 24px rgba(255,90,34,0), 0 4px 14px rgba(0,0,0,.5); transform: scale(1); }
            }
            .loft-menu {
                position: absolute !important; bottom: calc(100% + 8px) !important; right: 0 !important;
                background: #0b0b0b !important; border: 1px solid #FF5A22 !important; border-radius: 12px !important;
                padding: 6px !important; display: none; flex-direction: column !important; gap: 2px !important; min-width: 190px !important;
                box-shadow: 0 10px 30px rgba(0,0,0,.5), 0 0 18px rgba(255,90,34,.25) !important; z-index: 2147483647 !important;
            }
            .loft-menu.on { display: flex !important; }
            .loft-menu button {
                all: unset !important; cursor: pointer !important; color: #f1f1f1 !important; font: 600 12.5px -apple-system, "Segoe UI", Roboto, Arial, sans-serif !important;
                padding: 7px 10px !important; border-radius: 8px !important; display: flex !important; justify-content: space-between !important; align-items: center !important;
            }
            .loft-menu button:hover { background: rgba(255,90,34,.15) !important; color: #FF5A22 !important; }
            .loft-menu button[disabled] { opacity: .35 !important; pointer-events: none !important; }
            .loft-menu .loft-tam { color: #8a8f98 !important; font-size: 11px !important; padding: 2px 10px 4px !important; }
            .loft-logo-img {
                width: 100% !important;
                height: 100% !important;
                border-radius: 50% !important;
                background: #000 !important;
                object-fit: contain !important;
                pointer-events: none !important;
            }

            .loft-alert-balloon {
                position: absolute !important;
                right: 54px !important;
                top: 50% !important;
                transform: translateY(-50%) scale(0.85) !important;
                transform-origin: right center !important;
                opacity: 0 !important;
                pointer-events: none !important;
                background: #111827 !important;
                color: #FFFFFF !important;
                border: 1.5px solid #FF5A22 !important;
                border-radius: 12px !important;
                padding: 10px 14px !important;
                box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.6), 0 0 12px rgba(255, 90, 34, 0.3) !important;
                width: min(340px, calc(100vw - 90px)) !important;
                box-sizing: border-box !important;
                white-space: normal !important;
                overflow-wrap: anywhere !important;
                transition: all 0.25s cubic-bezier(0.16, 1, 0.3, 1) !important;
                display: flex !important;
                flex-direction: column !important;
                gap: 4px !important;
            }

            .loft-alert-balloon.visible {
                opacity: 1 !important;
                pointer-events: auto !important;
                transform: translateY(-50%) scale(1) !important;
            }

            .loft-alert-balloon.shake {
                animation: loftShake 0.4s ease-in-out !important;
            }

            .loft-alert-title {
                font-size: 13px !important;
                font-weight: 700 !important;
                display: flex !important;
                align-items: center !important;
                gap: 6px !important;
            }
            .loft-alert-balloon.error .loft-alert-title { color: #FF5A22 !important; }
            .loft-alert-balloon.success .loft-alert-title { color: #10B981 !important; }

            .loft-alert-details {
                font-size: 11px !important;
                color: #94A3B8 !important;
                font-weight: 500 !important;
            }

            .loft-alert-close {
                position: absolute !important;
                top: 4px !important;
                right: 8px !important;
                cursor: pointer !important;
                color: #64748B !important;
                font-size: 14px !important;
                font-weight: bold !important;
            }
            .loft-alert-close:hover { color: #FFFFFF !important; }

            .loft-modal-backdrop {
                position: fixed !important;
                inset: 0 !important;
                background: rgba(15, 23, 42, 0.75) !important;
                backdrop-filter: blur(5px) !important;
                z-index: 2147483647 !important;
                display: flex !important;
                align-items: center !important;
                justify-content: center !important;
                opacity: 0 !important;
                pointer-events: none !important;
                transition: opacity 0.2s ease !important;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif !important;
            }
            .loft-modal-backdrop.active {
                opacity: 1 !important;
                pointer-events: auto !important;
            }

            .loft-modal-card {
                background: #1E293B !important;
                border: 2px solid #FF5A22 !important;
                border-radius: 16px !important;
                padding: 26px 30px !important;
                width: 440px !important;
                max-width: 90vw !important;
                box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.8), 0 0 25px rgba(255, 90, 34, 0.35) !important;
                display: flex !important;
                flex-direction: column !important;
                align-items: center !important;
                text-align: center !important;
                animation: loftModalFadeIn 0.25s cubic-bezier(0.16, 1, 0.3, 1) !important;
            }

            .loft-modal-icon-badge {
                width: 56px !important;
                height: 56px !important;
                border-radius: 50% !important;
                background: #0F172A !important;
                border: 2px solid #FF5A22 !important;
                display: flex !important;
                align-items: center !important;
                justify-content: center !important;
                margin-bottom: 16px !important;
                box-shadow: 0 0 16px rgba(255, 90, 34, 0.4) !important;
            }
            .loft-modal-icon-badge img {
                width: 34px !important;
                height: 34px !important;
                border-radius: 50% !important;
                background: #FFFFFF !important;
                object-fit: contain !important;
            }

            .loft-modal-text {
                font-size: 15px !important;
                font-weight: 700 !important;
                color: #F8FAFC !important;
                line-height: 1.45 !important;
                margin-bottom: 12px !important;
            }

            .loft-modal-detail {
                font-size: 12px !important;
                font-weight: 500 !important;
                color: #CBD5E1 !important;
                line-height: 1.5 !important;
                margin-bottom: 18px !important;
                background: #0F172A !important;
                padding: 10px 14px !important;
                border-radius: 8px !important;
                border: 1px solid #334155 !important;
                width: 100% !important;
                box-sizing: border-box !important;
            }

            .loft-modal-opcoes {
                display: flex !important;
                flex-direction: column !important;
                gap: 8px !important;
                width: 100% !important;
                margin-bottom: 14px !important;
            }
            .loft-modal-opcao {
                width: 100% !important;
                padding: 10px 14px !important;
                border-radius: 10px !important;
                font-size: 13px !important;
                font-weight: 600 !important;
                line-height: 1.35 !important;
                text-align: left !important;
                cursor: pointer !important;
                color: #F8FAFC !important;
                background: #0F172A !important;
                border: 1px solid #64748B !important;
            }
            .loft-modal-opcao:hover, .loft-modal-opcao:focus-visible {
                border-color: #FF5A22 !important;
                background: #1E293B !important;
            }

            .loft-modal-motivo {
                display: flex !important;
                flex-direction: column !important;
                gap: 6px !important;
                width: 100% !important;
                text-align: left !important;
            }
            .loft-modal-motivo label {
                font-size: 12px !important;
                font-weight: 600 !important;
                color: #CBD5E1 !important;
            }
            .loft-modal-motivo textarea {
                width: 100% !important;
                box-sizing: border-box !important;
                resize: vertical !important;
                padding: 9px 12px !important;
                border-radius: 8px !important;
                font: inherit !important;
                font-size: 13px !important;
                line-height: 1.4 !important;
                color: #F8FAFC !important;
                background: #0F172A !important;
                border: 1px solid #64748B !important;
            }
            .loft-modal-motivo textarea:focus { border-color: #FF5A22 !important; outline: none !important; }
            .loft-modal-btn:disabled { opacity: 0.45 !important; cursor: not-allowed !important; transform: none !important; }

            .loft-modal-buttons {
                display: flex !important;
                gap: 12px !important;
                width: 100% !important;
            }

            .loft-modal-btn {
                flex: 1 !important;
                padding: 11px 18px !important;
                border-radius: 10px !important;
                font-size: 14px !important;
                font-weight: 700 !important;
                line-height: 1.35 !important;
                white-space: normal !important;
                cursor: pointer !important;
                border: none !important;
                transition: transform 0.15s ease, filter 0.15s ease !important;
            }
            .loft-modal-btn:hover {
                transform: translateY(-1px) !important;
            }

            .loft-btn-sim {
                background: #FF5A22 !important;
                color: #FFFFFF !important;
                box-shadow: 0 4px 12px rgba(255, 90, 34, 0.35) !important;
            }
            .loft-btn-sim:hover {
                background: #E04815 !important;
            }

            .loft-btn-nao {
                background: #475569 !important;
                color: #FFFFFF !important;
            }
            .loft-btn-nao:hover {
                background: #334155 !important;
            }
        `;
        (document.head || document.documentElement).appendChild(style);
    }

    // ---- CPF: aceita com ou sem pontuação (000.000.000-00 ou 00000000000) ----
    function cpfValido(c) {
        c = String(c || '').replace(/\D/g, '');
        if (c.length !== 11 || /^(\d)\1{10}$/.test(c)) return false;
        const dv = (n) => { let s = 0; for (let i = 0; i < n; i++) s += +c[i] * (n + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
        return dv(9) === +c[9] && dv(10) === +c[10];
    }
    const fmtCpf = (c) => c ? c.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4') : '';
    const RE_CPF = /(?<!\d)(\d{3}\.?\d{3}\.?\d{3}-?\d{2})(?!\d)/g;
    function cpfsNoTexto(t) {
        const out = [];
        for (const m of String(t || '').matchAll(RE_CPF)) { const c = m[1].replace(/\D/g, ''); if (cpfValido(c) && !out.includes(c)) out.push(c); }
        return out;
    }
    // CPF do cliente = o que vem depois do rótulo "CPF". Se o rótulo existe, vale ele (mesmo inválido):
    // nunca pega outro CPF citado no meio do texto.
    function extrairCpf(texto) {
        if (!texto || typeof texto !== 'string') return null;
        // v2.27.9: "**CPF:** 000..." (resumo com marcação) vale como o rótulo comum.
        const rot = texto.replace(/[*`]/g, '').match(/CPF(?:\s*\/\s*CNPJ)?\s*[:\-]?\s*(\d{3}\.?\d{3}\.?\d{3}-?\d{2})(?!\d)/i);
        if (rot) return rot[1].replace(/\D/g, '');
        return null;
    }
    // CPFs da ficha aberta no CRM, ignorando o texto do Histórico (comentários citam outros CPFs)
    function cpfsDaFicha() {
        let t = document.body ? document.body.innerText : '';
        t = t.replace(/\d{2}\/\d{2}\/\d{4}\s*-\s*\d{2}:\d{2}\s*-[\s\S]*?Por usu[aá]rio:[^\n]*/gi, ' ');
        return cpfsNoTexto(t).slice(0, 30);
    }

    function extrairNumeroContrato(texto) {
        if (!texto || typeof texto !== 'string') return null;
        texto = semLinhaContratoNaoInformado(texto);
        // v2.14.4: CPF (ddd.ddd.ddd-dd ou 11 dígitos) nunca é contrato; contratos têm 4 a 10 dígitos.
        const valido = (bruto) => {
            const b = String(bruto || '');
            if (/\d{3}\.\d{3}\.\d{3}-?\d{2}/.test(b)) return null;
            const limpo = b.replace(/[^A-Za-z0-9]/g, '');
            if (limpo.length < 4 || limpo.length > 10 || !/\d/.test(limpo)) return null;
            return limpo;
        };
        texto = texto.replace(/[*`]/g, '');
        const re1 = /Contrato\s*(?:[nN][ºo°]?)?\s*[:\-\s]\s*([A-Za-z0-9\.\-\/]+)/gi;
        let m;
        while ((m = re1.exec(texto))) { const v = valido(m[1]); if (v) return v; }

        // Só aceita contrato com dígitos ("Contrato: Não informado" não é contrato)
        const re2 = /Contrato[^\d\n\r]{0,20}?(\d[\d\.\-]{3,16})/gi;
        while ((m = re2.exec(texto))) { const v = valido(m[1]); if (v && /^\d+$/.test(v)) return v; }

        return null;
    }

    // v2.16.2: linha "Contrato: Não informado ..." não tem contrato, mesmo citando outro número entre parênteses.
    function semLinhaContratoNaoInformado(t) { return String(t).replace(/^[^\n]*\bContratos?\s*:\s*(?:n[aã]o\s+informad|n\/?a\b|-|—)[^\n]*$/gim, ' '); }
    // v2.10.2: todos os contratos citados no resumo ("Contratos: 123409 e 123408", "Contrato 1 / Contrato 2").
    function extrairNumerosContrato(texto) {
        if (!texto || typeof texto !== 'string') return [];
        const semCpf = semLinhaContratoNaoInformado(texto).replace(/\d{3}\.\d{3}\.\d{3}-?\d{2}(?!\d)/g, ' ');
        const lista = [];
        const add = (v) => { if (/\d{3}\.\d{3}\.\d{3}-?\d{2}/.test(String(v))) return; const d = String(v).replace(/\D/g, ''); if (d.length >= 4 && d.length <= 10 && !lista.includes(d)) lista.push(d); };
        // v2.21.0: também separa por "|", " - " e "#"; aceita "Contrato 1: ..., Contrato 2: ..." e a lista com um contrato por linha.
        const re = /Contratos?[^\d\n\r]{0,20}?(\d[\d\.\-]{3,12}(?:(?:\s*(?:,|;|\/|\+|&|\||\be\b)\s*|[ \t]+-[ \t]+|[ \t]+)(?:(?:n[ºo°]?|final|contrato|#)\s*)?\d[\d\.\-]{3,12})*)/gi;
        let m;
        while ((m = re.exec(semCpf))) (m[1].match(/\d[\d\.\-]{3,12}/g) || []).forEach(add);
        const reNumerado = /Contrato\s*\d{1,2}\s*[:\-]\s*#?\s*(\d[\d\.\-]{3,12})/gi;
        while ((m = reNumerado.exec(semCpf))) add(m[1]);
        // Só vale quando o título "Contratos:" fica sozinho na linha e cada linha seguinte traz apenas um número.
        const reLinhas = /Contratos\s*:?[ \t]*\r?\n((?:[ \t]*(?:[-•*#][ \t]*)?\d[\d\.\-]{3,12}[ \t]*(?:\r?\n|$))+)/gi;
        while ((m = reLinhas.exec(semCpf))) (m[1].match(/\d[\d\.\-]{3,12}/g) || []).forEach(add);
        const primeiro = extrairNumeroContrato(texto);
        if (primeiro && !lista.includes(primeiro)) lista.unshift(primeiro);
        return lista.slice(0, 10);
    }

    // ==========================================
    // 1. LÓGICA DO SALESFORCE (PUBLICAR & DETALHES DO CASO)
    // ==========================================
    if (IS_SALESFORCE) {
        console.log('[Loft Sync v2.10.2] Inicializado no Salesforce', location.href);
        injectStyles();

        // Unified install (Sync + CredPago Consulta): this icon is the only launcher and shows the empty-Account alert.
        const UNIFICADO = document.documentElement.dataset.loftUnificado === '1';
        let isPaused = GM_getValue('sf_sync_paused', false);
        let alertTimeout = null;

        // Container flutuante da Loft
        const container = document.createElement('div');
        container.id = 'loft-sync-container';
        container.className = 'loft-floating-container';

        const btn = document.createElement('div');
        btn.className = `loft-badge-btn ${isPaused ? 'paused' : ''}`;
        btn.title = isPaused ? 'Sincronização Pausada (clique para ativar)' : 'Sincronização Ativa com CRM (clique para pausar)';

        const logoImg = document.createElement('img');
        logoImg.className = 'loft-logo-img';
        logoImg.src = LOFT_LOGO_B64;
        btn.appendChild(logoImg);

        const balloon = document.createElement('div');
        balloon.className = 'loft-alert-balloon';
        balloon.innerHTML = `
            <span class="loft-alert-close">&times;</span>
            <div class="loft-alert-title"></div>
            <div class="loft-alert-details"></div>
        `;

        container.appendChild(btn);
        container.appendChild(balloon);

        let alertaConta = false, contaSemVinculo = false;
        balloon.querySelector('.loft-alert-close').onclick = () => {
            balloon.classList.remove('visible');
            alertaConta = false;
        };
        // Estrutura única: o CredPago Consulta vira um painel do próprio ícone da Sincronização, com o mesmo visual.
        if (UNIFICADO) window.addEventListener('loft-unificado:montar-credpago', (ev) => {
            const h = ev.detail && ev.detail.host; if (!h) return;
            h.style.cssText = 'display:none;position:absolute;bottom:calc(var(--loft-size, 58px) + 10px);right:0;z-index:2147483646;max-width:calc(100vw - 20px);'
                + '--primary:#FF5A22;--primary-ink:#FF5A22;--surface:#0b0b0b;--ink:#f5f5f5;--muted:#8a8f98;--tint:#1a1a1a;--border:#333;--danger:#ff6b5a;--shadow:0 8px 28px rgba(255,90,34,.25);';
            container.appendChild(h);
        });
        if (UNIFICADO) window.addEventListener('loft-unificado:alerta-conta', (ev) => {
            contaSemVinculo = Boolean(ev.detail && ev.detail.visivel);
            if (contaSemVinculo) {
                mostrarAvisoNaLogo('Essa conta não é vinculada!', 'Realize a vinculação e evita pontuações na monitoria.', 'error', 24 * 3600_000);
                alertaConta = true;
            } else if (alertaConta) { alertaConta = false; balloon.classList.remove('visible'); }
        });

        // Ícone móvel: arraste para qualquer lugar; a posição fica salva
        let arrastou = false;
        const tamanhoAtual = () => Math.min(96, Math.max(48, GM_getValue('loft_sync_tam', 58)));
        function posicaoPadrao() {
            container.style.setProperty('left', 'auto', 'important');
            container.style.setProperty('top', 'auto', 'important');
            container.style.setProperty('right', '24px', 'important');
            container.style.setProperty('bottom', '320px', 'important');
            container.style.setProperty('flex-direction', 'row-reverse', 'important');
        }
        function aplicarPosicao(p, salva) {
            if (!p) { posicaoPadrao(); return; }
            if (salva && (p.x < 0 || p.x > window.innerWidth - 60 || p.y < 0 || p.y > window.innerHeight - 60)) { posicaoPadrao(); return; }
            const lim = tamanhoAtual() + 8; const x = Math.min(Math.max(4, p.x), window.innerWidth - lim), y = Math.min(Math.max(4, p.y), window.innerHeight - lim);
            container.style.setProperty('left', x + 'px', 'important');
            container.style.setProperty('top', y + 'px', 'important');
            container.style.setProperty('right', 'auto', 'important');
            container.style.setProperty('bottom', 'auto', 'important');
            // na metade esquerda da tela, o balão de aviso abre para a direita
            container.style.setProperty('flex-direction', x < window.innerWidth / 2 ? 'row' : 'row-reverse', 'important');
        }
        aplicarPosicao(GM_getValue('loft_sync_pos', null), true);
        window.addEventListener('resize', () => aplicarPosicao(GM_getValue('loft_sync_pos', null), true));
        btn.addEventListener('pointerdown', (ev) => {
            if (ev.button !== 0) return;
            const r = btn.getBoundingClientRect(); const dx = ev.clientX - r.left, dy = ev.clientY - r.top;
            const ix = ev.clientX, iy = ev.clientY; arrastou = false;
            const mover = (m) => {
                if (!arrastou && Math.hypot(m.clientX - ix, m.clientY - iy) < 6) return;
                arrastou = true; btn.style.setProperty('cursor', 'grabbing', 'important');
                aplicarPosicao({ x: m.clientX - dx, y: m.clientY - dy });
            };
            const soltar = (u) => {
                window.removeEventListener('pointermove', mover); window.removeEventListener('pointerup', soltar);
                btn.style.setProperty('cursor', 'pointer', 'important');
                if (arrastou) GM_setValue('loft_sync_pos', { x: u.clientX - dx, y: u.clientY - dy });
            };
            window.addEventListener('pointermove', mover); window.addEventListener('pointerup', soltar);
        });

        // Tamanho do ícone: de 48 px até 96 px (limite para não cobrir a tela do Salesforce)
        const TAM_MIN = 48, TAM_MAX = 96, TAM_PASSO = 8;
        const tamanho = () => Math.min(TAM_MAX, Math.max(TAM_MIN, GM_getValue('loft_sync_tam', 58)));
        const aplicarTamanho = () => container.style.setProperty('--loft-size', tamanho() + 'px');
        aplicarTamanho();
        container.style.setProperty('position', 'fixed', 'important');
        const menu = document.createElement('div'); menu.className = 'loft-menu';
        container.appendChild(menu);
        function desenharMenu() {
            const t = tamanho();
            menu.innerHTML = (UNIFICADO ? `<button data-a="credpago">🔎 Consulta CredPago</button>` : '') + `<button data-a="pausa">${isPaused ? '▶ Ativar sincronização' : '⏸ Pausar sincronização'}</button>
                <button data-a="mais" ${t >= TAM_MAX ? 'disabled' : ''}>Aumentar ícone <span>＋</span></button>
                <button data-a="menos" ${t <= TAM_MIN ? 'disabled' : ''}>Diminuir ícone <span>－</span></button>
                <div class="loft-tam">Tamanho: ${t}px (máx. ${TAM_MAX}px) · arraste para mover</div>`;
        }
        menu.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const b = ev.target.closest('button'); if (!b) return;
            const a = b.dataset.a;
            if (a === 'mais' || a === 'menos') {
                GM_setValue('loft_sync_tam', Math.min(TAM_MAX, Math.max(TAM_MIN, tamanho() + (a === 'mais' ? TAM_PASSO : -TAM_PASSO))));
                aplicarTamanho(); aplicarPosicao(GM_getValue('loft_sync_pos', null), true); desenharMenu(); return;
            }
            if (a === 'pausa') { menu.classList.remove('on'); alternarPausa(); }
            if (a === 'credpago') { menu.classList.remove('on'); window.dispatchEvent(new CustomEvent('loft-unificado:credpago')); }
        });
        document.addEventListener('click', (ev) => { if (!container.contains(ev.target)) menu.classList.remove('on'); }, true);

        btn.onclick = () => {
            if (arrastou) { arrastou = false; return; } // foi arraste, não clique
            desenharMenu(); menu.classList.toggle('on');
        };
        function alternarPausa() {
            isPaused = !isPaused;
            GM_setValue('sf_sync_paused', isPaused);
            if (isPaused) registrarNaoSincronizado('', 'salvar', 'extensao_desativada');
            btn.className = `loft-badge-btn ${isPaused ? 'paused' : ''}`;
            btn.title = isPaused ? 'Sincronização Pausada (clique para ativar)' : 'Sincronização Ativa com CRM (clique para pausar)';
            mostrarAvisoNaLogo(
                isPaused ? 'Sincronização Pausada' : 'Sincronização Ativa',
                isPaused ? 'A próxima publicação ou salvamento não irá para o CRM' : 'Pronto para sincronizar atendimentos',
                isPaused ? 'error' : 'success',
                3500
            );
        }

        // Modal de aviso
        const modalBackdrop = document.createElement('div');
        modalBackdrop.id = 'loft-sync-modal';
        modalBackdrop.className = 'loft-modal-backdrop';
        modalBackdrop.innerHTML = `
            <div class="loft-modal-card">
                <div class="loft-modal-icon-badge">
                    <img src="${LOFT_LOGO_B64}" alt="Loft" />
                </div>
                <div class="loft-modal-text"></div>
                <div class="loft-modal-detail" style="display:none;"></div>
                <div class="loft-modal-opcoes" style="display:none;"></div>
                <div class="loft-modal-buttons">
                    <button class="loft-modal-btn loft-btn-sim" id="loft-modal-sim">Sim</button>
                    <button class="loft-modal-btn loft-btn-nao" id="loft-modal-nao">Não</button>
                </div>
            </div>
        `;

        // Injeção garantida e contínua no DOM
        function anexarSeNecessario() {
            try {
                injectStyles();
                if (document.body) {
                    if (!document.getElementById('loft-sync-container') || !document.body.contains(container)) {
                        document.body.appendChild(container);
                    }
                    if (!document.getElementById('loft-sync-modal') || !document.body.contains(modalBackdrop)) {
                        document.body.appendChild(modalBackdrop);
                    }
                }
            } catch (e) {}
        }

        anexarSeNecessario();
        setInterval(anexarSeNecessario, 1200);

        function mostrarAvisoNaLogo(titulo, detalhes, tipo = 'error', duracaoMs = 6000) {
            anexarSeNecessario();
            if (alertTimeout) clearTimeout(alertTimeout);
            alertaConta = false;

            balloon.className = `loft-alert-balloon ${tipo}`;
            balloon.querySelector('.loft-alert-title').innerHTML = `${tipo === 'error' ? '⚠️' : '✅'} ${titulo}`;
            balloon.querySelector('.loft-alert-details').textContent = detalhes || '';

            balloon.classList.add('visible', 'shake');
            setTimeout(() => balloon.classList.remove('shake'), 400);

            alertTimeout = setTimeout(() => {
                balloon.classList.remove('visible');
                // O aviso de imobiliária sem conta vinculada volta sempre depois de outras mensagens.
                if (contaSemVinculo && !titulo.includes('não é vinculada')) { mostrarAvisoNaLogo('Essa conta não é vinculada!', 'Realize a vinculação e evita pontuações na monitoria.', 'error', 24 * 3600_000); alertaConta = true; }
            }, duracaoMs);
        }

        // v2.24.0: avisos do prazo de correção — um ao abrir e um ao vencer, sem verificação periódica.
        const prazosAgendados = new Set();
        function encerrarPrazo(id) {
            const m = GM_getValue(K_PRAZOS, {});
            const p = m[id];
            if (!p || p.fim) return;
            p.fim = Date.now();
            GM_setValue(K_PRAZOS, m);
            if (prazoCorrigido(id, p)) mostrarAvisoNaLogo('Correção reconhecida', `${p.rotulo}: corrigido dentro do prazo. Não vira falha crítica.`, 'success', 8000);
            else mostrarAvisoNaLogo('Prazo de correção vencido', `${p.rotulo}: o caso foi comunicado como falha crítica no painel.`, 'error', 20000);
        }
        function acompanharPrazos() {
            const m = GM_getValue(K_PRAZOS, {});
            for (const [id, p] of Object.entries(m)) {
                if (!p || p.fim || prazosAgendados.has(id)) continue;
                prazosAgendados.add(id);
                const resta = PRAZO_CORRECAO_MS - (Date.now() - p.t);
                if (resta > PRAZO_CORRECAO_MS - 30000) setTimeout(() => { if (!GM_getValue(K_PRAZOS, {})[id]?.fim) mostrarAvisoNaLogo('Crítico passível de correção', `${p.rotulo}: você tem 5 minutos para corrigir o registro antes de virar falha crítica no painel.`, 'error', 15000); }, 1500);
                setTimeout(() => { try { encerrarPrazo(id); } catch (e) {} }, Math.max(0, resta));
            }
        }
        aoAbrirPrazo = acompanharPrazos;
        GM_addValueChangeListener(K_PRAZOS, () => { try { acompanharPrazos(); } catch (e) {} });
        try { acompanharPrazos(); } catch (e) {}

        let resolverModal = null;

        // v2.23.0: `opcoes` mostra motivos para escolher; o aviso devolve o código da opção clicada (ou true/false nos botões).
        function abrirModalAviso({ titulo, detalhe, labelSim = 'Sim', labelNao = 'Não', opcoes = [] }) {
            anexarSeNecessario();
            return new Promise((resolve) => {
                resolverModal = resolve;
                const txt = modalBackdrop.querySelector('.loft-modal-text');
                const det = modalBackdrop.querySelector('.loft-modal-detail');
                const btnSim = modalBackdrop.querySelector('#loft-modal-sim');
                const btnNao = modalBackdrop.querySelector('#loft-modal-nao');

                if (txt) txt.textContent = titulo;
                if (det) {
                    if (detalhe) {
                        det.innerHTML = detalhe;
                        det.style.display = 'block';
                    } else {
                        det.innerHTML = '';
                        det.style.display = 'none';
                    }
                }
                if (btnSim) { btnSim.textContent = labelSim; btnSim.style.setProperty('display', labelSim ? '' : 'none', 'important'); }
                if (btnNao) btnNao.textContent = labelNao;
                const ops = modalBackdrop.querySelector('.loft-modal-opcoes');
                if (ops) {
                    ops.textContent = '';
                    ops.style.display = opcoes.length ? 'flex' : 'none';
                    for (const o of opcoes) {
                        const b = document.createElement('button');
                        b.type = 'button';
                        b.className = 'loft-modal-opcao';
                        b.textContent = o.label;
                        // v2.27.4: opção com `pedeMotivo` só segue depois de o analista escrever o motivo; devolve { valor, motivo }.
                        b.onclick = () => {
                            if (!o.pedeMotivo) { fecharModal(o.valor); return; }
                            const aberto = ops.querySelector('.loft-modal-motivo');
                            if (aberto) { aberto.querySelector('textarea')?.focus(); return; }
                            const caixa = document.createElement('div');
                            caixa.className = 'loft-modal-motivo';
                            const rot = document.createElement('label');
                            rot.textContent = 'Informe o motivo';
                            const ta = document.createElement('textarea');
                            ta.id = 'loft-modal-motivo-texto'; rot.htmlFor = ta.id;
                            ta.maxLength = 200; ta.rows = 3; ta.placeholder = 'Escreva por que vai seguir mesmo assim';
                            const ok = document.createElement('button');
                            ok.type = 'button'; ok.className = 'loft-modal-btn loft-btn-sim'; ok.textContent = 'Confirmar e seguir'; ok.disabled = true;
                            ta.addEventListener('input', () => { ok.disabled = limparMotivoEscrito(ta.value).length < 5; });
                            // O Salesforce tem atalhos de teclado: o que se digita aqui não deve chegar a eles (Esc ainda fecha o aviso).
                            ta.addEventListener('keydown', (ev) => { if (ev.key !== 'Escape') ev.stopPropagation(); });
                            ok.onclick = () => { const motivo = limparMotivoEscrito(ta.value); if (motivo.length >= 5) fecharModal({ valor: o.valor, motivo }); };
                            caixa.append(rot, ta, ok);
                            b.after(caixa);
                            ta.focus();
                        };
                        ops.appendChild(b);
                    }
                }

                modalBackdrop.classList.add('active');
            });
        }

        function fecharModal(resp) {
            modalBackdrop.classList.remove('active');
            if (resolverModal) {
                const r = resolverModal;
                resolverModal = null;
                r(resp);
            }
        }

        modalBackdrop.querySelector('#loft-modal-sim').onclick = () => fecharModal(true);
        modalBackdrop.querySelector('#loft-modal-nao').onclick = () => fecharModal(false);

        window.addEventListener('keydown', (ev) => {
            if (ev.key === 'Escape' && modalBackdrop.classList.contains('active')) {
                fecharModal(false);
            }
        });

        function checarFeedback(newVal) {
            if (!newVal || Date.now() - (newVal.timestamp || 0) > 12000) return;

            if (newVal.status === 'success') {
                mostrarAvisoNaLogo(
                    'Registro bem-sucedido!',
                    `Contrato #${newVal.contrato} atualizado`,
                    'success',
                    5000
                );
            } else if (newVal.status === 'error') {
                // O aviso de aba fechada já foi mostrado com todos os contratos do resumo.
                if (newVal.motivo === 'sem_crm_aberto') { GM_setValue('sf_crm_feedback', null); return; }
                const motivos = {
                    duplicado: 'Registro duplicado cancelado. Nenhuma nova gravação foi realizada.',
                    crm_campo_ausente: 'Campo de pesquisa ou histórico não encontrado no CRM.',
                    crm_botao_ausente: 'Botão de pesquisa ou criação de histórico não encontrado no CRM.',
                    crm_gravacao_nao_confirmada: 'A gravação não foi confirmada. Confira o histórico antes de tentar novamente.',
                    sem_crm_aberto: 'Contrato não registrado, pois a aba está fechada. O resumo ficou apenas no Salesforce.',
                    crm_sem_confirmacao: 'O CRM não confirmou o processo. Confira conexão, login e resultado da pesquisa.'
                };
                mostrarAvisoNaLogo(newVal.motivo === 'duplicado' ? 'Registro cancelado' : 'Falha no registro!', motivos[newVal.motivo] || 'Não foi possível confirmar o registro. Confira o histórico antes de tentar novamente.', 'error', 8000);
            } else if (newVal.status === 'mismatch') {
                mostrarAvisoNaLogo(
                    'Dados divergentes da CredPago',
                    'O contrato informado divergiu do contrato aberto na CredPago.',
                    'error',
                    8000
                );
            }
            GM_setValue('sf_crm_feedback', null);
        }

        GM_addValueChangeListener('sf_crm_feedback', (k, o, n) => checarFeedback(n));
        setInterval(() => checarFeedback(GM_getValue('sf_crm_feedback', null)), 800);

        function extrairTextoDeElemento(el) {
            if (!el) return '';
            if (typeof el.value === 'string' && el.value.trim().length > 0) return el.value.trim();
            return (el.innerText || el.textContent || '').trim();
        }

        // CAPTURA INSTANTÂNEA (< 1ms) - SEM VARRER O DOM COMPLETO
        // Busca que atravessa o shadow DOM do Lightning (textarea da Descrição, combobox de Status)
        // v2.5: busca cirúrgica. Só desce em shadow roots de componentes Lightning (tags com hífen),
        // com conjunto de visitados, limite de profundidade e orçamento de tempo — nunca congela a tela.
        const HOSTS_SEL = 'lightning-button, lightning-textarea, lightning-input-rich-text, lightning-combobox, lightning-picklist, lightning-base-combobox, lightning-primitive-input-simple, lightning-record-edit-form, records-record-picklist, records-record-layout-item, records-record-layout-row, records-record-layout-section, records-record-layout-block, records-lwc-record-layout, records-record-edit, records-record-layout-base-input, records-record-layout-text-area, force-record-layout-item, force-record-layout-section, force-record-layout-row, force-record-layout-block, force-detail-panel, records-base-record-form, lightning-input-field, lightning-textarea-field, force-chatter-publisher, lightning-formatted-rich-text';
        function deepQueryAll(sel, root = document, out = [], ctx = null) {
            ctx = ctx || { vistos: new Set(), fim: performance.now() + 25, prof: 0 };
            if (!root || ctx.vistos.has(root) || ctx.prof > 12 || performance.now() > ctx.fim) return out;
            ctx.vistos.add(root);
            try { root.querySelectorAll(sel).forEach((el) => { if (!out.includes(el)) out.push(el); }); } catch (e) {}
            let hosts = [];
            try { hosts = root.querySelectorAll(HOSTS_SEL); } catch (e) {}
            if (root.host && root.host.shadowRoot === root && root.children) for (const c of root.children) if (c.shadowRoot) hosts = [...hosts, c];
            ctx.prof++;
            for (const h of hosts) { if (h.shadowRoot) deepQueryAll(sel, h.shadowRoot, out, ctx); if (performance.now() > ctx.fim) break; }
            ctx.prof--;
            return out;
        }
        // Cache por clique: texto e status são lidos uma única vez por botão em ~1,5 s.
        const cacheClique = { btn: null, tipo: null, t: 0, texto: undefined, status: undefined };
        function cacheDo(botaoAlvo, tipoAcao) {
            if (cacheClique.btn !== botaoAlvo || cacheClique.tipo !== tipoAcao || Date.now() - cacheClique.t > 1500) {
                Object.assign(cacheClique, { btn: botaoAlvo, tipo: tipoAcao, t: Date.now(), texto: undefined, status: undefined });
            }
            return cacheClique;
        }
        function textoCache(tipoAcao, botaoAlvo) { const c = cacheDo(botaoAlvo, tipoAcao); if (c.texto === undefined) c.texto = obterTextoParaSincronizacao(tipoAcao, botaoAlvo); return c.texto; }
        function statusCache(tipoAcao, botaoAlvo) { const c = cacheDo(botaoAlvo, tipoAcao); if (c.status === undefined) c.status = statusDoFormulario(botaoAlvo); return c.status; }
        const TEM_ID = /contrato|cpf/i;
        // v2.16.5: leitura local ao formulário/atendimento, atravessando hosts Lightning sem ler o chat inteiro.
        function paiOuHost(el) { return el && (el.parentElement || el.getRootNode?.().host) || null; }
        function visivelNoAtendimento(el) {
            if (!el || !el.isConnected) return false;
            for (let n = el, i = 0; n && i < 50; n = paiOuHost(n), i++) {
                if (n.hidden || n.getAttribute?.('aria-hidden') === 'true' || n.classList?.contains('slds-hide')) return false;
                const st = window.getComputedStyle(n);
                if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse' || st.opacity === '0') return false;
            }
            return true;
        }
        function raizDaAcao(el) {
            for (let n = el, i = 0; n && i < 30; n = paiOuHost(n), i++) {
                if (n.matches?.('.forceChatterPublisher, .cuf-publisher, force-chatter-publisher, records-record-edit, lightning-record-edit-form, form, .slds-modal__container, [role="dialog"], [role="tabpanel"], .tabContent, .oneWorkspaceTabWrapper, .oneRecordHomeFlexipage2')) return n;
            }
            return document;
        }
        function dentroDaRaiz(el, raiz) {
            if (raiz === document) return true;
            for (let n = el, i = 0; n && i < 50; n = paiOuHost(n), i++) if (n === raiz) return true;
            return false;
        }
        function focoProfundo() {
            let el = document.activeElement;
            for (let i = 0; i < 12 && el?.shadowRoot?.activeElement; i++) el = el.shadowRoot.activeElement;
            return el;
        }
        function textoDeResumo(el) {
            if (!visivelNoAtendimento(el) || !el.matches?.('textarea, input, [contenteditable="true"]')) return '';
            const txt = extrairTextoDeElemento(el);
            return txt.length > 10 && TEM_ID.test(txt) && /(?:Nome\s+Completo|N[uú]mero\s+do\s+caso|Caso|Solicita[cç][aã]o|Resolu[cç][aã]o)\s*:/i.test(txt) ? txt : '';
        }
        // Status escolhido no formulário de Detalhes do Caso (ex.: "Resolvido", "Pendente")
        function statusDoFormulario(botaoAlvo) {
            const raiz = raizDaAcao(botaoAlvo || focoProfundo());
            const cands = deepQueryAll('lightning-combobox, lightning-picklist, records-record-picklist', raiz);
            const valores = new Set();
            for (const c of cands) {
                if (!visivelNoAtendimento(c)) continue;
                const label = (c.label || (c.getAttribute && c.getAttribute('label')) || '').trim().toLowerCase();
                const lblEl = !label && c.shadowRoot ? c.shadowRoot.querySelector('label, .slds-form-element__label') : null;
                const nome = (label || (lblEl ? lblEl.textContent : '')).replace(/\*/g, '').trim().toLowerCase();
                if (nome !== 'status') continue;
                let v = c.value;
                if (!v && c.shadowRoot) { const b = c.shadowRoot.querySelector('button, input'); if (b) v = b.getAttribute('data-value') || b.value || b.textContent; }
                if (v) valores.add(String(v).trim());
            }
            for (const btn of deepQueryAll('button[name="Status"], input[name="Status"]', raiz)) {
                if (!visivelNoAtendimento(btn)) continue;
                const v = String(btn.getAttribute('data-value') || btn.value || btn.textContent || '').trim();
                if (v) valores.add(v);
            }
            return valores.size === 1 ? Array.from(valores)[0] : '';
        }

        function obterTextoParaSincronizacao(tipoAcao, botaoAlvo) {
            const foco = focoProfundo();
            const containerAlvo = raizDaAcao(botaoAlvo || foco);
            // Foco só é evidência quando pertence ao mesmo formulário do botão.
            if (dentroDaRaiz(foco, containerAlvo)) {
                const txt = textoDeResumo(foco);
                if (txt) return txt;
            }
            const seletores = tipoAcao === 'compartilhar'
                ? ['div.ql-editor', '.cuf-publisherRichText div[contenteditable="true"]', 'textarea.cuf-publisherTextarea', 'div[contenteditable="true"]', 'textarea']
                : ['textarea[name="Description"]', 'textarea[aria-label*="Descrição" i]', 'textarea[aria-label*="Description" i]', 'lightning-textarea textarea', 'textarea.slds-textarea', 'textarea', 'div.ql-editor', 'div[contenteditable="true"]'];
            const textos = new Set();
            // Uma busca limitada; nunca sai do formulário para buscar resumo em outro atendimento.
            for (const el of deepQueryAll(seletores.join(', '), containerAlvo)) {
                if (el === botaoAlvo || el.contains(botaoAlvo)) continue;
                const txt = textoDeResumo(el);
                if (txt) textos.add(txt);
            }
            return textos.size === 1 ? Array.from(textos)[0] : '';
        }
        function botaoPublicarDoEditor(campo) {
            if (!visivelNoAtendimento(campo) || !textoDeResumo(campo)) return null;
            const raiz = raizDaAcao(campo);
            if (raiz === document) return null;
            const botoes = deepQueryAll('button, lightning-button, input[type="submit"]', raiz).filter((b) => {
                if (!visivelNoAtendimento(b) || b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
                const t = String(b.innerText || b.textContent || b.value || b.getAttribute('label') || '').trim().toLowerCase();
                return t === 'compartilhar' || t === 'share' || /publishersharebutton/i.test(String(b.className || ''));
            });
            const unicos = botoes.filter((b) => !botoes.some((host) => host !== b && host.shadowRoot?.contains(b)));
            return unicos.length === 1 ? unicos[0] : null;
        }

        function obterContratosAbertosNoCRM() {
            try {
                const registry = GM_getValue('crm_open_contracts', {});
                const agora = Date.now();
                const abertos = [];

                for (const [id, info] of Object.entries(registry)) {
                    if (info && info.contrato && (agora - (info.lastSeen || 0) < 300000)) {
                        abertos.push(String(info.contrato));
                    }
                }
                return Array.from(new Set(abertos));
            } catch (e) {
                return [];
            }
        }
        function obterCpfsAbertosNoCRM() {
            const registry = GM_getValue('crm_open_contracts', {}); const out = [];
            for (const info of Object.values(registry || {})) if (info && Array.isArray(info.cpfs) && Date.now() - (info.lastSeen || 0) < 300000) out.push(...info.cpfs);
            return Array.from(new Set(out));
        }

        // v2.17.0: confirma na hora se a aba do CredPago ainda existe. A aba aberta responde ao sinal
        // (ou ao próprio batimento de 2 s); uma aba fechada não responde, mesmo que o registro antigo ainda exista.
        function crmVivo(esperaMs) {
            const t = Date.now();
            GM_setValue('loft_sync_ping', t);
            return new Promise((ok) => setTimeout(() => {
                const vivos = Object.values(GM_getValue('crm_open_contracts', {}) || {}).filter((i) => i && (i.lastSeen || 0) >= t - 2500);
                ok({
                    contratos: Array.from(new Set(vivos.filter((i) => i.contrato).map((i) => String(i.contrato)))),
                    cpfs: Array.from(new Set(vivos.flatMap((i) => (Array.isArray(i.cpfs) ? i.cpfs : []))))
                });
            }, esperaMs));
        }
        // Contrato com CPF no resumo e CredPago fechado: não fica "aguardando CRM"; vira não registrado na hora.
        // A publicação segue guardada para que um registro manual posterior no CRM seja reconhecido.
        // Uma aba do CredPago que assumiu a entrega (disputa ou gravação) prova que o CRM estava aberto.
        function entregaAssumida(dados) {
            return GM_getValue('sf_consumed_ids', []).includes(dados.id) || GM_getValue('sf_consumed_id', '') === dados.id || !!GM_getValue('sf_claim_' + dados.id, null);
        }
        // v2.21.3: cada entrega é conferida sozinha: só segue para o CRM a que tem o próprio contrato (ou CPF,
        // quando não há contrato no resumo) aberto em uma aba viva no momento do clique. As demais não esperam.
        function abaAbertaPara(dados, vivo) {
            return dados.contractNumber ? vivo.contratos.includes(String(dados.contractNumber)) : !!dados.cpf && vivo.cpfs.includes(dados.cpf);
        }
        function concluirSemCrmAberto(dados) {
            if (entregaAssumida(dados)) return;
            GM_setValue('loft_sync_entregas', GM_getValue('loft_sync_entregas', []).filter((x) => x.dados.id !== dados.id));
            GM_setValue('loft_sync_pub_pausadas', [...GM_getValue('loft_sync_pub_pausadas', []).filter((x) => Date.now() - x.timestamp < 2 * 86400000), { id: dados.id, text: dados.text, timestamp: dados.timestamp, origem: dados.origem, dados: { ...dados } }].slice(-200));
            concluirPublicacao(dados, 'sem_crm_aberto');
        }

        // ---- Pendenciamento automático: acompanha o Status dos Casos nas sub-abas dos chats ----
        // Quando um Caso passa para "Pendente" sem o analista ter salvo nada nos últimos 30 s
        // (ou o Salesforce escreve "pendenciado automaticamente"), o painel recebe
        // "Encerrado automaticamente no pendenciamento". Cada Caso é informado uma única vez.
        // ---- v2.18.0: menções de CPF e contrato no chat ----
        // O chat é lido só no navegador, quando um caso é resolvido sem resumo. Ao painel vai apenas o indicador
        // (cpf_contrato | cpf | contrato | nenhum | nao_lido): nunca o texto, o CPF ou o número citado.
        const CHAT_VALORES = ['cpf_contrato', 'cpf', 'contrato', 'nenhum', 'nao_lido'];
        // v2.19.1: por que o chat ficou "não lido" (sem_vinculo | sem_mensagens | quadro): só o código, para diagnóstico.
        const diagChat = new Map();
        const RX_DATA_HORA = /\d{1,2}\/\d{1,2}\/\d{2,4},?\s*\d{1,2}:\d{2}(:\d{2})?/g;
        const RX_CAMPO_CHAT = /digite\s+(aqui\s+)?(sua|a)\s+mensagem|enviar\s+a\s+mensagem|type\s+(a|your)\s+message/i;
        const SEL_MSG_CHAT = '.slds-chat-message__text, .slds-chat-message__body, [class*="chat-message"], [class*="chatMessage"], [class*="message-bubble"], [class*="messageBubble"], lightning-conversation-message, conversation-message, c-chat-message, c-omni-talk-chat-message, [data-message-id]';
        const SEL_PAINEL = '[role="tabpanel"], .tabContent, .oneWorkspaceTabWrapper, .oneRecordHomeFlexipage2';
        function raizesAbertas(raiz) {
            const out = [raiz], fim = performance.now() + 120;
            for (let i = 0; i < out.length && out.length < 400 && performance.now() < fim; i++) {
                let els = []; try { els = out[i].querySelectorAll('*'); } catch (e) {}
                for (const el of els) if (el.shadowRoot && !out.includes(el.shadowRoot)) out.push(el.shadowRoot);
            }
            return out;
        }
        function buscarNoChat(sel, raiz) { const out = []; for (const r of raizesAbertas(raiz)) { try { r.querySelectorAll(sel).forEach((el) => out.push(el)); } catch (e) {} } return out; }
        function mensagensDe(raiz, filtro) {
            const els = buscarNoChat(SEL_MSG_CHAT, raiz).filter((el) => !el.closest?.('#loft-sync-container, #loft-sync-modal') && (!filtro || filtro(el))).slice(0, 3000);
            const folhas = els.filter((el) => !els.some((o) => o !== el && el.contains(o)));
            const lidas = [...new Set(folhas.map((el) => String(el.innerText || el.textContent || '').trim().slice(0, 2000)).filter(Boolean))].slice(-600);
            return lidas.length ? lidas : mensagensPeloCampo(raiz, filtro);
        }
        // v2.19.1: chat sem marcação padrão do Salesforce (WhatsApp/Omni Talk): parte do campo "Digite aqui sua
        // mensagem", sobe até o bloco que traz os horários das mensagens e lê cada trecho de texto, na ordem.
        function mensagensPeloCampo(raiz, filtro) {
            const out = [];
            for (const campo of buscarNoChat('textarea, input, [contenteditable="true"], [role="textbox"]', raiz)) {
                const dica = ['placeholder', 'aria-label', 'data-placeholder', 'aria-placeholder'].map((a) => campo.getAttribute(a) || '').join(' ');
                if (!RX_CAMPO_CHAT.test(dica) || campo.closest?.('#loft-sync-container, #loft-sync-modal') || (filtro && !filtro(campo))) continue;
                let bloco = null;
                for (let n = paiOuHost(campo), i = 0; n && i < 14 && n.tagName !== 'BODY' && n.tagName !== 'HTML'; n = paiOuHost(n), i++) {
                    let txt = String(n.textContent || '');
                    if (!txt.match(RX_DATA_HORA)) txt = raizesAbertas(n).map((r) => String(r.textContent || '')).join(' ');
                    if (txt.match(RX_DATA_HORA)) { bloco = n; break; }
                    if (n.matches?.(SEL_PAINEL)) break;
                }
                if (!bloco) continue;
                for (const r of raizesAbertas(bloco)) {
                    let w = null; try { w = (r.ownerDocument || r).createTreeWalker(r, 4); } catch (e) { continue; }
                    for (let t = w.nextNode(), k = 0; t && k < 6000; t = w.nextNode(), k++) {
                        const pai = t.parentElement;
                        if (!pai || /^(SCRIPT|STYLE|TEXTAREA|INPUT|BUTTON|OPTION)$/.test(pai.tagName) || pai.closest?.('#loft-sync-container, #loft-sync-modal')) continue;
                        const v = String(t.nodeValue || '').replace(RX_DATA_HORA, ' ').trim().slice(0, 2000);
                        if (v) out.push(v);
                    }
                }
            }
            return out.slice(-600);
        }
        // Contrato só conta junto da palavra "contrato" ou como resposta (até 6 mensagens depois) a quem citou "contrato".
        function mencoesNoChat(mensagens) {
            const msgs = (Array.isArray(mensagens) ? mensagens : [mensagens]).map((m) => String(m || '').replace(RX_DATA_HORA, ' ').replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, ' ').replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, ' '));
            const cpf = msgs.some((m) => cpfsNoTexto(m).length > 0);
            const numContrato = (b) => { const t = String(b || ''); if (/\d{3}\.?\d{3}\.?\d{3}-?\d{2}/.test(t)) return false; const d = t.replace(/\D/g, ''); return d.length >= 4 && d.length <= 10 && !/^(19|20)\d\d$/.test(d); };
            let contrato = false;
            for (let i = 0; i < msgs.length && !contrato; i++) {
                if (!/contrato/i.test(msgs[i])) continue;
                for (const m of msgs[i].matchAll(/contrato[^\d\n]{0,40}?(\d[\d.\-\/]{2,14}\d)(?!\d)/gi)) if (numContrato(m[1])) { contrato = true; break; }
                for (let j = i + 1; j <= i + 6 && j < msgs.length && !contrato; j++) { const r = /^\D{0,20}(\d[\d.\-\/]{2,14}\d)\D{0,10}$/.exec(msgs[j].trim()); if (r && numContrato(r[1])) contrato = true; }
            }
            return cpf && contrato ? 'cpf_contrato' : cpf ? 'cpf' : contrato ? 'contrato' : 'nenhum';
        }
        function painelDe(el) { for (let n = el, i = 0; n && i < 60; n = paiOuHost(n), i++) if (n.matches?.(SEL_PAINEL)) return n; return null; }
        // Só aceita o chat de um painel comprovadamente ligado ao caso: o próprio painel do caso, ou um painel
        // que cita apenas este caso (ID) ou traz o número dele. Na dúvida, o chat fica como "não lido".
        // Devolve null quando o painel não traz evidência nenhuma (v2.19.1: aí vale o painel de fora, pois o chat
        // costuma ficar numa aba interna da sessão de mensagens, sem o caso escrito nela).
        function painelDoCaso(painel, id, numero, raiz) {
            if (raiz !== document.body && (painel === raiz || raiz.contains(painel))) return true;
            const ids = new Set();
            for (const el of buscarNoChat('a[href*="500"], [data-recordid^="500"], [data-record-id^="500"]', painel)) {
                const dr = el.getAttribute('data-recordid') || el.getAttribute('data-record-id');
                const m = dr ? /^(500[A-Za-z0-9]{12})/.exec(dr) : /\/(500[A-Za-z0-9]{12})(?:[A-Za-z0-9]{3})?(?:[\/?#]|$)/.exec(el.getAttribute('href') || '');
                if (m) ids.add(m[1]);
            }
            if (ids.size) return ids.size === 1 && ids.has(id);
            return numero && new RegExp('(?<!\\d)' + numero + '(?!\\d)').test(String(painel.innerText || painel.textContent || '').slice(0, 40000)) ? true : null;
        }
        function perguntarAoFrame(f) {
            return new Promise((res) => {
                const req = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
                const fim = (v) => { window.removeEventListener('message', ouvir); res(v); };
                const ouvir = (ev) => { const d = ev.data; if (ev.source === f.contentWindow && d && d.source === 'loft-sync' && d.cmd === 'chat-mencoes-res' && d.req === req) fim(CHAT_VALORES.includes(d.chat) ? d.chat : 'nao_lido'); };
                window.addEventListener('message', ouvir);
                try { f.contentWindow.postMessage({ source: 'loft-sync', cmd: 'chat-mencoes', req }, '*'); } catch (e) { fim('nao_lido'); return; }
                setTimeout(() => fim('nao_lido'), 1500);
            });
        }
        async function lerChatDoCaso(id, raiz) {
            const numero = (/\bCaso\s*:?\s*(\d{6,12})\b/i.exec(String(raiz.innerText || raiz.textContent || '').slice(0, 20000)) || [])[1] || '';
            const aceitos = new Map();
            const doCaso = (el) => {
                for (let p = painelDe(el), i = 0; p && i < 8; p = painelDe(paiOuHost(p)), i++) {
                    if (!aceitos.has(p)) aceitos.set(p, painelDoCaso(p, id, numero, raiz));
                    const v = aceitos.get(p);
                    if (v !== null) return v;
                }
                return false;
            };
            const partes = [];
            const msgs = mensagensDe(document, doCaso);
            if (msgs.length) partes.push(mencoesNoChat(msgs));
            for (const f of buscarNoChat('iframe', document).filter(doCaso).slice(0, 6)) {
                let doc = null; try { doc = f.contentDocument; } catch (e) {}
                if (doc && doc.body) { const m = mensagensDe(doc); if (m.length) partes.push(mencoesNoChat(m)); }
                else partes.push(await perguntarAoFrame(f));
            }
            const lidas = partes.filter((x) => x && x !== 'nao_lido');
            if (!lidas.length) { diagChat.set(id, partes.length ? 'quadro' : [...aceitos.values()].includes(true) ? 'sem_mensagens' : 'sem_vinculo'); return 'nao_lido'; }
            const cpf = lidas.some((x) => x.includes('cpf')), contrato = lidas.some((x) => x.includes('contrato'));
            return cpf && contrato ? 'cpf_contrato' : cpf ? 'cpf' : contrato ? 'contrato' : 'nenhum';
        }
        // Dentro de um quadro de chat do Salesforce: responde só o indicador, e só a uma página do Salesforce.
        if (window.top !== window.self) window.addEventListener('message', (ev) => {
            const d = ev.data;
            if (!d || d.source !== 'loft-sync' || d.cmd !== 'chat-mencoes' || typeof d.req !== 'string' || !/^https:\/\/[a-z0-9.-]+\.(force\.com|salesforce\.com)$/i.test(ev.origin)) return;
            let chat = 'nao_lido';
            try { const m = mensagensDe(document); if (m.length) chat = mencoesNoChat(m); } catch (e) {}
            try { ev.source.postMessage({ source: 'loft-sync', cmd: 'chat-mencoes-res', req: d.req.slice(0, 40), chat }, ev.origin); } catch (e) {}
        });
        // ---- fim das menções no chat ----

        let ultimaAcaoManual = 0;
        const marcarManual = (ev) => {
            const path = ev.composedPath ? ev.composedPath() : [ev.target];
            if (path.some((n) => n && n.tagName && (n.tagName === 'BUTTON' || n.getAttribute?.('role') === 'option' || /COMBOBOX|PICKLIST/.test(n.tagName)))) ultimaAcaoManual = Date.now();
        };
        document.addEventListener('click', marcarManual, true);
        document.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') ultimaAcaoManual = Date.now(); }, true);
        // v2.16.0: resumos publicados por atalho (Ctrl/Cmd+Enter) não passam pelo clique do botão.
        // Guarda só a estrutura do resumo (nº do caso + contrato/CPF) para o CRM relacionar a entrada pelo caso.
        document.addEventListener('keydown', (ev) => {
            if (!IS_SALESFORCE || ev.key !== 'Enter' || !(ev.ctrlKey || ev.metaKey) || ev.repeat || ev.isComposing || bypassConfirmacao) return;
            try {
                const path = ev.composedPath ? ev.composedPath() : [ev.target];
                const campo = path.find((n) => n && (n.isContentEditable || n.tagName === 'TEXTAREA'));
                // v2.16.3: Ctrl/Cmd+Enter no editor do Publicar segue o mesmo fluxo do botão Compartilhar
                // (avisos, registro no CRM e reflexo no painel), em vez de publicar sem passar pela extensão.
                const btn = campo ? botaoPublicarDoEditor(campo) : null;
                if (btn) { ev.preventDefault(); ev.stopImmediatePropagation(); clicarUmaVez(btn); return; }
                const texto = campo ? String(campo.innerText || campo.value || '') : '';
                const caso = numeroCasoDe(texto);
                if (!caso || !/Resolu[cç][aã]o\s*:/i.test(texto) || !(extrairNumeroContrato(texto) || extrairCpf(texto))) return;
                const id = 'atalho-' + caso + '-' + Date.now().toString(36);
                GM_setValue('loft_sync_pub_pausadas', [...GM_getValue('loft_sync_pub_pausadas', []).filter((x) => Date.now() - x.timestamp < 2 * 86400000), { id, text: texto.slice(0, 4000), timestamp: Date.now(), origem: 'compartilhar', caso }].slice(-200));
                const cid = caseIdDe(location.href); if (cid) marcarCasoVisto(cid);
            } catch (e) {}
        }, true);
        const K_AUTO_PEND = 'loft_auto_pend_reportados';
        const statusVistos = new Map();
        const TXT_AUTO = /pendenciad[oa]s?\s+automaticamente|automatically\s+(set\s+to\s+)?pending/i;
        function idDoCaso(raiz) {
            const el = raiz.querySelector('[data-recordid^="500"], [data-record-id^="500"]');
            const v = el && (el.getAttribute('data-recordid') || el.getAttribute('data-record-id'));
            if (v) return v.slice(0, 15);
            for (const a of raiz.querySelectorAll('a[href*="/Case/500"], a[href*="/r/500"]')) { const m = /(500[A-Za-z0-9]{12})/.exec(a.getAttribute('href') || ''); if (m) return m[1]; }
            if (raiz.contains(document.activeElement) || raiz === document.body) { const m = /\/Case\/(500[A-Za-z0-9]{12})/.exec(location.pathname); if (m) return m[1]; }
            return null;
        }
        // v2.22.0: responde às consultas da aba da CredPago — existe, nesta aba do Salesforce, resumo com aquele contrato?
        // "sem_resumo" só com o caso aberto aqui; depois disso segue olhando para reconhecer a correção.
        function responderConsultasSF() {
            const abertas = GM_getValue(K_SF_CONSULTAS, []).filter((c) => c && Date.now() - c.t < SF_CONSULTA_MS && c.sf !== 'com_resumo');
            if (!abertas.length || !document.body) return;
            let texto = String(document.body.innerText || '').slice(0, 400000) + '\n' + String(document.body.textContent || '').slice(0, 400000);
            for (const el of deepQueryAll('textarea, lightning-formatted-text, lightning-formatted-rich-text')) texto += '\n' + String(el.value || el.textContent || '').slice(0, 20000);
            const casoAberto = !!idDoCaso(document.body);
            // v2.27.8: só o que está visível e o caso do endereço da tela ligam um registro sem número do caso a este atendimento.
            const visivel = String(document.body.innerText || '').slice(0, 400000);
            const casoDaTela = caseIdDe(location.href);
            const achados = {};
            for (const c of abertas) {
                let r = resumoNoSalesforce(texto, [c.contrato, c.alt], c.caso, casoAberto, casoDaTela ? visivel : undefined, c.cpfs);
                // v2.27.9: o registro traz o endereço deste caso; com ele aberto na tela e sem resumo, é "sem resumo".
                if (!r && c.caseId && casoDaTela === c.caseId) r = 'sem_resumo';
                if (r && r !== c.sf && (r === 'com_resumo' || c.sf === 'nao_verificado')) achados[c.id] = r;
            }
            if (!Object.keys(achados).length) return;
            const lista = GM_getValue(K_SF_CONSULTAS, []);
            for (const c of lista) {
                const r = achados[c.id];
                if (!r || c.sf === 'com_resumo' || c.sf === r) continue;
                c.sf = r;
                // O atendimento só é ligado ao registro quando a tela aberta é a de um caso que cita o contrato ou o CPF.
                const ligado = !!casoDaTela && (c.caseId ? casoDaTela === c.caseId : citaNoSalesforce(visivel, [c.contrato, c.alt, ...(c.cpfs || [])]));
                const casoId = c.caseId || (ligado ? casoDaTela : '');
                enviarTelemetriaAoPainel(c.contrato, 'compartilhar', 'manual', undefined, casoId ? { id: c.id, sf: r, caso: c.caso || undefined, t: c.t, case_id: casoId } : { id: c.id, sf: r, caso: c.caso || undefined, t: c.t, semCaso: true });
            }
            GM_setValue(K_SF_CONSULTAS, lista);
        }
        GM_addValueChangeListener(K_SF_CONSULTAS, () => { try { responderConsultasSF(); } catch (e) {} });
        // v2.24.0: a tela só é lida quando chega uma consulta, quando o analista troca de caso e, para consultas
        // recentes (30 min), a cada 1 min. Antes a tela inteira era lida a cada 5 s enquanto houvesse consulta aberta.
        let telaConsultada = '', voltasConsulta = 0;
        setInterval(() => {
            try {
                const abertas = GM_getValue(K_SF_CONSULTAS, []).filter((c) => c && Date.now() - c.t < SF_CONSULTA_MS && c.sf !== 'com_resumo');
                if (!abertas.length) return;
                if (location.href !== telaConsultada) { telaConsultada = location.href; setTimeout(() => { try { responderConsultasSF(); } catch (e) {} }, 2500); return; }
                if (++voltasConsulta % 12 === 0 && abertas.some((c) => Date.now() - c.t < SF_CONSULTA_ATIVA_MS)) responderConsultasSF();
            } catch (e) {}
        }, 5000);
        function statusesDasSubAbas() {
            const out = [];
            const itens = deepQueryAll('records-record-layout-item, records-highlights-details-item, force-highlights-details-item, force-record-layout-item');
            for (const it of itens) {
                const txt = (it.innerText || (it.shadowRoot && it.shadowRoot.textContent) || '').split('\n').map((x) => x.trim()).filter(Boolean);
                if (!txt.length || !/^status( do caso)?$/i.test(txt[0].replace(/\*/g, '').trim())) continue;
                const valor = (txt[1] || '').replace(/^editar.*$/i, '').trim();
                if (!valor) continue;
                const raiz = it.closest('.tabContent, [role="tabpanel"], .oneWorkspaceTabWrapper, .windowViewMode-normal, .oneRecordHomeFlexipage2, .flexipageComponent') || document.body;
                const id = idDoCaso(raiz);
                if (id) out.push({ id, valor, raiz });
            }
            return out;
        }
        // v2.19.1: resolvido sem publicação pela extensão em 20 s (antes 1 min) → "Resolvido sem registro". Se também não há
        // resumo no caso, informa se o chat citou CPF e contrato (crítico de monitoria no painel).
        function casoImprodutivo(raiz) {
            try {
                const linhasDe = (el) => String(el.innerText || (el.shadowRoot && el.shadowRoot.textContent) || '').split('\n').map((x) => x.trim()).filter(Boolean);
                const itens = deepQueryAll('records-record-layout-item, records-highlights-details-item, force-highlights-details-item, force-record-layout-item', raiz).map(linhasDe);
                const selecionados = deepQueryAll('[role="treeitem"][aria-selected="true"]', raiz).map((el) => {
                    const cadeia = [];
                    for (let n = el, i = 0; n && i < 12; n = paiOuHost(n), i++) if (n.getAttribute && n.getAttribute('role') === 'treeitem') cadeia.push(linhasDe(n)[0] || '');
                    return cadeia;
                });
                return tabulacaoImprodutiva(itens, selecionados, String(raiz.innerText || '').slice(0, 60000).split('\n'));
            } catch (e) { return false; }
        }
        // v2.27.0 (Versão Backoffice): lê a tela só no instante em que o status muda (nenhuma verificação periódica nova).
        const K_BO = 'loft_bo_vistos';
        function evidenciasBackoffice(raiz) {
            const linhasDe = (el) => String(el.innerText || (el.shadowRoot && el.shadowRoot.textContent) || '').split('\n').map((x) => x.trim()).filter(Boolean);
            const ligaConta = (el) => { try { return deepQueryAll('a[href*="/001"], [data-recordid^="001"], [record-id^="001"]', el).length > 0; } catch (e) { return false; } };
            const itens = deepQueryAll('records-record-layout-item, records-highlights-details-item, force-highlights-details-item, force-record-layout-item', raiz).map((it) => {
                const l = linhasDe(it);
                return { rotulo: l[0] || '', valor: l.slice(1).filter((x) => !/^(editar|edit|alterar|change)\b/i.test(x)).join(' '), link: ligaConta(it) };
            });
            // Cartão "Detalhes do contato": só no painel mais próximo do caso que o contenha (a sessão do mesmo atendimento).
            const cartoes = [], caixas = new Set();
            for (let n = raiz, i = 0; n && i < 60 && !cartoes.length; n = paiOuHost(n), i++) {
                if (n !== raiz && !(n.matches && n.matches(SEL_PAINEL))) continue;
                const amplo = n === document.body || n === document.documentElement;
                for (const h of deepQueryAll('h2, h3, strong, .slds-card__header-title', n)) {
                    if (boNorm(h.textContent) !== 'detalhes do contato' || (amplo && !visivelNoAtendimento(h))) continue;
                    for (let box = paiOuHost(h), k = 0; box && k < 8; box = paiOuHost(box), k++) {
                        const t = String(box.innerText || box.textContent || '');
                        if (!/Nome da Conta\s*:/i.test(t)) continue;
                        if (!caixas.has(box)) { caixas.add(box); cartoes.push({ texto: t.slice(0, 4000), link: ligaConta(box) }); }
                        break;
                    }
                }
            }
            const texto = String(raiz.innerText || '').slice(0, 20000);
            const doCampo = itens.find((it) => /^numero do caso$|^case number$/.test(boNorm(it.rotulo)));
            const caso = (doCampo && (/\d{6,12}/.exec(doCampo.valor) || [])[0]) || (/\bCaso\s*:?\s*(\d{6,12})\b/i.exec(texto) || [])[1] || '';
            return { itens, cartoes, texto, caso };
        }
        // tipo: 'pendente' (abre o relógio da pendência) ou 'resolvido' (fecha o relógio e informa o vínculo da conta).
        // Só o Resolvido encerra a pendência (decisão do dono). Vai pela mesma fila do script; vale também pausado e em "só monitoramento".
        function reportarBackoffice(tipo, id, raiz) {
            try {
                if (!REPORTA_CONTAS) return;
                id = String(id || '').slice(0, 15);
                if (!/^500[A-Za-z0-9]{12}$/.test(id)) return;
                const agora = Date.now();
                const vistos = GM_getValue(K_BO, {});
                for (const k of Object.keys(vistos)) if (agora - ((vistos[k] || {}).t || 0) > 7 * 86400000) delete vistos[k];
                const v = vistos[id];
                if (v && v.s === tipo && agora - v.t < 600000) return; // outra aba já avisou a mesma mudança
                vistos[id] = { s: tipo, t: agora };
                GM_setValue(K_BO, vistos);
                const ev = evidenciasBackoffice(raiz);
                const item = { bo: tipo, case_id: id, caso: ev.caso || undefined, url: `${location.origin}/lightning/r/Case/${id}/view`, ocorrido_em: agora, event_id: `bo-${tipo}-${id}-${agora.toString(36)}`, release: RELEASE_SYNC, _fid: novoFid() };
                if (tipo === 'resolvido') Object.assign(item, vinculoDaConta(ev.itens, ev.cartoes));
                if (tipo === 'pendente') item.pend_motivo = motivoPendencia(ev.itens, TXT_AUTO.test(ev.texto)) || undefined;
                const fila = GM_getValue(FILA_KEY, []);
                fila.push(item);
                GM_setValue(FILA_KEY, fila.slice(-FILA_MAX_ITENS));
                processarFilaTelemetria();
            } catch (e) { console.warn('[Loft Sync] Backoffice: aviso não registrado', e); }
        }
        // v2.27.7: o "Resolvido sem resumo" espera 3 minutos antes de ir ao painel (antes, 20 s). O analista que escreve o resumo
        // logo depois de resolver não vira alarme falso. O aviso fica guardado: se a aba fechar, é enviado na próxima abertura da página.
        // Sem leitura periódica: a tela do caso é lida ao resolver e uma única vez ao fim da espera.
        const K_SEMREG = 'loft_sync_semreg_espera';
        const ESPERA_SEM_REGISTRO_MS = 3 * 60000;
        const RE_RESUMO = /Solicita[cç][aã]o\s*:[\s\S]{0,4000}?Resolu[cç][aã]o\s*:/i;
        const raizesSemReg = new Map();
        function agendarSemRegistro(id, valor, raiz) {
            if (casoImprodutivo(raiz)) return;
            const textoRaiz = String(raiz.innerText || '').slice(0, 20000);
            const temResumo = RE_RESUMO.test(textoRaiz);
            const t = Date.now();
            const espera = GM_getValue(K_SEMREG, {});
            for (const k of Object.keys(espera)) if (t - ((espera[k] || {}).t || 0) > 3 * 86400000) delete espera[k];
            espera[id] = { t, contrato: extrairNumeroContrato(textoRaiz) || '', valor: String(valor || 'Resolvido').slice(0, 40), resumo: temResumo };
            GM_setValue(K_SEMREG, espera);
            raizesSemReg.set(id, raiz);
            const chatP = temResumo ? Promise.resolve('') : lerChatDoCaso(id, raiz).catch(() => 'nao_lido');
            // v2.21.0: avisa o analista na hora, antes de o caso virar crítico de monitoria no painel, para ele registrar o resumo.
            chatP.then((chat) => {
                const m = GM_getValue(K_SEMREG, {});
                if (m[id] && m[id].t === t) { m[id].chat = chat || ''; if (chat === 'nao_lido') m[id].chat_diag = diagChat.get(id); GM_setValue(K_SEMREG, m); }
                const visto = GM_getValue(CASOS_VISTOS, {})[id];
                if (chat === 'cpf_contrato' && !(visto && Date.now() - visto < 30 * 60000) && !casoImprodutivo(raiz)) mostrarAvisoNaLogo('Caso resolvido sem resumo!', 'O chat cita CPF e número do contrato. Registre o resumo no caso e no CRM agora para evitar pontuação na monitoria.', 'error', 60000);
            });
            setTimeout(() => { try { enviarSemRegistroVencidos(); } catch (e) {} }, ESPERA_SEM_REGISTRO_MS + 500);
        }
        // Fim da espera: publicação captada no caso (antes ou depois de resolver) descarta o aviso; resumo visível na tela do caso
        // vai como "resumo no Salesforce" (sf: com_resumo), sem afirmar falta de resumo; o resto segue como resolvido sem resumo.
        function enviarSemRegistroVencidos() {
            const espera = GM_getValue(K_SEMREG, {});
            const agora = Date.now();
            const vencidos = Object.entries(espera).filter(([, p]) => !p || agora - (p.t || 0) >= ESPERA_SEM_REGISTRO_MS);
            if (!vencidos.length) return;
            for (const [id] of vencidos) delete espera[id];
            GM_setValue(K_SEMREG, espera);
            for (const [id, p] of vencidos) {
                if (!p) continue;
                const raiz = raizesSemReg.get(id);
                raizesSemReg.delete(id);
                const naTela = !!raiz && raiz.isConnected !== false;
                // A tabulação pode ser feita logo depois de resolver: confere de novo antes de reportar.
                if (naTela && casoImprodutivo(raiz)) continue;
                const textoAgora = naTela ? String(raiz.innerText || '').slice(0, 20000) : '';
                const resumo = !!p.resumo || RE_RESUMO.test(textoAgora);
                const visto = GM_getValue(CASOS_VISTOS, {})[id];
                // Com resumo na tela, qualquer publicação já captada deste caso (até 24 h) conta; sem resumo, vale a janela de 30 min.
                if (visto && (resumo || visto > p.t - 30 * 60000)) continue;
                enviarTelemetriaAoPainel((resumo && extrairNumeroContrato(textoAgora)) || p.contrato || '', 'salvar', 'sem_registro', undefined, { url: `${location.origin}/lightning/r/Case/${id}/view`, id: `sem-reg-${id}`, case_id: id, t: p.t, status_sf: p.valor || 'Resolvido', sf: resumo ? 'com_resumo' : undefined, chat: resumo ? undefined : (p.chat || undefined), chat_diag: !resumo && p.chat === 'nao_lido' ? p.chat_diag : undefined });
            }
        }
        // Ao abrir a página: envia o que venceu com a aba fechada e reagenda o que ainda está no prazo (um temporizador por caso, sem repetição).
        try {
            enviarSemRegistroVencidos();
            for (const p of Object.values(GM_getValue(K_SEMREG, {}))) if (p && p.t) setTimeout(() => { try { enviarSemRegistroVencidos(); } catch (e) {} }, Math.max(0, p.t + ESPERA_SEM_REGISTRO_MS - Date.now()) + 500);
        } catch (e) {}
        // ETAPA-INICIO
        // v2.18.0: também capta o Resolvido feito pela barra de etapas do caso
        // (Resolvido → "Marcar como Status atual" → "Alteração de Status bem-sucedida").
        // v2.27.11: a maior parte dos Resolvidos pela barra não chegava ao painel. Agora o nome da etapa é lido sem depender
        // do texto de apoio, e a mudança vale quando a própria barra passa a mostrar o novo status (o aviso verde é só reforço).
        // O clique em Pendente pela barra também é captado. Leitura só depois do clique, sem verificação periódica nova.
        let intencaoEtapa = null;
        const SEL_ETAPA = '.slds-path__item';
        function tipoDaEtapa(el) {
            if (!el) return '';
            const titulo = deepQueryAll('.slds-path__title', el)[0];
            const dica = deepQueryAll('a[title], [data-title]', el)[0];
            return etapaTipo([titulo && titulo.textContent, dica && (dica.getAttribute('title') || dica.getAttribute('data-title')), el.getAttribute && el.getAttribute('data-name'), el.innerText || el.textContent]);
        }
        const etapaAtual = (itens) => itens.find((el) => el.classList.contains('slds-is-current'));
        function barraDe(btn, raiz) {
            // Sobe só até o painel do próprio caso (sem painel identificado, poucos níveis): nunca lê a barra de outro caso aberto.
            const limite = raiz && raiz !== document.body ? 60 : 14;
            for (let n = btn, i = 0; n && i < limite && n !== document.body; n = paiOuHost(n), i++) {
                const itens = deepQueryAll(SEL_ETAPA, n);
                if (itens.length) return { caixa: n, itens };
                if (n === raiz) break;
            }
            return { caixa: null, itens: [] };
        }
        function conferirEtapa() {
            const it = intencaoEtapa;
            if (!it || Date.now() - it.t > 20000) { intencaoEtapa = null; return; }
            const toast = [...document.querySelectorAll('.forceToastMessage, .slds-notify_toast, .toastMessage, .slds-notify--toast')].some((el) => /altera[cç][aã]o\s+d[eo]\s+status\s+bem-sucedida|status\s+(change|update)\w*\s+success/i.test(el.innerText || el.textContent || ''));
            const caixa = it.caixa && it.caixa.isConnected !== false ? it.caixa : (it.caixa && it.raiz !== document.body && it.raiz.isConnected !== false ? it.raiz : null);
            const agora = caixa ? tipoDaEtapa(etapaAtual(deepQueryAll(SEL_ETAPA, caixa))) : '';
            // Vale a barra mostrando o novo status; sem a barra na tela, vale o aviso verde junto com a etapa escolhida no clique.
            const tipo = agora && agora !== it.antes ? agora : (toast && it.alvo ? it.alvo : '');
            if (!tipo) return;
            intencaoEtapa = null;
            if (tipo === 'pendente') { statusVistos.set(it.id, 'Pendente'); reportarBackoffice('pendente', it.id, it.raiz); return; }
            reportarBackoffice('resolvido', it.id, it.raiz);
            const reportados = GM_getValue(K_AUTO_PEND, {});
            if (reportados['semreg-' + it.id] || reportados['enc-' + it.id]) return;
            reportados['semreg-' + it.id] = Date.now();
            GM_setValue(K_AUTO_PEND, reportados);
            statusVistos.set(it.id, 'Resolvido');
            agendarSemRegistro(it.id, 'Resolvido', it.raiz);
        }
        // v2.19.1: vale também com a sincronização pausada — resolvido sem resumo precisa chegar ao painel.
        document.addEventListener('click', (ev) => {
            try {
                const path = ev.composedPath ? ev.composedPath() : [ev.target];
                const btn = path.find((n) => n && n.tagName === 'BUTTON');
                const rotulo = btn ? String(btn.innerText || btn.textContent || '') : '';
                const concluir = /marcar\s+status\s+como\s+conclu/i.test(rotulo);
                if (!btn || !(concluir || /marcar\s+como\s+status\s+atual/i.test(rotulo))) return;
                const raiz = painelDe(btn) || document.body;
                const id = idDoCaso(raiz);
                if (!id) return;
                const { caixa, itens } = barraDe(btn, raiz);
                const atual = etapaAtual(itens);
                const alvoEl = concluir ? (atual ? itens[itens.indexOf(atual) + 1] : null)
                    : (itens.find((el) => el !== atual && el.classList.contains('slds-is-active')) || itens.find((el) => el !== atual && deepQueryAll('[aria-selected="true"]', el).length));
                const alvo = tipoDaEtapa(alvoEl), antes = tipoDaEtapa(atual);
                // Etapa escolhida reconhecida e que não é Resolvido nem Pendente (ou igual à atual): nada a informar.
                if (alvoEl && (!alvo || alvo === antes)) return;
                intencaoEtapa = { id, raiz, caixa, alvo, antes, t: Date.now() };
                for (const ms of [700, 1500, 3000, 5000, 8000, 12000, 18000]) setTimeout(() => { try { conferirEtapa(); } catch (e) {} }, ms);
            } catch (e) {}
        }, true);
        // ETAPA-FIM
        function verificarPendenciamentoAutomatico() {
            // v2.19.1: com a sincronização pausada só o "Resolvido sem registro" continua sendo informado.
            const reportados = GM_getValue(K_AUTO_PEND, {});
            const agora = Date.now();
            for (const k of Object.keys(reportados)) if (agora - reportados[k] > 7 * 86400000) delete reportados[k];
            let mudou = false;
            for (const { id, valor, raiz } of statusesDasSubAbas()) {
                const pend = /^pendente$|^pending$/i.test(valor);
                const antes = statusVistos.get(id);
                statusVistos.set(id, valor);
                // v2.27.0 (Versão Backoffice): só na mudança de status vista nesta aba. Caso já aberto como Pendente ou Resolvido não é avisado.
                if (antes !== undefined && antes !== valor) {
                    const eraPend = /^pendente$|^pending$/i.test(antes);
                    if (/^(resolvid|resolved)/i.test(valor)) { if (!/^(resolvid|resolved)/i.test(antes)) reportarBackoffice('resolvido', id, raiz); }
                    else if (pend && !eraPend) reportarBackoffice('pendente', id, raiz);
                }
                // Encerramento automático: Pendente → encerrado/fechado sem ação do analista (cliente sem resposta)
                const fechado = /^(encerrad|fechad|closed|resolvid|resolved)/i.test(valor);
                if (fechado && !reportados['enc-' + id] && ((antes !== undefined && /^pendente$|^pending$/i.test(antes) && agora - ultimaAcaoManual > 30000) || /encerrad[oa]s?\s+automaticamente|por inatividade/i.test((raiz.innerText || '').slice(0, 20000)) && reportados[id])) {
                    if (isPaused) continue;
                    reportados['enc-' + id] = agora; mudou = true;
                    enviarTelemetriaAoPainel(extrairNumeroContrato((raiz.innerText || '').slice(0, 20000)) || '', 'salvar', 'auto_encerrado', undefined, { url: `${location.origin}/lightning/r/Case/${id}/view`, id: `auto-enc-${id}` });
                    continue;
                }
                // v2.15.0: caso que virou Resolvido sem nenhuma publicação pela extensão em 1 min → "Resolvido sem registro".
                if (/^(resolvid|resolved)/i.test(valor) && antes !== undefined && !/^(resolvid|resolved)/i.test(antes) && !reportados['semreg-' + id]) {
                    reportados['semreg-' + id] = agora; mudou = true;
                    agendarSemRegistro(id, valor, raiz);
                    continue;
                }
                if (isPaused || !pend || reportados[id]) continue;
                const textoRaiz = (raiz.innerText || '').slice(0, 20000);
                const porTexto = TXT_AUTO.test(textoRaiz);
                const porTransicao = antes !== undefined && !/^pendente$|^pending$/i.test(antes) && agora - ultimaAcaoManual > 30000;
                if (!porTexto && !porTransicao) continue;
                reportados[id] = agora; mudou = true;
                const contrato = extrairNumeroContrato(textoRaiz) || '';
                enviarTelemetriaAoPainel(contrato, 'salvar', 'auto_pendente', undefined, { url: `${location.origin}/lightning/r/Case/${id}/view`, id: `auto-pend-${id}` });
            }
            if (mudou) GM_setValue(K_AUTO_PEND, reportados);
        }
        setInterval(() => { try { verificarPendenciamentoAutomatico(); } catch (err) {} }, 6000);
        // v2.27.3: o painel recebia a mudança de status só na volta seguinte (até 6 s). Um clique em Salvar ou na barra
        // de etapas antecipa a leitura, uma vez por clique; sem leitura periódica nova.
        let tStatusRapido = 0;
        document.addEventListener('click', (ev) => {
            try {
                const path = ev.composedPath ? ev.composedPath() : [ev.target];
                const btn = path.find((n) => n && n.tagName === 'BUTTON');
                if (!btn || !/salvar|save|marcar|conclu/i.test(String(btn.innerText || btn.textContent || '').slice(0, 60))) return;
                if (Date.now() - tStatusRapido < 1000) return;
                tStatusRapido = Date.now();
                for (const ms of [1200, 3000]) setTimeout(() => { try { verificarPendenciamentoAutomatico(); } catch (err) {} }, ms);
            } catch (e) {}
        }, true);

        // ---- Transferência de caso: botão "Transferir Caso" no card "Transferência de caso" ----
        // O caso entra no painel só como "Transferido" (nunca como resolvido ou falha).
        document.addEventListener('click', (ev) => {
            const path = ev.composedPath ? ev.composedPath() : [ev.target];
            const btn = path.find((n) => n && n.tagName && /^(BUTTON|LIGHTNING-BUTTON)$/.test(n.tagName));
            if (!btn) return;
            const t = (btn.textContent || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
            if (!/^(transferir( caso)?|avancar)$/.test(t)) return;
            const card = path.find((n) => n && n.textContent && /transferencia de caso/i.test(n.textContent.normalize('NFD').replace(/[\u0300-\u036f]/g, '')) && n.textContent.length < 4000);
            if (!card) return;
            const txt = card.textContent || '';
            const caso = (/Caso:\s*(\d{6,10})/i.exec(txt) || [])[1] || '';
            setTimeout(() => {
                const tx2 = (card.textContent || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
                if (card.isConnected && /necessario preencher|campo obrigatorio/.test(tx2)) return; // transferência não aceita
                const rep = GM_getValue(K_AUTO_PEND, {}); const k = 'transf-' + (caso || location.pathname);
                if (rep[k] && Date.now() - rep[k] < 600000) return;
                rep[k] = Date.now(); GM_setValue(K_AUTO_PEND, rep);
                const m = /\/(500[A-Za-z0-9]{12})/.exec(location.pathname);
                enviarTelemetriaAoPainel(extrairNumeroContrato(document.body.innerText.slice(0, 20000)) || '', 'salvar', 'transferido', undefined, { url: m ? `${location.origin}/lightning/r/Case/${m[1]}/view` : location.href, id: `transf-${caso || Date.now()}` });
            }, 2500);
        }, true);

        let bypassConfirmacao = false;
        let duplicidadeConfirmada = false;

        // Intercepta cliques de envio no Salesforce:
        // 1. "Compartilhar" (Feed do Chatter)
        // 2. "Salvar" (Detalhes do Caso / Record Edit)
        document.addEventListener('click', async (e) => {
            if (bypassConfirmacao) return;

            const path = e.composedPath ? e.composedPath() : [e.target];
            let tipoAcao = null; // 'compartilhar' ou 'salvar'
            let botaoAlvo = null;

            for (const el of path) {
                if (!el || !el.tagName) continue;
                const tag = el.tagName.toLowerCase();
                const txt = (el.innerText || el.value || el.textContent || '').trim().toLowerCase();
                const name = (el.getAttribute ? (el.getAttribute('name') || '') : '').toLowerCase();
                const title = (el.getAttribute ? (el.getAttribute('title') || '') : '').toLowerCase();
                const aria = (el.getAttribute ? (el.getAttribute('aria-label') || '') : '').toLowerCase();
                const role = (el.getAttribute ? (el.getAttribute('role') || '') : '').toLowerCase();
                const cls = (el.className && typeof el.className === 'string' ? el.className : '').toLowerCase();

                // REGRA 1: Aba "Publicar" APENAS abre o editor, NUNCA aciona o pop-up ou salvar!
                if (txt === 'publicar' || title === 'publicar' || aria === 'publicar' || role === 'tab') {
                    return;
                }

                // REGRA 2: Se for o botão de "Salvar tabulação" do atendimento, NÃO intercepta
                if (txt.includes('tabulação') || txt.includes('tabulacao') || title.includes('tabulação') || aria.includes('tabulação')) {
                    return;
                }

                // 1. Botão de envio real do Chatter: "Compartilhar" / "Share"
                if (
                    txt === 'compartilhar' ||
                    txt === 'share' ||
                    cls.includes('cuf-publishersharebutton') ||
                    cls.includes('publishersharebutton') ||
                    (cls.includes('slds-button_brand') && (txt === 'compartilhar' || txt === 'share'))
                ) {
                    tipoAcao = 'compartilhar';
                    botaoAlvo = (tag === 'button' || tag === 'lightning-button' || tag === 'input' || role === 'button')
                        ? el
                        : (path.find(p => p && p.tagName && (p.tagName.toLowerCase() === 'button' || p.tagName.toLowerCase() === 'lightning-button')) || el);
                    break;
                }

                // 2. Botão de salvar de Detalhes do Caso: "Salvar" / "Save"
                if (
                    txt === 'salvar' ||
                    txt === 'save' ||
                    name === 'saveedit' ||
                    name === 'save' ||
                    title === 'salvar' ||
                    (cls.includes('slds-button_brand') && (txt === 'salvar' || txt === 'save'))
                ) {
                    tipoAcao = 'salvar';
                    botaoAlvo = (tag === 'button' || tag === 'lightning-button' || tag === 'input' || role === 'button')
                        ? el
                        : (path.find(p => p && p.tagName && (p.tagName.toLowerCase() === 'button' || p.tagName.toLowerCase() === 'lightning-button')) || el);
                    break;
                }
            }

            if (!tipoAcao || !botaoAlvo) return;

            // Cada novo clique lê o conteúdo atual; os avisos desse clique reutilizam a mesma leitura.
            cacheClique.btn = null;
            // Falta de evidência não prova ausência de dados: não inventar evento para editor vazio/ambíguo.
            if (!textoCache(tipoAcao, botaoAlvo)) return;
            const origemEv = tipoAcao === 'salvar' ? 'salvar' : 'compartilhar';
            const refEv = () => { try { const tx = textoCache(tipoAcao, botaoAlvo); return extrairNumeroContrato(tx) || extrairCpf(tx) || ''; } catch (er) { return ''; } };


            if (isPaused || soMonitora()) {
                console.log('[Loft Sync] Sincronização desligada (pausa ou modo só monitoramento).');
                // v2.14.0: keep the paused publication so a later manual CRM entry turns this row into "manual".
                const idPausa = crypto.randomUUID();
                try {
                    const tx = textoCache(tipoAcao, botaoAlvo);
                    if (tx) GM_setValue('loft_sync_pub_pausadas', [...GM_getValue('loft_sync_pub_pausadas', []).filter((x) => Date.now() - x.timestamp < 2 * 86400000), { id: idPausa, text: tx, timestamp: Date.now(), origem: origemEv }].slice(-200));
                } catch (er) {}
                registrarNaoSincronizado(refEv(), origemEv, 'extensao_desativada', { id: idPausa });
                return;
            }

            // Detalhes do Caso: só sincroniza quando o Status escolhido for "Resolvido".
            // Pendente, transferido ou qualquer outro status: salva normalmente no Salesforce, sem registrar no CRM.
            if (tipoAcao === 'salvar') {
                const st = statusCache(tipoAcao, botaoAlvo).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
                if (/^transferid/.test(st)) { enviarTelemetriaAoPainel(refEv(), origemEv, 'transferido'); return; }
                if (!/^(resolvid|resolved)/.test(st)) { registrarNaoSincronizado(refEv(), origemEv, 'status_nao_resolvido', { status_sf: String(statusCache(tipoAcao, botaoAlvo) || '').trim().slice(0, 40), text: textoCache(tipoAcao, botaoAlvo) }); console.log('[Loft Sync] Status "' + (st || 'não lido') + '": não sincroniza.'); return; }
            }

            // Captura instantânea do texto (< 1ms)
            const texto = textoCache(tipoAcao, botaoAlvo);
            const contratosResumo = extrairNumerosContrato(texto);
            const contratoNumero = contratosResumo[0] || extrairNumeroContrato(texto);
            const cpf = extrairCpf(texto);
            const multiplos = contratosResumo.length > 1;
            const rotulo = multiplos ? '#' + contratosResumo.join(', #') : (contratoNumero ? '#' + contratoNumero : 'CPF ' + fmtCpf(cpf));
            // Um registro por contrato, cada um com ID de entrega próprio e confirmação no histórico daquele contrato.
            const publicarTodos = (origem, avisoSeguido) => {
                const base = 'msg_' + crypto.randomUUID();
                const lote = [];
                const alvos = multiplos ? contratosResumo : [contratoNumero ? String(contratoNumero) : ''];
                alvos.forEach((c, i) => {
                    const dados = { id: multiplos ? base + '_' + (i + 1) : base, text: texto, contractNumber: c, cpf: multiplos ? '' : (cpf || ''), origem, timestamp: Date.now() + i };
                    if (avisoSeguido) lembrarAviso(dados.id, avisoSeguido, 'seguiu');
                    publicarParaCrm(dados);
                    lote.push(dados);
                });
                // v2.17.0: "aguardando CRM" só aparece se a aba do CredPago responder; aba fechada vira não registrado na hora.
                const pendente = (d) => enviarTelemetriaAoPainel(d.contractNumber || d.cpf, origem, 'pendente', undefined, d);
                crmVivo(2000).then(async (v) => {
                    // v2.19.0: a aba do CRM pode estar gravando ou recarregando e não responder na hora.
                    // Vale como aberta se já assumiu a entrega; antes de declarar fechada, confere de novo.
                    // v2.21.3: sem espera para registrar. Contrato que não está aberto no CredPago no clique é dado
                    // como não registrado na hora e sai da fila, mesmo que a aba seja aberta logo depois.
                    const emAberto = (d) => !GM_getValue('loft_sync_concluidos', []).includes(d.id) && !GM_getValue(RECHECK_KEY, {})[d.id];
                    const falta = (r) => lote.filter((d) => emAberto(d) && !abaAbertaPara(d, r) && !entregaAssumida(d));
                    let r = v;
                    if (falta(r).length) { const r2 = await crmVivo(4000); r = { contratos: [...r.contratos, ...r2.contratos], cpfs: [...r.cpfs, ...r2.cpfs] }; }
                    const fechados = falta(r);
                    lote.filter((d) => emAberto(d) && !fechados.includes(d)).forEach(pendente);
                    fechados.forEach(concluirSemCrmAberto);
                    if (fechados.length) mostrarAvisoNaLogo(fechados.length > 1 ? 'Contratos não registrados, pois a aba está fechada' : 'Contrato não registrado, pois a aba está fechada', fechados.map((d) => d.contractNumber ? '#' + d.contractNumber : 'CPF ' + fmtCpf(d.cpf)).join(', ') + ' · o resumo ficou apenas no Salesforce.', 'error', 12000);
                });
                if (multiplos) mostrarAvisoNaLogo(`${contratosResumo.length} contratos no resumo`, `Só os contratos já abertos no CredPago, cada um em sua aba, são registrados (#${contratosResumo.join(', #')}). Os demais não serão registrados.`, 'success', 12000);
            };

            // Função para executar com segurança o clique original no Salesforce
            const acionarCliqueSalesforce = () => {
                if (!botaoAlvo) return;
                bypassConfirmacao = true;
                try { clicarUmaVez(botaoAlvo); }
                finally {
                    bypassConfirmacao = false;
                }
            };

            // CASO 1: NÃO DIGITOU O NÚMERO DO CONTRATO NEM O CPF
            if (!contratoNumero && !cpf) {
                e.preventDefault();
                e.stopPropagation();
                if (e.stopImmediatePropagation) e.stopImmediatePropagation();

                const continuar = await abrirModalAviso({
                    titulo: 'Número do contrato ou CPF não localizado, não será registrado no CRM, deseja seguir?',
                    detalhe: '',
                    // v2.27.3: texto pedido pelo dono; a escolha segue indo ao painel como "seguiu" / "cancelou".
                    labelSim: 'Sim, seguir com o registro apenas no Salesforce. O contrato/CPF informado não existem na Credpago.',
                    labelNao: 'Não'
                });

                registrarNaoSincronizado('', origemEv, 'sem_contrato_cpf', { aviso: 'sem_contrato_cpf', decisao: continuar ? 'seguiu' : 'cancelou', ausencia: tipoAusencia(texto), text: texto });
                if (continuar) {
                    acionarCliqueSalesforce();
                }
                return;
            }

            // CASO 2: CONTRATO DIGITADO NÃO CORRESPONDE AO CONTRATO ABERTO NO CRM
            const contratosCRM = obterContratosAbertosNoCRM();
            const cpfsCRM = obterCpfsAbertosNoCRM();
            const contratoCorresponde = (multiplos && contratosResumo.some(c => contratosCRM.includes(c))) || (contratoNumero ? contratosCRM.includes(String(contratoNumero)) && (!cpf || !cpfsCRM.length || cpfsCRM.includes(cpf)) : (cpf && cpfValido(cpf) && cpfsCRM.includes(cpf)));

            if (!contratoCorresponde) {
                e.preventDefault();
                e.stopPropagation();
                if (e.stopImmediatePropagation) e.stopImmediatePropagation();

                // v2.17.0: confere quais abas do CredPago ainda estão realmente abertas antes de classificar.
                const vivo = await crmVivo(700);
                const contratosVivos = vivo.contratos;
                const cpfsVivos = vivo.cpfs;
                const semCrm = !contratosVivos.length && !cpfsVivos.length;
                const avisoDiv = contratoNumero && !(cpf && cpfsVivos.length && !cpfsVivos.includes(cpf)) ? 'contrato_divergente' : 'cpf_divergente';
                const detalheDivergencia = avisoDiv === 'cpf_divergente'
                    ? 'O CPF informado divergiu do CPF que estava aberto na CredPago.'
                    : 'O contrato informado divergiu do contrato aberto na CredPago.';

                // v2.23.0: aba fechada — o analista diz por que o resumo vai sem registro na CredPago. Proprietário com os próprios
                // dados ou CPF/contrato não localizado no CRM vão ao painel como "contrato inexistente", fora dos críticos.
                // Dados divergentes: só seguir com motivo é crítico; registro manual e informação sem dados necessários são neutros.
                const resposta = semCrm
                    ? await abrirModalAviso({
                        titulo: 'Por que o resumo será publicado sem registrar na CredPago?',
                        detalhe: 'Contrato não registrado, pois a aba está fechada.',
                        // v2.27.5: "outro motivo" também pede o motivo por escrito; ele vai ao painel junto do caso.
                        opcoes: [...JUSTIFICATIVAS_SEM_CRM, { valor: 'outro', label: 'Outro motivo: seguir mesmo assim', pedeMotivo: true }],
                        labelSim: '',
                        labelNao: 'Cancelar'
                    })
                    : await abrirModalAviso({
                        titulo: 'Deseja seguir mesmo com os dados divergentes?',
                        detalhe: detalheDivergencia,
                        opcoes: [
                            { valor: 'com_motivo', label: 'Sim, desejo prosseguir mesmo assim', pedeMotivo: true },
                            { valor: 'registro_manual', label: 'Sim, vou registrar manualmente' },
                            { valor: 'sem_dados_necessarios', label: 'Sim, é uma informação que não precisava de contrato e/ou dado de inquilino' }
                        ],
                        labelSim: '',
                        labelNao: 'Cancelar'
                    });
                const escolha = resposta && typeof resposta === 'object' ? resposta.valor : resposta;
                const motivoEscrito = resposta && typeof resposta === 'object' ? resposta.motivo : '';
                const justificativa = semCrm && typeof resposta === 'string' ? resposta : '';
                const continuar = !!resposta;

                const motivoDiv = semCrm ? 'sem_crm_aberto' : avisoDiv;
                const idManual = crypto.randomUUID();
                if (!semCrm && escolha === 'registro_manual')
                    // O resumo fica no Salesforce e o analista declarou que registra à mão na CredPago: não é falha nem crítico.
                    enviarTelemetriaAoPainel(contratoNumero || cpf, origemEv, 'manual', undefined, { id: idManual, aviso: avisoDiv, decisao: 'seguiu', declarado: 'manual', sf: 'com_resumo', text: texto });
                else if (!semCrm && escolha === 'sem_dados_necessarios')
                    // Publicado apenas no Salesforce por escolha do analista; não afirma registro na CredPago.
                    registrarNaoSincronizado(contratoNumero || cpf, origemEv, 'sem_dados_necessarios', { id: idManual, aviso: avisoDiv, decisao: 'seguiu', text: texto });
                else
                    registrarNaoSincronizado(contratoNumero || cpf, origemEv, motivoDiv, { id: idManual, aviso: avisoDiv, decisao: continuar ? 'seguiu' : 'cancelou', justificativa: justificativa || undefined, motivo_txt: motivoEscrito || undefined, text: texto });
                if (continuar) {
                    // No CRM handoff occurs on this path: retain the publication for exact manual readback.
                    GM_setValue('loft_sync_pub_pausadas', [...GM_getValue('loft_sync_pub_pausadas', []).filter(x => Date.now() - x.timestamp < 2 * 86400000), { id: idManual, text: texto, timestamp: Date.now(), origem: origemEv }].slice(-200));
                    acionarCliqueSalesforce();
                }
                return;
            }

            // CASO DUPLICADO: o mesmo texto já foi publicado hoje pelo mesmo analista
            let avisoSeguido = '';
            if (duplicidadeConfirmada) {
                duplicidadeConfirmada = false;
                avisoSeguido = 'duplicado';
            } else {
                const dup = buscarDuplicado(texto);
                if (dup) {
                    e.preventDefault();
                    e.stopPropagation();
                    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
                    const seguir = await abrirModalAviso({
                        titulo: 'O registro solicitado já foi realizado anteriormente. Deseja seguir mesmo assim?',
                        detalhe: `<b>Data:</b> ${dup.data}<br><b>Horário:</b> ${dup.hora}<br><b>Analista:</b> ${dup.usuario || (typeof obterNomeAnalista === 'function' ? obterNomeAnalista() : '') || 'Não identificado'}<br><b>Contrato:</b> ${dup.contrato ? '#' + dup.contrato : (contratoNumero ? '#' + contratoNumero : (cpf ? 'CPF ' + fmtCpf(cpf) : 'Não identificado'))}` + (dup.vezes > 1 ? `<br>Esse mesmo texto já foi publicado ${dup.vezes} vezes hoje.` : ''),
                        labelSim: 'Seguir mesmo assim',
                        labelNao: 'Cancelar'
                    });
                    if (seguir) {
                        duplicidadeConfirmada = true;
                        try { botaoAlvo.click(); } catch (err) {}
                        setTimeout(() => { duplicidadeConfirmada = false; }, 3000);
                    } else registrarNaoSincronizado(contratoNumero || cpf, origemEv, 'duplicado', { aviso: 'duplicado', decisao: 'cancelou' });
                    return;
                }
            }

            // CASO 3: CONTRATO CORRESPONDE PERFEITAMENTE!
            if (tipoAcao === 'salvar') {
                e.preventDefault();
                e.stopPropagation();
                if (e.stopImmediatePropagation) e.stopImmediatePropagation();

                const tabulou = await abrirModalAviso({
                    titulo: 'Sincronização pronta! Realizou a tabulação do caso?',
                    detalhe: `<b>Contrato:</b> ${rotulo}<br>Verifique se o caso foi tabulado antes de registrar no CRM.`,
                    labelSim: 'Seguir',
                    labelNao: 'Cancelar'
                });

                if (!tabulou) {
                    registrarNaoSincronizado(contratoNumero || cpf, origemEv, 'cancelado_analista', { aviso: 'tabulacao', decisao: 'cancelou' });
                    console.log('[Loft Sync] Envio cancelado pelo analista para tabulação.');
                    return;
                }

                mostrarAvisoNaLogo('Sincronizando com o CRM...', `${multiplos ? 'Contratos' : 'Contrato'} ${rotulo} (Detalhes do caso)`, 'success', 3500);
                publicarTodos('salvar', avisoSeguido);

                acionarCliqueSalesforce();
                return;
            }

            // Publicação normal via Compartilhar
            mostrarAvisoNaLogo('Sincronizando com o CRM...', `${multiplos ? 'Contratos' : 'Contrato'} ${rotulo} (Compartilhar)`, 'success', 3500);
            publicarTodos('compartilhar', avisoSeguido);

            console.log('[Loft Sync] Enviado para o CRM via Compartilhar:', contratoNumero);
        }, true);
    }

    // ==========================================
    // 2. LÓGICA DO CRM (CREDPAGO / LOFT)
    // ==========================================
    if (IS_CRM) {
        const tabId = 'crm_tab_' + Math.random().toString(36).substring(2, 9);
        // v2.21.3: só grava a aba que já estava aberta quando o analista clicou; aba aberta depois nunca recebe o resumo.
        const abaAbertaEm = Date.now();
        const abertaAntesDoClique = (dados) => abaAbertaEm <= (dados.timestamp || 0);
        // v2.22.1: uma aba que segura um bloqueio do navegador não é congelada em segundo plano; assim ela
        // continua recebendo o resumo sem precisar ser aberta. O bloqueio é só desta aba e some ao fechá-la.
        try { navigator.locks?.request('loft_sync_' + tabId, () => new Promise(() => {}))?.catch?.(() => {}); } catch (e) {}

        // v2.21.2: o contrato desta aba só vale com prova da própria ficha (cabeçalho, endereço ou título).
        // Um número citado no histórico, em resumos antigos ou em listas da página nunca identifica a aba:
        // era por aí que um resumo com dois contratos podia ser gravado em uma aba de outro contrato.
        function obterNumeroContratoCRM() {
            const RE_FICHA = /Ficha\s+de\s+Avalia[çc][ãa]o\s*n?[ºo°]?\s*[:\-]?\s*(\d{5,10})/gi;
            const unico = (lista) => { const u = [...new Set(lista)]; return u.length === 1 ? u[0] : null; };
            const cabecalho = (document.body ? document.body.innerText : '').slice(0, 3000);
            const fichas = [...cabecalho.matchAll(RE_FICHA), ...document.title.matchAll(RE_FICHA)].map((m) => m[1]);
            // Dois números de ficha diferentes no cabeçalho: sem certeza, esta aba não recebe registro.
            if (fichas.length) return unico(fichas);
            try {
                const urlParams = new URLSearchParams(window.location.search);
                const idParam = urlParams.get('id');
                if (idParam) {
                    try {
                        const normalized = idParam.replace(/-/g, '+').replace(/_/g, '/');
                        const decoded = atob(normalized);
                        if (/^\d{5,10}$/.test(decoded)) return decoded;
                    } catch (e) {}
                    if (/^\d{5,10}$/.test(idParam)) return idParam;
                }
                const contratoParam = urlParams.get('contrato') || urlParams.get('contract');
                if (contratoParam && /^\d{5,10}$/.test(contratoParam)) return contratoParam;

                const matchPath = window.location.pathname.match(/(?:contrato|proposta|ficha|solicitacao)[s]?\/(\d{5,10})/i);
                if (matchPath) return matchPath[1];
            } catch (e) {}

            const matchTitulo = document.title.match(/(?:Solicita[çc][ãa]o\s*|Contrato\s*|Ficha\s*n[ºo°]?\s*)(\d{5,10})/i);
            if (matchTitulo) return matchTitulo[1];

            // Só títulos da página, e apenas quando todos apontam para o mesmo número.
            const titulos = [];
            for (const el of document.querySelectorAll('h1, h2, h3, h4, .card-title, .page-title')) {
                const txt = (el.innerText || el.textContent || '').trim();
                if (txt.length >= 80 || !/contrato|ficha|solicita/i.test(txt)) continue;
                const nums = txt.match(/\d{5,10}/g) || [];
                if (nums.length !== 1) return null;
                titulos.push(nums[0]);
            }
            return unico(titulos);
        }

        // Heartbeat para informar ao Salesforce qual contrato está aberto nesta aba
        function registrarContratoAtivoCRM() {
            const contrato = obterNumeroContratoCRM();
            try {
                const agora = Date.now();
                let registry = GM_getValue('crm_open_contracts', {});
                if (typeof registry !== 'object' || registry === null) registry = {};

                const limpo = {};
                for (const [id, info] of Object.entries(registry)) {
                    if (info && (agora - (info.lastSeen || 0) < 300000)) {
                        limpo[id] = info;
                    }
                }

                limpo[tabId] = {
                    contrato: contrato ? String(contrato) : null,
                    cpfs: cpfsDaFicha(),
                    url: window.location.href,
                    lastSeen: agora
                };

                GM_setValue('crm_open_contracts', limpo);
            } catch (e) {}
        }

        registrarContratoAtivoCRM();
        setInterval(registrarContratoAtivoCRM, 2000);
        window.addEventListener('focus', registrarContratoAtivoCRM);
        window.addEventListener('visibilitychange', registrarContratoAtivoCRM);
        window.addEventListener('beforeunload', () => {
            try {
                let registry = GM_getValue('crm_open_contracts', {});
                delete registry[tabId];
                GM_setValue('crm_open_contracts', registry);
            } catch (e) {}
        });

        let processandoAgora = false;

        function contextoCrmCorresponde(dados) {
            const contratoSF = String(dados.contractNumber || '');
            const contratoCRM = String(obterNumeroContratoCRM() || '');
            const contratoOk = !!contratoSF && contratoSF === contratoCRM;
            const cpfsFicha = cpfsDaFicha();
            const cpfOk = !!dados.cpf && cpfsFicha.includes(dados.cpf);
            // Mesma regra do Salesforce: com contrato igual, o CPF só barra quando a ficha mostra outro CPF.
            if (contratoSF) return contratoOk && (!dados.cpf || !cpfsFicha.length || cpfOk);
            return cpfOk;
        }

        function checarEPorcessarPendente() {
            registrarContratoAtivoCRM();
            // v2.10.2: percorre todos os pendentes (vários contratos no mesmo resumo), não só o último publicado.
            if (processandoAgora) return;
            const feitos = GM_getValue('loft_sync_concluidos', []);
            const consumidos = GM_getValue('sf_consumed_ids', []);
            const fila = Object.values(GM_getValue('loft_sync_pendentes', {}))
                .filter(d => d && abertaAntesDoClique(d) && !feitos.includes(d.id) && !consumidos.includes(d.id))
                .sort((x, y) => x.timestamp - y.timestamp);
            const alvo = fila.find(d => { try { return contextoCrmCorresponde(d); } catch (e) { return false; } });
            if (alvo) processarPublicacao(alvo);
        }

        function processarPublicacao(dados) {
            if (!dados || !dados.id || !dados.text || !abertaAntesDoClique(dados)) return;
            if (processandoAgora) return;

            const ultimoIdConsumido = GM_getValue('sf_consumed_id', '');
            if (dados.id === ultimoIdConsumido) return;

            if (Date.now() - (dados.timestamp || 0) > 600000) return;

            const contratoSF = String(dados.contractNumber || '');
            const contratoCRM = String(obterNumeroContratoCRM() || '');

            // Se nem o contrato nem o CPF correspondem a esta aba, NUNCA apaga o payload!
            if (!contextoCrmCorresponde(dados)) return;
            if (GM_getValue('loft_sync_sucessos', []).includes(dados.id)) return;

            // Várias abas do mesmo contrato: disputam a publicação e só UMA aba grava.
            // Prioridade: aba em foco > aba visível > aba em segundo plano.
            const consumidos = GM_getValue('sf_consumed_ids', []);
            if (consumidos.includes(dados.id)) return;
            processandoAgora = true;
            const prio = (document.hasFocus() ? 2 : 0) + (document.hidden ? 0 : 1);
            const CLAIM = 'sf_claim_' + dados.id;
            const atual = GM_getValue(CLAIM, null);
            if (!atual || atual.id !== dados.id || prio > atual.prio) {
                GM_setValue(CLAIM, { id: dados.id, tab: tabId, prio, t: Date.now() });
            }
            aguardar(80).then(() => {
                const dono = GM_getValue(CLAIM, null);
                const jaFeito = GM_getValue('sf_consumed_ids', []).includes(dados.id) || GM_getValue('sf_consumed_id', '') === dados.id;
                if (!dono || dono.id !== dados.id || dono.tab !== tabId || jaFeito || !contextoCrmCorresponde(dados)) { processandoAgora = false; return; }
                GM_setValue('sf_consumed_ids', [...GM_getValue('sf_consumed_ids', []), dados.id].slice(-100));
                GM_setValue('sf_consumed_id', dados.id);
                GM_setValue('sf_last_publish', null);
                console.log(`[Loft Sync] Contrato #${contratoSF} corresponde! Preenchendo histórico no CRM (só nesta aba)...`);
                aplicarNoCrm(dados, contratoSF || contratoCRM).catch(() => concluirPublicacao(dados, 'crm_gravacao_nao_confirmada')).finally(() => { processandoAgora = false; });
            }).catch(() => { processandoAgora = false; });
        }

        async function aplicarNoCrm(dados, contratoNum) {
            // Também protege entregas guardadas antes da atualização.
            dados.caso = dados.caso || numeroCasoDe(dados.text);
            const texto = limitarResumoCrm(dados.text);
            dados.text = texto;
            const antes = marcasHistorico(texto);
            let textarea = null;
            const textareas = document.querySelectorAll('textarea');
            for (const ta of textareas) {
                const ph = (ta.getAttribute('placeholder') || '').toLowerCase();
                const name = (ta.getAttribute('name') || '').toLowerCase();
                const id = (ta.getAttribute('id') || '').toLowerCase();
                if (ph.includes('histórico') || ph.includes('historico') || name.includes('historico') || id.includes('historico') || ta.rows > 1) {
                    textarea = ta;
                    break;
                }
            }

            if (!textarea) textarea = document.querySelector('textarea');

            if (!textarea) { concluirPublicacao(dados, 'crm_campo_ausente'); return; }
            if (textarea) {
                textarea.focus();
                try {
                    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
                    if (setter) setter.call(textarea, texto);
                    else textarea.value = texto;
                } catch (e) {
                    textarea.value = texto;
                }

                // v2.27.6: prova de que foi a extensão que colocou este resumo no campo do histórico.
                GM_setValue(K_GRAVADAS, [...GM_getValue(K_GRAVADAS, []).filter((id) => id !== dados.id), dados.id].slice(-1000));
                textarea.dispatchEvent(new Event('input', { bubbles: true }));
                textarea.dispatchEvent(new Event('change', { bubbles: true }));

                // Allow synchronous input handlers to finish, without a fixed 80 ms sleep.
                await Promise.resolve();
                const encontrarBotao = () => {
                    const buttons = document.querySelectorAll('button, a, input[type="button"], input[type="submit"]');
                    for (const b of buttons) {
                        const txt = (b.innerText || b.value || '').trim().toLowerCase();
                        if ((txt.includes('criar histórico') || txt.includes('salvar histórico') || txt.includes('criar historico')) && !b.disabled && b.getAttribute('aria-disabled') !== 'true') return b;
                    }
                    return null;
                };
                await esperarCondicao(() => !!encontrarBotao(), 1500);
                const btnCriar = encontrarBotao();
                if (!contextoCrmCorresponde(dados) || !textarea.isConnected) { concluirPublicacao(dados, 'crm_gravacao_nao_confirmada'); return; }

                if (btnCriar) {
                    const desde = Date.now();
                    // If Save reloads the page, the reloaded page finishes this check.
                    verificacaoSet(dados.id, { dados, antes, desde, contratoNum });
                    btnCriar.click();
                    const confirmado = await esperarCondicao(() => contextoCrmCorresponde(dados) && novaEntradaConfirmada(texto, antes, desde), 45000);
                    verificacaoSet(dados.id, null);
                    if (confirmado && contextoCrmCorresponde(dados)) {
                        guardarPublicado(texto, contratoNum, Date.now(), GM_getValue('loft_sync_nome', ''));
                        concluirPublicacao(dados);
                        return;
                    }
                    concluirPublicacao(dados, 'crm_gravacao_nao_confirmada');
                } else concluirPublicacao(dados, 'crm_botao_ausente');
            }
        }

        const K_VERIFICAR = 'loft_sync_verificar_mapa';
        // v2.10.2: one pending confirmation per delivery, so two CRM tabs never overwrite each other.
        function verificacoes() { const m = GM_getValue(K_VERIFICAR, {}); return m && typeof m === 'object' ? m : {}; }
        function verificacaoSet(id, v) { const m = verificacoes(); if (v) m[id] = v; else delete m[id]; GM_setValue(K_VERIFICAR, m); }
        // Resumes a manual-tab confirmation interrupted by a page reload after Save.
        async function retomarVerificacaoManual() {
            const mapa = verificacoes();
            for (const [id, x] of Object.entries(mapa)) if (!x?.desde || Date.now() - x.desde > 120000) verificacaoSet(id, null);
            const v = Object.values(verificacoes()).find(x => x?.dados?.id && contextoCrmCorresponde(x.dados));
            if (!v) return;
            verificacaoSet(v.dados.id, null);
            const ok = await esperarCondicao(() => contextoCrmCorresponde(v.dados) && novaEntradaConfirmada(v.dados.text, v.antes, v.desde), 45000);
            if (ok) { guardarPublicado(v.dados.text, v.contratoNum, Date.now(), GM_getValue('loft_sync_nome', '')); concluirPublicacao(v.dados); }
            else concluirPublicacao(v.dados, 'crm_gravacao_nao_confirmada');
        }
        aguardar(0).then(() => retomarVerificacaoManual()).catch(() => {});
        // v2.13.0: reconcile the visible CRM history with this analyst's deliveries.
        // An entry written by a delivery confirms it (same ID, replacing an earlier CRM-side failure);
        // Both summary layouts are supported; only the open contract and this analyst's saved entry are evidence.
        if (!GM_getValue('loft_sync_manual_desde', 0)) GM_setValue('loft_sync_manual_desde', Date.now());
        // v2.27.6: toda entrada do histórico igual a um resumo publicado no Salesforce é reportada, dizendo quem gravou:
        // a extensão (preencheu o campo: K_GRAVADAS) ou o analista, colando direto na CredPago (registro manual).
        // Entregas anteriores a esta versão não têm a marca e seguem a regra antiga.
        const K_GRAVADAS = 'loft_sync_gravadas';
        if (!GM_getValue('loft_sync_gravadas_desde', 0)) GM_setValue('loft_sync_gravadas_desde', Date.now());
        // v2.27.8: toda entrada que o próprio analista cria no histórico sem ter vindo de uma publicação do Salesforce
        // é reportada, mesmo sem os rótulos "Caso:" e "Contrato:". Vale só para entradas criadas depois desta versão.
        if (!GM_getValue('loft_sync_livres_desde', 0)) GM_setValue('loft_sync_livres_desde', Date.now());
        const hashTxt = (t) => { let h = 5381; for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };
        function reconciliarHistorico(corpoExterno) {
            const nome = GM_getValue('loft_sync_nome', '') || GM_getValue('loft_sync_nome_chave', '');
            if (!nome) return;
            const contratoAberto = String(obterNumeroContratoCRM() || '');
            if (!contratoAberto) return;
            const corpo = typeof corpoExterno === 'string' ? corpoExterno : (document.body ? document.body.innerText : '');
            const re = /(\d{2})\/(\d{2})\/(\d{4})\s*-\s*(\d{2}):(\d{2})\s*-\s*([\s\S]*?)\|\s*Por usu[aá]rio:\s*([^\n]+)/gi;
            const entregas = GM_getValue('loft_sync_entregas', []);
            const desdeInstal = GM_getValue('loft_sync_manual_desde', 0);
            const manuais = GM_getValue('loft_sync_manuais', []);
            const gravadas = GM_getValue(K_GRAVADAS, []);
            const gravadasDesde = GM_getValue('loft_sync_gravadas_desde', 0);
            // Resumo só com CPF vale em qualquer contrato aberto; com número de contrato, só no mesmo contrato.
            const noContratoAberto = (d) => !!d && (!d.contractNumber || String(d.contractNumber) === contratoAberto);
            // O resumo saiu pelo Salesforce e apareceu no histórico: gravado pela extensão = sincronizado; senão = manual, na mesma entrega.
            const reportarEntrega = (d) => {
                if (GM_getValue('loft_sync_sucessos', []).includes(d.id)) return;
                if (gravadas.includes(d.id) || (d.timestamp < gravadasDesde && contextoCrmCorresponde(d))) { concluirPublicacao(d); return; }
                if (d.timestamp < gravadasDesde || manuais.includes(d.id)) return;
                manuais.push(d.id); mudou = true;
                // A entrega está resolvida à mão: a extensão não grava de novo nem a declara como falha depois.
                const pend = GM_getValue('loft_sync_pendentes', {});
                if (pend[d.id]) { delete pend[d.id]; GM_setValue('loft_sync_pendentes', pend); }
                const rech = GM_getValue(RECHECK_KEY, {});
                if (rech[d.id]) { delete rech[d.id]; GM_setValue(RECHECK_KEY, rech); }
                GM_setValue('loft_sync_concluidos', [...GM_getValue('loft_sync_concluidos', []).filter((id) => id !== d.id), d.id].slice(-1000));
                enviarTelemetriaAoPainel(d.contractNumber || d.cpf, d.origem, 'manual', undefined, { ...d, sf: 'com_resumo', t: d.timestamp });
            };
            let m, mudou = false;
            while ((m = re.exec(corpo))) {
                if (!mesmoAnalista(m[7], nome)) continue;
                const quando = new Date(+m[3], +m[2] - 1, +m[1], +m[4], +m[5]).getTime();
                if (Date.now() - quando > 86400000) continue;
                const texto = m[6];
                const doTexto = entregas.filter((x) => noContratoAberto(x.dados) && mesmoTexto(texto, x.dados.text));
                const escrita = doTexto.find((x) => quando >= Math.floor(x.dados.timestamp / 60000) * 60000 - 120000 && quando - x.dados.timestamp < 3 * 3600000);
                if (escrita) { reportarEntrega(escrita.dados); continue; }
                if (doTexto.length) continue;
                // v2.16.0: relação estrutural — mesmo nº do caso e contrato/CPF do contrato aberto confirma a entrega,
                // mesmo que o texto no CRM tenha sido editado ou salvo por atalho.
                const noTexto = atendimentoNoRegistro(texto);
                const limpo = semMarcacao(texto);
                const casoNum = noTexto.caso;
                const naJanela = (t) => quando >= Math.floor(t / 60000) * 60000 - 120000 && quando - t < 3 * 3600000;
                if (casoNum) {
                    const porCaso = entregas.find((x) => numeroCasoDe(x.dados.text) === casoNum && contextoCrmCorresponde(x.dados) && naJanela(x.dados.timestamp));
                    if (porCaso) { reportarEntrega(porCaso.dados); continue; }
                }
                const caso = limpo.match(/(?:N[uú]mero\s+do\s+caso|Caso)\s*:\s*\d+/i);
                const rotulo = limpo.match(/\bContrato(\s*\/\s*CPF)?\s*:\s*([\d.\-\/]{4,20})(?!\d)/i);
                const contratoRotulado = rotulo?.[2]?.replace(/\D/g, '');
                const cpfRotulado = !!rotulo?.[1] && contratoRotulado?.length === 11 && cpfValido(contratoRotulado) && cpfsDaFicha().includes(contratoRotulado);
                const pausada = GM_getValue('loft_sync_pub_pausadas', []).find((x) => (mesmoTexto(texto, x.text) || (casoNum && (x.caso || numeroCasoDe(x.text)) === casoNum)) && naJanela(x.timestamp));
                // v2.27.6: o mesmo texto de uma publicação que não foi ao CRM vale como registro manual mesmo sem os rótulos "Caso:" e "Contrato:".
                const mesmaPublicacao = !!pausada && !!pausada.dados && noContratoAberto(pausada.dados) && mesmoTexto(texto, pausada.text);
                const comRotulos = !!caso && !!contratoRotulado && (contratoRotulado === contratoAberto || cpfRotulado);
                if (!mesmaPublicacao && !comRotulos && (quando < Math.floor(GM_getValue('loft_sync_livres_desde', 0) / 60000) * 60000 || normTxtDup(texto).length < 15)) continue;
                if (!pausada && quando < Math.floor(desdeInstal / 60000) * 60000) continue;
                // v2.19.0: entrega que o próprio script gravou no CRM nunca vira "manual", mesmo que a aba
                // do CredPago tenha demorado a responder e o caso tenha sido dado como "CRM fechado".
                if (pausada && pausada.dados && (gravadas.includes(pausada.id) || (pausada.timestamp < gravadasDesde && (GM_getValue('sf_consumed_ids', []).includes(pausada.id) || GM_getValue('sf_consumed_id', '') === pausada.id)))) {
                    if (!GM_getValue('loft_sync_sucessos', []).includes(pausada.id)) concluirPublicacao({ ...pausada.dados });
                    continue;
                }
                const chave = pausada ? pausada.id : 'manual-' + hashTxt(m[1] + m[2] + m[3] + m[4] + m[5] + normTxtDup(texto).slice(0, 200));
                if (manuais.includes(chave)) continue;
                manuais.push(chave); mudou = true;
                // v2.22.0: publicação pausada = o resumo já está no Salesforce. Sem ela, a aba do Salesforce é consultada.
                const contratoManual = mesmaPublicacao ? String(pausada.dados.contractNumber || pausada.dados.cpf || contratoRotulado || contratoAberto) : (comRotulos ? contratoRotulado : contratoAberto);
                enviarTelemetriaAoPainel(contratoManual, pausada?.origem || 'compartilhar', 'manual', undefined, { id: chave, sf: pausada ? 'com_resumo' : 'nao_verificado', caso: casoNum || pausada?.dados?.caso || undefined, ...(noTexto.caseId ? { case_id: noTexto.caseId } : {}) });
                if (!pausada) {
                    const consultas = GM_getValue(K_SF_CONSULTAS, []).filter((c) => c && Date.now() - c.t < SF_CONSULTA_MS && c.id !== chave);
                    consultas.push({ id: chave, contrato: contratoManual, alt: contratoAberto, cpfs: cpfsDaFicha(), caso: casoNum, caseId: noTexto.caseId || undefined, t: Date.now(), sf: 'nao_verificado' });
                    GM_setValue(K_SF_CONSULTAS, consultas.slice(-50));
                }
            }
            if (mudou) GM_setValue('loft_sync_manuais', manuais.slice(-500));
        }
        // Read right away, on every history change (debounced) and every 5 s as a fallback — no waiting on the timer.
        let tReconc = null;
        const agendarReconc = () => { clearTimeout(tReconc); tReconc = setTimeout(() => { try { reconciliarHistorico(); } catch (e) {} }, 300); };
        agendarReconc();
        if (document.body) new MutationObserver(agendarReconc).observe(document.body, { childList: true, subtree: true, characterData: true });
        setInterval(() => { try { reconciliarHistorico(); } catch (e) {} }, 5000);
        // v2.15.0: nas marcas de 1, 3 e 10 min, relê o histórico do contrato aberto direto do CRM (sem recarregar a tela).
        setInterval(async () => {
            const r = GM_getValue(RECHECK_KEY, {});
            for (const [id, x] of Object.entries(r)) {
                const idade = Date.now() - x.desde;
                const marca = RECHECK_MARCAS.find((ms) => idade >= ms && !(x.feitos || []).includes(ms));
                if (!marca || !contextoCrmCorresponde(x.dados)) continue;
                const atual = GM_getValue(RECHECK_KEY, {});
                if (!atual[id]) continue;
                atual[id].feitos = [...(atual[id].feitos || []), marca];
                GM_setValue(RECHECK_KEY, atual);
                try {
                    const resp = await fetch(location.href, { credentials: 'same-origin' });
                    if (!resp.ok) continue;
                    const doc = new DOMParser().parseFromString(await resp.text(), 'text/html');
                    reconciliarHistorico((doc.body && doc.body.textContent || '').replace(/[ \t]+/g, ' '));
                } catch (e) {}
                try { reconciliarHistorico(); } catch (e) {}
            }
        }, 5000);
        GM_addValueChangeListener('sf_last_publish', (key, oldVal, newVal) => {
            if (newVal) processarPublicacao(newVal);
        });
        GM_addValueChangeListener('loft_sync_pendentes', () => checarEPorcessarPendente());
        // v2.17.0: responde ao sinal do Salesforce para provar que esta aba continua aberta.
        GM_addValueChangeListener('loft_sync_ping', () => registrarContratoAtivoCRM());

        setInterval(checarEPorcessarPendente, 250);
        setInterval(() => { try { lerHistoricoCrm(obterNumeroContratoCRM()); } catch (err) {} }, 3000);
        window.addEventListener('focus', checarEPorcessarPendente);
        window.addEventListener('visibilitychange', () => {
            if (!document.hidden) checarEPorcessarPendente();
        });
    }
})();

