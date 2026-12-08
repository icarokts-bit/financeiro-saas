import express from 'express';
import cors from 'cors';
import makeWASocket, { DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState, Browsers } from '@whiskeysockets/baileys';
import * as Baileys from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import admin from 'firebase-admin';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

// ============================================================================
// 1. INICIALIZAÇÃO DO FIREBASE E EXPRESS
// ============================================================================
if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error('❌ ERRO: Variável FIREBASE_SERVICE_ACCOUNT não configurada!');
} else {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  if (!admin.apps.length) {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });
  }
}

// Rede de segurança: uma promessa rejeitada sem tratamento encerrava o Node (e com ele o WhatsApp de todos)
process.on('unhandledRejection', (motivo) => {
  console.error('⚠️ Promessa rejeitada sem tratamento (servidor continua no ar):', motivo);
});

const db = admin.firestore();
const app = express();

// Diretório persistente do Volume no Railway (lê automaticamente o Mount Path configurado)
const AUTH_BASE_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(process.cwd(), 'wwebjs_auth');
if (!fs.existsSync(AUTH_BASE_DIR)) {
  fs.mkdirSync(AUTH_BASE_DIR, { recursive: true });
}

// ============================================================================
// SEGURANÇA
// ============================================================================
// Origens que podem chamar a API pelo navegador (o Asaas e o cron não passam por navegador).
// Para liberar outro domínio, defina ALLOWED_ORIGINS no servidor (separado por vírgula).
const ORIGENS_PERMITIDAS = (process.env.ALLOWED_ORIGINS || 'https://financeiro-saas-psi.vercel.app,http://localhost:5173')
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);

// Identifica qual versão do servidor está no ar (aparece no log de inicialização e em GET /)
const BUILD_ID = '2026-12-06-conexao-v8';

// Registro de cada chamada (método, rota, status e origem): sem isso, uma chamada recusada
// por CORS, login ou assinatura não deixava nenhum rastro nos logs do Railway
app.use((req, res, next) => {
  if (req.path === '/') return next(); // ping público, não polui o log
  const inicio = Date.now();
  res.on('finish', () => {
    console.log(`🌐 ${req.method} ${req.originalUrl} → ${res.statusCode} (${Date.now() - inicio}ms) origem=${req.headers.origin || '-'}`);
  });
  next();
});

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || ORIGENS_PERMITIDAS.includes(origin)) return callback(null, true);
    return callback(new Error('Origem não permitida pelo CORS'));
  },
  allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(express.json({ limit: '100kb' }));

// ============================================================================
// LIMITE DE REQUISIÇÕES
// Em memória, porque o servidor roda em uma única instância no Railway.
// (Se um dia houver mais de uma instância, trocar por um limitador compartilhado, como Redis.)
// ============================================================================
// O Railway fica na frente do servidor: sem isto, todo mundo pareceria ter o mesmo IP (o do proxy)
app.set('trust proxy', 1);

function criarLimitador({ janelaMs, max }) {
  const contadores = new Map(); // chave -> { n, resetEm }

  // Limpa o que já venceu para o mapa não crescer para sempre
  setInterval(() => {
    const agora = Date.now();
    for (const [chave, c] of contadores) {
      if (c.resetEm <= agora) contadores.delete(chave);
    }
  }, 60 * 1000).unref();

  return {
    // Conta mais uma tentativa e diz se ainda está dentro do limite
    consumir(chave) {
      const agora = Date.now();
      let c = contadores.get(chave);
      if (!c || c.resetEm <= agora) {
        c = { n: 0, resetEm: agora + janelaMs };
        contadores.set(chave, c);
      }
      c.n += 1;
      return {
        ok: c.n <= max,
        n: c.n,
        restante: Math.max(0, max - c.n),
        esperarSeg: Math.max(1, Math.ceil((c.resetEm - agora) / 1000))
      };
    },
    // Só consulta, sem contar
    bloqueado(chave) {
      const c = contadores.get(chave);
      return !!c && c.resetEm > Date.now() && c.n > max;
    },
    esperarSeg(chave) {
      const c = contadores.get(chave);
      return c ? Math.max(1, Math.ceil((c.resetEm - Date.now()) / 1000)) : 1;
    }
  };
}

// Middleware: limita por IP (padrão) ou por usuário logado (porUsuario, depois do autenticarUsuario)
const limitar = ({ janelaMs, max, porUsuario = false, mensagem }) => {
  const limitador = criarLimitador({ janelaMs, max });
  return (req, res, next) => {
    const chave = porUsuario && req.uid ? `u:${req.uid}` : `ip:${req.ip}`;
    const r = limitador.consumir(chave);
    if (!r.ok) {
      res.set('Retry-After', String(r.esperarSeg));
      if (r.n === max + 1) console.warn(`⛔ Limite excedido em ${req.method} ${req.path} (${chave})`);
      return res.status(429).json({ error: mensagem || `Muitas requisições. Tente de novo em ${r.esperarSeg}s.` });
    }
    next();
  };
};

// Teto geral por IP. O webhook do Asaas tem limite próprio (mais folgado) para não perder aviso de pagamento.
const limiteGeral = limitar({ janelaMs: 60 * 1000, max: 120, mensagem: 'Muitas requisições em pouco tempo. Aguarde um instante.' });
app.use((req, res, next) => (req.path === '/webhook/asaas' ? next() : limiteGeral(req, res, next)));

// Limites por ação (por usuário logado): ações caras ou que mexem no WhatsApp/Asaas
const limiteConta = limitar({ janelaMs: 10 * 60 * 1000, max: 10, porUsuario: true, mensagem: 'Muitas tentativas. Aguarde alguns minutos.' });
const limiteAdmin = limitar({ janelaMs: 60 * 1000, max: 30, porUsuario: true });
const limiteCobranca = limitar({ janelaMs: 60 * 60 * 1000, max: 5, porUsuario: true, mensagem: 'Você já gerou várias cobranças. Aguarde um pouco antes de gerar outra.' });
const limiteConexaoWpp = limitar({ janelaMs: 10 * 60 * 1000, max: 6, porUsuario: true, mensagem: 'Você pediu QR Code vezes demais. Aguarde alguns minutos e tente de novo.' });
const limiteTesteAlerta = limitar({ janelaMs: 10 * 60 * 1000, max: 3, porUsuario: true, mensagem: 'Muitos testes de alerta seguidos. Aguarde alguns minutos.' });
const limiteExcluirConta = limitar({ janelaMs: 60 * 60 * 1000, max: 5, porUsuario: true, mensagem: 'Muitas tentativas de exclusão. Aguarde um pouco e tente de novo.' });
const limiteWebhook = limitar({ janelaMs: 60 * 1000, max: 600 });
const limiteInterno = limitar({ janelaMs: 60 * 1000, max: 10 });

// Tentativas de login inválidas repetidas do mesmo IP bloqueiam esse IP por um tempo
const falhasLogin = criarLimitador({ janelaMs: 10 * 60 * 1000, max: 30 });

// Excesso de mensagens do WhatsApp por usuário (evita laço ou abuso do robô)
const limiteMensagensWpp = criarLimitador({ janelaMs: 60 * 1000, max: 30 });

