const isoLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Infinity = acabou de ser salvo e o servidor ainda não devolveu a hora
const momentoCriacao = (t) => (t.criadoEm?.toMillis ? t.criadoEm.toMillis() : t.criadoEm === null ? Infinity : 0);

// Dia do lançamento: no crédito é a data da compra; no resto, o dia em que foi registrado.
// A linha de total da fatura é calculada na tela, então não tem lançamento.
export const dataLancamento = (t) => {
  if (t.isLinhaFatura) return '';
  if (t.metodo === 'CREDITO' && t.data_compra) return t.data_compra;
  const ms = momentoCriacao(t);
  if (ms === Infinity) return isoLocal(new Date());
  return ms ? isoLocal(new Date(ms)) : '';
};

/** campo: 'LANCAMENTO' | 'VENCIMENTO'; direcao: 'DESC' | 'ASC'. Itens sem a data ficam no fim. */
export const ordenarExtrato = (lista, campo, direcao) => {
  const sinal = direcao === 'ASC' ? 1 : -1;
  const data = campo === 'LANCAMENTO' ? dataLancamento : (t) => t.data_vencimento || '';
  return lista
    .map(t => ({ t, dia: data(t), ms: momentoCriacao(t) }))
    .sort((a, b) => {
      if (!a.dia || !b.dia) return (a.dia ? 0 : 1) - (b.dia ? 0 : 1);
      if (a.dia !== b.dia) return sinal * a.dia.localeCompare(b.dia);
      return a.ms === b.ms ? 0 : sinal * (a.ms > b.ms ? 1 : -1);
    })
    .map(x => x.t);
};
