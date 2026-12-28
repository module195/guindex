(function () {
  function getEls() {
    return {
      body: document.body,
      configForm: document.getElementById('configForm'),
      provEl: document.getElementById('provider'),
      rdGroup: document.getElementById('rdGroup'),
      tbGroup: document.getElementById('tbGroup'),
      rdToken: document.getElementById('rdToken'),
      tbToken: document.getElementById('tbToken'),
      installBtn: document.getElementById('installBtn'),
      installModal: document.getElementById('installModal'),
      closeModalBtn: document.getElementById('closeModal'),
      modalUrlEl: document.getElementById('modalUrl'),
      installWebLink: document.getElementById('installWebLink'),
      installQr: document.getElementById('installQr'),
      tokenError: document.getElementById('tokenError'),
      openInStremioBtn: document.getElementById('openInStremioBtn'),
      copyFromModalBtn: document.getElementById('copyFromModalBtn'),
      aioUrl: document.getElementById('aioUrl'),
      toast: document.getElementById('toast'),
      providerChip: document.getElementById('providerChip'),
      tokenChip: document.getElementById('tokenChip')
    };
  }

  function getBaseUrl(els) {
    return (els.body && els.body.getAttribute('data-base-url')) || '';
  }

  function showToast(msg) {
    var els = getEls();
    if (!els.toast) {
      return;
    }
    els.toast.textContent = msg;
    els.toast.classList.add('show');
    setTimeout(function () {
      els.toast.classList.remove('show');
    }, 4000);
  }

  var PROVIDER_LABELS = { torbox: 'TorBox', realdebrid: 'Real-Debrid' };
  // Os tokens reais têm 36 (TorBox) e 52 (Real-Debrid) caracteres
  var MIN_TOKEN_LENGTH = 16;

  function currentInput(els) {
    return els.provEl.value === 'torbox' ? els.tbToken : els.rdToken;
  }

  /** Colaram a URL do addon no campo do token? Tira o provedor e o token de dentro dela. */
  function parseInstallUrl(value) {
    var match = value.match(/\/(torbox|realdebrid)\/([^/\s]+)\/(?:manifest\.json|configure)/i);
    if (!match) {
      return null;
    }
    try {
      return { provider: match[1].toLowerCase(), token: decodeURIComponent(match[2]) };
    } catch (e) {
      return null;
    }
  }

  function unpackPastedUrl(input) {
    var els = getEls();
    var parsed = parseInstallUrl(input.value);
    if (!parsed) {
      return;
    }
    input.value = input.defaultValue;
    els.provEl.value = parsed.provider;
    currentInput(els).value = parsed.token;
    applyProviderUi();
    showToast('Peguei o token de dentro da URL colada.');
  }

  /** O que há de errado no token do provedor escolhido; vazio quando está bom. */
  function tokenProblem(els) {
    var input = currentInput(els);
    var token = input.value.trim();
    var label = PROVIDER_LABELS[els.provEl.value];
    if (!token) {
      return 'Cole o token do ' + label + ' para continuar.';
    }
    // O que veio preenchido pelo servidor (no modo privado, a chave de acesso) já vale
    if (token === input.defaultValue) {
      return '';
    }
    if (/[\s/:?#]/.test(token)) {
      return 'Isto não parece um token do ' + label + ': cole só o token, sem link nem espaços.';
    }
    if (token.length < MIN_TOKEN_LENGTH) {
      return 'O token está curto demais. Copie de novo, inteiro, da página do ' + label + '.';
    }
    return '';
  }

  function showTokenError(message) {
    var els = getEls();
    var input = currentInput(els);
    if (els.tokenError) {
      els.tokenError.textContent = message;
      els.tokenError.style.display = message ? 'block' : 'none';
    }
    els.rdToken.removeAttribute('aria-invalid');
    els.tbToken.removeAttribute('aria-invalid');
    if (message) {
      input.setAttribute('aria-invalid', 'true');
      input.focus();
    }
  }

  /** Digitar não pode acusar erro no meio; só apaga o aviso quando o token fica bom. */
  function clearErrorIfFixed() {
    if (!tokenProblem(getEls())) {
      showTokenError('');
    }
  }

  function installPath() {
    var els = getEls();
    if (!els.provEl || !els.rdToken || !els.tbToken || tokenProblem(els)) {
      return null;
    }
    return getBaseUrl(els) + '/' + els.provEl.value + '/' + encodeURIComponent(currentInput(els).value.trim());
  }

  function buildInstallUrl() {
    var path = installPath();
    return path ? path + '/manifest.json' : null;
  }

  function updateAioUrl() {
    var els = getEls();
    if (!els.provEl || !els.aioUrl) {
      return;
    }

    els.aioUrl.textContent = getBaseUrl(els) + '/' + els.provEl.value + '/TOKEN/manifest.json';
  }

  function applyProviderUi() {
    var els = getEls();
    if (!els.provEl || !els.rdGroup || !els.tbGroup) {
      return;
    }

    var isTorBox = els.provEl.value === 'torbox';
    els.rdGroup.style.display = isTorBox ? 'none' : 'block';
    els.tbGroup.style.display = isTorBox ? 'block' : 'none';
    showTokenError('');
    updateAioUrl();
    updateStatusChips();
  }

  function maskToken(value) {
    if (!value) {
      return 'Pendente';
    }
    if (value.length <= 8) {
      return 'Definido';
    }
    return value.slice(0, 4) + '...' + value.slice(-4);
  }

  function setChip(chip, title, value) {
    var strong = document.createElement('strong');
    strong.textContent = title;
    chip.textContent = value;
    chip.insertBefore(strong, chip.firstChild);
  }

  function updateStatusChips() {
    var els = getEls();
    if (!els.provEl || !els.providerChip || !els.tokenChip || !els.rdToken || !els.tbToken) {
      return;
    }

    var provider = els.provEl.value;
    var providerLabel = PROVIDER_LABELS[provider];
    var tokenValue = currentInput(els).value.trim();

    setChip(els.providerChip, 'PROVEDOR', providerLabel);
    setChip(els.tokenChip, 'TOKEN', maskToken(tokenValue));

    if (tokenValue) {
      els.tokenChip.classList.add('ok');
    } else {
      els.tokenChip.classList.remove('ok');
    }
  }

  /** QR feito aqui no navegador: a URL leva o token e não pode ir para um site de terceiros. */
  function drawQr(img, text) {
    if (typeof window.qrcode !== 'function') {
      return false;
    }
    try {
      var qr = window.qrcode(0, 'M');
      qr.addData(text);
      qr.make();
      img.src = qr.createDataURL(6, 0);
      return true;
    } catch (e) {
      console.warn('QR code não gerado:', e);
      return false;
    }
  }

  function openInstallModal() {
    var els = getEls();
    if (!els.installModal || !els.modalUrlEl || !els.installWebLink || !els.installQr || !els.provEl) {
      return;
    }

    var problem = tokenProblem(els);
    showTokenError(problem);
    if (problem) {
      return;
    }

    var url = buildInstallUrl();
    els.modalUrlEl.textContent = url;
    els.installWebLink.href = 'https://web.stremio.com/#/addons?addon=' + encodeURIComponent(url);
    // O celular abre esta mesma página, já preenchida: o manifest abriria um texto JSON
    var drawn = drawQr(els.installQr, installPath() + '/configure');
    els.installQr.style.display = drawn ? 'block' : 'none';

    els.installModal.classList.add('show');
    els.installModal.setAttribute('aria-hidden', 'false');
    els.openInStremioBtn.focus();
  }

  function closeInstallModal() {
    var els = getEls();
    if (!els.installModal) {
      return;
    }
    els.installModal.classList.remove('show');
    els.installModal.setAttribute('aria-hidden', 'true');
  }

  function openInStremio() {
    var url = buildInstallUrl();
    if (!url) {
      return;
    }
    window.location.href = 'stremio://' + url.replace(/^https?:\/\//i, '');
    setTimeout(function () {
      showToast('O app não abriu? Copie a URL e cole na busca de Addons do Stremio.');
    }, 1200);
  }

  /** Sem permissão de copiar (ou página em http), deixa o texto selecionado. */
  function copyText(text, element, message) {
    var selectInstead = function () {
      var range = document.createRange();
      range.selectNodeContents(element);
      var selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      showToast('Não consegui copiar sozinho: a URL está selecionada, copie com Ctrl+C.');
    };
    if (!navigator.clipboard) {
      selectInstead();
      return;
    }
    navigator.clipboard.writeText(text).then(function () {
      showToast(message);
    }, selectInstead);
  }

  function copyInstallUrlFromModal() {
    var els = getEls();
    var url = buildInstallUrl();
    if (url) {
      copyText(url, els.modalUrlEl, 'URL de instalação copiada!');
    }
  }

  function copyAioUrl() {
    var els = getEls();
    var ready = !tokenProblem(els);
    copyText(ready ? buildInstallUrl() : els.aioUrl.textContent || '', els.aioUrl, ready ? 'URL copiada, com o seu token!' : 'URL copiada! Troque TOKEN pelo seu token.');
  }

  function init() {
    var els = getEls();
    if (!els.configForm || !els.provEl || !els.rdToken || !els.tbToken || !els.installBtn || !els.closeModalBtn || !els.openInStremioBtn || !els.copyFromModalBtn || !els.aioUrl) {
      return;
    }

    applyProviderUi();

    els.provEl.addEventListener('change', applyProviderUi);
    [els.rdToken, els.tbToken].forEach(function (input) {
      input.addEventListener('input', function () {
        unpackPastedUrl(input);
        clearErrorIfFixed();
        updateStatusChips();
      });
    });
    els.configForm.addEventListener('submit', function (e) {
      e.preventDefault();
      openInstallModal();
    });

    
    els.closeModalBtn.addEventListener('click', closeInstallModal);
    els.openInStremioBtn.addEventListener('click', openInStremio);
    els.copyFromModalBtn.addEventListener('click', copyInstallUrlFromModal);
    els.aioUrl.addEventListener('click', copyAioUrl);

    if (els.installModal) {
      els.installModal.addEventListener('click', function (e) {
        if (e.target === els.installModal) {
          closeInstallModal();
        }
      });
    }

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        closeInstallModal();
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
