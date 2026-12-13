import { t } from './i18n.js';

// Stable inputs: refreshes and language changes update labels, not form values.
// All secrets stay in this menu's DOM/closure, never storage or navigation state.
export function setupPasswordMenu({ menu, model, close, navigate = url => location.assign(url), githubLogin }) {
  const make = (tag, text) => { const el = document.createElement(tag); if (text) el.textContent = text; return el; };
  const panel = make('section'); panel.className = 'account-password';
  const title = make('h2'); title.id = 'account-password-title';
  menu.setAttribute('role', 'dialog'); menu.setAttribute('aria-labelledby', title.id);
  const tabs = make('div'); tabs.className = 'account-password__tabs';
  const messages = make('p'); messages.id = 'account-password-message'; messages.setAttribute('role', 'status'); messages.setAttribute('aria-live', 'polite');
  const note = make('p'); note.className = 'hint';
  const form = make('form'); form.id = 'account-password-form';
  const fields = {};
  for (const [name, type, autocomplete, max] of [
    ['name', 'text', 'name', 60], ['email', 'email', 'username', 254],
    ['password', 'password', 'current-password', 128], ['code', 'text', 'one-time-code', 128],
    ['newPassword', 'password', 'new-password', 128],
  ]) {
    const label = make('label'), caption = make('span'), input = make('input');
    input.name = name; input.id = `account-password-${name}`; input.type = type; input.autocomplete = autocomplete; input.maxLength = max;
    input.setAttribute('aria-describedby', messages.id); input.spellcheck = false;
    if (name === 'newPassword') input.minLength = 12;
    label.append(caption, input); form.append(label); fields[name] = { label, caption, input };
  }
  const submit = make('button'); submit.type = 'submit'; submit.id = 'account-password-submit'; form.append(submit);
  const github = make('button'); github.type = 'button'; github.id = 'account-github-login'; github.className = 'account-login-recommended';
  const githubNote = make('p'); githubNote.className = 'hint account-login-recommendation';
  const divider = make('div'); divider.className = 'account-login-divider'; divider.setAttribute('aria-hidden', 'true');
  const emailChoice = make('button'); emailChoice.type = 'button'; emailChoice.id = 'account-email-choice'; emailChoice.className = 'account-login-email-choice';
  const emailPanel = make('section'); emailPanel.id = 'account-email-panel';
  const emailTitle = make('h3'); emailTitle.id = 'account-email-title'; emailPanel.setAttribute('aria-labelledby', emailTitle.id);
  emailChoice.setAttribute('aria-controls', emailPanel.id);
  const githubRecovery = make('button'); githubRecovery.type = 'button'; githubRecovery.id = 'account-github-recovery';
  const recoveryPanel = make('section'); recoveryPanel.id = 'account-recovery-codes'; recoveryPanel.hidden = true;
  const codeNote = make('p'), codeList = make('ol');
  const copy = make('button'); copy.type = 'button'; copy.id = 'account-recovery-copy';
  const acknowledge = make('button'); acknowledge.type = 'button'; acknowledge.id = 'account-recovery-saved';
  const exit = make('button'); exit.type = 'button'; exit.id = 'account-recovery-exit';
  recoveryPanel.append(codeNote, codeList, copy, acknowledge, exit);
  emailPanel.append(emailTitle, tabs, form, githubRecovery, note);
  panel.append(title, github, githubNote, divider, emailChoice, emailPanel, messages, recoveryPanel); menu.prepend(panel);
  let mode = 'signin', emailSelected = false, codes = null, message = '', signed = Boolean(model.user), proofChecked = false, proofReady = false, waitUntil = 0, waitTimer;
  emailChoice.addEventListener('click', () => { if (codes || model.busy || Date.now() < waitUntil) return; emailSelected = !emailSelected; render(); });
  const clearPasswords = () => { fields.password.input.value = ''; fields.newPassword.input.value = ''; fields.code.input.value = ''; };
  const labels = {
    account: ['账户安全', 'Account security'],
    signin: ['邮箱密码登录', 'Sign in with email'], signup: ['创建账户', 'Create account'],
    recover: ['使用恢复码重设密码', 'Reset with recovery code'], reissue: ['重新生成恢复码', 'Reissue recovery codes'],
    complete: ['完成 GitHub 邮箱恢复', 'Complete GitHub email recovery'],
  };
  const tabButtons = ['signin', 'signup', 'recover', 'reissue'].map(value => {
    const button = make('button'); button.type = 'button'; button.id = `account-mode-${value}`;
    button.addEventListener('click', () => { if (codes || model.busy) return; mode = value; emailSelected = true; message = ''; render(); fields[mode === 'reissue' ? 'password' : mode === 'signup' ? 'name' : 'email'].input.focus(); });
    tabs.append(button); return { button, value };
  });
  function render() {
    const nowSigned = Boolean(model.user);
    if (nowSigned !== signed) { signed = nowSigned; if (!codes) { mode = signed ? 'account' : 'signin'; emailSelected = false; } }
    const enabled = model.accountOrigin === location.origin && navigator.onLine;
    const waiting = Date.now() < waitUntil;
    const emailVisible = signed || emailSelected || mode === 'complete';
    title.textContent = codes ? t('保存一次性恢复码', 'Save your recovery codes') : signed || mode === 'complete' ? t(...labels[mode]) : t('选择登录方式', 'Choose how to sign in');
    emailTitle.textContent = t(...labels[mode]); emailTitle.hidden = mode === 'account';
    emailPanel.hidden = Boolean(codes) || !emailVisible;
    emailChoice.hidden = signed || Boolean(codes) || mode === 'complete';
    emailChoice.disabled = !enabled || model.busy || waiting;
    emailChoice.textContent = t('使用邮箱密码', 'Use email and password'); emailChoice.setAttribute('aria-expanded', String(emailSelected));
    githubNote.hidden = divider.hidden = signed || Boolean(codes) || mode === 'complete';
    githubNote.textContent = t('推荐：无需另设日历密码。管理员请使用 GitHub 登录。', 'Recommended: no separate calendar password. Administrators must use GitHub.');
    divider.textContent = t('或', 'or');
    tabs.hidden = Boolean(codes);
    menu.querySelector('.account-menu__actions').hidden = Boolean(codes);
    for (const { button, value } of tabButtons) { button.textContent = t(...({ signin: ['登录', 'Sign in'], signup: ['注册', 'Sign up'], recover: ['忘记密码', 'Forgot password'], reissue: ['管理恢复码', 'Manage recovery codes'] }[value])); button.hidden = signed ? value !== 'reissue' : value === 'reissue'; button.setAttribute('aria-pressed', String(value === mode)); button.disabled = model.busy || waiting; }
    form.hidden = Boolean(codes) || mode === 'account' || !emailVisible;
    title.hidden = mode === 'account' && !codes;
    const active = !emailVisible ? [] : mode === 'signup' ? ['name', 'email', 'password'] : mode === 'recover' ? ['email', 'code', 'newPassword'] : mode === 'reissue' ? ['password'] : mode === 'complete' ? ['newPassword'] : mode === 'account' ? [] : ['email', 'password'];
    for (const [name, field] of Object.entries(fields)) {
      field.label.hidden = !active.includes(name); field.input.disabled = !active.includes(name) || !enabled || model.busy || waiting;
      field.input.required = active.includes(name);
      field.caption.textContent = t(...({ name: ['姓名', 'Name'], email: ['邮箱', 'Email'], password: mode === 'reissue' ? ['当前密码', 'Current password'] : ['密码', 'Password'], code: ['一次性恢复码', 'One-time recovery code'], newPassword: ['新密码（12–128 个字符）', 'New password (12–128 characters)'] }[name]));
    }
    fields.password.input.autocomplete = mode === 'signup' ? 'new-password' : 'current-password';
    fields.password.input.minLength = mode === 'signup' ? 12 : 1;
    submit.textContent = model.busy ? t('请稍候…', 'Please wait…') : t(...({ signin: ['登录', 'Sign in'], signup: ['创建账户', 'Create account'], recover: ['重设密码', 'Reset password'], reissue: ['生成新恢复码', 'Generate new codes'], complete: ['确认重设并绑定 GitHub', 'Confirm reset and bind GitHub'], account: ['账户安全', 'Account security'] }[mode])); submit.disabled = !enabled || model.busy || waiting;
    github.hidden = signed || Boolean(codes) || mode === 'complete'; github.disabled = !enabled || model.busy || waiting; github.textContent = t('使用 GitHub 登录 · 推荐', 'Sign in with GitHub · Recommended');
    githubRecovery.hidden = signed || Boolean(codes) || mode !== 'recover'; githubRecovery.disabled = !enabled || model.busy || waiting;
    githubRecovery.textContent = t('通过 GitHub 验证邮箱归属来恢复', 'Recover by verifying email ownership with GitHub');
    note.hidden = Boolean(codes) || mode === 'account';
    note.textContent = mode === 'recover' || mode === 'complete' ? t('恢复会撤销旧会话、CLI 凭据及恢复码；完成后需重新登录。GitHub 验证邮箱归属，确认重设后绑定该身份；不会仅凭同邮箱直接登录。', 'Recovery revokes old sessions, CLI credentials and codes. Sign in again afterward. GitHub proves email ownership; confirming the reset binds that identity. A matching email alone never signs you in.') : t('邮箱尚未验证；不会自动关联同邮箱的 GitHub 身份。新密码须为 12–128 个字符。自选仅由你确认导入。', 'Email is unverified; GitHub identities with the same email are not automatically linked. New passwords need 12–128 characters. Favorites are imported only with your confirmation.');
    messages.textContent = waiting ? t('请求过于频繁，请等待一分钟后重试。', 'Too many requests. Wait one minute before retrying.') : ({ error: t('操作未完成，请检查输入或稍后重试。', 'Request not completed. Check your input or try again later.'), signin: t('密码已重设，请重新登录。', 'Password reset. Sign in again.'), copied: t('恢复码已复制。', 'Recovery codes copied.'), copyError: t('无法复制，请手动保存恢复码。', 'Could not copy. Save the recovery codes manually.') }[message] || '');
    recoveryPanel.hidden = !codes;
    codeNote.textContent = t('这 5 个恢复码只显示一次，每个仅可使用一次。请保存到安全位置；未确认保存前不会关闭此菜单。', 'These 5 codes are shown only once and each works once. Save them somewhere safe. This menu stays open until you acknowledge saving them.');
    copy.textContent = t('复制恢复码', 'Copy recovery codes'); acknowledge.textContent = t('我已安全保存', 'I saved them safely'); exit.textContent = t('放弃保存并关闭', 'Discard codes and close');
    copy.disabled = !codes;
  }
  function failure(result) {
    message = 'error';
    if (result.status === 429) { waitUntil = Date.now() + 60000; clearTimeout(waitTimer); waitTimer = setTimeout(render, 60000); }
    render();
  }
  async function perform(action, body) {
    if (codes || model.busy || Date.now() < waitUntil) return;
    const result = await model.passwordAction(action, body);
    if (!result.ok) { failure(result); return; }
    clearPasswords(); message = '';
    if (result.codes) {
      codes = result.codes; codeList.replaceChildren(...codes.map(code => make('li', code))); menu.hidden = false;
      render(); acknowledge.focus();
      if (action === 'signup') await model.connect();
    } else if (action === 'github') navigate(result.url);
    else { await model.connect(); close(true); }
    render();
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (form.hidden || !form.reportValidity()) return;
    const value = name => fields[name].input.value;
    const body = mode === 'signin' ? { email: value('email'), password: value('password') } : mode === 'signup' ? { name: value('name'), email: value('email'), password: value('password') } : mode === 'recover' ? { email: value('email'), code: value('code'), newPassword: value('newPassword') } : mode === 'reissue' ? { password: value('password') } : { newPassword: value('newPassword') };
    void perform(mode, body);
  });
  github.addEventListener('click', async () => {
    if (!await githubLogin()) failure({ status: model.status === 'wait' ? 429 : 0 });
  });
  githubRecovery.addEventListener('click', () => {
    if (!fields.email.input.reportValidity()) return;
    void perform('github', { email: fields.email.input.value });
  });
  copy.addEventListener('click', async () => {
    if (!codes) return;
    try { await navigator.clipboard.writeText(codes.join('\n')); message = 'copied'; }
    catch { message = 'copyError'; }
    render();
  });
  function discard(leave) {
    const needsSignin = !signed;
    codes = null; codeList.replaceChildren(); clearPasswords();
    mode = signed ? 'account' : 'signin'; emailSelected = needsSignin; message = needsSignin ? 'signin' : ''; render();
    if (leave) close(true); else (signed ? tabButtons.find(item => item.value === 'reissue').button : fields.email.input).focus();
  }
  acknowledge.addEventListener('click', () => discard(false)); exit.addEventListener('click', () => discard(true));
  render();
  return {
    render, canClose: () => !codes,
    async opened() {
      if (proofChecked || codes || model.user || model.accountOrigin !== location.origin || model.busy) return;
      const result = await model.passwordAction('proof');
      if (!result.ok) { failure(result); return; } // Unavailable proof never unlocks the form.
      proofChecked = true; proofReady = result.ready;
      if (proofReady && !codes && !model.user) { mode = 'complete'; emailSelected = true; fields.email.input.value = result.email; render(); }
    },
    closed() { /* Keep in-memory drafts across language changes and incidental closes. */ },
  };
}