// Comparação de segredos em tempo constante
const compararSegredo = (recebido, esperado) => {
  if (!recebido || !esperado) return false;
  const a = Buffer.from(String(recebido));
  const b = Buffer.from(String(esperado));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// O site envia o token de login do Firebase; o servidor descobre QUEM é o usuário por ele
// (nunca confia em userId vindo do corpo da requisição).
const autenticarUsuario = async (req, res, next) => {
  const chaveIp = `ip:${req.ip}`;
  if (falhasLogin.bloqueado(chaveIp)) {
    res.set('Retry-After', String(falhasLogin.esperarSeg(chaveIp)));
    return res.status(429).json({ error: 'Muitas tentativas inválidas. Aguarde alguns minutos.' });
  }

  const cabecalho = req.headers.authorization || '';
  const token = cabecalho.startsWith('Bearer ') ? cabecalho.slice(7) : null;
  if (!token) {
    falhasLogin.consumir(chaveIp);
    return res.status(401).json({ error: 'Login necessário.' });
  }

  try {
    const decodificado = await admin.auth().verifyIdToken(token);
    req.uid = decodificado.uid;
    req.userEmail = decodificado.email || null;
    req.authTime = Number(decodificado.auth_time) || 0; // quando a pessoa digitou a senha pela última vez (segundos)
    next();
  } catch (e) {
    falhasLogin.consumir(chaveIp);
    console.warn('🔒 Token de login recusado:', e.code || e.message);
    return res.status(401).json({ error: 'Sessão inválida ou expirada.' });
  }
};

// Rotas internas (cron/manutenção): exigem um segredo configurado no servidor, sem valor padrão
const validarChaveInterna = (req, res, next) => {
  if (!process.env.CRON_SECRET) {
    return res.status(503).json({ error: 'Rota desativada: CRON_SECRET não configurada.' });
  }
  if (!compararSegredo(req.headers['x-cron-key'], process.env.CRON_SECRET)) {
    return res.status(401).json({ error: 'Acesso negado.' });
  }
  next();
};

// Fecha uma conexão do WhatsApp sem deslogar. Na versão 7 do Baileys o end() é assíncrono:
// o erro dele (conexão já fechada) é ignorado aqui em vez de virar uma promessa rejeitada solta.
const encerrarSocket = (sock) => {
  try {
    Promise.resolve(sock?.end(undefined)).catch(() => {});
  } catch (e) { /* já fechada */ }
};

const sessions = new Map();
const userJids = new Map();

// Mensagens entregues atrasadas pelo WhatsApp ("append") só são processadas se forem destas últimas horas:
// depois de muito tempo fora do ar, comandos velhos não são reexecutados
const JANELA_MENSAGEM_ATRASADA_MS = 12 * 60 * 60 * 1000;

// "Modo ativo": o mesmo aviso que o WhatsApp Web e a própria biblioteca mandam ao conectar (iq xmlns="passive" → active).
// Sem ele, o WhatsApp trata o aparelho como PASSIVO e não entrega mensagens em tempo real, só na próxima reconexão.
// A biblioteca envia uma vez ao conectar; se essa tentativa falha (vimos consultas iniciais dando "Timed Out"),
// a conexão fica "surda". Aqui reenviamos com novas tentativas e a cada 10 minutos.
const avisarModoAtivo = (sock) => sock.query({
  tag: 'iq',
  attrs: { to: '@s.whatsapp.net', xmlns: 'passive', type: 'set' },
  content: [{ tag: 'active', attrs: {} }]
}, 20000); // no máximo 20s por tentativa

async function garantirModoAtivo(sock, userId) {
  const esperas = [3000, 15000, 45000];
  for (let i = 0; i < esperas.length; i++) {
    await new Promise(r => setTimeout(r, esperas[i]));
    if (sessions.get(userId) !== sock) return; // conexão já foi substituída
    try {
      await avisarModoAtivo(sock);
      console.log(`🟢 ${userId}: WhatsApp confirmou o modo ativo (entrega em tempo real)`);
      return;
    } catch (e) {
      console.warn(`⚠️ ${userId}: tentativa ${i + 1} de ativar o modo ativo falhou (${e?.message || e})`);
    }
  }
  console.warn(`⚠️ ${userId}: não foi possível confirmar o modo ativo; as mensagens podem chegar só na reconexão`);
}

// ============================================================================
// ESTADO DA CONEXÃO NO BANCO: o site mostra exatamente o que está gravado aqui.
// As gravações de cada usuário entram numa fila (uma por vez, na ordem em que foram decididas):
// assim um "reconectando" antigo nunca chega depois de um "conectado" mais novo.
// ============================================================================
const filaEstadoPorUsuario = new Map(); // userId -> última gravação da fila
function gravarEstadoWhatsApp(userId, campos) {
  const anterior = filaEstadoPorUsuario.get(userId) || Promise.resolve();
  const atual = anterior
    .then(() => {
      if (contasSendoExcluidas.has(userId)) return null; // conta apagada: não recria o documento
      return db.collection('users').doc(userId).set(campos, { merge: true });
    })
    .catch((e) => console.warn(`⚠️ ${userId}: não foi possível gravar o estado do WhatsApp (${e?.message || e})`));
  filaEstadoPorUsuario.set(userId, atual);
  atual.then(() => {
    if (filaEstadoPorUsuario.get(userId) === atual) filaEstadoPorUsuario.delete(userId);
  });
  return atual;
}

// ============================================================================
// SAÚDE DA CONEXÃO: detecta quando o WhatsApp para de entregar mensagens a uma conexão "aberta"
// (o site mostrava "Conectado" e o robô não respondia) e avisa o cliente de verdade.
// ============================================================================
const ultimoPacotePorUsuario = new Map();   // userId -> quando chegou o último sinal do WhatsApp (mensagem, recibo, notificação ou status)
const conectadoDesdePorUsuario = new Map(); // userId -> quando a conexão atual abriu (só existe enquanto ela está aberta)
const monitoradoDesde = new Map();          // userId -> quando a conexão abriu pela 1ª vez neste servidor (reconexões automáticas NÃO zeram)
const forasDaListaSeguidas = new Map();     // userId -> verificações seguidas sem o FinZap na lista de aparelhos
const reconexaoPorSilencio = new Map();     // userId -> quando reconectamos por silêncio (só some quando volta a chegar sinal)
const alertaAtual = new Map();              // userId -> texto do alerta gravado no banco (evita gravar repetido)

const SILENCIO_SUSPEITO_MS = 2 * 60 * 60 * 1000;             // 2h sem nenhum sinal do WhatsApp
const ESPERA_APOS_RECONEXAO_POR_SILENCIO_MS = 15 * 60 * 1000; // reconectou e continuou mudo: avisa o cliente

// Grava (ou limpa) o aviso que o site mostra. Só grava quando muda.
async function definirAlertaWhatsApp(userId, texto) {
  const valor = texto || null;
  if ((alertaAtual.get(userId) || null) === valor) return;
  if (valor) alertaAtual.set(userId, valor);
  else alertaAtual.delete(userId);
  await gravarEstadoWhatsApp(userId, { whatsapp_alerta: valor });
}

// Pergunta ao WhatsApp a lista de aparelhos da conta (igual a "Aparelhos conectados" no celular)
// e diz se ESTA conexão ainda está nela. null = não deu para saber.
async function aparelhoAindaVinculado(sock) {
  const meuJid = sock.user?.id;
  const decod = meuJid ? Baileys.jidDecode(meuJid) : null;
  if (!decod || typeof decod.device !== 'number') return null;
  const consulta = new Baileys.USyncQuery().withContext('message').withDeviceProtocol();
  consulta.withUser(new Baileys.USyncUser().withId(Baileys.jidNormalizedUser(meuJid)));
  const resultado = await sock.executeUSyncQuery(consulta);
  const lista = resultado?.list?.[0]?.devices?.deviceList;
  if (!Array.isArray(lista) || lista.length === 0) return null; // resposta vazia: inconclusivo
  return lista.some(d => Number(d.id) === decod.device);
}

async function verificarSaudeDasConexoes() {
  const agora = Date.now();
  const horaBR = new Date(agora - 3 * 60 * 60 * 1000).getUTCHours();
  for (const [userId, sock] of sessions) {
    try {
      // Conexão que não está aberta é assunto do vigia das conexões (mais abaixo)
      if (!sock?.user?.id || !conectadoDesdePorUsuario.has(userId)) continue;

      // 1) O FinZap ainda está na lista de aparelhos da conta?
      let vinculado = null;
      try { vinculado = await aparelhoAindaVinculado(sock); } catch (e) { /* consulta falhou: inconclusivo */ }
      if (vinculado === false) {
        const n = (forasDaListaSeguidas.get(userId) || 0) + 1;
        forasDaListaSeguidas.set(userId, n);
        console.warn(`🩺 ${userId}: o FinZap não aparece na lista de aparelhos da conta (verificação ${n})`);
        if (n >= 2) {
          // Confirmado: o WhatsApp não entrega mais nada a esta conexão. Mostra como desconectado, com o motivo.
          console.warn(`🛑 ${userId}: aparelho desvinculado da conta. Pedindo para gerar um novo QR Code.`);
          const remoteJid = userJids.get(userId);
          if (remoteJid) {
            await enviarMensagemSegura(sock, remoteJid, {
              text: '⚠️ *O FinZap perdeu o vínculo com o seu WhatsApp.*\nAbra o site do FinZap, vá em *Conexão WhatsApp* e gere um novo QR Code para voltar a lançar por aqui.'
            }).catch(() => {});
          }
          sessions.delete(userId);
          geracaoSessao.set(userId, (geracaoSessao.get(userId) || 0) + 1);
          encerrarSocket(sock);
          forasDaListaSeguidas.delete(userId);
          esquecerEstadoDaConexao(userId);
          await registrarErroWhatsApp(userId, 'O WhatsApp desvinculou o FinZap da sua conta (ele não aparece mais em "Aparelhos conectados"). Gere um novo QR Code para reconectar.');
          continue;
        }
      } else if (vinculado === true) {
        forasDaListaSeguidas.delete(userId);
      }

      // 2) Silêncio longo: nenhum sinal do WhatsApp há 2h (só entre 7h e 23h).
      // A referência NÃO é zerada pelas reconexões automáticas: antes, a reconexão por silêncio
      // reiniciava o relógio e apagava a marca, então o aviso nunca chegava a aparecer no site.
      const referencia = Math.max(ultimoPacotePorUsuario.get(userId) || 0, monitoradoDesde.get(userId) || 0);
      if (agora - referencia <= SILENCIO_SUSPEITO_MS) continue; // recebendo normalmente
      if (horaBR < 7 || horaBR >= 23) continue;                 // de madrugada, silêncio é normal

      const reconectouEm = reconexaoPorSilencio.get(userId);
      if (!reconectouEm) {
        // Primeira vez: tenta reconectar (o WhatsApp entrega o que estiver acumulado)
        console.warn(`🩺 ${userId}: 2h sem nenhum sinal do WhatsApp. Reconectando para tentar recuperar.`);
        reconexaoPorSilencio.set(userId, agora);
        encerrarSocket(sock); // o evento de "fechou" agenda a reconexão normal
      } else if (agora - reconectouEm >= ESPERA_APOS_RECONEXAO_POR_SILENCIO_MS) {
        // Reconectou e continua mudo: avisa no site (o aviso some sozinho quando chegar qualquer sinal)
        await definirAlertaWhatsApp(userId,
          'Não recebemos nenhuma mensagem do seu WhatsApp nas últimas 2 horas, nem depois de reconectar. Se o robô não estiver respondendo, clique em "Reconectar com novo QR Code".');
      }
    } catch (e) {
      console.error(`Erro ao verificar a saúde da conexão de ${userId}:`, e);
    }
  }
}
setInterval(() => verificarSaudeDasConexoes(), 10 * 60 * 1000).unref();

// Diagnóstico: quantas mensagens (de qualquer conversa) cada conexão recebeu no último minuto.
// Mostra se o WhatsApp está entregando algo à conexão, sem registrar nada das mensagens.
const eventosPorUsuario = new Map(); // userId -> { notify, append, outros, brutos, brutosAtrasados }
const contadorDe = (userId) => {
  const c = eventosPorUsuario.get(userId) || { notify: 0, append: 0, outros: 0, brutos: 0, brutosAtrasados: 0 };
  eventosPorUsuario.set(userId, c);
  return c;
};
const contarEventoRecebido = (userId, evento) => {
  const c = contadorDe(userId);
  const n = evento?.messages?.length || 0;
  if (evento?.type === 'notify') c.notify += n;
  else if (evento?.type === 'append') c.append += n;
  else c.outros += n;
};
// Pacote de mensagem que chegou do WhatsApp ANTES de a biblioteca descriptografar.
// Se chegam pacotes mas não mensagens, o problema está no processamento; se nem pacotes chegam, o WhatsApp não está enviando.
const contarPacoteBruto = (userId, node) => {
  const c = contadorDe(userId);
  c.brutos += 1;
  if (node?.attrs?.offline) c.brutosAtrasados += 1;
  registrarSinal(userId);
};
// Chegou algo do WhatsApp para esta conexão (mensagem, recibo, notificação ou status): ela está
// viva e recebendo. Limpa o aviso de silêncio, se houver.
const registrarSinal = (userId) => {
  ultimoPacotePorUsuario.set(userId, Date.now());
  reconexaoPorSilencio.delete(userId);
  if (alertaAtual.get(userId) && conectadoDesdePorUsuario.has(userId)) definirAlertaWhatsApp(userId, null);
};
setInterval(() => {
  for (const [userId, c] of eventosPorUsuario) {
    console.log(`📨 ${userId}: últimos 60s — pacotes do WhatsApp: ${c.brutos} (${c.brutosAtrasados} atrasados) • mensagens: ${c.notify} na hora, ${c.append} atrasadas/cópias, ${c.outros} outras`);
  }
  eventosPorUsuario.clear();
}, 60 * 1000).unref();

// ============================================================================
// VIGIA DAS CONEXÕES: conexão já pareada que caiu e não voltou é reconectada, e o site passa a
// mostrar "reconectando" (antes ficava "Conectado" com o robô parado: quedas que caíam em casos
// sem reconexão, como o erro 440 ou uma falha ao iniciar, nunca eram retomadas nem avisadas).
// Quedas rápidas (a reconexão normal resolve em segundos) não aparecem no site.
// ============================================================================
const quedaDesde = new Map();        // userId -> quando a conexão caiu (e ainda não voltou)
const nivelAvisoQueda = new Map();   // userId -> 1 = avisou "reconectando" | 2 = avisou "gere um novo QR"
const reconexaoAgendada = new Map(); // userId -> marca da reconexão agendada (o vigia não cria outra por cima)
const iniciandoConexao = new Set();  // userIds com a criação da conexão em andamento

const AVISAR_QUEDA_APOS_MS = 2 * 60 * 1000;     // fora do ar há 2 min: o site mostra "reconectando"
const SUGERIR_NOVO_QR_APOS_MS = 20 * 60 * 1000; // fora há 20 min: o site sugere um novo QR (e seguimos tentando)
const CONEXAO_TRAVADA_MS = 3 * 60 * 1000;       // conexão que não abre nem fecha nesse tempo é recriada

const marcarQueda = (userId) => {
  if (!quedaDesde.has(userId)) quedaDesde.set(userId, Date.now());
};
const limparQueda = (userId) => {
  quedaDesde.delete(userId);
  nivelAvisoQueda.delete(userId);
};
// Esquece o que o vigia e a verificação de saúde sabem da conexão (novo QR, desconexão, desvínculo)
const esquecerEstadoDaConexao = (userId) => {
  limparQueda(userId);
  reconexaoAgendada.delete(userId);
  monitoradoDesde.delete(userId);
  reconexaoPorSilencio.delete(userId);
  substituicoesRecentes.delete(userId);
  alertaAtual.delete(userId);
};

// Há no volume uma sessão já pareada (QR lido) para o usuário?
const sessaoPareadaNoVolume = (userId) => {
  try {
    const creds = JSON.parse(fs.readFileSync(path.join(AUTH_BASE_DIR, `session_${userId}`, 'creds.json'), 'utf8'));
    return !!creds?.me?.id;
  } catch (e) {
    return false;
  }
};

const marcarReconectando = (userId, texto) => {
  alertaAtual.set(userId, texto);
  return gravarEstadoWhatsApp(userId, {
    whatsapp_status: 'RECONNECTING',
    whatsapp_alerta: texto,
    whatsapp_qrcode: null,
    whatsapp_qr_em: null
  });
};

async function vigiarConexoes() {
  if (servidorEncerrando) return;
  const agora = Date.now();

  // Conexão pareada criada há minutos que nunca abriu (nem fechou): travou no meio do caminho
  for (const [userId, sock] of sessions) {
    if (sock?._pareada && !conectadoDesdePorUsuario.has(userId) && agora - (sock._criadaEm || agora) > CONEXAO_TRAVADA_MS) {
      marcarQueda(userId);
    }
  }

  for (const [userId, desde] of quedaDesde) {
    try {
      if (contasSendoExcluidas.has(userId) || conectadoDesdePorUsuario.has(userId)) {
        limparQueda(userId);
        continue;
      }
      if (!sessaoPareadaNoVolume(userId)) {
        // A sessão salva sumiu (ex.: desconectou pelo site): não há o que reconectar
        limparQueda(userId);
        continue;
      }

      // Nenhuma reconexão em andamento (nem agendada)? Reconecta agora.
      const sock = sessions.get(userId);
      const travada = !!sock && agora - (sock._criadaEm || 0) > CONEXAO_TRAVADA_MS;
      if (!reconexaoAgendada.has(userId) && !iniciandoConexao.has(userId) && (!sock || travada)) {
        console.warn(`🛟 ${userId}: conexão fora do ar há ${Math.round((agora - desde) / 60000)} min sem reconexão em andamento. Reconectando agora.`);
        startWhatsAppForUser(userId);
      }

      // Aviso no site (cada nível é gravado uma única vez)
      const fora = agora - desde;
      if (fora >= SUGERIR_NOVO_QR_APOS_MS && nivelAvisoQueda.get(userId) !== 2) {
        nivelAvisoQueda.set(userId, 2);
        console.warn(`🚨 ${userId}: 20 min sem conseguir reconectar. Avisando no site.`);
        await marcarReconectando(userId, 'Não conseguimos reconectar seu WhatsApp nos últimos 20 minutos, e o robô não está respondendo. Clique em "Reconectar com novo QR Code" para voltar a usar. Enquanto isso, continuamos tentando sozinhos.');
      } else if (fora >= AVISAR_QUEDA_APOS_MS && !nivelAvisoQueda.has(userId)) {
        nivelAvisoQueda.set(userId, 1);
        console.warn(`⚠️ ${userId}: conexão fora do ar há mais de 2 min. Avisando no site.`);
        await marcarReconectando(userId, 'A conexão com o WhatsApp caiu e o FinZap está reconectando sozinho. Enquanto isso, o robô não responde.');
      }
    } catch (e) {
      console.error(`Erro ao vigiar a conexão de ${userId}:`, e);
    }
  }
}
setInterval(() => vigiarConexoes(), 60 * 1000).unref();

// IDs das mensagens já processadas (evita processar a mesma duas vezes). Guarda as 2.000 mais recentes.
const mensagensJaProcessadas = new Set();
const lembrarMensagemProcessada = (id) => {
  mensagensJaProcessadas.add(id);
  if (mensagensJaProcessadas.size > 2000) {
    mensagensJaProcessadas.delete(mensagensJaProcessadas.values().next().value);
  }
};
const sentMessagesCache = new Map();

const tentativasReconexao = new Map(); // userId -> tentativas seguidas sem conseguir abrir a conexão
const tentativas405 = new Map();       // userId -> vezes que o WhatsApp recusou a versão (erro 405)
const substituicoesRecentes = new Map(); // userId -> horários dos últimos erros 440 (sessão assumida por outra conexão)
const contasSendoExcluidas = new Set(); // userIds em exclusão/excluídos: o robô ignora e não grava nada
const geracaoSessao = new Map();       // userId -> número que muda quando o usuário pede nova conexão/desconexão

// Versão do WhatsApp Web usada na conexão. O WhatsApp recusa (erro 405) versões antigas, e a lista do
// Baileys pode estar atrasada. Ordem: manual (WA_VERSION="2,3000,123") -> WhatsApp Web ao vivo -> lista do Baileys -> padrão.
let cacheVersaoWA = { version: null, origem: null, em: 0 };
async function obterVersaoWhatsApp(forcarAtualizar = false) {
  if (process.env.WA_VERSION) {
    const v = process.env.WA_VERSION.split(',').map(n => Number(n.trim()));
    if (v.length === 3 && v.every(Number.isFinite)) return { version: v, origem: 'WA_VERSION (manual)' };
  }
  if (!forcarAtualizar && cacheVersaoWA.version && Date.now() - cacheVersaoWA.em < 30 * 60 * 1000) {
    return cacheVersaoWA;
  }

  const buscarAoVivo = Baileys.fetchLatestWaWebVersion || Baileys.default?.fetchLatestWaWebVersion;
  if (typeof buscarAoVivo === 'function') {
    try {
      const r = await buscarAoVivo();
      if (r?.version && r.isLatest !== false) {
        cacheVersaoWA = { version: r.version, origem: 'WhatsApp Web (ao vivo)', em: Date.now() };
        return cacheVersaoWA;
      }
    } catch (e) { /* tenta a próxima fonte */ }
  }

  try {
    const r = await fetchLatestBaileysVersion();
    if (r?.version) {
      cacheVersaoWA = { version: r.version, origem: 'lista do Baileys', em: Date.now() };
      return cacheVersaoWA;
    }
  } catch (e) { /* usa o padrão da biblioteca */ }

  return { version: undefined, origem: 'padrão da biblioteca' };
}

// Mostra o motivo no site (campo só escrito pelo servidor) e deixa o usuário tentar de novo
const registrarErroWhatsApp = (userId, texto) => {
  alertaAtual.delete(userId);
  return gravarEstadoWhatsApp(userId, {
    whatsapp_status: 'DISCONNECTED',
    whatsapp_qrcode: null,
    whatsapp_erro: texto,
    whatsapp_alerta: null
  });
};

// Reconexão agendada que é cancelada se o usuário pedir nova conexão/desconexão enquanto espera
// Fica true quando o Railway manda o servidor parar (deploy/reinício): a partir daí nada reconecta
// nem grava "desconectado" no banco — a instância nova é que assume as sessões.
let servidorEncerrando = false;

const agendarReconexao = (userId, esperaMs, forcarVersaoNova = false) => {
  const geracao = geracaoSessao.get(userId) || 0;
  const marca = Symbol('reconexao');
  reconexaoAgendada.set(userId, marca);
  setTimeout(() => {
    if (reconexaoAgendada.get(userId) !== marca) return; // cancelada, ou há outra agendada depois desta (ela é que vale)
    reconexaoAgendada.delete(userId);
    if (servidorEncerrando) return;
    if ((geracaoSessao.get(userId) || 0) !== geracao) return;
    startWhatsAppForUser(userId, forcarVersaoNova);
  }, esperaMs);
};

const semAcento = (str) => str ? str.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase() : '';

// Palavras genéricas, que não identificam um cartão nem um banco ("conta", "digital", "pix"...)
const PALAVRAS_GENERICAS_CARTAO = new Set([
  'cartao', 'credito', 'debito', 'pix', 'banco', 'bank', 'conta', 'corrente',
  'digital', 'poupanca', 'carteira', 'de', 'do', 'da'
]);
const tokensDe = (str) =>
  semAcento(str).split(/[^a-z0-9]+/).filter(t => t.length >= 2 && !PALAVRAS_GENERICAS_CARTAO.has(t));

// Acha na lista (cartões ou bancos) o item citado no texto: pelo nome completo ou, quando permitirParcial,
// por partes do nome ("infiniti", "c6"). Retorna { item }, { ambiguo: true } (mais de um serve) ou {}.
function acharPorNome(textoLimpo, lista, permitirParcial = true) {
  const texto = ` ${semAcento(textoLimpo).replace(/[^a-z0-9]+/g, ' ')} `;
  let melhor = null;
  let melhorPontos = 0;
  let empate = false;

  for (const c of lista) {
    const nomeNorm = semAcento(c.nome).replace(/[^a-z0-9]+/g, ' ').trim();
    let pontos = 0;
    if (nomeNorm && texto.includes(` ${nomeNorm} `)) {
      pontos = 100;
    } else if (permitirParcial) {
      for (const t of tokensDe(c.nome)) {
        if (texto.includes(` ${t} `)) pontos += 10;
      }
    }
    if (pontos > melhorPontos) { melhor = c; melhorPontos = pontos; empate = false; }
    else if (pontos > 0 && pontos === melhorPontos) { empate = true; }
  }

  if (empate) return { ambiguo: true };
  return melhor ? { item: melhor } : {};
}

// Versão para cartões (mantém o formato { cartao }).
// Partes do nome só valem quando permitirParcial = true (a pessoa escreveu "cartão"/"crédito"), para "pix c6" não virar cartão.
function acharCartaoNoTexto(textoLimpo, cartoes, permitirParcial = true) {
  const r = acharPorNome(textoLimpo, cartoes, permitirParcial);
  if (r.ambiguo) return { ambiguo: true };
  return r.item ? { cartao: r.item } : {};
}

// Converte números no formato brasileiro para ponto decimal, sem mexer em datas (20/11) nem em
// vírgulas que separam itens ("pão 5, leite 7"):
//   "1.500,00" -> "1500.00" | "2.000" -> "2000" | "12,5" -> "12.5" | "12,50" -> "12.50"
const normalizarValoresBR = (texto) =>
  String(texto || '')
    .replace(/\b(\d{1,3}(?:\.\d{3})+),(\d{1,2})\b/g, (_, inteiro, dec) => `${inteiro.replace(/\./g, '')}.${dec}`)
    .replace(/\b(\d{1,3}(?:\.\d{3})+)\b(?![.,]\d)/g, (m) => m.replace(/\./g, ''))
    .replace(/(\d),(\d{1,2})\b/g, '$1.$2');

// Acha o valor em dinheiro no texto (já normalizado), ignorando a quantidade de parcelas ("10x", "3 vezes")
const acharValorNoTexto = (texto) => {
  for (const m of String(texto || '').matchAll(/\d+(?:\.\d{1,2})?/g)) {
    const depois = texto.slice(m.index + m[0].length);
    if (/^\d/.test(depois)) continue;
    // Número grudado numa palavra ("C6", "Nubank2") é parte do nome, não valor
    if (m.index > 0 && /[a-zA-ZÀ-ÿ]/.test(texto[m.index - 1])) continue;
    if (/^\s*(?:x\b|vezes\b|parcelas?\b)/i.test(depois)) continue;
    return m;
  }
  return null;
};

// "transferi 4500 do C6 Bank para Aplicação C6" -> { valor: 4500, origem: 'C6 Bank', destino: 'Aplicação C6' }.
// Separa o texto no "para/pro/pra": a conta de ORIGEM é a citada antes, a de DESTINO a citada depois.
// Reconhece pelo nome inteiro ou por parte dele ("c6", "aplicação"), sem depender de espaços exatos.
function interpretarTransferencia(textoUsuario, bancos) {
  const valorMatch = acharValorNoTexto(normalizarValoresBR(textoUsuario));
  const valor = valorMatch ? parseFloat(valorMatch[0]) : 0;
  const limpo = semAcento(textoUsuario).replace(/\s+/g, ' ').trim();
  const partes = limpo.split(/\s(?:para|pro|pra)\s/);
  if (partes.length < 2) return { valor, origem: null, destino: null };
  const antes = partes[0];
  const depois = partes.slice(1).join(' ');
  const origem = acharPorNome(antes, bancos, true).item?.nome || null;
  const destino = acharPorNome(depois, bancos, true).item?.nome || null;
  return { valor, origem, destino };
}

const formatarDataBR = (isoDate) => {
  if (!isoDate || !isoDate.includes('-')) return isoDate || '';
  const [a, m, d] = isoDate.split('-');
  return `${d}/${m}/${a}`;
};

// Função para limpar a pasta local de sessão de um usuário
function limparPastaSessaoLocal(userId) {
  const userAuthDir = path.join(AUTH_BASE_DIR, `session_${userId}`);
  if (fs.existsSync(userAuthDir)) {
    fs.rmSync(userAuthDir, { recursive: true, force: true });
  }
}

// Data no mês indicado (mes pode passar de 11: vira o ano), limitando o dia ao último dia daquele mês:
// dia 31 em fevereiro -> 28/02 (o new Date puro daria 03/03)
const dataNoMesSemEstourar = (ano, mes, dia) => {
  const ultimoDia = new Date(ano, mes + 1, 0).getDate();
  return new Date(ano, mes, Math.min(Number(dia), ultimoDia));
};

// Função matemática avançada para calcular o mês/dia correto da Fatura do Cartão
const calcularDataFaturaCartao = (dataCompraIso, diaFechamento, diaVencimento, parcelaAtual = 1) => {
  diaFechamento = Number(diaFechamento);
  diaVencimento = Number(diaVencimento);
  const dataCompra = new Date(dataCompraIso + 'T12:00:00');
  let anoFatura = dataCompra.getFullYear();
  let mesFatura = dataCompra.getMonth(); 
  const diaCompra = dataCompra.getDate();

  if (diaCompra >= diaFechamento) mesFatura += 1;
  if (diaVencimento < diaFechamento) mesFatura += 1;
  mesFatura += (parcelaAtual - 1);

  // Cartão que vence dia 29/30/31 em mês mais curto vence no último dia do mês (e não escorrega para o mês seguinte)
  const dataVenc = dataNoMesSemEstourar(anoFatura, mesFatura, diaVencimento);
  const anoRes = dataVenc.getFullYear();
  const mesRes = String(dataVenc.getMonth() + 1).padStart(2, '0');
  const diaRes = String(dataVenc.getDate()).padStart(2, '0');

  return { anoMes: `${anoRes}-${mesRes}`, dataVencimento: `${anoRes}-${mesRes}-${diaRes}` };
};

async function enviarMensagemSegura(sock, remoteJid, conteudo) {
  const msgEnviada = await sock.sendMessage(remoteJid, conteudo);
  console.log(`📤 Resposta enviada (conversa=@${String(remoteJid).split('@')[1] || '?'})`);
  if (msgEnviada?.key?.id && msgEnviada?.message) {
    sentMessagesCache.set(msgEnviada.key.id, msgEnviada.message);
    if (sentMessagesCache.size > 500) {
      const firstKey = sentMessagesCache.keys().next().value;
      sentMessagesCache.delete(firstKey);
    }
  }
  return msgEnviada;
}

// ============================================================================
// ROTAS ASAAS, CONEXÃO E WEBHOOKS
// ============================================================================
let ultimaVerificacaoPorPing = 0;
app.get('/', (req, res) => {
  // Evita que chamadas públicas repetidas disparem leituras no banco sem parar
  const agora = Date.now();
  if (agora - ultimaVerificacaoPorPing > 5 * 60 * 1000) {
    ultimaVerificacaoPorPing = agora;
    verificarAlertasVencimento().catch(() => {});
  }
  res.status(200).send(`API FinZap Online (build ${BUILD_ID})`);
});

const ASAAS_API_KEY = process.env.ASAAS_API_KEY;

// Ambiente do Asaas: ASAAS_API_URL manda; sem ela, descobre pela chave
// (produção começa com "$aact_prod_", testes/sandbox com "$aact_hmlg_").
// Antes ia sempre para o sandbox, e uma chave de produção falhava em todas as cobranças.
const ASAAS_URL_PRODUCAO = 'https://api.asaas.com/v3';
const ASAAS_URL_SANDBOX = 'https://sandbox.asaas.com/api/v3';
const ASAAS_API_URL = process.env.ASAAS_API_URL
  || (ASAAS_API_KEY && ASAAS_API_KEY.includes('_prod_') ? ASAAS_URL_PRODUCAO : ASAAS_URL_SANDBOX);
const ASAAS_AMBIENTE = ASAAS_API_URL.includes('sandbox') ? 'TESTES (sandbox)' : 'PRODUÇÃO';

// ============================================================================
// CONTAS: TESTE GRÁTIS, ASSINATURA E PAINEL MASTER (tudo definido NO SERVIDOR)
// ============================================================================
const MASTER_EMAIL = (process.env.MASTER_EMAIL || 'icaro.kts@gmail.com').toLowerCase();
// Mais seguro que o e-mail: o UID da conta master no Firebase (Authentication → Usuários → "UID do usuário").
// Com MASTER_UID definido, só essa conta é master, mesmo que outra conta apareça com o mesmo e-mail.
const MASTER_UID = (process.env.MASTER_UID || '').trim();
const ehContaMaster = (req) => {
  if (MASTER_UID) return req.uid === MASTER_UID;
  return !!req.userEmail && req.userEmail.toLowerCase() === MASTER_EMAIL;
};
const DIAS_TESTE = Number(process.env.DIAS_TESTE || 14);
const UM_DIA_MS = 24 * 60 * 60 * 1000;

// Data de hoje (AAAA-MM-DD) no horário de Brasília. O servidor roda em UTC, e à noite
// toISOString() já viraria o dia seguinte, jogando a compra na fatura errada.
const hojeBR = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });

const temAcessoAtivo = (dados) => {
  const ate = dados?.acesso_ate?.toDate ? dados.acesso_ate.toDate() : null;
  return !!ate && ate.getTime() > Date.now();
};

// Código fixo do e-mail (SHA-256): identifica "este e-mail já teve conta" sem guardar o e-mail em si
function chaveDoEmail(email) {
  return crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');
}

const verificarAcessoAtivo = async (userId) => {
  const snap = await db.collection('users').doc(userId).get();
  return snap.exists && temAcessoAtivo(snap.data());
};

// Chamada pelo site no primeiro login (e em contas antigas sem período definido):
// cria a conta com o teste grátis. O navegador não consegue gravar esses campos (regras do Firestore).
app.post('/conta/iniciar', autenticarUsuario, limiteConta, async (req, res) => {
  try {
    const userRef = db.collection('users').doc(req.uid);
    const snap = await userRef.get();
    const dados = snap.exists ? snap.data() : {};

    if (dados.acesso_ate) return res.json({ ok: true, criada: false });

    const ehMaster = ehContaMaster(req);
    let status = 'TESTE';
    let acessoAte = new Date(Date.now() + DIAS_TESTE * UM_DIA_MS);

    if (ehMaster) {
      status = 'ATIVO';
      acessoAte = new Date(Date.now() + 50 * 365 * UM_DIA_MS);
    } else if (dados.plano_validade) {
      // Conta antiga que já tinha pago: respeita a validade que já existia
      const validade = new Date(`${dados.plano_validade}T23:59:59-03:00`);
      if (validade.getTime() > Date.now()) {
        status = 'ATIVO';
        acessoAte = validade;
      }
    } else if (req.userEmail) {
      // E-mail de uma conta que já foi excluída: a conta nova nasce sem teste grátis (vai direto para assinar)
      const excluida = await db.collection('contas_excluidas').doc(chaveDoEmail(req.userEmail)).get();
      if (excluida.exists && excluida.data()?.teste_usado) {
        status = 'EXPIRADO';
        acessoAte = new Date();
      }
    }

    await userRef.set({
      email: req.userEmail,
      status_assinatura: status,
      acesso_ate: admin.firestore.Timestamp.fromDate(acessoAte),
      ...(dados.whatsapp_status ? {} : { whatsapp_status: 'DISCONNECTED' }),
      ...(snap.exists ? {} : { criadoEm: admin.firestore.FieldValue.serverTimestamp() })
    }, { merge: true });

    res.json({ ok: true, criada: !snap.exists });
  } catch (error) {
    console.error('Erro em /conta/iniciar:', error);
    res.status(500).json({ error: 'Erro ao iniciar a conta.' });
  }
});

// Lista de clientes para o painel master: só o servidor lê todos os usuários e só devolve dados de conta
app.post('/admin/clientes', autenticarUsuario, limiteAdmin, async (req, res) => {
  if (!ehContaMaster(req)) {
    return res.status(403).json({ error: 'Acesso negado.' });
  }
  try {
    const snap = await db.collection('users').limit(500).get();
    const clientes = snap.docs.map(d => {
      const x = d.data();
      return {
        id: d.id,
        email: x.email || null,
        status_assinatura: x.status_assinatura || null,
        plano_validade: x.plano_validade || null,
        acesso_ate: x.acesso_ate?.toDate ? x.acesso_ate.toDate().toISOString() : null,
        whatsapp_status: x.whatsapp_status || null
      };
    });
    res.json({ clientes });
  } catch (error) {
    console.error('Erro em /admin/clientes:', error);
    res.status(500).json({ error: 'Erro ao listar clientes.' });
  }
});

// Preço da assinatura definido NO SERVIDOR (o site não decide quanto cobrar)
const VALOR_PLANO = Number(process.env.PLANO_VALOR || 49.9);
const STATUS_PAGAMENTO_OK = ['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'];

