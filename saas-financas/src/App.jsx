// ============================================================================
// ==================== INÍCIO PARTE 1 DE 4: IMPORTS E ESTADOS ================
// ============================================================================

import React, { useState, useEffect, useRef } from 'react';
import {
  Wallet, Sparkles, CheckCircle2, RefreshCw, LogOut, BarChart2,
  FileText, Clock, CreditCard, Landmark, FolderPlus, QrCode, Users,
  Calendar, ChevronLeft, ChevronRight, AlertTriangle, ShieldAlert,
  TrendingUp, TrendingDown, BrainCircuit, Target, Search, Edit3,
  Trash2, BellRing, Zap, ArrowRightLeft, Plus, MessageSquare, Send, X, PiggyBank,
  ArrowDown, ArrowUp
} from 'lucide-react';
import Onboarding from './Onboarding.jsx';
import ExcluirConta from './ExcluirConta.jsx';
import { dataLancamento, ordenarExtrato } from './ordenarExtrato.js';
import {
  PieChart, Pie, Cell, Tooltip, ResponsiveContainer, BarChart, Bar, XAxis, YAxis
} from 'recharts';
import {
  onAuthStateChanged, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, signOut, sendPasswordResetEmail
} from 'firebase/auth';
import {
  collection, doc, setDoc, addDoc, updateDoc,
  deleteDoc, onSnapshot, query, where, getDocs,
  writeBatch, serverTimestamp, runTransaction
} from 'firebase/firestore';
import { db, auth } from './firebaseConfig';

// Endereço do servidor (Railway). Se mudar de domínio, defina VITE_RENDER_API_URL na Vercel e publique de novo.
const RENDER_API_URL = import.meta.env.VITE_RENDER_API_URL || 'https://financeiro-saas-production-66cc.up.railway.app';

// Chama o backend enviando o token de login do Firebase: é ele que identifica o usuário no servidor
const chamarApi = async (caminho, corpo = {}) => {
  const usuarioLogado = auth.currentUser;
  if (!usuarioLogado) throw new Error('Usuário não autenticado');
  const token = await usuarioLogado.getIdToken();
  return fetch(`${RENDER_API_URL}${caminho}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(corpo)
  });
};
const MASTER_EMAIL = 'icaro.kts@gmail.com';

const CORES_GRAFICO = ['#10b981', '#3b82f6', '#f59e0b', '#ec4899', '#8b5cf6', '#06b6d4', '#f43f5e'];

const CATEGORIAS_PADRAO = [
  'Alimentação', 'Moradia', 'Transporte', 'Lazer', 'Saúde', 'Contas', 'Receita', 'Outros'
];

const SUBCATEGORIAS_PADRAO = {
  'Alimentação': ['Mercado', 'Lazer', 'Restaurante', 'Delivery', 'Geral'],
  'Moradia': ['Aluguel', 'Condomínio', 'Manutenção', 'Geral'],
  'Transporte': ['Combustível', 'Uber / 99', 'Estacionamento', 'Manutenção', 'Geral'],
  'Lazer': ['Cinema / Eventos', 'Viagem', 'Streaming', 'Geral'],
  'Saúde': ['Farmácia', 'Consulta', 'Academia', 'Geral'],
  'Contas': ['Energia', 'Água', 'Internet', 'Fatura Cartão', 'Geral'],
  'Receita': ['Salário / Vendas', 'Extra', 'Reembolso', 'Geral'],
  'Outros': ['Geral']
};

// Garante que cada item dos arrays (bancos, cartoes, contas_fixas) tenha um id estável
const comId = (lista) =>
  (Array.isArray(lista) ? lista : []).map((item, i) => ({
    ...item,
    id: item.id || item.nome || `item_${i}`
  }));

// ===== Conta fixa PARCELADA (ex.: 15x) — mesma conta do servidor (parcelaDaContaFixa) =====
const somarMeses = (anoMes, n) => {
  const [a, m] = anoMes.split('-').map(Number);
  const d = new Date(a, m - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};
const mesBR = (anoMes) => anoMes.split('-').reverse().join('/');
// Em qual parcela a conta está no mês. null = conta fixa sem fim; ativa = há parcela nesse mês
const parcelaDaContaFixa = (cf, anoMes) => {
  const total = Number(cf?.parcelas_total || 0);
  if (total < 1 || !cf.mes_inicial) return null;
  const [a1, m1] = cf.mes_inicial.split('-').map(Number);
  const [a2, m2] = anoMes.split('-').map(Number);
  const meses = (a2 - a1) * 12 + (m2 - m1);
  const numero = Number(cf.parcela_inicial || 1) + meses;
  return { numero, total, comecou: meses >= 0, ativa: meses >= 0 && numero <= total };
};

// ===== Reconhecer o cartão/banco citado numa mensagem (mesma lógica do robô do servidor) =====
const normalizarTexto = (str) => (str || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

// Palavras genéricas, que não identificam um cartão nem um banco
const PALAVRAS_GENERICAS_NOME = new Set([
  'cartao', 'credito', 'debito', 'pix', 'banco', 'bank', 'conta', 'corrente',
  'digital', 'poupanca', 'carteira', 'de', 'do', 'da'
]);
const tokensDoNome = (nome) =>
  normalizarTexto(nome).split(/[^a-z0-9]+/).filter(t => t.length >= 2 && !PALAVRAS_GENERICAS_NOME.has(t));

// Acha na lista (cartões ou bancos) o item citado no texto: pelo nome completo ou, quando permitirParcial,
// por palavras inteiras do nome ("infiniti", "c6"). Retorna { item }, { ambiguo: true } ou {}.
const acharPorNome = (texto, lista, permitirParcial = true) => {
  const alvo = ` ${normalizarTexto(texto).replace(/[^a-z0-9]+/g, ' ')} `;
  let melhor = null;
  let melhorPontos = 0;
  let empate = false;

  for (const item of lista) {
    const nomeNorm = normalizarTexto(item.nome).replace(/[^a-z0-9]+/g, ' ').trim();
    let pontos = 0;
    if (nomeNorm && alvo.includes(` ${nomeNorm} `)) {
      pontos = 100;
    } else if (permitirParcial) {
      for (const t of tokensDoNome(item.nome)) {
        if (alvo.includes(` ${t} `)) pontos += 10;
      }
    }
    if (pontos > melhorPontos) { melhor = item; melhorPontos = pontos; empate = false; }
    else if (pontos > 0 && pontos === melhorPontos) { empate = true; }
  }

  if (empate) return { ambiguo: true };
  return melhor ? { item: melhor } : {};
};

// ===== Valores e transferências no simulador (mesma regra do robô do servidor) =====
// "1.500,00" -> "1500.00" | "2.000" -> "2000" | "12,5" -> "12.5"
const normalizarValoresBR = (texto) =>
  String(texto || '')
    .replace(/\b(\d{1,3}(?:\.\d{3})+),(\d{1,2})\b/g, (_, inteiro, dec) => `${inteiro.replace(/\./g, '')}.${dec}`)
    .replace(/\b(\d{1,3}(?:\.\d{3})+)\b(?![.,]\d)/g, (m) => m.replace(/\./g, ''))
    .replace(/(\d),(\d{1,2})\b/g, '$1.$2');

// Primeiro valor em dinheiro do texto, ignorando parcelas ("10x") e números grudados em nomes ("C6")
const acharValorNoTexto = (texto) => {
  for (const m of String(texto || '').matchAll(/\d+(?:\.\d{1,2})?/g)) {
    const depois = texto.slice(m.index + m[0].length);
    if (/^\d/.test(depois)) continue;
    if (m.index > 0 && /[a-zA-ZÀ-ÿ]/.test(texto[m.index - 1])) continue;
    if (/^\s*(?:x\b|vezes\b|parcelas?\b)/i.test(depois)) continue;
    return m;
  }
  return null;
};

// "transferi 4500 do C6 Bank para Aplicação C6" -> { valor, origem, destino }: origem antes do "para", destino depois
const interpretarTransferencia = (textoUsuario, bancosLista) => {
  const valorMatch = acharValorNoTexto(normalizarValoresBR(textoUsuario));
  const valor = valorMatch ? parseFloat(valorMatch[0]) : 0;
  const limpo = normalizarTexto(textoUsuario).replace(/\s+/g, ' ').trim();
  const partes = limpo.split(/\s(?:para|pro|pra)\s/);
  if (partes.length < 2) return { valor, origem: null, destino: null };
  return {
    valor,
    origem: acharPorNome(partes[0], bancosLista, true).item?.nome || null,
    destino: acharPorNome(partes.slice(1).join(' '), bancosLista, true).item?.nome || null
  };
};

// Altera uma lista do documento do usuário (bancos, cartoes, contas_fixas) de forma ATÔMICA:
// lê a versão mais recente no servidor e aplica a mudança em cima dela. Assim, duas abas ou dois aparelhos
// mexendo ao mesmo tempo (ou um duplo clique) não apagam a alteração um do outro.
const atualizarListaDoUsuario = (uid, campo, alterar) =>
  runTransaction(db, async (t) => {
    const ref = doc(db, 'users', uid);
    const snap = await t.get(ref);
    const atual = comId(snap.exists() ? snap.data()[campo] : []);
    t.set(ref, { [campo]: alterar(atual) }, { merge: true });
  });

// Executa um salvamento e avisa a pessoa se falhar (sem internet, sem permissão...)
const tentarSalvar = async (acao) => {
  try {
    await acao();
    return true;
  } catch (e) {
    console.error('Erro ao salvar:', e);
    alert('Não foi possível salvar agora. Verifique a conexão e tente de novo.');
    return false;
  }
};

// Lançamento negativo no crédito criado pelo pagamento PARCIAL de fatura: abate o valor da fatura,
// mas não é uma despesa (não pode diminuir o total de despesas nem o gráfico de categorias)
const ehAbatimentoFatura = (t) => t.metodo === 'CREDITO' && Number(t.valor) < 0;

// ===== Dados da empresa, suporte e páginas legais (os dados vêm de /public/empresa.js) =====
const dadosEmpresa = () => window.FINZAP_EMPRESA || {};

// Abre o WhatsApp de suporte com uma mensagem pronta (ou o e-mail, se não houver WhatsApp configurado)
const abrirSuporteFinZap = (emailUsuario) => {
  const { whatsappSuporte, emailContato } = dadosEmpresa();
  const numero = String(whatsappSuporte || '').replace(/\D/g, '');
  const texto = `Olá! Preciso de ajuda com o FinZap.${emailUsuario ? `\nMeu e-mail de cadastro: ${emailUsuario}` : ''}`;
  if (numero) {
    window.open(`https://wa.me/${numero}?text=${encodeURIComponent(texto)}`, '_blank', 'noopener');
  } else if (emailContato) {
    window.location.href = `mailto:${emailContato}?subject=${encodeURIComponent('Suporte FinZap')}&body=${encodeURIComponent(texto)}`;
  } else {
    alert('O contato de suporte ainda não foi configurado (arquivo public/empresa.js).');
  }
};

// Rodapé com Termos de Uso, Política de Privacidade e Suporte
const LinksLegais = ({ comSuporte = false, emailUsuario = '' }) => (
  <p className="text-[11px] text-slate-500 text-center space-x-2">
    <a href="/termos.html" target="_blank" rel="noreferrer" className="hover:text-emerald-400 hover:underline">Termos de Uso</a>
    <span>·</span>
    <a href="/privacidade.html" target="_blank" rel="noreferrer" className="hover:text-emerald-400 hover:underline">Privacidade</a>
    {comSuporte && (
      <>
        <span>·</span>
        <button type="button" onClick={() => abrirSuporteFinZap(emailUsuario)} className="hover:text-emerald-400 hover:underline">Suporte</button>
      </>
    )}
  </p>
);

// O servidor grava status_assinatura e acesso_ate; o site só interpreta
const calcularStatusAssinatura = (data) => {
  const ate = data?.acesso_ate?.toDate ? data.acesso_ate.toDate() : null;
  if (!ate) return 'VERIFICANDO';
  if (ate.getTime() <= Date.now()) return 'EXPIRADO';
  return data.status_assinatura === 'ATIVO' ? 'ATIVO' : 'TESTE';
};

const formatarDataBR = (dataIso) => {
  if (!dataIso) return '';
  const partes = dataIso.split('-');
  if (partes.length !== 3) return dataIso;
  return `${partes[2]}/${partes[1]}/${partes[0]}`;
};

const calcularDataFaturaCartao = (dataCompraIso, diaFechamento, diaVencimento, numParcela = 1) => {
  const [ano, mes, dia] = (dataCompraIso || new Date().toISOString().split('T')[0]).split('-').map(Number);
  let mesFatura = mes - 1;
  let anoFatura = ano;

  if (dia >= Number(diaFechamento)) {
    mesFatura += 1;
  }

  // Cartão que vence em dia menor que o fechamento (ex.: fecha dia 25, vence dia 5): vence no mês seguinte ao do fechamento
  if (Number(diaVencimento) < Number(diaFechamento)) {
    mesFatura += 1;
  }

  mesFatura += (numParcela - 1);

  // Vence dia 29/30/31 em mês mais curto: usa o último dia do mês (o new Date puro escorregaria para o mês seguinte)
  const ultimoDiaDoMes = new Date(anoFatura, mesFatura + 1, 0).getDate();
  const dataVencObj = new Date(anoFatura, mesFatura, Math.min(Number(diaVencimento), ultimoDiaDoMes));
  const anoFinal = dataVencObj.getFullYear();
  const mesFinal = String(dataVencObj.getMonth() + 1).padStart(2, '0');
  const diaFinal = String(dataVencObj.getDate()).padStart(2, '0');

  return {
    anoMes: `${anoFinal}-${mesFinal}`,
    dataVencimento: `${anoFinal}-${mesFinal}-${diaFinal}`
  };
};

const obterCicloFaturaReal = (transacao, cartoes, mesFallback) => {
  if (transacao.anoMes) {
    return {
      anoMes: transacao.anoMes,
      data_vencimento: transacao.data_vencimento || `${transacao.anoMes}-10`
    };
  }

  return {
    anoMes: mesFallback,
    data_vencimento: transacao.data_vencimento
  };
};

const classificarCategoriaLocal = (texto, isReceita, categorias, subcategorias) => {
  const txt = texto.toLowerCase();
  if (isReceita) {
    return { categoria: 'Receita', subcategoria: 'Salário / Vendas', reconhecida: true };
  }
  if (/mercado|maçã|maca|banana|arroz|feijão|feijao|açougue|acougue|padaria|pão|pao|leite|feira|supermercado/i.test(txt)) {
    return { categoria: 'Alimentação', subcategoria: 'Mercado', reconhecida: true };
  }
  if (/lanche|hamburguer|burger|pizza|ifood|restaurante|almoço|almoco|jantar|sorvete|açaí|acai|café|cafe/i.test(txt)) {
    return { categoria: 'Alimentação', subcategoria: 'Lazer', reconhecida: true };
  }
  if (/uber|99|gasolina|etanol|combustível|combustivel|posto|estacionamento|pedágio|pedagio|ônibus|onibus/i.test(txt)) {
    return { categoria: 'Transporte', subcategoria: 'Combustível', reconhecida: true };
  }
  if (/água|agua|energia|luz|internet|wifi|telefone|celular|boleto|fatura/i.test(txt)) {
    return { categoria: 'Contas', subcategoria: 'Geral', reconhecida: true };
  }
  if (/farmácia|farmacia|remédio|remedio|médico|medico|consulta|dentista|exame|academia/i.test(txt)) {
    return { categoria: 'Saúde', subcategoria: 'Farmácia', reconhecida: true };
  }
  if (/aluguel|condomínio|condominio|iptu|reforma|móveis|moveis/i.test(txt)) {
    return { categoria: 'Moradia', subcategoria: 'Geral', reconhecida: true };
  }
  if (/cinema|show|jogo|netflix|spotify|viagem|hotel|pousada/i.test(txt)) {
    return { categoria: 'Lazer', subcategoria: 'Cinema / Eventos', reconhecida: true };
  }
  return { categoria: 'Outros', subcategoria: 'Geral', reconhecida: false };
};

