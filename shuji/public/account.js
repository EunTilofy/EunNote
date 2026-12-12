'use strict';

window.shujiAccount = (() => {
  const base = new URL('./', document.currentScript.src);
  const game = document.getElementById('game-shell');
  const fragment = new URLSearchParams(location.hash.slice(1));
  let invite = fragment.get('invite');
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  const room = new URLSearchParams(location.search).get('room')?.trim().toUpperCase();
  const login = document.createElement('div');
  login.className = 'account-page';
  document.body.prepend(login);
  const $ = (container, selector) => container.querySelector(selector);
  let start;
  const ready = new Promise(resolve => { start = resolve; });

  async function api(path, data, method = data ? 'POST' : 'GET') {
    const res = await fetch(new URL('api/' + path, base), {
      method, credentials: 'same-origin', cache: 'no-store',
      headers: data ? { 'Content-Type': 'application/json' } : {},
      body: data ? JSON.stringify(data) : undefined
    });
    const result = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(result.error || (res.status === 429 ? '操作频繁，请稍后再试。' : '暂时无法连接数迹，请稍后再试。'));
    return result;
  }

  function enter(state) {
    invite = null;
    login.remove();
    for (const button of game.querySelectorAll('[data-manage-invites]')) button.hidden = !state.admin;
    game.hidden = false;
    start(state);
  }

  function shell() {
    login.innerHTML = `
      <header class="topbar">
        <a class="brand" href="./"><span aria-hidden="true" class="brand-mark"><i></i><i></i><i></i><i></i></span>数迹</a>
        <a class="ac-back" href="https://pac.litrehinn.top/">返回主页 ↗</a>
      </header>
      <div class="ac-stage">
        <div class="ac-layout panel">
          <section class="ac-intro" aria-label="数字推理示例">
            <div class="ac-sample" aria-hidden="true">${['5128','2681','4721','4271'].map((row, r) =>
              '<div>' + [...row].map((n, i) => '<span class="ac-' + ['xaax','axxc','caac','cccc'][r][i] + '">' + n + '</span>').join('') + '</div>').join('')}
            </div>
            <div class="ac-legend"><span>位置正确</span><span>换个位置</span><span>未命中</span></div>
            <p>从每一行线索，推回那串数字。</p>
          </section>
          <section class="ac-entry" aria-live="polite"><p>正在连接数迹…</p></section>
        </div>
      </div>`;
  }

  function showLogin(preview, message = '') {
    const box = $(login, '.ac-entry');
    const reset = preview?.kind === 'reset';
    const selectedRoom = /^[A-Z2-9]{6}$/.test(room || '');
    box.innerHTML = `
      <div class="eyebrow"><span></span>${preview ? '账号设置' : '玩家登录'}</div>
      <h1>${reset ? '重设密码' : preview ? '欢迎加入数迹' : '欢迎回来'}</h1>
      <p class="ac-lead">${preview ? '为指定的账号设置密码，以后就能直接登录。' : selectedRoom ? '登录后即可加入房间 ' + room + '。' : '登录数迹，继续挑战或和朋友开一局。'}</p>
      <form class="ac-form">
        <label>账号<input name="username" autocomplete="username" required maxlength="24" autocapitalize="none" spellcheck="false" placeholder="输入账号" ${preview ? 'readonly' : ''}></label>
        <label>${preview ? '设置密码' : '密码'}<input name="password" type="password" autocomplete="${preview ? 'new-password' : 'current-password'}" required minlength="8" maxlength="128" placeholder="${preview ? '至少 8 位' : '输入密码'}"></label>
        ${preview ? '<label>确认密码<input name="confirm" type="password" autocomplete="new-password" required maxlength="128" placeholder="再输入一次密码"></label>' : ''}
        <p class="ac-error" role="alert"></p>
        <button class="primary-button"><span>${reset ? '更新密码并登录' : preview ? '完成注册并登录' : '登录'}</span><b aria-hidden="true">→</b></button>
      </form>
      ${preview ? '<button type="button" class="ac-link" data-cancel>返回账号登录</button>' :
        '<p class="ac-note">首次加入？请打开邀请人发给你的专属注册链接。</p><details class="ac-help"><summary>忘记密码</summary>联系邀请人，让对方为你的账号生成密码重设链接。</details>'}`;
    const form = $(box, 'form');
    const error = $(form, '.ac-error');
    error.textContent = message;
    if (preview) {
      form.elements.username.value = preview.username;
      $(box, '[data-cancel]').onclick = () => { invite = null; location.reload(); };
    }
    form.onsubmit = async event => {
      event.preventDefault();
      if (form.querySelector('button').disabled) return;
      const {username, password, confirm} = form.elements;
      if (preview && password.value !== confirm.value) {
        error.textContent = '两次输入的密码不一致。';
        confirm.focus();
        return;
      }
      error.textContent = '';
      form.querySelector('button').disabled = true;
      try {
        const state = preview
          ? await api('account/register', {token: invite, password: password.value})
          : await api('account/login', {username: username.value.trim(), password: password.value});
        form.reset();
        enter(state);
      } catch (e) {
        error.textContent = e.message;
      } finally { form.querySelector('button').disabled = false; }
    };
  }

  function showProblem(message, retry) {
    const box = $(login, '.ac-entry');
    box.innerHTML = '<h1>暂时无法进入</h1><p class="ac-lead"></p><button class="primary-button"></button>';
    $(box, 'p').textContent = message;
    const button = $(box, 'button');
    button.textContent = retry ? '重试' : '返回登录';
    button.onclick = () => { if (!retry) invite = null; initialize(); };
  }
  async function initialize() {
    shell();
    try {
      if (invite) {
        const preview = await api('account/invitation', {token: invite});
        showLogin(preview);
      } else {
        const state = await api('account');
        if (state.user) enter(state);
        else showLogin();
      }
    } catch (e) { showProblem(e.message, !invite || e instanceof TypeError); }
  }

  const manager = document.createElement('dialog');
  manager.className = 'ac-manager';
  manager.setAttribute('aria-labelledby', 'ac-manager-title');
  document.body.append(manager);
  const at = time => new Date(time).toLocaleString('zh-CN', {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
  function line(text, detail) {
    const el = document.createElement('div');
    el.className = 'ac-row';
    const words = document.createElement('div');
    const name = document.createElement('strong');
    const note = document.createElement('small');
    name.textContent = text;
    note.textContent = detail;
    words.append(name, note);
    el.append(words);
    return el;
  }

  function action(label, handler) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.className = 'ac-link';
    button.onclick = async () => {
      button.disabled = true;
      try { await handler(); }
      catch (e) { $(manager, '.ac-error').textContent = e.message; }
      finally { button.disabled = false; }
    };
    return button;
  }

  async function refreshManager() {
    const {legacy, users, invitations, canImport} = await api('admin/invitations');
    const select = $(manager, 'select');
    select.replaceChildren(new Option('新玩家，不导入旧记录', ''));
    const importList = $(manager, '[data-legacy]');
    importList.replaceChildren();
    for (const item of legacy.filter(item => item.available)) {
      const text = (item.side === 'left' ? '左侧' : '右侧') + ' · ' + item.name + ' · ' + item.count + ' 局';
      select.add(new Option(text, item.side));
      if (!canImport) continue;
      const row = line(item.name, text);
      row.append(action('导入到我的账号', async () => {
        if (!confirm('确定把「' + text + '」导入当前账号？此档案只能绑定一次。')) return;
        await api('account/import', {legacySide: item.side});
        location.reload();
      }));
      importList.append(row);
    }
    importList.parentElement.hidden = !importList.children.length;
    select.parentElement.hidden = select.options.length <= 1;
    const pending = $(manager, '[data-pending]');
    pending.replaceChildren();
    for (const item of invitations.filter(item => item.status === 'pending')) {
      const row = line(item.username, (item.kind === 'reset' ? '重设密码' : '注册') +
        (item.legacySide ? ' · ' + (item.legacySide === 'left' ? '左侧' : '右侧') + '档案' : '') + ' · ' + at(item.expiresAt) + ' 到期');
      row.append(action('撤销', async () => {
        await api('admin/invitations/' + encodeURIComponent(item.id), undefined, 'DELETE');
        if ($(manager, '.ac-result').dataset.username === item.username) clearLink();
        await refreshManager();
      }));
      pending.append(row);
    }
    if (!pending.children.length) pending.textContent = '没有待使用的链接。';
    const list = $(manager, '[data-users]');
    list.replaceChildren();
    for (const user of users) {
      const row = line(user.name, '@' + user.username);
      row.append(action('重设密码', async () => {
        if (!confirm('为 ' + user.username + ' 生成一次性重设链接？请只转给账号本人。')) return;
        await issue({username: user.username, kind: 'reset'});
      }));
      list.append(row);
    }
    $(manager, '[data-user-count]').textContent = users.length;
  }

  function clearLink() {
    const result = $(manager, '.ac-result');
    if (!result) return;
    result.hidden = true;
    $(result, 'input').value = '';
    result.dataset.username = '';
  }
  async function issue(data) {
    const result = $(manager, '.ac-result');
    const reply = await api('admin/invitations', data);
    const link = new URL(base);
    link.hash = 'invite=' + encodeURIComponent(reply.token);
    $(result, 'input').value = link.href;
    result.dataset.username = reply.username;
    $(result, 'small').textContent = reply.username + ' 的' + (reply.kind === 'reset' ? '重设' : '注册') + '链接，仅显示这一次，' + at(reply.expiresAt) + ' 到期。';
    $(result, 'button').textContent = '复制链接';
    result.hidden = false;
    result.scrollIntoView({block:'nearest'});
    $(manager, 'form').reset();
    await refreshManager();
  }

  async function manage() {
    if (manager.open) return;
    manager.innerHTML = `
      <button type="button" aria-label="关闭邀请管理" class="dialog-close">×</button>
      <h2 id="ac-manager-title">邀请管理</h2>
      <p class="ac-lead">指定朋友的登录账号，生成只能使用一次的注册链接。请私下发给本人，有效期 72 小时。</p>
      <form class="ac-form">
        <label>朋友的账号<input name="username" autocomplete="off" maxlength="24" required placeholder="中文、字母或数字开头，最长 24 位"></label>
        <label hidden>为这位朋友导入旧档案<select name="legacySide"></select></label>
        <button disabled class="primary-button"><span>生成注册链接</span><b aria-hidden="true">＋</b></button>
      </form>
      <p class="ac-error" role="alert"></p>
      <div class="ac-result" hidden>
        <small role="status"></small>
        <div><input readonly aria-label="一次性链接"><button class="ac-link" type="button">复制链接</button></div>
      </div>
      <section hidden><h3>导入我的旧档案</h3><div data-legacy></div></section>
      <section><h3>待使用的链接</h3><div data-pending></div></section>
      <section><h3>玩家 <span data-user-count></span></h3><div data-users></div></section>`;
    $(manager, '.dialog-close').onclick = () => manager.close();
    manager.onclose = clearLink;
    manager.showModal();
    const form = $(manager, 'form');
    const button = $(form, 'button');
    const error = $(manager, '.ac-error');
    $(manager, '.ac-result button').onclick = async event => {
      const control = event.currentTarget;
      const input = $(manager, '.ac-result input');
      try {
        await navigator.clipboard.writeText(input.value);
        control.textContent = '已复制';
      } catch { input.focus(); input.select(); control.textContent = '请复制选中内容'; }
    };
    form.onsubmit = async event => {
      event.preventDefault();
      if (button.disabled) return;
      button.disabled = true;
      error.textContent = '';
      try {
        await issue({username:form.elements.username.value.trim(), legacySide:form.elements.legacySide.value || null, kind:'register'});
      } catch (e) { error.textContent = e.message; }
      finally { button.disabled = false; }
    };
    try { await refreshManager(); button.disabled = false; }
    catch (e) { error.textContent = e.message; }
  }

  document.addEventListener('click', async event => {
    if (event.target.closest('[data-manage-invites]')) return manage();
    if (!event.target.closest('[data-game-logout]')) return;
    if (window.shujiHasLiveGame?.() && !confirm('你还在房间内。退出登录后若未及时重连，可能判负。继续退出？')) return;
    try {
      await api('account/logout', {});
      location.replace(base.href);
    } catch (e) { alert(e.message); }
  });
  // Never show a cached account page after switching identity in another tab.
  window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
  // Opening a registration link while already on /shuji/ is a fragment-only navigation.
  window.addEventListener('hashchange', () => {
    if (new URLSearchParams(location.hash.slice(1)).has('invite')) location.reload();
  });
  initialize();
  return { ready, expired: () => location.reload() };
})();