app.post('/asaas/gerar-cobranca', autenticarUsuario, limiteCobranca, async (req, res) => {
  const userId = req.uid;
  const email = req.userEmail;
  const nome = typeof req.body?.nome === 'string' ? req.body.nome.slice(0, 100) : '';

  if (!ASAAS_API_KEY) {
    return res.status(503).json({ error: 'Pagamentos indisponíveis no momento.' });
  }

  try {
    const clienteRes = await fetch(`${ASAAS_API_URL}/customers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'access_token': ASAAS_API_KEY },
      body: JSON.stringify({ name: nome || 'Cliente FinZap', email, externalReference: userId })
    });
    const cliente = await clienteRes.json();
    if (!cliente.id) {
      console.error('Asaas: falha ao criar cliente', cliente);
      return res.status(502).json({ error: 'Erro ao gerar cobrança no Asaas' });
    }

    const cobrancaRes = await fetch(`${ASAAS_API_URL}/payments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'access_token': ASAAS_API_KEY },
      body: JSON.stringify({
        customer: cliente.id,
        billingType: 'PIX',
        value: VALOR_PLANO,
        dueDate: hojeBR(),
        description: 'Assinatura Mensal FinZap SaaS',
        externalReference: userId
      })
    });

    const cobranca = await cobrancaRes.json();
    if (!cobranca.invoiceUrl) {
      console.error('Asaas: falha ao criar cobrança', cobranca);
      return res.status(502).json({ error: 'Erro ao gerar cobrança no Asaas' });
    }
    res.json({ invoiceUrl: cobranca.invoiceUrl, id: cobranca.id });
  } catch (error) {
    console.error('Erro em /asaas/gerar-cobranca:', error);
    res.status(500).json({ error: 'Erro ao gerar cobrança no Asaas' });
  }
});

app.post('/webhook/asaas', limiteWebhook, async (req, res) => {
  // 1) Só o Asaas conhece este token (configure o mesmo valor no painel do Asaas, em Webhooks)
  if (!process.env.ASAAS_WEBHOOK_TOKEN) {
    console.error('❌ ASAAS_WEBHOOK_TOKEN não configurado: webhook recusado.');
    return res.status(503).send('Webhook indisponível');
  }
  if (!compararSegredo(req.headers['asaas-access-token'], process.env.ASAAS_WEBHOOK_TOKEN)) {
    return res.status(401).send('Não autorizado');
  }

  try {
    const { event, payment } = req.body || {};

    if ((event === 'PAYMENT_RECEIVED' || event === 'PAYMENT_CONFIRMED') && payment?.id) {
      // 2) Não confia no corpo do webhook: confirma o pagamento direto na API do Asaas
      const confirmRes = await fetch(`${ASAAS_API_URL}/payments/${encodeURIComponent(payment.id)}`, {
        headers: { 'access_token': ASAAS_API_KEY }
      });
      if (!confirmRes.ok) {
        console.error('Asaas: não foi possível confirmar o pagamento', payment.id, confirmRes.status);
        return res.status(502).send('Falha ao confirmar pagamento');
      }
      const pagamento = await confirmRes.json();

      const userId = pagamento.externalReference;
      const statusOk = STATUS_PAGAMENTO_OK.includes(pagamento.status);
      const valorOk = Number(pagamento.value) >= VALOR_PLANO;

      if (userId && statusOk && valorOk) {
        const userRef = db.collection('users').doc(userId);
        await db.runTransaction(async (t) => {
          const userSnap = await t.get(userRef);
          if (!userSnap.exists) return;
          const dados = userSnap.data();

          // O Asaas pode avisar duas vezes o mesmo pagamento (confirmado e recebido): conta só uma vez
          if (dados.ultimo_pagamento_id === pagamento.id) return;

          // Soma 30 dias a partir do fim do acesso atual (se ainda válido) ou de hoje
          const atual = dados.acesso_ate?.toDate ? dados.acesso_ate.toDate() : null;
          const base = atual && atual.getTime() > Date.now() ? atual : new Date();
          const novoFim = new Date(base.getTime() + 30 * UM_DIA_MS);

          t.set(userRef, {
            status_assinatura: 'ATIVO',
            acesso_ate: admin.firestore.Timestamp.fromDate(novoFim),
            plano_validade: novoFim.toISOString().split('T')[0],
            ultimo_pagamento_id: pagamento.id
          }, { merge: true });
        });
      } else {
        console.warn('Webhook Asaas ignorado (dados não conferem):', pagamento.id, pagamento.status);
      }
    }

    res.status(200).send('Webhook processado com sucesso');
  } catch (error) {
    console.error('Erro no webhook do Asaas:', error);
    res.status(500).send('Erro ao processar webhook');
  }
});

// Dispara para TODOS os usuários: só para uso interno (cron), nunca pelo navegador
// O cron faz a mesma verificação automática (uma vez por dia por usuário, a partir das 8h):
// antes ele usava o modo de TESTE e mandava "Teste de Alerta" para todos a cada chamada
app.get('/verificar-alertas', limiteInterno, validarChaveInterna, async (req, res) => {
  await verificarAlertasVencimento();
  res.status(200).send('OK - Alertas verificados');
});

// Teste de alerta: só para o próprio usuário logado
app.post('/whatsapp/testar-alerta', autenticarUsuario, limiteTesteAlerta, async (req, res) => {
  await verificarAlertasVencimento({ teste: true, apenasUserId: req.uid });
  res.json({ ok: true });
});

app.post(['/conectar', '/whatsapp/iniciar'], autenticarUsuario, limiteConexaoWpp, async (req, res) => {
  const userId = req.uid;
  try {
    if (!(await verificarAcessoAtivo(userId))) {
      return res.status(402).json({ error: 'Assinatura necessária para conectar o WhatsApp.' });
    }

    // Tira a conexão antiga do mapa ANTES de encerrá-la, para o evento de "fechou" dela ser ignorado
    const sockAntigo = sessions.get(userId);
    sessions.delete(userId);
    geracaoSessao.set(userId, (geracaoSessao.get(userId) || 0) + 1);
    tentativasReconexao.delete(userId);
    tentativas405.delete(userId);
    esquecerEstadoDaConexao(userId); // antes de qualquer espera: o vigia não pode reconectar a sessão antiga
    if (sockAntigo) {
      encerrarSocket(sockAntigo);
    }

    limparPastaSessaoLocal(userId);
    await gravarEstadoWhatsApp(userId, {
      whatsapp_status: 'DISCONNECTED',
      whatsapp_erro: null,
      whatsapp_qrcode: null,
      whatsapp_qr_em: null,
      whatsapp_alerta: null
    });
    startWhatsAppForUser(userId, true);
    res.json({ ok: true, message: 'Gerando novo QR Code...' });
  } catch (err) {
    console.error('Erro na rota /conectar:', err);
    res.status(500).json({ error: err.message });
  }
});

// Desliga o WhatsApp do usuário: sai do aparelho, apaga a sessão do volume e esquece o que estava na memória
async function desligarWhatsAppDoUsuario(userId) {
  const sock = sessions.get(userId);
  sessions.delete(userId);
  geracaoSessao.set(userId, (geracaoSessao.get(userId) || 0) + 1);
  tentativasReconexao.delete(userId);
  tentativas405.delete(userId);
  esquecerEstadoDaConexao(userId); // antes de qualquer espera: o vigia não pode reconectar a sessão que está saindo
  if (sock) {
    try { await sock.logout(); } catch (e) {}
  }

  limparPastaSessaoLocal(userId);
}

app.post(['/desconectar', '/whatsapp/desconectar'], autenticarUsuario, limiteConexaoWpp, async (req, res) => {
  const userId = req.uid;
  await desligarWhatsAppDoUsuario(userId);

  await gravarEstadoWhatsApp(userId, {
    whatsapp_status: 'DISCONNECTED',
    whatsapp_qrcode: null,
    whatsapp_erro: null,
    whatsapp_alerta: null
  });

  res.json({ ok: true });
});

// Estado AO VIVO da conexão, direto da memória do servidor. O site confere de tempos em tempos:
// se o servidor caiu ou perdeu a conexão, o banco pode ainda dizer "Conectado"; esta resposta não.
app.post('/whatsapp/status', autenticarUsuario, (req, res) => {
  const userId = req.uid;
  const conectado = conectadoDesdePorUsuario.has(userId);
  const estado = conectado ? 'CONECTADO'
    : quedaDesde.has(userId) || reconexaoAgendada.has(userId) || iniciandoConexao.has(userId) ? 'RECONECTANDO'
    : sessions.has(userId) ? 'CONECTANDO'
    : 'SEM_CONEXAO';
  res.json({ conectado, estado, fora_desde: quedaDesde.get(userId) || null, build: BUILD_ID });
});

// Exclusão da conta (direito do titular — LGPD art. 18). Apaga o WhatsApp conectado, todos os dados
// do Firestore (conta + lançamentos + regras) e o login. Fica guardado só um código (hash) do e-mail,
// que não permite descobrir o e-mail, para a mesma pessoa não ganhar outro teste grátis recriando a conta.
const MAX_IDADE_LOGIN_PARA_EXCLUIR_S = 10 * 60;

app.post('/conta/excluir', autenticarUsuario, limiteExcluirConta, async (req, res) => {
  const userId = req.uid;
  if (ehContaMaster(req)) {
    return res.status(403).json({ error: 'A conta master não pode ser excluída pelo site.' });
  }
  // Exige senha digitada há pouco: um token antigo (celular esquecido logado) não basta para apagar tudo
  if (!req.authTime || Date.now() / 1000 - req.authTime > MAX_IDADE_LOGIN_PARA_EXCLUIR_S) {
    return res.status(401).json({ error: 'Por segurança, confirme sua senha de novo.', reautenticar: true });
  }
  if (contasSendoExcluidas.has(userId)) {
    return res.status(409).json({ error: 'A exclusão desta conta já está em andamento.' });
  }

  contasSendoExcluidas.add(userId);
  try {
    await desligarWhatsAppDoUsuario(userId);

    if (req.userEmail) {
      await db.collection('contas_excluidas').doc(chaveDoEmail(req.userEmail)).set({
        teste_usado: true,
        excluida_em: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    }

    await db.recursiveDelete(db.collection('users').doc(userId));
    await admin.auth().deleteUser(userId).catch((e) => {
      if (e?.code !== 'auth/user-not-found') throw e;
    });

    for (const mapa of [userJids, ultimoPacotePorUsuario, conectadoDesdePorUsuario, forasDaListaSeguidas,
      reconexaoPorSilencio, eventosPorUsuario, cacheRegras, monitoradoDesde, quedaDesde, nivelAvisoQueda,
      reconexaoAgendada, substituicoesRecentes]) {
      mapa.delete(userId);
    }
    console.log(`🗑️ Conta excluída a pedido do usuário: ${userId}`);
    res.json({ ok: true });
  } catch (error) {
    contasSendoExcluidas.delete(userId);
    console.error(`❌ Erro ao excluir a conta ${userId}:`, error);
    res.status(500).json({ error: 'Não foi possível excluir a conta agora. Tente de novo ou fale com o suporte.' });
  }
});

// ============================================================================
// 2. INICIALIZAÇÃO DO SOCKET DO WHATSAPP (COM VOLUME LOCAL - ZERO FIRESTORE)
// ============================================================================
async function startWhatsAppForUser(userId, forcarVersaoNova = false) {
  // O usuário pode pedir novo QR/desconectar enquanto esta conexão está sendo preparada: aí ela é descartada
  const geracao = geracaoSessao.get(userId) || 0;
  iniciandoConexao.add(userId);
  try {
    console.log(`⚡ A iniciar instância WhatsApp (Volume Local) para userId: ${userId}`);

    const userAuthDir = path.join(AUTH_BASE_DIR, `session_${userId}`);
    if (!fs.existsSync(userAuthDir)) {
      fs.mkdirSync(userAuthDir, { recursive: true });
    }

    const { state, saveCreds } = await useMultiFileAuthState(userAuthDir);
    const { version, origem: origemVersao } = await obterVersaoWhatsApp(forcarVersaoNova);
    if ((geracaoSessao.get(userId) || 0) !== geracao || servidorEncerrando || contasSendoExcluidas.has(userId)) {
      console.log(`↩️ ${userId}: pedido de conexão substituído enquanto era preparado; descartado.`);
      return;
    }
    console.log(`📦 Versão do WhatsApp para ${userId}: ${version ? version.join('.') : 'padrão'} (${origemVersao})`);
    // Pareada = já tem o número conectado (creds.me). O campo "registered" só vira true no pareamento
    // por CÓDIGO; pelo QR Code ele continua false, e o servidor achava que a sessão não estava pareada.
    const sessaoPareada = !!state.creds?.me?.id;

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: pino({ level: process.env.WA_LOG_LEVEL || 'warn' }),
      browser: Browsers.macOS('Desktop'),
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 25000,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      getMessage: async (key) => {
        if (sentMessagesCache.has(key.id)) {
          return sentMessagesCache.get(key.id);
        }
        return { conversation: 'FinZap SaaS' };
      }
    });

    sock._pareada = sessaoPareada; // o vigia só cuida de conexões já pareadas (QR lido)
    sock._criadaEm = Date.now();

    const anterior = sessions.get(userId);
    sessions.set(userId, sock);
    if (anterior && anterior !== sock) {
      encerrarSocket(anterior);
    }
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      if (contasSendoExcluidas.has(userId)) return; // conta apagada: não grava mais nada no banco
      try {
        await tratarMudancaConexao(update);
      } catch (e) {
        console.error(`❌ Erro ao tratar mudança de conexão de ${userId}:`, e);
      }
    });

    const tratarMudancaConexao = async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && sessions.get(userId) === sock) {
        console.log(`📱 QR Code gerado para ${userId}`);
        const qrBase64 = await QRCode.toDataURL(qr);
        if (sessions.get(userId) === sock) {
          await gravarEstadoWhatsApp(userId, {
            whatsapp_status: 'WAITING_QR',
            whatsapp_qrcode: qrBase64,
            whatsapp_qr_em: Date.now(),
            whatsapp_erro: null
          });
        }
      }

      if (connection === 'open') {
        // Conexão antiga que abriu atrasada (já foi substituída por outra): descarta
        if (sessions.get(userId) !== sock) {
          encerrarSocket(sock);
          return;
        }
        const meJid = sock.user?.id ? sock.user.id.split(':')[0] + '@s.whatsapp.net' : null;
        if (meJid) userJids.set(userId, meJid);

        // Estado em memória primeiro: o vigia e a verificação ao vivo do site enxergam na hora
        const agora = Date.now();
        const estavaForaDesde = quedaDesde.get(userId);
        conectadoDesdePorUsuario.set(userId, agora);
        if (!monitoradoDesde.has(userId)) monitoradoDesde.set(userId, agora);
        limparQueda(userId);
        alertaAtual.delete(userId);
        tentativasReconexao.delete(userId);
        tentativas405.delete(userId);

        gravarEstadoWhatsApp(userId, {
          whatsapp_status: 'CONNECTED',
          whatsapp_qrcode: null,
          whatsapp_qr_em: null,
          whatsapp_jid: meJid,
          whatsapp_erro: null,
          whatsapp_alerta: null
        });
        console.log(`✅ WhatsApp CONECTADO para: ${userId} (${meJid})${estavaForaDesde ? ` — voltou depois de ${Math.round((agora - estavaForaDesde) / 1000)}s fora do ar` : ''}`);

        // Garante que o WhatsApp trate esta conexão como ATIVA (senão ele só entrega as mensagens na próxima reconexão)
        garantirModoAtivo(sock, userId);
        if (sock._manterAtivo) clearInterval(sock._manterAtivo);
        sock._manterAtivo = setInterval(() => {
          if (sessions.get(userId) !== sock) return clearInterval(sock._manterAtivo);
          avisarModoAtivo(sock).catch(e => console.warn(`⚠️ ${userId}: falha ao reafirmar modo ativo (${e?.message || e})`));
        }, 10 * 60 * 1000);
      }

      if (connection === 'close') {
        if (sock._manterAtivo) clearInterval(sock._manterAtivo);
        if (sessions.get(userId) === sock) conectadoDesdePorUsuario.delete(userId);
        // Servidor sendo desligado no deploy: a conexão foi fechada por nós; não mexe no banco nem reconecta
        if (servidorEncerrando) return;
        // Conexão antiga ou substituída (ex.: o usuário pediu um novo QR): ignora, quem vale é a atual
        if (sessions.get(userId) !== sock) return;

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const detalhe = lastDisconnect?.error?.message || '';
        console.log(`🔌 Conexão de ${userId} fechou (código ${statusCode ?? 'sem código'}${detalhe ? `: ${detalhe}` : ''})`);
        const foiDeslogado = statusCode === DisconnectReason.loggedOut || statusCode === 401;
        // Sessão já pareada (QR lido): esta conexão TEM que voltar sozinha. Fica marcada como "caída"
        // até abrir de novo; se demorar, o vigia avisa no site e garante que haja uma reconexão em andamento.
        const pareadaAgora = !!state.creds?.me?.id;

        // As decisões abaixo são tomadas sem esperar o banco (as gravações entram na fila do usuário).
        // Assim, um pedido de novo QR que chegue no meio não é atropelado por esta reconexão.

        // A conexão que gerou o QR da tela morreu: tira o QR para ninguém escanear um QR "morto"
        // (o celular responde "Não foi possível conectar o dispositivo")
        if (!foiDeslogado && !pareadaAgora) {
          gravarEstadoWhatsApp(userId, { whatsapp_qrcode: null, whatsapp_qr_em: null });
        }

        if (foiDeslogado) {
          // Foi o WhatsApp que encerrou (a desconexão pelo site tira a conexão do mapa antes e não chega aqui)
          console.log(`🛑 Sessão encerrada/deslogada pelo WhatsApp para ${userId}. Limpando arquivos.`);
          limparPastaSessaoLocal(userId);
          sessions.delete(userId);
          tentativasReconexao.delete(userId);
          esquecerEstadoDaConexao(userId);
          registrarErroWhatsApp(userId, 'O WhatsApp desconectou o FinZap: o aparelho foi removido em "Aparelhos conectados" no celular, ou a sessão expirou. Gere um novo QR Code para voltar a usar o robô.');

        } else if (statusCode === DisconnectReason.connectionReplaced) {
          // Outra conexão abriu esta MESMA sessão. Antes esta instância só saía de cena e o site seguia
          // "Conectado" com o robô parado. Agora retoma a sessão; se a disputa se repetir, para e avisa
          // no site (para não ficar derrubando a outra conexão em ciclo).
          // Em deploy/reinício o servidor antigo recebe SIGTERM e não retoma (servidorEncerrando).
          const agora = Date.now();
          const recentes = (substituicoesRecentes.get(userId) || []).filter(t => agora - t < 30 * 60 * 1000);
          recentes.push(agora);
          substituicoesRecentes.set(userId, recentes);
          if (recentes.length >= 3) {
            console.error(`❌ Sessão de ${userId} assumida por outra conexão ${recentes.length}x em 30 min (440). Parando de disputar e avisando no site.`);
            sessions.delete(userId);
            esquecerEstadoDaConexao(userId);
            registrarErroWhatsApp(userId, 'A conexão do seu WhatsApp com o FinZap foi aberta em outro lugar várias vezes seguidas e foi encerrada. Gere um novo QR Code para reconectar.');
          } else {
            console.warn(`⚠️ Sessão de ${userId} assumida por outra conexão (440, ${recentes.length}ª vez em 30 min). Retomando em 60s.`);
            marcarQueda(userId);
            agendarReconexao(userId, 60 * 1000);
          }

        } else if (statusCode === 405) {
          // WhatsApp recusou a versão: tenta uma vez com a versão buscada ao vivo; depois desiste (sem martelar o servidor deles)
          const n = (tentativas405.get(userId) || 0) + 1;
          tentativas405.set(userId, n);
          if (n <= 1) {
            console.warn(`⚠️ WhatsApp recusou a versão (405) para ${userId}. Nova tentativa com a versão atual em 3s...`);
            if (pareadaAgora) marcarQueda(userId);
            agendarReconexao(userId, 3000, true);
          } else if (sessaoPareada || pareadaAgora) {
            // Aparelho já pareado: não desiste (senão a pessoa precisaria ler o QR de novo); tenta a cada 5 min
            console.error(`❌ Erro 405 persistente para ${userId} (${detalhe}). Nova tentativa em 5 min. Se continuar, atualize o Baileys ou defina WA_VERSION.`);
            marcarQueda(userId);
            agendarReconexao(userId, 5 * 60 * 1000, true);
          } else {
            console.error(`❌ Erro 405 persistente para ${userId} (${detalhe}). Atualize o Baileys ou defina WA_VERSION no servidor.`);
            sessions.delete(userId);
            registrarErroWhatsApp(userId, 'O WhatsApp recusou a conexão agora (erro 405). Tente novamente em alguns minutos.');
          }

        } else if (statusCode === DisconnectReason.restartRequired) {
          // Normal logo depois de ler o QR: a conexão precisa reiniciar
          if (pareadaAgora) marcarQueda(userId);
          agendarReconexao(userId, 1000);

        } else {
          const n = (tentativasReconexao.get(userId) || 0) + 1;
          tentativasReconexao.set(userId, n);

          if (!sessaoPareada && !pareadaAgora && n > 6) {
            console.warn(`⚠️ Desistindo de conectar ${userId} após ${n - 1} tentativas (Código: ${statusCode}).`);
            sessions.delete(userId);
            registrarErroWhatsApp(userId, 'Não foi possível concluir a conexão. Clique em "Gerar QR Code" para tentar de novo.');
          } else {
            // Aparelho já pareado: continua tentando para sempre, com espera crescente (máx. 60s)
            if (pareadaAgora) marcarQueda(userId);
            const espera = Math.min(5000 * 2 ** (n - 1), 60000);
            console.log(`🔄 Reconectando WhatsApp de ${userId} em ${Math.round(espera / 1000)}s (Código: ${statusCode}, tentativa ${n})...`);
            agendarReconexao(userId, espera);
          }
        }
      }
    };

    sock.ws.on('CB:message', (node) => contarPacoteBruto(userId, node));
    // Recibos, notificações e status também provam que o WhatsApp está entregando para esta conexão
    for (const evento of ['CB:receipt', 'CB:notification', 'CB:status']) {
      sock.ws.on(evento, () => registrarSinal(userId));
    }

    sock.ev.on('messages.upsert', async (evento) => {
      contarEventoRecebido(userId, evento);
      if (contasSendoExcluidas.has(userId)) return;
      try {
        await tratarMensagemRecebida(evento);
      } catch (e) {
        // Sem este try, uma falha aqui (Firestore/WhatsApp fora do ar) derrubava o servidor inteiro
        console.error(`❌ Erro ao tratar mensagem de ${userId}:`, e);
      }
    });

    const tratarMensagemRecebida = async ({ messages, type }) => {
      for (const msg of messages || []) {
        await tratarUmaMensagem(msg, type);
      }
    };

    // Diagnóstico: cada mensagem da conversa "Você mesmo" aparece no log com o motivo, se for ignorada
    // (nunca grava o texto da mensagem, só o tamanho)
    const tratarUmaMensagem = async (msg, type) => {
      const remoteJid = msg?.key?.remoteJid || '';
      const tipoConversa = remoteJid.split('@')[1] || '?';
      const ignorar = (motivo) => console.log(`📩 ${userId}: mensagem ignorada (${motivo}) [type=${type}, conversa=@${tipoConversa}, fromMe=${!!msg?.key?.fromMe}]`);

      if (remoteJid.endsWith('@g.us') || remoteJid.includes('broadcast') || remoteJid.includes('newsletter')) return; // grupos/status: sem log

      // O robô só responde na conversa "Você mesmo": conversas com outras pessoas saem aqui, sem log
      const meuNumero = (sock.user?.id || state.creds?.me?.id || '').split(':')[0].split('@')[0];
      const meuLid = (sock.user?.lid || state.creds?.me?.lid || '').split(':')[0].split('@')[0];
      // Só segue com CERTEZA de que é a conversa consigo mesmo. Confere o identificador da conversa e o
      // alternativo (remoteJidAlt, da versão 7: o número quando a conversa vem pelo LID, ou o contrário)
      const usuarioDoJid = (jid) => String(jid || '').split(':')[0].split('@')[0];
      const meusIds = new Set([meuNumero, meuLid].filter(Boolean));
      const remoteJidAlt = msg.key?.remoteJidAlt || '';
      const ehConversaComigo = [remoteJid, remoteJidAlt].some(j =>
        (String(j).endsWith('@s.whatsapp.net') || String(j).endsWith('@lid')) && meusIds.has(usuarioDoJid(j)));
      if (!ehConversaComigo) {
        // Diagnóstico (só para mensagens enviadas por você): mostra por que não foi reconhecida, sem expor números
        if (msg.key?.fromMe) {
          ignorar(`não reconhecida como conversa com você mesmo: temNumero=${!!meuNumero}, temLid=${!!meuLid}, alt=${remoteJidAlt ? '@' + remoteJidAlt.split('@')[1] : 'nenhum'}`);
        }
        return;
      }

      // "notify" = entregue na hora. "append" = entregue ATRASADA pelo WhatsApp (ele segurou enquanto achava que este
      // aparelho estava fora do ar e entregou na reconexão) ou cópia de uma mensagem que o próprio robô enviou.
      // Antes o "append" era sempre descartado, e mensagens enviadas nesses momentos ficavam sem resposta.
      const idMsg = msg.key?.id;
      if (type === 'append') {
        if (idMsg && sentMessagesCache.has(idMsg)) return; // resposta do próprio robô
        const tsMs = Number(msg.messageTimestamp?.low ?? msg.messageTimestamp ?? 0) * 1000;
        if (!tsMs || Date.now() - tsMs > JANELA_MENSAGEM_ATRASADA_MS) return ignorar('entregue atrasada, mas é antiga demais');
      } else if (type !== 'notify') {
        return ignorar('tipo de entrega desconhecido');
      }
      // A mesma mensagem nunca é processada duas vezes (pode chegar como notify e depois como append)
      if (idMsg && mensagensJaProcessadas.has(idMsg)) return;

      if (!msg.message) {
        // Sem conteúdo = o WhatsApp não conseguiu descriptografar para este aparelho conectado
        return ignorar(`sem conteúdo${msg.messageStubType ? `, stub ${msg.messageStubType}` : ''}${msg.messageStubParameters?.length ? `: ${msg.messageStubParameters.join(' ')}` : ''}`);
      }

      const texto = (
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        msg.message.ephemeralMessage?.message?.conversation ||
        msg.message.ephemeralMessage?.message?.extendedTextMessage?.text ||
        ''
      ).trim();

      if (!texto) return ignorar(`sem texto (${Object.keys(msg.message).join(',').slice(0, 80)})`);

      if (
        texto.startsWith('✅') || 
        texto.startsWith('📊') || 
        texto.startsWith('💳') || 
        texto.startsWith('🤖') || 
        texto.startsWith('📂') || 
        texto.startsWith('🎯') ||
        texto.startsWith('⚠️') ||
        texto.startsWith('🗑️') ||
        texto.startsWith('❓') ||
        texto.startsWith('🔔') ||
        texto.startsWith('🚨') ||
        texto.startsWith('📅') ||
        texto.startsWith('⏳') ||
        texto.startsWith('🏦') ||
        texto.startsWith('🔄') ||
        texto.startsWith('🟢') ||
        texto.startsWith('🧠') ||
        texto.startsWith('🤔')
      ) return; // resposta do próprio robô: sem log, para não poluir

      if (idMsg) lembrarMensagemProcessada(idMsg);
      console.log(`📩 ${userId}: mensagem recebida na conversa com você mesmo (${texto.length} caracteres, conversa=@${tipoConversa}${type === 'append' ? ', entregue atrasada pelo WhatsApp' : ''}) — processando`);
      userJids.set(userId, remoteJid);

      // Muitas mensagens em um minuto: ignora o excesso e avisa uma única vez
      const limiteMsg = limiteMensagensWpp.consumir(`u:${userId}`);
      if (!limiteMsg.ok) {
        if (limiteMsg.n === 31) {
          console.warn(`⛔ Excesso de mensagens do WhatsApp de ${userId}`);
          await sock.sendMessage(remoteJid, {
            text: '⏳ Você enviou muitas mensagens em pouco tempo. Aguarde um minuto e tente de novo.'
          });
        }
        return;
      }

      if (!(await verificarAcessoAtivo(userId))) {
        ignorar('teste/assinatura vencidos');
        await sock.sendMessage(remoteJid, {
          text: '⏳ Seu período de teste terminou. Assine o FinZap Pro no site para continuar lançando pelo WhatsApp.'
        });
        return;
      }

      await processarMensagemInteligente(userId, texto, sock, remoteJid);
    };

  } catch (err) {
    console.error(`❌ Erro ao iniciar WhatsApp de ${userId}:`, err);
    // Sessão já pareada: tenta de novo. Antes desistia aqui em silêncio, e o site seguia "Conectado" com o robô parado.
    if (!servidorEncerrando && !contasSendoExcluidas.has(userId) && (geracaoSessao.get(userId) || 0) === geracao
      && sessaoPareadaNoVolume(userId)) {
      marcarQueda(userId);
      const n = (tentativasReconexao.get(userId) || 0) + 1;
      tentativasReconexao.set(userId, n);
      const espera = Math.min(5000 * 2 ** (n - 1), 60000);
      console.log(`🔄 Nova tentativa de iniciar o WhatsApp de ${userId} em ${Math.round(espera / 1000)}s...`);
      agendarReconexao(userId, espera);
    }
  } finally {
    iniciandoConexao.delete(userId);
  }
}

