import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { addDays } from './analysis.js';

export const MODEL = 'claude-opus-5-6', WEEKS = 4;
const PRICE = { input: 4, output: 20 };                  // 每百萬 token 美元，2026-12 的 Opus 5.6 定價

const Plan = z.object({
  direction: z.string().describe('兩到四句，說明整體訓練方向'),
  priorities: z.array(z.object({
    title: z.string(), evidence: z.string().describe('引用輸入資料中的具體數字'), action: z.string()
  })).describe('最多三項，最重要的在前'),
  phases: z.array(z.object({ name: z.string(), weeks: z.number().int(), focus: z.string() })).describe('從第一週到目標日的階段；沒有目標日就規劃 12 週'),
  weeks: z.array(z.object({
    week: z.number().int(), focus: z.string(),
    sessions: z.array(z.object({
      date: z.string().describe('YYYY-MM-DD'), title: z.string(), purpose: z.string(),
      blocks: z.array(z.object({
        repeat: z.number().int().describe('整組重複次數，不重複就填 1'),
        steps: z.array(z.object({ name: z.string(), minutes: z.number(), low: z.number().describe('% FTP 下限'), high: z.number().describe('% FTP 上限') }))
      }))
    }))
  })),
  adjustments: z.array(z.string()).describe('疲勞、睡眠差、生病或漏課時怎麼調整'),
  unknowns: z.array(z.string()).describe('資料不足或只是假設的地方')
});

const SYSTEM = `你是自行車教練。根據騎士的 Garmin 統計資料和目標，用繁體中文（台灣用語）規劃訓練。

判斷依據
- 只引用輸入中存在的數字。資料沒有的事就寫進 unknowns，不要猜測，也不要引用你無法確認的研究或文獻。
- 最佳功率只代表騎士曾經騎出的數字。沒有全力騎過的時間長度看起來會偏弱，談強弱項時要說明這個限制。
- curve 的 ofFtp 是佔 FTP 的百分比；load 的 fitness、fatigue、form 是用騎車 TSS 算的 42 天、7 天平均和兩者差距。

課表規則
- 從 startDate（週一）起排滿 ${WEEKS} 週，week 由 1 開始，每堂課的 date 落在該週內，同一天最多一堂。
- 每週堂數不超過 daysPerWeek，總時數不超過 hoursPerWeek，單堂不超過 longestHours。
- 第一週的量要銜接最近幾週實際完成的量，不要直接跳到時數上限；${WEEKS} 週內安排一週恢復週。
- 高強度課之間至少隔一天輕鬆騎或休息。高強度的次數依近期強度分布、恢復狀況和目標決定。
- 有目標日而且落在這 ${WEEKS} 週內時，賽前要減量並保留少量強度。
- 強度一律用 % FTP，課表包含熱身和緩和。騎士有 ERG 訓練台，間歇課要能照著執行。
- 沒有 FTP 時，第一週安排一次測試，其餘課程先保守。
- note 是騎士自己寫的補充，提到疼痛、受傷或身體不適時，降低強度並建議先諮詢醫師。`;

const round = (x, n = 0) => Number(x.toFixed(n));

// 時數、瓦數、TSS 由程式計算，並檢查 AI 有沒有遵守限制
export function finishPlan(plan, { startDate, profile, ftp }) {
  const issues = [], seen = new Set();
  if (plan.weeks.length !== WEEKS) issues.push(`課表有 ${plan.weeks.length} 週，預期 ${WEEKS} 週。`);
  const weeks = plan.weeks.map((w, i) => {
    const from = addDays(startDate, i * 7), to = addDays(from, 7);
    const sessions = w.sessions.map(s => {
      let minutes = 0, tss = 0;
      const blocks = s.blocks.map(b => {
        const repeat = Math.max(1, b.repeat);
        return { repeat, steps: b.steps.map(p => {
          const low = Math.min(p.low, p.high), high = Math.max(p.low, p.high);
          if (!(p.minutes > 0) || low < 20 || high > 250) issues.push(`${s.date}「${s.title}」有不合理的步驟：${p.name}。`);
          minutes += p.minutes * repeat;
          tss += p.minutes * repeat / 60 * ((low + high) / 200) ** 2 * 100;
          return { ...p, low, high, watts: ftp ? [Math.round(low * ftp / 100), Math.round(high * ftp / 100)] : null };
        }) };
      });
      if (!(s.date >= from && s.date < to)) issues.push(`第 ${i + 1} 週「${s.title}」的日期 ${s.date} 不在該週。`);
      if (seen.has(s.date)) issues.push(`${s.date} 排了不只一堂課。`);
      seen.add(s.date);
      if (minutes > profile.longestHours * 60 + 5) issues.push(`${s.date}「${s.title}」超過單次時間上限。`);
      return { ...s, blocks, minutes: Math.round(minutes), tss: Math.round(tss) };
    }).sort((a, b) => a.date < b.date ? -1 : 1);
    const minutes = sessions.reduce((n, s) => n + s.minutes, 0);
    if (sessions.length > profile.daysPerWeek) issues.push(`第 ${i + 1} 週排了 ${sessions.length} 堂，超過你能騎的天數。`);
    if (minutes > profile.hoursPerWeek * 60 + 10) issues.push(`第 ${i + 1} 週共 ${round(minutes / 60, 1)} 小時，超過你的時數。`);
    return { ...w, week: i + 1, start: from, sessions, hours: round(minutes / 60, 1), tss: sessions.reduce((n, s) => n + s.tss, 0) };
  });
  return { ...plan, weeks, issues };
}

export async function askCoach({ apiKey, baseURL, analysis, profile, startDate }) {
  const client = new Anthropic({ apiKey, ...(baseURL && { baseURL }) });
  const { goal, note, eventDate, daysPerWeek, hoursPerWeek, longestHours } = profile;
  let message;
  try {
    message = await client.beta.messages.stream({
      model: MODEL, max_tokens: 40000,
      betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',   // 被安全機制誤擋時，由備援模型接手
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium', format: betaZodOutputFormat(Plan) },
      system: SYSTEM,
      messages: [{ role: 'user', content: JSON.stringify({ startDate, profile: { goal, note, eventDate, daysPerWeek, hoursPerWeek, longestHours }, garmin: analysis }) }]
    }).finalMessage();
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new Error('Claude 拒絕了金鑰，請檢查 ANTHROPIC_API_KEY。');
    if (e instanceof Anthropic.RateLimitError) throw new Error('Claude 暫時忙碌或達到用量上限，請稍後再試。');
    if (e instanceof Anthropic.BadRequestError && /credit|billing/i.test(e.message)) throw new Error('Claude 帳戶餘額不足，請到 Claude Console 儲值。');
    if (e instanceof Anthropic.APIConnectionError) throw new Error('連不上 Claude，請稍後再試。');
    if (e instanceof Anthropic.APIError) throw new Error(`Claude 回傳錯誤（HTTP ${e.status ?? '未知'}），請稍後再試。`);
    throw new Error('AI 的回覆格式不完整，請再試一次。');
  }
  if (message.stop_reason !== 'end_turn' || !message.parsed_output) throw new Error(`AI 沒有完成菜單（${message.stop_reason}），請再試一次。`);
  const { input_tokens: input, output_tokens: output } = message.usage;
  return {
    ...finishPlan(message.parsed_output, { startDate, profile, ftp: analysis.ftp.watts }),
    model: message.model, ftp: analysis.ftp.watts, startDate, usd: round((input * PRICE.input + output * PRICE.output) / 1e6, 3)
  };
}