export default function App() {
  const dataAtualObj = new Date();
  const mesAtualStr = `${dataAtualObj.getFullYear()}-${String(dataAtualObj.getMonth() + 1).padStart(2, '0')}`;
  // Data local (não UTC): à noite o toISOString() já viraria o dia seguinte no Brasil
  const hojeIso = `${dataAtualObj.getFullYear()}-${String(dataAtualObj.getMonth() + 1).padStart(2, '0')}-${String(dataAtualObj.getDate()).padStart(2, '0')}`;
  const diaHoje = dataAtualObj.getDate();

  // Autenticação & SaaS
  const [user, setUser] = useState(null);
  const [carregandoAuth, setCarregandoAuth] = useState(true);
  const [isLoginMode, setIsLoginMode] = useState(true);
  const [emailInput, setEmailInput] = useState('');
  const [senhaInput, setSenhaInput] = useState('');
  const [erroAuth, setErroAuth] = useState('');
  const [avisoAuth, setAvisoAuth] = useState(''); // mensagem de sucesso (ex.: e-mail de nova senha enviado)
  const [enviandoRedefinicao, setEnviandoRedefinicao] = useState(false);
  const [statusAssinatura, setStatusAssinatura] = useState('VERIFICANDO');
  const [acessoAteMs, setAcessoAteMs] = useState(null);
  const [onboardingConcluido, setOnboardingConcluido] = useState(null); // null = ainda carregando
  const [onboardingAtivo, setOnboardingAtivo] = useState(false);
  const [perfilCarregado, setPerfilCarregado] = useState(false);
  const onboardingDecidido = useRef(false);
  const [linkPagamentoAsaas, setLinkPagamentoAsaas] = useState('');
  const [gerandoPix, setGerandoPix] = useState(false);

  // Navegação & Filtros Globais
  const [abaAtiva, setAbaAtiva] = useState('dashboard');
  const [filtroMesAno, setFiltroMesAno] = useState(mesAtualStr);

  // Dados Financeiros
  const [transacoes, setTransacoes] = useState([]);
  const [cartoes, setCartoes] = useState([]);
  const [bancos, setBancos] = useState([]);
  const [contasFixas, setContasFixas] = useState([]);
  const [metas, setMetas] = useState([]);
  const [metaForm, setMetaForm] = useState({ nome: '', valorAlvo: '', prazo: '' });
  const [categorias, setCategorias] = useState(CATEGORIAS_PADRAO);
  const [subcategorias, setSubcategorias] = useState(SUBCATEGORIAS_PADRAO);
  const [orcamentos, setOrcamentos] = useState({});
  const [clientesAdmin, setClientesAdmin] = useState([]);

  // WhatsApp Status & QR
  const [whatsappStatus, setWhatsappStatus] = useState('DISCONNECTED');
  const [whatsappQrCode, setWhatsappQrCode] = useState('');
  const [whatsappErro, setWhatsappErro] = useState('');
  // Aviso do servidor quando a conexão está "aberta" mas sem receber mensagens
  const [whatsappAlerta, setWhatsappAlerta] = useState('');
  const [whatsappQrEm, setWhatsappQrEm] = useState(null);
  const [agoraMs, setAgoraMs] = useState(Date.now());
  const [carregandoQr, setCarregandoQr] = useState(false);
  // Verificação AO VIVO com o servidor (a cada minuto, com o site aberto): o banco pode dizer "Conectado"
  // mesmo com o servidor fora do ar ou a conexão caída. null = tudo certo; senão { motivo, texto }.
  const [whatsappAoVivo, setWhatsappAoVivo] = useState(null);

  // Formulários e Modais
  const [cartaoForm, setCartaoForm] = useState({ id: null, nome: '', limite: '', diaFechamento: '5', diaVencimento: '12', banco: '' });
  const [bancoForm, setBancoForm] = useState({ id: null, nome: '', tipo: 'Conta Corrente / Débito', saldoInicial: '' });
  const [formTransferencia, setFormTransferencia] = useState({ bancoOrigem: '', bancoDestino: '', valor: '' });
  const [formAgendamento, setFormAgendamento] = useState({ descricao: '', valor: '', data_vencimento: hojeIso, tipo: 'DESPESA', categoria: 'Contas', subcategoria: 'Geral' });
  const [novaCompraCartao, setNovaCompraCartao] = useState({ descricao: '', valorTotal: '', parcelas: '1', metodo: 'CREDITO', cartaoNome: '', bancoNome: '', categoria: 'Outros', subcategoria: 'Geral' });

  const [modalBaixaConta, setModalBaixaConta] = useState(null);
  const [modalPagarFatura, setModalPagarFatura] = useState(null);
  const [transacaoEditando, setTransacaoEditando] = useState(null);
  const [aplicarFuturasEdicao, setAplicarFuturasEdicao] = useState(false);
  const [transacaoExcluindo, setTransacaoExcluindo] = useState(null);
  const [aplicarFuturasExclusao, setAplicarFuturasExclusao] = useState(false);

  // Filtros de Extrato / Vencimentos / Gráficos
  const [pesquisaExtrato, setPesquisaExtrato] = useState('');
  const [filtroTipoExtrato, setFiltroTipoExtrato] = useState('TODOS');
  // Ordem do extrato: fica lembrada neste aparelho
  const [ordemExtrato, setOrdemExtrato] = useState(() => {
    const [campo, direcao] = (localStorage.getItem('finzap_ordem_extrato') || '').split(':');
    return { campo: campo === 'LANCAMENTO' ? 'LANCAMENTO' : 'VENCIMENTO', direcao: direcao === 'ASC' ? 'ASC' : 'DESC' };
  });
  const mudarOrdemExtrato = (mudanca) => {
    const nova = { ...ordemExtrato, ...mudanca };
    setOrdemExtrato(nova);
    localStorage.setItem('finzap_ordem_extrato', `${nova.campo}:${nova.direcao}`);
  };
  const [filtroVencNome, setFiltroVencNome] = useState('');
  const [filtroVencCat, setFiltroVencCat] = useState('TODAS');
  const [filtroVencStatus, setFiltroVencStatus] = useState('TODOS');
  const [filtroVencData, setFiltroVencData] = useState('TODOS');
  const [cartaoSelecionadoFatura, setCartaoSelecionadoFatura] = useState('TODOS');
  const [categoriaSelecionadaGrafico, setCategoriaSelecionadaGrafico] = useState(null);

  // Categorias / Orçamentos / Contas Fixas Inputs
  const [novaCatNome, setNovaCatNome] = useState('');
  const [catSelecionadaParaSub, setCatSelecionadaParaSub] = useState('Alimentação');
  const [novaSubNome, setNovaSubNome] = useState('');
  const [orcamentoCat, setOrcamentoCat] = useState('');
  const [orcamentoValor, setOrcamentoValor] = useState('');
  const [fixaNome, setFixaNome] = useState('');
  const [fixaValor, setFixaValor] = useState('');
  const [fixaDia, setFixaDia] = useState('');
  const [fixaTipo, setFixaTipo] = useState('DESPESA');
  const [fixaRecorrencia, setFixaRecorrencia] = useState('LEMBRETE');
  const [fixaConta, setFixaConta] = useState('');
  const [fixaCategoria, setFixaCategoria] = useState('Contas');
  const [fixaParcelada, setFixaParcelada] = useState(false); // false = todo mês, sem fim
  const [fixaParcelas, setFixaParcelas] = useState('');
  const [fixaParcelaInicial, setFixaParcelaInicial] = useState('1');
  const [fixaMesInicial, setFixaMesInicial] = useState(''); // vazio = automático (próximo vencimento)
  // Próximo vencimento: este mês, ou o mês que vem se o dia já passou
  const fixaMesEfetivo = fixaMesInicial
    || somarMeses(hojeIso.slice(0, 7), Number(fixaDia) && Number(fixaDia) < Number(hojeIso.slice(8)) ? 1 : 0);

  // Simulador WhatsApp
  const [msgWhats, setMsgWhats] = useState('');
  const [processando, setProcessando] = useState(false);
  const [pendenteSimulador, setPendenteSimulador] = useState(null);
  const [historicoChat, setHistoricoChat] = useState([
    { autor: 'bot', texto: 'Olá! Sou o assistente financeiro FinZap.\nEnvie um gasto (ex: "comprei maçã 5,00 no débito") ou digite "teste".' }
  ]);

  const isMaster = user?.email?.toLowerCase() === MASTER_EMAIL.toLowerCase();
  const abrirSuporte = () => abrirSuporteFinZap(user?.email);
  const [mostrarExcluirConta, setMostrarExcluirConta] = useState(false);
  const janelaExcluirConta = mostrarExcluirConta && (
    <ExcluirConta chamarApi={chamarApi} onFechar={() => setMostrarExcluirConta(false)} />
  );
  const botaoExcluirConta = !isMaster && (
    <button type="button" onClick={() => setMostrarExcluirConta(true)} className="text-[11px] text-slate-500 hover:text-rose-400 hover:underline">
      Excluir minha conta
    </button>
  );

  // Primeiro acesso: o servidor cria o teste grátis. Se falhar (servidor fora do ar, limite de
  // tentativas...), mostra o motivo e um botão para tentar de novo, em vez de travar em "Verificando licença..."
  const [erroIniciarConta, setErroIniciarConta] = useState('');
  const [iniciandoConta, setIniciandoConta] = useState(false);
  const iniciarConta = async () => {
    setIniciandoConta(true);
    setErroIniciarConta('');
    try {
      const res = await chamarApi('/conta/iniciar');
      if (!res.ok) {
        let motivo = `O servidor respondeu com erro (código ${res.status}).`;
        try {
          const corpo = await res.json();
          if (corpo?.error) motivo = corpo.error;
        } catch (e) { /* resposta sem JSON */ }
        throw new Error(motivo);
      }
      // Deu certo: o documento da conta muda e o listener atualiza a tela sozinho
    } catch (e) {
      console.error('Erro ao iniciar a conta:', e);
      setErroIniciarConta(
        e instanceof TypeError
          ? 'Não foi possível falar com o servidor. Verifique sua internet e tente de novo.'
          : e.message
      );
    } finally {
      setIniciandoConta(false);
    }
  };

// ============================================================================
// ==================== FIM PARTE 1 DE 4 ======================================
// ============================================================================
// ============================================================================
// ==================== INÍCIO PARTE 2 DE 4: LISTENERS E CRUD BÁSICO ==========
// ============================================================================

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (usuarioAtual) => {
      setUser(usuarioAtual);
      setCarregandoAuth(false);
    });
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    if (!user) return;

    const userDocRef = doc(db, 'users', user.uid);
    setErroIniciarConta('');
    const unsubUser = onSnapshot(userDocRef, async (docSnap) => {
      const data = docSnap.exists() ? docSnap.data() : null;

      if (data) {
        setBancos(comId(data.bancos));
        setCartoes(comId(data.cartoes));
        setContasFixas(comId(data.contas_fixas));
        setMetas(comId(data.metas));
        setPerfilCarregado(true);
      }

      if (!data || !data.acesso_ate) {
        // Conta nova (ou antiga, sem período definido): o servidor define o teste grátis de 14 dias
        setStatusAssinatura('VERIFICANDO');
        await iniciarConta();
        return;
      }

      setErroIniciarConta('');

      setStatusAssinatura(calcularStatusAssinatura(data));
      setAcessoAteMs(data.acesso_ate.toDate().getTime());
      setOnboardingConcluido(!!data.onboarding_concluido);
      setWhatsappStatus(data.whatsapp_status || 'DISCONNECTED');
      setWhatsappQrCode(data.whatsapp_qrcode || data.whatsapp_qr || '');
      setWhatsappErro(data.whatsapp_erro || '');
      setWhatsappAlerta(data.whatsapp_alerta || '');
      setWhatsappQrEm(data.whatsapp_qr_em || null);
      if (Array.isArray(data.categorias) && data.categorias.length > 0) setCategorias(data.categorias);
      if (data.subcategorias && typeof data.subcategorias === 'object') setSubcategorias(data.subcategorias);
      if (data.orcamentos && typeof data.orcamentos === 'object') setOrcamentos(data.orcamentos);

      // Contas novas ainda não têm categorias: grava as padrão (campos liberados pelas regras)
      if (!Array.isArray(data.categorias)) {
        await setDoc(userDocRef, {
          categorias: CATEGORIAS_PADRAO,
          subcategorias: SUBCATEGORIAS_PADRAO
        }, { merge: true });
      }
    });

    return () => unsubUser();
  }, [user]);

  // Transações: as regras do Firestore só liberam a leitura com teste/assinatura ativos.
  // O listener é (re)ligado quando o acesso fica ativo: assim, depois do pagamento,
  // os dados voltam sem precisar recarregar a página.
  const acessoLiberado = statusAssinatura === 'TESTE' || statusAssinatura === 'ATIVO';
  useEffect(() => {
    if (!user || !acessoLiberado) return;
    // Sem orderBy: com ele, lançamentos sem o campo criadoEm sumiam da lista
    const qTrans = collection(db, 'users', user.uid, 'transacoes');
    const unsubTrans = onSnapshot(
      qTrans,
      (snapshot) => setTransacoes(snapshot.docs.map(d => ({ id: d.id, ...d.data() }))),
      (erro) => console.warn('Leitura das transações interrompida:', erro.code || erro.message)
    );
    return () => unsubTrans();
  }, [user, acessoLiberado]);

  // Painel master: a lista de clientes vem do servidor (só o e-mail master consegue)
  const carregarClientesAdmin = async () => {
    try {
      const res = await chamarApi('/admin/clientes');
      if (!res.ok) throw new Error('Falha ao carregar clientes');
      const dados = await res.json();
      setClientesAdmin(dados.clientes || []);
    } catch (e) {
      setClientesAdmin([]);
    }
  };

  useEffect(() => {
    if (user && isMaster && abaAtiva === 'admin') carregarClientesAdmin();
  }, [user, isMaster, abaAtiva]);

  // Quando o teste/assinatura vence com o site aberto, mostra a tela de assinatura na hora
  useEffect(() => {
    if (!acessoAteMs) return;
    const falta = acessoAteMs - Date.now();
    if (falta <= 0) {
      setStatusAssinatura('EXPIRADO');
      return;
    }
    const t = setTimeout(() => setStatusAssinatura('EXPIRADO'), Math.min(falta, 2147483647));
    return () => clearTimeout(t);
  }, [acessoAteMs]);

  // Enquanto há um QR na tela, confere de tempos em tempos se ele ainda é recente
  // (o servidor gera um novo a cada ~20s; se parou de chegar, a conexão que o gerou morreu)
  useEffect(() => {
    if (!whatsappQrCode) return;
    setAgoraMs(Date.now());
    const t = setInterval(() => setAgoraMs(Date.now()), 5000);
    return () => clearInterval(t);
  }, [whatsappQrCode]);

  const qrExpirado = !!whatsappQrCode && !!whatsappQrEm && (agoraMs - whatsappQrEm) > 60000;

  // O que a tela mostra sobre o robô: o estado do banco, corrigido pela verificação ao vivo
  const whatsappReconectando = whatsappStatus === 'RECONNECTING' || (whatsappStatus === 'CONNECTED' && !!whatsappAoVivo);
  const whatsappFuncionando = whatsappStatus === 'CONNECTED' && !whatsappAoVivo && !whatsappAlerta;
  const textoProblemaWhatsapp = whatsappAoVivo?.texto || whatsappAlerta
    || (whatsappReconectando ? 'A conexão com o WhatsApp caiu e o FinZap está reconectando sozinho. Enquanto isso, o robô não responde.' : '');

  // Cadastro guiado: decide uma única vez, quando tudo já carregou. Aparece só para conta nova
  // (sem banco, sem cartão e sem ter concluído antes). Quem já tem dados nunca vê.
  useEffect(() => {
    if (onboardingDecidido.current) return;
    if (!perfilCarregado || onboardingConcluido === null) return;
    if (statusAssinatura !== 'TESTE' && statusAssinatura !== 'ATIVO') return;
    onboardingDecidido.current = true;
    if (onboardingConcluido === false && bancos.length === 0 && cartoes.length === 0) {
      setOnboardingAtivo(true);
    }
  }, [perfilCarregado, onboardingConcluido, statusAssinatura, bancos, cartoes]);

  // Encerra o "gerando QR Code" assim que o QR chega, conecta ou o servidor informa um erro
  useEffect(() => {
    if (whatsappQrCode || whatsappStatus === 'CONNECTED' || whatsappErro) setCarregandoQr(false);
  }, [whatsappQrCode, whatsappStatus, whatsappErro]);

  // Enquanto o banco diz "Conectado", pergunta ao servidor a cada minuto se a conexão está mesmo aberta.
  // Só mostra problema depois de 2 respostas seguidas (uma reconexão de poucos segundos não pisca na tela).
  useEffect(() => {
    if (!user || whatsappStatus !== 'CONNECTED') return;
    let cancelado = false;
    let quedasSeguidas = 0;
    let falhasServidor = 0;
    const verificar = async () => {
      if (document.visibilityState !== 'visible' || !navigator.onLine) return;
      try {
        const res = await chamarApi('/whatsapp/status');
        if (res.status >= 500) throw new Error(`servidor respondeu ${res.status}`);
        if (!res.ok) return; // login expirado, limite de requisições ou servidor antigo sem esta rota: não é queda
        const dados = await res.json();
        falhasServidor = 0;
        quedasSeguidas = dados.conectado ? 0 : quedasSeguidas + 1;
        if (cancelado) return;
        if (quedasSeguidas === 0) {
          setWhatsappAoVivo(null);
        } else if (quedasSeguidas >= 2) {
          setWhatsappAoVivo({
            motivo: 'CAIU',
            texto: dados.estado === 'SEM_CONEXAO'
              ? 'A conexão com o WhatsApp caiu. Clique em "Reconectar com novo QR Code" para voltar a usar o robô.'
              : 'A conexão com o WhatsApp caiu e o FinZap está reconectando sozinho. Enquanto isso, o robô não responde.'
          });
        }
      } catch {
        falhasServidor += 1;
        if (!cancelado && falhasServidor >= 2) {
          setWhatsappAoVivo({
            motivo: 'SERVIDOR_FORA',
            texto: 'Não estamos conseguindo falar com o servidor do robô agora (ele pode estar reiniciando). Enquanto isso, o robô não responde no WhatsApp.'
          });
        }
      }
    };
    verificar();
    const intervalo = setInterval(verificar, 60000);
    const aoVoltarParaAba = () => { if (document.visibilityState === 'visible') verificar(); };
    document.addEventListener('visibilitychange', aoVoltarParaAba);
    return () => {
      cancelado = true;
      clearInterval(intervalo);
      document.removeEventListener('visibilitychange', aoVoltarParaAba);
      setWhatsappAoVivo(null); // saiu do "Conectado" (ou trocou de conta): esquece o resultado anterior
    };
  }, [user, whatsappStatus]);

  useEffect(() => {
    if (cartoes.length > 0) {
      setNovaCompraCartao(prev => ({ ...prev, cartaoNome: prev.cartaoNome || cartoes[0].nome }));
    }
  }, [cartoes]);

  useEffect(() => {
    if (bancos.length > 0) {
      setNovaCompraCartao(prev => ({ ...prev, bancoNome: prev.bancoNome || bancos[0].nome }));
      setFormTransferencia(prev => ({
        ...prev,
        bancoOrigem: prev.bancoOrigem || bancos[0].nome,
        bancoDestino: prev.bancoDestino || (bancos[1]?.nome || bancos[0].nome)
      }));
    }
  }, [bancos]);

  // Traduz os erros do login/cadastro do Firebase para mensagens claras
  const mensagemErroAuth = (codigo) => {
    switch (codigo) {
      case 'auth/invalid-credential':
      case 'auth/wrong-password':
      case 'auth/user-not-found':
        return 'E-mail ou senha incorretos. Se esqueceu a senha, clique em "Esqueci minha senha".';
      case 'auth/email-already-in-use':
        return 'Já existe uma conta com este e-mail. Faça login ou use "Esqueci minha senha".';
      case 'auth/weak-password':
        return 'A senha precisa ter pelo menos 6 caracteres.';
      case 'auth/invalid-email':
        return 'E-mail inválido. Confira se digitou certo.';
      case 'auth/too-many-requests':
        return 'Muitas tentativas seguidas. Aguarde alguns minutos ou redefina sua senha.';
      case 'auth/network-request-failed':
        return 'Sem conexão com a internet. Verifique e tente de novo.';
      default:
        return 'Não foi possível entrar agora. Tente de novo em instantes.';
    }
  };

  const handleAuthSubmit = async (e) => {
    e.preventDefault();
    setErroAuth('');
    setAvisoAuth('');
    try {
      if (isLoginMode) {
        await signInWithEmailAndPassword(auth, emailInput.trim(), senhaInput);
      } else {
        await createUserWithEmailAndPassword(auth, emailInput.trim(), senhaInput);
      }
    } catch (err) {
      setErroAuth(mensagemErroAuth(err?.code));
    }
  };

  // "Esqueci minha senha": o Firebase manda um e-mail com o link para criar uma senha nova
  const enviarRedefinicaoSenha = async () => {
    setErroAuth('');
    setAvisoAuth('');
    const email = emailInput.trim();
    if (!email) return setErroAuth('Digite seu e-mail no campo acima e clique de novo em "Esqueci minha senha".');
    setEnviandoRedefinicao(true);
    try {
      auth.languageCode = 'pt-BR'; // e-mail em português
      await sendPasswordResetEmail(auth, email);
      // Mesma mensagem exista ou não a conta (não revela quais e-mails estão cadastrados)
      setAvisoAuth(`Se existir uma conta com ${email}, enviamos um link para criar uma nova senha. Confira a caixa de entrada e o spam.`);
    } catch (err) {
      setErroAuth(err?.code === 'auth/invalid-email' || err?.code === 'auth/too-many-requests' || err?.code === 'auth/network-request-failed'
        ? mensagemErroAuth(err.code)
        : 'Não foi possível enviar o e-mail agora. Tente de novo em instantes.');
    } finally {
      setEnviandoRedefinicao(false);
    }
  };

  const handleLogout = () => signOut(auth);

  const alterarMesCompetencia = (delta) => {
    const [ano, mes] = filtroMesAno.split('-').map(Number);
    const novaData = new Date(ano, (mes - 1) + delta, 1);
    setFiltroMesAno(`${novaData.getFullYear()}-${String(novaData.getMonth() + 1).padStart(2, '0')}`);
  };

  const solicitarConexaoWhatsApp = async () => {
    if (!user) return;
    setCarregandoQr(true);
    setWhatsappErro('');
    try {
      const res = await chamarApi('/whatsapp/iniciar');
      if (!res.ok) {
        let motivo = `Falha ao iniciar a conexão (código ${res.status}).`;
        try {
          const corpo = await res.json();
          if (corpo?.error) motivo = corpo.error;
        } catch (e) {}
        throw new Error(motivo);
      }
      // O QR chega pelo banco em poucos segundos; o aviso de "gerando" some quando ele aparecer
      setTimeout(() => setCarregandoQr(false), 45000);
    } catch (e) {
      console.error('Erro ao conectar WhatsApp:', e);
      setCarregandoQr(false);
      alert(
        e instanceof TypeError
          ? 'Não consegui falar com o servidor do WhatsApp. Verifique se ele está no ar e se o endereço do site está liberado no servidor (CORS).'
          : e.message
      );
    }
  };

  const desconectarWhatsApp = async () => {
    if (!user) return;
    try {
      const res = await chamarApi('/whatsapp/desconectar');
      if (!res.ok) throw new Error('Falha ao desconectar');
    } catch (e) {
      alert('Erro ao desconectar WhatsApp.');
    }
  };

  const dispararTesteAlertaWhatsApp = async () => {
    if (!user) return;
    try {
      const res = await chamarApi('/whatsapp/testar-alerta');
      if (!res.ok) throw new Error('Falha ao enviar alerta de teste');
      alert('Alerta de teste enviado para o servidor WhatsApp!');
    } catch (e) {
      alert('Erro ao enviar alerta de teste.');
    }
  };

  const salvarCartao = async (e) => {
    e.preventDefault();
    if (!cartaoForm.nome || !user) return;
    const dados = {
      nome: cartaoForm.nome.trim(),
      limite: Number(cartaoForm.limite || 0),
      diaFechamento: Number(cartaoForm.diaFechamento || 5),
      diaVencimento: Number(cartaoForm.diaVencimento || 12),
      banco: (cartaoForm.banco || '').trim()
    };
    const idEdicao = cartaoForm.id;
    const novoId = String(Date.now());
    const salvou = await tentarSalvar(() =>
      atualizarListaDoUsuario(user.uid, 'cartoes', (lista) =>
        idEdicao
          ? lista.map(c => (c.id === idEdicao ? { ...c, ...dados, id: c.id } : c))
          : [...lista, { ...dados, id: novoId }]
      )
    );
    if (!salvou) return;
    setCartaoForm({ id: null, nome: '', limite: '', diaFechamento: '5', diaVencimento: '12', banco: '' });
  };

  const editarCartao = (c) => setCartaoForm({ ...c });
  const excluirCartao = async (id) => {
    if (window.confirm('Deseja remover este cartão?')) {
      await tentarSalvar(() => atualizarListaDoUsuario(user.uid, 'cartoes', (lista) => lista.filter(c => c.id !== id)));
    }
  };

  const salvarBanco = async (e) => {
    e.preventDefault();
    if (!bancoForm.nome || !user) return;
    const dados = {
      nome: bancoForm.nome.trim(),
      tipo: bancoForm.tipo,
      saldoInicial: Number(bancoForm.saldoInicial || 0)
    };
    const idEdicao = bancoForm.id;
    const novoId = String(Date.now());
    const salvou = await tentarSalvar(() =>
      atualizarListaDoUsuario(user.uid, 'bancos', (lista) =>
        idEdicao
          ? lista.map(b => (b.id === idEdicao ? { ...b, ...dados, id: b.id } : b))
          : [...lista, { ...dados, id: novoId }]
      )
    );
    if (!salvou) return;
    setBancoForm({ id: null, nome: '', tipo: 'Conta Corrente / Débito', saldoInicial: '' });
  };

  const editarBanco = (b) => setBancoForm({ ...b });
  const excluirBanco = async (id) => {
    if (window.confirm('Deseja remover esta conta bancária?')) {
      await tentarSalvar(() => atualizarListaDoUsuario(user.uid, 'bancos', (lista) => lista.filter(b => b.id !== id)));
    }
  };

  // ===== Cadastro guiado (primeiro acesso) =====
  const criarBancoRapido = async ({ nome, tipo, saldoInicial }) => {
    if (!user) return;
    const novo = { id: String(Date.now()), nome, tipo, saldoInicial };
    await atualizarListaDoUsuario(user.uid, 'bancos', (lista) => [...lista, novo]);
  };

  const criarCartaoRapido = async ({ nome, banco, limite, diaFechamento, diaVencimento }) => {
    if (!user) return;
    const novo = { id: String(Date.now()), nome, banco, limite, diaFechamento, diaVencimento };
    await atualizarListaDoUsuario(user.uid, 'cartoes', (lista) => [...lista, novo]);
  };

  const concluirOnboarding = async (irParaWhatsapp = false) => {
    setOnboardingAtivo(false);
    setOnboardingConcluido(true);
    if (irParaWhatsapp) setAbaAtiva('whatsapp');
    try {
      if (user) await setDoc(doc(db, 'users', user.uid), { onboarding_concluido: true }, { merge: true });
    } catch (e) {
      console.error('Erro ao salvar o fim do cadastro guiado:', e);
    }
  };

  const realizarTransferenciaEntreContas = async (e) => {
    e.preventDefault();
    const valorNum = parseFloat(formTransferencia.valor);
    if (!valorNum || valorNum <= 0 || formTransferencia.bancoOrigem === formTransferencia.bancoDestino) {
      return alert('Selecione bancos diferentes e um valor válido.');
    }
    const salvou = await tentarSalvar(() => gravarTransferencia(formTransferencia.bancoOrigem, formTransferencia.bancoDestino, valorNum));
    if (!salvou) return;
    setFormTransferencia({ ...formTransferencia, valor: '' });
    alert('Transferência realizada com sucesso!');
  };

  // Grava a transferência: saída numa conta e entrada na outra (fora dos gastos e receitas do mês)
  const gravarTransferencia = async (origem, destino, valorNum) => {
    const batch = writeBatch(db);
    const refSaida = doc(collection(db, 'users', user.uid, 'transacoes'));
    const refEntrada = doc(collection(db, 'users', user.uid, 'transacoes'));

    batch.set(refSaida, {
      descricao: `Transferência para ${destino}`,
      valor: valorNum,
      tipo: 'DESPESA',
      metodo: 'TRANSFERENCIA',
      banco_nome: origem,
      categoria: 'Outros',
      subcategoria: 'Transferência',
      pago: true,
      data_vencimento: hojeIso,
      anoMes: hojeIso.slice(0, 7), // mês de hoje (data real da transferência), não o mês aberto na tela
      criadoEm: serverTimestamp()
    });

    batch.set(refEntrada, {
      descricao: `Transferência de ${origem}`,
      valor: valorNum,
      tipo: 'RECEITA',
      metodo: 'TRANSFERENCIA',
      banco_nome: destino,
      categoria: 'Receita',
      subcategoria: 'Transferência',
      pago: true,
      data_vencimento: hojeIso,
      anoMes: hojeIso.slice(0, 7),
      criadoEm: serverTimestamp()
    });

    await batch.commit();
  };

  const lancarContaAgendada = async (e) => {
    e.preventDefault();
    if (!formAgendamento.descricao || !formAgendamento.valor || !user) return;
    const anoMesVenc = formAgendamento.data_vencimento.slice(0, 7);

    await addDoc(collection(db, 'users', user.uid, 'transacoes'), {
      descricao: formAgendamento.descricao.trim(),
      valor: parseFloat(formAgendamento.valor),
      tipo: formAgendamento.tipo,
      metodo: 'BOLETO / AGENDADO',
      categoria: formAgendamento.categoria,
      subcategoria: formAgendamento.subcategoria || 'Geral',
      pago: false,
      data_vencimento: formAgendamento.data_vencimento,
      anoMes: anoMesVenc,
      criadoEm: serverTimestamp()
    });

    setFormAgendamento({ ...formAgendamento, descricao: '', valor: '' });
  };

  const clicarDarBaixaConta = async (t) => {
    if (t.pago) {
      await updateDoc(doc(db, 'users', user.uid, 'transacoes', t.id), { pago: false });
    } else {
      setModalBaixaConta({
        transacao: t,
        metodoEscolhido: 'PIX',
        bancoEscolhido: bancos[0]?.nome || 'Itaú'
      });
    }
  };

  const confirmarBaixaContaModal = async (e) => {
    e.preventDefault();
    if (!modalBaixaConta || !user) return;
    await updateDoc(doc(db, 'users', user.uid, 'transacoes', modalBaixaConta.transacao.id), {
      pago: true,
      metodo: modalBaixaConta.metodoEscolhido,
      banco_nome: modalBaixaConta.bancoEscolhido
    });
    setModalBaixaConta(null);
  };

  const recalcularFaturasBanco = async () => {
    if (!user) return;

    const mudancas = [];

    transacoes.forEach(t => {
      // Só compras no crédito cuja fatura ainda não foi paga (faturas pagas ficam intactas)
      if (t.metodo !== 'CREDITO' || !t.cartao_nome || t.fatura_paga) return;

      const cartao = cartoes.find(
        c => c.nome?.trim().toLowerCase() === t.cartao_nome.trim().toLowerCase()
      );
      if (!cartao) return;

      // Data da compra: usa data_compra; nos lançamentos antigos (sem esse campo) usa a data de criação
      let dataCompra = t.data_compra;
      if (!dataCompra) {
        const dt = t.criadoEm?.toDate ? t.criadoEm.toDate() : null;
        if (!dt) return;
        dataCompra = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
      }

      const calc = calcularDataFaturaCartao(
        dataCompra,
        cartao.diaFechamento || 5,
        cartao.diaVencimento || 12,
        Number(t.parcela_atual || 1)
      );

      if (calc.anoMes !== t.anoMes || calc.dataVencimento !== t.data_vencimento) {
        mudancas.push({ t, dataCompra, calc });
      }
    });

    if (mudancas.length === 0) {
      return alert('Nenhum lançamento de cartão precisa de ajuste (faturas já pagas não são alteradas).');
    }

    const exemplos = mudancas
      .slice(0, 6)
      .map(m => `• ${m.t.descricao} (compra em ${formatarDataBR(m.dataCompra)}): fatura ${m.t.anoMes} → ${m.calc.anoMes}`)
      .join('\n');

    const confirmou = window.confirm(
      `${mudancas.length} lançamento(s) de cartão vão mudar de fatura:\n\n${exemplos}${mudancas.length > 6 ? '\n...' : ''}\n\nDeseja aplicar?`
    );
    if (!confirmou) return;

    for (let i = 0; i < mudancas.length; i += 400) {
      const batch = writeBatch(db);
      mudancas.slice(i, i + 400).forEach(({ t, dataCompra, calc }) => {
        batch.update(doc(db, 'users', user.uid, 'transacoes', t.id), {
          data_compra: dataCompra,
          anoMes: calc.anoMes,
          data_vencimento: calc.dataVencimento
        });
      });
      await batch.commit();
    }

    alert(`${mudancas.length} lançamento(s) de cartão atualizados com o ciclo de fechamento!`);
  };

  const adicionarContaFixa = async (e) => {
    e.preventDefault();
    if (!fixaNome || !fixaValor || !fixaDia || !user) return;
    const recorrencia = fixaTipo === 'RECEITA' && fixaRecorrencia === 'CREDITO' ? 'LEMBRETE' : fixaRecorrencia;
    const precisaConta = recorrencia === 'DEBITO_AUTOMATICO' || recorrencia === 'CREDITO';
    const conta = precisaConta
      ? (fixaConta || (recorrencia === 'CREDITO' ? cartoes[0]?.nome : bancos[0]?.nome) || '')
      : '';
    if (precisaConta && !conta) {
      return alert(recorrencia === 'CREDITO' ? 'Cadastre um cartão antes de usar a cobrança no cartão.' : 'Cadastre uma conta bancária antes de usar o débito automático.');
    }
    const totalParcelas = Number(fixaParcelas);
    const parcelaInicial = Number(fixaParcelaInicial || 1);
    if (fixaParcelada) {
      if (!Number.isInteger(totalParcelas) || totalParcelas < 2) return alert('Informe em quantas parcelas (2 ou mais).');
      if (!Number.isInteger(parcelaInicial) || parcelaInicial < 1 || parcelaInicial > totalParcelas) {
        return alert(`A próxima parcela precisa ser um número de 1 a ${totalParcelas}.`);
      }
    }
    const nova = {
      id: String(Date.now()),
      nome: fixaNome.trim(),
      valorPadrao: parseFloat(fixaValor),
      diaVencimento: Number(fixaDia),
      tipo: fixaTipo,
      recorrencia,
      conta,
      categoria: fixaCategoria || (fixaTipo === 'RECEITA' ? 'Receita' : 'Contas'),
      subcategoria: 'Geral',
      ...(fixaParcelada ? { parcelas_total: totalParcelas, parcela_inicial: parcelaInicial, mes_inicial: fixaMesEfetivo } : {})
    };
    const salvouFixa = await tentarSalvar(() =>
      atualizarListaDoUsuario(user.uid, 'contas_fixas', (lista) => [...lista, nova])
    );
    if (!salvouFixa) return;
    setFixaNome('');
    setFixaValor('');
    setFixaDia('');
    setFixaParcelada(false);
    setFixaParcelas('');
    setFixaParcelaInicial('1');
    setFixaMesInicial('');
  };

  // Texto curto de como a conta fixa é lançada (mostrado na lista)
  const descreverRecorrencia = (cf) => {
    const receita = cf.tipo === 'RECEITA';
    switch (cf.recorrencia) {
      case 'A_PAGAR': return receita ? 'Lança "a receber" no início do mês' : 'Lança "a pagar" no início do mês';
      case 'DEBITO_AUTOMATICO': return receita ? `Cai sozinho no ${cf.conta} no dia` : `Débito automático no ${cf.conta}`;
      case 'CREDITO': return `Cobrado no cartão ${cf.conta}`;
      default: return 'Só lembrete (não lança)';
    }
  };

  // ===== Metas e cofrinhos (mesmo campo "metas" que o robô do WhatsApp usa) =====
  const criarMeta = async (e) => {
    e.preventDefault();
    const valorAlvo = parseFloat(String(metaForm.valorAlvo).replace(',', '.'));
    if (!metaForm.nome.trim() || !valorAlvo || valorAlvo <= 0 || !user) return alert('Informe o nome e o valor da meta.');
    const nova = {
      id: `meta_${Date.now()}`,
      nome: metaForm.nome.trim(),
      valorAlvo,
      guardado: 0,
      prazo: metaForm.prazo || null,
      criadoEm: hojeIso
    };
    const salvou = await tentarSalvar(() => atualizarListaDoUsuario(user.uid, 'metas', (lista) => [...lista, nova]));
    if (salvou) setMetaForm({ nome: '', valorAlvo: '', prazo: '' });
  };

  const movimentarMeta = async (meta, sinal) => {
    const texto = window.prompt(sinal > 0 ? `Quanto você guardou em "${meta.nome}"?` : `Quanto você retirou de "${meta.nome}"?`);
    if (texto === null) return;
    const valor = parseFloat(String(texto).replace(/\./g, '').replace(',', '.'));
    if (!valor || valor <= 0) return alert('Valor inválido.');
    if (sinal < 0 && valor > Number(meta.guardado || 0)) return alert(`Essa meta só tem R$ ${Number(meta.guardado || 0).toFixed(2)} guardados.`);
    await tentarSalvar(() => atualizarListaDoUsuario(user.uid, 'metas', (lista) =>
      lista.map(m => (m.id === meta.id ? { ...m, guardado: Math.round((Number(m.guardado || 0) + sinal * valor) * 100) / 100 } : m))
    ));
  };

  const excluirMeta = async (meta) => {
    if (!window.confirm(`Excluir a meta "${meta.nome}"?`)) return;
    await tentarSalvar(() => atualizarListaDoUsuario(user.uid, 'metas', (lista) => lista.filter(m => m.id !== meta.id)));
  };

  // Quanto guardar por mês para bater a meta no prazo (meses inteiros até o prazo, no mínimo 1)
  const guardarPorMes = (meta) => {
    const falta = Number(meta.valorAlvo || 0) - Number(meta.guardado || 0);
    if (!meta.prazo || falta <= 0 || meta.prazo < hojeIso) return null;
    const [a1, m1] = hojeIso.split('-').map(Number);
    const [a2, m2] = meta.prazo.split('-').map(Number);
    return falta / Math.max(1, (a2 - a1) * 12 + (m2 - m1));
  };

  const excluirContaFixa = (id) =>
    tentarSalvar(() => atualizarListaDoUsuario(user.uid, 'contas_fixas', (lista) => lista.filter(cf => cf.id !== id)));

