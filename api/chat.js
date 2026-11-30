// api/chat.js — Vercel Serverless Function
// Hỗ trợ song song DeepSeek API và Google Gemini API (tự động fallback khi 1 bên lỗi/hết quota)
// Tương thích 100% với payload & response chuẩn Gemini của HeartLink (index.html)

const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com/chat/completions';
const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat';
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash-lite';

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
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

// Chuyển đổi payload chuẩn Gemini (contents/parts) sang chuẩn OpenAI/DeepSeek (messages)
function convertGeminiToDeepSeekPayload(body, modelName) {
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
    // Dự phòng nếu client gửi trực tiếp chuẩn OpenAI messages
    for (const m of body.messages) {
      if (m && m.role && m.content) messages.push({ role: m.role, content: String(m.content) });
    }
  }

  // DeepSeek yêu cầu trong prompt có chữ "json" khi bật response_format: json_object
  if (wantsJson) {
    const hasJsonKeyword = messages.some(m => /json/i.test(m.content));
    if (!hasJsonKeyword) {
      messages.unshift({
        role: 'system',
        content: 'Hãy luôn trả về kết quả ở định dạng JSON hợp lệ.'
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

  if (wantsJson) {
    payload.response_format = { type: 'json_object' };
  }

  return payload;
}

// Chuyển đổi response từ DeepSeek sang đúng cấu trúc Gemini candidates mà index.html đang đọc
function wrapDeepSeekAsGeminiResponse(dsData) {
  const text = dsData?.choices?.[0]?.message?.content || '';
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
    usageMetadata: dsData?.usage
      ? {
          promptTokenCount: dsData.usage.prompt_tokens || 0,
          candidatesTokenCount: dsData.usage.completion_tokens || 0,
          totalTokenCount: dsData.usage.total_tokens || 0
        }
      : undefined,
    _provider: 'deepseek'
  };
}

async function callDeepSeek(body, apiKey) {
  const model = process.env.DEEPSEEK_MODEL || DEFAULT_DEEPSEEK_MODEL;
  const payload = convertGeminiToDeepSeekPayload(body, model);

  if (!payload.messages.length) {
    return { ok: false, status: 400, error: 'Empty prompt for DeepSeek' };
  }

  const resp = await fetch(DEEPSEEK_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify(payload)
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    return { ok: false, status: resp.status, error: `DeepSeek error ${resp.status}: ${errText.slice(0, 300)}` };
  }

  const data = await resp.json();
  const text = data?.choices?.[0]?.message?.content;
  if (!text) {
    return { ok: false, status: 502, error: 'DeepSeek returned empty content' };
  }

  return { ok: true, status: 200, data: wrapDeepSeekAsGeminiResponse(data) };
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

export default async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed. Use POST.' });
  }

  const body = parseBody(req);
  const deepseekKey = (process.env.DEEPSEEK_API_KEY || '').trim();
  const geminiKey = (process.env.GEMINI_API_KEY || '').trim();

  if (!deepseekKey && !geminiKey) {
    return res.status(500).json({
      error: 'Chưa cấu hình DEEPSEEK_API_KEY hoặc GEMINI_API_KEY trong Environment Variables trên Vercel.'
    });
  }

  // Thứ tự ưu tiên:
  // - Có thể chọn qua biến môi trường AI_PROVIDER ("deepseek" hoặc "gemini")
  // - Mặc định: nếu có DEEPSEEK_API_KEY thì ưu tiên DeepSeek trước, lỗi tự động chuyển sang Gemini
  const preferred = (
    req.headers['x-ai-provider'] ||
    process.env.AI_PROVIDER ||
    (deepseekKey ? 'deepseek' : 'gemini')
  )
    .toString()
    .toLowerCase();

  const providers =
    preferred === 'gemini'
      ? [
          { name: 'gemini', key: geminiKey, fn: callGemini },
          { name: 'deepseek', key: deepseekKey, fn: callDeepSeek }
        ]
      : [
          { name: 'deepseek', key: deepseekKey, fn: callDeepSeek },
          { name: 'gemini', key: geminiKey, fn: callGemini }
        ];

  const errors = [];

  for (const p of providers) {
    if (!p.key) continue;
    try {
      const result = await p.fn(body, p.key);
      if (result.ok) {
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
