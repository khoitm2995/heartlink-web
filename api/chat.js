// api/chat.js — Vercel Serverless Function
// Hỗ trợ 3 nhà cung cấp AI theo thứ tự ưu tiên:
// 1. Google Gemini API (ưu tiên số 1)
// 2. Groq API (dự phòng 1 — miễn phí, tốc độ rất nhanh)
// 3. OpenRouter API (dự phòng 2 — hỗ trợ các model :free)
// Tương thích 100% với payload & response chuẩn Gemini của HeartLink (index.html)

const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
// llama-3.3-70b-versatile đã bị Groq ngưng từ 16/08/2026 -> dùng openai/gpt-oss-120b (model Groq đề xuất thay thế)
const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-120b';
// Bản :free của Llama 3.3 không còn -> dùng openrouter/free (tự định tuyến tới model miễn phí đang khả dụng)
const DEFAULT_OPENROUTER_MODEL = 'openrouter/free';

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-ai-provider');
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return req.body;
}

// Chuyển đổi payload chuẩn Gemini (contents/parts) sang chuẩn OpenAI (messages) dùng cho Groq & OpenRouter
function convertGeminiToOpenAIPayload(body, modelName, allowJsonMode = true) {
  const messages = [];
  const genCfg = body.generationConfig || {};
  const wantsJson = genCfg.responseMimeType === 'application/json';

  if (body.systemInstruction && Array.isArray(body.systemInstruction.parts)) {
    const sysText = body.systemInstruction.parts
      .map(p => (p && typeof p.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n');
    if (sysText) {
      messages.push({ role: 'system', content: sysText });
    }
  }

  if (Array.isArray(body.contents)) {
    for (const item of body.contents) {
      if (!item) continue;
      const role = item.role === 'model' ? 'assistant' : 'user';
      const content = Array.isArray(item.parts)
        ? item.parts
            .map(p => (p && typeof p.text === 'string' ? p.text : ''))
            .filter(Boolean)
            .join('\n')
        : '';
      if (content) {
        messages.push({ role, content });
      }
    }
  } else if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      if (m && m.role && m.content) messages.push({ role: m.role, content: String(m.content) });
    }
  }

  // Đảm bảo prompt có nhắc đến JSON khi bật response_format: json_object
  if (wantsJson) {
    const hasJsonKeyword = messages.some(m => /json/i.test(m.content));
    if (!hasJsonKeyword) {
      messages.unshift({
        role: 'system',
        content: 'Hãy luôn trả về kết quả ở định dạng JSON hợp lệ, không kèm văn bản ngoài JSON.'
      });
    }
  }

  const payload = {
    model: modelName,
    messages,
    temperature: typeof genCfg.temperature === 'number' ? genCfg.temperature : 0.8,
    max_tokens: typeof genCfg.maxOutputTokens === 'number' ? genCfg.maxOutputTokens : 900,
    stream: false
  };

  if (wantsJson && allowJsonMode) {
    payload.response_format = { type: 'json_object' };
  }

  return payload;
}

// Chuyển đổi response chuẩn OpenAI (Groq / OpenRouter) sang đúng cấu trúc Gemini candidates mà index.html đang đọc
function wrapOpenAIAsGeminiResponse(oaiData, providerName) {
  const text = oaiData?.choices?.[0]?.message?.content || '';
  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts: [{ text }]
        },
        finishReason: 'STOP'
      }
    ],
    usageMetadata: oaiData?.usage
      ? {
          promptTokenCount: oaiData.usage.prompt_tokens || 0,
          candidatesTokenCount: oaiData.usage.completion_tokens || 0,
          totalTokenCount: oaiData.usage.total_tokens || 0
        }
      : undefined,
    modelVersion: oaiData?.model || undefined,
    _provider: providerName
  };
}