// ============================================================================
// 3. ALERTA AUTOMÁTICO NO WHATSAPP
// ============================================================================
// Dias avisados no lembrete diário: o que vence hoje, amanhã e daqui a 3 dias
const DIAS_DE_ANTECEDENCIA = [
  { dias: 0, rotulo: 'Hoje' },
  { dias: 1, rotulo: 'Amanhã' },
  { dias: 3, rotulo: 'Em 3 dias' }
];

// Datas (AAAA-MM-DD) de cada janela, a partir de "hoje" no horário de Brasília
const janelasDeLembrete = (brTime) => DIAS_DE_ANTECEDENCIA.map(({ dias, rotulo }) => ({
  rotulo,
  data: new Date(Date.UTC(brTime.getUTCFullYear(), brTime.getUTCMonth(), brTime.getUTCDate() + dias)).toISOString().slice(0, 10)
}));

// Dia de vencimento "dia X" aplicado ao mês da data: dia 31 em fevereiro vence no último dia (28/29)
const venceNaData = (dataIso, diaVencimento) => {
  const dia = Number(diaVencimento);
  if (!dia) return false;
  const [ano, mes, diaData] = dataIso.split('-').map(Number);
  const ultimoDia = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
  return Math.min(dia, ultimoDia) === diaData;
};

// Lançamentos dos meses indicados (uma consulta só, sem ler o histórico inteiro)
async function buscarTransacoesDosMeses(userId, meses) {
  const unicos = [...new Set(meses)];
  const snap = await db.collection('users').doc(userId).collection('transacoes')
    .where('anoMes', 'in', unicos)
    .get();
  return snap.docs.map(d => d.data());
}

// Conta fixa PARCELADA (ex.: 15x): em qual parcela ela está no mês (AAAA-MM). Mesma conta do site.
//   parcelas_total = 15 | parcela_inicial = nº da primeira parcela controlada | mes_inicial = mês em que ela vence
// Retorna null para conta fixa sem fim; senão { numero, total, ativa } (ativa = há parcela nesse mês).
function parcelaDaContaFixa(cf, anoMes) {
  const total = Number(cf?.parcelas_total || 0);
  if (total < 1 || !cf.mes_inicial) return null;
  const [a1, m1] = cf.mes_inicial.split('-').map(Number);
  const [a2, m2] = anoMes.split('-').map(Number);
  const meses = (a2 - a1) * 12 + (m2 - m1);
  const numero = Number(cf.parcela_inicial || 1) + meses;
  return { numero, total, ativa: meses >= 0 && numero <= total };
}
// Nome com a parcela do mês: "Carro (4/15)"; conta fixa sem fim fica só com o nome
const nomeComParcela = (cf, anoMes) => {
  const p = parcelaDaContaFixa(cf, anoMes);
  return p ? `${cf.nome} (${p.numero}/${p.total})` : cf.nome;
};

// Monta um bloco de texto por dia que tem algo vencendo: contas fixas ainda não lançadas,
// contas agendadas em aberto e faturas de cartão com saldo
function montarLembretesDeVencimento({ janelas, contasFixas, cartoes, transacoes }) {
  const brl = (v) => `R$ ${Number(v || 0).toFixed(2)}`;
  const blocos = [];

  for (const { rotulo, data } of janelas) {
    const anoMes = data.slice(0, 7);
    const doMes = transacoes.filter(t => t.anoMes === anoMes);
    const itens = [];

    // Conta fixa: só avisa se ainda não houver lançamento dela no mês
    // (se já foi lançada como agendada, ela aparece logo abaixo pela data do agendamento; se já foi paga, some)
    for (const cf of contasFixas) {
      if (!venceNaData(data, cf.diaVencimento)) continue;
      if (cf.recorrencia === 'CREDITO') continue; // cobrada no cartão: já aparece na fatura
      if (parcelaDaContaFixa(cf, anoMes)?.ativa === false) continue; // parcelada: ainda não começou ou já terminou
      const jaLancada = doMes.some(t => t.conta_fixa_id === cf.id || semAcento(t.descricao).includes(semAcento(cf.nome)));
      if (jaLancada) continue;
      const receita = cf.tipo === 'RECEITA';
      const etiqueta = cf.recorrencia === 'DEBITO_AUTOMATICO'
        ? (receita ? 'cai na conta' : 'débito automático')
        : (receita ? 'a receber' : 'conta fixa');
      itens.push(`• ${nomeComParcela(cf, anoMes)} (${etiqueta}) — *${brl(cf.valorPadrao)}*`);
    }

    // Contas agendadas ainda em aberto que vencem nessa data
    for (const ag of doMes.filter(t => t.pago === false && t.data_vencimento === data)) {
      itens.push(`• ${ag.descricao} (${ag.tipo === 'RECEITA' ? 'a receber' : 'a pagar'}) — *${brl(ag.valor)}*`);
    }

    // Fatura do cartão que vence nessa data (soma o que ainda não foi pago; abatimentos parciais já descontam)
    for (const c of cartoes) {
      if (!venceNaData(data, c.diaVencimento)) continue;
      const fatura = doMes
        .filter(t => t.tipo === 'DESPESA' && semAcento(t.cartao_nome) === semAcento(c.nome) && !t.fatura_paga)
        .reduce((a, t) => a + Number(t.valor || 0), 0);
      if (fatura > 0) itens.push(`• Fatura do cartão ${c.nome} — *${brl(fatura)}*`);
    }

    if (itens.length > 0) {
      const [, mes, dia] = data.split('-');
      blocos.push(`📅 *${rotulo} (${dia}/${mes})*\n${itens.join('\n')}`);
    }
  }
  return blocos;
}

// teste = true: disparo pedido pelo próprio usuário no site (ignora horário e o "já avisei hoje"
// e responde mesmo quando não há nada vencendo). Sem teste: rotina automática, uma vez por dia.
async function verificarAlertasVencimento({ teste = false, apenasUserId = null } = {}) {
  try {
    const agora = new Date();
    const brTime = new Date(agora.getTime() - 3 * 60 * 60 * 1000);
    const horaAtual = brTime.getUTCHours();
    const dataHojeStr = brTime.toISOString().split('T')[0];
    const JANELAS_LEMBRETE = janelasDeLembrete(brTime);

    if (!teste && horaAtual < 8) return;

    let docsUsuarios;
    if (apenasUserId) {
      const unico = await db.collection('users').doc(apenasUserId).get();
      docsUsuarios = unico.exists && unico.data().whatsapp_status === 'CONNECTED' ? [unico] : [];
    } else {
      const usersSnap = await db.collection('users')
        .where('whatsapp_status', '==', 'CONNECTED')
        .get();
      docsUsuarios = usersSnap.docs;
    }

    docsUsuarios = docsUsuarios.filter(d => temAcessoAtivo(d.data()));

    for (const userDoc of docsUsuarios) {
      // Cada usuário no seu próprio try: uma falha em um não impede o alerta dos outros
      try {
        await enviarAlertaDoUsuario(userDoc);
      } catch (e) {
        console.error(`Erro ao enviar alerta de vencimento para ${userDoc.id}:`, e);
      }
    }

    async function enviarAlertaDoUsuario(userDoc) {
      const userId = userDoc.id;
      const userData = userDoc.data();

      if (!teste && userData.ultimo_alerta_data === dataHojeStr) return;

      const sock = sessions.get(userId);
      const remoteJid = userJids.get(userId) || userData.whatsapp_jid;
      if (!sock || !remoteJid) return;

      const contasFixas = userData.contas_fixas || userData.contasFixas || [];
      const cartoes = userData.cartoes || [];

      const blocos = montarLembretesDeVencimento({
        janelas: JANELAS_LEMBRETE,
        contasFixas,
        cartoes,
        transacoes: await buscarTransacoesDosMeses(userId, JANELAS_LEMBRETE.map(j => j.data.slice(0, 7)))
      });
      const avisos = blocos; // um bloco por dia que tem algo vencendo

      if (avisos.length > 0) {
        await enviarMensagemSegura(sock, remoteJid, {
          text: `🔔 *Lembrete de Vencimentos*\n\n` +
                `${blocos.join('\n\n')}\n\n` +
                `💡 _Quando pagar, envie "paguei [nome da conta] no pix" aqui no WhatsApp para dar baixa._`
        });
      } else if (teste) {
        await enviarMensagemSegura(sock, remoteJid, {
          text: `🔔 *Teste de Alerta FinZap (${formatarDataBR(dataHojeStr)})*\n\n✅ Nenhuma conta ou fatura em aberto vence hoje, amanhã nem nos próximos 3 dias.`
        });
      }

      // Marca o dia como avisado (no teste, só se ele de fato mandou os avisos, para não repetir às 8h)
      if (!teste || avisos.length > 0) {
        await db.collection('users').doc(userId).set({ ultimo_alerta_data: dataHojeStr }, { merge: true });
      }
    }
  } catch (e) {
    console.error('Erro ao verificar alertas de vencimento:', e);
  }
}

setInterval(() => verificarAlertasVencimento(), 30 * 60 * 1000);

// ============================================================================
// 3b. RESUMO SEMANAL NO WHATSAPP (domingo à noite, ou quando a pessoa pede "resumo da semana")
// ============================================================================
const RESUMO_DIA_SEMANA = 0; // domingo
const RESUMO_HORA = 19;      // a partir das 19h (Brasília)

const somarDiasIso = (dataIso, dias) => {
  const [a, m, d] = dataIso.split('-').map(Number);
  return new Date(Date.UTC(a, m - 1, d + dias)).toISOString().slice(0, 10);
};
const isoDeTimestamp = (ts) => {
  const dt = ts?.toDate ? ts.toDate() : null;
  return dt ? new Date(dt.getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10) : null;
};

// Data em que o gasto aconteceu: no crédito é a data da COMPRA (o vencimento é o da fatura);
// nos demais, a data do lançamento/pagamento
const dataDoGasto = (t) => {
  if (t.metodo === 'CREDITO') return t.data_compra || isoDeTimestamp(t.criadoEm);
  return t.data_pagamento || t.data_vencimento || isoDeTimestamp(t.criadoEm);
};

// Entra no "quanto gastei": despesa efetivada, sem transferência, pagamento de fatura (não é gasto novo)
// nem abatimento de fatura. Compra parcelada no crédito conta o valor TOTAL na semana da compra (parcela 1).
const valorGastoNaSemana = (t) => {
  if (t.tipo !== 'DESPESA' || t.pago === false) return 0;
  if (t.metodo === 'TRANSFERENCIA' || t.metodo === 'PAGAMENTO_FATURA') return 0;
  if (t.metodo === 'CREDITO' && Number(t.valor) < 0) return 0;
  const parcelas = Number(t.parcelas_total || 1);
  if (parcelas > 1) {
    if (t.metodo !== 'CREDITO') return Number(t.valor || 0); // boleto/pix parcelado: cada parcela paga é um gasto
    return Number(t.parcela_atual || 1) === 1 ? Number(t.valor || 0) * parcelas : 0;
  }
  return Number(t.valor || 0);
};

// Monta o texto do resumo da semana que termina em hojeIso (últimos 7 dias, hoje incluído).
// Retorna null quando não houve nenhum movimento na semana.
function montarResumoSemanal({ hojeIso, transacoes, orcamentos = {}, metas = [] }) {
  const brl = (v) => `R$ ${Number(v || 0).toFixed(2)}`;
  const inicio = somarDiasIso(hojeIso, -6);
  const inicioAnterior = somarDiasIso(hojeIso, -13);
  const fimAnterior = somarDiasIso(hojeIso, -7);
  const naFaixa = (d, de, ate) => !!d && d >= de && d <= ate;

  let gastoSemana = 0, gastoAnterior = 0, entradas = 0, qtd = 0;
  const porCategoria = {};
  for (const t of transacoes) {
    const d = dataDoGasto(t);
    const v = valorGastoNaSemana(t);
    if (v > 0 && naFaixa(d, inicio, hojeIso)) {
      gastoSemana += v;
      qtd += 1;
      const cat = t.categoria || 'Outros';
      porCategoria[cat] = (porCategoria[cat] || 0) + v;
    } else if (v > 0 && naFaixa(d, inicioAnterior, fimAnterior)) {
      gastoAnterior += v;
    }
    if (t.tipo === 'RECEITA' && t.pago !== false && t.metodo !== 'TRANSFERENCIA' && naFaixa(t.data_pagamento || t.data_vencimento, inicio, hojeIso)) {
      entradas += Number(t.valor || 0);
    }
  }
  if (qtd === 0 && entradas === 0) return null;

  const [, mi, di] = inicio.split('-');
  const [, mf, df] = hojeIso.split('-');
  const linhas = [`📊 *Resumo da semana (${di}/${mi} a ${df}/${mf})*`, ''];

  let comparacao = '';
  if (gastoAnterior > 0) {
    const pct = Math.round(((gastoSemana - gastoAnterior) / gastoAnterior) * 100);
    comparacao = pct === 0 ? ' (igual à semana passada)' : ` (${pct > 0 ? '▲' : '▼'} ${Math.abs(pct)}% vs. semana passada)`;
  }
  linhas.push(`💸 Gastos: *${brl(gastoSemana)}* em ${qtd} lançamento(s)${comparacao}`);
  if (entradas > 0) linhas.push(`💰 Entradas: *${brl(entradas)}*`);

  const top = Object.entries(porCategoria).sort((a, b) => b[1] - a[1]).slice(0, 3);
  if (top.length > 0) {
    linhas.push('', '🏷️ *Onde mais gastou*');
    top.forEach(([cat, v], i) => linhas.push(`${i + 1}. ${cat} — ${brl(v)}`));
  }

  // Orçamento do mês (mesma conta do painel do site: competência do mês, sem transferências/pagamento de fatura)
  const anoMes = hojeIso.slice(0, 7);
  const limites = Object.entries(orcamentos).filter(([, lim]) => Number(lim) > 0);
  if (limites.length > 0) {
    const gastoMesCat = {};
    for (const t of transacoes) {
      if (t.anoMes !== anoMes || t.tipo !== 'DESPESA' || t.pago === false) continue;
      if (t.metodo === 'TRANSFERENCIA' || t.metodo === 'PAGAMENTO_FATURA') continue;
      if (t.metodo === 'CREDITO' && Number(t.valor) < 0) continue;
      gastoMesCat[t.categoria] = (gastoMesCat[t.categoria] || 0) + Number(t.valor || 0);
    }
    const situacao = limites
      .map(([cat, lim]) => ({ cat, lim: Number(lim), gasto: gastoMesCat[cat] || 0 }))
      .map(o => ({ ...o, pct: Math.round((o.gasto / o.lim) * 100) }))
      .sort((a, b) => b.pct - a.pct);
    linhas.push('', '🎯 *Orçamento do mês*');
    for (const o of situacao) {
      const icone = o.pct >= 100 ? '🚨' : o.pct >= 80 ? '⚠️' : '✅';
      linhas.push(`${icone} ${o.cat}: ${o.pct}% (${brl(o.gasto)} de ${brl(o.lim)})`);
    }
  }

  // Próximos 7 dias: contas agendadas em aberto
  const fim7 = somarDiasIso(hojeIso, 7);
  const proximas = transacoes.filter(t => t.pago === false && t.tipo === 'DESPESA' && naFaixa(t.data_vencimento, somarDiasIso(hojeIso, 1), fim7));
  if (proximas.length > 0) {
    const total = proximas.reduce((a, t) => a + Number(t.valor || 0), 0);
    linhas.push('', `📅 Próximos 7 dias: ${proximas.length} conta(s) a pagar, somando *${brl(total)}*`);
  }

  // Metas e cofrinhos: progresso de cada uma
  const metasAtivas = (metas || []).filter(m => Number(m.valorAlvo) > 0);
  if (metasAtivas.length > 0) {
    linhas.push('', '🐷 *Metas*');
    for (const m of metasAtivas) {
      const pct = Math.round((Number(m.guardado || 0) / Number(m.valorAlvo)) * 100);
      linhas.push(`• ${m.nome}: ${pct}% (${brl(m.guardado)} de ${brl(m.valorAlvo)})${pct >= 100 ? ' 🎉' : ''}`);
    }
  }

  linhas.push('', '_Envie "resumo da semana" quando quiser ver de novo._');
  return linhas.join('\n');
}

