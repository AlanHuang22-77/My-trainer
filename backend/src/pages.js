const page = (title, body) => `<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#10201f;color:#eef5ee;font:17px/1.6 -apple-system,"PingFang TC","Noto Sans TC",sans-serif}
main{width:min(400px,calc(100vw - 40px))}h1{font-size:26px;margin:0 0 16px}label{display:block;color:#9db5ae}
input,button{font:inherit;box-sizing:border-box;width:100%;min-height:52px;border-radius:12px;border:1px solid #2c4744;padding:0 16px;margin-top:8px}
input{background:#182d2b;color:inherit}button{background:#ffc53d;color:#231a00;font-weight:600;margin-top:16px;cursor:pointer}
.bad{color:#ff8f7a}a{color:#ffc53d}dt{color:#9db5ae}dd{margin:0 0 12px;font-size:20px}</style></head><body><main>${body}</main></body></html>`;

export const loginPage = (error = '') => page('登入手搓訓練台', `<h1>手搓訓練台</h1>
${error ? `<p class="bad" role="alert">${error}</p>` : ''}
<form method="post" action="/login"><label for="p">密碼</label>
<input id="p" name="password" type="password" autocomplete="current-password" required autofocus>
<button>登入</button></form>`);

export const setupPage = () => page('尚未設定密碼', `<h1>還差一步</h1>
<p>後端已部署，但還沒設定登入密碼，所以先鎖住。</p>
<p>請到 Cloudflare 的 Settings → Variables and Secrets，新增類型為 Secret 的 <b>APP_PASSWORD</b>，至少 20 個字元。</p>`);

export const statusPage = s => page('後端狀態', `<h1>後端正常</h1>
<dl><dt>騎乘紀錄</dt><dd>${s.rides} 筆</dd><dt>資料庫大小</dt><dd>${(s.databaseBytes / 1024).toFixed(0)} KB</dd></dl>
<p><a href="/coach">AI 教練</a>　<a href="/">訓練台</a></p>
<form method="post" action="/logout"><button>登出這台裝置</button></form>`);
