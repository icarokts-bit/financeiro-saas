// Preenche os campos [data-campo] das páginas legais com os dados de /empresa.js.
// Campo vazio aparece como "[a preencher]" em destaque, para nada ficar esquecido antes de vender.
(function () {
  var dados = window.FINZAP_EMPRESA || {};
  var campos = document.querySelectorAll('[data-campo]');
  for (var i = 0; i < campos.length; i++) {
    var el = campos[i];
    var valor = dados[el.getAttribute('data-campo')];
    if (valor) {
      el.textContent = valor;
    } else {
      el.textContent = '[a preencher]';
      el.className = (el.className ? el.className + ' ' : '') + 'pendente';
    }
  }
  var email = dados.emailContato;
  var links = document.querySelectorAll('[data-link-email]');
  for (var j = 0; j < links.length; j++) {
    if (email) links[j].setAttribute('href', 'mailto:' + email);
  }
})();