// Busca os lançamentos que podem cair no resumo: mês anterior até 2 meses à frente
// (compras no crédito ficam no mês da fatura, que pode ser 1 ou 2 meses depois da compra)
async function buscarTransacoesParaResumo(userId, hojeIso) {
  const [a, m] = hojeIso.split('-').map(Number);
  const meses = [-1, 0, 1, 2].map(k => new Date(Date.UTC(a, m - 1 + k, 1)).toISOString().slice(0, 7));
  return buscarTransacoesDosMeses(userId, meses);
}

async function enviarResumoSemanal(userId, sock, remoteJid, { avisarSeVazio = false } = {}) {
  const hojeIso = hojeBR();
  const userSnap = await db.collection('users').doc(userId).get();
  const transacoes = await buscarTransacoesParaResumo(userId, hojeIso);
  const texto = montarResumoSemanal({ hojeIso, transacoes, orcamentos: userSnap.data()?.orcamentos || {}, metas: userSnap.data()?.metas || [] });
  if (texto) {
    await enviarMensagemSegura(sock, remoteJid, { text: texto });
  } else if (avisarSeVazio) {
    await enviarMensagemSegura(sock, remoteJid, { text: '📊 Nenhum gasto ou entrada lançado nos últimos 7 dias.' });
  }
  return !!texto;
}

// Rotina automática: domingo a partir das 19h, uma vez por semana para cada usuário conectado e com acesso
async function verificarResumoSemanal() {
  try {
    const brTime = new Date(Date.now() - 3 * 60 * 60 * 1000);
    if (brTime.getUTCDay() !== RESUMO_DIA_SEMANA || brTime.getUTCHours() < RESUMO_HORA) return;
    const hojeIso = brTime.toISOString().slice(0, 10);

    const snap = await db.collection('users').where('whatsapp_status', '==', 'CONNECTED').get();
    for (const userDoc of snap.docs) {
      try {
        const dados = userDoc.data();
        if (!temAcessoAtivo(dados) || dados.ultimo_resumo_semanal === hojeIso) continue;
        const sock = sessions.get(userDoc.id);
        const remoteJid = userJids.get(userDoc.id) || dados.whatsapp_jid;
        if (!sock || !remoteJid) continue;
        await enviarResumoSemanal(userDoc.id, sock, remoteJid);
        await userDoc.ref.set({ ultimo_resumo_semanal: hojeIso }, { merge: true });
      } catch (e) {
        console.error(`Erro ao enviar resumo semanal para ${userDoc.id}:`, e);
      }
    }
  } catch (e) {
    console.error('Erro na rotina do resumo semanal:', e);
  }
}

setInterval(() => verificarResumoSemanal(), 30 * 60 * 1000);

// ============================================================================
// 3c. LANÇAMENTOS RECORRENTES AUTOMÁTICOS (contas fixas com "recorrencia" definida no site)
//   A_PAGAR           -> no início do mês cria o lançamento EM ABERTO (a pagar / a receber)
//   DEBITO_AUTOMATICO -> no dia do vencimento lança como PAGO no banco escolhido (ou recebido, se receita)
//   CREDITO           -> no dia do vencimento lança no CARTÃO escolhido (entra na fatura)
//   LEMBRETE (ou sem o campo) -> só lembra, não lança nada (comportamento antigo)
// Conta fixa parcelada (parcelas_total) segue o mesmo modo, mas só entre a primeira e a última parcela.
// ============================================================================
const RECORRENCIA_HORA = 6; // roda a partir das 6h (Brasília), uma vez por dia
let ultimoDiaRecorrencias = null;

// Data do vencimento no mês (dia 31 em mês curto vira o último dia)
const dataNoMesIso = (anoMes, dia) => {
  const [a, m] = anoMes.split('-').map(Number);
  const ultimo = new Date(Date.UTC(a, m, 0)).getUTCDate();
  return `${anoMes}-${String(Math.min(Number(dia) || 1, ultimo)).padStart(2, '0')}`;
};

// Decide o que fazer com uma conta fixa recorrente hoje: 'lancar', 'esperar' (ainda não é o dia)
// ou 'pular_mes' (ativada depois do vencimento deste mês: começa no próximo, para não duplicar algo já pago)
function decidirRecorrencia(cf, hojeIso, jaLancadaNoMes, primeiraVez) {
  const mes = hojeIso.slice(0, 7);
  if (jaLancadaNoMes) return 'nada';
  const parcela = parcelaDaContaFixa(cf, mes);
  if (parcela && !parcela.ativa) return 'nada'; // ainda não começou ou já terminou
  const vencimento = dataNoMesIso(mes, cf.diaVencimento);
  // Parcelada: a pessoa escolheu o mês em que começa, então nenhuma parcela é pulada
  if (!parcela && primeiraVez && hojeIso > vencimento) return 'pular_mes';
  if (cf.recorrencia === 'A_PAGAR') return 'lancar';
  return hojeIso >= vencimento ? 'lancar' : 'esperar';
}

// Monta o lançamento do mês para a conta fixa (sem gravar)
function montarLancamentoRecorrente(cf, mes, cartoes) {
  const tipo = cf.tipo === 'RECEITA' ? 'RECEITA' : 'DESPESA';
  const vencimento = dataNoMesIso(mes, cf.diaVencimento);
  const base = {
    // A parcela vai só no nome: parcela_atual/parcelas_total são das compras parceladas (o resumo semanal
    // multiplicaria o valor e o recálculo de faturas mudaria o mês)
    descricao: nomeComParcela(cf, mes),
    valor: Number(cf.valorPadrao || 0),
    tipo,
    categoria: cf.categoria || (tipo === 'RECEITA' ? 'Receita' : 'Contas'),
    subcategoria: cf.subcategoria || 'Geral',
    conta_fixa_id: cf.id,
    recorrencia_mes: mes,
    origem: 'RECORRENCIA',
    mensagem_original: `Lançamento automático: ${cf.nome}`
  };

  if (cf.recorrencia === 'A_PAGAR') {
    return { ...base, metodo: 'BOLETO / AGENDADO', pago: false, data_vencimento: vencimento, anoMes: mes };
  }
  if (cf.recorrencia === 'DEBITO_AUTOMATICO') {
    return {
      ...base,
      metodo: tipo === 'RECEITA' ? 'PIX' : 'DEBITO',
      banco_nome: cf.conta || null,
      pago: true,
      data_vencimento: vencimento,
      data_pagamento: vencimento,
      anoMes: mes
    };
  }
  if (cf.recorrencia === 'CREDITO' && tipo === 'DESPESA') {
    const cartao = cartoes.find(c => semAcento(c.nome) === semAcento(cf.conta || ''));
    if (!cartao) return null; // cartão foi apagado: não lança
    const fatura = calcularDataFaturaCartao(vencimento, cartao.diaFechamento || 5, cartao.diaVencimento || 12, 1);
    return {
      ...base,
      metodo: 'CREDITO',
      cartao_nome: cartao.nome,
      pago: true,
      fatura_paga: false,
      parcela_atual: 1,
      parcelas_total: 1,
      data_compra: vencimento,
      data_vencimento: fatura.dataVencimento,
      anoMes: fatura.anoMes
    };
  }
  return null;
}

async function processarRecorrencias() {
  try {
    const brTime = new Date(Date.now() - 3 * 60 * 60 * 1000);
    if (brTime.getUTCHours() < RECORRENCIA_HORA) return;
    const hojeIso = brTime.toISOString().slice(0, 10);
    if (ultimoDiaRecorrencias === hojeIso) return;
    const mes = hojeIso.slice(0, 7);
    let criados = 0;

    const usuarios = await db.collection('users').get();
    for (const userDoc of usuarios.docs) {
      try {
        const dados = userDoc.data();
        if (!temAcessoAtivo(dados)) continue;
        const fixas = (dados.contas_fixas || []).filter(cf => cf?.id && cf.recorrencia && cf.recorrencia !== 'LEMBRETE');
        if (fixas.length === 0) continue;

        const lancadas = dados.recorrencias_lancadas || {};
        const marcar = {};
        for (const cf of fixas) {
          const acao = decidirRecorrencia(cf, hojeIso, lancadas[cf.id] === mes, !lancadas[cf.id]);
          if (acao === 'nada' || acao === 'esperar') continue;
          if (acao === 'pular_mes') { marcar[cf.id] = mes; continue; }

          // Já existe lançamento dessa conta fixa neste mês (ex.: baixa feita à mão pelo site)? Então não duplica.
          const existentes = await userDoc.ref.collection('transacoes').where('conta_fixa_id', '==', cf.id).get();
          const jaExiste = existentes.docs.some(d => {
            const t = d.data();
            return t.recorrencia_mes === mes || (!t.recorrencia_mes && t.anoMes === mes);
          });

          const lancamento = jaExiste ? null : montarLancamentoRecorrente(cf, mes, dados.cartoes || []);
          if (lancamento && lancamento.valor > 0) {
            try {
              // ID fixo por conta/mês: mesmo que a rotina rode duas vezes, o lançamento é criado uma vez só
              await userDoc.ref.collection('transacoes').doc(`rec_${cf.id}_${mes}`).create({
                ...lancamento,
                criadoEm: admin.firestore.FieldValue.serverTimestamp()
              });
              criados += 1;
            } catch (e) {
              if (e.code !== 6) throw e; // 6 = já existe
            }
          }
          marcar[cf.id] = mes;
        }

        // Guarda o mês já lançado de cada conta: se a pessoa apagar o lançamento, ele não volta sozinho
        if (Object.keys(marcar).length > 0) {
          await userDoc.ref.set({ recorrencias_lancadas: marcar }, { merge: true });
        }
      } catch (e) {
        console.error(`Erro nos lançamentos recorrentes de ${userDoc.id}:`, e);
      }
    }
    ultimoDiaRecorrencias = hojeIso;
    if (criados > 0) console.log(`🔁 Lançamentos recorrentes criados hoje: ${criados}`);
  } catch (e) {
    console.error('Erro na rotina de lançamentos recorrentes:', e);
  }
}

setInterval(() => processarRecorrencias(), 30 * 60 * 1000);

// ============================================================================
// 3d. PERGUNTAS PELO WHATSAPP: gastos por categoria, saldos dos bancos, faturas e limites
// (mesmas contas do painel do site)
// ============================================================================
const brlTexto = (v) => `R$ ${Number(v || 0).toFixed(2)}`;
const nomeDoMes = (anoMes) => {
  const nomes = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  const [a, m] = anoMes.split('-').map(Number);
  return `${nomes[m - 1]}/${a}`;
};
const mesAnterior = (anoMes) => {
  const [a, m] = anoMes.split('-').map(Number);
  return new Date(Date.UTC(a, m - 2, 1)).toISOString().slice(0, 7);
};

// Despesa que conta como gasto no mês (igual aos "Limites por Categoria" do site)
const ehGastoDoMes = (t) =>
  t.tipo === 'DESPESA' && t.pago !== false &&
  t.metodo !== 'TRANSFERENCIA' && t.metodo !== 'PAGAMENTO_FATURA' &&
  !(t.metodo === 'CREDITO' && Number(t.valor) < 0);

// Palavras que sobram da pergunta e não identificam o que se quer ("quanto gastei COM O mercado ESSE MÊS")
const PALAVRAS_DA_PERGUNTA = new Set([
  'quanto', 'quantos', 'gastei', 'gasto', 'gastos', 'gastamos', 'paguei', 'com', 'em', 'no', 'na', 'nos', 'nas', 'de', 'do', 'da', 'dos', 'das',
  'o', 'a', 'os', 'as', 'esse', 'este', 'essa', 'esta', 'neste', 'nesse', 'nessa', 'nesta', 'mes', 'passado', 'ultimo', 'total',
  'meu', 'meus', 'minha', 'minhas', 'ja', 'ate', 'agora', 'hoje', 'foi', 'qual', 'e'
]);

// "quanto gastei com mercado?" -> termo "mercado"; "quanto gastei esse mês?" -> termo vazio (visão geral)
const extrairTermoDeGasto = (txtLimpo) =>
  semAcento(txtLimpo).replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(p => p && !PALAVRAS_DA_PERGUNTA.has(p)).join(' ');

function responderGastos({ txtLimpo, transacoes, anoMes }) {
  const termo = extrairTermoDeGasto(txtLimpo);
  const gastos = transacoes.filter(t => t.anoMes === anoMes && ehGastoDoMes(t));
  const total = gastos.reduce((a, t) => a + Number(t.valor || 0), 0);

  if (!termo) {
    // Visão geral: total do mês e as 5 categorias com mais gasto
    if (gastos.length === 0) return `📊 Nenhum gasto lançado em ${nomeDoMes(anoMes)}.`;
    const porCat = {};
    gastos.forEach(t => { porCat[t.categoria || 'Outros'] = (porCat[t.categoria || 'Outros'] || 0) + Number(t.valor || 0); });
    const top = Object.entries(porCat).sort((a, b) => b[1] - a[1]).slice(0, 5);
    return `📊 *Gastos de ${nomeDoMes(anoMes)}*: *${brlTexto(total)}*\n\n` +
      top.map(([c, v]) => `• ${c} — ${brlTexto(v)} (${Math.round((v / total) * 100)}%)`).join('\n') +
      `\n\n_Pergunte por uma categoria: "quanto gastei com mercado?"_`;
  }

  // Procura o termo na categoria, na subcategoria ou na descrição
  const bate = (t) => [t.categoria, t.subcategoria, t.descricao].some(campo => semAcento(campo || '').includes(termo));
  const achados = gastos.filter(bate);
  if (achados.length === 0) {
    return `📊 Não encontrei gastos com "${termo}" em ${nomeDoMes(anoMes)}.\n_Tente o nome de uma categoria (ex: mercado, transporte, lazer) ou parte da descrição._`;
  }
  const soma = achados.reduce((a, t) => a + Number(t.valor || 0), 0);
  const ultimos = [...achados]
    .sort((a, b) => String(b.data_compra || b.data_vencimento || '').localeCompare(String(a.data_compra || a.data_vencimento || '')))
    .slice(0, 5)
    .map(t => `• ${t.descricao} — ${brlTexto(t.valor)}${t.data_compra || t.data_vencimento ? ` (${formatarDataBR(t.data_compra || t.data_vencimento)})` : ''}`);
  return `📊 *Gastos com "${termo}" em ${nomeDoMes(anoMes)}*: *${brlTexto(soma)}*\n` +
    `${achados.length} lançamento(s) • ${Math.round((soma / (total || 1)) * 100)}% dos gastos do mês\n\n` +
    ultimos.join('\n') + (achados.length > 5 ? `\n_...e mais ${achados.length - 5}_` : '');
}

// Saldo de cada banco: saldo inicial + entradas - saídas (fora o crédito), igual ao site.
// Lançamento sem banco cai no primeiro banco da lista.
function calcularSaldosBancos(bancos, transacoes) {
  return bancos.map((b, idx) => {
    const doBanco = (t) => semAcento(t.banco_nome || '') === semAcento(b.nome) || (!t.banco_nome && idx === 0);
    const entradas = transacoes.filter(t => t.tipo === 'RECEITA' && t.pago !== false && doBanco(t)).reduce((a, t) => a + Number(t.valor || 0), 0);
    const saidas = transacoes.filter(t => t.tipo === 'DESPESA' && t.pago !== false && t.metodo !== 'CREDITO' && doBanco(t)).reduce((a, t) => a + Number(t.valor || 0), 0);
    return { nome: b.nome, saldo: Number(b.saldoInicial || 0) + entradas - saidas };
  });
}

function responderSaldos({ txtLimpo, bancos, transacoes }) {
  if (bancos.length === 0) return '🏦 Você ainda não cadastrou contas bancárias. Cadastre no site em "Cadastro Bancos/Cartões".';
  const saldos = calcularSaldosBancos(bancos, transacoes);
  const alvo = acharPorNome(txtLimpo, bancos, true).item;
  const linha = (s) => `${s.saldo < 0 ? '🚨' : '•'} ${s.nome}: *${brlTexto(s.saldo)}*${s.saldo < 0 ? ' (negativo)' : ''}`;
  if (alvo) {
    return `🏦 *Saldo ${alvo.nome}*\n${linha(saldos.find(s => s.nome === alvo.nome))}`;
  }
  const total = saldos.reduce((a, s) => a + s.saldo, 0);
  return `🏦 *Saldos das contas*\n${saldos.map(linha).join('\n')}\n\n💰 Total: *${brlTexto(total)}*`;
}

// Fatura do mês (em aberto) e limite disponível de cada cartão, igual à aba "Cartões de Crédito" do site
function responderFaturas({ txtLimpo, cartoes, transacoes, anoMesAtual }) {
  if (cartoes.length === 0) return '💳 Você ainda não cadastrou cartões. Cadastre no site em "Cadastro Bancos/Cartões".';
  const doCartao = (t, c) => t.tipo === 'DESPESA' && t.metodo === 'CREDITO' && semAcento(t.cartao_nome || '') === semAcento(c.nome);
  const resumo = cartoes.map(c => {
    const fatura = transacoes.filter(t => t.anoMes === anoMesAtual && doCartao(t, c) && !t.fatura_paga).reduce((a, t) => a + Number(t.valor || 0), 0);
    const comprometido = transacoes.filter(t => (t.anoMes || '') >= anoMesAtual && doCartao(t, c) && !t.fatura_paga).reduce((a, t) => a + Number(t.valor || 0), 0);
    const limite = Number(c.limite || 0);
    return { c, fatura: Math.max(fatura, 0), comprometido, limite, disponivel: limite - comprometido };
  });
  const bloco = ({ c, fatura, comprometido, limite, disponivel }) => {
    const venc = formatarDataBR(dataNoMesIso(anoMesAtual, c.diaVencimento || 10));
    const linhas = [`💳 *${c.nome}*`, `Fatura de ${nomeDoMes(anoMesAtual)}: *${brlTexto(fatura)}*${fatura > 0 ? ` (vence ${venc})` : ' ✅'}`];
    if (limite > 0) {
      const pct = Math.round((comprometido / limite) * 100);
      linhas.push(`${pct >= 100 ? '🚨' : pct >= 80 ? '⚠️' : '•'} Limite disponível: *${brlTexto(disponivel)}* de ${brlTexto(limite)} (${pct}% usado)`);
    }
    return linhas.join('\n');
  };
  const alvo = acharCartaoNoTexto(txtLimpo, cartoes, true).cartao;
  if (alvo) return bloco(resumo.find(r => r.c.nome === alvo.nome));
  const totalFaturas = resumo.reduce((a, r) => a + r.fatura, 0);
  return `${resumo.map(bloco).join('\n\n')}\n\n💰 Total das faturas de ${nomeDoMes(anoMesAtual)}: *${brlTexto(totalFaturas)}*`;
}

// ============================================================================
// 3e. METAS E COFRINHOS (campo "metas" no documento do usuário: [{ id, nome, valorAlvo, guardado, prazo }])
// ============================================================================
const MESES_POR_NOME = { janeiro: 1, fevereiro: 2, marco: 3, abril: 4, maio: 5, junho: 6, julho: 7, agosto: 8, setembro: 9, outubro: 10, novembro: 11, dezembro: 12 };
const ultimoDiaDoMesIso = (ano, mes) => dataNoMesIso(`${ano}-${String(mes).padStart(2, '0')}`, 31);