async function callGemini(body, apiKey) {
  const model = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  const payload = {
    contents: body.contents || [],
    generationConfig: body.generationConfig || {
      temperature: 0.8,
      responseMimeType: 'application/json',
      maxOutputTokens: 900
    }
  };
  if (body.systemInstruction) payload.systemInstruction = body.systemInstruction;
  if (body.safetySettings) payload.safetySettings = body.safetySettings;

  let resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify(payload)
  });

  // Fallback nếu threshold BLOCK_NONE bị từ chối ở một số tài khoản Gemini
  if (resp.status === 400 && payload.safetySettings) {
    payload.safetySettings = [
      { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH' }
    ];
    resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(payload)
    });
  }

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    return { ok: false, status: resp.status, error: `Gemini error ${resp.status}: ${errText.slice(0, 300)}` };
  }

  const data = await resp.json();
  data._provider = 'gemini';
  return { ok: true, status: 200, data };
}

async function callGroq(body, apiKey) {
  const model = process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL;
  // gpt-oss là model suy luận: giảm mức suy luận & nới max_tokens để không bị cạn token trước khi ra câu trả lời
  const tuneForGroq = pl => {
    if (/gpt-oss/i.test(model)) {
      pl.reasoning_effort = 'low';
      pl.max_tokens = Math.max(pl.max_tokens || 0, 1500);
    }
    return pl;
  };
  let payload = tuneForGroq(convertGeminiToOpenAIPayload(body, model, true));

  if (!payload.messages.length) {
    return { ok: false, status: 400, error: 'Empty prompt for Groq' };
  }

  let resp = await fetch(GROQ_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify(payload)
  });

  // Nếu Groq báo lỗi 400 do response_format json_object trên một số prompt, thử lại không ép json_object
  if (resp.status === 400 && payload.response_format) {
    payload = tuneForGroq(convertGeminiToOpenAIPayload(body, model, false));
    resp = await fetch(GROQ_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(payload)
    });
  }

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    return { ok: false, status: resp.status, error: `Groq error ${resp.status}: ${errText.slice(0, 300)}` };
  }

  const data = await resp.json();
  const text = data?.choices?.[0]?.message?.content;
  if (!text) {
    return { ok: false, status: 502, error: 'Groq returned empty content' };
  }

  return { ok: true, status: 200, data: wrapOpenAIAsGeminiResponse(data, 'groq') };
}

async function callOpenRouter(body, apiKey, req) {
  const model = process.env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODEL;
  // Nhiều model :free trên OpenRouter không hỗ trợ response_format: json_object -> để false cho ổn định
  const payload = convertGeminiToOpenAIPayload(body, model, false);

  if (!payload.messages.length) {
    return { ok: false, status: 400, error: 'Empty prompt for OpenRouter' };
  }

  const referer = req?.headers?.origin || req?.headers?.referer || 'https://heartlink.vercel.app';

  const resp = await fetch(OPENROUTER_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'HTTP-Referer': referer,
      'X-Title': 'HeartLink Dating Simulator'
    },
    body: JSON.stringify(payload)
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    return { ok: false, status: resp.status, error: `OpenRouter error ${resp.status}: ${errText.slice(0, 300)}` };
  }

  const data = await resp.json();
  const text = data?.choices?.[0]?.message?.content;
  if (!text) {
    return { ok: false, status: 502, error: 'OpenRouter returned empty content' };
  }

  return { ok: true, status: 200, data: wrapOpenAIAsGeminiResponse(data, 'openrouter') };
}


