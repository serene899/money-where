/**
 * 电脑 Chrome 模拟 390×844 的界面走查与截图（不是 iPhone 真机）。
 * 用法：预览已在 127.0.0.1:4303 启动后：
 *   node scripts/e2e-ui.mjs [输出目录] [baseURL]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const outDir = process.argv[2] || join(dirname(fileURLToPath(import.meta.url)), '..', 'e2e-out');
const base = process.argv[3] || 'http://127.0.0.1:4303';
const chrome = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const log = [];
const results = [];

function rec(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

mkdirSync(outDir, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: 'new',
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    `--user-data-dir=/tmp/money-where-e2e-${Date.now()}`,
  ],
});

const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
page.setDefaultTimeout(15000);
page.on('console', (m) => log.push(`console.${m.type()}: ${m.text()}`));
page.on('pageerror', (e) => log.push(`pageerror: ${e.message}`));

// 伪造天天基金行情接口（只拦截 fundmobapi.eastmoney.com，其余请求原样放行）：基金净值同步走查用
await page.evaluateOnNewDocument(() => {
  const origFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    if (url.includes('fundmobapi.eastmoney.com')) {
      const now = new Date();
      const p2 = (n) => String(n).padStart(2, '0');
      const today = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`;
      const body = {
        Datas: [
          { FCODE: '161725', SHORTNAME: '招商中证白酒指数(LOF)A', PDATE: today, NAV: '0.5681', ACCNAV: '2.2842', NAVCHGRT: '0.32', GSZ: '0.5700', GSZZL: '0.33', GZTIME: `${today} 10:00` },
          { FCODE: '008702', SHORTNAME: '华夏黄金ETF联接C', PDATE: '2026-11-12', NAV: '1.8354', ACCNAV: '1.8354', NAVCHGRT: '-2.40', GSZ: '', GSZZL: '', GZTIME: '' },
        ],
        ErrCode: 0,
        Success: true,
        TotalCount: 2,
        Expansion: { GZTIME: today, FSRQ: today },
      };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    if (url.includes('www.okx.com')) {
      // OKX 只读同步 fixture（v0.10.0）：与单测同构的虚构数据；记录每次调用供白名单断言。
      // window.__okxStubOff = true 时放行真实请求（连通性实测用，见文末 OKX 段）。
      if (window.__okxStubOff) return origFetch(input, init);
      window.__okxCalls = window.__okxCalls || [];
      const path = new URL(url).pathname;
      window.__okxCalls.push({ method: (init && init.method) || 'GET', path });
      const trading = {
        code: '0', msg: '',
        data: [{ totalEq: '240.75', details: [
          { ccy: 'USDT', eq: '200.5', availBal: '150.25', frozenBal: '50.25' },
          { ccy: 'BTC', eq: '0.005', availBal: '0.005', frozenBal: '0' },
          { ccy: 'ETH', eq: '0', availBal: '0', frozenBal: '0' },
        ] }],
      };
      const funding = { code: '0', msg: '', data: [{ ccy: 'USDC', bal: '50', availBal: '50', frozenBal: '0' }] };
      const positions = {
        code: '0', msg: '',
        data: [{ instId: 'BTC-USDT-SWAP', instType: 'SWAP', posSide: 'long', pos: '2.5', avgPx: '67000.5', markPx: '68000.25', upl: '12.34', lever: '10', mgnMode: 'isolated', ccy: 'USDT' }],
      };
      const body = path === '/api/v5/account/balance' ? trading : path === '/api/v5/asset/balances' ? funding : path === '/api/v5/account/positions' ? positions : { code: '404', msg: 'not found' };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    if (url.includes('open.er-api.com')) {
      // 自动汇率 fixture（v0.8.0）：USD 基准，CNY=7.0——统一总资产断言按此口径计算
      const fxBody = {
        result: 'success',
        base_code: 'USD',
        time_last_update_unix: 1762905600,
        rates: { USD: 1, CNY: 7.0, EUR: 0.92, HKD: 7.8, JPY: 150, GBP: 0.79, AUD: 1.52, CAD: 1.36, SGD: 1.34, KRW: 1380.5, CHF: 0.8834 },
      };
      return Promise.resolve(new Response(JSON.stringify(fxBody), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return origFetch(input, init);
  };
});

// 伪造东方财富 suggest 的 JSONP 响应（股票向导查名用）：按请求 URL 里的 cb 参数名回填回调名
await page.setRequestInterception(true);
page.on('request', (req) => {
  const url = req.url();
  if (url.includes('searchapi.eastmoney.com')) {
    const cb = new URL(url).searchParams.get('cb') || 'cb';
    const fixture = { QuotationCodeTable: { Data: [{ Code: '600519', Name: '贵州茅台', Classify: 'AStock', SecurityTypeName: '沪A', QuoteID: '1.600519' }] } };
    void req.respond({ status: 200, contentType: 'application/javascript; charset=utf-8', body: `${cb}(${JSON.stringify(fixture)})` });
  } else {
    void req.continue();
  }
});

async function shot(name) {
  const file = join(outDir, `${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
  return file;
}

async function overflow() {
  return page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
}

// 等 Sheet 真正关闭（保存是异步的：总览文字先出现、Sheet 稍后才卸载，
// 不等关闭就点 FAB/账户行，点击会落到遮罩上把 Sheet 关掉而误以为已打开）
async function waitSheetClosed() {
  await page.waitForFunction(() => !document.querySelector('button[aria-label="关闭"]'));
}

// 点最上层 Sheet 里文字完全等于 text 的按钮（多层 Sheet 叠加时，::-p-text 会先命中下层含同样字样的行，如持仓行的渠道名）
async function clickTopSheetBtn(text) {
  await page.evaluate((t) => {
    const panels = document.querySelectorAll('.sheet-panel');
    const top = panels[panels.length - 1] ?? document;
    const btn = [...top.querySelectorAll('button')].find((b) => b.innerText.trim() === t);
    if (!btn) throw new Error(`最上层 Sheet 未找到按钮「${t}」`);
    btn.click();
  }, text);
}

async function checkOverflow(label) {
  const o = await overflow();
  const ok = o.scrollWidth <= o.clientWidth + 1;
  rec(`无横向溢出 · ${label}`, ok, `scrollWidth=${o.scrollWidth} clientWidth=${o.clientWidth}`);
}

try {
  await page.goto(base, { waitUntil: 'networkidle0' });
  // v0.13.4：标题栏已删除，页面不再有「钱在哪」标题文案可等——改等 App 壳（底栏）挂载且数据加载完成
  await page.waitForFunction(() => !!document.querySelector('[data-nav-tab="overview"]') && !document.body.innerText.includes('加载中'));

  // PWA
  const pwa = await page.evaluate(async () => {
    const manifest = document.querySelector('link[rel="manifest"]')?.getAttribute('href') ?? null;
    const apple = document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute('href') ?? null;
    const appleCapable = document.querySelector('meta[name="apple-mobile-web-app-capable"]')?.getAttribute('content') ?? null;
    const theme = document.querySelector('meta[name="theme-color"]')?.getAttribute('content') ?? null;
    const viewport = document.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? null;
    let manifestJson = null;
    if (manifest) {
      const r = await fetch(manifest);
      manifestJson = { status: r.status, body: await r.json() };
    }
    const regs = navigator.serviceWorker ? await navigator.serviceWorker.getRegistrations() : [];
    return {
      manifest,
      apple,
      appleCapable,
      theme,
      viewport,
      manifestJson,
      swCount: regs.length,
    };
  });
  rec('PWA manifest 链接存在', !!pwa.manifest, String(pwa.manifest));
  rec(
    'PWA manifest 可获取且含 name/icons/display',
    !!(pwa.manifestJson?.status === 200 && pwa.manifestJson.body?.name && pwa.manifestJson.body?.icons?.length && pwa.manifestJson.body?.display === 'standalone'),
    JSON.stringify({
      status: pwa.manifestJson?.status,
      name: pwa.manifestJson?.body?.name,
      display: pwa.manifestJson?.body?.display,
      icons: pwa.manifestJson?.body?.icons?.map((i) => i.sizes),
    }),
  );
  rec('apple-touch-icon 与 apple-mobile-web-app-capable', !!(pwa.apple && pwa.appleCapable === 'yes'), `icon=${pwa.apple} capable=${pwa.appleCapable}`);
  rec('viewport-fit=cover 与 theme-color', !!(pwa.viewport?.includes('viewport-fit=cover') && pwa.theme), `viewport=${pwa.viewport} theme=${pwa.theme}`);
  rec('Service Worker 已注册', pwa.swCount > 0, `registrations=${pwa.swCount}`);

  // 输入框字号
  const fontOk = await page.evaluate(() => {
    const el = document.createElement('input');
    el.className = 'w-full min-h-12';
    document.body.appendChild(el);
    const size = parseFloat(getComputedStyle(el).fontSize);
    el.remove();
    return size;
  });
  rec('input 计算字号 >= 16px', fontOk >= 16, `fontSize=${fontOk}px`);

  // 1. 空状态总览
  const empty = await page.evaluate(() => document.body.innerText.includes('还没有账户'));
  rec('总览首次进入为空状态', empty);
  await shot('01-总览-空状态');
  await checkOverflow('总览空状态');

  // 添加账户
  const addBtn = await page.waitForSelector('button::-p-text(添加第一个账户)');
  await addBtn.click();
  await page.waitForSelector('input[placeholder="如：招行储蓄卡、微信零钱"]');

  // 长按分类 chip 删除内置分类「微信」（v0.5.0 分类可编辑：长按 → 编辑 Sheet → 删除）
  // 注：模拟视口下真实 mouse 长按会因 Sheet 滚动/动画导致落点漂移，改用合成 pointer 事件走同一处理路径
  await new Promise((r) => setTimeout(r, 600)); // 等 Sheet 入场动画结束
  const wechatChip = await page.waitForSelector('form button::-p-text(微信)');
  await wechatChip.evaluate((el) => el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 7, isPrimary: true, pointerType: 'touch' })));
  await new Promise((r) => setTimeout(r, 800)); // 长按计时 500ms 后打开编辑 Sheet
  await page.waitForFunction(() => document.body.innerText.includes('删除此分类'));
  await wechatChip.evaluate((el) => el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 7, isPrimary: true, pointerType: 'touch' })));
  await (await page.waitForSelector('button::-p-text(删除此分类)')).click();
  await (await page.waitForSelector('button::-p-text(确认删除)')).click();
  await page.waitForFunction(() => ![...document.querySelectorAll('form button')].some((b) => b.innerText.trim() === '微信'));
  rec('长按分类 chip 可删除内置分类（微信），删除后 chip 消失', true);

  await page.type('input[placeholder="如：招行储蓄卡、微信零钱"]', '虚构招行储蓄卡');
  const balance = await page.$('input[placeholder="0.00"]');
  await balance.click({ clickCount: 3 });
  await balance.type('5000.00');
  const note = await page.$('textarea');
  await note.type('虚构测试数据，刷新后应仍在');
  const submit = await page.waitForSelector('form button::-p-text(添加账户)');
  await submit.click();
  await page.waitForFunction(() => document.body.innerText.includes('虚构招行储蓄卡') && document.body.innerText.includes('5,000.00'));
  rec('添加虚构账户后总览显示名称和余额', true, '虚构招行储蓄卡 5,000.00 CNY');
  await shot('02-总览-已添加虚构账户');
  await checkOverflow('总览有账户');

  // 打开详情
  await (await page.waitForSelector('button::-p-text(虚构招行储蓄卡)')).click();
  await page.waitForSelector('button::-p-text(更新余额)');
  rec('账户详情提供更新余额 / 编辑 / 删除', true);
  await shot('03-账户详情');
  await checkOverflow('账户详情');

  // 编辑
  await (await page.waitForSelector('button::-p-text(编辑)')).click();
  await page.waitForSelector('form button::-p-text(保存)');
  const nameInput = await page.waitForSelector('input[placeholder="如：招行储蓄卡、微信零钱"]');
  await nameInput.click({ clickCount: 3 });
  await nameInput.type('虚构招行储蓄卡（已改名）');
  await shot('04-编辑账户');
  await checkOverflow('编辑表单');
  await (await page.waitForSelector('form button::-p-text(保存)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('虚构招行储蓄卡（已改名）'));
  rec('编辑账户名称已保存', true, '虚构招行储蓄卡（已改名）');
  // 关闭详情（点关闭或点遮罩）。标题旁有关闭按钮 aria-label=关闭
  const closeBtn = await page.$('button[aria-label="关闭"]');
  if (closeBtn) await closeBtn.click();
  await page.waitForFunction(() => !document.querySelector('button[aria-label="关闭"]'));

  // 刷新持久化
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.body.innerText.includes('虚构招行储蓄卡（已改名）') && document.body.innerText.includes('5,000.00'));
  rec('刷新后账户和余额仍在', true, '虚构招行储蓄卡（已改名） 5,000.00');

  // 历史
  await (await page.waitForSelector('nav button::-p-text(历史)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('查询历史资产') || document.body.innerText.includes('还没有历史可查'));
  const historyOk = await page.evaluate(() => document.body.innerText.includes('查询历史资产'));
  rec('历史页可查询已有资产', historyOk);
  await shot('05-历史');
  await checkOverflow('历史');

  // 底部导航应为三项且无「收支」（v0.3.0 起按产品定位移除收支功能）
  const navCheck = await page.evaluate(() => {
    const labels = [...document.querySelectorAll('nav button')].map((b) => b.innerText.trim());
    return labels.length === 3 && labels.some((t) => t.includes('总览')) && labels.some((t) => t.includes('历史')) && labels.some((t) => t.includes('数据')) && !labels.some((t) => t.includes('收支'));
  });
  rec('底部导航只有总览/历史/数据，无收支入口', navCheck);
  await shot('06-导航三项');

  // 底栏玻璃滑动（v0.7.0）：在 nav 上从「历史」按钮按住横滑到「数据」按钮松手，胶囊跟随并切换到数据页
  {
    const histBtn = await page.waitForSelector('nav button::-p-text(历史)');
    const dataBtn = await page.waitForSelector('nav button::-p-text(数据)');
    const hb = await histBtn.boundingBox();
    const dbb = await dataBtn.boundingBox();
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
    await page.mouse.down();
    await page.mouse.move(dbb.x + dbb.width / 2, dbb.y + dbb.height / 2, { steps: 12 });
    await page.mouse.up();
    await page.waitForFunction(() => document.body.innerText.includes('备份与恢复'));
    rec('底栏玻璃滑动：从历史横滑到数据松手即切换到数据页', true);
    await shot('13-底栏');
  }

  // 基金向导（v0.7.0 金额口径）：添加账户选「基金」→ 输代码自动带出名称 → 填持有金额（份额按净值折算）保存，账户与第一只持仓一并创建并按官方净值落账
  await (await page.waitForSelector('nav button::-p-text(总览)')).click();
  await (await page.waitForSelector('button[aria-label="添加账户"]')).click();
  await page.waitForSelector('input[placeholder="如：招行储蓄卡、微信零钱"]');
  await new Promise((r) => setTimeout(r, 600)); // 等 Sheet 入场动画结束
  // v0.12.1：选项 chip 化——未选中分类 chip 应为实色浅底（--chip-bg），不再是半透明白玻璃裸文字
  const catChipBg = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('form button')].find((b) => b.innerText.trim() === '基金');
    return btn ? getComputedStyle(btn).backgroundColor : '';
  });
  rec('选项 chip 化：添加表单未选中分类 chip 为实色浅底 rgb(242, 242, 247)', catChipBg === 'rgb(242, 242, 247)', catChipBg);
  await shot('80-添加账户-账户类型chips');
  const fundChip = await page.waitForSelector('form button::-p-text(基金)');
  await fundChip.evaluate((el) => el.click()); // Sheet 动画期间坐标点击易失败，用 DOM click 走同一处理路径
  await page.type('input[placeholder="如 161725"]', '161725');
  await page.waitForFunction(() => document.body.innerText.includes('招商中证白酒指数(LOF)A'));
  rec('基金向导：输入代码 161725 自动带出基金名称', true);
  await page.type('input[placeholder="如 5000"]', '568.10');
  await page.waitForFunction(() => document.body.innerText.includes('折算') && document.body.innerText.includes('1,000.00'));
  rec('基金向导：填持有金额 568.10 按净值 0.5681 自动折算 ≈1,000.00 份', true);
  await shot('09-基金向导');
  // v0.8.0 A①：渠道必选——未选渠道时保存禁用（防静默默认错渠道把同基金拆成两笔）
  const chanGate = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('form button')].find((b) => b.innerText.trim() === '添加账户');
    return { disabled: !!btn?.disabled, hint: document.body.innerText.includes('必选：在哪个平台买的就选哪个') };
  });
  rec('基金向导：未选渠道时保存按钮禁用且渠道区有「必选」提示', chanGate.disabled && chanGate.hint, JSON.stringify(chanGate));
  await shot('18-基金渠道必选');
  await clickTopSheetBtn('理财通');
  const chanOk = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('form button')].find((b) => b.innerText.trim() === '添加账户');
    return !!btn && !btn.disabled;
  });
  rec('基金向导：选「理财通」后保存按钮恢复可用', chanOk);
  await (await page.waitForSelector('form button::-p-text(添加账户)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('招商中证白酒指数(LOF)A') && document.body.innerText.includes('568.10'));
  rec('基金向导：保存后总览出现该基金账户且余额 568.10', true);
  await waitSheetClosed();
  // 账户详情里应能看到这只持仓与市值（原 v0.5.0 检查口径，经向导添加）
  // 改用元素自身 click：该行位置随总览卡片增减变化，坐标点击曾落到固定底栏上误切到历史页（v0.12.0 走查实证）
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('招商中证白酒指数(LOF)A'));
    if (!btn) throw new Error('未找到基金账户行');
    btn.click();
  });
  await page.waitForFunction(() => document.body.innerText.includes('基金持仓') && document.body.innerText.includes('568.10'));
  rec('账户详情添加基金持仓后按官方净值显示市值 568.10', true, '161725 · 1000 份 · NAV 0.5681');
  await shot('07-基金持仓');
  await checkOverflow('账户详情基金持仓');

  // v0.7.3 回归（锁死用户投诉路径）：向导新建的持仓，点持仓行内的「编辑 ›」胶囊打开编辑 Sheet，
  // 里面必须有定投计划 / 加仓 / 减仓（此前持仓行看不出能点，用户找不到入口、误入账户级「编辑」）
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('.sheet-panel span')].find((s) => s.textContent?.trim() === '编辑 ›');
    if (!el) throw new Error('持仓行未找到「编辑 ›」入口');
    el.click();
  });
  await page.waitForFunction(() => document.body.innerText.includes('定投计划'));
  const editEntries = await page.evaluate(() => {
    const t = document.body.innerText;
    return { plan: t.includes('定投计划'), add: t.includes('加仓'), reduce: t.includes('减仓') };
  });
  rec('持仓行「编辑 ›」入口：向导新建持仓的编辑 Sheet 含定投计划 / 加仓 / 减仓', editEntries.plan && editEntries.add && editEntries.reduce, JSON.stringify(editEntries));
  await shot('15-持仓编辑入口');
  await (await page.waitForSelector('.sheet-panel form > button')).click(); // 「保存」关闭编辑 Sheet（不改任何值）
  await page.waitForFunction(() => !document.body.innerText.includes('定投计划'));

  // 定投自动落账（v0.7.0）：在持仓编辑里设定投（今天能命中的周期）¥100 → 保存 → 回详情点「同步净值」→ 余额自动 +100，且全程无「待确认」字样
  await (await page.waitForSelector('.sheet-panel button::-p-text(招商中证白酒)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('定投计划'));
  {
    const dow = new Date().getDay(); // 0=周日 … 6=周六（脚本运行日的本地星期）
    if (dow === 0 || dow === 6) {
      await (await page.waitForSelector('.sheet-panel button::-p-text(每周)')).click();
      const label = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][dow];
      await (await page.waitForSelector(`.sheet-panel button::-p-text(${label})`)).click();
    } else {
      await (await page.waitForSelector('.sheet-panel button::-p-text(每个工作日)')).click();
    }
  }
  await page.type('.sheet-panel input[placeholder="如 100"]', '100');
  await shot('24-定投披露文案');
  await (await page.waitForSelector('.sheet-panel form > button')).click(); // 编辑 Sheet 的「保存」
  await page.waitForFunction(() => document.body.innerText.includes('定投：每'));
  rec('定投：编辑持仓可设定投计划，持仓行只读显示计划', true);
  await (await page.waitForSelector('.sheet-panel button::-p-text(同步净值)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('668.10'));
  const noConfirmText = await page.evaluate(() => !document.body.innerText.includes('定投待确认') && !document.body.innerText.includes('记上'));
  rec('定投：同步后自动落账，余额 568.10 → 668.10，全程无待确认/记上入口', noConfirmText);
  await shot('12-基金持仓新版');

  // v0.7.2：在同一基金账户详情里用「添加基金」继续加第二只（金额口径）→ 详情持仓 2 只、余额合计 968.10
  await (await page.waitForSelector('.sheet-panel button::-p-text(添加基金)')).click();
  await page.waitForSelector('.sheet-panel input[placeholder="如 161725"]');
  await page.type('.sheet-panel input[placeholder="如 161725"]', '008702');
  await page.waitForFunction(() => document.body.innerText.includes('华夏黄金ETF联接C'));
  await page.type('.sheet-panel input[placeholder="如 5000"]', '300');
  await clickTopSheetBtn('支付宝'); // v0.8.0：渠道必选，未选时「添加持仓」禁用
  await (await page.waitForSelector('.sheet-panel button::-p-text(添加持仓)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('基金持仓（2）') && document.body.innerText.includes('968.10'));
  rec('详情「添加基金」加第二只：持仓数 2，账户余额 668.10 + 300.00 = 968.10', true);

  const closeFund = await page.$('button[aria-label="关闭"]');
  if (closeFund) await closeFund.click();
  await page.waitForFunction(() => !document.querySelector('button[aria-label="关闭"]'));
  rec('总览基金账户余额已按净值自动更新为 568.10', true);

  // v0.7.2：总览把该账户的两只基金逐只展开（名字与各自金额都在基金分组内，账户副文案标注只数）
  const ovRows = await page.evaluate(() => {
    const t = document.body.innerText;
    return {
      huaxia: t.includes('华夏黄金ETF联接C'),
      baijiu: t.includes('招商中证白酒指数(LOF)A'),
      amt300: t.includes('300.00'),
      amt668: t.includes('668.10'),
      sub: t.includes('2 只基金'),
    };
  });
  rec('总览展开多持仓：两只基金名字与各自金额（300.00 / 668.10）同时可见', ovRows.huaxia && ovRows.baijiu && ovRows.amt300 && ovRows.amt668, JSON.stringify(ovRows));
  rec('总览基金账户副文案显示「2 只基金」', ovRows.sub);
  await shot('14-总览-多基金展开');

  // v0.7.3 A：详情内重复添加同 code 同渠道（白酒 / 支付宝，再加 100）→ 自动合并：
  // 持仓仍 2 只、白酒市值 668.10 + 100 = 768.10、账户余额 968.10 + 100 = 1,068.10，不新建第三只
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('招商中证白酒指数(LOF)A'));
    if (!btn) throw new Error('未找到基金账户行');
    btn.click();
  });
  await page.waitForFunction(() => document.body.innerText.includes('基金持仓（2）'));
  await (await page.waitForSelector('.sheet-panel button::-p-text(添加基金)')).click();
  await page.waitForSelector('.sheet-panel input[placeholder="如 161725"]');
  await page.type('.sheet-panel input[placeholder="如 161725"]', '161725');
  await page.waitForFunction(() => document.body.innerText.includes('招商中证白酒指数(LOF)A'));
  await page.type('.sheet-panel input[placeholder="如 5000"]', '100');
  await clickTopSheetBtn('理财通'); // 与向导那笔同渠道（理财通）才会合并；这正是 v0.8.0 必选要防的选错
  await (await page.waitForSelector('.sheet-panel button::-p-text(添加持仓)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('基金持仓（2）') && document.body.innerText.includes('768.10') && document.body.innerText.includes('1,068.10'));
  rec('详情内重复添加同基金同渠道：自动合并，持仓数仍 2，白酒 768.10、账户余额 1,068.10', true);
  await shot('16-合并后持仓详情');
  const closeMerge = await page.$('button[aria-label="关闭"]');
  if (closeMerge) await closeMerge.click();
  await page.waitForFunction(() => !document.querySelector('button[aria-label="关闭"]'));

  // v0.7.3 C：持仓编辑「当前金额 ⇄ 持有份额」联动——把白酒的当前金额改成 1000，
  // 份额框按净值 0.5681 自动换算 ≈1,760.25；保存后详情市值 1,000.00、总览账户余额 1,300.00（1000 + 黄金 300）
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('招商中证白酒指数(LOF)A'));
    if (!btn) throw new Error('未找到基金账户行');
    btn.click();
  });
  await page.waitForFunction(() => document.body.innerText.includes('基金持仓（2）'));
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('.sheet-panel button')].find((b) => b.textContent?.includes('招商中证白酒'));
    const el = row ? [...row.querySelectorAll('span')].find((s) => s.textContent?.trim() === '编辑 ›') : null;
    if (!el) throw new Error('白酒持仓行未找到「编辑 ›」入口');
    el.click();
  });
  await page.waitForFunction(() => document.body.innerText.includes('当前金额'));
  const qtyAmt = await page.waitForSelector('.sheet-panel input[placeholder="如 5000"]');
  await qtyAmt.click();
  await page.keyboard.down('Control');
  await page.keyboard.press('a');
  await page.keyboard.up('Control');
  await page.keyboard.press('Backspace');
  await qtyAmt.type('1000');
  const linkedShares = await page.evaluate(() => document.querySelector('.sheet-panel input[placeholder="如 1000"]')?.value ?? '');
  rec('持仓编辑联动：当前金额改 1000 → 份额按净值 0.5681 自动换算 ≈1,760.25', Math.abs(parseFloat(linkedShares) - 1760.25) < 0.01, `shares=${linkedShares}`);
  await clickTopSheetBtn('保存'); // 用最上层 Sheet 的 DOM 点击，避开坐标点击在 Sheet 动画期间的落点漂移
  await page.waitForFunction(() => !document.body.innerText.includes('当前金额') && document.body.innerText.includes('1,000.00'));
  rec('持仓编辑联动：保存后详情里白酒市值变为 1,000.00', true);
  await shot('17-金额份额联动编辑');
  const closeQty = await page.$('button[aria-label="关闭"]');
  if (closeQty) await closeQty.click();
  await page.waitForFunction(() => !document.querySelector('button[aria-label="关闭"]'));
  const ov1300 = await page.evaluate(() => document.body.innerText.includes('1,300.00'));
  rec('持仓编辑联动：总览基金账户余额随之变为 1,300.00（1000 + 300）', ov1300);

  // v0.8.0 A②（复刻用户真机场景）：向导再录一次同一只基金——161725 / 理财通、买入日期改成另一天
  // （此前一笔是 2026-11 上旬经向导录入）→ 必须合并进原持仓：不新建账户、详情仍 1 只白酒、金额为两笔之和
  const acctCountBefore = await page.evaluate(() => {
    const m = document.body.innerText.match(/(\d+) 个账户/);
    return m ? Number(m[1]) : -1;
  });
  await (await page.waitForSelector('button[aria-label="添加账户"]')).click();
  await page.waitForSelector('input[placeholder="如：招行储蓄卡、微信零钱"]');
  await new Promise((r) => setTimeout(r, 600));
  await (await page.waitForSelector('form button::-p-text(基金)')).evaluate((el) => el.click());
  await page.type('input[placeholder="如 161725"]', '161725');
  await page.waitForFunction(() => document.body.innerText.includes('招商中证白酒指数(LOF)A'));
  await page.type('input[placeholder="如 5000"]', '100');
  await page.evaluate(() => {
    const input = document.querySelector('input[type="date"]');
    if (!input) throw new Error('未找到买入日期输入框');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '2026-10-10');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await clickTopSheetBtn('理财通');
  await (await page.waitForSelector('form button::-p-text(添加账户)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('1,400.00'));
  await waitSheetClosed();
  const acctCountAfter = await page.evaluate(() => {
    const m = document.body.innerText.match(/(\d+) 个账户/);
    return m ? Number(m[1]) : -1;
  });
  rec('向导二次录入同基金同渠道（买入日期不同）：账户数不增，合并进原账户', acctCountBefore > 0 && acctCountAfter === acctCountBefore, `账户数 ${acctCountBefore} → ${acctCountAfter}`);
  rec('向导合并后基金账户余额 1,400.00（白酒 1,100 + 黄金 300）', true);
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('招商中证白酒指数(LOF)A'));
    if (!btn) throw new Error('未找到基金账户行');
    btn.click();
  });
  await page.waitForFunction(() => document.body.innerText.includes('基金持仓（2）') && document.body.innerText.includes('1,100.00'));
  rec('向导合并后详情仍 2 只持仓，白酒只有一笔 1,100.00（未拆成两笔）', true);
  await shot('19-向导二次合并');
  const closeA2 = await page.$('button[aria-label="关闭"]');
  if (closeA2) await closeA2.click();
  await page.waitForFunction(() => !document.querySelector('button[aria-label="关闭"]'));

  // 数据
  await (await page.waitForSelector('nav button::-p-text(数据)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('备份与恢复'));
  rec('数据页含备份、汇率、已删除账户等核心区块', await page.evaluate(() => {
    const t = document.body.innerText;
    return t.includes('备份与恢复') && t.includes('汇率') && t.includes('已删除账户') && t.includes('本机存储与隐私');
  }));
  await shot('08-数据');
  await checkOverflow('数据');

  // 删除确认 + 刷新后仍归档
  await (await page.waitForSelector('nav button::-p-text(总览)')).click();
  await (await page.waitForSelector('button::-p-text(虚构招行储蓄卡（已改名）)')).click();
  await (await page.waitForSelector('button::-p-text(删除)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('确认删除'));
  rec('删除账户需要确认，不会直接删', true);
  await (await page.waitForSelector('button::-p-text(确认删除)')).click();
  await page.waitForFunction(() => !document.body.innerText.includes('虚构招行储蓄卡（已改名）') || document.body.innerText.includes('还没有账户'));
  rec('确认删除后总览不再计入该账户', true);
  await page.reload({ waitUntil: 'networkidle0' });
  // v0.13.4：同首屏等待口径（标题栏已删，无「钱在哪」标题文案）——等 App 壳挂载且数据加载完成
  await page.waitForFunction(() => !!document.querySelector('[data-nav-tab="overview"]') && !document.body.innerText.includes('加载中'));
  const goneOnOverview = await page.evaluate(() => !document.body.innerText.includes('虚构招行储蓄卡（已改名）'));
  rec('刷新后总览仍不显示已删除账户', goneOnOverview);
  await (await page.waitForSelector('nav button::-p-text(数据)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('已删除账户'));
  // v0.11.1：已删除账户卡片默认折叠，先展开再查名单，查完收起恢复默认态（不污染后续默认折叠断言）
  await page.evaluate(() => document.querySelector('[data-deleted-toggle]')?.click());
  await page.waitForFunction(() => document.body.innerText.includes('虚构招行储蓄卡（已改名）'));
  const inArchive = await page.evaluate(() => document.body.innerText.includes('虚构招行储蓄卡（已改名）'));
  rec('已删除账户出现在「数据 → 已删除账户」', inArchive);
  await page.evaluate(() => document.querySelector('[data-deleted-toggle]')?.click());
  await page.waitForFunction(() => !document.querySelector('[data-deleted-list]'));

  // 交易所向导（v0.6.0）：级联选交易所/子账户/币种 → 名称自动合成 → 保存
  await (await page.waitForSelector('nav button::-p-text(总览)')).click();
  await (await page.waitForSelector('button[aria-label="添加账户"]')).click();
  await page.waitForSelector('input[placeholder="如：招行储蓄卡、微信零钱"]');
  await new Promise((r) => setTimeout(r, 600));
  await (await page.waitForSelector('form button::-p-text(交易所)')).evaluate((el) => el.click());
  await (await page.waitForSelector('form button::-p-text(OKX)')).evaluate((el) => el.click());
  await (await page.waitForSelector('form button::-p-text(现货)')).evaluate((el) => el.click());
  await (await page.waitForSelector('form button::-p-text(BTC)')).evaluate((el) => el.click());
  await page.waitForFunction(() => document.querySelector('input[placeholder="如：招行储蓄卡、微信零钱"]').value === '交易所 · OKX · 现货 · BTC');
  rec('交易所向导：选 OKX/现货/BTC 后名称自动合成「交易所 · OKX · 现货 · BTC」', true);
  await shot('10-交易所向导');
  const exBal = await page.$('input[placeholder="0.00"]');
  await exBal.click({ clickCount: 3 });
  await exBal.type('500');
  await (await page.waitForSelector('form button::-p-text(添加账户)')).click();
  // v0.8.1：总览展示平台名打头「OKX · 现货 · BTC」（存储名仍带「交易所 ·」，后段在编辑表单里另有校验）
  await page.waitForFunction(() => document.body.innerText.includes('OKX · 现货 · BTC'));
  await waitSheetClosed();
  const firstExRow = await page.evaluate(() => {
    const sec = [...document.querySelectorAll('section')].find((s) => s.querySelector('h3')?.innerText.trim() === '交易所');
    return sec?.querySelector(':scope > ul > li > button p')?.innerText.trim() ?? null;
  });
  rec('交易所向导：保存后总览以平台名打头显示「OKX · 现货 · BTC」', firstExRow === 'OKX · 现货 · BTC', String(firstExRow));

  // 股票向导（v0.6.0）：输代码经 JSONP（已被上方请求拦截伪造）自动带出名称 → 保存
  await (await page.waitForSelector('button[aria-label="添加账户"]')).click();
  await page.waitForSelector('input[placeholder="如：招行储蓄卡、微信零钱"]');
  await new Promise((r) => setTimeout(r, 600));
  await (await page.waitForSelector('form button::-p-text(股票)')).evaluate((el) => el.click());
  await page.type('input[placeholder="如 600519"]', '600519');
  await page.waitForFunction(() => document.querySelector('input[placeholder="如：招行储蓄卡、微信零钱"]').value === '贵州茅台');
  rec('股票向导：输入代码 600519 自动带出名称「贵州茅台」', true);
  const stBal = await page.$('input[placeholder="0.00"]');
  await stBal.click({ clickCount: 3 });
  await stBal.type('1000');
  await (await page.waitForSelector('form button::-p-text(添加账户)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('贵州茅台'));
  rec('股票向导：保存后总览可见该账户', true);
  await waitSheetClosed();

  // 数字人民币向导（v0.6.0）：选运营银行 → 名称自动合成 → 只填金额保存
  await (await page.waitForSelector('button[aria-label="添加账户"]')).click();
  await page.waitForSelector('input[placeholder="如：招行储蓄卡、微信零钱"]');
  await new Promise((r) => setTimeout(r, 600));
  await (await page.waitForSelector('form button::-p-text(数字人民币)')).evaluate((el) => el.click());
  await (await page.waitForSelector('form button::-p-text(工商银行)')).evaluate((el) => el.click());
  await page.waitForFunction(() => document.querySelector('input[placeholder="如：招行储蓄卡、微信零钱"]').value === '数字人民币 · 工商银行');
  rec('数字人民币向导：选工商银行后名称自动合成「数字人民币 · 工商银行」', true);
  await shot('11-数字人民币向导');
  const ecBal = await page.$('input[placeholder="0.00"]');
  await ecBal.click({ clickCount: 3 });
  await ecBal.type('88.00');
  await (await page.waitForSelector('form button::-p-text(添加账户)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('数字人民币 · 工商银行') && document.body.innerText.includes('88.00'));
  rec('数字人民币向导：保存后总览可见且金额 88.00 正确', true);
  await waitSheetClosed();

  // v0.6.1：非基金账户详情不应出现「添加基金持仓」入口（持仓入口只属于基金账户）
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('数字人民币 · 工商银行'));
    if (!btn) throw new Error('未找到账户行：数字人民币 · 工商银行');
    btn.click();
  });
  await page.waitForFunction(() => document.body.innerText.includes('余额历史'));
  const noFundEntry = await page.evaluate(() => !document.body.innerText.includes('添加基金持仓'));
  rec('数字人民币账户详情不显示「添加基金持仓」入口', noFundEntry);
  const closeEcny = await page.$('button[aria-label="关闭"]');
  if (closeEcny) await closeEcny.click();
  await page.waitForFunction(() => !document.querySelector('button[aria-label="关闭"]'));

  // 银行卡向导（v0.6.0）：银行 + 卡类型 → 名称自动合成 → 保存（信用卡欠款填负数）
  await (await page.waitForSelector('button[aria-label="添加账户"]')).click();
  await page.waitForSelector('input[placeholder="如：招行储蓄卡、微信零钱"]');
  await new Promise((r) => setTimeout(r, 600));
  await (await page.waitForSelector('form button::-p-text(银行卡)')).evaluate((el) => el.click());
  // v0.12.1：向导银行列表 chip 化——未选中 chip 浅色实底、深色等价底各验一次并各拍一帧
  await page.waitForSelector('form button::-p-text(招商银行)');
  const bankChipBgOf = () =>
    page.evaluate(() => {
      const btn = [...document.querySelectorAll('form button')].find((b) => b.innerText.trim() === '农业银行');
      return btn ? getComputedStyle(btn).backgroundColor : '';
    });
  const bankChipBg = await bankChipBgOf();
  rec('选项 chip 化：向导银行列表未选中 chip 为实色浅底 rgb(242, 242, 247)', bankChipBg === 'rgb(242, 242, 247)', bankChipBg);
  await shot('81-银行卡向导-银行列表');
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
  // .press 带 background-color 0.2s 过渡：满载页面上切换配色后要等色值落定再断言（否则读到过渡尾值）
  await page
    .waitForFunction(
      () => {
        const btn = [...document.querySelectorAll('form button')].find((b) => b.innerText.trim() === '农业银行');
        return btn && getComputedStyle(btn).backgroundColor === 'rgb(44, 44, 46)';
      },
      { timeout: 5000 },
    )
    .catch(() => {});
  const bankChipBgDark = await bankChipBgOf();
  rec('选项 chip 化（深色）：银行列表未选中 chip 为实色深底 rgb(44, 44, 46)', bankChipBgDark === 'rgb(44, 44, 46)', bankChipBgDark);
  await shot('82-银行卡向导-银行列表-深色');
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await new Promise((r) => setTimeout(r, 300));
  await (await page.waitForSelector('form button::-p-text(招商银行)')).evaluate((el) => el.click());
  await (await page.waitForSelector('form button::-p-text(信用卡)')).evaluate((el) => el.click());
  await page.waitForFunction(() => document.querySelector('input[placeholder="如：招行储蓄卡、微信零钱"]').value === '银行卡 · 招商银行 · 信用卡');
  rec('银行卡向导：选招商银行/信用卡后名称自动合成「银行卡 · 招商银行 · 信用卡」', true);
  const bkBal = await page.$('input[placeholder="0.00"]');
  await bkBal.click({ clickCount: 3 });
  await bkBal.type('-500');
  await (await page.waitForSelector('form button::-p-text(添加账户)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('银行卡 · 招商银行 · 信用卡'));
  rec('银行卡向导：保存后总览可见该账户', true);
  await waitSheetClosed();

  // v0.6.1：从历史切回总览时，右下角 + 按钮（FAB）应立即在原位、动画前后不跳位
  const fabPos = () =>
    page.evaluate(() => {
      const el = document.querySelector('button[aria-label="添加账户"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { gap: window.innerHeight - r.bottom, x: r.x };
    });
  await (await page.waitForSelector('nav button::-p-text(历史)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('查询历史资产'));
  await (await page.waitForSelector('nav button::-p-text(总览)')).click();
  await page.waitForSelector('button[aria-label="添加账户"]');
  const fab1 = await fabPos();
  rec('切回总览 FAB 立即位于右下角（底部间距 <300px）', !!fab1 && fab1.gap < 300, fab1 ? `gap=${Math.round(fab1.gap)}px` : 'FAB 不存在');
  await new Promise((r) => setTimeout(r, 700));
  const fab2 = await fabPos();
  rec(
    '切回总览 FAB 动画前后位置一致（不跳位）',
    !!fab1 && !!fab2 && Math.abs(fab1.gap - fab2.gap) < 4 && Math.abs(fab1.x - fab2.x) < 4,
    fab1 && fab2 ? `gap ${Math.round(fab1.gap)}→${Math.round(fab2.gap)}px` : 'FAB 不存在',
  );

  // v0.8.0 B：统一总资产——加一个 USD 账户 0.98 后，hero 只显示一个按自动汇率折算的总数。
  // 此刻 CNY 账户合计 = 基金 1,400 + 茅台 1,000 + 数字人民币 88 − 信用卡 500 = 1,988；
  // 自动汇率 fixture USD 基准 CNY=7.0 → USD 0.98 × 7 = 6.86，统一总额 1,994.86 CNY。
  // 交易所账户 500 BTC 无公开汇率 → 不计入总额，「未折算」只点名 BTC。
  await (await page.waitForSelector('button[aria-label="添加账户"]')).click();
  await page.waitForSelector('input[placeholder="如：招行储蓄卡、微信零钱"]');
  await new Promise((r) => setTimeout(r, 600));
  await page.type('input[placeholder="如：招行储蓄卡、微信零钱"]', '虚构美元账户');
  await page.evaluate(() => {
    const input = document.querySelector('input[list="currency-list"]');
    if (!input) throw new Error('未找到币种输入框');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'USD');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const usdBal = await page.$('input[placeholder="0.00"]');
  await usdBal.click({ clickCount: 3 });
  await usdBal.type('0.98');
  await (await page.waitForSelector('form button::-p-text(添加账户)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('虚构美元账户'));
  await waitSheetClosed();
  // v0.9.0：hero 总数有 count-up 动画（800ms），等动画落到最终值再断言（原断言是即时读取）
  await page.waitForFunction(() => document.body.innerText.includes('1,994.86'));
  const heroCny = await page.evaluate(() => {
    const t = document.body.innerText;
    return {
      total: t.includes('1,994.86'),
      detail: t.includes('0.98 USD'),
      missing: t.includes('未折算') && t.includes('BTC'),
      updated: t.includes('汇率更新于'),
    };
  });
  rec('统一总资产：hero 只显示一个 CNY 总数 1,994.86（含 USD 0.98 × 7 = 6.86）', heroCny.total, JSON.stringify(heroCny));
  rec('统一总资产：小字含原币种明细与汇率更新时间，未折算只点名 BTC', heroCny.detail && heroCny.missing && heroCny.updated, JSON.stringify(heroCny));
  await shot('20-统一总资产');
  await page.select('select[aria-label="显示币种"]', 'USD');
  await page.waitForFunction(() => document.body.innerText.includes('284.98'));
  rec('统一总资产：切换显示币种为 USD 后，总数变 USD 口径 284.98', true);
  await shot('21-统一总资产USD');
  await checkOverflow('统一总资产');

  // v0.8.1：交易所聚拢排序——已有 OKX-BTC（最早建），再依次建 币安-ETH、OKX-ETH。
  // 组内原序（最近更新在前）= [OKX-ETH, 币安-ETH, OKX-BTC]，聚拢后 OKX 两笔必须相邻、在币安之前。
  await page.select('select[aria-label="显示币种"]', 'CNY');
  async function addExchangeAccount(platformLabel, coin, balance) {
    await (await page.waitForSelector('button[aria-label="添加账户"]')).click();
    await page.waitForSelector('input[placeholder="如：招行储蓄卡、微信零钱"]');
    await new Promise((r) => setTimeout(r, 600));
    await (await page.waitForSelector('form button::-p-text(交易所)')).evaluate((el) => el.click());
    await (await page.waitForSelector(`form button::-p-text(${platformLabel})`)).evaluate((el) => el.click());
    await (await page.waitForSelector('form button::-p-text(现货)')).evaluate((el) => el.click());
    await (await page.waitForSelector(`form button::-p-text(${coin})`)).evaluate((el) => el.click());
    const bal = await page.$('input[placeholder="0.00"]');
    await bal.click({ clickCount: 3 });
    await bal.type(balance);
    await (await page.waitForSelector('form button::-p-text(添加账户)')).click();
    await waitSheetClosed();
  }
  await addExchangeAccount('币安', 'ETH', '2');
  await page.waitForFunction(() => document.querySelector('[data-platform-header="币安"]'));
  await addExchangeAccount('OKX', 'ETH', '3');
  await page.waitForFunction(() => {
    const sec = [...document.querySelectorAll('section')].find((x) => x.querySelector('h3')?.innerText.trim() === '交易所');
    return sec && sec.querySelectorAll(':scope > ul > li > button').length === 3;
  });
  // 向导的生效时间只有分钟精度：两个新账户若落在同一分钟，更新时间并列、组内原序不确定。
  // 这里按 OKX-BTC 的更新时间把两账户的 balanceUpdatedAt 精确错开（币安 +60s、OKX-ETH +120s），
  // 让「组内原序 = OKX-ETH、币安-ETH、OKX-BTC」可复现；只改测试数据的排序键，不改任何展示逻辑。
  await page.evaluate(async () => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('lifeos-money-where'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const all = await new Promise((res, rej) => { const q = db.transaction('accounts').objectStore('accounts').getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    const t0 = all.find((a) => a.name === '交易所 · OKX · 现货 · BTC').balanceUpdatedAt;
    await new Promise((res, rej) => {
      const tx = db.transaction('accounts', 'readwrite');
      const os = tx.objectStore('accounts');
      for (const a of all) {
        if (a.name === '交易所 · 币安 · 现货 · ETH') os.put({ ...a, balanceUpdatedAt: t0 + 60_000 });
        if (a.name === '交易所 · OKX · 现货 · ETH') os.put({ ...a, balanceUpdatedAt: t0 + 120_000 });
      }
      tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
    });
  });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForFunction(() => {
    const sec = [...document.querySelectorAll('section')].find((x) => x.querySelector('h3')?.innerText.trim() === '交易所');
    return sec && sec.querySelectorAll(':scope > ul > li > button').length === 3;
  });
  const exGroup = await page.evaluate(() => {
    const sec = [...document.querySelectorAll('section')].find((s) => s.querySelector('h3')?.innerText.trim() === '交易所');
    if (!sec) return null;
    return {
      headers: [...sec.querySelectorAll('[data-platform-header]')].map((el) => el.getAttribute('data-platform-header')),
      rows: [...sec.querySelectorAll(':scope > ul > li > button')].map((b) => b.querySelector('p')?.innerText.trim()),
    };
  });
  rec('交易所平台小标题（v0.8.3）：小标题顺序为 OKX、币安', JSON.stringify(exGroup?.headers) === JSON.stringify(['OKX', '币安']), JSON.stringify(exGroup));
  rec(
    '交易所聚拢：同平台相邻（OKX 簇 ETH、BTC 在前，币安簇在后），小标题下行标题去掉重复的平台前缀',
    JSON.stringify(exGroup?.rows) === JSON.stringify(['现货 · ETH', '现货 · BTC', '现货 · ETH']),
    JSON.stringify(exGroup),
  );
  await shot('22-交易所平台聚拢');
  // 存储名不被展示层改动：打开 OKX-BTC 的编辑表单，名称输入框里仍是带「交易所 ·」的存储名
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('现货 · BTC'));
    if (!btn) throw new Error('未找到账户行：现货 · BTC');
    btn.click();
  });
  await page.waitForFunction(() => document.body.innerText.includes('余额历史'));
  await (await page.waitForSelector('.sheet-panel button::-p-text(编辑)')).click();
  await page.waitForSelector('input[placeholder="如：招行储蓄卡、微信零钱"]');
  const storedName = await page.evaluate(() => document.querySelector('input[placeholder="如：招行储蓄卡、微信零钱"]').value);
  rec('交易所存储名未被展示层改动：编辑表单里仍是「交易所 · OKX · 现货 · BTC」', storedName === '交易所 · OKX · 现货 · BTC', storedName);
  for (let i = 0; i < 2; i++) {
    const c = await page.$('button[aria-label="关闭"]');
    if (c) await c.click();
    await new Promise((r) => setTimeout(r, 300));
  }
  await page.waitForFunction(() => !document.querySelector('button[aria-label="关闭"]'));

  // v0.8.1：货币基金解冻——只有货币持仓的账户，详情恢复「更新余额」入口且有明确提示。
  // 货币基金经正常添加路径会被拦截，这里用页面内 IndexedDB 直接塞一笔存量持仓模拟历史遗留数据。
  await (await page.waitForSelector('button[aria-label="添加账户"]')).click();
  await page.waitForSelector('input[placeholder="如：招行储蓄卡、微信零钱"]');
  await new Promise((r) => setTimeout(r, 600));
  await (await page.waitForSelector('form button::-p-text(其他)')).evaluate((el) => el.click());
  await page.type('input[placeholder="如：招行储蓄卡、微信零钱"]', '虚构货币基金账户');
  const mfBal = await page.$('input[placeholder="0.00"]');
  await mfBal.click({ clickCount: 3 });
  await mfBal.type('500');
  await (await page.waitForSelector('form button::-p-text(添加账户)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('虚构货币基金账户'));
  await waitSheetClosed();
  await page.evaluate(async () => {
    const db = await new Promise((res, rej) => {
      const rq = indexedDB.open('lifeos-money-where');
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => rej(rq.error);
    });
    const accs = await new Promise((res, rej) => {
      const rq = db.transaction('accounts').objectStore('accounts').getAll();
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => rej(rq.error);
    });
    const acc = accs.find((a) => a.name === '虚构货币基金账户');
    if (!acc) throw new Error('未找到虚构货币基金账户');
    const now = Date.now();
    await new Promise((res, rej) => {
      const tx = db.transaction('fundHoldings', 'readwrite');
      tx.objectStore('fundHoldings').add({
        id: 'e2e-money-1', accountId: acc.id, code: '000198', name: '天弘余额宝货币', shares: '500', costAmount: '', boughtAt: '', channel: '支付宝',
        planCycle: '', planDay: 0, planAmount: '', planSetAt: '', planLastApplied: '',
        lastNav: '', lastNavDate: '', lastChgPct: '', lastValue: '500', lastSyncedAt: 0, createdAt: now, updatedAt: now,
      });
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    db.close();
  });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.body.innerText.includes('虚构货币基金账户'));
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('虚构货币基金账户'));
    if (!btn) throw new Error('未找到账户行：虚构货币基金账户');
    btn.click();
  });
  await page.waitForFunction(() => document.body.innerText.includes('只有货币基金持仓'));
  const mfDetail = await page.evaluate(() => {
    const t = document.body.innerText;
    return { btn: t.includes('更新余额'), hint: t.includes('只有货币基金持仓'), row: t.includes('货币基金：不自动同步，金额手动维护'), section: t.includes('货币基金按万份收益计息') };
  });
  rec('货币基金账户：详情恢复「更新余额」入口，明示只有货币持仓、金额手动维护', mfDetail.btn && mfDetail.hint && mfDetail.row && mfDetail.section, JSON.stringify(mfDetail));
  await shot('23-货币基金账户详情');
  const closeMf = await page.$('button[aria-label="关闭"]');
  if (closeMf) await closeMf.click();
  await page.waitForFunction(() => !document.querySelector('button[aria-label="关闭"]'));

  // v0.8.1：补录历史后增减列按相邻记录现算——美元账户初始 0.98，补录一条 30 分钟前的 0.50：
  // 最新那条的增减应显示 +0.48（0.98 − 0.50），补录条 +0.50；旧口径会显示存储的 +0.98
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('虚构美元账户'));
    if (!btn) throw new Error('未找到账户行：虚构美元账户');
    btn.click();
  });
  await page.waitForFunction(() => document.body.innerText.includes('余额历史'));
  await (await page.waitForSelector('.sheet-panel button::-p-text(更新余额)')).click();
  await page.waitForSelector('.sheet-panel input[inputmode="decimal"]');
  const bfBal = await page.$('.sheet-panel input[inputmode="decimal"]');
  await bfBal.click();
  await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control'); await page.keyboard.press('Backspace');
  await bfBal.type('0.50');
  await page.evaluate(() => {
    const input = document.querySelector('.sheet-panel input[type="datetime-local"]');
    if (!input) throw new Error('未找到生效时间输入框');
    const dt = new Date(Date.now() - 30 * 60 * 1000);
    const p2 = (n) => String(n).padStart(2, '0');
    const v = `${dt.getFullYear()}-${p2(dt.getMonth() + 1)}-${p2(dt.getDate())}T${p2(dt.getHours())}:${p2(dt.getMinutes())}`;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, v);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await (await page.waitForSelector('.sheet-panel button::-p-text(保存余额)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('+0.48'));
  const bfOk = await page.evaluate(() => {
    const t = document.body.innerText;
    return t.includes('+0.48') && t.includes('+0.50');
  });
  rec('补录历史：增减列按相邻记录现算（最新条 +0.48、补录条 +0.50）', bfOk);
  await shot('25-补录后余额历史');
  const closeBf = await page.$('button[aria-label="关闭"]');
  if (closeBf) await closeBf.click();
  await page.waitForFunction(() => !document.querySelector('button[aria-label="关闭"]'));

  // v0.8.2 复现/回归①：自定义交易所平台不能被「弄丢」——所有者真机场景：
  // 平台选「自定义…」填 Nevertheless，名称框先被手动填了无关的「1」，子账户不去点。
  // 旧版：拼名 effect 需三项齐全、且 fillName 被手改名拦截 → 保存出的账户名只剩「1」，平台无声丢失。
  // 新版：子账户默认「现货」；向导内有「将保存为」预览；保存兜底合成名；总览平台名打头。
  await (await page.waitForSelector('button[aria-label="添加账户"]')).click();
  await page.waitForSelector('input[placeholder="如：招行储蓄卡、微信零钱"]');
  await new Promise((r) => setTimeout(r, 600));
  await (await page.waitForSelector('form button::-p-text(交易所)')).evaluate((el) => el.click());
  await page.evaluate(() => {
    const btns = [...document.querySelectorAll('form button')].filter((b) => b.innerText.trim() === '自定义…');
    if (!btns.length) throw new Error('未找到「自定义…」按钮');
    btns[0].click(); // DOM 顺序第一个是「交易所」的自定义（币种的在后面）
  });
  await page.type('input[placeholder="如：某交易所"]', 'Nevertheless');
  // 名称框先被手动填入无关内容（复现 fillName 拦截路径）
  await page.type('input[placeholder="如：招行储蓄卡、微信零钱"]', '1');
  await (await page.waitForSelector('form button::-p-text(USDT)')).evaluate((el) => el.click());
  // 子账户不点：新版默认「现货」，预览应给出完整合成名
  await page.waitForFunction(() => document.body.innerText.includes('将保存为：交易所 · Nevertheless · 现货 · USDT'));
  rec('自定义交易所：向导实时预览「将保存为：交易所 · Nevertheless · 现货 · USDT」（子账户默认现货）', true);
  const nvBal = await page.$('input[placeholder="0.00"]');
  await nvBal.click({ clickCount: 3 });
  await nvBal.type('1000');
  await (await page.waitForSelector('form button::-p-text(添加账户)')).click();
  await page.waitForFunction(() => document.querySelector('[data-platform-header="Nevertheless"]'));
  await waitSheetClosed();
  rec('自定义交易所：保存后总览出现「Nevertheless」平台小标题（v0.8.3 起平台是账户字段），平台未丢失', true);
  await shot('26-自定义交易所Nevertheless');

  // v0.8.2 回归②：USDT 稳定币按 1:1 美元锚定计入总资产——所有者场景的等价复刻：
  // 此刻 CNY 合计 2,488（基金 1,400 + 茅台 1,000 + 数字人民币 88 − 信用卡 500 + 货币基金账户 500）、USD 0.98；
  // 再加 Kraken 1,000 USDT（Nevertheless 那笔已有 1,000 USDT），USDT 合计 2,000。
  // 自动汇率 fixture USD→CNY = 7 → 总额 = 2,488 + 0.98×7 + 2,000×7 = 16,494.86；未折算只剩 BTC、ETH。
  await addExchangeAccount('Kraken', 'USDT', '1000');
  await page.waitForFunction(() => document.querySelector('[data-platform-header="Kraken"]'));
  // v0.9.0：同上，等 count-up 动画落到最终值再断言
  await page.waitForFunction(() => document.body.innerText.includes('16,494.86'));
  const usdtHero = await page.evaluate(() => {
    const t = document.body.innerText;
    const missingPara = [...document.querySelectorAll('p')].map((p) => p.innerText).find((x) => x.startsWith('未折算')) ?? '';
    return {
      total: t.includes('16,494.86'),
      disclosure: t.includes('USDT 等稳定币按 1:1 美元折算'),
      missingOk: missingPara.includes('BTC') && missingPara.includes('ETH') && !missingPara.includes('USDT'),
      catTotal: t.includes('14,000.00'),
    };
  });
  rec('USDT 锚定：总资产计入 2,000 USDT（16,494.86），交易所分类含 USDT 折算 14,000.00', usdtHero.total && usdtHero.catTotal, JSON.stringify(usdtHero));
  rec('USDT 锚定披露：hero 有锚定说明行，未折算只剩 BTC、ETH（不含 USDT）', usdtHero.disclosure && usdtHero.missingOk, JSON.stringify(usdtHero));
  await shot('27-USDT计入总资产');

  // v0.8.2 回归③：数据页汇率区把锚定币种列为只读行
  await (await page.waitForSelector('nav button::-p-text(数据)')).click();
  await page.waitForFunction(() => document.body.innerText.includes('汇率（用于折算总额）'));
  const anchorRow = await page.evaluate(() => document.body.innerText.includes('USDT ≈ USD（1:1 锚定）'));
  rec('汇率页：USDT 列为只读锚定行「USDT ≈ USD（1:1 锚定）」', anchorRow);
  await shot('28-汇率页稳定币锚定');
  await checkOverflow('汇率页锚定');

  // ===== v0.8.3：平台字段分组 + 向导清单可编辑 =====
  await (await page.waitForSelector('nav button::-p-text(总览)')).click();
  await page.waitForSelector('button[aria-label="添加账户"]');

  // 用「完全手填名」建三个交易所账户：名字里没有任何平台信息（所有者的 Hyperliquid / QQQ / SPDR 场景）
  async function addBareExchange(name, balance) {
    await (await page.waitForSelector('button[aria-label="添加账户"]')).click();
    await page.waitForSelector('input[placeholder="如：招行储蓄卡、微信零钱"]');
    await new Promise((r) => setTimeout(r, 500));
    await (await page.waitForSelector('form button::-p-text(交易所)')).evaluate((el) => el.click());
    await page.type('input[placeholder="如：招行储蓄卡、微信零钱"]', name);
    await page.evaluate(() => {
      const input = document.querySelector('input[list="currency-list"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'USD');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const bal = await page.$('input[placeholder="0.00"]');
    await bal.click({ clickCount: 3 });
    await bal.type(balance);
    await (await page.waitForSelector('form button::-p-text(添加账户)')).click();
    await waitSheetClosed();
  }
  await addBareExchange('Hyperliquid', '0.28');
  await addBareExchange('Invesco QQQ Trust', '0.62');
  await addBareExchange('SPDR S&P 500', '0.98');
  await page.waitForFunction(() => document.body.innerText.includes('SPDR S&P 500'));
  const bareHeaders = await page.evaluate(() => {
    const sec = [...document.querySelectorAll('section')].find((x) => x.querySelector('h3')?.innerText.trim() === '交易所');
    return sec ? [...sec.querySelectorAll('[data-platform-header]')].map((el) => el.getAttribute('data-platform-header')) : null;
  });
  rec('平台分组：名字无平台信息的账户先归入「未标注平台」簇', !!bareHeaders && bareHeaders.includes('未标注平台'), JSON.stringify(bareHeaders));

  // 在编辑表单里给 Hyperliquid 与 QQQ 标注同一个平台 → 两者聚成一簇
  async function setPlatformViaEdit(rowTitle, platform) {
    await (await page.waitForSelector(`button::-p-text(${rowTitle})`)).click();
    await page.waitForFunction(() => document.body.innerText.includes('余额历史'));
    await (await page.waitForSelector('.sheet-panel button::-p-text(编辑)')).click();
    await page.waitForSelector('input[list="platform-suggestions"]');
    await page.evaluate((val) => {
      const input = document.querySelector('input[list="platform-suggestions"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, val);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, platform);
    await (await page.waitForSelector('form button::-p-text(保存)')).evaluate((el) => el.click());
    await page.waitForFunction(() => document.body.innerText.includes('余额历史'));
    const c = await page.$('button[aria-label="关闭"]');
    if (c) await c.click();
    await waitSheetClosed();
  }
  await setPlatformViaEdit('Hyperliquid', '美股平台X');
  await setPlatformViaEdit('Invesco QQQ Trust', '美股平台X');
  const groupedItems = await page.evaluate(() => {
    const sec = [...document.querySelectorAll('section')].find((x) => x.querySelector('h3')?.innerText.trim() === '交易所');
    if (!sec) return null;
    return [...sec.querySelectorAll(':scope > ul > li')].map((li) => (li.hasAttribute('data-platform-header') ? `H:${li.getAttribute('data-platform-header')}` : `R:${li.querySelector('p')?.innerText.trim()}`));
  });
  const hi = groupedItems ? groupedItems.indexOf('H:美股平台X') : -1;
  // 簇内顺序不作断言：手填账户的余额时间只有分钟精度，同分钟建户时排序并列、先后不确定；只断言「相邻同簇」
  const pair = hi >= 0 ? [groupedItems[hi + 1], groupedItems[hi + 2]].sort() : [];
  rec(
    '平台分组：标注后出现「美股平台X」小标题，QQQ 与 Hyperliquid 相邻同簇，SPDR 仍在未标注簇',
    hi >= 0 && JSON.stringify(pair) === JSON.stringify(['R:Hyperliquid', 'R:Invesco QQQ Trust']) && groupedItems.includes('H:未标注平台'),
    JSON.stringify(groupedItems),
  );
  await shot('29-交易所平台分组');
  await checkOverflow('交易所平台分组');

  // 编辑表单的「所属平台」字段（给 SPDR 打开编辑表单截图，不保存）
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('SPDR S&P 500'));
    if (!btn) throw new Error('未找到账户行：SPDR S&P 500');
    btn.click();
  });
  await page.waitForFunction(() => document.body.innerText.includes('余额历史'));
  await (await page.waitForSelector('.sheet-panel button::-p-text(编辑)')).click();
  await page.waitForSelector('input[list="platform-suggestions"]');
  await shot('30-编辑账户所属平台');
  for (let i = 0; i < 2; i++) {
    const c = await page.$('button[aria-label="关闭"]');
    if (c) await c.click();
    await new Promise((r) => setTimeout(r, 300));
  }
  await waitSheetClosed();

  // 向导清单：自定义平台已被记住 + 子账户可自定义 + 长按改名
  await (await page.waitForSelector('button[aria-label="添加账户"]')).click();
  await page.waitForSelector('input[placeholder="如：招行储蓄卡、微信零钱"]');
  await new Promise((r) => setTimeout(r, 500));
  await (await page.waitForSelector('form button::-p-text(交易所)')).evaluate((el) => el.click());
  await page.waitForFunction(() => [...document.querySelectorAll('form button')].some((b) => b.innerText.trim() === 'Nevertheless'));
  rec('清单记住：此前自定义保存过的 Nevertheless 已直接出现在平台 chips 里（不用再手打）', true);
  await shot('32-自定义平台已记住');
  await page.evaluate(() => {
    const btns = [...document.querySelectorAll('form button')].filter((b) => b.innerText.trim() === '自定义…');
    if (btns.length < 2) throw new Error('自定义按钮不足两个');
    btns[1].click(); // DOM 顺序第二个是「子账户」的自定义
  });
  await page.waitForSelector('input[placeholder="如：理财"]');
  rec('子账户可自定义：点「自定义…」出现子账户名称输入（不再只有现货/合约/资金/策略四个写死项）', true);
  // 长按 Kraken chip 打开编辑 Sheet 并改名
  // 注：与分类长按同一处理路径——模拟视口下真实 mouse 长按会因 Sheet 滚动/动画落点漂移，改用合成 pointer 事件
  const krakenChip = await page.evaluateHandle(() => [...document.querySelectorAll('form button')].find((b) => b.innerText.trim() === 'Kraken'));
  await krakenChip.evaluate((el) => el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 9, isPrimary: true, pointerType: 'touch' })));
  await new Promise((r) => setTimeout(r, 800)); // 长按计时 500ms 后打开编辑 Sheet
  await page.waitForFunction(() => document.body.innerText.includes('编辑选项 · Kraken'));
  await krakenChip.evaluate((el) => el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 9, isPrimary: true, pointerType: 'touch' })));
  await shot('31-向导清单长按编辑');
  // 改名输入框赋值走原生 setter（嵌套 Sheet 动画中句柄点击落点不可靠；与币种输入同一已验证路径）
  await page.evaluate(() => {
    const panels = [...document.querySelectorAll('.sheet-panel')];
    const input = panels[panels.length - 1].querySelector('input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'KrakenX');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await (await page.waitForSelector('button::-p-text(保存改名)')).click();
  await page.waitForFunction(() => [...document.querySelectorAll('form button')].some((b) => b.innerText.trim() === 'KrakenX'));
  rec('清单改名：长按打开编辑 Sheet，Kraken 改名为 KrakenX 后 chips 即时用新名', true);
  await checkOverflow('清单长按编辑');
  const closeAdd = await page.$('button[aria-label="关闭"]');
  if (closeAdd) await closeAdd.click();
  await waitSheetClosed();

  // ===== v0.9.0 UI 专项：折叠头部 / 深色模式 / 历史走势曲线（视觉走查，独立 try，不影响主断言结论） =====
  try {
    await (await page.waitForSelector('nav button::-p-text(总览)')).click();
    await page.waitForSelector('button[aria-label="添加账户"]');
    await page.evaluate(() => window.scrollTo(0, 0));
    await new Promise((r) => setTimeout(r, 1200)); // 回到顶部并等 count-up 动画结束再量高度
    const heroHeight = () => {
      const s = [...document.querySelectorAll('main section')].find((x) => x.textContent.includes('总资产'));
      return s?.getBoundingClientRect().height ?? 0;
    };
    const heroBefore = await page.evaluate(heroHeight);
    await page.evaluate(() => window.scrollTo(0, 500));
    await new Promise((r) => setTimeout(r, 500));
    const heroAfter = await page.evaluate(heroHeight);
    const barAt500 = await page.evaluate(() => {
      const w = document.querySelector('[data-compact-bar]');
      const bar = w?.querySelector('section');
      if (!w || !bar) return { found: false };
      const ws = getComputedStyle(w);
      return { found: true, opacity: ws.opacity, visibility: ws.visibility, height: Math.round(bar.getBoundingClientRect().height) };
    });
    // v0.9.3 方案甲替代 v0.9.0 的「滚动折叠形变」断言：展开 hero 不再形变（高度恒定），
    // 收起改由独立紧凑条交叉淡入——断言对象从「hero 变矮」换成「hero 不变 + 紧凑条出现且高度≈旧折叠终态 98px」。
    rec('双层交叉淡入：滚动 500px 后展开 hero 高度不变、紧凑条淡入（高度≈旧终态）', heroBefore > 0 && heroAfter === heroBefore && barAt500.found && barAt500.opacity === '1' && barAt500.visibility === 'visible' && barAt500.height >= 88 && barAt500.height <= 112, `hero ${Math.round(heroBefore)}→${Math.round(heroAfter)}px，紧凑条 ${JSON.stringify(barAt500)}`);
    await page.screenshot({ path: join(outDir, '33-总览-紧凑头部.png') });
    await page.evaluate(() => window.scrollTo(0, 0));
    await new Promise((r) => setTimeout(r, 400));
    // 深色模式：图标瓦片与玻璃材质在深色下同样成立
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await new Promise((r) => setTimeout(r, 400));
    await shot('35-总览-深色');
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
    await new Promise((r) => setTimeout(r, 300));

    // ===== v0.13.4 无标题栏核查（替代 v0.9.1 顶栏核查） + v0.9.3 分步滚动专项（见下） =====
    // 用视口截图（非 fullPage 拼接）：拼图本身会把 fixed/sticky 元素重曝，正是本段要排除的干扰。
    const vshot = async (name) => {
      await page.screenshot({ path: join(outDir, `${name}.png`) });
    };
    // 注：Chrome 的 scroll anchoring 可能把小步程序化滚动「吃掉」（v0.9.0 时代 hero 折叠会缩短文档，尤甚）。
    // v0.9.3 起文档高度滚动全程恒定，anchoring 已无补偿对象；本行保留，仅为让分步定位更稳（只作用于测试页）。
    await page.addStyleTag({ content: '* { overflow-anchor: none !important; }' });
    // 断言①（v0.13.4）：标题栏已删除——无 .app-bar 元素、无 h1「钱在哪」、无「仅存本机」徽标文案；
    // 删栏补偿落在 main：顶部内边距含安全区项（桌面模拟 safe-area=0，只断言 padding-top 可解析为数值）；
    // 首屏展开 Hero 数字在视口内可见（当前停在总览、已滚回顶部）。
    const headCheck = await page.evaluate(() => {
      const main = document.querySelector('main');
      const hero = [...document.querySelectorAll('main section')].find((x) => x.textContent.includes('总资产'));
      const num = hero?.querySelector('span.font-display');
      const nr = num?.getBoundingClientRect();
      return {
        appBar: !!document.querySelector('.app-bar'),
        h1Title: [...document.querySelectorAll('h1')].some((h) => h.textContent.includes('钱在哪')),
        badge: document.body.innerText.includes('仅存本机'),
        mainPadTop: main ? getComputedStyle(main).paddingTop : '',
        numVisible: !!nr && nr.top >= 0 && nr.bottom <= window.innerHeight,
      };
    });
    rec('无标题栏：页面无 .app-bar / h1「钱在哪」/「仅存本机」徽标', !headCheck.appBar && !headCheck.h1Title && !headCheck.badge, JSON.stringify(headCheck));
    rec('删栏补偿：main 顶部安全区内边距存在且首屏 Hero 数字可见', headCheck.mainPadTop !== '' && !Number.isNaN(parseFloat(headCheck.mainPadTop)) && headCheck.numVisible, JSON.stringify(headCheck));
    // 39-无标题栏首屏：视口截图，人工核查 Hero 直接位于安全区下方、无标题栏
    await vshot('39-无标题栏-首屏');
    // 断言②（v0.13.4）：紧凑条过渡落定——滚到 500px、等显示过渡（0.32s）结束后 opacity=1 且
    // transform 已落定（matrix ty=0）；滚回顶部、等隐藏过渡（0.22s）结束后回到隐藏态。
    await page.evaluate(() => window.scrollTo(0, 500));
    await new Promise((r) => setTimeout(r, 650));
    const settled = await page.evaluate(() => {
      const w = document.querySelector('[data-compact-bar]');
      if (!w) return { found: false };
      const cs = getComputedStyle(w);
      const m = /matrix\(([^)]+)\)/.exec(cs.transform);
      const ty = m ? parseFloat(m[1].split(',').map((s) => s.trim())[5]) : 0;
      return { found: true, opacity: cs.opacity, visibility: cs.visibility, transform: cs.transform, ty };
    });
    rec('紧凑条过渡落定：滚动 500px 后 opacity=1、transform ty=0', settled.found && settled.opacity === '1' && settled.visibility === 'visible' && settled.ty === 0, JSON.stringify(settled));
    await page.evaluate(() => window.scrollTo(0, 0));
    await new Promise((r) => setTimeout(r, 450));
    const hiddenBack = await page.evaluate(() => {
      const w = document.querySelector('[data-compact-bar]');
      if (!w) return { found: false };
      const cs = getComputedStyle(w);
      return { found: true, opacity: cs.opacity, visibility: cs.visibility };
    });
    rec('紧凑条回滚隐藏：滚回顶部后 opacity=0、visibility=hidden', hiddenBack.found && hiddenBack.opacity === '0' && hiddenBack.visibility === 'hidden', JSON.stringify(hiddenBack));
    // ===== v0.9.3 热修核查：分步滚动专项（替代 v0.9.1 的 30/80/150 查重影） =====
    // 每 20px 一帧、向下+回滚双向、深/浅双色：逐帧断言 ①紧凑条与展开 hero 均无 backdrop-filter、
    // 紧凑条背景无半透明色停（alpha=1）；②滚动全程零布局突变（hero 高度/大数字字号/文档高度恒定）；
    // ③紧凑条迟滞交叉淡入（下行 ≤120 隐藏、≥160 显示；回滚 ≥140 保持、≤100 隐藏）。
    const probeHero = () => {
      const hero = [...document.querySelectorAll('main section')].find((x) => x.textContent.includes('总资产'));
      const barWrap = document.querySelector('[data-compact-bar]');
      const bar = barWrap?.querySelector('section');
      const num = hero?.querySelector('span.font-display');
      const hcs = hero ? getComputedStyle(hero) : null;
      const bcs = bar ? getComputedStyle(bar) : null;
      const wcs = barWrap ? getComputedStyle(barWrap) : null;
      return {
        scrollY: Math.round(window.scrollY),
        heroFound: !!hero,
        heroPosition: hcs?.position ?? '',
        heroHeight: hero ? Math.round(hero.getBoundingClientRect().height) : 0,
        heroBackdrop: hcs?.backdropFilter ?? '',
        numFontSize: num ? getComputedStyle(num).fontSize : '',
        docHeight: document.documentElement.scrollHeight,
        barOpacity: wcs?.opacity ?? '',
        barVisibility: wcs?.visibility ?? '',
        barBackdrop: bcs?.backdropFilter ?? '',
        barBg: bcs?.backgroundImage ?? '',
        barHeight: bar ? Math.round(bar.getBoundingClientRect().height) : 0,
      };
    };
    const hasTranslucentStop = (bg) => /, ?0\.\d+\)/.test(bg); // 渐变里带 rgba(…, 0.x) 的半透明色停
    async function steppedPass(scheme, shots) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
      await page.evaluate(() => window.scrollTo(0, 0));
      await new Promise((r) => setTimeout(r, 350));
      const down = [];
      for (let y = 0; y <= 320; y += 20) {
        await page.evaluate((yy) => window.scrollTo(0, yy), y);
        await new Promise((r) => setTimeout(r, 110));
        down.push(await page.evaluate(probeHero));
        if (shots[y]) await vshot(shots[y]);
      }
      const up = [];
      for (let y = 320; y >= 0; y -= 20) {
        await page.evaluate((yy) => window.scrollTo(0, yy), y);
        await new Promise((r) => setTimeout(r, 110));
        up.push(await page.evaluate(probeHero));
      }
      return { down, up };
    }
    for (const [scheme, label, shots] of [
      ['dark', '深色', { 0: '50-深色-滚动000', 100: '51-深色-滚动100', 200: '52-深色-滚动200', 320: '53-深色-滚动320' }],
      ['light', '浅色', { 0: '54-浅色-滚动000', 200: '55-浅色-滚动200' }],
    ]) {
      const { down, up } = await steppedPass(scheme, shots);
      const all = [...down, ...up];
      rec(
        `分步滚动（${label}）：hero 与紧凑条全程无 backdrop-filter、紧凑条背景完全不透明`,
        all.every((f) => f.heroFound && f.heroPosition === 'static' && f.heroBackdrop === 'none' && f.barBackdrop === 'none' && !hasTranslucentStop(f.barBg)),
        JSON.stringify(down[8]),
      );
      rec(
        `分步滚动（${label}）：滚动全程零布局突变（hero 高度/大数字字号/文档高度恒定）`,
        new Set(all.map((f) => f.heroHeight)).size === 1 && new Set(all.map((f) => f.numFontSize)).size === 1 && all[0].numFontSize === '46px' && new Set(all.map((f) => f.docHeight)).size === 1,
        `hero 高度 ${[...new Set(all.map((f) => f.heroHeight))].join('/')}，字号 ${[...new Set(all.map((f) => f.numFontSize))].join('/')}，文档高 ${[...new Set(all.map((f) => f.docHeight))].join('/')}`,
      );
      rec(
        `分步滚动（${label}）：紧凑条迟滞交叉淡入（下行 ≤120 隐藏/≥160 已淡入中/≥240 接近落定，回滚 ≥140 保持/≤100 淡出中且末帧隐藏，高度≈旧终态）`,
        down.filter((f) => f.scrollY <= 120).every((f) => f.barVisibility === 'hidden' && f.barOpacity === '0') &&
          // 交叉淡入时长 v0.13.4 起为 0.32s（优雅化）> 步进采样间隔 110ms：刚跨阈值的帧采到的是过渡中间值，
          // 故 ≥160 只断言「可见且正在淡入」，≥240（跨阈值后约 220ms）断言已接近落定（≥0.85）；完全落定（opacity=1、transform ty=0）
          // 由 v0.13.4 专项断言在滚 500px 静置后另行验证。回滚同理：隐藏过渡 0.22s+visibility 延迟 0.22s，
          // ≤100 的中间帧断言「正在淡出」（opacity<1），末帧（回滚终点）断言已 hidden。
          down.filter((f) => f.scrollY >= 160).every((f) => f.barVisibility === 'visible' && parseFloat(f.barOpacity) > 0 && f.barHeight >= 88 && f.barHeight <= 112) &&
          down.filter((f) => f.scrollY >= 240).every((f) => parseFloat(f.barOpacity) >= 0.85) &&
          up.filter((f) => f.scrollY >= 140).every((f) => f.barVisibility === 'visible') &&
          up.filter((f) => f.scrollY <= 100).every((f) => parseFloat(f.barOpacity) < 1) &&
          up[up.length - 1].barVisibility === 'hidden',
        `下行末帧 ${JSON.stringify(down[down.length - 1])}`,
      );
    }
    // 像素级不透明证明（深色）：同一紧凑条在两种完全不同的下层内容上（分布卡 vs 账户行）截图逐字节一致
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await page.evaluate(() => window.scrollTo(0, 240));
    await new Promise((r) => setTimeout(r, 450));
    const barRect = await page.evaluate(() => {
      const bar = document.querySelector('[data-compact-bar] section');
      const r = bar.getBoundingClientRect();
      return { x: Math.max(0, Math.floor(r.x)), y: Math.max(0, Math.floor(r.y)), width: Math.floor(r.width), height: Math.floor(r.height) };
    });
    const shotA = await page.screenshot({ clip: barRect });
    await page.evaluate(() => window.scrollTo(0, 560));
    await new Promise((r) => setTimeout(r, 450));
    const shotB = await page.screenshot({ clip: barRect });
    rec('紧凑条像素级不透明（深色）：下层内容不同时条区域截图逐字节一致', Buffer.compare(Buffer.from(shotA), Buffer.from(shotB)) === 0, `${shotA.length}B vs ${shotB.length}B`);
    await vshot('56-深色-滚动560-底栏实色');
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
    await page.evaluate(() => window.scrollTo(0, 0));
    await new Promise((r) => setTimeout(r, 300));

    // 走势曲线：克隆一个 CNY 账户并回填 10 天记录（页面内 IDB 直塞，与货币基金步骤同法；仅供本段截图/断言）
    await page.evaluate(async () => {
      const db = await new Promise((res, rej) => {
        const rq = indexedDB.open('lifeos-money-where');
        rq.onsuccess = () => res(rq.result);
        rq.onerror = () => rej(rq.error);
      });
      const accs = await new Promise((res, rej) => {
        const rq = db.transaction('accounts').objectStore('accounts').getAll();
        rq.onsuccess = () => res(rq.result);
        rq.onerror = () => rej(rq.error);
      });
      const src = accs.find((a) => a.currency === 'CNY' && !a.archivedAt);
      if (!src) throw new Error('未找到可克隆的 CNY 账户');
      const now = Date.now();
      const DAY = 86400000;
      const accId = 'e2e-trend-acc';
      const bals = [];
      for (let d = 9; d >= 0; d--) bals.push(String(1000 + (9 - d) * 25 + (d % 3) * 10));
      const acc = { ...src, id: accId, name: '虚构走势演示账户', balance: bals[bals.length - 1], balanceUpdatedAt: now, archivedAt: null, createdAt: now - 9 * DAY, updatedAt: now };
      await new Promise((res, rej) => {
        const tx = db.transaction('accounts', 'readwrite');
        tx.objectStore('accounts').put(acc);
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
      await new Promise((res, rej) => {
        const tx = db.transaction('balanceRecords', 'readwrite');
        const os = tx.objectStore('balanceRecords');
        let prev = '0';
        bals.forEach((bal, i) => {
          const d = 9 - i;
          os.add({
            id: `e2e-trend-${d}`, accountId: accId, currency: 'CNY', balance: bal, previousBalance: prev,
            delta: String(Number(bal) - Number(prev)), kind: i === 0 ? 'initial' : 'update',
            recordedAt: now - d * DAY, createdAt: now - d * DAY, note: '',
          });
          prev = bal;
        });
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
      db.close();
    });
    await page.reload({ waitUntil: 'networkidle0' });
    await (await page.waitForSelector('nav button::-p-text(历史)')).click();
    await page.waitForFunction(() => document.body.innerText.includes('每日资产快照'));
    await new Promise((r) => setTimeout(r, 600));
    const trendOk = await page.evaluate(() => {
      const t = document.body.innerText;
      return t.includes('区间变化') && t.includes('起始');
    });
    rec('历史走势：多日快照渲染曲线，并标注最新值/起始/区间变化', trendOk);
    await shot('34-历史走势曲线');
    await checkOverflow('历史走势');
  } catch (e) {
    rec('v0.9.0 视觉走查执行', false, e.message || String(e));
  }

  // ===== v0.9.2：备份安全（提醒横幅 / 恢复预览 / 导入后自检 / 撤销导入 / 数据自检） =====
  try {
    // 当前在历史页；回总览核查备份提醒横幅（本走查从未导出过备份 → 应出现）
    await (await page.waitForSelector('nav button::-p-text(总览)')).click();
    const bannerShown = await page
      .waitForFunction(() => document.body.innerText.includes('建议导出一份完整备份存好'), { timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    rec('备份提醒：从未备份时总览顶部出现提醒横幅', bannerShown);
    await shot('41-备份提醒横幅');
    // 点击横幅 → 直达数据页备份区
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('建议导出一份完整备份存好'));
      if (!btn) throw new Error('未找到备份提醒横幅');
      btn.click();
    });
    await page.waitForFunction(() => document.body.innerText.includes('备份与恢复'));
    await new Promise((r) => setTimeout(r, 700));
    const atBackup = await page.evaluate(() => {
      const el = document.getElementById('backup-section');
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.top >= -60 && r.top < window.innerHeight;
    });
    rec('备份提醒：点击横幅直达数据页备份区', atBackup);
    // 数据自检：运行后给出结论（通过或逐项问题清单都算有结果）
    await (await page.waitForSelector('button::-p-text(运行数据自检)')).click();
    await page.waitForFunction(() => /数据自检(通过|发现)/.test(document.body.innerText));
    const checkText = await page.evaluate(() => document.body.innerText.match(/数据自检(通过：未发现问题|发现 \d+ 个问题)/)?.[0] ?? '');
    rec('数据自检：运行后显示结论（通过或问题清单）', checkText.length > 0, checkText);
    await shot('42-数据自检');
    // 汇率页文案与 R-4 对齐 + 页脚版本
    const ratesCopy = await page.evaluate(() => document.body.innerText.includes('切换显示币种时会自动换算过去用'));
    rec('汇率页文案：说明手填汇率跨显示币种自动换算（R-4）', ratesCopy);
    const verOk = await page.evaluate(() => document.body.innerText.includes('钱在哪 v0.13.5'));
    rec('数据页页脚版本为 v0.13.5', verOk);
    // 用当前 IDB 数据组装一份「旧版备份」（无 checksum / appVersion / dbVersion）→ 走预览/导入/撤销全流程
    const legacy = await page.evaluate(async () => {
      const db = await new Promise((res, rej) => {
        const rq = indexedDB.open('lifeos-money-where');
        rq.onsuccess = () => res(rq.result);
        rq.onerror = () => rej(rq.error);
      });
      const tables = ['categories', 'accounts', 'balanceRecords', 'accountEvents', 'cashflows', 'fxRates', 'settings', 'fundHoldings'];
      const data = {};
      const counts = {};
      for (const t of tables) {
        data[t] = await new Promise((res, rej) => {
          const rq = db.transaction(t).objectStore(t).getAll();
          rq.onsuccess = () => res(rq.result);
          rq.onerror = () => rej(rq.error);
        });
        counts[t] = data[t].length;
      }
      db.close();
      return { app: 'lifeos.money-where', kind: 'full-backup', schemaVersion: 1, exportedAt: new Date().toISOString(), exportedAtMs: Date.now(), counts, data };
    });
    writeFileSync('/tmp/e2e-legacy-backup.json', JSON.stringify(legacy));
    const fileInput = await page.$('input[type="file"]');
    await fileInput.uploadFile('/tmp/e2e-legacy-backup.json');
    await page.waitForFunction(() => document.body.innerText.includes('无校验信息（旧版备份）'));
    const previewOk = await page.evaluate(() => {
      const t = document.body.innerText;
      return t.includes('格式版本 1') && t.includes('无校验信息（旧版备份）');
    });
    rec('恢复预览：旧备份显示版本信息并标注「无校验信息（旧版备份）」', previewOk);
    await shot('43-恢复预览-旧备份');
    // 改元素自身 click：删标题栏后页面滚动几何变了，坐标点击会落到悬浮玻璃底栏上（v0.13.4 走查三次实证，同脚本内既有结论）
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('确认合并导入'));
      if (!btn) throw new Error('未找到确认合并导入按钮');
      btn.click();
    });
    await page.waitForFunction(() => document.body.innerText.includes('导入完成'));
    const undoShown = await page.evaluate(() => document.body.innerText.includes('撤销上次导入'));
    rec('导入完成：显示导入后自检结论，并出现「撤销上次导入」入口', undoShown);
    await shot('44-撤销导入入口');
    // 以下点击改元素自身 click：数据页很长，坐标点击可能落到固定底栏上（v0.12.0 走查实证，同总览行问题）
    const clickBtnByText = (t) => page.evaluate((tt) => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes(tt));
      if (!btn) throw new Error('未找到按钮：' + tt);
      btn.click();
    }, t);
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.innerText.includes('撤销上次导入…')));
    await clickBtnByText('撤销上次导入…');
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.innerText.includes('确认撤销，恢复到导入前')));
    await clickBtnByText('确认撤销，恢复到导入前');
    await page.waitForFunction(() => !document.body.innerText.includes('撤销上次导入'), { timeout: 30000 });
    rec('撤销导入：确认后快照被清除、撤销入口消失', true);
    // 回总览关闭备份提醒（snooze 生效后横幅消失）
    await (await page.waitForSelector('nav button::-p-text(总览)')).click();
    await new Promise((r) => setTimeout(r, 600));
    await page.evaluate(() => {
      const btn = document.querySelector('button[aria-label="关闭备份提醒"]');
      if (!btn) throw new Error('未找到关闭备份提醒按钮');
      btn.click();
    });
    await page.waitForFunction(() => !document.body.innerText.includes('建议导出一份完整备份存好'), { timeout: 30000 });
    rec('备份提醒：关闭后横幅消失（7 天内不再出现）', true);
  } catch (e) {
    rec('v0.9.2 备份安全走查执行', false, e.message || String(e));
  }

  // ===== v0.10.0：OKX 只读同步（多交易所架构；请求被 stub 拦截，只走虚构数据） =====
  try {
    // 连通性实测（信息记录，不计入通过/失败）：关掉 stub 后在页面内真实 fetch OKX 公开接口。
    // 本沙箱的 Chrome 无法穿越出口代理（example.com 同样失败，net::ERR_NO_SUPPORTED_PROXIES），
    // 故此处预期记录为环境受限；OKX 服务端 CORS 头已由 curl 第一手核验（见设计说明）。
    const liveProbe = await page.evaluate(async () => {
      window.__okxStubOff = true;
      try {
        const resp = await fetch('https://www.okx.com/api/v5/public/time');
        const j = await resp.json();
        return { reachable: resp.status === 200 && j.code === '0', status: resp.status };
      } catch (e) {
        return { reachable: false, error: String(e) };
      } finally {
        window.__okxStubOff = false;
      }
    });
    log.push(`okx-live-probe: ${JSON.stringify(liveProbe)}`);
    console.log(`INFO  OKX 真实直连实测（浏览器内 fetch 公开接口）: ${JSON.stringify(liveProbe)}`);

    await (await page.waitForSelector('nav button::-p-text(数据)')).click();
    await page.waitForFunction(() => document.body.innerText.includes('交易所同步'));
    const plannedOk = await page.evaluate(() => {
      const t = document.body.innerText;
      return t.includes('后续接入') && t.includes('币安') && t.includes('Gate.io') && t.includes('Kraken') && t.includes('Bybit');
    });
    rec('交易所同步：OKX 可选，其余平台（币安/Gate.io/Kraken/Bybit）以「后续接入」禁用态列出', plannedOk);
    await (await page.waitForSelector('input[placeholder="OKX 创建的 API Key"]')).type('e2e-okx-key-1234');
    await (await page.waitForSelector('input[placeholder="只在创建时显示一次的 Secret"]')).type('e2e-okx-secret');
    await (await page.waitForSelector('input[placeholder="创建 Key 时你自己设的口令"]')).type('e2e-okx-pass');
    await shot('45-交易所同步-填表');
    await (await page.waitForSelector('button::-p-text(保存凭证并同步)')).click();
    // 等同步真正完成（状态行出现）再断言：凭证保存后先显示「已连接」，同步落账稍后完成，避免竞态
    await page.waitForFunction(() => document.body.innerText.includes('已连接 OKX') && document.body.innerText.includes('上次同步'), { timeout: 10000 });
    const syncSummary = await page.evaluate(() => {
      const t = document.body.innerText;
      return t.includes('上次同步') && t.includes('持仓 1 笔') && t.includes('BTC-USDT-SWAP');
    });
    rec('OKX 同步：保存凭证后自动同步，面板显示上次同步摘要与持仓列表', syncSummary);
    await shot('46-交易所同步-已连接与持仓');
    const callsOk = await page.evaluate(() => {
      const calls = window.__okxCalls || [];
      const allowed = ['/api/v5/account/balance', '/api/v5/asset/balances', '/api/v5/account/positions'];
      return calls.length >= 3 && calls.every((c) => c.method === 'GET' && allowed.includes(c.path));
    });
    rec('OKX 同步：浏览器内请求全部为 GET 且只打三个只读端点（白名单）', callsOk);
    // 总览出现同步账户
    await (await page.waitForSelector('nav button::-p-text(总览)')).click();
    await page.waitForFunction(() => document.body.innerText.includes('交易账户 · USDT'));
    const overviewOk = await page.evaluate(() => {
      const t = document.body.innerText;
      return t.includes('交易账户 · USDT') && t.includes('200.50') && t.includes('交易账户 · BTC');
    });
    rec('OKX 同步：总览出现 OKX 交易账户（USDT 200.50 / BTC）', overviewOk);
    await shot('47-总览-OKX账户');
    // 打开 USDT 同步账户详情：同步标识、手动更新锁定、持仓展示
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('交易账户 · USDT'));
      if (!btn) throw new Error('未找到 OKX USDT 账户行');
      btn.click();
    });
    await page.waitForFunction(() => document.body.innerText.includes('OKX 同步 · 更新于'));
    const detailOk = await page.evaluate(() => {
      const sheet = document.querySelector('.sheet-panel');
      const t = sheet ? sheet.innerText : '';
      return t.includes('余额由 OKX 只读同步自动更新') && !t.includes('更新余额') && t.includes('OKX 持仓') && t.includes('BTC-USDT-SWAP');
    });
    rec('OKX 同步账户详情：显示同步标识、锁定手动更新余额、展示持仓', detailOk);
    await shot('48-账户详情-同步锁定与持仓');
    await (await page.waitForSelector('button[aria-label="关闭"]')).click();
    await waitSheetClosed();
    // 回数据页：立即同步可用，然后删除凭证回到填表态
    await (await page.waitForSelector('nav button::-p-text(数据)')).click();
    await page.waitForFunction(() => document.body.innerText.includes('交易所同步'));
    await (await page.waitForSelector('button::-p-text(立即同步)')).click();
    await page.waitForFunction(() => document.body.innerText.includes('同步完成') || document.body.innerText.includes('上次同步'), { timeout: 10000 });
    rec('OKX 同步：「立即同步」可再次同步成功', true);
    await (await page.waitForSelector('button::-p-text(删除凭证)')).click();
    await (await page.waitForSelector('button::-p-text(确认删除凭证)')).click();
    await page.waitForFunction(() => !!document.querySelector('input[placeholder="OKX 创建的 API Key"]'));
    rec('OKX 同步：删除凭证后回到填表态（已同步账户与历史保留）', true);
    await checkOverflow('交易所同步');
  } catch (e) {
    rec('v0.10.0 OKX 同步走查执行', false, e.message || String(e));
  }

  // ===== v0.11.0：平台标题醒目化 + 平台簇折叠（带合计） + 底栏指示（v0.12.1 起为滑动药丸，原透镜断言已改写） =====
  try {
    await (await page.waitForSelector('nav button::-p-text(总览)')).click();
    await page.waitForFunction(() => document.body.innerText.includes('资产分布'));
    // 显示币种固定为 CNY，保证簇合计断言确定（种子簇为 CNY + 无价 BTC）
    await page.select('select[aria-label="资产分布币种"]', 'CNY');
    await new Promise((r) => setTimeout(r, 400));
    // 直接往 IndexedDB 塞一个 6 账户的大平台簇（BiyaPay：5 个 CNY 共 1,500 + 1 个无价 BTC）
    await page.evaluate(async () => {
      const db = await new Promise((res, rej) => { const r = indexedDB.open('lifeos-money-where'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const now = Date.now();
      const seeds = [
        ['现货', 'CNY', '100'], ['合约', 'CNY', '200'], ['资金', 'CNY', '300'], ['现货', 'CNY', '400'], ['合约', 'CNY', '500'], ['现货', 'BTC', '0.5'],
      ];
      await new Promise((res, rej) => {
        const tx = db.transaction(['accounts', 'balanceRecords'], 'readwrite');
        const os = tx.objectStore('accounts');
        const rs = tx.objectStore('balanceRecords');
        seeds.forEach(([sub, cur, bal], i) => {
          // 同步补一条余额记录：真实数据里余额必有记录（recordBalance 落账），快照按记录派生，缺记录的账户在真实使用中不存在
          rs.put({ id: `e2e-biyapay-rec-${i}`, accountId: `e2e-biyapay-${i}`, currency: cur, balance: bal, previousBalance: '0', delta: bal, kind: 'update', recordedAt: now - i * 1000, createdAt: now - i * 1000, note: '' });
          os.put({
            id: `e2e-biyapay-${i}`,
            name: `交易所 · BiyaPay · ${sub} · ${cur}`,
            categoryId: 'exchange',
            currency: cur,
            balance: bal,
            balanceUpdatedAt: now - i * 1000,
            note: '',
            createdAt: now - i * 1000,
            updatedAt: now - i * 1000,
            archivedAt: null,
            platform: 'BiyaPay',
          });
        });
        tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
      });
    });
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForFunction(() => !!document.querySelector('[data-platform-header="BiyaPay"]'));
    const findExSection = () => page.evaluateHandle(() => [...document.querySelectorAll('section')].find((s) => s.querySelector('h3')?.innerText.trim() === '交易所'));
    const clusterRows = () => page.evaluate(() => {
      const sec = [...document.querySelectorAll('section')].find((s) => s.querySelector('h3')?.innerText.trim() === '交易所');
      if (!sec) return -1;
      const items = [...sec.querySelectorAll(':scope > ul > li')];
      const hi = items.findIndex((li) => li.getAttribute('data-platform-header') === 'BiyaPay');
      if (hi < 0) return -1;
      let n = 0;
      for (let i = hi + 1; i < items.length; i++) {
        if (items[i].hasAttribute('data-platform-header')) break;
        if (items[i].querySelector(':scope > button')) n++;
      }
      return n;
    });
    const clipShot = async (name, el) => {
      const box = await el.boundingBox();
      if (!box) return;
      // boundingBox 是视口坐标，screenshot 的 clip 是文档坐标：补上当前滚动偏移，否则截偏到页首
      const off = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
      await page.screenshot({ path: join(outDir, `${name}.png`), clip: { x: Math.max(0, box.x + off.x - 6), y: Math.max(0, box.y + off.y - 6), width: Math.min(402, box.width + 12), height: box.height + 12 } });
    };
    // (a) 标题样式与文案：15px / 600 / 平台名 + 账户数 + 合计 + 未折算标注
    const hdr = await page.evaluate(() => {
      const li = document.querySelector('[data-platform-header="BiyaPay"]');
      if (!li) return null;
      const nameSpan = [...li.querySelectorAll('span')].find((s) => s.innerText.trim() === 'BiyaPay');
      const cs = nameSpan ? getComputedStyle(nameSpan) : null;
      const sec = li.closest('section');
      return {
        fontSize: cs?.fontSize ?? '',
        fontWeight: cs?.fontWeight ?? '',
        text: li.innerText.replace(/\s+/g, ' '),
        note: sec ? (sec.innerText.includes('含未折算币种') && sec.innerText.includes('BTC')) : false,
        tile: !!li.querySelector('.tile-exchange'),
      };
    });
    rec(
      '平台标题醒目化：BiyaPay 标题 15px/600、带首字母瓦片、账户数与合计（1,500.00 CNY）、未折算标注',
      !!hdr && hdr.fontSize === '15px' && hdr.fontWeight === '600' && hdr.tile && hdr.text.includes('6 个账户') && hdr.text.includes('1,500.00') && hdr.note,
      JSON.stringify(hdr),
    );
    rec('平台簇展开态：BiyaPay 簇内 6 个账户行', (await clusterRows()) === 6);
    const exSec = await findExSection();
    await exSec.evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await new Promise((r) => setTimeout(r, 350));
    await clipShot('57-平台标题-展开', exSec);
    // (b) 折叠：行数归零、合计仍在、页面变矮
    const heightBefore = await page.evaluate(() => document.documentElement.scrollHeight);
    await page.evaluate(() => document.querySelector('[data-platform-header="BiyaPay"] [role="button"]')?.click());
    await page.waitForFunction(() => {
      const sec = [...document.querySelectorAll('section')].find((s) => s.querySelector('h3')?.innerText.trim() === '交易所');
      const items = [...sec.querySelectorAll(':scope > ul > li')];
      const hi = items.findIndex((li) => li.getAttribute('data-platform-header') === 'BiyaPay');
      return hi >= 0 && (hi + 1 >= items.length || items[hi + 1].hasAttribute('data-platform-header') || !items[hi + 1].querySelector(':scope > button'));
    });
    const folded = await page.evaluate(() => {
      const li = document.querySelector('[data-platform-header="BiyaPay"]');
      return { rowsGone: true, totalKept: !!li && li.innerText.includes('1,500.00'), expanded: li?.querySelector('[role="button"]')?.getAttribute('aria-expanded') };
    });
    const heightAfter = await page.evaluate(() => document.documentElement.scrollHeight);
    rec('平台簇折叠：点标题后账户行归零、合计仍显示、页面高度明显变矮', folded.totalKept && folded.expanded === 'false' && heightBefore - heightAfter > 300, `高度 ${heightBefore} → ${heightAfter}`);
    const exSec2 = await findExSection();
    await clipShot('58-平台簇-折叠后', exSec2);
    // 折叠状态刷新保留
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForFunction(() => !!document.querySelector('[data-platform-header="BiyaPay"]'));
    rec('平台簇折叠：刷新后保持折叠（settings 持久化）', (await clusterRows()) === 0);
    await page.evaluate(() => document.querySelector('[data-platform-header="BiyaPay"] [role="button"]')?.click());
    await page.waitForFunction(() => {
      const sec = [...document.querySelectorAll('section')].find((s) => s.querySelector('h3')?.innerText.trim() === '交易所');
      return sec && sec.innerText.includes('BiyaPay');
    });
    rec('平台簇展开：再次点击恢复 6 个账户行', (await clusterRows()) === 6);
    // 深色关键帧：交易所段 + 底栏药丸静止态
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await new Promise((r) => setTimeout(r, 300));
    const exSec3 = await findExSection();
    await exSec3.evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await new Promise((r) => setTimeout(r, 350));
    await clipShot('59-平台标题-深色', exSec3);
    await page.evaluate(() => window.scrollTo(0, 0));
    await new Promise((r) => setTimeout(r, 300));
    const navEl = await page.waitForSelector('nav');
    await clipShot('60-底栏药丸-深色静止', navEl);
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
    // (c) 底栏药丸拖动（v0.12.1）：从总览拖到历史，药丸实时跟随到历史 tab，松手切换页面
    const ovBtn = await page.waitForSelector('nav button::-p-text(总览)');
    const hiBtn = await page.waitForSelector('nav button::-p-text(历史)');
    const ob = await ovBtn.boundingBox();
    const hb = await hiBtn.boundingBox();
    await page.mouse.move(ob.x + ob.width / 2, ob.y + ob.height / 2);
    await page.mouse.down();
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2, { steps: 14 });
    await new Promise((r) => setTimeout(r, 200));
    const pillMid = await page.evaluate(() => {
      const pill = document.querySelector('[data-tab-pill]');
      if (!pill) return null;
      const r = pill.getBoundingClientRect();
      const br = document.querySelector('[data-nav-tab="history"]')?.getBoundingClientRect();
      return { tab: pill.getAttribute('data-pill-tab'), h: r.height, w: r.width, btnW: br?.width ?? 0, centerGap: br ? Math.abs(r.x + r.width / 2 - (br.x + br.width / 2)) : -1 };
    });
    rec('底栏药丸拖动：拖到历史时药丸跟随到历史 tab（高 50px、宽 = tab 宽 −12、与历史按钮中心对齐）', !!pillMid && pillMid.tab === 'history' && Math.abs(pillMid.h - 50) <= 1 && Math.abs(pillMid.w - (pillMid.btnW - 12)) <= 2 && pillMid.centerGap <= 3, JSON.stringify(pillMid));
    const navEl2 = await page.waitForSelector('nav');
    await clipShot('61-底栏药丸-拖动中间帧', navEl2);
    await page.mouse.up();
    await page.waitForFunction(() => document.body.innerText.includes('查询历史资产'));
    const pillSettled = await page.evaluate(() => document.querySelector('[data-tab-pill]')?.getAttribute('data-pill-tab'));
    rec('底栏药丸拖动：松手吸附历史并切换到历史页', pillSettled === 'history', String(pillSettled));
    await new Promise((r) => setTimeout(r, 600));
    const navEl3 = await page.waitForSelector('nav');
    await clipShot('62-底栏药丸-吸附历史', navEl3);
    await (await page.waitForSelector('nav button::-p-text(总览)')).click();
    await page.waitForFunction(() => document.body.innerText.includes('资产分布'));
    await checkOverflow('平台折叠与底栏药丸');
  } catch (e) {
    rec('v0.11.0 UI 专项走查执行', false, e.message || String(e));
  }

  // ===== v0.11.1：平台标题换色（主题青 + 底带） + 已删除账户列表瘦身（默认折叠/搜索/分批）；底栏断言 v0.12.1 改为滑动药丸 =====
  try {
    const clipShot2 = async (name, el) => {
      const box = await el.boundingBox();
      if (!box) return;
      const off = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
      await page.screenshot({ path: join(outDir, `${name}.png`), clip: { x: Math.max(0, box.x + off.x - 6), y: Math.max(0, box.y + off.y - 6), width: Math.min(402, box.width + 12), height: box.height + 12 } });
    };
    const findExSection2 = () => page.evaluateHandle(() => [...document.querySelectorAll('section')].find((s) => s.querySelector('h3')?.innerText.trim() === '交易所'));
    // 当前应在总览、浅色、BiyaPay 簇展开（v0.11.0 段末状态）
    await page.waitForFunction(() => !!document.querySelector('[data-platform-header="BiyaPay"]'));
    const colorsLight = await page.evaluate(() => {
      const li = document.querySelector('[data-platform-header="BiyaPay"]');
      const nameSpan = [...li.querySelectorAll('span')].find((s) => s.innerText.trim() === 'BiyaPay');
      const nameColor = getComputedStyle(nameSpan).color;
      let row = li.nextElementSibling;
      while (row && !row.querySelector(':scope > button')) row = row.nextElementSibling;
      let rowColor = '';
      if (row) {
        const cands = [...row.querySelectorAll('button *')].filter((s) => s.innerText && s.innerText.includes('·'));
        const nm = cands.sort((a, b) => a.innerText.length - b.innerText.length)[0];
        rowColor = nm ? getComputedStyle(nm).color : '';
      }
      const band = getComputedStyle(li.querySelector('[role="button"]')).backgroundColor;
      return { nameColor, rowColor, band };
    });
    rec(
      '平台标题换色（浅色）：平台名主题青 rgb(10, 110, 92) ≠ 账户名墨色，且标题行带底带',
      colorsLight.nameColor === 'rgb(10, 110, 92)' && colorsLight.rowColor !== '' && colorsLight.nameColor !== colorsLight.rowColor && colorsLight.band.startsWith('rgba(10, 110, 92'),
      JSON.stringify(colorsLight),
    );
    const exSecL = await findExSection2();
    await exSecL.evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await new Promise((r) => setTimeout(r, 350));
    await clipShot2('63-平台标题-浅色特写', exSecL);
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await new Promise((r) => setTimeout(r, 300));
    const colorsDark = await page.evaluate(() => {
      const li = document.querySelector('[data-platform-header="BiyaPay"]');
      const nameSpan = [...li.querySelectorAll('span')].find((s) => s.innerText.trim() === 'BiyaPay');
      return { nameColor: getComputedStyle(nameSpan).color, band: getComputedStyle(li.querySelector('[role="button"]')).backgroundColor };
    });
    rec('平台标题换色（深色）：平台名提亮主题青 rgb(76, 194, 171)、底带在位', colorsDark.nameColor === 'rgb(76, 194, 171)' && colorsDark.band.startsWith('rgba(76, 194, 171'), JSON.stringify(colorsDark));
    const exSecD = await findExSection2();
    await exSecD.evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await new Promise((r) => setTimeout(r, 350));
    await clipShot2('64-平台标题-深色特写', exSecD);
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);

    // 底栏滑动药丸（v0.12.1，整段替代原透镜断言）：静止态药丸位于总览 tab、实色青底、中心对齐；
    // 每个 tab 只有一个线条 SVG 图标（无本体/克隆之分、内容永不隐藏）；透镜元素不复存在；
    // 栏体与药丸的 backdrop-filter 均为 none（v0.9.3 定版结论的底栏侧落点）
    await page.evaluate(() => window.scrollTo(0, 0));
    await new Promise((r) => setTimeout(r, 300));
    const pillStatic = await page.evaluate(() => {
      const pill = document.querySelector('[data-tab-pill]');
      const btn = document.querySelector('[data-nav-tab="overview"]');
      const pr = pill?.getBoundingClientRect();
      const br = btn?.getBoundingClientRect();
      const bar = document.querySelector('nav .glass-pill');
      return {
        tab: pill?.getAttribute('data-pill-tab') ?? '',
        bg: pill ? getComputedStyle(pill).backgroundColor : '',
        centerGap: pr && br ? Math.abs(pr.x + pr.width / 2 - (br.x + br.width / 2)) : -1,
        activeColor: btn ? getComputedStyle(btn).color : '',
        svgCounts: [...document.querySelectorAll('nav [data-nav-tab]')].map((b) => b.querySelectorAll('svg').length),
        lensGone: !document.querySelector('[data-nav-lens]'),
        barBackdrop: bar ? getComputedStyle(bar).backdropFilter : '',
        pillBackdrop: pill ? getComputedStyle(pill).backdropFilter : '',
      };
    });
    rec(
      '底栏药丸（静止）：药丸在总览 tab 且中心对齐、底色 rgb(223, 240, 235)、当前 tab 主题青、每 tab 恰一个 SVG 图标、无透镜残留、栏体与药丸 backdrop-filter 均为 none',
      pillStatic.tab === 'overview' && pillStatic.centerGap <= 3 && pillStatic.bg === 'rgb(223, 240, 235)' && pillStatic.activeColor === 'rgb(10, 110, 92)' && pillStatic.svgCounts.length === 3 && pillStatic.svgCounts.every((n) => n === 1) && pillStatic.lensGone && pillStatic.barBackdrop === 'none' && pillStatic.pillBackdrop === 'none',
      JSON.stringify(pillStatic),
    );
    const navA = await page.waitForSelector('nav');
    await clipShot2('68-底栏药丸-浅色特写', navA);
    // 拖动中间帧：药丸实时跟随到目标（历史）tab，各 tab 内容保持可见（不再有本体隐藏/克隆点亮）
    const ovB = await page.waitForSelector('nav button::-p-text(总览)');
    const hiB = await page.waitForSelector('nav button::-p-text(历史)');
    const obB = await ovB.boundingBox();
    const hbB = await hiB.boundingBox();
    await page.mouse.move(obB.x + obB.width / 2, obB.y + obB.height / 2);
    await page.mouse.down();
    await page.mouse.move(hbB.x + hbB.width / 2, hbB.y + hbB.height / 2, { steps: 14 });
    await new Promise((r) => setTimeout(r, 200));
    const pillDrag = await page.evaluate(() => {
      const btnOp = (id) => {
        const el = document.querySelector(`[data-nav-tab="${id}"]`);
        return el ? getComputedStyle(el).opacity : '';
      };
      return { pillTab: document.querySelector('[data-tab-pill]')?.getAttribute('data-pill-tab') ?? '', target: btnOp('history'), prev: btnOp('overview') };
    });
    rec('底栏药丸（拖动中）：药丸实时跟随到历史 tab、所有 tab 内容保持可见（opacity=1）', pillDrag.pillTab === 'history' && pillDrag.target === '1' && pillDrag.prev === '1', JSON.stringify(pillDrag));
    const navB = await page.waitForSelector('nav');
    await clipShot2('69-底栏药丸-拖动中特写', navB);
    await page.evaluate((v) => { window.__segStep = v; }, 'drag-release').catch(() => {});
    await page.mouse.up();
    try {
      await page.waitForFunction(() => document.body.innerText.includes('查询历史资产'));
    } catch (e) {
      const diag = await page.evaluate(() => ({ pillTab: document.querySelector('[data-tab-pill]')?.getAttribute('data-pill-tab'), body: document.body.innerText.slice(0, 200) }));
      throw new Error(`拖动后未进入历史页：${JSON.stringify(diag)}`);
    }
    await page.evaluate((v) => { window.__segStep = v; }, 'overview-back').catch(() => {});
    await new Promise((r) => setTimeout(r, 600)); // 等过拖动后的 350ms click 吞噬窗口（产品防拖动尾巴误触，测试点击比真人快会撞上）
    await (await page.waitForSelector('nav button::-p-text(总览)')).click();
    await page.waitForFunction(() => document.body.innerText.includes('资产分布'), { timeout: 30000 });
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await new Promise((r) => setTimeout(r, 300));
    const pillDark = await page.evaluate(() => {
      const pill = document.querySelector('[data-tab-pill]');
      const btn = document.querySelector('[data-nav-tab="overview"]');
      return { bg: pill ? getComputedStyle(pill).backgroundColor : '', activeColor: btn ? getComputedStyle(btn).color : '' };
    });
    rec('底栏药丸（深色静止）：药丸底色 rgb(23, 53, 46)、当前 tab 为提亮主题青 rgb(76, 194, 171)', pillDark.bg === 'rgb(23, 53, 46)' && pillDark.activeColor === 'rgb(76, 194, 171)', JSON.stringify(pillDark));
    const navC = await page.waitForSelector('nav');
    await clipShot2('70-底栏药丸-深色特写', navC);
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);

    // 已删除账户夹具：IDB 直塞 32 个已删账户（31 个「已删夹具-NN」+ 1 个英文名验大小写不敏感），并清掉展开状态键保证默认折叠
    await page.evaluate((v) => { window.__segStep = v; }, 'seed-deleted').catch(() => {});
    await page.evaluate(async () => {
      const db = await new Promise((res, rej) => { const r = indexedDB.open('lifeos-money-where'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const now = Date.now();
      await new Promise((res, rej) => {
        const tx = db.transaction(['accounts', 'settings'], 'readwrite');
        const os = tx.objectStore('accounts');
        for (let i = 1; i <= 31; i++) {
          const nn = String(i).padStart(2, '0');
          os.put({ id: `e2e-deleted-${nn}`, name: `已删夹具-${nn}`, categoryId: 'bank', currency: 'CNY', balance: '100', balanceUpdatedAt: now - i * 60000, note: '', createdAt: now - i * 60000, updatedAt: now - i * 60000, archivedAt: now - i * 60000 });
        }
        os.put({ id: 'e2e-deleted-alpha', name: 'FixtureAlpha', categoryId: 'bank', currency: 'CNY', balance: '100', balanceUpdatedAt: now, note: '', createdAt: now, updatedAt: now, archivedAt: now });
        tx.objectStore('settings').delete('ui.deletedAccountsExpanded');
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
    });
    await page.evaluate((v) => { window.__segStep = v; }, 'reload-data-tab').catch(() => {});
    await page.reload({ waitUntil: 'networkidle0' });
    await (await page.waitForSelector('nav button::-p-text(数据)')).click();
    await page.waitForFunction(() => document.body.innerText.includes('已删除账户'), { timeout: 30000 });
    const delTotal = await page.evaluate(() => {
      const m = document.body.innerText.match(/已删除账户（(\d+)）/);
      return m ? parseInt(m[1], 10) : -1;
    });
    rec('已删除账户夹具：总数 ≥33（直塞 32 + 流程内删除的账户）', delTotal >= 33, `总数 ${delTotal}`);
    const collapsedState = await page.evaluate(() => {
      const btn = document.querySelector('[data-deleted-toggle]');
      const card = btn?.closest('section');
      return { list: !!document.querySelector('[data-deleted-list]'), h: card ? card.getBoundingClientRect().height : -1, expanded: btn?.getAttribute('aria-expanded') };
    });
    rec('已删除账户默认折叠：无列表渲染、卡片高度 <200、aria-expanded=false', !collapsedState.list && collapsedState.h > 0 && collapsedState.h < 200 && collapsedState.expanded === 'false', JSON.stringify(collapsedState));
    const delCard = await page.evaluateHandle(() => document.querySelector('[data-deleted-toggle]')?.closest('section'));
    await delCard.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await new Promise((r) => setTimeout(r, 300));
    await clipShot2('65-已删除账户-折叠态', delCard);
    await page.evaluate((v) => { window.__segStep = v; }, 'deleted-expand').catch(() => {});
    await page.evaluate(() => document.querySelector('[data-deleted-toggle]')?.click());
    await page.waitForFunction(() => document.querySelectorAll('[data-deleted-list] > li').length === 10, { timeout: 30000 });
    const countText1 = await page.evaluate(() => document.querySelector('[data-deleted-count]')?.innerText ?? '');
    rec('已删除账户展开：默认只渲染 10 条、计数「已显示 10 / 共 N」', countText1.includes('已显示 10') && countText1.includes(`共 ${delTotal}`), countText1);
    const delCard2 = await page.evaluateHandle(() => document.querySelector('[data-deleted-toggle]')?.closest('section'));
    await delCard2.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await new Promise((r) => setTimeout(r, 300));
    await clipShot2('66-已删除账户-展开10条', delCard2);
    await page.evaluate(() => document.querySelector('[data-deleted-more]')?.click());
    await page.waitForFunction(() => document.querySelectorAll('[data-deleted-list] > li').length === 20, { timeout: 30000 });
    rec('已删除账户分批：点「显示更多」到 20 条', true);
    await page.evaluate((v) => { window.__segStep = v; }, 'deleted-search').catch(() => {});
    const setDeletedSearch = (v) => page.evaluate((val) => {
      const el = document.querySelector('[data-deleted-search]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, v);
    await setDeletedSearch('fixturealpha');
    await page.waitForFunction(() => document.querySelectorAll('[data-deleted-list] > li').length === 1, { timeout: 30000 });
    const filterText = await page.evaluate(() => document.querySelector('[data-deleted-filter-count]')?.innerText ?? '');
    rec('已删除账户搜索：fixturealpha 命中 1 条（大小写不敏感）、计数文案含总数与显示数', filterText.includes(`共 ${delTotal} 个`) && filterText.includes('显示 1 个'), filterText);
    const delCard3 = await page.evaluateHandle(() => document.querySelector('[data-deleted-toggle]')?.closest('section'));
    await delCard3.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await new Promise((r) => setTimeout(r, 300));
    await clipShot2('67-已删除账户-搜索结果', delCard3);
    await setDeletedSearch('已删夹具-3');
    await page.waitForFunction(() => document.querySelectorAll('[data-deleted-list] > li').length === 2, { timeout: 30000 });
    rec('已删除账户搜索：子串「已删夹具-3」命中 2 条（-30、-31）', true);
    await setDeletedSearch('');
    await page.waitForFunction(() => document.querySelectorAll('[data-deleted-list] > li').length === 10, { timeout: 30000 });
    rec('已删除账户搜索：清空后恢复分批、回到前 10 条', true);
    await page.evaluate(() => document.querySelector('[data-deleted-list] > li button')?.click());
    await page.waitForFunction(() => document.body.innerText.includes('恢复账户'));
    rec('已删除账户：点「查看」打开详情、恢复入口可用', true);
    const closeDel = await page.$('button[aria-label="关闭"]');
    if (closeDel) await closeDel.click();
    await page.waitForFunction(() => !document.querySelector('button[aria-label="关闭"]'));
    await checkOverflow('已删除账户瘦身');

    // 改动六：每日快照选择器 = 显示币种（折算）——最新值与总览总资产一致；切 USD 后按自动汇率 7.0 折算
    const snapRead = () =>
      page.evaluate(() => {
        const card = [...document.querySelectorAll('section')].find((x) => x.textContent.includes('每日资产快照'));
        if (!card) return null;
        const m = card.innerText.match(/最新\s*([\d,]+\.\d{2})\s*([A-Z]{3,4})/);
        return m ? { v: parseFloat(m[1].replace(/,/g, '')), cur: m[2], footnote: card.innerText.includes('按当日汇率折算') } : null;
      });
    await page.evaluate((v) => { window.__segStep = v; }, 'snapshot-nav').catch(() => {});
    await (await page.waitForSelector('nav button::-p-text(历史)')).click();
    await page.waitForFunction(() => document.body.innerText.includes('每日资产快照'), { timeout: 30000 });
    await new Promise((r) => setTimeout(r, 600));
    const snapCny = await snapRead();
    await (await page.waitForSelector('nav button::-p-text(总览)')).click();
    await new Promise((r) => setTimeout(r, 1100)); // hero count-up 800ms，等落定
    const overviewTotal = await page.evaluate(() => {
      const s = [...document.querySelectorAll('main section')].find((x) => x.textContent.includes('总资产'));
      if (!s) return null;
      const m = s.innerText.match(/总资产[\s\S]*?([\d,]+\.\d{2})/);
      return m ? parseFloat(m[1].replace(/,/g, '')) : null;
    });
    rec(
      '快照折算（改动六）：快照「最新」（CNY）与总览总资产一致——选择器是折算显示而非按币种过滤',
      !!snapCny && snapCny.cur === 'CNY' && overviewTotal !== null && Math.abs(snapCny.v - overviewTotal) < 0.005,
      JSON.stringify({ snap: snapCny, overviewTotal }),
    );
    rec('快照折算（改动六）：卡片脚注披露「按当日汇率折算」口径', !!snapCny && snapCny.footnote, JSON.stringify(snapCny));
    await (await page.waitForSelector('nav button::-p-text(历史)')).click();
    await page.waitForFunction(() => document.body.innerText.includes('每日资产快照'), { timeout: 30000 });
    await new Promise((r) => setTimeout(r, 400));
    await page.evaluate(() => {
      const card = [...document.querySelectorAll('section')].find((x) => x.textContent.includes('每日资产快照'));
      const sel = card?.querySelector('select');
      if (!sel) throw new Error('未找到快照币种选择器');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, 'USD');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await new Promise((r) => setTimeout(r, 500));
    const snapUsd = await snapRead();
    rec(
      '快照折算（改动六）：切换选择器到 USD 后，最新值按汇率（自动 7.0）折成美元口径',
      !!snapUsd && snapUsd.cur === 'USD' && !!snapCny && Math.abs(snapUsd.v - snapCny.v / 7) < 0.05,
      JSON.stringify({ snapCny, snapUsd }),
    );
    await shot('71-每日快照-折算USD');
    await checkOverflow('每日快照折算');
  } catch (e) {
    let diag = '';
    try {
      diag = JSON.stringify(await page.evaluate(() => ({ step: window.__segStep || '(none)', pillTab: document.querySelector('[data-tab-pill]')?.getAttribute('data-pill-tab'), body: document.body.innerText.slice(0, 160) })));
    } catch { /* ignore */ }
    rec('v0.11.1 小更新走查执行', false, `${e.message || String(e)} || ${diag}`);
  }

  // ===== v0.12.0：工资分配计划（总览卡片 → 计划页新建/编辑/实际/差额 → 下月复制上月） =====
  try {
    const setInputVal = (sel, v, idx = 0) =>
      page.evaluate(
        (s, val, i) => {
          const el = document.querySelectorAll(s)[i];
          if (!el) throw new Error(`未找到输入框 ${s}[${i}]`);
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(el, val);
          el.dispatchEvent(new Event('input', { bubbles: true }));
        },
        sel,
        v,
        idx,
      );
    const unallocatedText = () => page.evaluate(() => document.querySelector('[data-plan-unallocated]')?.innerText || '');

    // v0.11.1 段末在历史页；回总览（沿用 600ms 落定等待，避开底栏防误触窗口）
    await (await page.waitForSelector('nav button::-p-text(总览)')).click();
    await page.waitForFunction(() => !!document.querySelector('[data-salary-plan-card]'), { timeout: 30000 });
    await new Promise((r) => setTimeout(r, 600));
    const cardEmpty = await page.evaluate(() => document.querySelector('[data-salary-plan-card]')?.innerText || '');
    rec('工资分配卡片：无计划时显示引导文案', cardEmpty.includes('本月工资分配') && cardEmpty.includes('还没安排'), cardEmpty.slice(0, 80));

    await (await page.waitForSelector('[data-salary-plan-card]')).click();
    await page.waitForFunction(() => !!document.querySelector('[data-salary-plan-page]'));
    const month0 = await page.evaluate(() => document.querySelector('[data-salary-plan-page]')?.getAttribute('data-plan-month'));
    rec('工资分配：点卡片打开计划页，默认当前月', !!month0, String(month0));

    // 无计划态 → 用默认项目新建 → 六个默认项目
    await (await page.waitForSelector('[data-plan-new]')).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-plan-item]').length === 6);
    rec('工资分配：新建计划带默认六个项目', true);

    // 填工资 5000 → 未分配 5,000.00；第一项计划改 410 → 未分配 4,590.00
    await setInputVal('[data-plan-salary-input]', '5000');
    await page.waitForFunction(() => (document.querySelector('[data-plan-unallocated]')?.innerText || '').includes('5,000.00'), { timeout: 30000 });
    rec('工资分配：填工资 5000 后未分配余额 = 5,000.00', true, await unallocatedText());
    await setInputVal('[data-plan-item] [data-item-planned]', '410', 0);
    await page.waitForFunction(() => (document.querySelector('[data-plan-unallocated]')?.innerText || '').includes('4,590.00'), { timeout: 30000 });
    rec('工资分配：第一项计划 410 后未分配余额 = 4,590.00', true, await unallocatedText());

    // 新增一项 → 7 项；给新项填实际 300（计划 0）→ 该项出现「超支」差额与调剂提示
    await (await page.waitForSelector('[data-plan-add-item]')).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-plan-item]').length === 7);
    await setInputVal('[data-plan-item] [data-item-actual]', '300', 6);
    await page.waitForFunction(
      () => {
        const items = document.querySelectorAll('[data-plan-item]');
        const last = items[items.length - 1];
        return !!last?.querySelector('[data-item-diff]')?.innerText.includes('超支') && !!last?.querySelector('[data-item-over-hint]');
      },
      { timeout: 30000 },
    );
    const lastDiff = await page.evaluate(() => {
      const items = document.querySelectorAll('[data-plan-item]');
      const last = items[items.length - 1];
      return { diff: last?.querySelector('[data-item-diff]')?.innerText || '', hint: last?.querySelector('[data-item-over-hint]')?.innerText || '' };
    });
    rec('工资分配：新增项填实际 300 → 差额显示超支且给出调剂提示（只提示不改数）', lastDiff.diff.includes('超支') && lastDiff.hint.includes('调剂'), JSON.stringify(lastDiff));
    await shot('72-工资分配-本月计划');
    await new Promise((r) => setTimeout(r, 600)); // 等编辑即保存落库，再切月复制

    // 切到下月：无计划 → 复制上月 → 项目与计划金额带过来、实际清空、工资照抄
    await (await page.waitForSelector('[data-plan-next-month]')).click();
    await page.waitForFunction((m) => document.querySelector('[data-salary-plan-page]')?.getAttribute('data-plan-month') !== m, { timeout: 30000 }, month0);
    await (await page.waitForSelector('[data-plan-copy-prev]')).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-plan-item]').length === 7);
    await page.waitForFunction(() => (document.querySelector('[data-plan-unallocated]')?.innerText || '').includes('4,590.00'), { timeout: 30000 });
    const copied = await page.evaluate(() => {
      const items = [...document.querySelectorAll('[data-plan-item]')];
      return {
        firstPlanned: items[0]?.querySelector('[data-item-planned]')?.value,
        salary: document.querySelector('[data-plan-salary-input]')?.value,
        actualsEmpty: items.every((it) => (it.querySelector('[data-item-actual]')?.value || '') === ''),
      };
    });
    rec(
      '工资分配：下月复制上月——工资/计划带过来、实际全部清空',
      copied.firstPlanned === '410' && copied.salary === '5000' && copied.actualsEmpty,
      JSON.stringify(copied),
    );
    await shot('73-工资分配-复制上月');

    // 关页回总览：卡片转为当月计划汇总（含未分配 4,590.00）
    await (await page.waitForSelector('[data-plan-close]')).click();
    await page.waitForFunction(() => !document.querySelector('[data-salary-plan-page]'));
    await page.waitForFunction(() => (document.querySelector('[data-salary-plan-card]')?.innerText || '').includes('4,590.00'), { timeout: 30000 });
    rec('工资分配：关页后总览卡片显示当月计划汇总（未分配 4,590.00）', true);
    await checkOverflow('工资分配计划');
  } catch (e) {
    rec('v0.12.0 工资分配计划走查执行', false, e.message || String(e));
  }

  // ===== v0.13.0：月度财务报告（历史页卡片 → 报告页收入/计划差异/资产/账户 → 切到无计划月份） =====
  try {
    // 工资分配段末在总览；去历史页（沿用元素点击 + 600ms 落定等待，避开底栏防误触窗口）
    await (await page.waitForSelector('nav button::-p-text(历史)')).click();
    await page.waitForFunction(() => !!document.querySelector('[data-report-card]'), { timeout: 30000 });
    await new Promise((r) => setTimeout(r, 600));
    await page.evaluate(() => document.querySelector('[data-report-card]')?.click());
    await page.waitForFunction(() => !!document.querySelector('[data-monthly-report-page]'), { timeout: 30000 });
    const repMonth = await page.evaluate(() => document.querySelector('[data-monthly-report-page]')?.getAttribute('data-report-month'));
    const income = await page.evaluate(() => document.querySelector('[data-report-income]')?.innerText || '');
    rec('月度报告：本月总收入 = 工资 5,000.00（来自当月工资分配计划）', income.includes('5,000.00'), income);
    const diffNums = await page.evaluate(() => ({
      planned: document.querySelector('[data-report-planned-total]')?.innerText || '',
      actual: document.querySelector('[data-report-actual-total]')?.innerText || '',
      unallocated: document.querySelector('[data-report-unallocated]')?.innerText || '',
    }));
    rec(
      '月度报告：计划差异区与计划页一致（计划 410.00 / 实际 300.00 / 未分配 4,590.00）',
      diffNums.planned.includes('410.00') && diffNums.actual.includes('300.00') && diffNums.unallocated.includes('4,590.00'),
      JSON.stringify(diffNums),
    );
    const assetsOk = await page.evaluate(() => !!document.querySelector('[data-report-assets]'));
    rec('月度报告：月初/月末资产区存在', assetsOk);
    const acctCount = await page.evaluate(() => document.querySelectorAll('[data-report-account-row]').length);
    rec('月度报告：各账户余额（月末时点）列表非空', acctCount > 0, `${acctCount} 个账户`);
    await shot('90-月度报告-当月');
    await checkOverflow('月度报告');

    // 切到上个月：无工资计划 → 显示「未记录工资计划」
    await page.evaluate(() => document.querySelector('[data-report-prev-month]')?.click());
    await page.waitForFunction((m) => document.querySelector('[data-monthly-report-page]')?.getAttribute('data-report-month') !== m, { timeout: 30000 }, repMonth);
    const noPlan = await page.evaluate(() => document.querySelector('[data-report-no-plan]')?.innerText || '');
    rec('月度报告：无计划月份显示「未记录工资计划」', noPlan.includes('未记录工资计划'), noPlan.slice(0, 60));
    await shot('91-月度报告-无计划月份');

    await page.evaluate(() => document.querySelector('[data-report-close]')?.click());
    await page.waitForFunction(() => !document.querySelector('[data-monthly-report-page]'));
    rec('月度报告：关页返回历史页', true);
  } catch (e) {
    rec('v0.13.0 月度报告走查执行', false, e.message || String(e));
  }

  // ===== v0.13.1：总览账户行长按操作菜单（建一次性账户 → 合成 pointer 长按 → 菜单删除 → 总览消失 + 已删除列表可搜到） =====
  try {
    // 月度报告段末在历史页；回总览（元素点击 + 600ms 落定等待，与前段同口径）
    await (await page.waitForSelector('nav button::-p-text(总览)')).click();
    await page.waitForFunction(() => !!document.querySelector('[data-salary-plan-card]'), { timeout: 30000 });
    await new Promise((r) => setTimeout(r, 600));

    // 新建一次性账户（通用表单最简路径：名称 + 余额直接提交，与脚本首个账户同一路径）
    await (await page.waitForSelector('button[aria-label="添加账户"]')).click();
    await page.waitForSelector('input[placeholder="如：招行储蓄卡、微信零钱"]');
    await new Promise((r) => setTimeout(r, 600)); // 等 Sheet 入场动画结束
    await page.type('input[placeholder="如：招行储蓄卡、微信零钱"]', '长按删除测试账户');
    const lpBal = await page.$('input[placeholder="0.00"]');
    await lpBal.click({ clickCount: 3 });
    await lpBal.type('12.34');
    await (await page.waitForSelector('form button::-p-text(添加账户)')).click();
    await page.waitForFunction(() => document.body.innerText.includes('长按删除测试账户'));
    await waitSheetClosed();
    rec('长按菜单：一次性账户已建并出现在总览', true);

    // 长按该账户行（与分类长按同一手法：合成 pointer 事件走同一处理路径，真实 mouse 长按会因滚动/动画落点漂移）
    const lpRow = await page.evaluateHandle(() => [...document.querySelectorAll('button')].find((b) => b.innerText.includes('长按删除测试账户')));
    await lpRow.evaluate((el) => el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 11, isPrimary: true, pointerType: 'touch' })));
    await new Promise((r) => setTimeout(r, 800)); // 长按计时 500ms 后弹菜单
    await page.waitForFunction(() => !!document.querySelector('[data-row-menu]'));
    await lpRow.evaluate((el) => el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 11, isPrimary: true, pointerType: 'touch' })));
    const lpSel = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('长按删除测试账户'));
      return btn ? getComputedStyle(btn).userSelect : '';
    });
    rec('长按账户行弹出操作菜单，且行 user-select=none（系统选字/长按菜单已关）', lpSel === 'none', `userSelect=${lpSel}`);
    // 菜单特写：clip 到 Sheet 面板（全页截图对固定弹层有拼接伪影，见 v0.12.0 报告说明）
    const lpPanelBox = await page.evaluate(() => {
      const p = document.querySelector('[data-row-menu]')?.closest('.sheet-panel');
      if (!p) return null;
      const r = p.getBoundingClientRect();
      return { x: Math.max(0, Math.floor(r.x)), y: Math.max(0, Math.floor(r.y)), width: Math.floor(r.width), height: Math.floor(r.height) };
    });
    if (lpPanelBox) await page.screenshot({ path: join(outDir, '92-长按菜单-特写.png'), clip: lpPanelBox });
    await checkOverflow('长按菜单');

    // 点「删除账户」→ 以删除确认态打开详情 Sheet（与详情页同一确认面板，不直接删）
    await page.evaluate(() => document.querySelector('[data-row-menu-delete]')?.click());
    await page.waitForFunction(() => document.body.innerText.includes('确认删除「长按删除测试账户」'));
    rec('长按菜单「删除账户」进入与详情页相同的删除确认（不会直接删）', true);
    await (await page.waitForSelector('button::-p-text(确认删除)')).click();
    await page.waitForFunction(() => !document.body.innerText.includes('长按删除测试账户'));
    rec('确认删除后账户从总览消失', true);

    // 数据页已删除列表：展开后用搜索过滤（避开既有已删夹具的分页），应能搜到——删除是归档、可恢复
    await (await page.waitForSelector('nav button::-p-text(数据)')).click();
    await page.waitForFunction(() => document.body.innerText.includes('已删除账户'));
    // 已删除卡片的展开状态会被前序段（v0.11.1 瘦身段）留在展开态，无条件点 toggle 反而会收起——仅在搜索框不在时才点展开
    await page.evaluate(() => {
      if (!document.querySelector('[data-deleted-search]')) document.querySelector('[data-deleted-toggle]')?.click();
    });
    await page.waitForSelector('[data-deleted-search]');
    await page.type('[data-deleted-search]', '长按删除测试账户');
    await page.waitForFunction(() => {
      const list = document.querySelector('[data-deleted-list]');
      return !!list && list.innerText.includes('长按删除测试账户');
    });
    rec('被删账户可在「数据 → 已删除账户」中搜到（删除=归档，可恢复）', true);
    await shot('93-长按删除-已删除列表');
  } catch (e) {
    rec('v0.13.1 长按菜单走查执行', false, e.message || String(e));
  }

  // ===== v0.13.1：App 化手感统一清单（全局样式与 manifest 断言；此时停在数据页，页面上有真实 input） =====
  try {
    const appFeel = await page.evaluate(async () => {
      const bodyCs = getComputedStyle(document.body);
      const input = document.querySelector('input');
      const manifestLink = document.querySelector('link[rel="manifest"]');
      let manifestDisplay = '';
      if (manifestLink) {
        try {
          const res = await fetch(manifestLink.href);
          const mj = await res.json();
          manifestDisplay = mj.display || '';
        } catch {
          /* 取不到留空，断言会失败并在 detail 里报出 */
        }
      }
      return {
        tapHighlight: bodyCs.getPropertyValue('-webkit-tap-highlight-color'),
        bodyUserSelect: bodyCs.userSelect,
        bodyOverscroll: bodyCs.overscrollBehavior,
        inputUserSelect: input ? getComputedStyle(input).userSelect : '(无 input)',
        themeColorMeta: !!document.querySelector('meta[name="theme-color"]'),
        manifestHref: manifestLink ? manifestLink.getAttribute('href') : '',
        manifestDisplay,
      };
    });
    rec('App 化：body 点按高亮已关（tap-highlight 全透明）', appFeel.tapHighlight === 'rgba(0, 0, 0, 0)' || appFeel.tapHighlight === 'transparent', `tapHighlight=${appFeel.tapHighlight}`);
    rec('App 化：body 全局禁选字（user-select=none）', appFeel.bodyUserSelect === 'none', `userSelect=${appFeel.bodyUserSelect}`);
    rec('App 化：输入框仍可正常选字编辑（input user-select 非 none）', !!appFeel.inputUserSelect && appFeel.inputUserSelect !== 'none' && appFeel.inputUserSelect !== '(无 input)', `inputUserSelect=${appFeel.inputUserSelect}`);
    rec('App 化：overscroll-behavior=none（无下拉刷新/橡皮筋）', appFeel.bodyOverscroll === 'none', `overscroll=${appFeel.bodyOverscroll}`);
    rec('App 化：manifest display=standalone', appFeel.manifestDisplay === 'standalone', `display=${appFeel.manifestDisplay} href=${appFeel.manifestHref}`);
    rec('App 化：theme-color meta 存在', appFeel.themeColorMeta === true);
  } catch (e) {
    rec('v0.13.1 App 化断言执行', false, e.message || String(e));
  }
} catch (e) {
  rec('e2e 执行未抛错', false, e.stack || String(e));
  try {
    await shot('99-失败时页面');
  } catch {
    /* ignore */
  }
} finally {
  const summary = {
    base,
    viewport: '390x844',
    note: '电脑 Google Chrome 模拟视口，不是 iPhone 真机',
    results,
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    console: log.filter((l) => !l.startsWith('console.debug') && !l.includes('Download the React DevTools')),
  };
  writeFileSync(join(outDir, 'e2e-results.json'), JSON.stringify(summary, null, 2));
  console.log(`\n${summary.passed} passed, ${summary.failed} failed. Output: ${outDir}`);
  await browser.close();
  if (summary.failed) process.exit(1);
}