// Prazo escrito depois de "até": "31/07/2027", "07/2027", "07/27", "julho", "julho de 2027".
// Retorna { prazo: 'AAAA-MM-DD', trecho } ou null. Mês sem ano = a próxima vez que esse mês chegar.
function extrairPrazo(txtLimpo, hojeIso) {
  const [anoHoje, mesHoje] = hojeIso.split('-').map(Number);
  const ano4 = (a) => (String(a).length === 2 ? 2000 + Number(a) : Number(a));
  let m = txtLimpo.match(/\bate\s+(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/);
  if (m) return { prazo: `${ano4(m[3])}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`, trecho: m[0] };
  m = txtLimpo.match(/\bate\s+(\d{1,2})\/(\d{2,4})\b/);
  if (m) return { prazo: ultimoDiaDoMesIso(ano4(m[2]), Number(m[1])), trecho: m[0] };
  m = txtLimpo.match(/\bate\s+(janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)(?:\s+(?:de\s+)?(\d{4}))?\b/);
  if (m) {
    const mes = MESES_POR_NOME[m[1]];
    const ano = m[2] ? Number(m[2]) : (mes > mesHoje ? anoHoje : anoHoje + 1);
    return { prazo: ultimoDiaDoMesIso(ano, mes), trecho: m[0] };
  }
  return null;
}

// Meses inteiros entre hoje e o prazo (no mínimo 1), para dizer quanto guardar por mês
const mesesAtePrazo = (hojeIso, prazoIso) => {
  const [a1, m1] = hojeIso.split('-').map(Number);
  const [a2, m2] = prazoIso.split('-').map(Number);
  return Math.max(1, (a2 - a1) * 12 + (m2 - m1));
};

function descreverMeta(meta, hojeIso) {
  const alvo = Number(meta.valorAlvo || 0);
  const guardado = Number(meta.guardado || 0);
  const pct = alvo > 0 ? Math.round((guardado / alvo) * 100) : 0;
  const cheios = Math.max(0, Math.min(10, Math.round(pct / 10)));
  const barra = '▓'.repeat(cheios) + '░'.repeat(10 - cheios);
  const linhas = [`🐷 *${meta.nome}*: ${brlTexto(guardado)} de ${brlTexto(alvo)} (${pct}%)`, barra];
  const falta = alvo - guardado;
  if (falta <= 0) {
    linhas.push('🎉 Meta batida!');
  } else if (meta.prazo) {
    if (meta.prazo < hojeIso) {
      linhas.push(`Faltam ${brlTexto(falta)} • prazo (${formatarDataBR(meta.prazo)}) já passou`);
    } else {
      const meses = mesesAtePrazo(hojeIso, meta.prazo);
      linhas.push(`Faltam ${brlTexto(falta)} até ${formatarDataBR(meta.prazo)} • guarde *${brlTexto(falta / meses)}/mês*`);
    }
  } else {
    linhas.push(`Faltam ${brlTexto(falta)}`);
  }
  return linhas.join('\n');
}

const listarMetasTexto = (metas, hojeIso) => metas.length === 0
  ? '🎯 Você ainda não tem metas.\nCrie uma assim: *nova meta viagem 5000 até julho* (o prazo é opcional) ou pelo site.'
  : `🎯 *Suas metas*\n\n${metas.map(m => descreverMeta(m, hojeIso)).join('\n\n')}\n\n_Para guardar: "guardei 200 na ${semAcento(metas[0].nome)}"_`;

// "nova meta viagem 5000 até julho" -> { nome, valorAlvo, prazo } (ou { erro })
function interpretarNovaMeta(textoUsuario, hojeIso) {
  const resto = textoUsuario.replace(/^\s*(nova meta|criar meta|meta nova|novo cofrinho|criar cofrinho)\s*/i, '');
  const restoLimpo = semAcento(resto);
  const prazoInfo = extrairPrazo(restoLimpo, hojeIso);
  const semPrazo = prazoInfo ? restoLimpo.replace(prazoInfo.trecho, ' ') : restoLimpo;
  const normalizado = normalizarValoresBR(semPrazo);
  const valor = acharValorNoTexto(normalizado);
  if (!valor) return { erro: 'Não achei o valor da meta. Exemplo: *nova meta viagem 5000 até julho*' };
  const nomeBruto = (normalizado.slice(0, valor.index) + ' ' + normalizado.slice(valor.index + valor[0].length))
    .replace(/r\$|\breais\b|\bno valor\b/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/(\s+(de|para|pra|com|no|na|em))+$/, '').trim(); // "viagem de [5000]" -> "viagem"
  if (!nomeBruto) return { erro: 'Faltou o nome da meta. Exemplo: *nova meta viagem 5000*' };
  // Mantém a grafia original (com acento) quando dá para achar o nome no texto digitado
  const original = resto.split(/\s+/).filter(p => nomeBruto.split(' ').includes(semAcento(p).replace(/[^a-z0-9]/g, ''))).join(' ');
  const nome = (original || nomeBruto).replace(/^./, c => c.toUpperCase());
  return { nome, valorAlvo: parseFloat(valor[0]), prazo: prazoInfo?.prazo || null };
}

// Grava a mudança nas metas de forma atômica (o site pode estar mexendo ao mesmo tempo)
async function atualizarMetas(userId, alterar) {
  const ref = db.collection('users').doc(userId);
  return db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    const metas = Array.isArray(snap.data()?.metas) ? snap.data().metas : [];
    const resultado = alterar(metas);
    if (resultado?.metas) t.set(ref, { metas: resultado.metas }, { merge: true });
    return resultado;
  });
}

const TEXTO_AJUDA =
  '🤖 *O que você pode me mandar*\n\n' +
  '*Lançar*\n' +
  '• gastei 50 no mercado no débito\n' +
  '• uber 25 pix nubank\n' +
  '• tv 3000 em 10x no cartão\n' +
  '• recebi 6500 salário\n' +
  '• luz 180 vence dia 15\n' +
  '• transferi 500 do itaú para o nubank\n\n' +
  '*Perguntar*\n' +
  '• quanto gastei com mercado?\n' +
  '• quanto gastei esse mês? / mês passado\n' +
  '• saldo / saldo do nubank\n' +
  '• fatura / fatura do c6 / limite\n' +
  '• resumo da semana\n' +
  '• contas a vencer\n\n' +
  '*Metas*\n' +
  '• nova meta viagem 5000 até julho\n' +
  '• guardei 200 na viagem / retirei 100 da viagem\n' +
  '• metas\n\n' +
  '*Corrigir*\n' +
  '• paguei a luz no pix (dar baixa)\n' +
  '• desfazer (apaga o último lançamento)';
setTimeout(() => processarRecorrencias(), 60 * 1000); // e logo depois de o servidor subir