// ============================================================================
// ==================== FIM PARTE 2 DE 4 ======================================
// ============================================================================
// ============================================================================
// ==================== INÍCIO PARTE 3 DE 4: FATURAS, EDIÇÃO E SIMULADOR ======
// ============================================================================

  const pagarContaFixaRapido = async (conta) => {
    const diaStr = String(conta.diaVencimento || 10).padStart(2, '0');
    const parcela = parcelaDaContaFixa(conta, filtroMesAno);
    await addDoc(collection(db, 'users', user.uid, 'transacoes'), {
      descricao: parcela ? `${conta.nome} (${parcela.numero}/${parcela.total})` : conta.nome,
      valor: Number(conta.valorPadrao || 0),
      tipo: conta.tipo === 'RECEITA' ? 'RECEITA' : 'DESPESA',
      metodo: 'PIX',
      banco_nome: (conta.recorrencia === 'DEBITO_AUTOMATICO' && conta.conta) || bancos[0]?.nome || 'Itaú',
      categoria: conta.categoria || (conta.tipo === 'RECEITA' ? 'Receita' : 'Contas'),
      subcategoria: conta.subcategoria || 'Geral',
      pago: true,
      data_vencimento: `${filtroMesAno}-${diaStr}`,
      anoMes: filtroMesAno,
      conta_fixa_id: conta.id,
      mensagem_original: `Baixa de conta fixa recorrente: ${conta.nome}`,
      criadoEm: serverTimestamp()
    });
  };

  const lancarCompraCartaoManual = async (e) => {
    e.preventDefault();
    if (!novaCompraCartao.descricao || !novaCompraCartao.valorTotal || !user) return;

    const parcelasTotal = Math.max(parseInt(novaCompraCartao.parcelas) || 1, 1);
    const valorTotal = parseFloat(novaCompraCartao.valorTotal);
    const valorParcela = Number((valorTotal / parcelasTotal).toFixed(2));
    const [anoBase, mesBase] = filtroMesAno.split('-').map(Number);
    const grupoId = `compra_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const isCredito = novaCompraCartao.metodo === 'CREDITO';
    
    const cartaoObj = isCredito ? cartoes.find(c => c.nome === novaCompraCartao.cartaoNome) : null;
    const diaFech = cartaoObj ? (cartaoObj.diaFechamento || 5) : 5;
    const diaVenc = cartaoObj ? (cartaoObj.diaVencimento || 12) : 12;

    for (let i = 0; i < parcelasTotal; i++) {
      let anoMesItem = filtroMesAno;
      let dataVencItem = hojeIso;
      let statusPago = true;

      if (isCredito) {
         const fatura = calcularDataFaturaCartao(hojeIso, diaFech, diaVenc, i + 1);
         anoMesItem = fatura.anoMes;
         dataVencItem = fatura.dataVencimento;
      } else if (parcelasTotal > 1) {
        const dParc = new Date(anoBase, (mesBase - 1) + i, 15);
        anoMesItem = `${dParc.getFullYear()}-${String(dParc.getMonth() + 1).padStart(2, '0')}`;
        dataVencItem = `${anoMesItem}-15`;
        statusPago = (i === 0);
      }

      await addDoc(collection(db, 'users', user.uid, 'transacoes'), {
        descricao: parcelasTotal > 1 ? `${novaCompraCartao.descricao} (${i + 1}/${parcelasTotal})` : novaCompraCartao.descricao,
        valor: valorParcela,
        tipo: 'DESPESA',
        metodo: novaCompraCartao.metodo,
        cartao_nome: isCredito ? novaCompraCartao.cartaoNome : null,
        banco_nome: !isCredito ? novaCompraCartao.bancoNome : null,
        categoria: novaCompraCartao.categoria,
        subcategoria: novaCompraCartao.subcategoria || 'Geral',
        parcela_atual: i + 1,
        parcelas_total: parcelasTotal,
        grupo_id: parcelasTotal > 1 ? grupoId : null,
        fatura_paga: false,
        pago: isCredito ? true : statusPago, 
        data_compra: hojeIso,
        data_vencimento: dataVencItem,
        anoMes: anoMesItem,
        mensagem_original: `Lançamento manual parcelado`,
        criadoEm: serverTimestamp()
      });
    }

    setNovaCompraCartao({ ...novaCompraCartao, descricao: '', valorTotal: '', parcelas: '1', metodo: 'CREDITO' });
  };

  const abrirModalPagamentoFatura = (cartaoObj) => {
    if (cartaoObj.faturaMes <= 0) {
      return alert(`A fatura do cartão ${cartaoObj.nome} em ${filtroMesAno} já está zerada ou paga!`);
    }
    setModalPagarFatura({
      cartaoNome: cartaoObj.nome,
      valorFatura: cartaoObj.faturaMes,
      tipoPagamento: 'TOTAL',
      valorPago: cartaoObj.faturaMes.toFixed(2),
      bancoSaida: bancos[0]?.nome || 'Itaú'
    });
  };

  const confirmarPagamentoFatura = async (e) => {
    e.preventDefault();
    if (!modalPagarFatura || !user) return;

    const valorPagarNum = parseFloat(modalPagarFatura.valorPago);
    if (isNaN(valorPagarNum) || valorPagarNum <= 0) return alert('Informe um valor válido.');

    const { cartaoNome, tipoPagamento, bancoSaida } = modalPagarFatura;

    if (tipoPagamento === 'TOTAL' || valorPagarNum >= modalPagarFatura.valorFatura) {
      const comprasDaFatura = transacoesComCicloCorrigido.filter(
        t => t.anoMes === filtroMesAno && t.tipo === 'DESPESA' && t.cartao_nome?.toLowerCase() === cartaoNome.toLowerCase() && !t.fatura_paga
      );
      
      const batch = writeBatch(db);
      for (const item of comprasDaFatura) {
        const docRef = doc(db, 'users', user.uid, 'transacoes', item.id);
        batch.update(docRef, {
          fatura_paga: true,
          anoMes: item.anoMes || filtroMesAno,
          data_vencimento: item.data_vencimento || `${filtroMesAno}-12`
        });
      }
      await batch.commit();

      await addDoc(collection(db, 'users', user.uid, 'transacoes'), {
        descricao: `Pagamento Total Fatura Cartão ${cartaoNome}`,
        valor: modalPagarFatura.valorFatura,
        tipo: 'DESPESA',
        metodo: 'PAGAMENTO_FATURA',
        cartao_nome: null,
        banco_nome: bancoSaida,
        categoria: 'Contas',
        subcategoria: 'Fatura Cartão',
        pago: true,
        data_vencimento: hojeIso,
        anoMes: filtroMesAno,
        criadoEm: serverTimestamp()
      });
    } else {
      await addDoc(collection(db, 'users', user.uid, 'transacoes'), {
        descricao: `Abatimento Parcial na Fatura (${cartaoNome})`,
        valor: -Math.abs(valorPagarNum),
        tipo: 'DESPESA',
        metodo: 'CREDITO',
        cartao_nome: cartaoNome,
        categoria: 'Contas',
        subcategoria: 'Fatura Cartão',
        fatura_paga: false,
        pago: true,
        data_vencimento: hojeIso,
        anoMes: filtroMesAno,
        criadoEm: serverTimestamp()
      });

      await addDoc(collection(db, 'users', user.uid, 'transacoes'), {
        descricao: `Pagamento Parcial Fatura Cartão ${cartaoNome}`,
        valor: valorPagarNum,
        tipo: 'DESPESA',
        metodo: 'PAGAMENTO_FATURA',
        cartao_nome: null,
        banco_nome: bancoSaida,
        categoria: 'Contas',
        subcategoria: 'Fatura Cartão',
        pago: true,
        data_vencimento: hojeIso,
        anoMes: filtroMesAno,
        criadoEm: serverTimestamp()
      });
    }

    setModalPagarFatura(null);
  };

  // Parcelas do mesmo grupo a partir da parcela indicada. O filtro da parcela é feito aqui no site:
  // a consulta com grupo_id == e parcela_atual >= exigia um índice composto no Firestore e falhava sem ele.
  const buscarParcelasAPartirDe = async (grupoId, parcelaAtual) => {
    const snap = await getDocs(query(
      collection(db, 'users', user.uid, 'transacoes'),
      where('grupo_id', '==', grupoId)
    ));
    return snap.docs.filter(d => Number(d.data().parcela_atual || 0) >= Number(parcelaAtual || 0));
  };

  const iniciarEdicaoTransacao = (t) => {
    let dataCompra = t.data_compra;
    if (!dataCompra && t.metodo === 'CREDITO') {
      // Lançamentos antigos (ex.: vindos do WhatsApp) não têm data_compra: usa a data em que foram criados
      const dtCriacao = t.criadoEm?.toDate ? t.criadoEm.toDate() : null;
      dataCompra = dtCriacao
        ? `${dtCriacao.getFullYear()}-${String(dtCriacao.getMonth() + 1).padStart(2, '0')}-${String(dtCriacao.getDate()).padStart(2, '0')}`
        : hojeIso;
    }
    setTransacaoEditando({ ...t, data_compra: dataCompra });
    setAplicarFuturasEdicao(false);
  };

  const salvarEdicaoTransacao = async (e) => {
    e.preventDefault();
    if (!transacaoEditando || !user) return;

    const baseDescricao = transacaoEditando.descricao.replace(/\s\(\d+\/\d+\)$/, ''); 

    const salvou = await tentarSalvar(async () => {
    if (aplicarFuturasEdicao && transacaoEditando.grupo_id) {
      const batch = writeBatch(db);
      const snaps = await buscarParcelasAPartirDe(transacaoEditando.grupo_id, transacaoEditando.parcela_atual);
      snaps.forEach(documento => {
        const docData = documento.data();
        batch.update(documento.ref, {
          descricao: `${baseDescricao} (${docData.parcela_atual}/${docData.parcelas_total})`,
          valor: Number(transacaoEditando.valor),
          categoria: transacaoEditando.categoria,
          subcategoria: transacaoEditando.subcategoria || 'Geral',
          metodo: transacaoEditando.metodo,
          pago: Boolean(transacaoEditando.pago),
          banco_nome: transacaoEditando.banco_nome || null,
          cartao_nome: transacaoEditando.metodo === 'CREDITO' ? transacaoEditando.cartao_nome : null
        });
      });
      await batch.commit();
    } else {
      let dataVencNova = transacaoEditando.data_vencimento || hojeIso;
      let anoMesNovo = dataVencNova.slice(0, 7);
      const camposCredito = {};

      if (transacaoEditando.metodo === 'CREDITO') {
        // No crédito, a data editada é a DATA DA COMPRA: a fatura depende do dia de fechamento do cartão
        const cartaoEdit = cartoes.find(
          c => c.nome?.trim().toLowerCase() === (transacaoEditando.cartao_nome || '').trim().toLowerCase()
        );
        const dataCompraNova = transacaoEditando.data_compra || transacaoEditando.data_vencimento || hojeIso;
        if (cartaoEdit) {
          const fatura = calcularDataFaturaCartao(
            dataCompraNova,
            cartaoEdit.diaFechamento || 5,
            cartaoEdit.diaVencimento || 12,
            Number(transacaoEditando.parcela_atual || 1)
          );
          dataVencNova = fatura.dataVencimento;
          anoMesNovo = fatura.anoMes;
        }
        camposCredito.data_compra = dataCompraNova;
      }

      await updateDoc(doc(db, 'users', user.uid, 'transacoes', transacaoEditando.id), {
        descricao: transacaoEditando.descricao,
        valor: Number(transacaoEditando.valor),
        categoria: transacaoEditando.categoria,
        subcategoria: transacaoEditando.subcategoria || 'Geral',
        metodo: transacaoEditando.metodo,
        data_vencimento: dataVencNova,
        anoMes: anoMesNovo,
        ...camposCredito,
        pago: Boolean(transacaoEditando.pago),
        banco_nome: transacaoEditando.banco_nome || null,
        cartao_nome: transacaoEditando.metodo === 'CREDITO' ? transacaoEditando.cartao_nome : null
      });
    }
    });
    if (salvou) setTransacaoEditando(null);
  };

  const iniciarExclusaoTransacao = (t) => {
    if (t.grupo_id && t.parcelas_total > 1) {
      setTransacaoExcluindo(t);
      setAplicarFuturasExclusao(false);
    } else {
      if(window.confirm('Tem certeza que deseja excluir este lançamento?')) {
         deleteDoc(doc(db, 'users', user.uid, 'transacoes', t.id));
      }
    }
  };

  const confirmarExclusaoLote = async (e) => {
    e.preventDefault();
    if (!transacaoExcluindo || !user) return;
    
    const salvou = await tentarSalvar(async () => {
      if (aplicarFuturasExclusao && transacaoExcluindo.grupo_id) {
        const batch = writeBatch(db);
        const snaps = await buscarParcelasAPartirDe(transacaoExcluindo.grupo_id, transacaoExcluindo.parcela_atual);
        snaps.forEach(documento => {
          batch.delete(documento.ref);
        });
        await batch.commit();
      } else {
        await deleteDoc(doc(db, 'users', user.uid, 'transacoes', transacaoExcluindo.id));
      }
    });
    if (salvou) setTransacaoExcluindo(null);
  };

  const adicionarCategoria = async (e) => {
    e.preventDefault();
    if (!novaCatNome.trim() || !user) return;
    const catFormatada = novaCatNome.charAt(0).toUpperCase() + novaCatNome.slice(1).toLowerCase();
    if (categorias.includes(catFormatada)) return alert('Esta categoria já existe!');
    const novasCats = [...categorias, catFormatada];
    const novasSubs = { ...subcategorias, [catFormatada]: ['Geral'] };
    setCategorias(novasCats);
    setSubcategorias(novasSubs);
    setNovaCatNome('');
    await setDoc(doc(db, 'users', user.uid), { categorias: novasCats, subcategorias: novasSubs }, { merge: true });
  };

  const adicionarSubcategoria = async (e) => {
    e.preventDefault();
    if (!novaSubNome.trim() || !catSelecionadaParaSub || !user) return;
    const subFormatada = novaSubNome.charAt(0).toUpperCase() + novaSubNome.slice(1);
    const atuais = subcategorias[catSelecionadaParaSub] || [];
    if (atuais.includes(subFormatada)) return alert('Esta subcategoria já existe!');
    const novasSubs = { ...subcategorias, [catSelecionadaParaSub]: [...atuais, subFormatada] };
    setSubcategorias(novasSubs);
    setNovaSubNome('');
    await setDoc(doc(db, 'users', user.uid), { subcategorias: novasSubs }, { merge: true });
  };

  const definirOrcamento = async (e) => {
    e.preventDefault();
    if (!orcamentoCat || !orcamentoValor || !user) return;
    const novosOrcamentos = { ...orcamentos, [orcamentoCat]: Number(orcamentoValor) };
    setOrcamentos(novosOrcamentos);
    setOrcamentoValor('');
    await setDoc(doc(db, 'users', user.uid), { orcamentos: novosOrcamentos }, { merge: true });
  };

  const excluirCategoria = async (catParaExcluir) => {
    if (categorias.length <= 1) return alert('Mantenha pelo menos uma categoria.');
    const novasCats = categorias.filter(c => c !== catParaExcluir);
    setCategorias(novasCats);
    const novosOrcamentos = { ...orcamentos };
    delete novosOrcamentos[catParaExcluir];
    setOrcamentos(novosOrcamentos);
    await setDoc(doc(db, 'users', user.uid), { categorias: novasCats, orcamentos: novosOrcamentos }, { merge: true });
  };

  // ==========================================================================
  // INTERPRETAÇÃO NLP E SIMULADOR DO WHATSAPP
  // ==========================================================================
  const extrairDataTextoSimulador = (texto) => {
    const anoAtual = dataAtualObj.getFullYear();
    const mesAtual = dataAtualObj.getMonth() + 1;
    const matchData = texto.match(/\b(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?\b/);
    if (matchData) {
      const dia = String(matchData[1]).padStart(2, '0');
      const mes = String(matchData[2]).padStart(2, '0');
      let ano = matchData[3] ? String(matchData[3]) : String(anoAtual);
      if (ano.length === 2) ano = `20${ano}`;
      return { dataVencimento: `${ano}-${mes}-${dia}`, anoMes: `${ano}-${mes}`, trecho: matchData[0] };
    }
    const matchDia = texto.match(/(?:vence|vencimento|dia)\s+(\d{1,2})\b/i);
    if (matchDia) {
      const dia = String(matchDia[1]).padStart(2, '0');
      const mes = String(mesAtual).padStart(2, '0');
      return { dataVencimento: `${anoAtual}-${mes}-${dia}`, anoMes: `${anoAtual}-${mes}`, trecho: matchDia[0] };
    }
    return null;
  };

  const interpretarItemUnico = (trecho) => {
    const txtLower = trecho.toLowerCase();
    const infoVenc = extrairDataTextoSimulador(trecho);
    const isAgendado = Boolean(infoVenc) || /vence|vencimento|a pagar|a receber/i.test(txtLower);

    const trechoSemData = infoVenc ? trecho.replace(infoVenc.trecho, ' ') : trecho;
    const matchParcelas = trechoSemData.toLowerCase().match(/(\d+)\s*(?:x|vezes|parcelas)/);
    const parcelasTotal = matchParcelas ? parseInt(matchParcelas[1]) : 1;

    const textoSemParcela = matchParcelas ? trechoSemData.replace(matchParcelas[0], '') : trechoSemData;
    const matchValor = textoSemParcela.match(/(\d+\.\d{2}|\d+)/);
    if (!matchValor) return null;
    
    let valorTotal = parseFloat(matchValor[0]);
    if (isNaN(valorTotal) || valorTotal <= 0) return null;

    const valorParcela = parcelasTotal > 1 ? Number((valorTotal / parcelasTotal).toFixed(2)) : valorTotal;
    const isReceita = /recebi|ganhei|salário|salario|pix recebido|venda|cliente|a receber/i.test(txtLower);
    const tipo = isReceita ? 'RECEITA' : 'DESPESA';

    let metodo = null;
    let cartaoIdentificado = null;
    let bancoIdentificado = null;

    const txtNorm = normalizarTexto(txtLower);
    const falouCartao = /cartao|credito/.test(txtNorm);
    const falouPixOuDebito = /\b(pix|debito)\b/.test(txtNorm);

    // Cartão: pelo nome completo, ou por parte do nome quando a pessoa disse "cartão"/"crédito"
    // (assim "pix c6" não vira cartão)
    const achadoCartao = acharPorNome(txtNorm, cartoes, falouCartao);
    if (achadoCartao.item) {
      cartaoIdentificado = achadoCartao.item.nome;
      metodo = 'CREDITO';
    }

    if (metodo !== 'CREDITO') {
      // Banco: nome completo; ou parte do nome quando disse pix/débito ("pix c6" -> C6 Bank)
      let achadoBanco = acharPorNome(txtNorm, bancos, false);
      if (!achadoBanco.item && falouPixOuDebito) achadoBanco = acharPorNome(txtNorm, bancos, true);
      if (achadoBanco.item) {
        bancoIdentificado = achadoBanco.item.nome;
        if (!metodo) metodo = /\bdebito\b/.test(txtNorm) ? 'DEBITO' : 'PIX';
      }
    }

    if (!metodo) {
      if (/crédito|credito|cartão|cartao/i.test(txtLower)) {
        // Com vários cartões e nenhum identificado, deixa em branco: o sistema pergunta qual
        if (cartoes.length <= 1) {
          metodo = 'CREDITO';
          cartaoIdentificado = cartoes[0]?.nome || 'CREDITO';
        }
      } else if (/débito|debito/i.test(txtLower)) {
        metodo = 'DEBITO';
      } else if (/pix/i.test(txtLower)) {
        metodo = 'PIX';
      } else if (/dinheiro|espécie|especie/i.test(txtLower)) {
        metodo = 'DINHEIRO';
      } else if (isAgendado) {
        metodo = 'BOLETO / AGENDADO';
      } else if (isReceita) {
        metodo = 'PIX';
      }
    }

    const classif = classificarCategoriaLocal(trecho, isReceita, categorias, subcategorias);

    let descricao = textoSemParcela
      .replace(/fui no|fui na|comprei|gastei|paguei|recebi|ganhei|vence|vencimento|valor|dia|no cartão de credito|no cartão|no credito|no pix|no débito|no debito|credito|crédito|debito|débito|pix|dinheiro|reais|r\$|de |em |cart[ãa]o\s+[a-z]+/gi, ' ')
      .replace(matchValor[0], '')
      .replace(cartaoIdentificado ? new RegExp(cartaoIdentificado.split(' ')[0], 'gi') : '', '')
      .replace(bancoIdentificado ? new RegExp(bancoIdentificado, 'gi') : '', '')
      .replace(/\s+/g, ' ')
      .trim();

    if (cartaoIdentificado || bancoIdentificado) {
      // Tira da descrição as palavras do cartão/banco citados ("festinha c6" -> "festinha")
      const palavrasNome = new Set([...tokensDoNome(cartaoIdentificado || ''), ...tokensDoNome(bancoIdentificado || '')]);
      const semNomes = descricao
        .split(/\s+/)
        .filter(w => !palavrasNome.has(normalizarTexto(w).replace(/[^a-z0-9]/g, '')))
        .join(' ')
        .trim();
      if (semNomes) descricao = semNomes;
    }

    if (!descricao || descricao.length < 2) descricao = classif.subcategoria || classif.categoria || 'Gasto';
    descricao = descricao.charAt(0).toUpperCase() + descricao.slice(1);

    return {
      descricao,
      valorTotal,
      valorParcela,
      parcelasTotal,
      tipo,
      metodo,
      cartao_nome: cartaoIdentificado,
      banco_nome: bancoIdentificado,
      categoria: classif.categoria,
      subcategoria: classif.subcategoria,
      precisaPerguntarCategoria: !classif.reconhecida,
      precisaPerguntarData: Boolean(metodo && metodo !== 'CREDITO' && (parcelasTotal > 1 || isAgendado) && !infoVenc),
      pago: !isAgendado,
      data_compra: hojeIso,
      data_vencimento: infoVenc ? infoVenc.dataVencimento : hojeIso,
      anoMes: infoVenc ? infoVenc.anoMes : filtroMesAno
    };
  };

  const gravarItensSimulador = async (itens, textoOriginal) => {
    let resumoRespostas = [];

    for (const dados of itens) {
      const pTotal = dados.parcelasTotal || 1;
      const catFinal = dados.categoria || 'Outros';
      const subFinal = dados.subcategoria || 'Geral';
      const grupoId = `compra_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

      const isCredito = dados.metodo === 'CREDITO';
      const cartaoObj = isCredito ? cartoes.find(c => c.nome === dados.cartao_nome) : null;
      const diaFech = cartaoObj ? (cartaoObj.diaFechamento || 5) : 5;
      const diaVenc = cartaoObj ? (cartaoObj.diaVencimento || 12) : 12;

      const dataReferencia = new Date((dados.data_vencimento || hojeIso) + 'T12:00:00');
      let diaVencPix = dataReferencia.getDate();
      let mesVencPix = dataReferencia.getMonth();
      let anoVencPix = dataReferencia.getFullYear();

      const dataHojeLocal = new Date();
      if (dataReferencia < new Date(dataHojeLocal.getFullYear(), dataHojeLocal.getMonth(), dataHojeLocal.getDate()) && !isCredito) {
        mesVencPix += 1;
      }

      for (let i = 0; i < pTotal; i++) {
        let anoMesItem = dados.anoMes || filtroMesAno;
        let dataVencItem = dados.data_vencimento || hojeIso;

        if (isCredito) {
           const fatura = calcularDataFaturaCartao(dados.data_compra || hojeIso, diaFech, diaVenc, i + 1);
           anoMesItem = fatura.anoMes;
           dataVencItem = fatura.dataVencimento;
        } else if (pTotal > 1) {
          const dataParcela = new Date(anoVencPix, mesVencPix + i, Math.min(diaVencPix, new Date(anoVencPix, mesVencPix + i + 1, 0).getDate()));
          anoMesItem = `${dataParcela.getFullYear()}-${String(dataParcela.getMonth() + 1).padStart(2, '0')}`;
          dataVencItem = `${anoMesItem}-${String(dataParcela.getDate()).padStart(2, '0')}`;
        }
        
        let statusPago = dados.pago !== undefined ? dados.pago : true;
        if (pTotal > 1 && !isCredito) {
          statusPago = false; 
        }

        await addDoc(collection(db, 'users', user.uid, 'transacoes'), {
          descricao: pTotal > 1 ? `${dados.descricao} (${i + 1}/${pTotal})` : dados.descricao,
          valor: dados.valorParcela,
          tipo: dados.tipo,
          metodo: dados.metodo,
          cartao_nome: dados.cartao_nome,
          banco_nome: dados.banco_nome || null,
          categoria: catFinal,
          subcategoria: subFinal,
          parcela_atual: i + 1,
          parcelas_total: pTotal,
          grupo_id: pTotal > 1 ? grupoId : null,
          fatura_paga: false,
          pago: statusPago,
          data_compra: dados.data_compra || hojeIso,
          data_vencimento: dataVencItem,
          anoMes: anoMesItem,
          mensagem_original: textoOriginal,
          criadoEm: serverTimestamp()
        });
      }

      if (dados.pago === false || (pTotal > 1 && !isCredito)) {
        resumoRespostas.push(
          `📅 *Conta Agendada (${dados.tipo === 'RECEITA' ? 'A Receber' : 'A Vencer'})*\n• *${dados.descricao}* [${catFinal} > ${subFinal}] — R$ ${dados.valorParcela.toFixed(2)}\n• Primeiro Vencimento: *${diaVencPix}/${String(mesVencPix + 1).padStart(2, '0')}/${anoVencPix}*`
        );
      } else {
        const origem = isCredito ? `Cartão ${dados.cartao_nome}` : `${dados.metodo} (${dados.banco_nome || 'Geral'})`;
        resumoRespostas.push(
          `✅ *${dados.descricao}* [${catFinal} > ${subFinal}]: R$ ${dados.valorParcela.toFixed(2)} ${pTotal > 1 ? `(${pTotal}x)` : ''} • ${origem}`
        );
      }
    }

    return resumoRespostas;
  };

  const verificarPendenciasSimulador = async (itens, textoOriginal) => {
    const prontos = [];
    const pendentes = [];

    for (const item of itens) {
      const faltaMetodo = !item.metodo && item.pago !== false;
      const faltaBanco = (item.metodo === 'PIX' || item.metodo === 'DEBITO') && !item.banco_nome && item.pago !== false;
      const faltaCat = !item.categoria || item.precisaPerguntarCategoria;
      const faltaData = item.precisaPerguntarData && item.metodo !== 'CREDITO';

      if (!faltaMetodo && !faltaBanco && !faltaCat && !faltaData) prontos.push(item);
      else pendentes.push(item);
    }

    let msgs = [];
    if (prontos.length > 0) {
      const r = await gravarItensSimulador(prontos, textoOriginal);
      msgs.push(...r);
    }

    if (pendentes.length > 0) {
      const prim = pendentes[0];
      const listaStr = pendentes.map(i => `• *${i.descricao}* — R$ ${i.valorTotal.toFixed(2)}`).join('\n');

      if (!prim.metodo && prim.pago !== false) {
        setPendenteSimulador({ etapa: 'METODO', itens: pendentes, textoOriginal });
        msgs.push(`❓ *Qual foi a forma de pagamento?*\n${listaStr}\n\nResponda com: *Pix*, *Débito*, *Dinheiro* ou o cartão (*${cartoes.map(c => c.nome).join(', ')}*).`);
      } else if (prim.precisaPerguntarData && prim.metodo !== 'CREDITO') {
        setPendenteSimulador({ etapa: 'DATA', itens: pendentes, textoOriginal });
        msgs.push(`📅 *Qual a data do primeiro vencimento?*\n${listaStr}\n\nResponda com o dia (ex: *dia 20*) ou a data (ex: *20/11*).`);
      } else if ((prim.metodo === 'PIX' || prim.metodo === 'DEBITO') && !prim.banco_nome && prim.pago !== false) {
        setPendenteSimulador({ etapa: 'BANCO', itens: pendentes, textoOriginal });
        msgs.push(`🏦 *De qual conta bancária vai sair esse ${prim.metodo}?*\n${listaStr}\n\nResponda com: *${bancos.map(b => b.nome).join(' ou ')}*.`);
      } else {
        setPendenteSimulador({ etapa: 'CATEGORIA', itens: pendentes, textoOriginal });
        msgs.push(`📂 *Em qual Categoria e Subcategoria deseja lançar?*\n${listaStr}\n\nResponda por exemplo: *Mercado*, *Lazer*, *Transporte* ou *Contas*.`);
      }
    } else {
      setPendenteSimulador(null);
    }

    setHistoricoChat(prev => [...prev, { autor: 'bot', texto: msgs.join('\n\n') }]);
  };

  const handleEnviarWhatsApp = async (e) => {
    e.preventDefault();
    if (!msgWhats.trim() || !user) return;

    const textoUsuario = msgWhats.trim();
    const txtLower = textoUsuario.toLowerCase();
    setMsgWhats('');
    setHistoricoChat(prev => [...prev, { autor: 'user', texto: textoUsuario }]);
    setProcessando(true);

    try {
      if (/^(teste|ping|status)$/i.test(txtLower)) {
        setHistoricoChat(prev => [...prev, { 
          autor: 'bot', 
          texto: `🟢 *Conexão FinZap 100% Online!*\n• Status WhatsApp: *${whatsappStatus}*\n• Competência Ativa: *${filtroMesAno}*` 
        }]);
        setProcessando(false);
        return;
      }

      // Transferência entre contas: "transferi 4500 do C6 Bank para Aplicação C6" (mesma regra do robô do WhatsApp)
      const txtNormTransf = normalizarTexto(textoUsuario);
      const palavraDeTransferencia = /\b(transferir|transferencia|transferi|transf)\b/.test(txtNormTransf);
      if (palavraDeTransferencia || /\b(passei|movi|mandei)\b.*\b(para|pro|pra)\b/.test(txtNormTransf)) {
        const { valor, origem, destino } = interpretarTransferencia(textoUsuario, bancos);
        if (valor > 0 && (origem || destino || palavraDeTransferencia)) {
          let resposta;
          if (!origem || !destino || origem === destino) {
            resposta = `🔄 *Não reconheci as duas contas da transferência.*\nEscreva assim: *transferi ${valor} do ${bancos[0]?.nome || 'Banco A'} para ${bancos[1]?.nome || 'Banco B'}*\n\nSuas contas: ${bancos.map(b => b.nome).join(', ') || 'nenhuma conta cadastrada'}`;
          } else {
            await gravarTransferencia(origem, destino, valor);
            setPendenteSimulador(null); // uma transferência cancela qualquer pergunta que estivesse aberta
            resposta = `🔄 *Transferência de R$ ${valor.toFixed(2)} de ${origem} para ${destino} realizada!*`;
          }
          setHistoricoChat(prev => [...prev, { autor: 'bot', texto: resposta }]);
          setProcessando(false);
          return;
        }
      }

      if (pendenteSimulador && pendenteSimulador.itens) {
        let atualizados = [...pendenteSimulador.itens];

        if (pendenteSimulador.etapa === 'DATA') {
          const infoVenc = extrairDataTextoSimulador(textoUsuario) || extrairDataTextoSimulador(`dia ${textoUsuario.replace(/\D/g, '')}`);
          if (infoVenc && infoVenc.dataVencimento) {
            atualizados = atualizados.map(it => ({
              ...it,
              data_vencimento: infoVenc.dataVencimento,
              anoMes: infoVenc.anoMes,
              precisaPerguntarData: false
            }));
            await verificarPendenciasSimulador(atualizados, pendenteSimulador.textoOriginal);
            setProcessando(false);
            return;
          }
        } else if (pendenteSimulador.etapa === 'METODO') {
          let metodoResp = null;
          let cartaoResp = null;
          let bancoResp = null;

          // Aceita o nome completo ou parte dele ("cartão infiniti", "c6"), sem confundir com "pix c6"
          const txtNormResp = normalizarTexto(txtLower);
          const citouOutroMetodo = /\b(pix|debito|dinheiro)\b/.test(txtNormResp);
          const achadoCartaoResp = acharPorNome(txtNormResp, cartoes, !citouOutroMetodo || /cartao|credito/.test(txtNormResp));
          if (achadoCartaoResp.item) {
            metodoResp = 'CREDITO';
            cartaoResp = achadoCartaoResp.item.nome;
          }

          if (metodoResp !== 'CREDITO') {
            let achadoBancoResp = acharPorNome(txtNormResp, bancos, false);
            if (!achadoBancoResp.item) achadoBancoResp = acharPorNome(txtNormResp, bancos, true);
            if (achadoBancoResp.item) {
              bancoResp = achadoBancoResp.item.nome;
              if (!metodoResp) metodoResp = /\bdebito\b/.test(txtNormResp) ? 'DEBITO' : 'PIX';
            }
          }
          if (!metodoResp) {
            if (/crédito|credito|cartão|cartao/i.test(txtLower)) {
              if (cartoes.length <= 1) { metodoResp = 'CREDITO'; cartaoResp = cartoes[0]?.nome || 'CREDITO'; }
            }
            else if (/débito|debito/i.test(txtLower)) metodoResp = 'DEBITO';
            else if (/pix/i.test(txtLower)) metodoResp = 'PIX';
            else if (/dinheiro/i.test(txtLower)) metodoResp = 'DINHEIRO';
          }

          if (metodoResp) {
            atualizados = atualizados.map(it => ({
              ...it,
              metodo: metodoResp,
              cartao_nome: cartaoResp,
              banco_nome: bancoResp || it.banco_nome,
              precisaPerguntarData: metodoResp === 'CREDITO' ? false : (it.parcelasTotal > 1),
              pago: true
            }));
            await verificarPendenciasSimulador(atualizados, pendenteSimulador.textoOriginal);
            setProcessando(false);
            return;
          }

          // Resposta sem número que não deu para entender: pergunta de novo
          if (!/\d/.test(txtLower)) {
            setHistoricoChat(prev => [...prev, {
              autor: 'bot',
              texto: `🤔 Não entendi a forma de pagamento. Responda com *Pix*, *Débito*, *Dinheiro* ou o nome do cartão (*${cartoes.map(c => c.nome).join(', ')}*).`
            }]);
            setProcessando(false);
            return;
          }
        } else if (pendenteSimulador.etapa === 'BANCO') {
          // Reconhece o banco por parte do nome ("c6"); com um banco só, é ele; com vários e sem acertar, pergunta de novo
          const bEnc = acharPorNome(txtLower, bancos, true).item || (bancos.length === 1 ? bancos[0] : null);
          if (bEnc) {
            atualizados = atualizados.map(it => ({ ...it, banco_nome: bEnc.nome }));
            await verificarPendenciasSimulador(atualizados, pendenteSimulador.textoOriginal);
            setProcessando(false);
            return;
          }
          if (bancos.length > 1 && !/\d/.test(txtLower)) {
            setHistoricoChat(prev => [...prev, {
              autor: 'bot',
              texto: `🤔 Não reconheci o banco. Responda com: *${bancos.map(b => b.nome).join(', ')}*.`
            }]);
            setProcessando(false);
            return;
          }
        } else if (pendenteSimulador.etapa === 'CATEGORIA') {
          const cl = classificarCategoriaLocal(textoUsuario, false, categorias, subcategorias);
          atualizados = atualizados.map(it => ({
            ...it,
            categoria: cl.categoria || textoUsuario,
            subcategoria: cl.subcategoria || 'Geral',
            precisaPerguntarCategoria: false
          }));
          await verificarPendenciasSimulador(atualizados, pendenteSimulador.textoOriginal);
          setProcessando(false);
          return;
        }
        setPendenteSimulador(null);
      }

      if (/^(apagar|excluir|deletar|desfazer)/i.test(txtLower)) {
        if (transacoes.length === 0) {
          setHistoricoChat(prev => [...prev, { autor: 'bot', texto: '⚠️ Nenhum lançamento para apagar.' }]);
          setProcessando(false);
          return;
        }
        const ultima = transacoes[0];
        await deleteDoc(doc(db, 'users', user.uid, 'transacoes', ultima.id));
        setHistoricoChat(prev => [...prev, { 
          autor: 'bot', 
          texto: `🗑️ *Removido:* ${ultima.descricao} (R$ ${Number(ultima.valor).toFixed(2)})` 
        }]);
        setProcessando(false);
        return;
      }

      if (/proxima|proximas|5 dias/i.test(txtLower) && /conta|vencimento|vencer/i.test(txtLower)) {
        const hojeZero = new Date(hojeIso + 'T00:00:00');
        const limite5 = new Date(hojeZero.getTime() + 5 * 24 * 60 * 60 * 1000);
        const prox = transacoesComCicloCorrigido.filter(t => {
          if (t.pago !== false || !t.data_vencimento) return false;
          const dt = new Date(t.data_vencimento + 'T00:00:00');
          return dt <= limite5;
        });

        if (prox.length === 0) {
          setHistoricoChat(prev => [...prev, { autor: 'bot', texto: '⏳ *Contas Próximas (Até 5 dias)*\n\n🎉 Nenhuma conta em aberto vencendo nos próximos 5 dias!' }]);
        } else {
          const linhas = prox.map(t => `• *${t.descricao}*: R$ ${Number(t.valor).toFixed(2)} (Vence: ${formatarDataBR(t.data_vencimento)})`).join('\n');
          setHistoricoChat(prev => [...prev, { autor: 'bot', texto: `⏳ *Contas Próximas do Vencimento (5 dias)*\n\n${linhas}` }]);
        }
        setProcessando(false);
        return;
      }

      if (/contas a vencer|contas em aberto|o que vence/i.test(txtLower)) {
        const abertas = transacoesComCicloCorrigido.filter(t => t.anoMes === filtroMesAno && t.pago === false);
        if (abertas.length === 0) {
          setHistoricoChat(prev => [...prev, { autor: 'bot', texto: `📅 *Contas a Vencer (${filtroMesAno})*\n\n✅ Nenhuma conta em aberto neste mês!` }]);
        } else {
          const totalAb = abertas.reduce((a, b) => a + Number(b.valor || 0), 0);
          const linhas = abertas.map(t => `• *${t.descricao}*: R$ ${Number(t.valor).toFixed(2)} — Vence: *${formatarDataBR(t.data_vencimento)}*`).join('\n');
          setHistoricoChat(prev => [...prev, { autor: 'bot', texto: `📅 *Contas em Aberto (${filtroMesAno})*\n\n${linhas}\n\n📌 *Total em aberto:* R$ ${totalAb.toFixed(2)}` }]);
        }
        setProcessando(false);
        return;
      }

      const textoNormalizado = textoUsuario.replace(/(\d+),(\d{2})/g, '$1.$2');
      const partes = textoNormalizado.split(/(?:,|\s+e\s+|\s*;\s*|\n+)/i).map(p => p.trim()).filter(Boolean);
      const itensExtraidos = partes.map(interpretarItemUnico).filter(Boolean);

      if (itensExtraidos.length === 0) {
        setHistoricoChat(prev => [...prev, { 
          autor: 'bot', 
          texto: '🤔 Não identifiquei valores. Tente:\n• "comprei maçã 5,00 no débito"\n• "comprei lanche 35,00"\n• "teste"' 
        }]);
        setProcessando(false);
        return;
      }

      await verificarPendenciasSimulador(itensExtraidos, textoUsuario);

    } catch (error) {
      console.error(error);
    } finally {
      setProcessando(false);
    }
  };

  const exportarParaExcel = () => {
    if (listaMovimentacaoExtrato.length === 0) return alert('Não há dados para exportar.');
    const cabecalho = 'Data,Descrição,Categoria,Subcategoria,Valor,Tipo,Método/Origem,Status\n';
    const linhas = listaMovimentacaoExtrato.map(t => {
      const origem = t.isLinhaFatura ? 'FATURA MENSAL' : t.cartao_nome ? `Cartão ${t.cartao_nome}` : t.banco_nome || t.metodo || '';
      return `${formatarDataBR(t.data_vencimento)},"${t.descricao}","${t.categoria}","${t.subcategoria || ''}",${t.valor},${t.tipo},"${origem}",${t.pago ? 'Pago' : 'Aberto'}`;
    }).join('\n');
    const blob = new Blob([cabecalho + linhas], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Extrato_FinZap_${filtroMesAno}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const assinarPlanoPro = async () => {
    setGerandoPix(true);
    try {
      const res = await chamarApi('/asaas/gerar-cobranca');
      const data = await res.json();
      if (data.invoiceUrl) setLinkPagamentoAsaas(data.invoiceUrl);
    } catch (e) { alert('Erro ao conectar com o sistema de pagamentos.'); } finally { setGerandoPix(false); }
  };

// ============================================================================
// ==================== FIM PARTE 3 DE 4 ======================================
// ============================================================================
// ============================================================================
// ==================== SINCRONIZAÇÃO FIRESTORE (users/{user.uid}) ============
// ============================================================================


// ============================================================================
// ==================== INÍCIO PARTE 4 DE 4: CÁLCULOS E INTERFACE JSX =========
// ============================================================================

  if (carregandoAuth) {
    return (
      <div className="min-h-screen bg-slate-950 text-emerald-400 flex items-center justify-center font-medium">
        <div className="flex items-center gap-3 animate-pulse">
          <Wallet className="w-6 h-6 animate-spin" /> Carregando FinZap SaaS...
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-4">
        <div className="bg-slate-900/80 backdrop-blur-xl border border-slate-800 p-8 rounded-3xl w-full max-w-md shadow-2xl shadow-emerald-500/5">
          <div className="text-center mb-8">
            <div className="w-14 h-14 bg-gradient-to-tr from-emerald-500 to-teal-400 rounded-2xl flex items-center justify-center mx-auto text-slate-950 shadow-lg shadow-emerald-500/20 mb-4">
              <Wallet className="w-7 h-7" />
            </div>
            <h1 className="text-2xl font-bold tracking-tight">FinZap SaaS</h1>
            <p className="text-xs text-slate-400 mt-1">Gestão financeira inteligente via WhatsApp</p>
          </div>

          {erroAuth && (
            <div className="mb-4 p-3 bg-rose-500/10 border border-rose-500/20 rounded-xl text-rose-400 text-xs text-center font-medium">
              {erroAuth}
            </div>
          )}
          {avisoAuth && (
            <div className="mb-4 p-3 bg-emerald-500/10 border border-emerald-500/20 rounded-xl text-emerald-400 text-xs text-center font-medium">
              {avisoAuth}
            </div>
          )}

          <form onSubmit={handleAuthSubmit} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1.5">E-mail</label>
              <input 
                type="email" required placeholder="seu@email.com" value={emailInput} onChange={e => setEmailInput(e.target.value)} 
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-4 py-3 text-sm text-slate-200 focus:outline-none focus:border-emerald-500 transition"
              />
            </div>
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="block text-xs font-medium text-slate-400">Senha</label>
                {isLoginMode && (
                  <button type="button" onClick={enviarRedefinicaoSenha} disabled={enviandoRedefinicao} className="text-[11px] text-emerald-400 hover:text-emerald-300 hover:underline font-medium disabled:opacity-60">
                    {enviandoRedefinicao ? 'Enviando...' : 'Esqueci minha senha'}
                  </button>
                )}
              </div>
              <input
                type="password" required placeholder="••••••••" value={senhaInput} onChange={e => setSenhaInput(e.target.value)}
                minLength={isLoginMode ? undefined : 6}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-4 py-3 text-sm text-slate-200 focus:outline-none focus:border-emerald-500 transition"
              />
              {!isLoginMode && <p className="text-[11px] text-slate-500 mt-1">Mínimo de 6 caracteres.</p>}
            </div>
            <button type="submit" className="w-full bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold py-3.5 rounded-xl text-sm transition shadow-lg shadow-emerald-500/20">
              {isLoginMode ? 'Acessar Painel' : 'Criar Conta Gratuita'}
            </button>
          </form>

          {!isLoginMode && (
            <p className="mt-3 text-[11px] text-slate-500 text-center leading-relaxed">
              Ao criar a conta, você concorda com os{' '}
              <a href="/termos.html" target="_blank" rel="noreferrer" className="text-emerald-400 hover:underline">Termos de Uso</a> e a{' '}
              <a href="/privacidade.html" target="_blank" rel="noreferrer" className="text-emerald-400 hover:underline">Política de Privacidade</a>.
            </p>
          )}

          <button onClick={() => { setIsLoginMode(!isLoginMode); setErroAuth(''); setAvisoAuth(''); }} className="mt-6 text-xs text-emerald-400 hover:text-emerald-300 w-full text-center block transition font-medium">
            {isLoginMode ? 'Não tem uma conta? Cadastre-se' : 'Já tem uma conta? Faça login'}
          </button>
          <div className="mt-5 pt-4 border-t border-slate-800/80"><LinksLegais comSuporte emailUsuario={emailInput.trim()} /></div>
        </div>
      </div>
    );
  }

  if (!isMaster) {
    if (statusAssinatura === 'VERIFICANDO') {
      if (erroIniciarConta) {
        return (
          <div className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-4">
            <div className="bg-slate-900/80 border border-slate-800 p-8 rounded-3xl w-full max-w-md text-center space-y-4">
              <p className="text-sm font-semibold text-rose-400">Não foi possível preparar sua conta agora.</p>
              <p className="text-xs text-slate-400">{erroIniciarConta}</p>
              <button
                onClick={iniciarConta}
                disabled={iniciandoConta}
                className="w-full bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold py-3 rounded-xl text-sm transition disabled:opacity-60"
              >
                {iniciandoConta ? 'Tentando...' : 'Tentar de novo'}
              </button>
              <button onClick={handleLogout} className="text-xs text-rose-400 hover:underline">Sair da conta</button>
            </div>
          </div>
        );
      }
      return <div className="min-h-screen bg-slate-950 flex items-center justify-center text-emerald-400 font-medium">Verificando licença...</div>;
    }

    if (statusAssinatura === 'INATIVO' || statusAssinatura === 'EXPIRADO') {
      return (
        <div className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-4">
          <div className="bg-slate-900/80 backdrop-blur-xl border border-slate-800 p-8 rounded-3xl w-full max-w-lg shadow-2xl text-center">
            <div className="w-16 h-16 bg-emerald-500/10 text-emerald-400 rounded-2xl flex items-center justify-center mx-auto mb-6"><Sparkles className="w-8 h-8" /></div>
            <h2 className="text-2xl font-bold mb-2">Desbloqueie o FinZap Pro</h2>
            <p className="text-sm text-slate-400 mb-8">Sua conta está inativa. Assine agora para ter acesso ao robô do WhatsApp, painel completo e IA.</p>
            <div className="bg-slate-950 border border-emerald-500/30 rounded-2xl p-6 mb-8 text-left space-y-4">
              <div className="flex items-center gap-3 text-sm"><CheckCircle2 className="w-5 h-5 text-emerald-400" /> Lançamentos no WhatsApp IA</div>
              <div className="flex items-center gap-3 text-sm"><CheckCircle2 className="w-5 h-5 text-emerald-400" /> Alertas automáticos de Vencimento</div>
              <div className="flex items-center gap-3 text-sm"><CheckCircle2 className="w-5 h-5 text-emerald-400" /> Gestão ilimitada de Cartões e Bancos</div>
              <div className="mt-4 pt-4 border-t border-slate-800 text-center"><strong className="text-2xl text-emerald-400">R$ 49,90</strong><span className="text-xs text-slate-500"> /mês</span></div>
            </div>
            {linkPagamentoAsaas ? (
              <div className="space-y-4">
                <p className="text-sm font-semibold text-amber-400">Fatura gerada!</p>
                <a href={linkPagamentoAsaas} target="_blank" rel="noreferrer" className="block w-full bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold py-3.5 rounded-xl transition">Pagar com PIX Agora</a>
                <p className="text-xs text-slate-500 mt-2">Acesso liberado automaticamente após o pagamento.</p>
              </div>
            ) : <button onClick={assinarPlanoPro} disabled={gerandoPix} className="w-full bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold py-3.5 rounded-xl flex items-center justify-center gap-2 transition">{gerandoPix ? <RefreshCw className="w-5 h-5 animate-spin" /> : 'Assinar com PIX'}</button>}
            <button onClick={handleLogout} className="mt-6 text-xs text-rose-400 hover:underline">Sair da conta</button>
            <div className="mt-4"><LinksLegais comSuporte emailUsuario={user?.email} /></div>
            <div className="mt-3">{botaoExcluirConta}</div>
          </div>
          {janelaExcluirConta}
        </div>
      );
    }
  }

  // ==========================================================================
  // CÁLCULOS GERAIS E CONSOLIDAÇÃO DE FATURAS POR DATA DE VENCIMENTO
  // ==========================================================================
  const transacoesComCicloCorrigido = transacoes.map(t => {
    const ciclo = obterCicloFaturaReal(t, cartoes, mesAtualStr);
    return {
      ...t,
      anoMes: ciclo.anoMes || mesAtualStr,
      data_vencimento: ciclo.data_vencimento || `${mesAtualStr}-10`
    };
  });

  const transacoesFiltradas = transacoesComCicloCorrigido.filter(t => t.anoMes === filtroMesAno);
  
  const totalReceitas = transacoesFiltradas
    .filter(t => t.tipo === 'RECEITA' && t.pago !== false && t.metodo !== 'TRANSFERENCIA')
    .reduce((acc, t) => acc + Number(t.valor || 0), 0);

  const totalDespesas = transacoesFiltradas
    .filter(t => t.tipo === 'DESPESA' && t.pago !== false && t.metodo !== 'PAGAMENTO_FATURA' && t.metodo !== 'TRANSFERENCIA' && !ehAbatimentoFatura(t))
    .reduce((acc, t) => acc + Number(t.valor || 0), 0);

  const saldoAtual = totalReceitas - totalDespesas;

  const [anoSel, mesSel] = filtroMesAno.split('-').map(Number);
  const totalDiasNoMes = new Date(anoSel, mesSel, 0).getDate();
  const isMesAtual = filtroMesAno === mesAtualStr;
  const diasDecorridos = isMesAtual ? Math.max(dataAtualObj.getDate(), 1) : totalDiasNoMes;
  const gastoMedioDiario = totalDespesas / diasDecorridos;
  const projecaoDespesasMes = isMesAtual ? gastoMedioDiario * totalDiasNoMes : totalDespesas;
  const projecaoSaldoFimMes = totalReceitas - projecaoDespesasMes;

  const saldosPorBanco = bancos.map((b, index) => {
    const entradasBanco = transacoesComCicloCorrigido
      .filter(t => t.tipo === 'RECEITA' && t.pago !== false && (t.banco_nome?.trim().toLowerCase() === b.nome.trim().toLowerCase() || (!t.banco_nome && index === 0)))
      .reduce((acc, t) => acc + Number(t.valor || 0), 0);

    const saidasBanco = transacoesComCicloCorrigido
      .filter(t => t.tipo === 'DESPESA' && t.pago !== false && t.metodo !== 'CREDITO' && (t.banco_nome?.trim().toLowerCase() === b.nome.trim().toLowerCase() || (!t.banco_nome && index === 0)))
      .reduce((acc, t) => acc + Number(t.valor || 0), 0);

    const saldoAtualConta = Number(b.saldoInicial || 0) + entradasBanco - saidasBanco;
    return {
      ...b,
      entradasBanco,
      saidasBanco,
      saldoAtualConta,
      emChequeEspecial: saldoAtualConta < 0
    };
  });

  const saldoTotalBancos = saldosPorBanco.reduce((acc, b) => acc + b.saldoAtualConta, 0);

  const resumoCartoes = cartoes.map(c => {
    const comprasCartaoMes = transacoesFiltradas.filter(
      t => t.tipo === 'DESPESA' && t.metodo === 'CREDITO' && t.cartao_nome?.trim().toLowerCase() === c.nome.trim().toLowerCase()
    );

    const faturaMes = comprasCartaoMes
      .filter(t => !t.fatura_paga)
      .reduce((acc, t) => acc + Number(t.valor || 0), 0);

    const faturaTotalHistoricaMes = comprasCartaoMes
      .reduce((acc, t) => acc + Number(t.valor || 0), 0);

    const comprometidoTotal = transacoesComCicloCorrigido
      .filter(t => t.tipo === 'DESPESA' && t.metodo === 'CREDITO' && t.cartao_nome?.trim().toLowerCase() === c.nome.trim().toLowerCase() && !t.fatura_paga && t.anoMes >= mesAtualStr)
      .reduce((acc, t) => acc + Number(t.valor || 0), 0);

    const limite = Number(c.limite || 0);
    const disponivel = limite - comprometidoTotal;
    const pctUso = limite > 0 ? Math.min(Math.round((comprometidoTotal / limite) * 100), 100) : 0;
    const isMelhorDiaHoje = diaHoje >= Number(c.diaFechamento || 5) && diaHoje < Number(c.diaVencimento || 12);

    const diaVencAjustado = Math.min(Number(c.diaVencimento || 12), totalDiasNoMes);
    const diaVencStr = String(diaVencAjustado).padStart(2, '0');
    const dataVencimentoFatura = `${filtroMesAno}-${diaVencStr}`;

    return {
      ...c,
      faturaMes: Math.max(faturaMes, 0),
      faturaTotalHistoricaMes: Math.max(faturaTotalHistoricaMes, 0),
      faturaJaPaga: faturaTotalHistoricaMes > 0 && faturaMes <= 0,
      dataVencimentoFatura,
      qtdLancamentosMes: comprasCartaoMes.length,
      comprometidoTotal: Math.max(comprometidoTotal, 0),
      disponivel,
      pctUso: Math.max(pctUso, 0),
      estourado: comprometidoTotal > limite,
      alerta80: pctUso >= 80,
      isMelhorDiaHoje
    };
  });

  const totaisGeraisCartoes = {
    limiteTotal: resumoCartoes.reduce((acc, c) => acc + Number(c.limite || 0), 0),
    faturasEmAbertoMes: resumoCartoes.reduce((acc, c) => acc + c.faturaMes, 0),
    comprometidoTotalGeral: resumoCartoes.reduce((acc, c) => acc + c.comprometidoTotal, 0),
    disponivelTotalGeral: resumoCartoes.reduce((acc, c) => acc + c.disponivel, 0)
  };

  const faturasConsolidadasNoExtrato = resumoCartoes
    .filter(c => c.faturaTotalHistoricaMes > 0)
    .map(c => {
      const diaVencStr = c.dataVencimentoFatura.split('-')[2];
      return {
        id: `fatura-${c.id || c.nome}-${filtroMesAno}`,
        descricao: `Fatura Cartão ${c.nome} (Venc. dia ${diaVencStr})`,
        valor: c.faturaJaPaga ? c.faturaTotalHistoricaMes : c.faturaMes,
        tipo: 'FATURA_CARTAO',
        metodo: 'FATURA DO MÊS',
        cartao_nome: c.nome,
        banco_nome: c.banco || 'Cartão de Crédito',
        categoria: 'Contas',
        subcategoria: 'Fatura Cartão',
        data_vencimento: c.dataVencimentoFatura,
        anoMes: filtroMesAno,
        pago: c.faturaJaPaga,
        isLinhaFatura: true
      };
    });

  const listaMovimentacaoExtrato = ordenarExtrato([...transacoesFiltradas, ...faturasConsolidadasNoExtrato]
    .filter(item => {
      if (pesquisaExtrato && !item.descricao?.toLowerCase().includes(pesquisaExtrato.toLowerCase()) && !item.categoria?.toLowerCase().includes(pesquisaExtrato.toLowerCase()) && !item.subcategoria?.toLowerCase().includes(pesquisaExtrato.toLowerCase())) {
        return false;
      }
      if (filtroTipoExtrato === 'RECEITA') return item.tipo === 'RECEITA';
      if (filtroTipoExtrato === 'DESPESA') return item.tipo === 'DESPESA' && item.metodo !== 'CREDITO';
      if (filtroTipoExtrato === 'CREDITO') return item.metodo === 'CREDITO';
      if (filtroTipoExtrato === 'FATURA') return item.isLinhaFatura || item.metodo === 'PAGAMENTO_FATURA';
      return true;
    }), ordemExtrato.campo, ordemExtrato.direcao);

  const hojeZeroData = new Date(hojeIso + 'T00:00:00');
  const limite5Dias = new Date(hojeZeroData.getTime() + 5 * 24 * 60 * 60 * 1000);

  const listaContasVencerReceber = [...transacoesFiltradas, ...faturasConsolidadasNoExtrato]
    .filter(t => {
      if (t.metodo === 'CREDITO' || t.metodo === 'TRANSFERENCIA' || t.metodo === 'PAGAMENTO_FATURA') return false;
      if (filtroVencNome && !t.descricao?.toLowerCase().includes(filtroVencNome.toLowerCase())) return false;
      if (filtroVencCat !== 'TODAS' && t.categoria !== filtroVencCat) return false;
      if (filtroVencStatus === 'ABERTO' && t.pago !== false) return false;
      if (filtroVencStatus === 'PAGO' && t.pago === false) return false;
      if (filtroVencData === 'PROXIMOS_5_DIAS') {
        const dt = new Date((t.data_vencimento || hojeIso) + 'T00:00:00');
        return dt >= hojeZeroData && dt <= limite5Dias;
      }
      if (filtroVencData === 'VENCIDOS') {
        const dt = new Date((t.data_vencimento || hojeIso) + 'T00:00:00');
        return dt < hojeZeroData && t.pago === false;
      }
      return true;
    })
    .sort((a, b) => (a.data_vencimento || '').localeCompare(b.data_vencimento || ''));

  let dadosGraficoDespesas = [];
  if (!categoriaSelecionadaGrafico) {
    dadosGraficoDespesas = categorias.map(cat => {
      const total = transacoesFiltradas
        .filter(t => t.tipo === 'DESPESA' && t.categoria === cat && t.metodo !== 'PAGAMENTO_FATURA' && t.metodo !== 'TRANSFERENCIA' && !ehAbatimentoFatura(t))
        .reduce((acc, t) => acc + Number(t.valor || 0), 0);
      return { name: cat, value: total };
    }).filter(item => item.value > 0);
  } else {
    const transacoesDaCategoria = transacoesFiltradas
      .filter(t => t.tipo === 'DESPESA' && t.categoria === categoriaSelecionadaGrafico && t.metodo !== 'PAGAMENTO_FATURA' && t.metodo !== 'TRANSFERENCIA' && !ehAbatimentoFatura(t));
    
    const subsMap = {};
    transacoesDaCategoria.forEach(t => {
      const sub = t.subcategoria || 'Geral';
      subsMap[sub] = (subsMap[sub] || 0) + Number(t.valor || 0);
    });
    
    dadosGraficoDespesas = Object.keys(subsMap).map(sub => ({
      name: sub,
      value: subsMap[sub]
    })).filter(item => item.value > 0);
  }

  const dadosCartoesGrafico = resumoCartoes.map(c => ({
    name: c.nome,
    gasto: c.faturaMes
  }));

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col md:flex-row font-sans selection:bg-emerald-500 selection:text-slate-950">
      {janelaExcluirConta}

      {/* CADASTRO GUIADO NO PRIMEIRO ACESSO */}
      {onboardingAtivo && (
        <Onboarding
          bancos={bancos}
          cartoes={cartoes}
          diasTeste={statusAssinatura === 'TESTE' && acessoAteMs ? Math.max(1, Math.ceil((acessoAteMs - Date.now()) / 86400000)) : null}
          hojeIso={hojeIso}
          calcularFatura={calcularDataFaturaCartao}
          formatarData={formatarDataBR}
          onCriarBanco={criarBancoRapido}
          onCriarCartao={criarCartaoRapido}
          onConcluir={concluirOnboarding}
        />
      )}

      {/* MODAL DE DAR BAIXA EM CONTA ESCOLHENDO O BANCO */}
      {modalBaixaConta && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 w-full max-w-md space-y-4 shadow-2xl">
            <div className="flex justify-between items-center">
              <h3 className="font-bold text-base text-slate-100 flex items-center gap-2">
                <CheckCircle2 className="w-5 h-5 text-emerald-400" /> Confirmar Baixa de Conta
              </h3>
              <button onClick={() => setModalBaixaConta(null)} className="text-slate-400 hover:text-slate-200">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={confirmarBaixaContaModal} className="space-y-4">
              <div className="p-3.5 bg-slate-950 border border-slate-800 rounded-xl">
                <p className="text-sm font-bold text-slate-200">{modalBaixaConta.transacao.descricao}</p>
                <p className="text-xs text-emerald-400 font-semibold mt-0.5">Valor: R$ {Number(modalBaixaConta.transacao.valor).toFixed(2)}</p>
              </div>
              <div>
                <label className="text-xs text-slate-400 block mb-1">Forma de Pagamento</label>
                <select
                  value={modalBaixaConta.metodoEscolhido}
                  onChange={e => setModalBaixaConta({ ...modalBaixaConta, metodoEscolhido: e.target.value })}
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200"
                >
                  <option value="PIX">PIX</option>
                  <option value="DEBITO">Cartão de Débito</option>
                  <option value="DINHEIRO">Dinheiro</option>
                </select>
              </div>
              <div>
                <label className="text-xs text-slate-400 block mb-1">De qual Conta Bancária vai sair/entrar?</label>
                <select
                  value={modalBaixaConta.bancoEscolhido}
                  onChange={e => setModalBaixaConta({ ...modalBaixaConta, bancoEscolhido: e.target.value })}
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200"
                >
                  {saldosPorBanco.map(b => (
                    <option key={b.id || b.nome} value={b.nome}>{b.nome} (Saldo: R$ {b.saldoAtualConta.toFixed(2)})</option>
                  ))}
                </select>
              </div>
              <div className="flex gap-2 pt-2">
                <button type="submit" className="flex-1 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold py-2.5 rounded-xl text-xs">
                  Confirmar e Dar Baixa
                </button>
                <button type="button" onClick={() => setModalBaixaConta(null)} className="px-4 py-2.5 bg-slate-800 text-slate-300 rounded-xl text-xs">
                  Cancelar
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL DE PAGAMENTO TOTAL OU PARCIAL DA FATURA */}
      {modalPagarFatura && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 w-full max-w-md space-y-4 shadow-2xl">
            <div className="flex justify-between items-center">
              <h3 className="font-bold text-base text-slate-100 flex items-center gap-2">
                <CreditCard className="w-5 h-5 text-emerald-400" /> Pagar Fatura — {modalPagarFatura.cartaoNome}
              </h3>
              <button onClick={() => setModalPagarFatura(null)} className="text-slate-400 hover:text-slate-200">
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={confirmarPagamentoFatura} className="space-y-4">
              <div className="p-3.5 bg-slate-950 border border-slate-800 rounded-xl flex justify-between items-center">
                <span className="text-xs text-slate-400">Total da Fatura ({filtroMesAno}):</span>
                <strong className="text-base text-rose-400">R$ {modalPagarFatura.valorFatura.toFixed(2)}</strong>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => setModalPagarFatura({ ...modalPagarFatura, tipoPagamento: 'TOTAL', valorPago: modalPagarFatura.valorFatura.toFixed(2) })}
                  className={`py-2.5 px-3 rounded-xl text-xs font-bold border transition ${modalPagarFatura.tipoPagamento === 'TOTAL' ? 'bg-emerald-500 text-slate-950 border-emerald-400' : 'bg-slate-950 text-slate-400 border-slate-800'}`}
                >
                  Pagar Valor Total
                </button>
                <button
                  type="button"
                  onClick={() => setModalPagarFatura({ ...modalPagarFatura, tipoPagamento: 'PARCIAL', valorPago: '' })}
                  className={`py-2.5 px-3 rounded-xl text-xs font-bold border transition ${modalPagarFatura.tipoPagamento === 'PARCIAL' ? 'bg-amber-500 text-slate-950 border-amber-400' : 'bg-slate-950 text-slate-400 border-slate-800'}`}
                >
                  Pagar Valor Parcial
                </button>
              </div>

              <div>
                <label className="text-xs text-slate-400 block mb-1">Valor a Pagar (R$)</label>
                <input 
                  type="number" step="0.01" required
                  disabled={modalPagarFatura.tipoPagamento === 'TOTAL'}
                  value={modalPagarFatura.valorPago}
                  onChange={e => setModalPagarFatura({ ...modalPagarFatura, valorPago: e.target.value })}
                  placeholder="Digite o valor parcial..."
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200 disabled:opacity-60"
                />
              </div>

              <div>
                <label className="text-xs text-emerald-400 font-semibold block mb-1">
                  🏦 De qual conta bancária vai debitar o pagamento?
                </label>
                <select
                  value={modalPagarFatura.bancoSaida}
                  onChange={e => setModalPagarFatura({ ...modalPagarFatura, bancoSaida: e.target.value })}
                  className="w-full bg-slate-950 border border-emerald-500/40 rounded-xl px-3.5 py-2.5 text-sm text-slate-100"
                >
                  {saldosPorBanco.map(b => (
                    <option key={b.id || b.nome} value={b.nome}>
                      {b.nome} (Saldo atual: R$ {b.saldoAtualConta.toFixed(2)})
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex gap-2 pt-2">
                <button type="submit" className="flex-1 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold py-2.5 rounded-xl text-xs">
                  Confirmar e Lançar no Extrato
                </button>
                <button type="button" onClick={() => setModalPagarFatura(null)} className="px-4 py-2.5 bg-slate-800 text-slate-300 rounded-xl text-xs">
                  Cancelar
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL DE EDIÇÃO DE LANÇAMENTO */}
      {transacaoEditando && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 w-full max-w-md space-y-4 shadow-2xl">
            <div className="flex justify-between items-center">
              <h3 className="font-bold text-base text-slate-100 flex items-center gap-2">
                <Edit3 className="w-4 h-4 text-emerald-400" /> Editar Lançamento
              </h3>
              <button onClick={() => setTransacaoEditando(null)} className="text-slate-400 hover:text-slate-200">
                <X className="w-5 h-5" />
              </button>
            </div>
            
            {transacaoEditando.grupo_id && (
              <div className="flex items-center gap-3 mt-2 p-3.5 bg-amber-500/10 border border-amber-500/30 rounded-xl">
                <input 
                  type="checkbox" 
                  id="aplicarFuturas"
                  checked={aplicarFuturasEdicao} 
                  onChange={e => setAplicarFuturasEdicao(e.target.checked)}
                  className="w-4 h-4 accent-amber-500 rounded cursor-pointer shrink-0"
                />
                <label htmlFor="aplicarFuturas" className="text-xs font-semibold text-amber-400 cursor-pointer">
                  Alterar valor e categorias também nesta e em TODAS as parcelas futuras desta compra.
                </label>
              </div>
            )}

            <form onSubmit={salvarEdicaoTransacao} className="space-y-3.5">
              <div>
                <label className="text-xs text-slate-400 block mb-1">Descrição</label>
                <input 
                  type="text" value={transacaoEditando.descricao} 
                  onChange={e => setTransacaoEditando({ ...transacaoEditando, descricao: e.target.value })}
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-slate-400 block mb-1">Valor (R$)</label>
                  <input 
                    type="number" step="0.01" value={transacaoEditando.valor} 
                    onChange={e => setTransacaoEditando({ ...transacaoEditando, valor: e.target.value })}
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200"
                  />
                </div>
                <div>
                  {transacaoEditando.metodo === 'CREDITO' ? (() => {
                    const cartaoEdit = cartoes.find(
                      c => c.nome?.trim().toLowerCase() === (transacaoEditando.cartao_nome || '').trim().toLowerCase()
                    );
                    const dataCompraEdit = transacaoEditando.data_compra || transacaoEditando.data_vencimento || hojeIso;
                    const previa = cartaoEdit
                      ? calcularDataFaturaCartao(
                          dataCompraEdit,
                          cartaoEdit.diaFechamento || 5,
                          cartaoEdit.diaVencimento || 12,
                          Number(transacaoEditando.parcela_atual || 1)
                        )
                      : null;
                    return (
                      <>
                        <label className="text-xs text-slate-400 block mb-1">Data da compra</label>
                        <input
                          type="date" value={dataCompraEdit}
                          onChange={e => setTransacaoEditando({ ...transacaoEditando, data_compra: e.target.value })}
                          className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200"
                        />
                        {previa && (
                          <p className="text-[10px] text-emerald-400 mt-1">
                            Fatura {previa.anoMes.split('-')[1]}/{previa.anoMes.split('-')[0]} · vence em {formatarDataBR(previa.dataVencimento)}
                          </p>
                        )}
                      </>
                    );
                  })() : (
                    <>
                      <label className="text-xs text-slate-400 block mb-1">Data / Vencimento</label>
                      <input
                        type="date" value={transacaoEditando.data_vencimento || hojeIso}
                        onChange={e => setTransacaoEditando({ ...transacaoEditando, data_vencimento: e.target.value })}
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200"
                      />
                    </>
                  )}
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-slate-400 block mb-1">Categoria</label>
                  <select 
                    value={transacaoEditando.categoria}
                    onChange={e => {
                      const novaC = e.target.value;
                      const subsDaNova = subcategorias[novaC] || ['Geral'];
                      setTransacaoEditando({ ...transacaoEditando, categoria: novaC, subcategoria: subsDaNova[0] });
                    }}
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200"
                  >
                    {categorias.map(cat => <option key={cat} value={cat}>{cat}</option>)}
                  </select>
                </div>
                <div>
                  <label className="text-xs text-slate-400 block mb-1">Subcategoria</label>
                  <select 
                    value={transacaoEditando.subcategoria || 'Geral'}
                    onChange={e => setTransacaoEditando({ ...transacaoEditando, subcategoria: e.target.value })}
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200"
                  >
                    {(subcategorias[transacaoEditando.categoria] || ['Geral']).map(sub => (
                      <option key={sub} value={sub}>{sub}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-slate-400 block mb-1">Forma Pagamento</label>
                  <select 
                    value={transacaoEditando.metodo}
                    onChange={e => setTransacaoEditando({ ...transacaoEditando, metodo: e.target.value })}
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200"
                  >
                    <option value="PIX">PIX</option>
                    <option value="DEBITO">Débito</option>
                    <option value="CREDITO">Cartão de Crédito</option>
                    <option value="DINHEIRO">Dinheiro</option>
                    <option value="BOLETO / AGENDADO">Boleto / Agendado</option>
                  </select>
                </div>
                {transacaoEditando.metodo === 'CREDITO' ? (
                  <div>
                    <label className="text-xs text-slate-400 block mb-1">Cartão</label>
                    <select 
                      value={transacaoEditando.cartao_nome || cartoes[0]?.nome}
                      onChange={e => setTransacaoEditando({ ...transacaoEditando, cartao_nome: e.target.value })}
                      className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200"
                    >
                      {cartoes.map(c => <option key={c.id || c.nome} value={c.nome}>{c.nome}</option>)}
                    </select>
                  </div>
                ) : (
                  <div>
                    <label className="text-xs text-slate-400 block mb-1">Conta Bancária</label>
                    <select 
                      value={transacaoEditando.banco_nome || bancos[0]?.nome}
                      onChange={e => setTransacaoEditando({ ...transacaoEditando, banco_nome: e.target.value })}
                      className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200"
                    >
                      {bancos.map(b => <option key={b.id || b.nome} value={b.nome}>{b.nome}</option>)}
                    </select>
                  </div>
                )}
              </div>
              <div className="flex gap-2 pt-2">
                <button type="submit" className="flex-1 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold py-2.5 rounded-xl text-xs">
                  Salvar Alterações
                </button>
                <button type="button" onClick={() => setTransacaoEditando(null)} className="px-4 py-2.5 bg-slate-800 text-slate-300 rounded-xl text-xs">
                  Cancelar
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL DE EXCLUSÃO DE PARCELAS EM LOTE */}
      {transacaoExcluindo && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-rose-500/30 rounded-2xl p-6 w-full max-w-sm space-y-4 shadow-2xl">
            <div className="flex justify-between items-center">
              <h3 className="font-bold text-base text-rose-400 flex items-center gap-2">
                <Trash2 className="w-5 h-5" /> Excluir Compra Parcelada
              </h3>
              <button onClick={() => setTransacaoExcluindo(null)} className="text-slate-400 hover:text-slate-200">
                <X className="w-5 h-5" />
              </button>
            </div>
            
            <div className="p-3.5 bg-slate-950 border border-slate-800 rounded-xl text-center">
              <p className="text-sm font-bold text-slate-200">{transacaoExcluindo.descricao}</p>
              <p className="text-xs text-slate-400 mt-1">Parcela atual: {transacaoExcluindo.parcela_atual} de {transacaoExcluindo.parcelas_total}</p>
            </div>
            
            <form onSubmit={confirmarExclusaoLote} className="space-y-4">
              <div className="space-y-2">
                <label className="flex items-center gap-3 p-3 border rounded-xl cursor-pointer transition bg-slate-950 border-slate-800 hover:border-slate-700">
                  <input 
                    type="radio" 
                    name="tipoExclusao" 
                    checked={!aplicarFuturasExclusao} 
                    onChange={() => setAplicarFuturasExclusao(false)}
                    className="accent-emerald-500 w-4 h-4 cursor-pointer"
                  />
                  <span className="text-xs text-slate-300 font-medium">Excluir APENAS esta parcela</span>
                </label>
                <label className="flex items-center gap-3 p-3 border rounded-xl cursor-pointer transition bg-rose-500/10 border-rose-500/30 hover:border-rose-500/50">
                  <input 
                    type="radio" 
                    name="tipoExclusao" 
                    checked={aplicarFuturasExclusao} 
                    onChange={() => setAplicarFuturasExclusao(true)}
                    className="accent-rose-500 w-4 h-4 cursor-pointer"
                  />
                  <span className="text-xs text-rose-300 font-medium">Excluir esta e TODAS AS FUTURAS</span>
                </label>
              </div>
              <div className="flex gap-2 pt-2">
                <button type="submit" className="flex-1 bg-rose-500 hover:bg-rose-400 text-white font-semibold py-2.5 rounded-xl text-xs transition">
                  Confirmar Exclusão
                </button>
                <button type="button" onClick={() => setTransacaoExcluindo(null)} className="px-4 py-2.5 bg-slate-800 text-slate-300 rounded-xl text-xs transition">
                  Cancelar
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* SIDEBAR MODERNA */}
      <aside className="w-full md:w-72 bg-slate-900/50 backdrop-blur-xl border-r border-slate-800/80 p-6 flex flex-col justify-between">
        <div>
          <div className="flex items-center gap-3.5 mb-8">
            <div className="w-10 h-10 bg-emerald-500 rounded-xl flex items-center justify-center text-slate-950 font-bold shadow-lg shadow-emerald-500/20">
              <Wallet className="w-5 h-5" />
            </div>
            <div>
              <h1 className="font-bold text-base leading-tight tracking-tight">FinZap SaaS</h1>
              <span className="text-[11px] text-emerald-400 font-medium flex items-center gap-1">
                <Sparkles className="w-3 h-3" /> IA Financeira Ativa
              </span>
            </div>
          </div>

          <nav className="space-y-1">
            <button onClick={() => setAbaAtiva('dashboard')} className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-xl text-xs font-medium transition ${abaAtiva === 'dashboard' ? 'bg-emerald-500 text-slate-950 font-semibold shadow-lg shadow-emerald-500/20' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'}`}>
              <BarChart2 className="w-4 h-4" /> Dashboard & IA
            </button>
            <button onClick={() => setAbaAtiva('movimentacao')} className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-xl text-xs font-medium transition ${abaAtiva === 'movimentacao' ? 'bg-emerald-500 text-slate-950 font-semibold shadow-lg shadow-emerald-500/20' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'}`}>
              <FileText className="w-4 h-4" /> Movimentação (Extrato)
            </button>
            <button onClick={() => setAbaAtiva('vencimentos')} className={`w-full flex items-center justify-between px-4 py-2.5 rounded-xl text-xs font-medium transition ${abaAtiva === 'vencimentos' ? 'bg-emerald-500 text-slate-950 font-semibold shadow-lg shadow-emerald-500/20' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'}`}>
              <span className="flex items-center gap-3">
                <Clock className="w-4 h-4" /> A Vencer & Receber
              </span>
              {listaContasVencerReceber.filter(t => t.pago === false).length > 0 && (
                <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-amber-500/20 text-amber-300 font-bold">
                  {listaContasVencerReceber.filter(t => t.pago === false).length}
                </span>
              )}
            </button>
            <button onClick={() => setAbaAtiva('saldos')} className={`w-full flex items-center justify-between px-4 py-2.5 rounded-xl text-xs font-medium transition ${abaAtiva === 'saldos' ? 'bg-emerald-500 text-slate-950 font-semibold shadow-lg shadow-emerald-500/20' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'}`}>
              <span className="flex items-center gap-3">
                <Wallet className="w-4 h-4" /> Saldos & Transferências
              </span>
              {saldosPorBanco.some(b => b.emChequeEspecial) && (
                <span className="w-2 h-2 rounded-full bg-rose-500 animate-ping" title="Conta em Cheque Especial!"></span>
              )}
            </button>
            <button onClick={() => setAbaAtiva('cartoes')} className={`w-full flex items-center justify-between px-4 py-2.5 rounded-xl text-xs font-medium transition ${abaAtiva === 'cartoes' ? 'bg-emerald-500 text-slate-950 font-semibold shadow-lg shadow-emerald-500/20' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'}`}>
              <span className="flex items-center gap-3">
                <CreditCard className="w-4 h-4" /> Cartões de Crédito
              </span>
              {resumoCartoes.some(c => c.alerta80) && (
                <span className="w-2 h-2 rounded-full bg-rose-500 animate-ping"></span>
              )}
            </button>
            <button onClick={() => setAbaAtiva('bancos')} className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-xl text-xs font-medium transition ${abaAtiva === 'bancos' ? 'bg-emerald-500 text-slate-950 font-semibold shadow-lg shadow-emerald-500/20' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'}`}>
              <Landmark className="w-4 h-4" /> Cadastro Bancos/Cartões
            </button>
            <button onClick={() => setAbaAtiva('categorias')} className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-xl text-xs font-medium transition ${abaAtiva === 'categorias' ? 'bg-emerald-500 text-slate-950 font-semibold shadow-lg shadow-emerald-500/20' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'}`}>
              <FolderPlus className="w-4 h-4" /> Categorias & Subcategorias
            </button>
            <button onClick={() => setAbaAtiva('whatsapp')} className={`w-full flex items-center justify-between px-4 py-2.5 rounded-xl text-xs font-medium transition ${abaAtiva === 'whatsapp' ? 'bg-emerald-500 text-slate-950 font-semibold shadow-lg shadow-emerald-500/20' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'}`}>
              <span className="flex items-center gap-3">
                <QrCode className="w-4 h-4" /> Conexão WhatsApp
              </span>
              <span className={`w-2.5 h-2.5 rounded-full ${whatsappFuncionando ? 'bg-emerald-400 shadow-sm shadow-emerald-400' : whatsappErro && !whatsappReconectando ? 'bg-rose-400 animate-pulse' : 'bg-amber-400 animate-pulse'}`}></span>
            </button>

            {isMaster && (
              <button onClick={() => setAbaAtiva('admin')} className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-xl text-xs font-medium transition mt-4 border ${abaAtiva === 'admin' ? 'bg-amber-500 text-slate-950 font-semibold border-amber-400 shadow-lg shadow-amber-500/20' : 'bg-amber-500/10 text-amber-400 border-amber-500/30 hover:bg-amber-500/20'}`}>
                <Users className="w-4 h-4" /> Painel Master
              </button>
            )}
          </nav>
        </div>

        <div className="pt-6 border-t border-slate-800/80 space-y-3">
          <div className="px-3.5 py-2.5 bg-slate-950/60 rounded-xl border border-slate-800/60 text-xs text-slate-300 truncate">
            <span className="block text-[10px] text-slate-500 uppercase font-semibold mb-0.5">Conta Logada</span>
            {user.email}
          </div>
          <button onClick={abrirSuporte} className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-xs font-semibold bg-slate-800 text-slate-300 hover:bg-slate-700 transition">
            <MessageSquare className="w-3.5 h-3.5" /> Falar com o Suporte
          </button>
          <button onClick={handleLogout} className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-xs font-semibold bg-rose-500/10 text-rose-400 hover:bg-rose-500/20 transition border border-rose-500/20">
            <LogOut className="w-3.5 h-3.5" /> Sair do Sistema
          </button>
          <LinksLegais />
          <div className="text-center">{botaoExcluirConta}</div>
        </div>
      </aside>

      {/* CONTEÚDO PRINCIPAL */}
      <main className="flex-1 p-6 md:p-8 overflow-y-auto grid grid-cols-1 lg:grid-cols-3 gap-8 bg-slate-950">
        
        <div className="lg:col-span-2 space-y-6">

          {/* AVISO: WhatsApp com problema (caiu/reconectando, conectado sem receber, ou desconectado pelo WhatsApp) */}
          {abaAtiva !== 'whatsapp' && (whatsappReconectando || whatsappAlerta || (whatsappErro && whatsappStatus !== 'CONNECTED')) && (
            <div className={`text-xs rounded-2xl px-4 py-3 flex flex-col sm:flex-row items-center justify-between gap-2 border ${whatsappReconectando || whatsappAlerta ? 'bg-amber-500/10 border-amber-500/30 text-amber-300' : 'bg-rose-500/10 border-rose-500/30 text-rose-300'}`}>
              <span className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                {whatsappAoVivo?.motivo === 'SERVIDOR_FORA'
                  ? 'O servidor do robô não está respondendo agora. Enquanto isso, o robô não responde no WhatsApp.'
                  : whatsappReconectando
                    ? 'A conexão com o WhatsApp caiu. O robô não responde até reconectar.'
                    : whatsappAlerta
                      ? 'Seu WhatsApp parece não estar recebendo mensagens. O robô pode não responder.'
                      : `WhatsApp desconectado: ${whatsappErro}`}
              </span>
              <button onClick={() => setAbaAtiva('whatsapp')} className={`font-bold px-3 py-1.5 rounded-lg shrink-0 ${whatsappReconectando || whatsappAlerta ? 'bg-amber-500 hover:bg-amber-400 text-slate-950' : 'bg-rose-500 hover:bg-rose-400 text-white'}`}>
                Resolver
              </button>
            </div>
          )}

          {/* PAINEL ADMIN MASTER */}
          {!isMaster && statusAssinatura === 'TESTE' && acessoAteMs && (
            <div className="bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs rounded-2xl px-4 py-3 flex flex-col sm:flex-row items-center justify-between gap-2">
              <span>
                🎁 Teste grátis: {Math.max(1, Math.ceil((acessoAteMs - Date.now()) / 86400000))} dia(s) restante(s) (até {new Date(acessoAteMs).toLocaleDateString('pt-BR')})
              </span>
              {linkPagamentoAsaas ? (
                <a href={linkPagamentoAsaas} target="_blank" rel="noreferrer" className="bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold px-3 py-1.5 rounded-lg">Abrir fatura (PIX)</a>
              ) : (
                <button onClick={assinarPlanoPro} disabled={gerandoPix} className="bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold px-3 py-1.5 rounded-lg disabled:opacity-60">
                  {gerandoPix ? 'Gerando...' : 'Assinar agora'}
                </button>
              )}
            </div>
          )}

          {abaAtiva === 'admin' && isMaster && (
            <div className="space-y-6">
              <div className="bg-gradient-to-r from-amber-950/40 via-slate-900 to-slate-900 border border-amber-500/30 p-6 rounded-2xl flex items-center gap-4 shadow-xl">
                <div className="w-12 h-12 bg-amber-500/20 text-amber-400 rounded-xl flex items-center justify-center">
                  <Users className="w-6 h-6" />
                </div>
                <div>
                  <h2 className="text-xl font-bold text-slate-100">Painel de Clientes (Master)</h2>
                  <p className="text-xs text-slate-400 mt-1">Gerencie todos os utilizadores do FinZap SaaS.</p>
                </div>
              </div>

              <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-5 rounded-2xl shadow-xl">
                <div className="space-y-3">
                  {clientesAdmin.length === 0 ? (
                    <p className="text-sm text-slate-500 text-center py-4">Nenhum cliente encontrado.</p>
                  ) : (
                    clientesAdmin.map(cliente => (
                      <div key={cliente.id} className="bg-slate-950/70 border border-slate-800 p-4 rounded-xl flex items-center justify-between">
                        <div>
                          <p className="font-bold text-sm text-slate-200">{cliente.email || cliente.id}</p>
                          <div className="flex gap-3 mt-1.5">
                            {(() => {
                              const expirado = !cliente.acesso_ate || new Date(cliente.acesso_ate).getTime() <= Date.now();
                              const rotulo = expirado ? 'EXPIRADO' : (cliente.status_assinatura || 'TESTE');
                              const cor = expirado ? 'bg-rose-500/20 text-rose-400' : rotulo === 'ATIVO' ? 'bg-emerald-500/20 text-emerald-400' : 'bg-amber-500/20 text-amber-400';
                              return <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${cor}`}>Plano: {rotulo}</span>;
                            })()}
                            <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${cliente.whatsapp_status === 'CONNECTED' ? 'bg-emerald-500/20 text-emerald-400' : cliente.whatsapp_status === 'RECONNECTING' ? 'bg-amber-500/20 text-amber-400' : 'bg-slate-800 text-slate-400'}`}>
                              WPP: {cliente.whatsapp_status || 'DESCONECTADO'}
                            </span>
                          </div>
                        </div>
                        <div className="text-right">
                          <p className="text-[10px] text-slate-500 uppercase">Acesso até</p>
                          <p className="text-xs font-semibold text-amber-400">{cliente.acesso_ate ? new Date(cliente.acesso_ate).toLocaleDateString('pt-BR') : 'N/A'}</p>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}

          {/* SELETOR GLOBAL DE MÊS VISÍVEL NAS ABAS NORMAIS */}
          {abaAtiva !== 'admin' && (
            <div className="bg-slate-900/70 backdrop-blur-xl border border-slate-800/80 p-3.5 rounded-2xl flex flex-col sm:flex-row justify-between items-center gap-3 shadow-xl">
              <div className="flex items-center gap-2 text-slate-200 text-xs font-semibold">
                <Calendar className="w-4 h-4 text-emerald-400" />
                <span>Competência Financeira Ativa:</span>
              </div>
              <div className="flex items-center gap-2">
                <button 
                  type="button" onClick={() => alterarMesCompetencia(-1)}
                  className="p-2 bg-slate-950 hover:bg-slate-800 border border-slate-800 rounded-xl text-slate-300 transition"
                  title="Mês Anterior"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <input 
                  type="month" 
                  value={filtroMesAno} 
                  onChange={e => setFiltroMesAno(e.target.value)} 
                  className="bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-1.5 text-xs text-emerald-400 font-bold focus:outline-none focus:border-emerald-500 transition"
                />
                <button 
                  type="button" onClick={() => alterarMesCompetencia(1)}
                  className="p-2 bg-slate-950 hover:bg-slate-800 border border-slate-800 rounded-xl text-slate-300 transition"
                  title="Próximo Mês"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
                {filtroMesAno !== mesAtualStr && (
                  <button 
                    type="button" onClick={() => setFiltroMesAno(mesAtualStr)}
                    className="text-[11px] bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 px-2.5 py-1.5 rounded-xl font-semibold"
                  >
                    Mês Atual
                  </button>
                )}
              </div>
            </div>
          )}

          {/* BANNER DE ALERTA: WHATSAPP DESCONECTADO */}
          {abaAtiva !== 'admin' && whatsappStatus !== 'CONNECTED' && whatsappStatus !== 'RECONNECTING' && (
            <div className="bg-amber-500/10 border border-amber-500/30 p-4 rounded-2xl flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 shadow-xl">
              <div className="flex items-center gap-3.5">
                <div className="w-10 h-10 bg-amber-500/20 text-amber-400 rounded-xl flex items-center justify-center shrink-0 border border-amber-500/30">
                  <AlertTriangle className="w-5 h-5 animate-bounce" />
                </div>
                <div>
                  <h4 className="text-sm font-bold text-amber-300 flex items-center gap-2">
                    WhatsApp Desconectado
                  </h4>
                  <p className="text-xs text-slate-300 mt-0.5">
                    Conecte o QR Code para receber alertas de vencimento e lançar gastos pelo celular.
                  </p>
                </div>
              </div>
              {abaAtiva !== 'whatsapp' && (
                <button 
                  onClick={() => setAbaAtiva('whatsapp')}
                  className="w-full sm:w-auto bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold text-xs px-4 py-2.5 rounded-xl transition whitespace-nowrap"
                >
                  Conectar Agora
                </button>
              )}
            </div>
          )}

          {/* BANNER DE ALERTA DE USO DO CHEQUE ESPECIAL */}
          {abaAtiva !== 'admin' && saldosPorBanco.filter(b => b.emChequeEspecial).map(b => (
            <div key={b.id || b.nome} className="p-4 rounded-2xl border bg-rose-500/15 border-rose-500/50 flex items-center justify-between gap-4 shadow-xl">
              <div className="flex items-center gap-3">
                <AlertTriangle className="w-5 h-5 text-rose-400 shrink-0 animate-pulse" />
                <div>
                  <h4 className="text-xs font-bold uppercase text-rose-300">
                    🚨 Alerta de Cheque Especial — Conta {b.nome}
                  </h4>
                  <p className="text-xs text-slate-200 mt-0.5">
                    O saldo da conta <strong>{b.nome}</strong> está negativo em <strong className="text-rose-400">R$ {b.saldoAtualConta.toFixed(2)}</strong>. Faça uma transferência para cobrir a conta!
                  </p>
                </div>
              </div>
              <button onClick={() => setAbaAtiva('saldos')} className="text-xs font-semibold underline text-rose-200 whitespace-nowrap">
                Transferir Saldo
              </button>
            </div>
          ))}

          {/* BANNER DE ALERTA DE LIMITE DE CARTÃO DE CRÉDITO */}
          {abaAtiva !== 'admin' && resumoCartoes.filter(c => c.alerta80).map(c => (
            <div key={c.id || c.nome} className={`p-4 rounded-2xl border flex items-center justify-between gap-4 shadow-xl ${c.estourado ? 'bg-rose-500/10 border-rose-500/40' : 'bg-amber-500/10 border-amber-500/30'}`}>
              <div className="flex items-center gap-3">
                <ShieldAlert className={`w-5 h-5 shrink-0 ${c.estourado ? 'text-rose-400' : 'text-amber-400'}`} />
                <div>
                  <h4 className={`text-xs font-bold uppercase ${c.estourado ? 'text-rose-300' : 'text-amber-300'}`}>
                    {c.estourado ? `Limite do Cartão ${c.nome} Estourado!` : `Atenção ao Limite do Cartão ${c.nome} (${c.pctUso}%)`}
                  </h4>
                  <p className="text-xs text-slate-300 mt-0.5">
                    Comprometido: <strong>R$ {c.comprometidoTotal.toFixed(2)}</strong> de R$ {Number(c.limite).toFixed(2)} • Disponível: <strong>R$ {c.disponivel.toFixed(2)}</strong>
                  </p>
                </div>
              </div>
              <button onClick={() => setAbaAtiva('cartoes')} className="text-xs font-semibold underline text-slate-200 whitespace-nowrap">
                Ver Fatura
              </button>
            </div>
          ))}
          
          {/* ================================================================
              ABA 1: DASHBOARD & IA
          ================================================================ */}
          {abaAtiva === 'dashboard' && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-5 rounded-2xl shadow-xl">
                  <span className="text-xs text-slate-400 font-medium uppercase tracking-wider">Resultado de {filtroMesAno}</span>
                  <p className={`text-2xl font-bold mt-1.5 tracking-tight ${saldoAtual >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                    R$ {saldoAtual.toFixed(2)}
                  </p>
                </div>
                <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-5 rounded-2xl shadow-xl">
                  <span className="text-xs text-slate-400 font-medium uppercase tracking-wider flex items-center gap-1.5">
                    <TrendingUp className="w-3.5 h-3.5 text-emerald-400" /> Receitas Efetivadas
                  </span>
                  <p className="text-2xl font-bold mt-1.5 text-slate-100 tracking-tight">R$ {totalReceitas.toFixed(2)}</p>
                </div>
                <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-5 rounded-2xl shadow-xl">
                  <span className="text-xs text-slate-400 font-medium uppercase tracking-wider flex items-center gap-1.5">
                    <TrendingDown className="w-3.5 h-3.5 text-rose-400" /> Despesas Totais
                  </span>
                  <p className="text-2xl font-bold mt-1.5 text-slate-100 tracking-tight">R$ {totalDespesas.toFixed(2)}</p>
                </div>
              </div>

              {/* PAINEL PREDITIVO */}
              <div className="bg-gradient-to-br from-emerald-950/30 via-slate-900/80 to-slate-900/80 border border-emerald-500/20 p-5 rounded-2xl space-y-4 shadow-xl">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-bold text-emerald-300 flex items-center gap-2">
                    <BrainCircuit className="w-4 h-4 text-emerald-400" /> Diagnóstico & Saldos Rápidos
                  </h2>
                  <button onClick={() => setAbaAtiva('saldos')} className="text-xs text-emerald-400 hover:underline">
                    Transferir / Ver Saldos →
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                  <div className="bg-slate-950/70 border border-slate-800/80 p-4 rounded-xl">
                    <span className="text-[11px] text-slate-400 uppercase font-semibold">Saldo Geral em Contas</span>
                    <p className={`text-lg font-bold mt-1 ${saldoTotalBancos >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                      R$ {saldoTotalBancos.toFixed(2)}
                    </p>
                    <p className="text-[11px] text-slate-400 mt-1.5">
                      Soma de {bancos.length} conta(s) bancária(s)
                    </p>
                  </div>

                  <div className="bg-slate-950/70 border border-slate-800/80 p-4 rounded-xl">
                    <span className="text-[11px] text-slate-400 uppercase font-semibold">Ritmo Diário (Burn Rate)</span>
                    <p className="text-lg font-bold text-slate-100 mt-1">R$ {gastoMedioDiario.toFixed(2)} <span className="text-xs font-normal text-slate-400">/dia</span></p>
                    <p className="text-[11px] text-slate-400 mt-1.5">
                      Projeção fim do mês: <strong className={projecaoSaldoFimMes >= 0 ? 'text-emerald-400' : 'text-rose-400'}>R$ {projecaoDespesasMes.toFixed(2)}</strong>
                    </p>
                  </div>

                  <div className="bg-slate-950/70 border border-slate-800/80 p-4 rounded-xl">
                    <span className="text-[11px] text-slate-400 uppercase font-semibold">Contas a Vencer ({filtroMesAno})</span>
                    <p className="text-lg font-bold text-amber-400 mt-1">
                      R$ {(
                        transacoesFiltradas.filter(t => t.pago === false && t.tipo === 'DESPESA' && t.metodo !== 'CREDITO').reduce((a, b) => a + Number(b.valor || 0), 0) +
                        faturasConsolidadasNoExtrato.filter(f => !f.pago).reduce((a, b) => a + Number(b.valor || 0), 0)
                      ).toFixed(2)}
                    </p>
                    <button onClick={() => setAbaAtiva('vencimentos')} className="text-[11px] text-emerald-400 hover:underline mt-1.5 block">
                      Gerenciar vencimentos →
                    </button>
                  </div>
                </div>
              </div>

              {/* LIMITES POR CATEGORIA */}
              <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-5 rounded-2xl space-y-4 shadow-xl">
                <h2 className="text-sm font-semibold text-slate-200 flex items-center gap-2">
                  <Target className="w-4 h-4 text-emerald-400" /> Limites por Categoria ({filtroMesAno})
                </h2>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  {categorias.filter(cat => cat !== 'Receita').map(cat => {
                    const gastoCat = transacoesFiltradas
                      .filter(t => t.tipo === 'DESPESA' && t.categoria === cat && t.metodo !== 'PAGAMENTO_FATURA' && t.metodo !== 'TRANSFERENCIA' && !ehAbatimentoFatura(t))
                      .reduce((acc, t) => acc + Number(t.valor || 0), 0);
                    
                    const limite = orcamentos[cat] || 0;
                    const ultrapassou = limite > 0 && gastoCat > limite;
                    const porcentagem = limite > 0 ? Math.min(Math.round((gastoCat / limite) * 100), 100) : 0;

                    return (
                      <div key={cat} className={`p-4 rounded-xl border transition ${ultrapassou ? 'bg-rose-950/20 border-rose-500/40' : 'bg-slate-950/60 border-slate-800/80'}`}>
                        <div className="flex justify-between items-center mb-2">
                          <span className="font-medium text-sm text-slate-200">{cat}</span>
                          {ultrapassou ? (
                            <span className="flex items-center gap-1 text-[11px] text-rose-400 font-bold bg-rose-500/10 px-2.5 py-0.5 rounded-full border border-rose-500/20">
                              <AlertTriangle className="w-3 h-3" /> Estourado!
                            </span>
                          ) : (
                            <span className="text-[11px] text-slate-400 font-medium">
                              {limite > 0 ? `Limite: R$ ${limite.toFixed(2)}` : 'Sem limite'}
                            </span>
                          )}
                        </div>

                        <div className="flex justify-between items-center text-xs mb-1.5">
                          <span className="text-slate-400">Gasto: <strong className="text-slate-200">R$ {gastoCat.toFixed(2)}</strong></span>
                          {limite > 0 && <span className="text-slate-400 font-medium">{porcentagem}%</span>}
                        </div>

                        {limite > 0 && (
                          <div className="w-full bg-slate-800/80 h-2 rounded-full overflow-hidden">
                            <div 
                              className={`h-full transition-all duration-500 ${ultrapassou ? 'bg-rose-500' : 'bg-emerald-500'}`} 
                              style={{ width: `${porcentagem}%` }}
                            ></div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* METAS E COFRINHOS */}
              <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-5 rounded-2xl space-y-4 shadow-xl">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-200 flex items-center gap-2">
                      <PiggyBank className="w-4 h-4 text-emerald-400" /> Metas e Cofrinhos
                    </h2>
                    <p className="text-[11px] text-slate-400 mt-1">Separe dinheiro para seus objetivos. Pelo WhatsApp: "guardei 200 na viagem".</p>
                  </div>
                </div>

                <form onSubmit={criarMeta} className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <input type="text" placeholder="Meta (ex: Viagem, Reserva)" value={metaForm.nome} onChange={e => setMetaForm({ ...metaForm, nome: e.target.value })} className="sm:col-span-2 bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-200" />
                  <input type="number" step="0.01" placeholder="Valor (R$)" value={metaForm.valorAlvo} onChange={e => setMetaForm({ ...metaForm, valorAlvo: e.target.value })} className="bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-200" />
                  <input type="date" title="Prazo (opcional)" value={metaForm.prazo} onChange={e => setMetaForm({ ...metaForm, prazo: e.target.value })} className="bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200" />
                  <button type="submit" className="sm:col-span-4 bg-slate-800 hover:bg-slate-700 text-emerald-400 py-2.5 rounded-xl font-semibold text-xs transition">+ Criar Meta</button>
                </form>

                {metas.length === 0 ? (
                  <p className="text-xs text-slate-500 text-center py-2">Nenhuma meta ainda. Crie a primeira acima.</p>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    {metas.map(meta => {
                      const alvo = Number(meta.valorAlvo || 0);
                      const guardado = Number(meta.guardado || 0);
                      const pct = alvo > 0 ? Math.round((guardado / alvo) * 100) : 0;
                      const batida = guardado >= alvo && alvo > 0;
                      const porMes = guardarPorMes(meta);
                      const prazoVencido = meta.prazo && meta.prazo < hojeIso && !batida;
                      return (
                        <div key={meta.id} className={`p-4 rounded-xl border ${batida ? 'bg-emerald-950/20 border-emerald-500/40' : 'bg-slate-950/60 border-slate-800/80'}`}>
                          <div className="flex justify-between items-start gap-2 mb-2">
                            <div className="min-w-0">
                              <p className="font-medium text-sm text-slate-200 truncate">{meta.nome}</p>
                              <p className="text-[11px] text-slate-400">
                                R$ {guardado.toFixed(2)} de R$ {alvo.toFixed(2)}
                                {meta.prazo && <> • até {meta.prazo.split('-').reverse().join('/')}</>}
                              </p>
                            </div>
                            <span className={`text-xs font-bold shrink-0 ${batida ? 'text-emerald-400' : 'text-slate-300'}`}>{batida ? '🎉 ' : ''}{pct}%</span>
                          </div>
                          <div className="w-full bg-slate-800/80 h-2 rounded-full overflow-hidden mb-2">
                            <div className="h-full bg-emerald-500 transition-all duration-500" style={{ width: `${Math.min(pct, 100)}%` }}></div>
                          </div>
                          <p className="text-[11px] mb-3">
                            {batida ? (
                              <span className="text-emerald-400 font-semibold">Meta batida!</span>
                            ) : prazoVencido ? (
                              <span className="text-rose-400">Prazo passou • faltam R$ {(alvo - guardado).toFixed(2)}</span>
                            ) : porMes ? (
                              <span className="text-slate-400">Faltam R$ {(alvo - guardado).toFixed(2)} • guarde <strong className="text-emerald-400">R$ {porMes.toFixed(2)}/mês</strong></span>
                            ) : (
                              <span className="text-slate-400">Faltam R$ {(alvo - guardado).toFixed(2)}</span>
                            )}
                          </p>
                          <div className="flex items-center gap-2">
                            <button onClick={() => movimentarMeta(meta, 1)} className="flex-1 text-[11px] bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold py-1.5 rounded-lg transition">+ Guardar</button>
                            <button onClick={() => movimentarMeta(meta, -1)} disabled={guardado <= 0} className="flex-1 text-[11px] bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold py-1.5 rounded-lg transition disabled:opacity-60">− Retirar</button>
                            <button onClick={() => excluirMeta(meta)} className="text-slate-500 hover:text-rose-400 p-1"><Trash2 className="w-3.5 h-3.5" /></button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* GRÁFICOS */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-5 rounded-2xl flex flex-col items-center shadow-xl">
                  <div className="w-full flex justify-between items-center mb-3">
                    <h2 className="text-sm font-semibold text-slate-200">
                      {categoriaSelecionadaGrafico ? `Detalhes: ${categoriaSelecionadaGrafico}` : 'Despesas por Categoria'}
                    </h2>
                    {categoriaSelecionadaGrafico && (
                      <button 
                        onClick={() => setCategoriaSelecionadaGrafico(null)}
                        className="text-[10px] bg-slate-800 hover:bg-slate-700 text-slate-300 px-2.5 py-1 rounded-lg transition font-bold"
                      >
                        ← Voltar
                      </button>
                    )}
                  </div>
                  
                  {dadosGraficoDespesas.length === 0 ? (
                    <div className="h-48 flex items-center justify-center text-xs text-slate-500">Sem despesas registradas</div>
                  ) : (
                    <div className="w-full h-48 relative">
                      <ResponsiveContainer width="100%" height="100%">
                        <PieChart>
                          <Pie 
                            data={dadosGraficoDespesas} 
                            dataKey="value" 
                            nameKey="name" 
                            cx="50%" cy="50%" outerRadius={60} 
                            label 
                            onClick={(data) => {
                              if (!categoriaSelecionadaGrafico) setCategoriaSelecionadaGrafico(data.name);
                            }}
                            style={{ cursor: !categoriaSelecionadaGrafico ? 'pointer' : 'default' }}
                          >
                            {dadosGraficoDespesas.map((entry, index) => (
                              <Cell key={`cell-${index}`} fill={CORES_GRAFICO[index % CORES_GRAFICO.length]} />
                            ))}
                          </Pie>
                          <Tooltip contentStyle={{ backgroundColor: '#ffffff', borderColor: '#e2e8f0', borderRadius: '12px', fontSize: '12px', color: '#0f172a', boxShadow: '0 8px 24px -6px rgb(15 23 42 / 0.10)' }} />
                        </PieChart>
                      </ResponsiveContainer>
                    </div>
                  )}
                  {!categoriaSelecionadaGrafico && dadosGraficoDespesas.length > 0 && (
                    <p className="text-[10px] text-emerald-500/70 mt-2 animate-pulse font-medium">💡 Clique numa fatia para ver os detalhes</p>
                  )}
                </div>

                <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-5 rounded-2xl flex flex-col items-center shadow-xl">
                  <h2 className="text-sm font-semibold text-slate-200 mb-3 w-full text-left">Fatura Atual por Cartão</h2>
                  <div className="w-full h-48">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={dadosCartoesGrafico}>
                        <XAxis dataKey="name" stroke="#94a3b8" fontSize={12} />
                        <YAxis stroke="#94a3b8" fontSize={12} />
                        <Tooltip contentStyle={{ backgroundColor: '#ffffff', borderColor: '#e2e8f0', borderRadius: '12px', fontSize: '12px', color: '#0f172a', boxShadow: '0 8px 24px -6px rgb(15 23 42 / 0.10)' }} />
                        <Bar dataKey="gasto" fill="#34d399" radius={[6, 6, 0, 0]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              </div>
            </>
          )}

          {/* ================================================================
              ABA 2: MOVIMENTAÇÃO (EXTRATO)
          ================================================================ */}
          {abaAtiva === 'movimentacao' && (
            <div className="space-y-6">
              <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-5 rounded-2xl shadow-xl">
                <div className="flex justify-between items-center flex-wrap gap-4">
                  <div>
                    <h2 className="text-lg font-bold flex items-center gap-2">
                      <FileText className="w-5 h-5 text-emerald-400" /> Extrato de Movimentação ({filtroMesAno})
                    </h2>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Entradas, saídas, transferências, pagamentos de fatura e a projeção da fatura no dia do vencimento.
                    </p>
                  </div>
                  <button 
                    onClick={exportarParaExcel}
                    className="bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 px-4 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 transition"
                  >
                    📥 Exportar para Excel
                  </button>
                </div>
              </div>

              <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-4 rounded-2xl space-y-3 shadow-xl">
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-500 absolute left-3.5 top-3" />
                  <input 
                    type="text" placeholder="Pesquisar por descrição, categoria ou subcategoria..."
                    value={pesquisaExtrato} onChange={e => setPesquisaExtrato(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-10 pr-4 py-2.5 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
                  />
                </div>
                <div className="flex gap-2 flex-wrap">
                  {[
                    { id: 'TODOS', label: 'Todos' },
                    { id: 'RECEITA', label: '🟢 Entradas' },
                    { id: 'DESPESA', label: '🔴 Saídas (Pix/Débito)' },
                    { id: 'CREDITO', label: '💳 Compras no Crédito' },
                    { id: 'FATURA', label: '📅 Faturas & Pagamentos' }
                  ].map(f => (
                    <button
                      key={f.id} onClick={() => setFiltroTipoExtrato(f.id)}
                      className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition ${filtroTipoExtrato === f.id ? 'bg-emerald-500 text-slate-950' : 'bg-slate-950 text-slate-400 border border-slate-800'}`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
                <div className="flex gap-2 flex-wrap items-center pt-3 border-t border-slate-800">
                  <span className="text-xs text-slate-400">Ordenar por:</span>
                  {[
                    { id: 'LANCAMENTO', label: 'Data de lançamento' },
                    { id: 'VENCIMENTO', label: 'Data de vencimento' }
                  ].map(o => (
                    <button
                      key={o.id} type="button" aria-pressed={ordemExtrato.campo === o.id}
                      onClick={() => mudarOrdemExtrato({ campo: o.id })}
                      className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition ${ordemExtrato.campo === o.id ? 'bg-emerald-500 text-slate-950' : 'bg-slate-950 text-slate-400 border border-slate-800'}`}
                    >
                      {o.label}
                    </button>
                  ))}
                  <button
                    type="button" title="Inverter a ordem"
                    onClick={() => mudarOrdemExtrato({ direcao: ordemExtrato.direcao === 'DESC' ? 'ASC' : 'DESC' })}
                    className="px-3 py-1.5 rounded-xl text-xs font-semibold transition bg-slate-950 text-slate-400 border border-slate-800 flex items-center gap-1.5"
                  >
                    {ordemExtrato.direcao === 'DESC' ? <ArrowDown className="w-3.5 h-3.5" /> : <ArrowUp className="w-3.5 h-3.5" />}
                    {ordemExtrato.direcao === 'DESC' ? 'Mais recentes primeiro' : 'Mais antigas primeiro'}
                  </button>
                </div>
              </div>

              <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-5 rounded-2xl space-y-3 shadow-xl">
                {listaMovimentacaoExtrato.length === 0 ? (
                  <p className="text-sm text-slate-500 py-8 text-center">Nenhuma movimentação encontrada para este filtro.</p>
                ) : (
                  listaMovimentacaoExtrato.map(item => (
                    <div 
                      key={item.id} 
                      className={`flex items-center justify-between p-4 rounded-xl border transition ${
                        item.isLinhaFatura 
                          ? 'bg-amber-500/10 border-amber-500/40' 
                          : item.metodo === 'PAGAMENTO_FATURA'
                            ? 'bg-sky-500/10 border-sky-500/40'
                            : 'bg-slate-950/70 border-slate-800/80'
                      }`}
                    >
                      <div className="flex items-center gap-3.5">
                        <div className={`w-9 h-9 rounded-xl flex items-center justify-center ${
                          item.isLinhaFatura 
                            ? 'bg-amber-500/20 text-amber-400' 
                            : item.metodo === 'PAGAMENTO_FATURA'
                              ? 'bg-sky-500/20 text-sky-400'
                              : item.tipo === 'RECEITA' 
                                ? 'bg-emerald-500/10 text-emerald-400' 
                                : 'bg-rose-500/10 text-rose-400'
                        }`}>
                          {item.isLinhaFatura || item.metodo === 'PAGAMENTO_FATURA' ? <CreditCard className="w-4 h-4" /> : item.tipo === 'RECEITA' ? <TrendingUp className="w-4 h-4" /> : <TrendingDown className="w-4 h-4" />}
                        </div>
                        <div>
                          <p className="font-semibold text-sm text-slate-100 flex items-center gap-2 flex-wrap">
                            {item.descricao}
                            {item.isLinhaFatura && (
                              <span className="text-[10px] bg-amber-500 text-slate-950 font-bold px-2 py-0.5 rounded-full">
                                TOTAL DA FATURA NO VENCIMENTO
                              </span>
                            )}
                            {item.metodo === 'PAGAMENTO_FATURA' && (
                              <span className="text-[10px] bg-sky-500 text-slate-950 font-bold px-2 py-0.5 rounded-full">
                                PAGAMENTO DE FATURA
                              </span>
                            )}
                            {!item.isLinhaFatura && item.pago === false && (
                              <span className="text-[10px] bg-rose-500/20 text-rose-300 border border-rose-500/30 px-2 py-0.5 rounded-full">
                                Em Aberto
                              </span>
                            )}
                          </p>
                          <p className="text-xs text-slate-400 mt-0.5">
                            {dataLancamento(item) && <>Lançamento: <strong>{formatarDataBR(dataLancamento(item))}</strong> • </>}Vencimento/Fatura: <strong>{formatarDataBR(item.data_vencimento)}</strong> • <span className="text-emerald-400 font-medium">{item.categoria} &gt; {item.subcategoria || 'Geral'}</span> • <span className="text-slate-300">{item.cartao_nome ? `Cartão ${item.cartao_nome}` : `${item.metodo} (${item.banco_nome || 'Geral'})`}</span>
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-3">
                        <span className={`font-bold text-sm ${item.isLinhaFatura ? 'text-amber-400' : item.tipo === 'RECEITA' ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {item.tipo === 'RECEITA' ? '+' : '-'} R$ {Number(item.valor || 0).toFixed(2)}
                        </span>
                        {!item.isLinhaFatura && (
                          <>
                            <button onClick={() => iniciarEdicaoTransacao(item)} className="text-slate-400 hover:text-sky-400 p-1">
                              <Edit3 className="w-4 h-4" />
                            </button>
                            <button onClick={() => iniciarExclusaoTransacao(item)} className="text-slate-500 hover:text-rose-400 p-1">
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {/* ================================================================
              ABA 3: CONTAS A VENCER & A RECEBER (INCLUI FATURAS POR VENCIMENTO)
          ================================================================ */}
          {abaAtiva === 'vencimentos' && (
            <div className="space-y-6">
              <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-6 rounded-2xl space-y-4 shadow-xl">
                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
                  <div>
                    <h2 className="text-lg font-bold flex items-center gap-2">
                      <Clock className="w-5 h-5 text-amber-400" /> A Vencer & Receber ({filtroMesAno})
                    </h2>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Contas agendadas, valores a receber e faturas de cartão ordenadas pela data de vencimento.
                    </p>
                  </div>
                  <div className="flex gap-2 flex-wrap">
                    <button 
                      onClick={recalcularFaturasBanco}
                      className="bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/30 px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition"
                    >
                      <RefreshCw className="w-3.5 h-3.5" /> Corrigir Faturas no Banco
                    </button>
                    <button 
                      onClick={dispararTesteAlertaWhatsApp}
                      className="bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/30 px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition"
                    >
                      <BellRing className="w-3.5 h-3.5" /> Testar Alerta
                    </button>
                  </div>
                </div>

                {/* RESUMO RÁPIDO DA ABA A VENCER & RECEBER */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
                  <div className="bg-slate-950/70 border border-slate-800 p-3.5 rounded-xl">
                    <span className="text-[10px] uppercase font-bold text-rose-400 block">Contas a Pagar (Em Aberto)</span>
                    <strong className="text-base text-slate-100 mt-0.5 block">
                      R$ {listaContasVencerReceber.filter(t => !t.pago && t.tipo === 'DESPESA' && !t.isLinhaFatura).reduce((a, b) => a + Number(b.valor || 0), 0).toFixed(2)}
                    </strong>
                  </div>
                  <div className="bg-slate-950/70 border border-sky-500/30 p-3.5 rounded-xl">
                    <span className="text-[10px] uppercase font-bold text-sky-400 block">Faturas de Cartão (Em Aberto)</span>
                    <strong className="text-base text-sky-300 mt-0.5 block">
                      R$ {listaContasVencerReceber.filter(t => !t.pago && t.isLinhaFatura).reduce((a, b) => a + Number(b.valor || 0), 0).toFixed(2)}
                    </strong>
                  </div>
                  <div className="bg-slate-950/70 border border-emerald-500/30 p-3.5 rounded-xl">
                    <span className="text-[10px] uppercase font-bold text-emerald-400 block">Valores a Receber (Em Aberto)</span>
                    <strong className="text-base text-emerald-300 mt-0.5 block">
                      R$ {listaContasVencerReceber.filter(t => !t.pago && t.tipo === 'RECEITA').reduce((a, b) => a + Number(b.valor || 0), 0).toFixed(2)}
                    </strong>
                  </div>
                </div>

                <form onSubmit={lancarContaAgendada} className="grid grid-cols-1 sm:grid-cols-6 gap-3 pt-2">
                  <input 
                    type="text" required placeholder="Descrição (ex: Conta de Água)" value={formAgendamento.descricao}
                    onChange={e => setFormAgendamento({ ...formAgendamento, descricao: e.target.value })}
                    className="sm:col-span-2 bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200"
                  />
                  <input 
                    type="number" step="0.01" required placeholder="Valor (R$)" value={formAgendamento.valor}
                    onChange={e => setFormAgendamento({ ...formAgendamento, valor: e.target.value })}
                    className="bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200"
                  />
                  <input 
                    type="date" required value={formAgendamento.data_vencimento}
                    onChange={e => setFormAgendamento({ ...formAgendamento, data_vencimento: e.target.value })}
                    className="bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200"
                  />
                  <select 
                    value={formAgendamento.tipo}
                    onChange={e => setFormAgendamento({ ...formAgendamento, tipo: e.target.value })}
                    className="bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200"
                  >
                    <option value="DESPESA">🔴 Conta a Pagar</option>
                    <option value="RECEITA">🟢 Valor a Receber</option>
                  </select>
                  <select 
                    value={formAgendamento.categoria}
                    onChange={e => {
                      const c = e.target.value;
                      setFormAgendamento({ ...formAgendamento, categoria: c, subcategoria: (subcategorias[c] || ['Geral'])[0] });
                    }}
                    className="bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200"
                  >
                    {categorias.map(cat => <option key={cat} value={cat}>{cat}</option>)}
                  </select>
                  <button type="submit" className="sm:col-span-6 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold py-2.5 rounded-xl text-xs transition">
                    + Agendar Conta com Vencimento
                  </button>
                </form>
              </div>

              <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-4 rounded-2xl grid grid-cols-1 sm:grid-cols-4 gap-3 shadow-xl">
                <input 
                  type="text" placeholder="🔍 Filtrar por nome..." value={filtroVencNome}
                  onChange={e => setFiltroVencNome(e.target.value)}
                  className="bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-200"
                />
                <select 
                  value={filtroVencCat} onChange={e => setFiltroVencCat(e.target.value)}
                  className="bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-200"
                >
                  <option value="TODAS">Todas as Categorias</option>
                  {categorias.map(cat => <option key={cat} value={cat}>{cat}</option>)}
                </select>
                <select 
                  value={filtroVencStatus} onChange={e => setFiltroVencStatus(e.target.value)}
                  className="bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-200"
                >
                  <option value="TODOS">Status: Todos</option>
                  <option value="ABERTO">⏳ Em Aberto (A Vencer)</option>
                  <option value="PAGO">✅ Pago / Recebido</option>
                </select>
                <select 
                  value={filtroVencData} onChange={e => setFiltroVencData(e.target.value)}
                  className="bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-200"
                >
                  <option value="TODOS">Vencimento: Todo o Mês</option>
                  <option value="PROXIMOS_5_DIAS">🔥 Próximos 5 Dias</option>
                  <option value="VENCIDOS">🚨 Atrasados / Vencidos</option>
                </select>
              </div>

              <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-5 rounded-2xl space-y-3 shadow-xl">
                {listaContasVencerReceber.length === 0 ? (
                  <p className="text-sm text-slate-500 py-8 text-center">Nenhuma conta ou fatura encontrada para os filtros selecionados.</p>
                ) : (
                  listaContasVencerReceber.map(t => (
                    <div key={t.id} className={`p-4 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${t.pago ? 'bg-emerald-950/10 border-emerald-500/20' : t.isLinhaFatura ? 'bg-sky-950/20 border-sky-500/40' : 'bg-slate-950/80 border-amber-500/30'}`}>
                      <div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className={`text-[10px] font-bold px-2 py-0.5 rounded-md ${t.tipo === 'RECEITA' ? 'bg-emerald-500/20 text-emerald-300' : t.isLinhaFatura ? 'bg-sky-500/20 text-sky-300' : 'bg-rose-500/20 text-rose-300'}`}>
                            {t.tipo === 'RECEITA' ? 'A RECEBER' : t.isLinhaFatura ? '💳 FATURA CARTÃO' : 'A PAGAR'}
                          </span>
                          <p className="font-semibold text-sm text-slate-100">{t.descricao}</p>
                          <span className="text-xs text-emerald-400">({t.categoria} &gt; {t.subcategoria || 'Geral'})</span>
                        </div>
                        <p className="text-xs text-slate-400 mt-1">
                          Vencimento: <strong className={t.isLinhaFatura ? 'text-sky-400' : 'text-amber-300'}>{formatarDataBR(t.data_vencimento)}</strong> • Status: <strong>{t.pago ? `Pago (${t.banco_nome || t.metodo})` : 'Em Aberto'}</strong>
                        </p>
                      </div>

                      <div className="flex items-center gap-3 self-end sm:self-center">
                        <span className={`font-bold text-sm ${t.tipo === 'RECEITA' ? 'text-emerald-400' : t.isLinhaFatura ? 'text-sky-300' : 'text-rose-400'}`}>
                          R$ {Number(t.valor || 0).toFixed(2)}
                        </span>
                        <button
                          onClick={() => {
                            if (t.isLinhaFatura) {
                              if (t.pago) {
                                setAbaAtiva('cartoes');
                                setCartaoSelecionadoFatura(t.cartao_nome);
                              } else {
                                const cartaoObj = resumoCartoes.find(c => c.nome === t.cartao_nome);
                                if (cartaoObj) abrirModalPagamentoFatura(cartaoObj);
                              }
                            } else {
                              clicarDarBaixaConta(t);
                            }
                          }}
                          className={`px-3 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-1 transition ${
                            t.pago ? 'bg-slate-800 text-emerald-400 hover:bg-slate-700' : t.isLinhaFatura ? 'bg-sky-500 hover:bg-sky-400 text-slate-950' : 'bg-amber-500 hover:bg-amber-400 text-slate-950'
                          }`}
                        >
                          {t.pago ? <><CheckCircle2 className="w-3.5 h-3.5" /> {t.isLinhaFatura ? 'Fatura Paga' : 'Pago'}</> : t.isLinhaFatura ? <><CreditCard className="w-3.5 h-3.5" /> Pagar Fatura</> : <><Zap className="w-3.5 h-3.5" /> Dar Baixa</>}
                        </button>
                        
                        {t.isLinhaFatura && (
                          <button 
                            onClick={() => { setAbaAtiva('cartoes'); setCartaoSelecionadoFatura(t.cartao_nome); }}
                            className="text-xs bg-slate-800 hover:bg-slate-700 text-sky-300 px-2.5 py-1.5 rounded-xl font-medium"
                            title="Ver compras desta fatura"
                          >
                            Detalhes
                          </button>
                        )}
                        {!t.isLinhaFatura && (
                          <button onClick={() => iniciarEdicaoTransacao(t)} className="text-slate-400 hover:text-sky-400 p-1"><Edit3 className="w-4 h-4" /></button>
                        )}
                        {!t.isLinhaFatura && (
                          <button onClick={() => iniciarExclusaoTransacao(t)} className="text-slate-500 hover:text-rose-400 p-1"><Trash2 className="w-4 h-4" /></button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-5 rounded-2xl space-y-4 shadow-xl">
                <div>
                  <h3 className="text-sm font-bold text-slate-200 flex items-center gap-2">
                    <BellRing className="w-4 h-4 text-emerald-400" /> Contas Fixas e Lançamentos Recorrentes
                  </h3>
                  <p className="text-[11px] text-slate-400 mt-1">Lembrete no WhatsApp antes do vencimento e, se quiser, lançamento automático todo mês.</p>
                </div>
                <form onSubmit={adicionarContaFixa} className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <input type="text" placeholder="Nome (ex: Aluguel, Salário, Netflix)" value={fixaNome} onChange={e => setFixaNome(e.target.value)} className="sm:col-span-2 bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-200" />
                  <input type="number" step="0.01" placeholder={fixaParcelada ? 'Valor da parcela (R$)' : 'Valor (R$)'} value={fixaValor} onChange={e => setFixaValor(e.target.value)} className="bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-200" />
                  <input type="number" min="1" max="31" placeholder="Dia (ex: 15)" value={fixaDia} onChange={e => setFixaDia(e.target.value)} className="bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-200" />

                  <select value={fixaTipo} onChange={e => { setFixaTipo(e.target.value); setFixaCategoria(e.target.value === 'RECEITA' ? 'Receita' : 'Contas'); if (e.target.value === 'RECEITA' && fixaRecorrencia === 'CREDITO') setFixaRecorrencia('LEMBRETE'); }} className="bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200">
                    <option value="DESPESA">Despesa</option>
                    <option value="RECEITA">Receita</option>
                  </select>
                  <select value={fixaRecorrencia} onChange={e => { setFixaRecorrencia(e.target.value); setFixaConta(''); }} className="sm:col-span-2 bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200">
                    <option value="LEMBRETE">Só lembrar (não lançar sozinho)</option>
                    <option value="A_PAGAR">{fixaTipo === 'RECEITA' ? 'Lançar "a receber" no início do mês' : 'Lançar "a pagar" no início do mês'}</option>
                    <option value="DEBITO_AUTOMATICO">{fixaTipo === 'RECEITA' ? 'Lançar como recebido no dia (cai na conta)' : 'Débito automático: lançar como pago no dia'}</option>
                    {fixaTipo === 'DESPESA' && <option value="CREDITO">Cobrança no cartão: lançar na fatura no dia</option>}
                  </select>
                  <select value={fixaCategoria} onChange={e => setFixaCategoria(e.target.value)} className="bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200">
                    {categorias.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>

                  <select aria-label="Duração" value={fixaParcelada ? 'PARCELADO' : 'FIXO'} onChange={e => setFixaParcelada(e.target.value === 'PARCELADO')} className={`${fixaParcelada ? '' : 'sm:col-span-4'} self-end bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200`}>
                    <option value="FIXO">Fixo (todo mês, sem fim)</option>
                    <option value="PARCELADO">Parcelado</option>
                  </select>
                  {fixaParcelada && (
                    <>
                      <label className="text-[10px] text-slate-400 space-y-1">
                        <span>Quantas parcelas</span>
                        <input type="number" min="2" max="480" placeholder="Ex: 15" value={fixaParcelas} onChange={e => setFixaParcelas(e.target.value)} className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-200" />
                      </label>
                      <label className="text-[10px] text-slate-400 space-y-1">
                        <span>Próxima parcela (nº)</span>
                        <input type="number" min="1" max={fixaParcelas || 480} value={fixaParcelaInicial} onChange={e => setFixaParcelaInicial(e.target.value)} className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-200" />
                      </label>
                      <label className="text-[10px] text-slate-400 space-y-1">
                        <span>Ela vence em</span>
                        <select value={fixaMesEfetivo} onChange={e => setFixaMesInicial(e.target.value)} className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200">
                          {Array.from({ length: 13 }, (_, i) => somarMeses(hojeIso.slice(0, 7), i)).map(m => <option key={m} value={m}>{mesBR(m)}</option>)}
                        </select>
                      </label>
                      {Number(fixaParcelas) >= 2 && Number(fixaParcelaInicial) >= 1 && Number(fixaParcelaInicial) <= Number(fixaParcelas) && (
                        <p className="sm:col-span-4 text-[11px] text-emerald-400">
                          Da parcela {fixaParcelaInicial}/{fixaParcelas} em {mesBR(fixaMesEfetivo)} até a {fixaParcelas}/{fixaParcelas} em {mesBR(somarMeses(fixaMesEfetivo, Number(fixaParcelas) - Number(fixaParcelaInicial)))}
                          {Number(fixaValor) > 0 && ` • falta ${fixaTipo === 'RECEITA' ? 'receber' : 'pagar'} R$ ${(Number(fixaValor) * (Number(fixaParcelas) - Number(fixaParcelaInicial) + 1)).toFixed(2)}`}
                        </p>
                      )}
                    </>
                  )}

                  {fixaRecorrencia === 'DEBITO_AUTOMATICO' && (
                    <select value={fixaConta || bancos[0]?.nome || ''} onChange={e => setFixaConta(e.target.value)} className="sm:col-span-4 bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200">
                      {bancos.length === 0 && <option value="">Cadastre uma conta bancária primeiro</option>}
                      {bancos.map(b => <option key={b.id} value={b.nome}>{fixaTipo === 'RECEITA' ? 'Cai na conta: ' : 'Debitar da conta: '}{b.nome}</option>)}
                    </select>
                  )}
                  {fixaRecorrencia === 'CREDITO' && (
                    <select value={fixaConta || cartoes[0]?.nome || ''} onChange={e => setFixaConta(e.target.value)} className="sm:col-span-4 bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200">
                      {cartoes.length === 0 && <option value="">Cadastre um cartão primeiro</option>}
                      {cartoes.map(c => <option key={c.id} value={c.nome}>Cobrar no cartão: {c.nome}</option>)}
                    </select>
                  )}
                  <button type="submit" className="sm:col-span-4 bg-slate-800 hover:bg-slate-700 text-emerald-400 py-2.5 rounded-xl font-semibold text-xs transition">+ Adicionar Conta Fixa</button>
                </form>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {contasFixas.map(cf => {
                    const doMes = transacoesFiltradas.filter(
                      t => t.conta_fixa_id === cf.id || t.descricao?.toLowerCase().includes(cf.nome.toLowerCase())
                    );
                    const jaPaga = doMes.some(t => t.pago !== false);
                    // Lançada automaticamente "a pagar": a baixa marca ESSE lançamento como pago (não cria outro)
                    const emAberto = doMes.find(t => t.pago === false);
                    const receita = cf.tipo === 'RECEITA';
                    const parcela = parcelaDaContaFixa(cf, filtroMesAno); // null = fixa, sem fim
                    return (
                      <div key={cf.id} className="p-3.5 rounded-xl bg-slate-950/70 border border-slate-800 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-xs font-bold text-slate-200">{cf.nome} {receita && <span className="text-[10px] font-semibold text-emerald-400">• receita</span>}</p>
                          <p className="text-[11px] text-slate-400">Todo dia {cf.diaVencimento} • R$ {Number(cf.valorPadrao).toFixed(2)}</p>
                          {parcela && (
                            <p className="text-[11px] text-amber-400">
                              {parcela.ativa ? `Parcela ${parcela.numero}/${parcela.total}` : `Parcelado em ${parcela.total}x`} • última em {mesBR(somarMeses(cf.mes_inicial, parcela.total - Number(cf.parcela_inicial || 1)))}
                            </p>
                          )}
                          <p className={`text-[10px] mt-0.5 ${cf.recorrencia && cf.recorrencia !== 'LEMBRETE' ? 'text-emerald-400' : 'text-slate-500'}`}>🔁 {descreverRecorrencia(cf)}</p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {parcela && !parcela.ativa ? (
                            <span className="text-[11px] text-slate-400 font-semibold bg-slate-800 px-2.5 py-1 rounded-lg">{parcela.comecou ? 'Parcelas encerradas' : `Começa em ${mesBR(cf.mes_inicial)}`}</span>
                          ) : jaPaga ? (
                            <span className="text-[11px] text-emerald-400 font-semibold bg-emerald-500/10 px-2.5 py-1 rounded-lg">{receita ? 'Recebido no mês' : 'Pago no mês'}</span>
                          ) : emAberto ? (
                            <button onClick={() => clicarDarBaixaConta(emAberto)} className="text-[11px] bg-amber-500 text-slate-950 font-semibold px-2.5 py-1 rounded-lg">Dar Baixa</button>
                          ) : (
                            <button onClick={() => pagarContaFixaRapido(cf)} className="text-[11px] bg-amber-500 text-slate-950 font-semibold px-2.5 py-1 rounded-lg">Dar Baixa</button>
                          )}
                          <button onClick={() => excluirContaFixa(cf.id)} className="text-slate-500 hover:text-rose-400 p-1"><Trash2 className="w-3.5 h-3.5" /></button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* ================================================================
              ABA 4: SALDOS & TRANSFERÊNCIAS
          ================================================================ */}
          {abaAtiva === 'saldos' && (
            <div className="space-y-6">
              <div className="bg-gradient-to-r from-emerald-950/40 via-slate-900 to-slate-900 border border-emerald-500/30 p-6 rounded-2xl flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 shadow-xl">
                <div>
                  <span className="text-xs uppercase font-bold tracking-wider text-emerald-400">Patrimônio Líquido Disponível</span>
                  <h2 className={`text-3xl font-bold mt-1 ${saldoTotalBancos >= 0 ? 'text-slate-100' : 'text-rose-400'}`}>
                    R$ {saldoTotalBancos.toFixed(2)}
                  </h2>
                  <p className="text-xs text-slate-400 mt-1">
                    Calculado a partir do Saldo Inicial + Entradas - Saídas (incluindo transferências e faturas pagas).
                  </p>
                </div>
                <button 
                  onClick={() => setAbaAtiva('bancos')}
                  className="bg-slate-800 hover:bg-slate-700 text-slate-200 px-4 py-2.5 rounded-xl text-xs font-semibold transition"
                >
                  + Editar Contas / Saldo Inicial
                </button>
              </div>

              <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-5 rounded-2xl space-y-4 shadow-xl">
                <h3 className="text-sm font-bold text-slate-200 flex items-center gap-2">
                  <ArrowRightLeft className="w-4 h-4 text-sky-400" /> Transferência entre Contas Bancárias
                </h3>
                <form onSubmit={realizarTransferenciaEntreContas} className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <div>
                    <label className="text-[11px] text-slate-400 block mb-1">Saiu de (Origem)</label>
                    <select
                      value={formTransferencia.bancoOrigem}
                      onChange={e => setFormTransferencia({ ...formTransferencia, bancoOrigem: e.target.value })}
                      className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200"
                    >
                      {bancos.map(b => <option key={b.id || b.nome} value={b.nome}>{b.nome}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-400 block mb-1">Entrou em (Destino)</label>
                    <select
                      value={formTransferencia.bancoDestino}
                      onChange={e => setFormTransferencia({ ...formTransferencia, bancoDestino: e.target.value })}
                      className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200"
                    >
                      {bancos.map(b => <option key={b.id || b.nome} value={b.nome}>{b.nome}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-400 block mb-1">Valor (R$)</label>
                    <input
                      type="number" step="0.01" required placeholder="0,00"
                      value={formTransferencia.valor}
                      onChange={e => setFormTransferencia({ ...formTransferencia, valor: e.target.value })}
                      className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200"
                    />
                  </div>
                  <div className="flex items-end">
                    <button type="submit" className="w-full bg-sky-500 hover:bg-sky-400 text-slate-950 font-semibold py-2.5 rounded-xl text-xs transition">
                      🔄 Transferir Agora
                    </button>
                  </div>
                </form>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {saldosPorBanco.map(b => (
                  <div key={b.id || b.nome} className={`backdrop-blur-xl border p-5 rounded-2xl space-y-4 shadow-xl ${b.emChequeEspecial ? 'bg-rose-950/20 border-rose-500/50' : 'bg-slate-900/60 border-slate-800/80'}`}>
                    <div className="flex justify-between items-start">
                      <div>
                        <span className="text-[10px] uppercase font-bold text-sky-400">{b.tipo}</span>
                        <h3 className="text-lg font-bold text-slate-100 flex items-center gap-2">
                          {b.nome}
                          {b.emChequeEspecial && (
                            <span className="text-[10px] bg-rose-500 text-slate-950 font-bold px-2 py-0.5 rounded-full">
                              CHEQUE ESPECIAL
                            </span>
                          )}
                        </h3>
                      </div>
                      <div className="w-10 h-10 rounded-xl bg-sky-500/10 text-sky-400 flex items-center justify-center">
                        <Landmark className="w-5 h-5" />
                      </div>
                    </div>

                    <div className="bg-slate-950/80 border border-slate-800/80 p-4 rounded-xl">
                      <span className="text-xs text-slate-400 block">Saldo Atual Disponível</span>
                      <strong className={`text-2xl font-bold ${b.saldoAtualConta >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                        R$ {b.saldoAtualConta.toFixed(2)}
                      </strong>
                    </div>

                    <div className="grid grid-cols-3 gap-2 text-center text-xs bg-slate-950/50 p-3 rounded-xl border border-slate-800/50">
                      <div>
                        <span className="block text-[10px] text-slate-500">Saldo Inicial</span>
                        <strong className="text-slate-300">R$ {Number(b.saldoInicial || 0).toFixed(2)}</strong>
                      </div>
                      <div className="border-x border-slate-800">
                        <span className="block text-[10px] text-slate-500">Entradas</span>
                        <strong className="text-emerald-400">+ R$ {b.entradasBanco.toFixed(2)}</strong>
                      </div>
                      <div>
                        <span className="block text-[10px] text-slate-500">Saídas</span>
                        <strong className="text-rose-400">- R$ {b.saidasBanco.toFixed(2)}</strong>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* ================================================================
              ABA 5: CARTÃO DE CRÉDITO & RESUMO CONSOLIDADO
          ================================================================ */}
          {abaAtiva === 'cartoes' && (
            <div className="space-y-6">
              <div className="bg-gradient-to-br from-slate-900 via-slate-900 to-emerald-950/20 backdrop-blur-xl border border-slate-800/80 p-6 rounded-2xl space-y-5 shadow-xl">
                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
                  <div>
                    <h2 className="text-lg font-bold flex items-center gap-2">
                      <CreditCard className="w-5 h-5 text-emerald-400" /> Resumo dos Cartões de Crédito ({filtroMesAno})
                    </h2>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Visão geral de faturas abertas, datas de fechamento/vencimento, limite comprometido (incluindo parcelas futuras) e limite livre.
                    </p>
                  </div>
                  <button
                    onClick={() => setAbaAtiva('vencimentos')}
                    className="text-xs bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 border border-sky-500/30 px-3.5 py-2 rounded-xl font-semibold transition whitespace-nowrap"
                  >
                    Ver Vencimentos →
                  </button>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div className="bg-slate-950/80 border border-slate-800 p-3.5 rounded-xl">
                    <span className="text-[10px] uppercase font-bold text-slate-400 block">Faturas em Aberto ({filtroMesAno})</span>
                    <strong className="text-lg text-rose-400 mt-0.5 block">
                      R$ {totaisGeraisCartoes.faturasEmAbertoMes.toFixed(2)}
                    </strong>
                  </div>
                  <div className="bg-slate-950/80 border border-slate-800 p-3.5 rounded-xl">
                    <span className="text-[10px] uppercase font-bold text-slate-400 block">Limite Total Somado</span>
                    <strong className="text-lg text-slate-100 mt-0.5 block">
                      R$ {totaisGeraisCartoes.limiteTotal.toFixed(2)}
                    </strong>
                  </div>
                  <div className="bg-slate-950/80 border border-slate-800 p-3.5 rounded-xl">
                    <span className="text-[10px] uppercase font-bold text-amber-400 block">Total Comprometido</span>
                    <strong className="text-lg text-amber-300 mt-0.5 block">
                      R$ {totaisGeraisCartoes.comprometidoTotalGeral.toFixed(2)}
                    </strong>
                  </div>
                  <div className="bg-slate-950/80 border border-emerald-500/30 p-3.5 rounded-xl">
                    <span className="text-[10px] uppercase font-bold text-emerald-400 block">Limite Disponível</span>
                    <strong className={`text-lg mt-0.5 block ${totaisGeraisCartoes.disponivelTotalGeral >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                      R$ {totaisGeraisCartoes.disponivelTotalGeral.toFixed(2)}
                    </strong>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {resumoCartoes.map(c => (
                  <div key={c.id || c.nome} className={`p-5 rounded-2xl border space-y-4 shadow-xl transition ${c.estourado ? 'bg-rose-950/20 border-rose-500/40' : c.alerta80 ? 'bg-amber-950/15 border-amber-500/40' : 'bg-slate-900/60 border-slate-800/80'}`}>
                    <div className="flex justify-between items-start">
                      <div>
                        <span className="text-[10px] uppercase font-bold tracking-wider text-slate-400">{c.banco || 'Cartão de Crédito'}</span>
                        <h3 className="text-lg font-bold text-slate-100 flex items-center gap-2 flex-wrap">
                          {c.nome}
                          {c.isMelhorDiaHoje && (
                            <span className="text-[10px] bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 px-2 py-0.5 rounded-full font-semibold">
                              ⭐ Melhor Dia
                            </span>
                          )}
                          {c.faturaJaPaga && (
                            <span className="text-[10px] bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 px-2 py-0.5 rounded-full font-semibold">
                              ✅ Fatura Paga
                            </span>
                          )}
                        </h3>
                      </div>
                      <button 
                        onClick={() => abrirModalPagamentoFatura(c)}
                        className="bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold text-xs px-3.5 py-2 rounded-xl transition shadow-md shadow-emerald-500/10"
                      >
                        Pagar Fatura
                      </button>
                    </div>

                    <div className="grid grid-cols-3 gap-2 bg-slate-950/70 p-3 rounded-xl border border-slate-800/70 text-center">
                      <div>
                        <span className="block text-[10px] text-slate-400 uppercase">Fechamento</span>
                        <strong className="text-xs text-slate-200">Dia {c.diaFechamento || 5}</strong>
                      </div>
                      <div className="border-x border-slate-800">
                        <span className="block text-[10px] text-slate-400 uppercase">Vencimento</span>
                        <strong className="text-xs text-amber-400">{formatarDataBR(c.dataVencimentoFatura)}</strong>
                      </div>
                      <div>
                        <span className="block text-[10px] text-emerald-400 uppercase font-semibold">Melhor Dia</span>
                        <strong className="text-xs text-emerald-300">Dia {c.diaFechamento || 5}</strong>
                      </div>
                    </div>

                    <div className="space-y-2">
                      <div className="flex justify-between text-xs">
                        <span className="text-slate-400">Fatura ({filtroMesAno}): <strong className="text-rose-400">R$ {c.faturaMes.toFixed(2)}</strong> <span className="text-[11px] text-slate-500">({c.qtdLancamentosMes} itens)</span></span>
                        <span className="text-slate-400">Disponível: <strong className="text-emerald-400">R$ {c.disponivel.toFixed(2)}</strong></span>
                      </div>
                      <div className="w-full bg-slate-800 h-2.5 rounded-full overflow-hidden">
                        <div 
                          className={`h-full transition-all duration-500 ${c.estourado ? 'bg-rose-500' : c.alerta80 ? 'bg-amber-400' : 'bg-emerald-500'}`}
                          style={{ width: `${c.pctUso}%` }}
                        ></div>
                      </div>
                      <div className="flex justify-between text-[11px] text-slate-400">
                        <span>Total preso (c/ parcelas): R$ {c.comprometidoTotal.toFixed(2)} ({c.pctUso}%)</span>
                        <span>Limite: R$ {Number(c.limite).toFixed(2)}</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-5 rounded-2xl space-y-4 shadow-xl">
                <h3 className="text-sm font-bold text-slate-200 flex items-center gap-2">
                  <Plus className="w-4 h-4 text-emerald-400" /> Lançar Compra (À Vista ou Parcelada)
                </h3>
                <form onSubmit={lancarCompraCartaoManual} className="grid grid-cols-1 sm:grid-cols-6 gap-3">
                  <input 
                    type="text" required placeholder="Descrição (ex: Micro-ondas)" value={novaCompraCartao.descricao}
                    onChange={e => setNovaCompraCartao({ ...novaCompraCartao, descricao: e.target.value })}
                    className="sm:col-span-2 bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200"
                  />
                  <input 
                    type="number" step="0.01" required placeholder="Valor Total (R$)" value={novaCompraCartao.valorTotal}
                    onChange={e => setNovaCompraCartao({ ...novaCompraCartao, valorTotal: e.target.value })}
                    className="sm:col-span-2 bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200"
                  />
                  <select 
                    value={novaCompraCartao.parcelas}
                    onChange={e => setNovaCompraCartao({ ...novaCompraCartao, parcelas: e.target.value })}
                    className="sm:col-span-2 bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200"
                  >
                    {[1,2,3,4,5,6,7,8,9,10,12,18,24].map(n => (
                      <option key={n} value={n}>{n}x {n === 1 ? '(À vista)' : 'parcelas'}</option>
                    ))}
                  </select>

                  <select 
                    value={novaCompraCartao.metodo}
                    onChange={e => setNovaCompraCartao({ ...novaCompraCartao, metodo: e.target.value })}
                    className="sm:col-span-2 bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200"
                  >
                    <option value="CREDITO">💳 Cartão de Crédito</option>
                    <option value="PIX">💠 Parcelamento no PIX</option>
                    <option value="DINHEIRO">💵 Dinheiro</option>
                    <option value="BOLETO / AGENDADO">📄 Carnê / Boleto</option>
                  </select>

                  {novaCompraCartao.metodo === 'CREDITO' ? (
                    <select 
                      value={novaCompraCartao.cartaoNome}
                      onChange={e => setNovaCompraCartao({ ...novaCompraCartao, cartaoNome: e.target.value })}
                      className="sm:col-span-2 bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200"
                    >
                      {cartoes.map(c => <option key={c.id || c.nome} value={c.nome}>{c.nome}</option>)}
                    </select>
                  ) : (
                    <select 
                      value={novaCompraCartao.bancoNome}
                      onChange={e => setNovaCompraCartao({ ...novaCompraCartao, bancoNome: e.target.value })}
                      className="sm:col-span-2 bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200"
                    >
                      {bancos.map(b => <option key={b.id || b.nome} value={b.nome}>{b.nome}</option>)}
                    </select>
                  )}

                  <select 
                    value={novaCompraCartao.categoria}
                    onChange={e => {
                      const cat = e.target.value;
                      setNovaCompraCartao({ ...novaCompraCartao, categoria: cat, subcategoria: (subcategorias[cat] || ['Geral'])[0] });
                    }}
                    className="sm:col-span-1 bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200"
                  >
                    {categorias.filter(c => c !== 'Receita').map(cat => <option key={cat} value={cat}>{cat}</option>)}
                  </select>
                  <select 
                    value={novaCompraCartao.subcategoria}
                    onChange={e => setNovaCompraCartao({ ...novaCompraCartao, subcategoria: e.target.value })}
                    className="sm:col-span-1 bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200"
                  >
                    {(subcategorias[novaCompraCartao.categoria] || ['Geral']).map(sub => (
                      <option key={sub} value={sub}>{sub}</option>
                    ))}
                  </select>
                  
                  <button type="submit" className="sm:col-span-6 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold py-2.5 rounded-xl text-xs transition">
                    {novaCompraCartao.metodo === 'CREDITO' ? 'Lançar na Fatura' : 'Agendar Parcelas (A Vencer)'}
                  </button>
                </form>
              </div>

              <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-5 rounded-2xl space-y-4 shadow-xl">
                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
                  <h3 className="text-sm font-bold text-slate-200">
                    Fatura Detalhada ({filtroMesAno})
                  </h3>
                  <div className="flex gap-2 flex-wrap">
                    <button 
                      onClick={() => setCartaoSelecionadoFatura('TODOS')}
                      className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition ${cartaoSelecionadoFatura === 'TODOS' ? 'bg-emerald-500 text-slate-950' : 'bg-slate-950 text-slate-400 border border-slate-800'}`}
                    >
                      Todos os Cartões
                    </button>
                    {cartoes.map(c => (
                      <button 
                        key={c.id || c.nome} onClick={() => setCartaoSelecionadoFatura(c.nome)}
                        className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition ${cartaoSelecionadoFatura === c.nome ? 'bg-emerald-500 text-slate-950' : 'bg-slate-950 text-slate-400 border border-slate-800'}`}
                      >
                        {c.nome}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2.5">
                  {transacoesFiltradas
                    .filter(t => t.metodo === 'CREDITO' && (cartaoSelecionadoFatura === 'TODOS' || t.cartao_nome?.trim().toLowerCase() === cartaoSelecionadoFatura.trim().toLowerCase()))
                    .map(t => (
                      <div key={t.id} className="flex items-center justify-between bg-slate-950/70 p-3.5 rounded-xl border border-slate-800/80">
                        <div>
                          <p className="text-sm font-medium text-slate-200 flex items-center gap-2">
                            {t.descricao}
                            <span className="text-[10px] bg-slate-800 text-emerald-400 px-2 py-0.5 rounded-md font-bold">{t.cartao_nome}</span>
                            {t.fatura_paga && <span className="text-[10px] bg-emerald-500/20 text-emerald-300 px-2 py-0.5 rounded-full">Fatura Quitada</span>}
                          </p>
                          <p className="text-xs text-slate-400">{t.categoria} &gt; {t.subcategoria || 'Geral'}</p>
                        </div>
                        <div className="flex items-center gap-3">
                          <span className={`font-bold text-sm ${Number(t.valor) < 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                            R$ {Number(t.valor).toFixed(2)}
                          </span>
                          <button onClick={() => iniciarEdicaoTransacao(t)} className="text-slate-400 hover:text-sky-400 p-1">
                            <Edit3 className="w-4 h-4" />
                          </button>
                          <button onClick={() => iniciarExclusaoTransacao(t)} className="text-slate-500 hover:text-rose-400 p-1">
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    ))}
                </div>
              </div>
            </div>
          )}

          {/* ================================================================
              ABA 6: CADASTRO DE BANCOS E CARTÕES
          ================================================================ */}
          {abaAtiva === 'bancos' && (
            <div className="space-y-6">
              <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-6 rounded-2xl space-y-5 shadow-xl">
                <div>
                  <h2 className="text-lg font-bold flex items-center gap-2">
                    <CreditCard className="w-5 h-5 text-emerald-400" /> {cartaoForm.id ? 'Editar Cartão de Crédito' : 'Cadastrar Cartão de Crédito'}
                  </h2>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Configure múltiplos cartões, limites, dia de fechamento e dia de vencimento.
                  </p>
                </div>

                <form onSubmit={salvarCartao} className="grid grid-cols-1 sm:grid-cols-5 gap-3">
                  <input 
                    type="text" required placeholder="Nome (ex: VISA)" value={cartaoForm.nome}
                    onChange={e => setCartaoForm({ ...cartaoForm, nome: e.target.value })}
                    className="sm:col-span-2 bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-slate-200"
                  />
                  <input 
                    type="number" required placeholder="Limite Total (R$)" value={cartaoForm.limite}
                    onChange={e => setCartaoForm({ ...cartaoForm, limite: e.target.value })}
                    className="bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-slate-200"
                  />
                  <input 
                    type="number" min="1" max="31" required placeholder="Dia Fechamento" value={cartaoForm.diaFechamento}
                    onChange={e => setCartaoForm({ ...cartaoForm, diaFechamento: e.target.value })}
                    className="bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-slate-200"
                  />
                  <input 
                    type="number" min="1" max="31" required placeholder="Dia Vencimento" value={cartaoForm.diaVencimento}
                    onChange={e => setCartaoForm({ ...cartaoForm, diaVencimento: e.target.value })}
                    className="bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-slate-200"
                  />
                  <input 
                    type="text" placeholder="Banco Emissor (ex: Itaú, C6)" value={cartaoForm.banco}
                    onChange={e => setCartaoForm({ ...cartaoForm, banco: e.target.value })}
                    className="sm:col-span-2 bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-slate-200"
                  />
                  <div className="sm:col-span-3 flex gap-2">
                    <button type="submit" className="flex-1 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold py-2.5 rounded-xl text-xs transition">
                      {cartaoForm.id ? 'Salvar Alterações do Cartão' : '+ Adicionar Cartão de Crédito'}
                    </button>
                    {cartaoForm.id && (
                      <button 
                        type="button" 
                        onClick={() => setCartaoForm({ id: null, nome: '', limite: '', diaFechamento: '5', diaVencimento: '12', banco: '' })}
                        className="px-4 py-2.5 bg-slate-800 text-slate-300 rounded-xl text-xs"
                      >
                        Cancelar
                      </button>
                    )}
                  </div>
                </form>

                <div className="space-y-2.5">
                  {cartoes.map(c => (
                    <div key={c.id || c.nome} className="flex items-center justify-between bg-slate-950/70 border border-slate-800 px-4 py-3.5 rounded-xl">
                      <div>
                        <p className="font-bold text-sm text-slate-100">{c.nome} <span className="text-xs font-normal text-slate-400">({c.banco || 'Crédito'})</span></p>
                        <p className="text-xs text-slate-400 mt-0.5">
                          Limite: <strong className="text-emerald-400">R$ {Number(c.limite).toFixed(2)}</strong> • Fecha dia <strong>{c.diaFechamento || 5}</strong> • Vence dia <strong>{c.diaVencimento || 12}</strong>
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <button onClick={() => editarCartao(c)} className="text-xs bg-slate-800 hover:bg-slate-700 text-sky-400 px-3 py-1.5 rounded-lg flex items-center gap-1">
                          <Edit3 className="w-3.5 h-3.5" /> Editar
                        </button>
                        <button onClick={() => excluirCartao(c.id)} className="text-slate-500 hover:text-rose-400 p-1.5">
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-6 rounded-2xl space-y-5 shadow-xl">
                <div>
                  <h2 className="text-lg font-bold flex items-center gap-2">
                    <Landmark className="w-5 h-5 text-sky-400" /> {bancoForm.id ? 'Editar Conta Bancária' : 'Cadastrar Bancos & Contas'}
                  </h2>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Defina o nome da conta e o saldo inicial para acompanhar na aba "Saldos & Transferências".
                  </p>
                </div>

                <form onSubmit={salvarBanco} className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <input 
                    type="text" required placeholder="Nome (ex: Itaú, Nubank)" value={bancoForm.nome}
                    onChange={e => setBancoForm({ ...bancoForm, nome: e.target.value })}
                    className="bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-slate-200"
                  />
                  <select 
                    value={bancoForm.tipo}
                    onChange={e => setBancoForm({ ...bancoForm, tipo: e.target.value })}
                    className="bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-slate-200"
                  >
                    <option value="Conta Corrente / Débito">Conta Corrente / Débito</option>
                    <option value="Conta Digital / Pix">Conta Digital / Pix</option>
                    <option value="Conta PJ / Empresarial">Conta PJ / Empresarial</option>
                    <option value="Carteira / Dinheiro">Carteira Física / Dinheiro</option>
                  </select>
                  <input 
                    type="number" step="0.01" placeholder="Saldo Inicial (R$)" value={bancoForm.saldoInicial}
                    onChange={e => setBancoForm({ ...bancoForm, saldoInicial: e.target.value })}
                    className="bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-slate-200"
                  />
                  <div className="flex gap-2">
                    <button type="submit" className="flex-1 bg-sky-500 hover:bg-sky-400 text-slate-950 font-semibold py-2.5 rounded-xl text-xs transition">
                      {bancoForm.id ? 'Salvar' : '+ Adicionar'}
                    </button>
                    {bancoForm.id && (
                      <button 
                        type="button" 
                        onClick={() => setBancoForm({ id: null, nome: '', tipo: 'Conta Corrente / Débito', saldoInicial: '' })}
                        className="px-3 py-2.5 bg-slate-800 text-slate-300 rounded-xl text-xs"
                      >
                        X
                      </button>
                    )}
                  </div>
                </form>

                <div className="space-y-2.5">
                  {bancos.map(b => (
                    <div key={b.id || b.nome} className="flex items-center justify-between bg-slate-950/70 border border-slate-800 px-4 py-3.5 rounded-xl">
                      <div>
                        <p className="font-bold text-sm text-slate-100">{b.nome}</p>
                        <p className="text-xs text-slate-400">{b.tipo} • Saldo Inicial: <strong>R$ {Number(b.saldoInicial || 0).toFixed(2)}</strong></p>
                      </div>
                      <div className="flex items-center gap-2">
                        <button onClick={() => editarBanco(b)} className="text-xs bg-slate-800 hover:bg-slate-700 text-sky-400 px-3 py-1.5 rounded-lg flex items-center gap-1">
                          <Edit3 className="w-3.5 h-3.5" /> Editar
                        </button>
                        <button onClick={() => excluirBanco(b.id)} className="text-slate-500 hover:text-rose-400 p-1.5">
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* ================================================================
              ABA 7: CATEGORIAS, SUBCATEGORIAS & LIMITES
          ================================================================ */}
          {abaAtiva === 'categorias' && (
            <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-6 rounded-2xl space-y-6 shadow-xl">
              <div>
                <h2 className="text-lg font-bold">Categorias, Subcategorias & Orçamentos</h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  O robô classifica automaticamente itens como <em>"maçã"</em> em <strong>Alimentação &gt; Mercado</strong> e <em>"lanche"</em> em <strong>Alimentação &gt; Lazer</strong>.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <form onSubmit={adicionarCategoria} className="flex gap-2">
                  <input type="text" placeholder="Nova Categoria (ex: Educação)" value={novaCatNome} onChange={e => setNovaCatNome(e.target.value)} className="flex-1 bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200" />
                  <button type="submit" className="bg-emerald-500 hover:bg-emerald-400 text-slate-950 px-4 py-2.5 rounded-xl font-semibold text-xs">+ Categoria</button>
                </form>

                <form onSubmit={adicionarSubcategoria} className="flex gap-2">
                  <select 
                    value={catSelecionadaParaSub} onChange={e => setCatSelecionadaParaSub(e.target.value)}
                    className="bg-slate-950 border border-slate-800 rounded-xl px-3 py-2.5 text-xs text-slate-200"
                  >
                    {categorias.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                  <input type="text" placeholder="Nova Subcategoria" value={novaSubNome} onChange={e => setNovaSubNome(e.target.value)} className="flex-1 bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200" />
                  <button type="submit" className="bg-sky-500 hover:bg-sky-400 text-slate-950 px-4 py-2.5 rounded-xl font-semibold text-xs">+ Sub</button>
                </form>
              </div>

              <form onSubmit={definirOrcamento} className="flex flex-col sm:flex-row gap-3 pt-4 border-t border-slate-800/80">
                <select 
                  value={orcamentoCat} onChange={e => setOrcamentoCat(e.target.value)}
                  className="flex-1 bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-slate-200"
                >
                  <option value="">Selecione a Categoria para definir limite mensal</option>
                  {categorias.filter(c => c !== 'Receita').map(c => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
                <input 
                  type="number" placeholder="Limite Mensal (R$)" value={orcamentoValor} onChange={e => setOrcamentoValor(e.target.value)} 
                  className="w-full sm:w-44 bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-slate-200" 
                />
                <button type="submit" className="bg-blue-600 hover:bg-blue-500 text-white px-5 py-2.5 rounded-xl font-semibold text-xs transition">
                  Salvar Limite
                </button>
              </form>

              <div className="space-y-3">
                {categorias.map(cat => (
                  <div key={cat} className="bg-slate-950/60 border border-slate-800 p-4 rounded-xl space-y-2">
                    <div className="flex items-center justify-between">
                      <div>
                        <span className="font-bold text-sm text-slate-100">{cat}</span>
                        <span className="text-xs text-emerald-400 ml-3 font-medium">
                          {orcamentos[cat] ? `Limite: R$ ${orcamentos[cat].toFixed(2)}` : 'Sem limite definido'}
                        </span>
                      </div>
                      <button onClick={() => excluirCategoria(cat)} className="text-slate-600 hover:text-rose-400"><Trash2 className="w-4 h-4" /></button>
                    </div>
                    <div className="flex gap-1.5 flex-wrap">
                      {(subcategorias[cat] || ['Geral']).map(sub => (
                        <span key={sub} className="text-[11px] bg-slate-900 border border-slate-800 text-slate-300 px-2.5 py-1 rounded-lg">
                          {cat} &gt; <strong>{sub}</strong>
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* ================================================================
              ABA 8: CONEXÃO WHATSAPP
          ================================================================ */}
          {abaAtiva === 'whatsapp' && (
            <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 p-8 rounded-2xl text-center space-y-6 shadow-xl max-w-lg mx-auto">
              <div className="w-16 h-16 bg-emerald-500/10 text-emerald-400 rounded-2xl flex items-center justify-center mx-auto border border-emerald-500/20">
                <QrCode className="w-8 h-8" />
              </div>
              
              <div>
                <h2 className="text-xl font-bold">Conexão WhatsApp</h2>
                <p className="text-xs text-slate-400 mt-1">
                  O robô responde exclusivamente quando você envia mensagens para o seu próprio número (conversa "Você mesmo"). Envie <strong>"teste"</strong> no seu WhatsApp para validar!
                </p>
              </div>

              <div className="p-4 bg-slate-950 border border-slate-800 rounded-2xl flex flex-col items-center justify-center min-h-[260px]">
                {whatsappReconectando || (whatsappStatus === 'CONNECTED' && whatsappAlerta) ? (
                  // A conexão caiu (o servidor está reconectando), o servidor está fora,
                  // ou está "conectado" mas o servidor detectou que não chegam mensagens
                  <div className="space-y-3 py-6 px-2 max-w-sm">
                    <div className="w-12 h-12 bg-amber-500/20 text-amber-400 rounded-full flex items-center justify-center mx-auto">
                      {whatsappReconectando ? <RefreshCw className="w-6 h-6 animate-spin" /> : <AlertTriangle className="w-6 h-6" />}
                    </div>
                    <p className="text-sm font-bold text-amber-400">
                      {whatsappAoVivo?.motivo === 'SERVIDOR_FORA' ? 'Servidor do robô fora do ar' : whatsappReconectando ? 'Conexão caiu — reconectando' : 'Conexão com problema'}
                    </p>
                    <p className="text-xs text-slate-400">{textoProblemaWhatsapp}</p>
                    {whatsappAoVivo?.motivo !== 'SERVIDOR_FORA' && (
                      <button
                        onClick={async () => { await desconectarWhatsApp(); setTimeout(() => solicitarConexaoWhatsApp(), 1500); }}
                        className="bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold text-xs px-4 py-2 rounded-xl transition"
                      >
                        Reconectar com novo QR Code
                      </button>
                    )}
                  </div>
                ) : whatsappStatus === 'CONNECTED' ? (
                  <div className="space-y-3 py-8">
                    <div className="w-12 h-12 bg-emerald-500/20 text-emerald-400 rounded-full flex items-center justify-center mx-auto">
                      <CheckCircle2 className="w-6 h-6" />
                    </div>
                    <p className="text-sm font-bold text-emerald-400">WhatsApp Conectado com Sucesso!</p>
                    <button onClick={desconectarWhatsApp} className="text-xs text-rose-400 hover:underline">Desconectar Aparelho</button>
                  </div>
                ) : whatsappQrCode && !qrExpirado ? (
                  <div className="space-y-4">
                    <img src={whatsappQrCode} alt="QR Code WhatsApp" className="w-48 h-48 mx-auto bg-white p-2 rounded-xl" />
                    <p className="text-xs text-slate-400 animate-pulse">Abra o WhatsApp &gt; Aparelhos Conectados &gt; Conectar Aparelho</p>
                    <p className="text-[11px] text-slate-500">O QR Code muda sozinho a cada ~20 segundos.</p>
                    <button onClick={solicitarConexaoWhatsApp} disabled={carregandoQr} className="text-xs text-emerald-400 hover:underline disabled:opacity-60">
                      {carregandoQr ? 'Gerando...' : 'Gerar novo QR Code'}
                    </button>
                  </div>
                ) : (
                  <div className="space-y-4 py-6">
                    {whatsappErro && (
                      <p className="text-xs text-rose-400 max-w-xs mx-auto">{whatsappErro}</p>
                    )}
                    {qrExpirado && !carregandoQr && (
                      <p className="text-xs text-amber-400 max-w-xs mx-auto">O QR Code expirou (a conexão que o gerou caiu). Gere um novo para conectar.</p>
                    )}
                    <p className="text-xs text-slate-400">
                      {carregandoQr ? 'Gerando QR Code, aguarde alguns segundos...' : 'Nenhum QR Code ativo no momento.'}
                    </p>
                    <button 
                      onClick={solicitarConexaoWhatsApp} 
                      disabled={carregandoQr}
                      className="bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold px-6 py-3 rounded-xl text-xs transition flex items-center gap-2 mx-auto shadow-lg shadow-emerald-500/20"
                    >
                      {carregandoQr ? <RefreshCw className="w-4 h-4 animate-spin" /> : <QrCode className="w-4 h-4" />}
                      Gerar QR Code do WhatsApp
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

        </div>

        {/* SIMULADOR DE WHATSAPP */}
        <div className="bg-slate-900/60 backdrop-blur-xl border border-slate-800/80 rounded-2xl flex flex-col h-[680px] overflow-hidden shadow-xl">
          <div className="bg-emerald-950/40 border-b border-emerald-900/30 p-4 flex items-center gap-3.5">
            <div className="w-9 h-9 bg-emerald-500 text-slate-950 rounded-xl flex items-center justify-center font-bold shadow-lg shadow-emerald-500/20">
              <MessageSquare className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-bold text-sm text-emerald-300">Simulador do WhatsApp</h3>
              <p className="text-xs text-emerald-500/80 font-medium">Subcategorias, Bancos & Comandos</p>
            </div>
          </div>

          <div className="flex-1 p-4 space-y-3.5 overflow-y-auto bg-slate-950/40">
            {historicoChat.map((msg, idx) => (
              <div key={idx} className={`flex ${msg.autor === 'user' ? 'justify-end' : 'justify-start'}`}>
                <div className={`max-w-[85%] rounded-2xl px-4 py-3 text-xs leading-relaxed shadow-lg whitespace-pre-line ${
                  msg.autor === 'user' 
                    ? 'bg-emerald-500 text-slate-950 font-medium rounded-br-none' 
                    : 'bg-slate-900 text-slate-200 border border-slate-800 rounded-bl-none'
                }`}>
                  {msg.texto}
                </div>
              </div>
            ))}
            {processando && <div className="text-xs text-slate-500 italic px-2">Processando...</div>}
          </div>

          <div className="p-2.5 bg-slate-900/80 border-t border-slate-800/80 flex gap-2 overflow-x-auto">
            <button type="button" onClick={() => setMsgWhats('comprei maçã 5,00 no débito')} className="text-[11px] bg-slate-950 hover:bg-slate-800 text-emerald-400 border border-emerald-500/30 px-3 py-1.5 rounded-xl whitespace-nowrap">🍎 "maçã 5 no débito"</button>
            <button type="button" onClick={() => setMsgWhats('comprei um lanche 35,00 no pix Itaú')} className="text-[11px] bg-slate-950 hover:bg-slate-800 text-amber-400 border border-amber-500/30 px-3 py-1.5 rounded-xl whitespace-nowrap">🍔 "lanche 35 pix Itaú"</button>
            <button type="button" onClick={() => setMsgWhats('teste')} className="text-[11px] bg-slate-950 hover:bg-slate-800 text-sky-400 border border-slate-800 px-3 py-1.5 rounded-xl whitespace-nowrap">🟢 "teste"</button>
          </div>

          <form onSubmit={handleEnviarWhatsApp} className="p-3.5 bg-slate-900/80 border-t border-slate-800/80 flex gap-2.5">
            <input 
              type="text" placeholder="Ex: comprei maçã 5,00 no débito..." value={msgWhats} onChange={e => setMsgWhats(e.target.value)} 
              className="flex-1 bg-slate-950 border border-slate-800 rounded-xl px-4 py-3 text-xs text-slate-200 focus:outline-none focus:border-emerald-500" 
            />
            <button type="submit" className="bg-emerald-500 hover:bg-emerald-400 text-slate-950 p-3 rounded-xl transition flex items-center justify-center">
              <Send className="w-4 h-4" />
            </button>
          </form>
        </div>

      </main>
    </div>
  );
}

// ============================================================================
// ==================== FIM PARTE 4 DE 4 ======================================
// ============================================================================