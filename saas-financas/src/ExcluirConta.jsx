import React, { useState } from 'react';
import { Trash2, X, RefreshCw } from 'lucide-react';
import { EmailAuthProvider, reauthenticateWithCredential, signOut } from 'firebase/auth';
import { auth } from './firebaseConfig';

const PALAVRA_CONFIRMACAO = 'EXCLUIR';

// Janela de exclusão definitiva da conta (LGPD). Pede a senha de novo e a palavra EXCLUIR,
// e quem apaga de fato é o servidor (rota /conta/excluir), que tem permissão para isso.
export default function ExcluirConta({ chamarApi, onFechar }) {
  const [senha, setSenha] = useState('');
  const [confirmacao, setConfirmacao] = useState('');
  const [excluindo, setExcluindo] = useState(false);
  const [erro, setErro] = useState('');

  const podeExcluir = senha.length > 0 && confirmacao.trim().toUpperCase() === PALAVRA_CONFIRMACAO && !excluindo;

  const excluir = async (e) => {
    e.preventDefault();
    if (!podeExcluir) return;
    setErro('');
    setExcluindo(true);
    try {
      const usuario = auth.currentUser;
      if (!usuario?.email) throw new Error('sem-usuario');

      try {
        await reauthenticateWithCredential(usuario, EmailAuthProvider.credential(usuario.email, senha));
      } catch (errAuth) {
        const codigo = errAuth?.code || '';
        if (codigo.includes('wrong-password') || codigo.includes('invalid-credential') || codigo.includes('invalid-login')) {
          setErro('Senha incorreta.');
        } else if (codigo.includes('too-many-requests')) {
          setErro('Muitas tentativas. Aguarde alguns minutos e tente de novo.');
        } else {
          setErro('Não foi possível confirmar sua senha. Verifique a internet e tente de novo.');
        }
        setExcluindo(false);
        return;
      }

      const resposta = await chamarApi('/conta/excluir');
      const dados = await resposta.json().catch(() => ({}));
      if (!resposta.ok) {
        setErro(dados.error || 'Não foi possível excluir a conta agora. Tente de novo ou fale com o suporte.');
        setExcluindo(false);
        return;
      }

      await signOut(auth).catch(() => {});
      alert('Sua conta e todos os seus dados foram excluídos. Obrigado por ter usado o FinZap.');
      window.location.href = '/';
    } catch (err) {
      setErro('Não foi possível excluir a conta agora. Verifique a internet e tente de novo.');
      setExcluindo(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => !excluindo && onFechar()}>
      <form onSubmit={excluir} onClick={(e) => e.stopPropagation()} className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-md p-6 shadow-2xl text-left">
        <div className="flex items-start justify-between mb-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-rose-500/10 text-rose-400 flex items-center justify-center"><Trash2 className="w-5 h-5" /></div>
            <h3 className="text-lg font-bold text-slate-100">Excluir minha conta</h3>
          </div>
          <button type="button" onClick={onFechar} disabled={excluindo} className="text-slate-500 hover:text-slate-300"><X className="w-5 h-5" /></button>
        </div>

        <p className="text-sm text-slate-300 mb-3">Isto apaga <strong>definitivamente</strong>:</p>
        <ul className="text-sm text-slate-400 space-y-1 mb-4 list-disc pl-5">
          <li>todos os lançamentos, contas, cartões, contas fixas, orçamentos e metas;</li>
          <li>a conexão com o WhatsApp (o FinZap sai dos aparelhos conectados);</li>
          <li>o seu login. Não dá para desfazer.</li>
        </ul>
        <p className="text-xs text-slate-500 mb-5">Se quiser guardar seu histórico, exporte o extrato para Excel antes. Criar uma nova conta com o mesmo e-mail depois não dá direito a outro teste grátis.</p>

        <label className="block text-xs font-semibold text-slate-400 mb-1">Sua senha</label>
        <input type="password" value={senha} onChange={(e) => setSenha(e.target.value)} autoComplete="current-password"
          className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2.5 text-sm text-slate-100 mb-3 focus:outline-none focus:border-rose-500" />

        <label className="block text-xs font-semibold text-slate-400 mb-1">Digite <strong className="text-rose-400">{PALAVRA_CONFIRMACAO}</strong> para confirmar</label>
        <input type="text" value={confirmacao} onChange={(e) => setConfirmacao(e.target.value)} autoComplete="off"
          className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2.5 text-sm text-slate-100 mb-4 focus:outline-none focus:border-rose-500" />

        {erro && <p className="text-sm text-rose-400 mb-4">{erro}</p>}

        <div className="flex gap-3">
          <button type="button" onClick={onFechar} disabled={excluindo} className="flex-1 py-2.5 rounded-xl text-sm font-semibold bg-slate-800 text-slate-300 hover:bg-slate-700 transition">Cancelar</button>
          <button type="submit" disabled={!podeExcluir} className="flex-1 py-2.5 rounded-xl text-sm font-semibold bg-rose-500 text-white hover:bg-rose-600 transition disabled:opacity-40 flex items-center justify-center gap-2">
            {excluindo ? <><RefreshCw className="w-4 h-4 animate-spin" /> Excluindo...</> : 'Excluir tudo'}
          </button>
        </div>
      </form>
    </div>
  );
}