// ============================================================================
// 4. EXTRAÇÃO INTELIGENTE DE DADOS
// ============================================================================
function extrairDataVencimento(texto) {
  const hoje = new Date();
  const anoAtual = hoje.getFullYear();
  const mesAtual = hoje.getMonth() + 1;

  const matchData = texto.match(/\b(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?\b/);
  if (matchData) {
    const dia = String(matchData[1]).padStart(2, '0');
    const mes = String(matchData[2]).padStart(2, '0');
    let ano = matchData[3] ? String(matchData[3]) : String(anoAtual);
    if (ano.length === 2) ano = `20${ano}`;
    return {
      dataVencimento: `${ano}-${mes}-${dia}`,
      anoMes: `${ano}-${mes}`,
      trechoRemovido: matchData[0]
    };
  }

  const matchDia = texto.match(/(?:vence|vencimento|vencer|dia)\s*(?:dia)?\s*(\d{1,2})\b/i);
  if (matchDia) {
    const dia = String(matchDia[1]).padStart(2, '0');
    const mes = String(mesAtual).padStart(2, '0');
    return {
      dataVencimento: `${anoAtual}-${mes}-${dia}`,
      anoMes: `${anoAtual}-${mes}`,
      trechoRemovido: matchDia[0]
    };
  }
  return null;
}

// Regras aprendidas ficam em memória por 10 minutos: antes eram lidas INTEIRAS do banco a cada item lançado
const cacheRegras = new Map(); // userId -> { em, regras: Map(termo -> { categoria, subcategoria }) }
const CACHE_REGRAS_MS = 10 * 60 * 1000;
async function obterRegrasAprendidas(userId) {
  const c = cacheRegras.get(userId);
  if (c && Date.now() - c.em < CACHE_REGRAS_MS) return c.regras;
  const snap = await db.collection('users').doc(userId).collection('regras_aprendidas').get();
  const regras = new Map();
  snap.docs.forEach(d => { const r = d.data(); if (r.termo) regras.set(r.termo, { categoria: r.categoria, subcategoria: r.subcategoria }); });
  cacheRegras.set(userId, { em: Date.now(), regras });
  return regras;
}

async function consultarRegraAprendida(userId, descricaoItem) {
  try {
    const descLimpa = semAcento(descricaoItem).trim();
    const regras = await obterRegrasAprendidas(userId);
    for (const [termo, regra] of regras) {
      if (descLimpa.includes(semAcento(termo))) return { ...regra };
    }
  } catch (e) { /* sem regra */ }
  return null;
}

async function salvarRegraAprendida(userId, termo, categoria, subcategoria) {
  try {
    const termoLimpo = semAcento(termo).trim();
    if (!termoLimpo || termoLimpo.length < 2) return;
    // Só grava se a regra mudou (antes regravava a cada lançamento)
    const regras = await obterRegrasAprendidas(userId);
    const atual = regras.get(termoLimpo);
    if (atual && atual.categoria === categoria && atual.subcategoria === subcategoria) return;
    regras.set(termoLimpo, { categoria, subcategoria });
    await db.collection('users').doc(userId).collection('regras_aprendidas').doc(termoLimpo).set({
      termo: termoLimpo,
      categoria,
      subcategoria,
      atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
    });
  } catch (e) {}
}

// Testa palavras INTEIRAS (aceitando plural com "s"/"es"), e não pedaços de palavra:
// antes "das" achava "vendas", "ovo" achava "novo", "sal" achava "salao" e "99" achava qualquer valor.
const cacheRegexPalavras = new Map();
const temPalavra = (texto, termos) => {
  let re = cacheRegexPalavras.get(termos);
  if (!re) {
    re = new RegExp(`\\b(?:${termos})(?:s|es)?\\b`, 'i');
    cacheRegexPalavras.set(termos, re);
  }
  return re.test(semAcento(texto));
};

// Nome de categoria/subcategoria criada pela pessoa (pode ter espaço, "/" etc.), comparado como palavras inteiras
const temTermoExato = (texto, termo) => {
  const limpar = (s) => semAcento(s).replace(/[^a-z0-9]+/g, ' ').trim();
  const t = limpar(termo);
  return !!t && ` ${limpar(texto)} `.includes(` ${t} `);
};

function classificarCategoriaESubcategoria(pLimpo, isReceita, categorias, subcategoriasMap = {}) {
  if (isReceita) {
    if (temPalavra(pLimpo, 'salario|pagamento|pro labore|pro-labore|adiantamento')) {
      return { categoria: 'Receita', subcategoria: 'Salário', reconhecida: true };
    }
    return { categoria: 'Receita', subcategoria: 'Vendas / Extras', reconhecida: true };
  }

  // PRIORIDADE 1: Compras Online e E-commerce
  if (temPalavra(pLimpo, 'mercado livre|shopee|amazon|shein|aliexpress|magalu|magazine luiza|americanas')) {
    return { categoria: 'Outros', subcategoria: 'Compras Online', reconhecida: true };
  }

  // Manutenção do carro antes de Alimentação ("óleo do motor" não é compra de mercado)
  if (temPalavra(pLimpo, 'mecanico|oficina|oleo do motor|troca de oleo|pneu|ipva|licenciamento|seguro auto|seguro do carro|lavagem|lava jato')) {
    return { categoria: 'Transporte', subcategoria: 'Manutenção / Veículo', reconhecida: true };
  }

  // PRIORIDADE 2: Alimentação
  if (temPalavra(pLimpo, 'mercado|supermercado|atacadao|assai|tenda|compras|feira|acougue|hortifruti|laranja|maca|banana|uva|morango|fruta|verdura|legume|cebola|alho|tomate|batata|arroz|feijao|macarrao|carne|frango|peixe|ovo|leite|pao|paes|queijo|presunto|manteiga|oleo|azeite|acucar|sal|sabao|detergente|papel higienico')) {
    return { categoria: 'Alimentação', subcategoria: 'Mercado', reconhecida: true };
  }

  if (temPalavra(pLimpo, 'lanche|hamburguer|hamburgueria|burger|pizza|pizzaria|restaurante|ifood|padaria|almoco|jantar|cafe|sorvete|acai|pastel|pasteis|salgado|churrasco|barzinho|bebida|cerveja|refrigerante|suco|doceria|bolo|chocolate')) {
    return { categoria: 'Alimentação', subcategoria: 'Lazer', reconhecida: true };
  }

  // "99" só como app de corrida ("99 pop", "99pop", "corrida 99"), nunca um valor solto
  if (temPalavra(pLimpo, 'uber|99 ?pop|99 ?taxi|99 app|corrida 99|corrida|taxi|onibus|metro|passagem|estacionamento|pedagio')) {
    return { categoria: 'Transporte', subcategoria: 'Apps / Pedágio', reconhecida: true };
  }
  if (temPalavra(pLimpo, 'gasolina|etanol|alcool|diesel|combustivel|posto|abastecimento|abasteci')) {
    return { categoria: 'Transporte', subcategoria: 'Combustível', reconhecida: true };
  }

  if (temPalavra(pLimpo, 'cinema|passeio|parque|show|ingresso|viagem|hotel|pousada|shopping|jogo|game|brinquedo')) {
    return { categoria: 'Lazer', subcategoria: 'Passeios', reconhecida: true };
  }
  if (temPalavra(pLimpo, 'netflix|spotify|prime video|amazon prime|disney|hbo|youtube|streaming|assinatura')) {
    return { categoria: 'Lazer', subcategoria: 'Streaming', reconhecida: true };
  }

  if (temPalavra(pLimpo, 'luz|energia|agua|sabesp|gas|internet|wifi|telefone|celular|aluguel|condominio|iptu')) {
    return { categoria: 'Contas', subcategoria: 'Casa / Fixas', reconhecida: true };
  }
  if (temPalavra(pLimpo, 'farmacia|remedio|medico|consulta|exame|dentista')) {
    return { categoria: 'Contas', subcategoria: 'Saúde / Farmácia', reconhecida: true };
  }
  // Operadoras e o DAS do MEI só com o contexto certo ("vivo" e "claro" sozinhos são palavras comuns)
  if (temPalavra(pLimpo, 'conta da vivo|conta vivo|conta da claro|conta claro|conta da tim|conta tim|boleto|imposto|das mei|das do mei|guia das|mei|contador|escola|faculdade|curso')) {
    return { categoria: 'Contas', subcategoria: 'Boletos / Serviços', reconhecida: true };
  }

  for (const cat of categorias) {
    const subs = subcategoriasMap[cat] || [];
    for (const sub of subs) {
      if (temTermoExato(pLimpo, sub)) {
        return { categoria: cat, subcategoria: sub, reconhecida: true };
      }
    }
    if (temTermoExato(pLimpo, cat)) {
      return { categoria: cat, subcategoria: subs[0] || 'Geral', reconhecida: true };
    }
  }

  return { categoria: null, subcategoria: null, reconhecida: false };
}

// ============================================================================
// 5. GRAVAÇÃO NO FIRESTORE COM GRUPO DE PARCELAS E DATAS AVANÇADAS
// ============================================================================
// Lê só o que os avisos depois do lançamento precisam (antes lia o histórico INTEIRO a cada lançamento):
//   - o mês do lançamento: orçamento da categoria
//   - deste mês em diante: limite comprometido do cartão (só se houver compra no crédito)
//   - as transações do banco usado: saldo da conta (o 1º banco também recebe os lançamentos sem banco)
async function carregarTransacoesParaAvisos(userId, itens, bancos, anoMesPadrao) {
  const ref = db.collection('users').doc(userId).collection('transacoes');
  const consultas = [ref.where('anoMes', '==', anoMesPadrao).get()];
  if (itens.some(i => i.metodo === 'CREDITO')) consultas.push(ref.where('anoMes', '>=', anoMesPadrao).get());
  const bancosUsados = new Set(itens.filter(i => i.metodo !== 'CREDITO' && i.banco_nome).map(i => semAcento(i.banco_nome)));
  bancos.forEach((b, idx) => {
    if (!bancosUsados.has(semAcento(b.nome))) return;
    consultas.push(ref.where('banco_nome', '==', b.nome).get());
    if (idx === 0) consultas.push(ref.where('banco_nome', '==', null).get()); // lançamentos sem banco contam no 1º
  });
  const vistos = new Map();
  for (const snap of await Promise.all(consultas)) {
    snap.docs.forEach(d => vistos.set(d.id, d.data()));
  }
  return [...vistos.values()];
}

// ============================================================================
async function gravarItensNoBanco(userId, itens, cartoes, bancos, orcamentos, anoMesPadrao, textoOriginal) {
  const hojeStr = hojeBR();
  let respostas = [];

  const todasTransacoes = await carregarTransacoesParaAvisos(userId, itens, bancos, anoMesPadrao);

  for (const item of itens) {
    const parcelasTotal = item.parcelasTotal || 1;
    const valorParcela = Number(item.valorParcela);
    const isAgendado = item.pago === false;
    const catFinal = item.categoria || 'Outros';
    const subFinal = item.subcategoria || 'Geral';
    const grupoId = `compra_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    await salvarRegraAprendida(userId, item.descricao, catFinal, subFinal);

    const isCredito = item.metodo === 'CREDITO';
    const cartaoObj = isCredito ? cartoes.find(c => semAcento(c.nome) === semAcento(item.cartao_nome || '')) : null;
    const diaFech = cartaoObj ? (cartaoObj.diaFechamento || 5) : 5;
    const diaVencCartao = cartaoObj ? (cartaoObj.diaVencimento || 12) : 12;

    const dataReferencia = new Date((item.data_vencimento || hojeStr) + 'T12:00:00');
    let diaVenc = dataReferencia.getDate();
    let mesVenc = dataReferencia.getMonth();
    let anoVenc = dataReferencia.getFullYear();

    if (dataReferencia < new Date(hojeStr + 'T00:00:00') && !isCredito) {
      mesVenc += 1;
    }

    let primeiraFatura = null;
    for (let i = 0; i < parcelasTotal; i++) {
      let anoMesItem = item.anoMes || anoMesPadrao;
      let dataVencItem = item.data_vencimento || hojeStr;

      if (isCredito) {
        const fatura = calcularDataFaturaCartao(item.data_vencimento || hojeStr, diaFech, diaVencCartao, i + 1);
        anoMesItem = fatura.anoMes;
        dataVencItem = fatura.dataVencimento;
        if (i === 0) primeiraFatura = fatura;
      } else if (parcelasTotal > 1) {
        const dataParcela = dataNoMesSemEstourar(anoVenc, mesVenc + i, diaVenc);
        anoMesItem = `${dataParcela.getFullYear()}-${String(dataParcela.getMonth() + 1).padStart(2, '0')}`;
        dataVencItem = `${anoMesItem}-${String(dataParcela.getDate()).padStart(2, '0')}`;
      }

      let statusPago = item.pago !== undefined ? item.pago : true;
      if (parcelasTotal > 1 && !isCredito) {
        statusPago = false; 
      }

      const novoDoc = {
        descricao: parcelasTotal > 1 ? `${item.descricao} (${i + 1}/${parcelasTotal})` : item.descricao,
        valor: valorParcela,
        tipo: item.tipo,
        metodo: item.metodo || 'A DEFINIR',
        cartao_nome: item.cartao_nome || null,
        banco_nome: item.banco_nome || null,
        categoria: catFinal,
        subcategoria: subFinal,
        parcela_atual: i + 1,
        parcelas_total: parcelasTotal,
        grupo_id: parcelasTotal > 1 ? grupoId : null,
        fatura_paga: false,
        pago: statusPago,
        data_vencimento: dataVencItem,
        anoMes: anoMesItem,
        // Data da compra no crédito: o site usa este campo para recalcular a fatura
        ...(isCredito ? { data_compra: item.data_vencimento || hojeStr } : {}),
        origem: 'WHATSAPP_IA',
        mensagem_original: textoOriginal,
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      };

      await db.collection('users').doc(userId).collection('transacoes').add(novoDoc);
      todasTransacoes.push(novoDoc);
    }

    if (isAgendado || (parcelasTotal > 1 && !isCredito)) {
      respostas.push(
        `📅 *Conta Lançada (${item.tipo === 'RECEITA' ? 'A Receber' : 'A Vencer'})*\n` +
        `• *${item.descricao}* [${catFinal} > ${subFinal}]\n` +
        `• Valor: *R$ ${valorParcela.toFixed(2)}*\n` +
        `• Primeiro Vencimento: *${diaVenc}/${String(mesVenc + 1).padStart(2, '0')}/${anoVenc}*`
      );
      continue;
    }

    let alertasExtras = '';

    const limiteCat = Number(orcamentos[catFinal] || 0);
    if (limiteCat > 0 && item.tipo === 'DESPESA') {
      const gastoCatMes = todasTransacoes
        .filter(t => t.anoMes === anoMesPadrao && t.tipo === 'DESPESA' && semAcento(t.categoria) === semAcento(catFinal) && t.metodo !== 'PAGAMENTO_FATURA' && t.metodo !== 'TRANSFERENCIA' && !(t.metodo === 'CREDITO' && Number(t.valor) < 0))
        .reduce((a, b) => a + Number(b.valor || 0), 0);
      const pctCat = Math.round((gastoCatMes / limiteCat) * 100);
      if (pctCat >= 100) alertasExtras += `\n🚨 *Limite da Categoria ${catFinal} Estourado!* (${pctCat}%)`;
      else if (pctCat >= 80) alertasExtras += `\n⚠️ *Atenção:* Categoria ${catFinal} em ${pctCat}%.`;
    }

    if (isCredito && cartaoObj) {
      if (Number(cartaoObj.limite) > 0) {
        const gastoAcumuladoCartao = todasTransacoes
          .filter(t => t.tipo === 'DESPESA' && semAcento(t.cartao_nome) === semAcento(cartaoObj.nome) && !t.fatura_paga && t.anoMes >= anoMesPadrao)
          .reduce((a, b) => a + Number(b.valor || 0), 0);

        const limiteTotal = Number(cartaoObj.limite);
        const disponivel = limiteTotal - gastoAcumuladoCartao;
        const pctCartao = Math.round((gastoAcumuladoCartao / limiteTotal) * 100);

        if (pctCartao >= 100) alertasExtras += `\n🚨 *ALERTA:* O limite do *${cartaoObj.nome}* estourou!`;
        else if (pctCartao >= 80) alertasExtras += `\n⚠️ *Alerta de Limite (${cartaoObj.nome}):* ${pctCartao}% comprometido!`;
        else alertasExtras += `\n💳 _Disponível no ${cartaoObj.nome}: R$ ${disponivel.toFixed(2)}_`;
      }
    }

    if (!isCredito && item.banco_nome) {
      const idxBanco = bancos.findIndex(b => semAcento(b.nome) === semAcento(item.banco_nome));
      if (idxBanco !== -1) {
        const bObj = bancos[idxBanco];
        const entB = todasTransacoes
          .filter(t => t.tipo === 'RECEITA' && t.pago !== false && (semAcento(t.banco_nome) === semAcento(bObj.nome) || (!t.banco_nome && idxBanco === 0)))
          .reduce((a, x) => a + Number(x.valor || 0), 0);
        const saiB = todasTransacoes
          .filter(t => t.tipo === 'DESPESA' && t.pago !== false && t.metodo !== 'CREDITO' && (semAcento(t.banco_nome) === semAcento(bObj.nome) || (!t.banco_nome && idxBanco === 0)))
          .reduce((a, x) => a + Number(x.valor || 0), 0);
        const saldoAtualBanco = Number(bObj.saldoInicial || 0) + entB - saiB;

        if (saldoAtualBanco < 0) {
          alertasExtras += `\n🚨 *ALERTA DE CHEQUE ESPECIAL:* Conta *${bObj.nome}* negativa (R$ ${saldoAtualBanco.toFixed(2)})!`;
        } else {
          alertasExtras += `\n🏦 _Saldo no ${bObj.nome}: R$ ${saldoAtualBanco.toFixed(2)}_`;
        }
      }
    }

    const origemPagamento = isCredito ? `Cartão ${item.cartao_nome}` : item.banco_nome ? `${item.metodo} (${item.banco_nome})` : item.metodo;

    const infoFatura = isCredito && primeiraFatura
      ? `\n🧾 _${parcelasTotal > 1 ? `1ª parcela na fatura` : 'Fatura'} ${primeiraFatura.anoMes.split('-')[1]}/${primeiraFatura.anoMes.split('-')[0]} · vence em ${formatarDataBR(primeiraFatura.dataVencimento)}_`
      : '';

    respostas.push(
      `🧠 *[Aprendido]* ✅ *${item.descricao}* [${catFinal} > ${subFinal}]\n` +
      `💰 R$ ${valorParcela.toFixed(2)} - ${origemPagamento}${infoFatura}${alertasExtras}`
    );
  }

  return respostas;
}

// ============================================================================
// 6. FILA DE PENDÊNCIAS COM PERGUNTA DE DATA
// ============================================================================
async function processarFilaDePendencias(userId, itens, cartoes, bancos, orcamentos, anoMesAtual, textoOriginal, sock, remoteJid) {
  const userRef = db.collection('users').doc(userId);
  const prontos = [];
  const pendentes = [];

  for (const item of itens) {
    const regraSalva = await consultarRegraAprendida(userId, item.descricao);
    if (regraSalva) {
      item.categoria = regraSalva.categoria;
      item.subcategoria = regraSalva.subcategoria;
      item.precisaPerguntarCategoria = false;
    }

    const precisaMetodo = !item.metodo && item.pago !== false;
    const precisaBanco = (item.metodo === 'PIX' || item.metodo === 'DEBITO') && !item.banco_nome && item.pago !== false;
    const precisaCategoria = !item.categoria || item.precisaPerguntarCategoria;
    const precisaData = item.precisaPerguntarData;

    if (!precisaMetodo && !precisaBanco && !precisaCategoria && !precisaData) {
      prontos.push(item);
    } else {
      pendentes.push(item);
    }
  }

  let msgs = [];
  if (prontos.length > 0) {
    const resps = await gravarItensNoBanco(userId, prontos, cartoes, bancos, orcamentos, anoMesAtual, textoOriginal);
    msgs.push(...resps);
  }

  if (pendentes.length > 0) {
    const primeiro = pendentes[0];
    let etapa = 'METODO';
    let textoPergunta = '';

    const resumoPendentes = pendentes
      .map(i => `• *${i.descricao}* [${i.categoria || '?'} > ${i.subcategoria || '?'}] — R$ ${i.valorTotal.toFixed(2)}`)
      .join('\n');

    if (primeiro.precisaPerguntarData) {
      etapa = 'DATA';
      textoPergunta = `📅 *Qual a data do primeiro vencimento?*\n${resumoPendentes}\n\nResponda com o dia (ex: *dia 20*) ou a data (ex: *20/11*).`;
    } else if (!primeiro.metodo && primeiro.pago !== false) {
      etapa = 'METODO';
      const opcoesCartoes = cartoes.map(c => c.nome).join(', ');
      textoPergunta =
        `❓ *Qual foi a forma de pagamento?*\n${resumoPendentes}\n\n` +
        `Responda com: *Pix*, *Débito*, *Dinheiro* ou o nome do cartão (*${opcoesCartoes}*).`;
    } else if ((primeiro.metodo === 'PIX' || primeiro.metodo === 'DEBITO') && !primeiro.banco_nome && primeiro.pago !== false) {
      etapa = 'BANCO';
      const opcoesBancos = bancos.map(b => b.nome).join(' ou ');
      textoPergunta =
        `🏦 *De qual conta bancária vai sair esse ${primeiro.metodo}?*\n${resumoPendentes}\n\n` +
        `Responda com o nome do banco: *${opcoesBancos}*`;
    } else {
      etapa = 'CATEGORIA';
      textoPergunta =
        `📂 *Em qual Categoria e Subcategoria deseja lançar?*\n${resumoPendentes}\n\n` +
        `Exemplos: *Mercado*, *Lazer*, *Transporte* ou *Contas*. O robô vai gravar para as próximas vezes!`;
    }

    await userRef.set({
      pendente_pagamento: {
        etapa,
        itens: pendentes,
        textoOriginal,
        criadoEm: Date.now()
      }
    }, { merge: true });

    msgs.push(textoPergunta);
  } else {
    await userRef.set({ pendente_pagamento: null }, { merge: true });
  }

  if (msgs.length > 0) {
    await enviarMensagemSegura(sock, remoteJid, { text: msgs.join('\n\n') });
  }
}

// ============================================================================
// 7. MOTOR DE INTELIGÊNCIA FINANCEIRA COMPLETO
// ============================================================================
async function processarMensagemInteligente(userId, textoUsuario, sock, remoteJid) {
  try {
    const userRef = db.collection('users').doc(userId);
    const userDoc = await userRef.get();
    const userData = userDoc.data() || {};
    const cartoes = userData.cartoes || [];
    const bancos = userData.bancos || [{ id: 'b1', nome: 'Itaú', tipo: 'Conta Corrente' }, { id: 'b2', nome: 'Nubank Conta', tipo: 'Digital' }];
    const categorias = userData.categorias || ['Alimentação', 'Mercado', 'Transporte', 'Lazer', 'Contas', 'Receita', 'Outros'];
    const subcategorias = userData.subcategorias || {};
    const orcamentos = userData.orcamentos || {};
    const pendente = userData.pendente_pagamento || null;
    const bancosDoUsuario = Array.isArray(userData.bancos) ? userData.bancos : [];

    const txtLimpo = semAcento(textoUsuario).trim().toLowerCase();
    const hoje = new Date();
    const hojeStr = hojeBR();
    const anoMesAtual = hojeStr.slice(0, 7);

    if (/^(teste|ping|status)$/i.test(txtLimpo)) {
      await enviarMensagemSegura(sock, remoteJid, {
        text: `🟢 *FinZap 100% Online com Aprendizado Adaptativo!*\nCompetência: ${anoMesAtual}`
      });
      return;
    }

    const pareceNovoLancamento = /[a-zA-ZÀ-ÿ]+\s+\d+[,\.]?\d*/.test(textoUsuario) && !/\b(x|vezes|parcelas)\b/i.test(txtLimpo);

    if (pendente && !pareceNovoLancamento) {
      if (/^(cancelar|esquecer|nao)$/i.test(txtLimpo)) {
        await userRef.set({ pendente_pagamento: null }, { merge: true });
        await enviarMensagemSegura(sock, remoteJid, { text: '🗑️ Cancelado.' });
        return;
      }

      if (pendente.etapa === 'BAIXA_CONTA_BANCO' || pendente.etapa === 'PAGAR_FATURA_BANCO') {
        // Reconhece o banco pelo nome (ou parte dele, "c6"); com um banco só, é ele.
        // Antes, qualquer resposta não reconhecida caía no primeiro banco da lista sem avisar.
        const bancoEscolhido =
          acharPorNome(txtLimpo, bancos, false).item ||
          acharPorNome(txtLimpo, bancos, true).item ||
          (bancos.length === 1 ? bancos[0] : null);

        if (!bancoEscolhido) {
          await enviarMensagemSegura(sock, remoteJid, {
            text: `🤔 Não reconheci o banco. Responda com: *${bancos.map(b => b.nome).join(', ')}* (ou *cancelar*).`
          });
          return;
        }

        if (bancoEscolhido) {
          if (pendente.etapa === 'PAGAR_FATURA_BANCO') {
            const { cartaoNome, valorFatura } = pendente;
            const snapFatura = await db.collection('users').doc(userId).collection('transacoes').where('anoMes', '==', anoMesAtual).get();

            const batch = db.batch();
            snapFatura.docs.forEach(d => {
              const dt = d.data();
              if (dt.tipo === 'DESPESA' && semAcento(dt.cartao_nome) === semAcento(cartaoNome) && !dt.fatura_paga) {
                batch.update(d.ref, { fatura_paga: true });
              }
            });
            await batch.commit();

            await db.collection('users').doc(userId).collection('transacoes').add({
              descricao: `Pagamento Fatura Cartão ${cartaoNome}`,
              valor: Number(valorFatura),
              tipo: 'DESPESA',
              metodo: 'PAGAMENTO_FATURA',
              cartao_nome: null,
              banco_nome: bancoEscolhido.nome,
              categoria: 'Contas',
              subcategoria: 'Fatura Cartão',
              pago: true,
              data_vencimento: hojeStr,
              anoMes: anoMesAtual,
              origem: 'WHATSAPP_IA',
              criadoEm: admin.firestore.FieldValue.serverTimestamp()
            });

            await userRef.set({ pendente_pagamento: null }, { merge: true });
            await enviarMensagemSegura(sock, remoteJid, { text: `✅ *Fatura ${cartaoNome} paga com sucesso via ${bancoEscolhido.nome}!*` });
            return;
          }

          if (pendente.etapa === 'BAIXA_CONTA_BANCO') {
            const { docId, descricao, valor, metodo } = pendente;
            await db.collection('users').doc(userId).collection('transacoes').doc(docId).update({
              pago: true,
              metodo: metodo || 'PIX',
              banco_nome: bancoEscolhido.nome,
              data_pagamento: hojeStr
            });
            await userRef.set({ pendente_pagamento: null }, { merge: true });
            await enviarMensagemSegura(sock, remoteJid, { text: `✅ *Baixa efetivada em ${descricao} (${bancoEscolhido.nome})!*` });
            return;
          }
        }
      }

      if (Array.isArray(pendente.itens) && pendente.itens.length > 0) {
        let itensAtualizados = [...pendente.itens];

        if (pendente.etapa === 'DATA') {
          const infoVenc = extrairDataVencimento(textoUsuario) || extrairDataVencimento(`dia ${textoUsuario.replace(/\D/g, '')}`);
          if (infoVenc && infoVenc.dataVencimento) {
            itensAtualizados = itensAtualizados.map(it => ({
              ...it,
              data_vencimento: infoVenc.dataVencimento,
              anoMes: infoVenc.anoMes,
              precisaPerguntarData: false
            }));
            await processarFilaDePendencias(userId, itensAtualizados, cartoes, bancos, orcamentos, anoMesAtual, pendente.textoOriginal, sock, remoteJid);
            return;
          }
        } else if (pendente.etapa === 'METODO') {
          let metodoResp = null;
          let cartaoResp = null;
          let bancoResp = null;

          // Aceita o nome completo ou parte dele ("cartão infiniti", "c6"), sem confundir com "pix c6"
          const citouOutroMetodo = /\b(pix|debito|dinheiro)\b/.test(txtLimpo);
          const achadoCartaoResp = acharCartaoNoTexto(txtLimpo, cartoes, !citouOutroMetodo || /cartao|credito/.test(txtLimpo));
          if (achadoCartaoResp.cartao) { metodoResp = 'CREDITO'; cartaoResp = achadoCartaoResp.cartao.nome; }
          if (metodoResp !== 'CREDITO') {
            let achadoBancoResp = acharPorNome(txtLimpo, bancos, false);
            if (!achadoBancoResp.item) achadoBancoResp = acharPorNome(txtLimpo, bancos, true);
            if (achadoBancoResp.item) {
              bancoResp = achadoBancoResp.item.nome;
              if (!metodoResp) metodoResp = /\bdebito\b/.test(txtLimpo) ? 'DEBITO' : 'PIX';
            }
          }
          if (!metodoResp) {
            if (/credito|cartao/i.test(txtLimpo)) {
              if (cartoes.length <= 1) { metodoResp = 'CREDITO'; cartaoResp = cartoes[0]?.nome || 'CREDITO'; }
            }
            else if (/debito/i.test(txtLimpo)) metodoResp = 'DEBITO';
            else if (/pix/i.test(txtLimpo)) metodoResp = 'PIX';
            else if (/dinheiro/i.test(txtLimpo)) metodoResp = 'DINHEIRO';
          }

          if (metodoResp) {
            // A pessoa pode responder junto a categoria: "Cartão infiniti. Categoria Sistema"
            const matchCatMsg = textoUsuario.match(/categoria\s*[:\-]?\s*([^.\n]+)/i);
            let catMsg = null;
            if (matchCatMsg) {
              const catTxt = matchCatMsg[1].trim();
              const existente = (categorias || []).find(c => semAcento(String(c)) === semAcento(catTxt));
              catMsg = existente ? String(existente) : catTxt.charAt(0).toUpperCase() + catTxt.slice(1);
            }

            itensAtualizados = itensAtualizados.map(it => ({
              ...it,
              metodo: metodoResp,
              cartao_nome: cartaoResp,
              banco_nome: metodoResp === 'CREDITO' ? null : (bancoResp || it.banco_nome || null),
              ...(catMsg ? { categoria: catMsg, subcategoria: 'Geral', precisaPerguntarCategoria: false } : {}),
              pago: true
            }));
            await processarFilaDePendencias(userId, itensAtualizados, cartoes, bancos, orcamentos, anoMesAtual, `${pendente.textoOriginal} (${textoUsuario})`, sock, remoteJid);
            return;
          }

          // Resposta que não deu para entender: pergunta de novo (antes, se tivesse um número, como o 6 de "C6",
          // saía da pergunta e virava um lançamento novo)
          await enviarMensagemSegura(sock, remoteJid, {
            text: `🤔 Não entendi a forma de pagamento. Responda com *Pix*, *Débito*, *Dinheiro* ou o nome do cartão (*${cartoes.map(c => c.nome).join(', ')}*). Para desistir, envie *cancelar*.`
          });
          return;
        } else if (pendente.etapa === 'BANCO') {
          // Reconhece o banco por parte do nome ("c6"); com um banco só, é ele; com vários e sem acertar, pergunta de novo
          const bEnc = acharPorNome(txtLimpo, bancos, true).item || (bancos.length === 1 ? bancos[0] : null);
          
          if (bEnc) {
            itensAtualizados = itensAtualizados.map(it => ({ ...it, banco_nome: bEnc.nome }));
            await processarFilaDePendencias(userId, itensAtualizados, cartoes, bancos, orcamentos, anoMesAtual, `${pendente.textoOriginal} (${textoUsuario})`, sock, remoteJid);
            return;
          }

          // Não reconheceu (ou citou mais de uma conta): pergunta de novo
          const citouVarias = acharPorNome(txtLimpo, bancos, true).ambiguo;
          await enviarMensagemSegura(sock, remoteJid, {
            text: citouVarias
              ? `🤔 Responda com o nome de *uma* conta só: *${bancos.map(b => b.nome).join(', ')}*.`
              : `🤔 Não reconheci o banco. Responda com: *${bancos.map(b => b.nome).join(', ')}*. Para desistir, envie *cancelar*.`
          });
          return;
        } else if (pendente.etapa === 'CATEGORIA') {
          const itemAlvo = itensAtualizados[0];
          const classif = classificarCategoriaESubcategoria(txtLimpo, false, categorias, subcategorias);
          const catFinal = classif.categoria || textoUsuario.trim();
          const subFinal = classif.subcategoria || 'Geral';

          if (itemAlvo) {
            await salvarRegraAprendida(userId, itemAlvo.descricao, catFinal, subFinal);
          }

          itensAtualizados = itensAtualizados.map(it => ({
            ...it,
            categoria: catFinal,
            subcategoria: subFinal,
            precisaPerguntarCategoria: false
          }));

          await processarFilaDePendencias(userId, itensAtualizados, cartoes, bancos, orcamentos, anoMesAtual, `${pendente.textoOriginal} (${textoUsuario})`, sock, remoteJid);
          return;
        }
      }
    }

    // ===== Metas e cofrinhos =====
    const metasUsuario = Array.isArray(userData.metas) ? userData.metas : [];

    if (/^(metas?|minhas metas|cofrinhos?|meus cofrinhos)\??$/i.test(txtLimpo)) {
      await enviarMensagemSegura(sock, remoteJid, { text: listarMetasTexto(metasUsuario, hojeStr) });
      return;
    }

    if (/^(nova meta|criar meta|meta nova|novo cofrinho|criar cofrinho)\b/i.test(txtLimpo)) {
      const nova = interpretarNovaMeta(textoUsuario, hojeStr);
      if (nova.erro) {
        await enviarMensagemSegura(sock, remoteJid, { text: `🎯 ${nova.erro}` });
        return;
      }
      const meta = { id: `meta_${Date.now()}`, nome: nova.nome, valorAlvo: nova.valorAlvo, guardado: 0, prazo: nova.prazo, criadoEm: hojeStr };
      await atualizarMetas(userId, (metas) => ({ metas: [...metas, meta] }));
      await enviarMensagemSegura(sock, remoteJid, {
        text: `🎯 *Meta criada!*\n\n${descreverMeta(meta, hojeStr)}\n\n_Para guardar: "guardei 200 na ${semAcento(meta.nome)}"_`
      });
      return;
    }

    const ehGuardar = /^(guardei|guardar|poupei|juntei|depositei|reservei)\b/i.test(txtLimpo);
    const ehRetirar = /^(retirei|retirar|resgatei|resgatar|saquei|tirei)\b/i.test(txtLimpo);
    if (ehGuardar || ehRetirar) {
      const metaCitada = acharPorNome(txtLimpo, metasUsuario, true).item;
      // Guardar com uma meta só: é ela. Retirar exige citar a meta (ou "meta/cofrinho"), para não confundir com outros textos
      const meta = metaCitada || (metasUsuario.length === 1 && (ehGuardar || /\b(meta|cofrinho)\b/i.test(txtLimpo)) ? metasUsuario[0] : null);
      const valor = acharValorNoTexto(normalizarValoresBR(textoUsuario));

      if (meta && valor) {
        const delta = (ehRetirar ? -1 : 1) * parseFloat(valor[0]);
        const resultado = await atualizarMetas(userId, (metas) => {
          const idx = metas.findIndex(m => m.id === meta.id);
          if (idx === -1) return { erro: 'Essa meta não existe mais.' };
          const atual = Number(metas[idx].guardado || 0);
          if (atual + delta < 0) return { erro: `A meta ${metas[idx].nome} só tem ${brlTexto(atual)} guardados.` };
          const novas = metas.map((m, i) => (i === idx ? { ...m, guardado: Math.round((atual + delta) * 100) / 100 } : m));
          return { metas: novas, meta: novas[idx] };
        });
        await enviarMensagemSegura(sock, remoteJid, {
          text: resultado.erro
            ? `🎯 ${resultado.erro}`
            : `🎯 *${ehRetirar ? 'Retirada registrada' : 'Guardado!'}* ${ehRetirar ? '−' : '+'}${brlTexto(Math.abs(delta))}\n\n${descreverMeta(resultado.meta, hojeStr)}`
        });
        return;
      }
      if (ehGuardar && metasUsuario.length === 0) {
        await enviarMensagemSegura(sock, remoteJid, { text: listarMetasTexto([], hojeStr) });
        return;
      }
      if (ehGuardar && !meta) {
        await enviarMensagemSegura(sock, remoteJid, {
          text: `🎯 Em qual meta? Responda assim: *guardei ${valor ? valor[0] : '200'} na ${semAcento(metasUsuario[0].nome)}*\nSuas metas: ${metasUsuario.map(m => m.nome).join(', ')}`
        });
        return;
      }
      if (ehGuardar && !valor) {
        await enviarMensagemSegura(sock, remoteJid, { text: `🎯 Quanto você guardou? Exemplo: *guardei 200 na ${semAcento(meta.nome)}*` });
        return;
      }
      // "tirei ..." sem meta citada segue o fluxo normal (pode ser um lançamento)
    }

    // Transferência entre contas
    const palavraDeTransferencia = /\b(transferir|transferencia|transferi|transf)\b/i.test(txtLimpo);
    if (palavraDeTransferencia || /\b(passei|movi|mandei)\b.*\b(para|pro|pra)\b/i.test(txtLimpo)) {
      const { valor: valorTransf, origem: bancoOrigem, destino: bancoDestino } = interpretarTransferencia(textoUsuario, bancosDoUsuario);
      if (valorTransf > 0) {
        // Sem a palavra "transferência" (ex.: "passei no mercado...") e sem nenhuma conta: segue como lançamento comum
        const reconheceuAlgo = bancoOrigem || bancoDestino || palavraDeTransferencia;
        if (!reconheceuAlgo) {
          // não é transferência
        } else if (!bancoOrigem || !bancoDestino || bancoOrigem === bancoDestino) {
          // Faltou reconhecer uma das contas: explica o formato em vez de virar um lançamento comum
          const lista = bancosDoUsuario.map(b => b.nome).join(', ') || 'nenhuma conta cadastrada';
          await enviarMensagemSegura(sock, remoteJid, {
            text: `🔄 *Não reconheci as duas contas da transferência.*\n` +
                  `Escreva assim: *transferi ${valorTransf} do ${bancosDoUsuario[0]?.nome || 'Banco A'} para ${bancosDoUsuario[1]?.nome || 'Banco B'}*\n\n` +
                  `Suas contas: ${lista}`
          });
          return;
        } else {
          await db.collection('users').doc(userId).collection('transacoes').add({
            descricao: `Transferência enviada para ${bancoDestino}`,
            valor: valorTransf,
            tipo: 'DESPESA',
            metodo: 'TRANSFERENCIA',
            banco_nome: bancoOrigem,
            categoria: 'Transferência',
            subcategoria: 'Entre Contas',
            pago: true,
            data_vencimento: hojeStr,
            anoMes: anoMesAtual,
            origem: 'WHATSAPP_IA',
            criadoEm: admin.firestore.FieldValue.serverTimestamp()
          });

          await db.collection('users').doc(userId).collection('transacoes').add({
            descricao: `Transferência recebida de ${bancoOrigem}`,
            valor: valorTransf,
            tipo: 'RECEITA',
            metodo: 'TRANSFERENCIA',
            banco_nome: bancoDestino,
            categoria: 'Transferência',
            subcategoria: 'Entre Contas',
            pago: true,
            data_vencimento: hojeStr,
            anoMes: anoMesAtual,
            origem: 'WHATSAPP_IA',
            criadoEm: admin.firestore.FieldValue.serverTimestamp()
          });

          await enviarMensagemSegura(sock, remoteJid, { text: `🔄 *Transferência de R$ ${valorTransf.toFixed(2)} de ${bancoOrigem} para ${bancoDestino} realizada!*` });
          return;
        }
      }
    }

    // Dar baixa em contas
    const isComandoBaixa = /^(paguei|dar baixa|baixa|quitei|pagar fatura)/i.test(txtLimpo) && !/\b\d+[,\.]\d{2}\b/.test(textoUsuario);
    if (isComandoBaixa) {
      const snapMes = await db.collection('users').doc(userId).collection('transacoes').where('anoMes', '==', anoMesAtual).get();
      const transMes = snapMes.docs.map(d => ({ id: d.id, ...d.data() }));
      const bancoInformado = bancos.find(b => txtLimpo.includes(semAcento(b.nome).toLowerCase()));

      if (/fatura/i.test(txtLimpo)) {
        const cartaoAlvo = acharCartaoNoTexto(txtLimpo, cartoes, true).cartao || cartoes[0];
        if (cartaoAlvo) {
          const itensFatura = transMes.filter(t => t.tipo === 'DESPESA' && semAcento(t.cartao_nome) === semAcento(cartaoAlvo.nome) && !t.fatura_paga);
          const totalFatura = itensFatura.reduce((a, b) => a + Number(b.valor || 0), 0);
          if (totalFatura <= 0) {
            await enviarMensagemSegura(sock, remoteJid, { text: `✅ Fatura de ${cartaoAlvo.nome} já paga!` });
            return;
          }
          if (!bancoInformado) {
            await userRef.set({ pendente_pagamento: { etapa: 'PAGAR_FATURA_BANCO', cartaoNome: cartaoAlvo.nome, valorFatura: totalFatura, criadoEm: Date.now() } }, { merge: true });
            await enviarMensagemSegura(sock, remoteJid, { text: `🏦 *De qual banco vai debitar a fatura do ${cartaoAlvo.nome} (R$ ${totalFatura.toFixed(2)})?*\nResponda com: *${bancos.map(b => b.nome).join(' ou ')}*.` });
            return;
          }
        }
      }

      const contasAbertas = transMes.filter(t => t.pago === false);
      // "paguei carro" também acha "Carro (4/15)"
      const contaEncontrada = contasAbertas.find(t => {
        const nome = semAcento(t.descricao).replace(/\s*\(\d+\/\d+\)\s*$/, '');
        return nome && txtLimpo.includes(nome);
      });
      if (contaEncontrada) {
        const metodoBaixa = /debito/i.test(txtLimpo) ? 'DEBITO' : 'PIX';
        if (!bancoInformado) {
          await userRef.set({ pendente_pagamento: { etapa: 'BAIXA_CONTA_BANCO', docId: contaEncontrada.id, descricao: contaEncontrada.descricao, valor: contaEncontrada.valor, metodo: metodoBaixa, criadoEm: Date.now() } }, { merge: true });
          await enviarMensagemSegura(sock, remoteJid, { text: `🏦 *De qual banco vai sair o pagamento de ${contaEncontrada.descricao}?*\nResponda com: *${bancos.map(b => b.nome).join(' ou ')}*.` });
          return;
        }
      }
    }

    // "cancelar" sozinho, sem pergunta pendente, não faz nada (antes apagava o último lançamento sem querer)
    if (/^(cancelar|esquecer)$/i.test(txtLimpo)) {
      await enviarMensagemSegura(sock, remoteJid, {
        text: '🤖 Não há nada pendente para cancelar. Para apagar o último lançamento, envie *apagar último*.'
      });
      return;
    }

    // Desfazer: "desfazer" sozinho ou "apagar/excluir/cancelar último lançamento"
    const isDesfazer =
      /^desfazer(\s+(ultimo|ultima|lancamento|gasto))*$/i.test(txtLimpo) ||
      /^(apagar|excluir|deletar|remover|cancelar)(\s+(o|a|meu|minha))?(\s+(ultimo|ultima|lancamento|gasto))+$/i.test(txtLimpo);
    if (isDesfazer) {
      const ultimoSnap = await db.collection('users').doc(userId).collection('transacoes').orderBy('criadoEm', 'desc').limit(1).get();
      if (!ultimoSnap.empty) {
        await ultimoSnap.docs[0].ref.delete();
        await enviarMensagemSegura(sock, remoteJid, { text: '🗑️ Último lançamento removido!' });
        return;
      }
    }

    // Transações do mês: só lidas quando a mensagem é uma pergunta que precisa delas (antes, em TODA mensagem)
    let cacheTransacoesDoMes = null;
    const transacoesDoMes = async () => {
      if (!cacheTransacoesDoMes) {
        const snap = await db.collection('users').doc(userId).collection('transacoes').where('anoMes', '==', anoMesAtual).get();
        cacheTransacoesDoMes = snap.docs.map(d => d.data());
      }
      return cacheTransacoesDoMes;
    };

    if (/proxima|proximas|5 dias/i.test(txtLimpo) && /conta|vencimento|vencer/i.test(txtLimpo)) {
      // Só as contas em aberto (antes lia o histórico inteiro)
      const snapAll = await db.collection('users').doc(userId).collection('transacoes').where('pago', '==', false).get();
      const hojeZero = new Date(hojeStr + 'T00:00:00');
      const limite5 = new Date(hojeZero.getTime() + 5 * 24 * 60 * 60 * 1000);
      const prox = snapAll.docs.map(d => d.data()).filter(t => t.pago === false && t.data_vencimento && new Date(t.data_vencimento + 'T00:00:00') <= limite5);
      const linhas = prox.map(t => `• *${t.descricao}*: R$ ${Number(t.valor).toFixed(2)} (Vence: ${formatarDataBR(t.data_vencimento)})`).join('\n');
      await enviarMensagemSegura(sock, remoteJid, { text: `⏳ *Contas Próximas (Até 5 dias)*\n\n${linhas || 'Nenhuma conta nos próximos 5 dias.'}` });
      return;
    }

    if (/contas a vencer|contas em aberto/i.test(txtLimpo)) {
      const abertas = (await transacoesDoMes()).filter(t => t.anoMes === anoMesAtual && t.pago === false);
      const linhas = abertas.map(t => `• *${t.descricao}*: R$ ${Number(t.valor).toFixed(2)} (Vence: ${formatarDataBR(t.data_vencimento)})`).join('\n');
      await enviarMensagemSegura(sock, remoteJid, { text: `📅 *Contas em Aberto*\n\n${linhas || 'Nenhuma conta em aberto.'}` });
      return;
    }

    // Resumo da semana sob demanda (o automático sai domingo à noite)
    if (/\b(resumo (da |de )?semana|resumo semanal|semana)\b/i.test(txtLimpo) && !/\d/.test(txtLimpo)) {
      await enviarResumoSemanal(userId, sock, remoteJid, { avisarSeVazio: true });
      return;
    }

    // ===== Perguntas específicas (só quando não há número: com número é lançamento) =====
    // Número SOLTO ("25", "3000") indica lançamento; número grudado num nome ("c6", "99pop") não
    const semNumero = !/(^|[\s$])\d+([.,]\d+)?(?![a-z0-9])/.test(txtLimpo);

    if (/^(ajuda|help|comandos|menu|o que voce faz|oi|ola)\??$/i.test(txtLimpo)) {
      await enviarMensagemSegura(sock, remoteJid, { text: TEXTO_AJUDA });
      return;
    }

    if (semNumero && /\bsaldos?\b/i.test(txtLimpo)) {
      // Saldo precisa do histórico todo (saldo inicial + tudo o que entrou e saiu): só lê tudo quando a pessoa pede
      const snapTudo = await db.collection('users').doc(userId).collection('transacoes').get();
      await enviarMensagemSegura(sock, remoteJid, {
        text: responderSaldos({ txtLimpo, bancos: userData.bancos || [], transacoes: snapTudo.docs.map(d => d.data()) })
      });
      return;
    }

    if (semNumero && /\b(faturas?|limites?|cartao|cartoes)\b/i.test(txtLimpo)) {
      // Fatura do mês + compras futuras (parcelas) para o limite comprometido
      const snapCartao = await db.collection('users').doc(userId).collection('transacoes').where('anoMes', '>=', anoMesAtual).get();
      await enviarMensagemSegura(sock, remoteJid, {
        text: responderFaturas({ txtLimpo, cartoes, transacoes: snapCartao.docs.map(d => d.data()), anoMesAtual })
      });
      return;
    }

    if (semNumero && /\b(quanto|gastei|gastos?)\b/i.test(txtLimpo) && !/\b(recebi|ganhei|entrou|entradas?)\b/i.test(txtLimpo)) {
      const passado = /\bmes passado\b|\bultimo mes\b/i.test(txtLimpo);
      const anoMesConsulta = passado ? mesAnterior(anoMesAtual) : anoMesAtual;
      const transConsulta = passado
        ? (await db.collection('users').doc(userId).collection('transacoes').where('anoMes', '==', anoMesConsulta).get()).docs.map(d => d.data())
        : await transacoesDoMes();
      await enviarMensagemSegura(sock, remoteJid, {
        text: responderGastos({ txtLimpo, transacoes: transConsulta, anoMes: anoMesConsulta })
      });
      return;
    }

    // Sem valor na frase, "quanto recebi esse mês?" também é pergunta (cai no resumo do mês)
    const isPergunta = /\?|quanto|qual|resumo|saldo|saldos|fatura|limite/i.test(txtLimpo) &&
      (semNumero || !/gastei|comprei|paguei|recebi|vence/i.test(txtLimpo));
    if (isPergunta) {
      const transMes = await transacoesDoMes();
      const rec = transMes.filter(t => t.tipo === 'RECEITA' && t.pago !== false && t.metodo !== 'TRANSFERENCIA').reduce((a, b) => a + Number(b.valor || 0), 0);
      const desp = transMes.filter(ehGastoDoMes).reduce((a, b) => a + Number(b.valor || 0), 0);
      const resultadoFinal = rec - desp;
      await enviarMensagemSegura(sock, remoteJid, { 
        text: `📊 *Resumo FinZap (${anoMesAtual})*\n🟢 Receitas: R$ ${rec.toFixed(2)}\n🔴 Despesas: R$ ${desp.toFixed(2)}\n💰 *Resultado: R$ ${resultadoFinal.toFixed(2)}*` 
      });
      return;
    }

    // Lançamentos normais com aprendizado
    const textoNormalizado = normalizarValoresBR(textoUsuario);
    const partes = textoNormalizado.split(/(?:,|\s+e\s+)/gi).map(p => p.trim()).filter(Boolean);
    let itensExtraidos = [];

    for (const parte of partes) {
      const pLimpo = semAcento(parte).toLowerCase();
      const infoVenc = extrairDataVencimento(parte);
      const vencimentoExplicito = /\b(vence|vencimento|a pagar|a receber)\b/i.test(pLimpo);
      let isAgendado = Boolean(infoVenc) || vencimentoExplicito;
      const parteSemData = infoVenc ? parte.replace(infoVenc.trechoRemovido, ' ') : parte;
      const matchValor = acharValorNoTexto(parteSemData);
      if (!matchValor) continue;

      const valorTotal = parseFloat(matchValor[0]);
      if (isNaN(valorTotal) || valorTotal <= 0) continue;

      const isReceita = /\b(recebi|ganhei|salario|venda|a receber)\b/i.test(pLimpo);
      let metodo = null;
      let cartaoNome = null;
      let bancoNome = null;

      // Reconhece o cartão pelo nome completo ou por partes dele ("cartão infiniti", "c6")
      const falouCartao = /cartao|credito/.test(pLimpo);
      const achadoCartao = acharCartaoNoTexto(pLimpo, cartoes, falouCartao);
      if (achadoCartao.cartao) { metodo = 'CREDITO'; cartaoNome = achadoCartao.cartao.nome; }

      if (metodo !== 'CREDITO') {
        // Banco pelo nome completo; ou por parte do nome quando a pessoa disse pix/débito ("pix c6" -> C6 Bank)
        let achadoBanco = acharPorNome(pLimpo, bancos, false);
        if (!achadoBanco.item && /\b(pix|debito)\b/.test(pLimpo)) achadoBanco = acharPorNome(pLimpo, bancos, true);
        if (achadoBanco.item) {
          bancoNome = achadoBanco.item.nome;
          if (!metodo) metodo = /\bdebito\b/.test(pLimpo) ? 'DEBITO' : 'PIX';
        }
      }

      if (!metodo) {
        if (/credito|cartao/i.test(pLimpo)) {
          // Com vários cartões e nenhum identificado, deixa em branco: o robô pergunta qual
          if (cartoes.length <= 1) { metodo = 'CREDITO'; cartaoNome = cartoes[0]?.nome || 'CREDITO'; }
        }
        else if (/debito/i.test(pLimpo)) metodo = 'DEBITO';
        else if (/pix/i.test(pLimpo)) metodo = 'PIX';
        else if (/dinheiro/i.test(pLimpo)) metodo = 'DINHEIRO';
      }

      // Tira o valor pela posição exata (o mesmo número pode aparecer antes, como em "10x")
      let descricao = (parteSemData.slice(0, matchValor.index) + ' ' + parteSemData.slice(matchValor.index + matchValor[0].length))
        .replace(/\b\d+\s*(?:x|vezes|parcelas?)\b/gi, ' ')
        .replace(/\b(comprei|gastei|paguei|no pix|no debito|pix|debito|reais|r\$|de|do|da|no|na|em)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      descricao = descricao.charAt(0).toUpperCase() + descricao.slice(1);

      // No cartão de crédito a data informada é a data da COMPRA (a fatura sai do fechamento do cartão),
      // a menos que a pessoa diga "vence"/"a pagar"
      if (metodo === 'CREDITO' && !vencimentoExplicito) isAgendado = false;

      if (metodo === 'CREDITO') {
        // Tira "cartão", "crédito" e o nome do cartão da descrição ("Gasolina cartão infiniti" -> "Gasolina")
        const palavrasCartao = new Set(['cartao', 'credito', ...tokensDe(cartaoNome || '')]);
        const semPalavras = descricao
          .split(/\s+/)
          .filter(w => !palavrasCartao.has(semAcento(w).replace(/[^a-z0-9]/g, '')))
          .join(' ')
          .trim();
        if (semPalavras) descricao = semPalavras.charAt(0).toUpperCase() + semPalavras.slice(1);
      }

      if (bancoNome && metodo !== 'CREDITO') {
        // Tira o nome do banco da descrição ("Festinha c6" -> "Festinha")
        const palavrasBanco = new Set(tokensDe(bancoNome));
        const semBanco = descricao
          .split(/\s+/)
          .filter(w => !palavrasBanco.has(semAcento(w).replace(/[^a-z0-9]/g, '')))
          .join(' ')
          .trim();
        if (semBanco) descricao = semBanco.charAt(0).toUpperCase() + semBanco.slice(1);
      }

      const regraSalva = await consultarRegraAprendida(userId, descricao);
      let cat = regraSalva ? regraSalva.categoria : null;
      let sub = regraSalva ? regraSalva.subcategoria : null;

      if (!cat) {
        const classif = classificarCategoriaESubcategoria(pLimpo, isReceita, categorias, subcategorias);
        cat = classif.categoria;
        sub = classif.subcategoria;
      }

      const matchParcelas = pLimpo.match(/(\d+)\s*(?:x|vezes|parcelas)/);
      const parcelasTotal = matchParcelas ? parseInt(matchParcelas[1]) : 1;
      const valorParcela = parcelasTotal > 1 ? Number((valorTotal / parcelasTotal).toFixed(2)) : valorTotal;

      itensExtraidos.push({
        descricao,
        valorTotal,
        valorParcela: valorParcela,
        parcelasTotal: parcelasTotal,
        tipo: isReceita ? 'RECEITA' : 'DESPESA',
        metodo,
        cartao_nome: cartaoNome,
        banco_nome: bancoNome,
        categoria: cat,
        subcategoria: sub,
        precisaPerguntarCategoria: !cat,
        precisaPerguntarData: ((parcelasTotal > 1 && metodo !== 'CREDITO') || isAgendado) && !infoVenc,
        pago: !isAgendado,
        data_vencimento: infoVenc ? infoVenc.dataVencimento : hojeStr,
        anoMes: infoVenc ? infoVenc.anoMes : anoMesAtual
      });
    }

    if (itensExtraidos.length > 0) {
      await processarFilaDePendencias(userId, itensExtraidos, cartoes, bancos, orcamentos, anoMesAtual, textoUsuario, sock, remoteJid);
    }

  } catch (e) {
    console.error('Erro no processamento da mensagem:', e);
  }
}

async function restaurarSessoesAtivas() {
  try {
    const orfaos = await db.collection('users').where('whatsapp_status', '==', 'WAITING_QR').get();
    orfaos.forEach(doc => {
      doc.ref.set({ whatsapp_status: 'DISCONNECTED', whatsapp_qrcode: null, whatsapp_qr_em: null }, { merge: true }).catch(() => {});
    });

    // 1) Restaura toda sessão PAREADA que está no volume, mesmo que o banco diga "desconectado"
    //    (o status pode ter ficado errado numa queda ou num deploy). Quem desconecta pelo site
    //    tem a pasta apagada, então não volta sozinho.
    const restaurados = new Set();
    const pastas = (fs.existsSync(AUTH_BASE_DIR) ? fs.readdirSync(AUTH_BASE_DIR) : []).filter(p => p.startsWith('session_'));
    console.log(`📂 Pastas de sessão no volume (${AUTH_BASE_DIR}): ${pastas.length}`);
    for (const pasta of pastas) {
      const userId = pasta.slice('session_'.length);
      try {
        const creds = JSON.parse(fs.readFileSync(path.join(AUTH_BASE_DIR, pasta, 'creds.json'), 'utf8'));
        // Pareada = tem o número conectado (creds.me). "registered" NÃO serve: no pareamento por QR ele fica false.
        if (!creds?.me?.id) {
          console.log(`   ${userId}: QR nunca foi lido nessa sessão, ignorada`);
          continue;
        }
      } catch (e) {
        console.warn(`   ${userId}: creds.json ausente ou ilegível (${e.code || e.message}), ignorada`);
        continue;
      }
      restaurados.add(userId);
      startWhatsAppForUser(userId);
    }
    console.log(`♻️ Sessões do WhatsApp restauradas do volume: ${restaurados.size}`);

    // 2) Quem está marcado como conectado (ou reconectando) mas não tem sessão no volume perdeu a sessão de verdade
    const usersSnap = await db.collection('users').where('whatsapp_status', 'in', ['CONNECTED', 'RECONNECTING']).get();
    usersSnap.forEach(doc => {
      if (restaurados.has(doc.id)) return;
      console.warn(`⚠️ ${doc.id} estava conectado, mas não há sessão salva no volume: será preciso ler o QR de novo.`);
      registrarErroWhatsApp(doc.id, 'A conexão do seu WhatsApp não foi encontrada no servidor. Gere um novo QR Code para voltar a usar o robô.');
    });
  } catch (err) {
    console.error('Erro ao restaurar sessões ativas:', err);
  }
}

app.use((err, req, res, next) => {
  if (err?.message === 'Origem não permitida pelo CORS') {
    return res.status(403).json({ error: 'Origem não permitida.' });
  }
  console.error('Erro não tratado:', err);
  res.status(500).json({ error: 'Erro interno.' });
});

// Desligamento organizado (o Railway manda SIGTERM em todo deploy/reinício).
// Antes o processo morria na hora, às vezes no meio da gravação da sessão (creds.json),
// e a sessão corrompida obrigava a ler o QR Code de novo.
// Aqui: para de reconectar, fecha cada conexão SEM deslogar (a sessão continua válida para a
// instância nova), espera as gravações pendentes terminarem e só então sai.
async function encerrarComCalma(sinal) {
  if (servidorEncerrando) return;
  servidorEncerrando = true;
  console.log(`🛑 ${sinal} recebido: encerrando ${sessions.size} conexão(ões) do WhatsApp sem deslogar...`);
  for (const [, sock] of sessions) {
    encerrarSocket(sock);
  }
  sessions.clear();
  await new Promise(r => setTimeout(r, 3000)); // tempo para as últimas gravações da sessão no volume
  console.log('👋 Servidor encerrado.');
  process.exit(0);
}
process.on('SIGTERM', () => encerrarComCalma('SIGTERM'));
process.on('SIGINT', () => encerrarComCalma('SIGINT'));

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`🚀 Servidor rodando na porta ${PORT} | Auth Dir: ${AUTH_BASE_DIR} | build ${BUILD_ID}`);
  if (!process.env.ASAAS_WEBHOOK_TOKEN) console.warn('⚠️ ASAAS_WEBHOOK_TOKEN não definido: o webhook do Asaas será recusado.');
  if (!process.env.ASAAS_API_KEY) console.warn('⚠️ ASAAS_API_KEY não definido: cobranças ficam indisponíveis.');
  else console.log(`💳 Asaas em ${ASAAS_AMBIENTE} (${ASAAS_API_URL})`);
  if (!MASTER_UID) console.warn('⚠️ MASTER_UID não definido: a conta master é reconhecida só pelo e-mail. Defina o UID da sua conta para mais segurança.');
  if (!process.env.RAILWAY_VOLUME_MOUNT_PATH) {
    console.warn('⚠️ RAILWAY_VOLUME_MOUNT_PATH não definido: as sessões do WhatsApp ficam numa pasta temporária e SOMEM a cada deploy/reinício (todos precisarão ler o QR de novo). Crie um Volume no Railway.');
  }
  restaurarSessoesAtivas();
});