// ===== CHẾ ĐỘ KIỂM TRA: mở /api/chat?test=1 để gọi RIÊNG từng nhà cung cấp (không dự phòng chéo) =====
async function runProviderTests(req) {
  const testBody = {
    contents: [{ role: 'user', parts: [{ text: 'Chỉ trả lời đúng một từ: OK' }] }],
    generationConfig: { temperature: 0, maxOutputTokens: 200 }
  };
  const defs = [
    { name: 'gemini', key: (process.env.GEMINI_API_KEY || '').trim(), model: process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL, fn: callGemini },
    { name: 'groq', key: (process.env.GROQ_API_KEY || '').trim(), model: process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL, fn: callGroq },
    { name: 'openrouter', key: (process.env.OPENROUTER_API_KEY || '').trim(), model: process.env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODEL, fn: (b, k) => callOpenRouter(b, k, req) }
  ];
  const results = {};
  await Promise.all(defs.map(async d => {
    if (!d.key) {
      results[d.name] = { configured: false, ok: false, model: d.model, error: 'Chưa có API key trong biến môi trường (hoặc chưa redeploy sau khi thêm).' };
      return;
    }
    const t0 = Date.now();
    try {
      const r = await d.fn(testBody, d.key);
      const reply = r.ok ? (r.data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim().slice(0, 60) : undefined;
      results[d.name] = { configured: true, ok: !!r.ok, status: r.status, model: d.model, ms: Date.now() - t0, reply, error: r.ok ? undefined : r.error };
      // Khi lỗi 404 (sai tên model) -> liệt kê model thật sự đang có để dễ chọn lại
      if (!r.ok && r.status === 404 && d.name === 'groq') {
        try {
          const ml = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${d.key}` } });
          if (ml.ok) results[d.name].availableModels = ((await ml.json()).data || []).map(m => m.id).slice(0, 40);
        } catch {}
      }
    } catch (err) {
      results[d.name] = { configured: true, ok: false, model: d.model, ms: Date.now() - t0, error: err?.message || 'Network error' };
    }
  }));
  const okCount = Object.values(results).filter(r => r.ok).length;
  return { summary: `${okCount}/3 nhà cung cấp hoạt động`, results };
}

export default async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method === 'GET') {
    let wantsTest = false;
    try { wantsTest = new URL(req.url, 'http://localhost').searchParams.get('test') === '1'; } catch {}
    if (wantsTest) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(await runProviderTests(req));
    }
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed. Use POST (hoặc GET /api/chat?test=1 để kiểm tra).' });
  }

  const body = parseBody(req);
  const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
  const groqKey = (process.env.GROQ_API_KEY || '').trim();
  const openrouterKey = (process.env.OPENROUTER_API_KEY || '').trim();

  if (!geminiKey && !groqKey && !openrouterKey) {
    return res.status(500).json({
      error: 'Chưa cấu hình GEMINI_API_KEY, GROQ_API_KEY hoặc OPENROUTER_API_KEY trên Vercel.'
    });
  }

  // Thứ tự ưu tiên mặc định: Gemini -> Groq -> OpenRouter
  const allProviders = [
    { name: 'gemini', key: geminiKey, fn: (b, k) => callGemini(b, k) },
    { name: 'groq', key: groqKey, fn: (b, k) => callGroq(b, k) },
    { name: 'openrouter', key: openrouterKey, fn: (b, k) => callOpenRouter(b, k, req) }
  ];

  // Cho phép đổi ưu tiên tạm thời qua header x-ai-provider hoặc biến AI_PROVIDER nếu cần
  const preferred = (req.headers['x-ai-provider'] || process.env.AI_PROVIDER || 'gemini')
    .toString()
    .toLowerCase();

  const providers = [
    ...allProviders.filter(p => p.name === preferred),
    ...allProviders.filter(p => p.name !== preferred)
  ];

  const errors = [];

  for (const p of providers) {
    if (!p.key) continue;
    try {
      const result = await p.fn(body, p.key);
      if (result.ok) {
        if (errors.length > 0) {
          result.data._fallbackErrors = errors;
        }
        return res.status(200).json(result.data);
      }
      errors.push(`${p.name}: ${result.error}`);
    } catch (err) {
      errors.push(`${p.name}: ${err?.message || 'Network error'}`);
    }
  }

  return res.status(502).json({
    error: 'Tất cả nhà cung cấp AI đều thất bại.',
    details: errors
  });
}
